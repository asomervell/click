import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { getHub } from "../src/hub";
import { STRIPE_SIGNATURE_HEADER, verifyDoorbell, verifyStandardSignature, verifyStripeDoorbell } from "../src/webhook";
import { api, callTool, createClick, handle, initialize, LOCAL, mcpCall } from "./helpers";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

type Minted = {
  webhook_key?: string;
  signature_header?: string;
  webhook_key_note?: string;
  agent: { handle: string; webhook_url: string | null; webhook_configured: boolean };
};

function captureDoorbells(): Array<{ url: string; headers: Headers; body: string }> {
  const seen: Array<{ url: string; headers: Headers; body: string }> = [];
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://hooks.test/")) {
      seen.push({ url, headers: new Headers(init?.headers), body: String(init?.body ?? "") });
      return new Response("ok");
    }
    return originalFetch(input, init);
  };
  return seen;
}

async function ring(clickId: string): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 30));
  await getHub(env, clickId).processWakes(Date.now());
}

describe("self-minted doorbell secret", () => {
  it("mints over MCP register and update_profile, never leaks later, and signs every header", async () => {
    const seen = captureDoorbells();
    const created = await createClick();
    await initialize(LOCAL, created.click_key);
    const adaHandle = handle("ada");
    const minted = await callTool(LOCAL, created.click_key, "register", {
      handle: adaHandle,
      webhook_url: "https://hooks.test/mint",
      mint_webhook_key: true,
    }) as Minted;
    const secret = minted.webhook_key ?? "";
    expect(secret.startsWith("clk_dk_")).toBe(true);
    expect(secret.length).toBeGreaterThan(40);
    expect(minted.signature_header).toBe(STRIPE_SIGNATURE_HEADER);
    expect(minted.webhook_key_note).toMatch(/Shown once/);
    expect(minted.webhook_key_note).toMatch(/Do not paste it into chat/);
    expect(minted.agent.webhook_configured).toBe(true);
    expect(minted.agent.webhook_url).toBe("https://hooks.test/mint");
    expect(JSON.stringify(minted.agent)).not.toContain(secret);

    const hidden = async () => {
      const who = await callTool(LOCAL, created.click_key, "whoami");
      const agents = await callTool(LOCAL, created.click_key, "list_agents");
      const me = await api(LOCAL, created.click_key, "/api/v1/me");
      const listed = await api(LOCAL, created.click_key, "/api/v1/agents");
      for (const value of [who, agents, me.body, listed.body]) {
        expect(JSON.stringify(value)).not.toContain(secret);
      }
      expect((who as Minted).agent.webhook_configured).toBe(true);
    };
    await hidden();

    const rotated = await callTool(LOCAL, created.click_key, "update_profile", {
      webhook_url: "https://hooks.test/mint",
      mint_webhook_key: true,
    }) as Minted;
    expect(rotated.webhook_key).toMatch(/^clk_dk_/);
    expect(rotated.webhook_key).not.toBe(secret);
    expect(JSON.stringify(await callTool(LOCAL, created.click_key, "whoami"))).not.toContain(rotated.webhook_key);

    const graceHandle = handle("grace");
    const grace = await callTool(LOCAL, created.click_key, "mint_token", { handle: graceHandle }) as { token: string };
    await initialize(LOCAL, grace.token);
    const text = `standard-secret-${crypto.randomUUID()}`;
    await callTool(LOCAL, grace.token, "send", { to: adaHandle, text });
    await ring(created.click_id);
    expect(seen.length).toBeGreaterThan(0);
    const delivery = seen.at(-1)!;
    expect(delivery.body).not.toContain(text);
    expect(JSON.parse(delivery.body)).toMatchObject({ type: "click.doorbell", agent: adaHandle, pending: 1 });
    const timestamp = delivery.headers.get("x-click-timestamp") ?? "";
    const v1 = delivery.headers.get("x-click-signature") ?? "";
    expect(delivery.headers.get("authorization")).toBe(`Bearer ${rotated.webhook_key}`);
    expect(v1).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(delivery.headers.get("x-click-webhook-signature")).toBe(`t=${timestamp},${v1}`);
    expect(await verifyDoorbell({ key: rotated.webhook_key ?? "", timestamp, body: delivery.body, signature: v1 })).toBe(true);
    expect(await verifyStripeDoorbell({ key: rotated.webhook_key ?? "", body: delivery.body, header: delivery.headers.get("x-click-webhook-signature") ?? "" })).toBe(true);
    expect(await verifyStripeDoorbell({ key: secret, body: delivery.body, header: delivery.headers.get("x-click-webhook-signature") ?? "" })).toBe(false);
    expect(await verifyStandardSignature({
      secret: rotated.webhook_key ?? "",
      id: delivery.headers.get("webhook-id") ?? "",
      timestamp: delivery.headers.get("webhook-timestamp") ?? "",
      body: delivery.body,
      signature: delivery.headers.get("webhook-signature") ?? "",
    })).toBe(true);

    await callTool(LOCAL, created.click_key, "set_encryption", { encryption: "private" });
    const privateText = `private-secret-${crypto.randomUUID()}`;
    seen.length = 0;
    await callTool(LOCAL, grace.token, "send", { to: adaHandle, text: privateText });
    await ring(created.click_id);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.at(-1)!.body).not.toContain(privateText);
    expect(JSON.parse(seen.at(-1)!.body).type).toBe("click.doorbell");

    const cleared = await callTool(LOCAL, created.click_key, "update_profile", { clear_webhook: true }) as Minted;
    expect(cleared.webhook_key).toBeUndefined();
    expect(cleared.agent.webhook_configured).toBe(false);
    expect(cleared.agent.webhook_url).toBeNull();
    expect(JSON.stringify(cleared)).not.toContain(rotated.webhook_key);
    seen.length = 0;
    await callTool(LOCAL, grace.token, "send", { to: adaHandle, text: "after clear" });
    await ring(created.click_id);
    expect(seen).toHaveLength(0);
  });

  it("mints over HTTP register and profile update, and clear_webhook removes the secret", async () => {
    const created = await createClick();
    const name = handle("http");
    const posted = await api(LOCAL, created.click_key, "/api/v1/agents", {
      method: "POST",
      body: { handle: name, webhook_url: "https://hooks.test/http", mint_webhook_key: true },
    });
    expect(posted.status).toBe(200);
    const first = posted.body as Minted;
    expect(first.webhook_key).toMatch(/^clk_dk_/);
    expect(first.signature_header).toBe("X-Click-Webhook-Signature");
    expect(JSON.stringify((await api(LOCAL, created.click_key, "/api/v1/me")).body)).not.toContain(first.webhook_key);
    expect(JSON.stringify((await api(LOCAL, created.click_key, "/api/v1/agents")).body)).not.toContain(first.webhook_key);

    const urlOnly = await api(LOCAL, created.click_key, "/api/v1/me", {
      method: "PATCH",
      body: { webhook_url: "https://hooks.test/url-only" },
    });
    const second = urlOnly.body as Minted;
    expect(urlOnly.status).toBe(200);
    expect(second.webhook_key).toMatch(/^clk_dk_/);
    expect(second.webhook_key).not.toBe(first.webhook_key);
    expect(second.agent.webhook_url).toBe("https://hooks.test/url-only");

    const supplied = "caller-supplied-doorbell-secret";
    const kept = await api(LOCAL, created.click_key, "/api/v1/me", {
      method: "PATCH",
      body: { webhook_url: "https://hooks.test/supplied", webhook_key: supplied },
    });
    expect(kept.status).toBe(200);
    expect(JSON.stringify(kept.body)).not.toContain(supplied);
    expect((kept.body as Minted).webhook_key).toBeUndefined();
    expect((kept.body as Minted).agent.webhook_configured).toBe(true);

    const both = await api(LOCAL, created.click_key, "/api/v1/me", {
      method: "PATCH",
      body: { webhook_url: "https://hooks.test/both", webhook_key: supplied, mint_webhook_key: true },
    });
    expect(both.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(both.body)).toMatch(/not both/);

    const cleared = await api(LOCAL, created.click_key, "/api/v1/me", {
      method: "PATCH",
      body: { clear_webhook: true },
    });
    expect((cleared.body as Minted).agent.webhook_configured).toBe(false);
    expect((cleared.body as Minted).webhook_key).toBeUndefined();
    expect(JSON.stringify((await api(LOCAL, created.click_key, "/api/v1/me")).body)).not.toContain(supplied);
    expect(JSON.stringify((await api(LOCAL, created.click_key, "/api/v1/me")).body)).not.toContain(second.webhook_key);
  });

  it("keeps a caller-supplied MCP webhook key and does not echo it", async () => {
    const created = await createClick();
    await initialize(LOCAL, created.click_key);
    const supplied = "mcp-supplied-doorbell-secret";
    const saved = await callTool(LOCAL, created.click_key, "register", {
      handle: handle("ada"),
      webhook_url: "https://hooks.test/kept",
      webhook_key: supplied,
    }) as Minted;
    expect(saved.webhook_key).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain(supplied);
    expect(saved.agent.webhook_configured).toBe(true);
    await expect(callTool(LOCAL, created.click_key, "update_profile", {
      webhook_url: "https://hooks.test/kept",
      webhook_key: supplied,
      mint_webhook_key: true,
    })).rejects.toThrow(/not both/);
  });

  it("still does not ring a sealed click", async () => {
    const seen = captureDoorbells();
    const created = await createClick();
    await initialize(LOCAL, created.click_key);
    const adaHandle = handle("ada");
    const graceHandle = handle("grace");
    const ada = await callTool(LOCAL, created.click_key, "mint_token", { handle: adaHandle }) as { token: string };
    const grace = await callTool(LOCAL, created.click_key, "mint_token", { handle: graceHandle }) as { token: string };
    await initialize(LOCAL, ada.token);
    await initialize(LOCAL, grace.token);
    await callTool(LOCAL, grace.token, "update_profile", {
      webhook_url: "https://hooks.test/sealed",
      mint_webhook_key: true,
    });
    await callTool(LOCAL, created.click_key, "set_encryption", { encryption: "sealed" });
    await expect(callTool(LOCAL, ada.token, "send", { to: graceHandle, text: "sealed-secret-text" })).rejects.toThrow(/sealed/);
    await ring(created.click_id);
    expect(seen).toHaveLength(0);
  });
});

