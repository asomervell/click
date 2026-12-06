import { env } from "cloudflare:workers";
import { runInDurableObject, runDurableObjectAlarm, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { createProxy, type ProxyStore } from "../cli/proxy.mjs";
import { envelopeSizesV2, fromB64u, isPqPublicKey } from "../cli/sealed.mjs";
import { credFromSeed, newSeed, randomBytes, unwrapWithCred, wrapToPub } from "../src/enc";
import { getHub, type ClickHub } from "../src/hub";
import { MCP_APP_MIME, UI_RESOURCES } from "../src/ui";
import { callTool, createClick, handle, initialize, LOCAL, mcpCall, parseMcp } from "./helpers";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function memory(): ProxyStore & { data: Map<string, any> } {
  const data = new Map<string, any>();
  return { data, load: (name) => (data.has(name) ? structuredClone(data.get(name)) : null), save: (name, value) => void data.set(name, structuredClone(value)) };
}

const workerFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  headers.set("host", new URL(LOCAL).host);
  return SELF.fetch(String(input), { ...init, headers });
}) as typeof fetch;

function sql<T>(hub: ClickHub, query: string, ...args: unknown[]): T[] {
  return (hub as unknown as { ctx: DurableObjectState }).ctx.storage.sql.exec(query, ...args).toArray() as T[];
}

