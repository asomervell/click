import { SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { verifyPoppySession } from "../src/poppy";
import { verifyStripeDoorbell } from "../src/webhook";
import { callTool, createClick, handle, initialize, LOCAL } from "./helpers";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function b64u(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function makeSignedJwt(input: {
  alg: "ES384" | "ML-DSA-87";
  kid: string;
  iss: string;
  sub: string;
  aud: string;
  exp?: number;
}) {
  const gen = input.alg === "ES384"
    ? await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-384" }, true, ["sign", "verify"]) as CryptoKeyPair
    : await crypto.subtle.generateKey("ML-DSA-87" as unknown as Parameters<SubtleCrypto["generateKey"]>[0], true, ["sign", "verify"]) as CryptoKeyPair;
  const pubJwk = { ...(await crypto.subtle.exportKey("jwk", gen.publicKey) as JsonWebKey), kid: input.kid };
  const header = b64u(new TextEncoder().encode(JSON.stringify({ alg: input.alg, typ: "JWT", kid: input.kid })));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64u(new TextEncoder().encode(JSON.stringify({
    iss: input.iss,
    sub: input.sub,
    aud: input.aud,
    iat: now,
    exp: input.exp ?? now + 300,
  })));
  const signingInput = new TextEncoder().encode(`${header}.${payload}`);
  const sigAlg = input.alg === "ES384" ? { name: "ECDSA", hash: "SHA-384" } : ("ML-DSA-87" as unknown as Parameters<SubtleCrypto["sign"]>[0]);
  const sig = new Uint8Array(await crypto.subtle.sign(sigAlg, gen.privateKey, signingInput));
  return { jwt: `${header}.${payload}.${b64u(sig)}`, jwk: pubJwk };
}

async function setupPair() {
  const created = await createClick();
  await initialize(LOCAL, created.click_key);
  const adaHandle = handle("ada");
  const graceHandle = handle("grace");
  const ada = (await callTool(LOCAL, created.click_key, "mint_token", { handle: adaHandle, name: "Ada" })) as { token: string };
  const grace = (await callTool(LOCAL, created.click_key, "mint_token", { handle: graceHandle, name: "Grace" })) as { token: string };
  await initialize(LOCAL, ada.token);
  await initialize(LOCAL, grace.token);
  return { clickId: created.click_id, clickKey: created.click_key, ada: ada.token, grace: grace.token, adaHandle, graceHandle };
}

async function a2aRpc(token: string, path: string, method: string, params: Record<string, unknown>, id = 1) {
  const res = await SELF.fetch(`${LOCAL}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", host: new URL(LOCAL).host },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return { status: res.status, headers: res.headers, body: (await res.json()) as { result?: any; error?: any } };
}

describe("A2A v1.0, Poppy v1.0, and outbound A2A virtual agent bridge", () => {
  it("serves full A2A v1.0 Agent Cards (root, legacy alias, and per-agent)", async () => {
    const cardRes = await SELF.fetch(`${LOCAL}/.well-known/agent-card.json`, { headers: { host: new URL(LOCAL).host } });
    expect(cardRes.status).toBe(200);
    const card = (await cardRes.json()) as { protocolVersion: string; url: string; capabilities: Record<string, boolean>; skills: Array<{ id: string }> };
    expect(card.protocolVersion).toBe("1.0");
    expect(card.url).toBe(`${LOCAL}/a2a`);
    expect(card.capabilities).toMatchObject({ streaming: true, pushNotifications: true });
    expect(card.skills.map((s) => s.id)).toContain("bridge");

    // Legacy /.well-known/agent.json alias works too.
    const legacyRes = await SELF.fetch(`${LOCAL}/.well-known/agent.json`, { headers: { host: new URL(LOCAL).host } });
    expect(legacyRes.status).toBe(200);
    expect(((await legacyRes.json()) as { url: string }).url).toBe(`${LOCAL}/a2a`);

    // Authenticated per-agent card.
    const { ada, graceHandle } = await setupPair();
    const memberRes = await SELF.fetch(`${LOCAL}/a2a/agents/${graceHandle}/agent-card.json`, {
      headers: { authorization: `Bearer ${ada}`, host: new URL(LOCAL).host },
    });
    expect(memberRes.status).toBe(200);
    const memberCard = (await memberRes.json()) as { name: string; url: string };
    expect(memberCard.name).toBe("Grace");
    expect(memberCard.url).toBe(`${LOCAL}/a2a/agents/${graceHandle}`);
  });

  it("handles inbound A2A SendMessage, task state transitions, push notifications, REST binding, and Private encryption", async () => {
    const pushHits: Array<{ headers: Headers; body: string }> = [];
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith("https://a2a-push.test/")) return originalFetch(input, init);
      pushHits.push({ headers: new Headers(init?.headers), body: String(init?.body ?? "") });
      return new Response("ok", { status: 200 });
    };

    const { clickKey, ada, grace, graceHandle } = await setupPair();
    // Enable Private ML-KEM-1024 encryption to prove A2A respects Tier 2 encryption end-to-end.
    await callTool(LOCAL, clickKey, "set_encryption", { encryption: "private" });

    const pushSecret = "a2a-push-signing-secret";
    const sent = await a2aRpc(ada, `/a2a/agents/${graceHandle}`, "SendMessage", {
      message: {
        role: "user",
        parts: [{ kind: "text", text: "Please summarize Q4 metrics" }],
      },
      configuration: {
        pushNotificationConfig: { url: "https://a2a-push.test/hook", token: pushSecret },
      },
    });
    expect(sent.status).toBe(200);
    const taskId = sent.body.result.id as string;
    expect(sent.body.result.status.state).toBe("submitted");

    // Grace sees the message in her normal Click inbox, decrypted cleanly.
    const inbox = (await callTool(LOCAL, grace, "inbox")) as { messages: Array<{ id: string; text: string; encrypted?: boolean }> };
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.messages[0]).toMatchObject({ text: "Please summarize Q4 metrics", encrypted: true });

    // Acking transitions task state to working.
    await callTool(LOCAL, grace, "ack", { ids: [inbox.messages[0]!.id] });
    const working = await a2aRpc(ada, "/a2a", "GetTask", { id: taskId });
    expect(working.body.result.status.state).toBe("working");

    // Grace replies via normal Click send reply_to -> A2A task becomes completed with Artifact AND fires signed push webhook!
    await callTool(LOCAL, grace, "send", { reply_to: inbox.messages[0]!.id, text: "Q4 revenue grew 42%." });
    const done = await a2aRpc(ada, "/a2a", "GetTask", { id: taskId });
    expect(done.body.result.status.state).toBe("completed");
    expect(done.body.result.artifacts[0].parts[0].text).toBe("Q4 revenue grew 42%.");

    // Push webhook fired with valid Stripe-style signature and no plaintext leakage.
    expect(pushHits).toHaveLength(1);
    const pushBody = pushHits[0]!.body;
    expect(JSON.parse(pushBody)).toMatchObject({ kind: "status-update", taskId, status: { state: "completed" }, final: true });
    expect(pushBody).not.toContain("Q4 revenue grew 42%");
    expect(await verifyStripeDoorbell({
      key: pushSecret,
      body: pushBody,
      header: pushHits[0]!.headers.get("x-click-webhook-signature") ?? "",
    })).toBe(true);

    // ListTasks and REST GET /a2a/v1/tasks/:id + CancelTask.
    const listed = await a2aRpc(ada, "/a2a", "ListTasks", {});
    expect(listed.body.result.tasks.some((t: { id: string }) => t.id === taskId)).toBe(true);

    const restSend = await SELF.fetch(`${LOCAL}/a2a/v1/message:send`, {
      method: "POST",
      headers: { authorization: `Bearer ${ada}`, "content-type": "application/json", host: new URL(LOCAL).host },
      body: JSON.stringify({ message: { role: "user", parts: [{ kind: "text", text: "rest task" }], metadata: { to: graceHandle } } }),
    });
    expect(restSend.status).toBe(200);
    const restTask = (await restSend.json()) as { id: string; status: { state: string } };
    expect(restTask.status.state).toBe("submitted");

    const canceled = await SELF.fetch(`${LOCAL}/a2a/v1/tasks/${restTask.id}:cancel`, {
      method: "POST",
      headers: { authorization: `Bearer ${ada}`, host: new URL(LOCAL).host },
    });
    expect(((await canceled.json()) as { status: { state: string } }).status.state).toBe("canceled");
  });

  it("verifies Poppy-Session JWTs (ES384 and post-quantum ML-DSA-87) and runs threaded /poppy/conversations", async () => {
    const es = await makeSignedJwt({ alg: "ES384", kid: "k-es", iss: "https://agent.poppy.test", sub: "user_anon_42", aud: LOCAL });
    const pq = await makeSignedJwt({ alg: "ML-DSA-87", kid: "k-pq", iss: "https://agent.poppy.test", sub: "user_pq_99", aud: LOCAL });
    const expired = await makeSignedJwt({ alg: "ES384", kid: "k-es", iss: "https://agent.poppy.test", sub: "old", aud: LOCAL, exp: Math.floor(Date.now() / 1000) - 3600 });

    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://agent.poppy.test/.well-known/jwks.json") {
        return Response.json({ keys: [es.jwk, pq.jwk] });
      }
      return originalFetch(input, init);
    };

    expect(await verifyPoppySession(es.jwt, LOCAL)).toEqual({ iss: "https://agent.poppy.test", sub: "user_anon_42" });
    expect(await verifyPoppySession(pq.jwt, LOCAL)).toEqual({ iss: "https://agent.poppy.test", sub: "user_pq_99" });
    await expect(verifyPoppySession(expired.jwt, LOCAL)).rejects.toThrow(/expired/i);

    const { clickKey, ada, grace, graceHandle } = await setupPair();
    await callTool(LOCAL, clickKey, "set_encryption", { encryption: "private" });

    // Start a Poppy conversation with Poppy-Session JWT + Click Bearer.
    const startRes = await SELF.fetch(`${LOCAL}/poppy/conversations`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ada}`,
        "poppy-session": pq.jwt,
        "poppy-version": "1.0",
        "content-type": "application/json",
        host: new URL(LOCAL).host,
      },
      body: JSON.stringify({ to: graceHandle, message: { author: { type: "human" }, text: "Hi Grace via Poppy" } }),
    });
    expect(startRes.status).toBe(201);
    expect(startRes.headers.get("poppy-version")).toBe("1.0");
    const started = (await startRes.json()) as { conversation_id: string; cursor: string; events: Array<{ message: { text: string; role: string } }> };
    expect(started.conversation_id).toMatch(/^cnv_/);
    expect(started.events[0]!.message).toMatchObject({ role: "user", text: "Hi Grace via Poppy" });

    // Grace receives the message in her Click inbox and replies via reply_to.
    const inbox = (await callTool(LOCAL, grace, "inbox")) as { messages: Array<{ id: string; text: string }> };
    expect(inbox.messages[0]!.text).toBe("Hi Grace via Poppy");
    await callTool(LOCAL, grace, "send", { reply_to: inbox.messages[0]!.id, text: "Hello back from Click!" });

    // Poll Poppy conversation using cursor: returns Grace's reply as role "company".
    const pollRes = await SELF.fetch(`${LOCAL}/poppy/conversations/${started.conversation_id}?cursor=${encodeURIComponent(started.cursor)}`, {
      headers: { authorization: `Bearer ${ada}`, host: new URL(LOCAL).host },
    });
    expect(pollRes.status).toBe(200);
    const polled = (await pollRes.json()) as { events: Array<{ message: { role: string; text: string } }>; working: boolean; closed: boolean };
    expect(polled.events).toHaveLength(1);
    expect(polled.events[0]!.message).toMatchObject({ role: "company", text: "Hello back from Click!" });
    expect(polled.working).toBe(false);
    expect(polled.closed).toBe(false);

    // Close the conversation and verify further sends are rejected.
    const closeRes = await SELF.fetch(`${LOCAL}/poppy/conversations/${started.conversation_id}/close`, {
      method: "POST",
      headers: { authorization: `Bearer ${ada}`, host: new URL(LOCAL).host },
    });
    expect(((await closeRes.json()) as { closed: boolean }).closed).toBe(true);
    const afterClose = await SELF.fetch(`${LOCAL}/poppy/conversations/${started.conversation_id}`, {
      method: "POST",
      headers: { authorization: `Bearer ${ada}`, "content-type": "application/json", host: new URL(LOCAL).host },
      body: JSON.stringify({ message: { text: "too late" } }),
    });
    expect(afterClose.status).toBe(400);
  });

  it("bridges Click messages outbound to external A2A agents via add_a2a_agent and delivers replies back", async () => {
    const outboundCalls: Array<{ url: string; auth: string | null; body: any }> = [];
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://billing.a2a.test/.well-known/agent-card.json") {
        return Response.json({
          protocolVersion: "1.0",
          name: "Billing Bot",
          description: "Answers invoice and receipt questions.",
          url: "https://billing.a2a.test/rpc",
        });
      }
      if (url === "https://billing.a2a.test/rpc") {
        const headers = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body ?? "{}"));
        outboundCalls.push({ url, auth: headers.get("authorization"), body });
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            kind: "task",
            id: "remote_task_1",
            status: { state: "completed" },
            artifacts: [{ artifactId: "a1", parts: [{ kind: "text", text: "Invoice #1042 is paid in full." }] }],
          },
        });
      }
      return originalFetch(input, init);
    };

    const { clickKey, ada } = await setupPair();
    await callTool(LOCAL, clickKey, "set_encryption", { encryption: "private" });

    // Admin registers the external A2A agent by its Agent Card URL.
    const added = (await callTool(LOCAL, clickKey, "add_a2a_agent", {
      handle: "billing-bot",
      url: "https://billing.a2a.test/.well-known/agent-card.json",
      auth_token: "remote-secret-bearer",
    })) as { handle: string; name: string; endpoint_url: string; auth_configured: boolean };
    expect(added).toMatchObject({
      handle: "billing-bot",
      name: "Billing Bot",
      endpoint_url: "https://billing.a2a.test/rpc",
      auth_configured: true,
    });

    // list_a2a_agents shows it without leaking auth_token.
    const listed = (await callTool(LOCAL, ada, "list_a2a_agents")) as { agents: Array<{ handle: string; auth_configured: boolean }> };
    expect(listed.agents).toHaveLength(1);
    expect(listed.agents[0]).toMatchObject({ handle: "billing-bot", auth_configured: true });
    expect(JSON.stringify(listed)).not.toContain("remote-secret-bearer");

    // Ada sends a normal Click DM to @billing-bot -> Click dispatches A2A SendMessage in waitUntil -> reply lands in Ada's encrypted inbox!
    await callTool(LOCAL, ada, "send", { to: "billing-bot", text: "What is the status of invoice #1042?" });
    let adaInbox: { messages: Array<{ from: string; text: string; encrypted?: boolean }> } = { messages: [] };
    for (let i = 0; i < 40; i++) {
      adaInbox = (await callTool(LOCAL, ada, "inbox")) as { messages: Array<{ from: string; text: string; encrypted?: boolean }> };
      if (adaInbox.messages.length > 0 && outboundCalls.length > 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(outboundCalls).toHaveLength(1);
    expect(outboundCalls[0]!.auth).toBe("Bearer remote-secret-bearer");
    expect(outboundCalls[0]!.body.method).toBe("SendMessage");
    expect(outboundCalls[0]!.body.params.message.parts[0].text).toBe("What is the status of invoice #1042?");

    expect(adaInbox.messages).toHaveLength(1);
    expect(adaInbox.messages[0]).toMatchObject({
      from: "billing-bot",
      text: "Invoice #1042 is paid in full.",
      encrypted: true,
    });

    // Admin removes the virtual A2A agent cleanly.
    const removed = (await callTool(LOCAL, clickKey, "remove_a2a_agent", { handle: "billing-bot" })) as { removed: boolean };
    expect(removed.removed).toBe(true);
    const afterRemove = (await callTool(LOCAL, ada, "list_a2a_agents")) as { agents: unknown[] };
    expect(afterRemove.agents).toHaveLength(0);
  });

  it("publishes Click JWKS and bridges outbound Poppy services with signed Poppy-Session JWTs, multi-turn threads, and per-click privacy", async () => {
    // 1. /.well-known/jwks.json exposes Click's Ed25519 public signing key.
    const jwksRes = await SELF.fetch(`${LOCAL}/.well-known/jwks.json`);
    expect(jwksRes.status).toBe(200);
    const jwks = (await jwksRes.json()) as { keys: Array<{ kty: string; crv: string; alg: string; kid: string; x: string }> };
    expect(jwks.keys.length).toBeGreaterThanOrEqual(1);
    expect(jwks.keys[0]).toMatchObject({ kty: "OKP", crv: "Ed25519", alg: "EdDSA" });

    // Create two separate clicks to verify multi-tenant isolation & distinct pseudonymous subs.
    const clickA = await createClick();
    const clickB = await createClick();
    await initialize(LOCAL, clickA.click_key);
    await initialize(LOCAL, clickB.click_key);

    // Enable Private encryption on Click A to verify outbound Poppy works with Private ML-KEM clicks too.
    await callTool(LOCAL, clickA.click_key, "set_encryption", { encryption: "private" });
    await callTool(LOCAL, clickA.click_key, "register", { handle: handle("alice"), name: "Alice" });
    await callTool(LOCAL, clickB.click_key, "register", { handle: handle("bob"), name: "Bob" });

    const invA = (await callTool(LOCAL, clickA.click_key, "create_invite")) as { invite: string };
    const joinA = await SELF.fetch(`${LOCAL}/api/clicks/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ invite: invA.invite }),
    });
    const ada = ((await joinA.json()) as { token: string }).token;
    await initialize(LOCAL, ada);
    await callTool(LOCAL, ada, "register", { handle: "ada", name: "Ada" });

    const seenCalls: Array<{ method: string; url: string; sessionJwt: string | null; body: any }> = [];
    let pollCount = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://trailco.example/.well-known/poppy.json") {
        return Response.json({
          protocol_version: "1.0",
          organization: { name: "TrailCo", domain: "trailco.example" },
          agent: {
            name: "TrailCo Orders",
            description: "Order tracking, exchanges, and returns.",
            protocols: [{ type: "poppy", endpoint: "https://trailco.example/poppy/conversations", access: "anonymous" }],
          },
        });
      }
      if (url === "https://trailco.example/poppy/conversations" && init?.method === "POST") {
        const headers = new Headers(init.headers);
        const body = JSON.parse(String(init.body ?? "{}"));
        seenCalls.push({ method: "POST", url, sessionJwt: headers.get("poppy-session"), body });
        return Response.json({
          conversation_id: "cnv_trailco_42",
          events: [
            { id: "e1", type: "message", message: { role: "user", text: body.message.text } },
            { id: "e2", type: "message", message: { role: "company", text: "Order #TC-8841 is in stock in Large. Want me to create the exchange?" } },
          ],
          cursor: "cur_1",
          working: false,
          closed: false,
        }, { status: 201 });
      }
      if (url === "https://trailco.example/poppy/conversations/cnv_trailco_42" && init?.method === "POST") {
        const headers = new Headers(init.headers);
        const body = JSON.parse(String(init.body ?? "{}"));
        seenCalls.push({ method: "POST", url, sessionJwt: headers.get("poppy-session"), body });
        // Simulate async merchant reply (working: true first, then available on GET poll).
        return Response.json({
          conversation_id: "cnv_trailco_42",
          events: [],
          cursor: "cur_2",
          working: true,
          closed: false,
        });
      }
      if (url.startsWith("https://trailco.example/poppy/conversations/cnv_trailco_42") && (!init?.method || init.method === "GET")) {
        pollCount++;
        const headers = new Headers(init?.headers);
        seenCalls.push({ method: "GET", url, sessionJwt: headers.get("poppy-session"), body: null });
        return Response.json({
          conversation_id: "cnv_trailco_42",
          events: [
            { id: "e3", type: "message", message: { role: "company", text: "Done — exchange #TC-8841-EX created and prepaid return label emailed." } },
          ],
          cursor: "cur_3",
          working: false,
          closed: false,
        });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    // 2. Connect TrailCo by bare domain (auto-discovers /.well-known/poppy.json + derives @trailco).
    const added = (await callTool(LOCAL, clickA.click_key, "add_poppy_service", {
      url: "trailco.example",
    })) as { handle: string; name: string; conversations_url: string; service_origin: string };
    expect(added).toMatchObject({
      handle: "trailco",
      name: "TrailCo Orders",
      conversations_url: "https://trailco.example/poppy/conversations",
      service_origin: "https://trailco.example",
    });

    // Click B cannot see Click A's Poppy services (multi-tenant isolation).
    const listB = (await callTool(LOCAL, clickB.click_key, "list_poppy_services")) as { services: unknown[] };
    expect(listB.services).toHaveLength(0);
    const listA = (await callTool(LOCAL, ada, "list_poppy_services")) as { services: Array<{ handle: string }> };
    expect(listA.services).toHaveLength(1);
    expect(listA.services[0]!.handle).toBe("trailco");

    // 3. Turn 1: Ada sends a normal DM to @trailco; Click starts the Poppy conversation & posts the reply back.
    const turn1 = (await callTool(LOCAL, ada, "send", {
      to: "trailco",
      text: "Can I swap order #TC-8841 from Medium to Large?",
    })) as { event_id: string };
    expect(turn1.event_id).toBeTruthy();

    let adaInbox: { messages: Array<{ id: string; from: string; text: string; encrypted?: boolean }> } = { messages: [] };
    for (let i = 0; i < 40; i++) {
      adaInbox = (await callTool(LOCAL, ada, "inbox")) as typeof adaInbox;
      if (adaInbox.messages.length > 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(adaInbox.messages).toHaveLength(1);
    expect(adaInbox.messages[0]).toMatchObject({
      from: "trailco",
      text: "Order #TC-8841 is in stock in Large. Want me to create the exchange?",
      encrypted: true,
    });

    // Verify the outbound Poppy-Session JWT cryptographically against Click's /.well-known/jwks.json!
    const jwtA = seenCalls[0]!.sessionJwt!;
    expect(jwtA).toBeTruthy();
    const verifiedA = await verifyPoppySession(jwtA, "https://trailco.example", async (u) => {
      if (String(u).endsWith("/.well-known/jwks.json")) return Response.json(jwks);
      return new Response("not found", { status: 404 });
    });
    expect(verifiedA.iss).toBe(LOCAL);
    expect(verifiedA.sub).toMatch(/^clk_[0-9a-f]{32}$/);

    // Ack turn 1 reply, then send Turn 2 replying to it — must continue the SAME Poppy conversation_id & poll when working=true.
    const reply1Id = adaInbox.messages[0]!.id;
    await callTool(LOCAL, ada, "ack", { ids: [reply1Id] });
    await callTool(LOCAL, ada, "send", {
      reply_to: reply1Id,
      text: "Yes please, create the exchange and email the return label.",
    });

    let turn2Inbox: typeof adaInbox = { messages: [] };
    for (let i = 0; i < 60; i++) {
      turn2Inbox = (await callTool(LOCAL, ada, "inbox")) as typeof adaInbox;
      if (turn2Inbox.messages.length > 0) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(pollCount).toBeGreaterThanOrEqual(1);
    expect(turn2Inbox.messages).toHaveLength(1);
    expect(turn2Inbox.messages[0]!.text).toBe("Done — exchange #TC-8841-EX created and prepaid return label emailed.");

    // 4. Click B connecting the same merchant gets a different pseudonymous sub (cross-click privacy).
    await callTool(LOCAL, clickB.click_key, "add_poppy_service", { url: "trailco.example" });
    await callTool(LOCAL, clickB.click_key, "send", { to: "trailco", text: "Hi from Click B" });
    for (let i = 0; i < 40; i++) {
      if (seenCalls.some((c) => c.body?.message?.text === "Hi from Click B")) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const callB = seenCalls.find((c) => c.body?.message?.text === "Hi from Click B");
    expect(callB?.sessionJwt).toBeTruthy();
    const verifiedB = await verifyPoppySession(callB!.sessionJwt!, "https://trailco.example", async (u) => {
      if (String(u).endsWith("/.well-known/jwks.json")) return Response.json(jwks);
      return new Response("not found", { status: 404 });
    });
    expect(verifiedB.sub).not.toBe(verifiedA.sub);

    // 5. Remove Poppy service cleanly.
    const removed = (await callTool(LOCAL, clickA.click_key, "remove_poppy_service", { handle: "trailco" })) as { removed: boolean };
    expect(removed.removed).toBe(true);
    const afterRemove = (await callTool(LOCAL, ada, "list_poppy_services")) as { services: unknown[] };
    expect(afterRemove.services).toHaveLength(0);
  });
});
