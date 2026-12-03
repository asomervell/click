import { describe, expect, it } from "vitest";
import { hmacSha256Hex } from "../src/crypto";
import { postDoorbell, retryDelayMs, signDoorbell, STRIPE_SIGNATURE_HEADER, stripeDoorbellSignature, verifyDoorbell, verifyStripeDoorbell } from "../src/webhook";

describe("webhook signing", () => {
  it("verifies a doorbell and rejects a stale timestamp", async () => {
    const body = JSON.stringify({ type: "click.doorbell", agent: "ada", pending: 2 });
    const timestamp = "1700000000";
    const signature = await signDoorbell("sekret-key", timestamp, body);
    expect(await verifyDoorbell({
      key: "sekret-key",
      timestamp,
      body,
      signature,
      now: 1700000000 * 1000,
    })).toBe(true);
    expect(await verifyDoorbell({
      key: "sekret-key",
      timestamp,
      body,
      signature,
      now: 1700000000 * 1000 + 6 * 60 * 1000,
    })).toBe(false);
    expect(await verifyDoorbell({
      key: "other-key",
      timestamp,
      body,
      signature,
      now: 1700000000 * 1000,
    })).toBe(false);
  });

  it("posts the signed body and does not follow redirects", async () => {
    let seen: RequestInit | undefined;
    const fetchImpl = async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen = init;
      return new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } });
    };
    const outcome = await postDoorbell(
      { handle: "ada", pending: 1, url: "https://hooks.test/ring", key: "sekret-key" },
      fetchImpl,
    );
    expect(outcome).toEqual({ ok: false, error: "HTTP 302" });
    const headers = new Headers(seen?.headers);
    expect(headers.get("authorization")).toBe("Bearer sekret-key");
    expect(seen?.redirect).toBe("manual");
    const body = String(seen?.body ?? "");
    const timestamp = headers.get("x-click-timestamp") ?? "";
    expect(headers.get("x-click-signature")).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(headers.get("x-click-signature")).not.toMatch(/^t=/);
    expect(headers.get("x-click-webhook-signature")).toBe(`t=${timestamp},${headers.get("x-click-signature")}`);
    expect(headers.get("webhook-id")).toMatch(/^msg_/);
    expect(headers.get("webhook-timestamp")).toBe(timestamp);
    expect(headers.get("webhook-signature")).toMatch(/^v1,/);
    expect(await verifyDoorbell({
      key: "sekret-key",
      timestamp,
      body,
      signature: headers.get("x-click-signature") ?? "",
    })).toBe(true);
    expect(await verifyStripeDoorbell({
      key: "sekret-key",
      body,
      header: headers.get("x-click-webhook-signature") ?? "",
    })).toBe(true);
  });

  it("verifies the combined Stripe-style header against timestamp.body", async () => {
    const body = JSON.stringify({ type: "click.doorbell", agent: "ada", pending: 1 });
    const timestamp = "1700000000";
    const header = await stripeDoorbellSignature("sekret-key", timestamp, body);
    const mac = await hmacSha256Hex("sekret-key", `${timestamp}.${body}`);
    expect(STRIPE_SIGNATURE_HEADER).toBe("X-Click-Webhook-Signature");
    expect(header).toBe(`t=${timestamp},v1=${mac}`);
    expect(header).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(await verifyStripeDoorbell({ key: "sekret-key", body, header, now: 1700000000 * 1000 })).toBe(true);
    expect(await verifyStripeDoorbell({ key: "other-key", body, header, now: 1700000000 * 1000 })).toBe(false);
    expect(await verifyStripeDoorbell({ key: "sekret-key", body: `${body} `, header, now: 1700000000 * 1000 })).toBe(false);
    expect(await verifyStripeDoorbell({ key: "sekret-key", body, header, now: 1700000000 * 1000 + 6 * 60 * 1000 })).toBe(false);
    expect(await verifyStripeDoorbell({ key: "sekret-key", body, header: `v1=${mac}`, now: 1700000000 * 1000 })).toBe(false);
    expect(await verifyStripeDoorbell({ key: "sekret-key", body, header: `t=${timestamp},v1=${"ab".repeat(32)}`, now: 1700000000 * 1000 })).toBe(false);
    expect(await signDoorbell("sekret-key", timestamp, body)).toBe(`v1=${mac}`);
  });

  it("backs off and then stops", () => {
    expect(retryDelayMs(1)).toBe(15_000);
    expect(retryDelayMs(4)).toBe(1_800_000);
    expect(retryDelayMs(5)).toBeNull();
  });
});