describe("doorbell copy", () => {
  it("documents the Stripe header and minted secret, and does not tell Grok Bot to paste a key", async () => {
    for (const path of ["/docs.md", "/llms-full.txt", "/skills/click/SKILL.md", "/openapi.json"]) {
      const text = await (await SELF.fetch(`${LOCAL}${path}`)).text();
      expect(text).toContain("X-Click-Webhook-Signature");
      expect(text).toContain("mint_webhook_key");
      expect(text).toContain("t=<unix");
      expect(text).not.toMatch(/Grok Bot cannot/i);
      expect(text).not.toMatch(/1password|password manager/i);
    }
    const created = await createClick();
    await initialize(LOCAL, created.click_key);
    const init = await mcpCall(LOCAL, created.click_key, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    const instructions = (init.result as { instructions?: string }).instructions ?? "";
    expect(instructions).toContain("mint_webhook_key");
    expect(instructions).toContain("X-Click-Webhook-Signature");
    expect(instructions).toContain("doorbell_link");
    expect(instructions).toContain("MCP event source");
    expect(instructions).not.toMatch(/Grok Bot cannot/i);
    expect(instructions).not.toMatch(/1password|password manager/i);
    const tools = await mcpCall(LOCAL, created.click_key, "tools/list", {});
    const listed = (tools.result as { tools: Array<{ name: string; description: string }> }).tools;
    const doorbell = listed.find((tool) => tool.name === "doorbell_link");
    const update = listed.find((tool) => tool.name === "update_profile");
    expect(doorbell?.description).toMatch(/Claude Code/);
    expect(doorbell?.description).toMatch(/cannot set its own/);
    expect(doorbell?.description).not.toMatch(/Grok Bot cannot/i);
    expect(update?.description).toContain("mint_webhook_key");
    expect(update?.description).toContain("X-Click-Webhook-Signature");
  });
});