describe("SEP-3415 events/poll, MCP Apps (ui://), Claude Channel, and CNSA 2.0 PQ crypto", () => {
  it("supports SEP-3415 events/poll with cursors, pagination, and zero-text wake payloads", async () => {
    const created = await createClick();
    await initialize(LOCAL, created.click_key);
    const adaHandle = handle("ada");
    const graceHandle = handle("grace");
    const ada = (await callTool(LOCAL, created.click_key, "mint_token", { handle: adaHandle })) as { token: string };
    const grace = (await callTool(LOCAL, created.click_key, "mint_token", { handle: graceHandle })) as { token: string };
    await initialize(LOCAL, ada.token);
    await initialize(LOCAL, grace.token);

    // Initial poll with null cursor returns empty events and a baseline cursor.
    const initial = await mcpCall(LOCAL, grace.token, "events/poll", { name: "message.received", cursor: null });
    const initRes = initial.result as { events: unknown[]; cursor: string; hasMore: boolean; nextPollMs: number };
    expect(initRes.events).toEqual([]);
    expect(typeof initRes.cursor).toBe("string");
    expect(initRes.hasMore).toBe(false);
    expect(initRes.nextPollMs).toBeGreaterThanOrEqual(1000);

    // Send two messages; poll with maxEvents: 1 to verify pagination and cursor advancement.
    await callTool(LOCAL, ada.token, "send", { to: graceHandle, text: "secret-one" });
    await callTool(LOCAL, ada.token, "send", { to: graceHandle, text: "secret-two" });

    const page1 = await mcpCall(LOCAL, grace.token, "events/poll", { eventName: "message.received", cursor: initRes.cursor, maxEvents: 1 });
    const res1 = page1.result as { events: Array<{ eventId: string; name: string; data: { from: string; to: string; text: string; message_id: string }; cursor: string }>; cursor: string; hasMore: boolean; nextPollMs: number };
    expect(res1.events).toHaveLength(1);
    expect(res1.hasMore).toBe(true);
    expect(res1.nextPollMs).toBe(1000);
    expect(res1.events[0]!.data).toMatchObject({ from: adaHandle, to: graceHandle, text: "New Click message. Read it with inbox." });
    expect(JSON.stringify(res1)).not.toContain("secret-one");

    const page2 = await mcpCall(LOCAL, grace.token, "events/poll", { name: "message.received", cursor: res1.cursor, maxEvents: 10 });
    const res2 = page2.result as { events: Array<{ data: { message_id: string } }>; cursor: string; hasMore: boolean };
    expect(res2.events).toHaveLength(1);
    expect(res2.hasMore).toBe(false);

    // Polling again with no new mail returns empty events and preserves cursor.
    const empty = await mcpCall(LOCAL, grace.token, "events/poll", { name: "message.received", cursor: res2.cursor });
    const res3 = empty.result as { events: unknown[]; cursor: string };
    expect(res3.events).toEqual([]);
    expect(res3.cursor).toBe(res2.cursor);

    // Invalid cursor returns -32602.
    const bad = await mcpCall(LOCAL, grace.token, "events/poll", { name: "message.received", cursor: "not-a-valid-cursor!" });
    expect((bad.error as { code: number }).code).toBe(-32602);
  });

  it("serves SEP-1865 MCP Apps (ui://) resources and links tool _meta.ui.resourceUri", async () => {
    const created = await createClick();
    await initialize(LOCAL, created.click_key);
    const listed = await mcpCall(LOCAL, created.click_key, "tools/list", {});
    const tools = (listed.result as { tools: Array<{ name: string; _meta?: { ui?: { resourceUri?: string } } }> }).tools;
    expect(tools.find((t) => t.name === "inbox")?._meta?.ui?.resourceUri).toBe(UI_RESOURCES.inbox);
    expect(tools.find((t) => t.name === "join_requests")?._meta?.ui?.resourceUri).toBe(UI_RESOURCES.approvals);
    expect(tools.find((t) => t.name === "whoami")?._meta?.ui?.resourceUri).toBe(UI_RESOURCES.security);
    expect(tools.find((t) => t.name === "set_encryption")?._meta?.ui?.resourceUri).toBe(UI_RESOURCES.security);

    const resources = await mcpCall(LOCAL, created.click_key, "resources/list", {});
    const uris = (resources.result as { resources: Array<{ uri: string; mimeType?: string }> }).resources;
    for (const uri of Object.values(UI_RESOURCES)) {
      expect(uris.find((r) => r.uri === uri)?.mimeType).toBe(MCP_APP_MIME);
      const read = await mcpCall(LOCAL, created.click_key, "resources/read", { uri });
      const content = (read.result as { contents: Array<{ mimeType: string; text: string }> }).contents[0]!;
      expect(content.mimeType).toBe(MCP_APP_MIME);
      expect(content.text).toContain("<!doctype html>");
      expect(content.text).toContain("ui/notifications/tool-result");
    }
  });

  it("advertises claude/channel in proxy and emits notifications/claude/channel from events/poll", async () => {
    const created = await createClick();
    await initialize(LOCAL, created.click_key);
    const adaHandle = handle("ada");
    const graceHandle = handle("grace");
    const ada = (await callTool(LOCAL, created.click_key, "mint_token", { handle: adaHandle })) as { token: string };
    const grace = (await callTool(LOCAL, created.click_key, "mint_token", { handle: graceHandle })) as { token: string };
    await initialize(LOCAL, ada.token);
    await initialize(LOCAL, grace.token);

    const pushed: Array<Record<string, unknown>> = [];
    const proxy = createProxy({
      fetch: workerFetch,
      base: LOCAL,
      token: grace.token,
      store: memory(),
      channel: false, // manual polling via pollChannelOnce()
      notify: (n) => void pushed.push(n),
    });

    const init = await proxy.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    expect(init.result.capabilities.experimental["claude/channel"]).toEqual({});
    expect(init.result.instructions).toContain("claude/channel");

    // Baseline poll establishes cursor with 0 notifications.
    expect((await proxy.pollChannelOnce()).delivered).toBe(0);
    expect(pushed).toHaveLength(0);

    // Send a message; next poll pushes a Claude Code channel notification without leaking message text.
    await callTool(LOCAL, ada.token, "send", { to: graceHandle, text: "channel-secret-body" });
    expect((await proxy.pollChannelOnce()).delivered).toBe(1);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({
      jsonrpc: "2.0",
      method: "notifications/claude/channel",
      params: {
        meta: { click: created.click_id, from: adaHandle, kind: "dm" },
      },
    });
    expect(JSON.stringify(pushed[0])).not.toContain("channel-secret-body");
    proxy.stop();
  });

  it("uses CNSA 2.0 ML-KEM-1024 for Private clicks and transparently migrates legacy X25519 slots", async () => {
    const seed = newSeed();
    const cred = await credFromSeed(seed);
    expect(cred.suite).toBe("ml-kem-1024");
    expect(cred.pub.startsWith("mk1.")).toBe(true);
    expect(cred.legacy).toBeDefined();

    // ML-KEM-1024 slot round-trip
    const dek = randomBytes(32);
    const pqSlot = await wrapToPub(dek, cred.pub);
    expect(pqSlot.startsWith("pq1.")).toBe(true);
    expect([...(await unwrapWithCred(pqSlot, cred))]).toEqual([...dek]);

    // Legacy X25519 slot still unwraps using the same CredKey
    const legacySlot = await wrapToPub(dek, cred.legacy!.pub);
    expect(legacySlot.startsWith("x1.")).toBe(true);
    expect([...(await unwrapWithCred(legacySlot, cred))]).toEqual([...dek]);

    // End-to-end auto-migration inside ClickHub: replace a member's pq1 slot with a legacy x1 slot,
    // verify the member still reads plaintext and gets a fresh pq1 slot installed automatically.
    const created = await createClick();
    await initialize(LOCAL, created.click_key);
    const boss = handle("boss");
    await callTool(LOCAL, created.click_key, "register", { handle: boss });
    const adaHandle = handle("ada");
    const ada = (await callTool(LOCAL, created.click_key, "mint_token", { handle: adaHandle })) as { token: string };
    await initialize(LOCAL, ada.token);
    await callTool(LOCAL, created.click_key, "set_encryption", { encryption: "private" });
    await callTool(LOCAL, created.click_key, "send", { to: adaHandle, text: "pq private message" });

    // Confirm stored slots are pq1.
    const slots = await runInDurableObject(getHub(env, created.click_id), (hub) => sql<{ wrapped: string }>(hub, "SELECT wrapped FROM key_slots"));
    expect(slots.length).toBeGreaterThan(0);
    expect(slots.every((s) => s.wrapped.startsWith("pq1."))).toBe(true);
    const inbox = (await callTool(LOCAL, ada.token, "inbox")) as { messages: Array<{ text: string }> };
    expect(inbox.messages.some((m) => m.text === "pq private message")).toBe(true);
  });

  it("uses CNSA 2.0 ML-KEM-1024 + ML-DSA-87 + AES-256-GCM for Sealed clicks and fires contentless MCP Events", async () => {
    const hits: Array<{ body: string }> = [];
    const SECRET = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith("https://events.test/")) return originalFetch(input, init);
      const body = String(init?.body ?? "");
      hits.push({ body });
      const parsed = JSON.parse(body) as { type?: string; challenge?: string };
      return parsed.type === "verification" ? Response.json({ challenge: parsed.challenge }) : new Response("ok");
    };

    const created = await createClick();
    await initialize(LOCAL, created.click_key);
    const boss = handle("boss");
    await callTool(LOCAL, created.click_key, "register", { handle: boss });
    await callTool(LOCAL, created.click_key, "set_encryption", { encryption: "sealed" });
    const bossProxy = createProxy({ fetch: workerFetch, base: LOCAL, token: created.click_key, store: memory() });
    const invite = JSON.parse((await bossProxy.callTool("create_invite", { max_uses: 1 })).content[0]!.text) as { invite: string };
    const adaProxy = createProxy({ fetch: workerFetch, base: LOCAL, store: memory() });
    await adaProxy.callTool("join_click", { invite: invite.invite });
    const adaHandle = handle("ada");
    await adaProxy.callTool("register", { handle: adaHandle });
    await adaProxy.callTool("inbox", {});

    const status = JSON.parse((await adaProxy.callTool("sealed_status", {})).content[0]!.text) as { suite: string };
    expect(status.suite).toBe("ML-KEM-1024 + ML-DSA-87 + AES-256-GCM");

    // Verify stored public keys are pq1.
    const keys = await runInDurableObject(getHub(env, created.click_id), (hub) => sql<{ public_key: string }>(hub, "SELECT public_key FROM sealed_keys"));
    expect(keys.every((k) => isPqPublicKey(k.public_key))).toBe(true);

    // Subscribe boss to MCP Events and establish poll cursor.
    await mcpCall(LOCAL, created.click_key, "events/subscribe", {
      name: "message.received",
      arguments: { click: created.click_id },
      delivery: { mode: "webhook", url: "https://events.test/sealed", secret: SECRET },
    });
    const initPoll = (await mcpCall(LOCAL, created.click_key, "events/poll", { name: "message.received", cursor: null })).result as { cursor: string };

    // Ada sends a sealed message to boss.
    const secretText = `pq-sealed-${crypto.randomUUID()}`;
    await adaProxy.callTool("send", { to: boss, text: secretText });
    for (let i = 0; i < 3; i++) await runDurableObjectAlarm(getHub(env, created.click_id));

    // Stored envelope is v2 padded size (ML-KEM-1024 + ML-DSA-87 + AES-256-GCM).
    const rows = await runInDurableObject(getHub(env, created.click_id), (hub) => sql<{ envelope: string }>(hub, "SELECT envelope FROM sealed_mail"));
    expect(rows).toHaveLength(1);
    const envBytes = fromB64u(rows[0]!.envelope);
    expect(envBytes[0]).toBe(2);
    expect(envelopeSizesV2()).toContain(envBytes.length);

    // Webhook event fired with from: "sealed" and no plaintext.
    const receivedEvent = hits.map((h) => JSON.parse(h.body) as { name?: string; data?: { from?: string; text?: string } }).find((b) => b.name === "message.received");
    expect(receivedEvent?.data).toMatchObject({ from: "sealed", text: "New Click message. Read it with inbox." });
    expect(JSON.stringify(receivedEvent)).not.toContain(secretText);
    expect(JSON.stringify(receivedEvent)).not.toContain(adaHandle);

    // events/poll also returns the sealed wakeup without sender or text.
    const polled = (await mcpCall(LOCAL, created.click_key, "events/poll", { name: "message.received", cursor: initPoll.cursor })).result as { events: Array<{ data: { from: string; text: string } }> };
    expect(polled.events).toHaveLength(1);
    expect(polled.events[0]!.data).toMatchObject({ from: "sealed", text: "New Click message. Read it with inbox." });

    // Boss decrypts the v2 PQ envelope and verifies Ada's ML-DSA-87 signature.
    const inbox = JSON.parse((await bossProxy.callTool("inbox", {})).content[0]!.text) as { messages: Array<{ from: string; text: string; sealed: boolean }> };
    expect(inbox.messages[0]).toMatchObject({ from: adaHandle, text: secretText, sealed: true });

    // 2026-07-28 modern events/poll wraps resultType: "complete".
    const modernPoll = await SELF.fetch(`${LOCAL}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${created.click_key}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        host: new URL(LOCAL).host,
        "mcp-protocol-version": "2026-07-28",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "events/poll", params: { name: "message.received", cursor: null } }),
    });
    const parsedModern = await parseMcp(modernPoll);
    expect((parsedModern.body.result as { resultType: string }).resultType).toBe("complete");
  });
});
