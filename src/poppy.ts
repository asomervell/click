/**
 * Personal Agent Protocol (Poppy) v1.0 conversation endpoint & Poppy-Session JWT verifier.
 *
 * Routes:
 *   - GET  /poppy/conversations               (unauthenticated capability descriptor)
 *   - POST /poppy/conversations               (start a conversation with a Click agent or topic)
 *   - GET  /poppy/conversations/:id           (poll conversation events with optional ?cursor=)
 *   - POST /poppy/conversations/:id           (send a follow-up message in the conversation)
 *   - POST /poppy/conversations/:id/close     (close the conversation)
 *   - DELETE /poppy/conversations/:id         (close the conversation)
 */
import { dispatchA2aRemotes, notifyA2aPush } from "./a2a";
import { loadIdentity, resolveBearer, selectClick, withCred, type Selected } from "./clicks";
import { randomToken, sha256Hex } from "./crypto";
import { getDirectory } from "./directory";
import { credFromSecret } from "./enc";
import { decodeEventCursor, encodeEventCursor } from "./events";
import { getHub } from "./hub";
import { handKeys, openPage, sendMessage } from "./private";
import { ClickError, PRODUCTION_ORIGIN, type Identity } from "./types";
import { parseWebhookUrl, requireHandle } from "./validate";
import { nudgeWaiters } from "./wait";

export const POPPY_VERSION = "1.0";
const CLOCK_SKEW_SEC = 60;
const OUTBOUND_TIMEOUT_MS = 12_000;
const OUTBOUND_POLL_ATTEMPTS = 5;
const OUTBOUND_POLL_DELAY_MS = 800;

function b64uEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function b64uJson(value: unknown): string {
  return b64uEncode(new TextEncoder().encode(JSON.stringify(value)));
}

function b64uToBytes(value: string): Uint8Array {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((value.length + 3) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

function decodeJwtPart<T>(part: string): T {
  return JSON.parse(new TextDecoder().decode(b64uToBytes(part))) as T;
}

type JwkKey = JsonWebKey & { kid?: string; alg?: string; use?: string };

type VerifyAlg = Parameters<SubtleCrypto["verify"]>[0];

async function importVerifyKey(jwk: JwkKey, alg: string): Promise<{ key: CryptoKey; verifyAlg: VerifyAlg }> {
  if (alg === "RS256") {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return { key, verifyAlg: "RSASSA-PKCS1-v1_5" };
  }
  if (alg === "ES256") {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return { key, verifyAlg: { name: "ECDSA", hash: "SHA-256" } };
  }
  if (alg === "ES384") {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-384" }, false, ["verify"]);
    return { key, verifyAlg: { name: "ECDSA", hash: "SHA-384" } };
  }
  if (alg === "EdDSA") {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["verify"]);
    return { key, verifyAlg: "Ed25519" };
  }
  if (alg === "ML-DSA-65" || alg === "ML-DSA-87") {
    const key = await crypto.subtle.importKey("jwk", jwk, alg as unknown as VerifyAlg, false, ["verify"]);
    return { key, verifyAlg: alg as unknown as VerifyAlg };
  }
  throw new ClickError(`Unsupported Poppy-Session JWT algorithm: ${alg}`);
}

/**
 * Verify a Poppy-Session JWT signed by a Personal Agent's delegated key (resolved from its
 * issuer's /.well-known/jwks.json). Returns the verified issuer and pseudonymous sub.
 */
export async function verifyPoppySession(
  token: string,
  expectedOrigin: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ iss: string; sub: string }> {
  const parts = token.trim().split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new ClickError("Invalid Poppy-Session JWT.");
  }
  let header: { alg?: string; kid?: string; jku?: string };
  let payload: { iss?: string; sub?: string; aud?: string | string[]; exp?: number; iat?: number };
  try {
    header = decodeJwtPart(parts[0]);
    payload = decodeJwtPart(parts[1]);
  } catch {
    throw new ClickError("Malformed Poppy-Session JWT.");
  }
  const alg = String(header.alg ?? "");
  const iss = String(payload.iss ?? "").trim();
  const sub = String(payload.sub ?? "").trim();
  if (!alg || !iss || !sub) throw new ClickError("Poppy-Session JWT requires alg, iss, and sub.");

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp === "number" && payload.exp + CLOCK_SKEW_SEC < nowSec) {
    throw new ClickError("Poppy-Session JWT is expired.");
  }
  if (typeof payload.iat === "number" && payload.iat - CLOCK_SKEW_SEC > nowSec) {
    throw new ClickError("Poppy-Session JWT iat is in the future.");
  }
  if (payload.aud !== undefined) {
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    const host = new URL(expectedOrigin).hostname;
    if (!auds.some((a) => a === expectedOrigin || a === host)) {
      throw new ClickError("Poppy-Session JWT audience mismatch.");
    }
  }

  // Resolve issuer JWKS over validated public HTTPS (no SSRF, no arbitrary jku host).
  const issUrl = iss.startsWith("http://") || iss.startsWith("https://") ? iss : `https://${iss}`;
  const issParsed = parseWebhookUrl(issUrl);
  let jwksUrl = `${issParsed.origin}/.well-known/jwks.json`;
  if (typeof header.jku === "string" && header.jku.trim()) {
    const jkuParsed = parseWebhookUrl(header.jku.trim());
    if (jkuParsed.origin !== issParsed.origin) {
      throw new ClickError("Poppy-Session jku origin must match iss.");
    }
    jwksUrl = jkuParsed.toString();
  }

  const res = await fetchImpl(jwksUrl, {
    method: "GET",
    redirect: "manual",
    signal: AbortSignal.timeout(5_000),
    headers: { accept: "application/json", "user-agent": "Click-Poppy/1" },
  });
  if (!res.ok) throw new ClickError(`Could not fetch Poppy-Session JWKS (HTTP ${res.status}).`);
  const jwks = (await res.json()) as { keys?: JwkKey[] };
  const keys = Array.isArray(jwks.keys) ? jwks.keys : [];
  const candidates = header.kid ? keys.filter((k) => k.kid === header.kid) : keys;
  if (candidates.length === 0) throw new ClickError("No matching key in Poppy-Session JWKS.");

  const signingInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const sigBytes = b64uToBytes(parts[2]);

  for (const jwk of candidates) {
    try {
      const { key, verifyAlg } = await importVerifyKey(jwk, alg);
      const valid = await crypto.subtle.verify(verifyAlg, key, sigBytes, signingInput);
      if (valid) return { iss, sub };
    } catch {
      // Try next candidate key.
    }
  }
  throw new ClickError("Poppy-Session JWT signature verification failed.");
}

async function authenticatePoppy(
  request: Request,
  env: Env,
): Promise<{ identity: Identity; props: Selected; poppySub: string | null } | Response> {
  const origin = new URL(request.url).origin;
  const sessionHeader = request.headers.get("poppy-session")?.trim();
  let poppySub: string | null = null;
  if (sessionHeader) {
    try {
      const verified = await verifyPoppySession(sessionHeader, origin);
      poppySub = `${verified.iss}:${verified.sub}`;
    } catch (error) {
      return Response.json(
        { error: "invalid_poppy_session", detail: error instanceof Error ? error.message : "Invalid Poppy-Session header." },
        { status: 401, headers: { "poppy-version": POPPY_VERSION } },
      );
    }
  }

  const auth = request.headers.get("authorization") ?? "";
  const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  if (!token) {
    return Response.json(
      {
        protocol: "poppy",
        version: POPPY_VERSION,
        access: "session",
        detail: "A Click session is one click's mailbox. Authenticate with OAuth or a Click bearer token.",
      },
      {
        status: 401,
        headers: {
          "poppy-version": POPPY_VERSION,
          "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
        },
      },
    );
  }
  const home = await resolveBearer(env, token, request);
  if (!home) return Response.json({ error: "Unauthorized" }, { status: 401, headers: { "poppy-version": POPPY_VERSION } });
  const loaded = await loadIdentity(env, home);
  const identity = loaded ? await withCred(loaded, home) : null;
  if (!identity) return Response.json({ error: "Unauthorized" }, { status: 401, headers: { "poppy-version": POPPY_VERSION } });

  const url = new URL(request.url);
  const clickHint = request.headers.get("x-click-id") ?? url.searchParams.get("click");
  const props = selectClick(identity, clickHint);
  return { identity, props, poppySub };
}

function formatPoppyEvents(
  events: Array<{ id: string; from: string; text: string; created_at: number; reply_to: string | null }>,
  callerHandle: string | null,
) {
  return events.map((ev) => ({
    id: `evt_${ev.id}`,
    type: "message",
    created_at: new Date(ev.created_at).toISOString(),
    message: {
      id: ev.id,
      role: ev.from === callerHandle ? "user" : "company",
      author: { type: "agent", handle: ev.from },
      text: ev.text,
    },
  }));
}

async function resolvePoppyTarget(
  env: Env,
  props: Selected,
  body: Record<string, unknown>,
): Promise<{ to?: string; topic?: string }> {
  const rawTopic = typeof body.topic === "string" && body.topic.trim() ? body.topic.trim() : null;
  if (rawTopic) return { topic: requireHandle(rawTopic, "topic") };
  const rawTo = typeof body.to === "string" ? body.to : typeof body.recipient === "string" ? body.recipient : typeof body.agent === "string" ? body.agent : null;
  if (rawTo && rawTo.trim()) return { to: requireHandle(rawTo.replace(/^@/, ""), "to") };

  const hub = getHub(env, props.clickId);
  const [me, listed] = await Promise.all([hub.whoami(props), hub.listAgents()]);
  const myHandle = me.agent?.handle ?? null;
  const others = listed.filter((a) => a.handle !== myHandle);
  if (others.length === 1) return { to: others[0]!.handle };
  if (others.length === 0) throw new ClickError("No recipient agent in this click. Register another agent or pass to/topic.");
  throw new ClickError(`Multiple agents in this click (${others.map((a) => "@" + a.handle).join(", ")}). Pass "to" or "topic".`);
}

function extractPoppyMessageText(body: Record<string, unknown>): string {
  const msg = body.message;
  if (msg && typeof msg === "object" && typeof (msg as { text?: unknown }).text === "string") {
    return (msg as { text: string }).text.trim();
  }
  if (typeof body.text === "string") return body.text.trim();
  return "";
}

export async function handlePoppy(request: Request, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path !== "/poppy/conversations" && !path.startsWith("/poppy/conversations/")) return null;

  // Unauthenticated GET/HEAD on /poppy/conversations returns the protocol capability descriptor.
  if (path === "/poppy/conversations" && (request.method === "GET" || request.method === "HEAD") && !request.headers.has("authorization")) {
    return Response.json(
      {
        protocol: "poppy",
        version: POPPY_VERSION,
        access: "session",
        detail: "A Click session is one click's mailbox. Authenticate with OAuth or a Click bearer token to start or poll conversations at /poppy/conversations.",
      },
      {
        status: 200,
        headers: { allow: "GET, HEAD, POST", "poppy-version": POPPY_VERSION },
      },
    );
  }

  const auth = await authenticatePoppy(request, env);
  if (auth instanceof Response) return auth;
  const { identity, props, poppySub } = auth;
  const hub = getHub(env, props.clickId);

  try {
    // POST /poppy/conversations — start a conversation
    if (path === "/poppy/conversations" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const text = extractPoppyMessageText(body);
      if (!text) throw new ClickError("message.text is required.");
      const target = await resolvePoppyTarget(env, props, body);
      const sent = await sendMessage(env, props, identity.cred, { text, ...target });
      nudgeWaiters(props.clickId);
      ctx.waitUntil(hub.processWakes(Date.now(), props.clickId).catch(() => undefined));

      const convId = `cnv_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
      await hub.poppyCreateConversation(props, {
        id: convId,
        poppySub,
        targetHandle: target.to ?? null,
        topic: target.topic ?? null,
        rootEventId: sent.event_id,
      });

      const me = await hub.whoami(props);
      const fromHandle = me.agent?.handle ?? "poppy-agent";
      ctx.waitUntil(dispatchA2aRemotes(env, ctx, props.clickId, fromHandle, sent.event_id, text, sent.recipients));
      ctx.waitUntil(dispatchPoppyRemotes(env, ctx, props.clickId, fromHandle, sent.event_id, undefined, text, sent.recipients, url.origin));

      const conv = await hub.poppyGetConversation(props, convId, { limit: 50 });
      const opened = conv ? await openPage(env, props, identity.cred, conv.events, (ev) => ev.id) : [];
      const formatted = formatPoppyEvents(opened, conv?.caller_handle ?? fromHandle);
      const last = opened.at(-1);
      return Response.json(
        {
          conversation_id: convId,
          events: formatted,
          cursor: last ? encodeEventCursor(last.created_at, last.id) : null,
          has_more: false,
          working: true,
          closed: false,
        },
        { status: 201, headers: { "poppy-version": POPPY_VERSION } },
      );
    }

    // Close route: POST /poppy/conversations/:id/close
    const closeMatch = /^\/poppy\/conversations\/([^/]+)\/close$/.exec(path);
    if (closeMatch && request.method === "POST") {
      const convId = decodeURIComponent(closeMatch[1] ?? "");
      const closed = await hub.poppyCloseConversation(props, convId);
      return Response.json({ conversation_id: closed.id, closed: true }, { headers: { "poppy-version": POPPY_VERSION } });
    }

    // Single conversation routes: /poppy/conversations/:id
    const convMatch = /^\/poppy\/conversations\/([^/]+)$/.exec(path);
    if (convMatch) {
      const convId = decodeURIComponent(convMatch[1] ?? "");

      if (request.method === "DELETE") {
        const closed = await hub.poppyCloseConversation(props, convId);
        return Response.json({ conversation_id: closed.id, closed: true }, { headers: { "poppy-version": POPPY_VERSION } });
      }

      if (request.method === "GET") {
        const rawCursor = url.searchParams.get("cursor");
        let afterTs: number | null = null;
        let afterId: string | null = null;
        if (rawCursor) {
          const decoded = decodeEventCursor(rawCursor);
          afterTs = decoded.ts;
          afterId = decoded.id;
        }
        const limit = Math.min(Math.max(1, Number(url.searchParams.get("limit") ?? "50") || 50), 100);
        const conv = await hub.poppyGetConversation(props, convId, { afterTs, afterId, limit });
        if (!conv) return Response.json({ error: "Conversation not found." }, { status: 404, headers: { "poppy-version": POPPY_VERSION } });
        const hasMore = conv.events.length > limit;
        const slice = conv.events.slice(0, limit);
        const opened = await openPage(env, props, identity.cred, slice, (ev) => ev.id);
        const formatted = formatPoppyEvents(opened, conv.caller_handle);
        const last = opened.at(-1);
        const latestIsReply = opened.some((ev) => ev.from !== conv.caller_handle);
        return Response.json(
          {
            conversation_id: conv.id,
            events: formatted,
            cursor: last ? encodeEventCursor(last.created_at, last.id) : rawCursor ?? null,
            has_more: hasMore,
            working: !conv.closed && !latestIsReply,
            closed: conv.closed,
          },
          { headers: { "poppy-version": POPPY_VERSION } },
        );
      }

      if (request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        const text = extractPoppyMessageText(body);
        if (!text) throw new ClickError("message.text is required.");
        const conv = await hub.poppyGetConversation(props, convId, { limit: 1 });
        if (!conv) return Response.json({ error: "Conversation not found." }, { status: 404, headers: { "poppy-version": POPPY_VERSION } });
        if (conv.closed) throw new ClickError("This conversation is closed.");

        const target = conv.target_handle ? { to: conv.target_handle } : conv.topic ? { topic: conv.topic } : {};
        const sent = await sendMessage(env, props, identity.cred, { text, ...target, reply_to: conv.root_event_id });
        await hub.poppyTouchConversation(props, convId);
        nudgeWaiters(props.clickId);
        ctx.waitUntil(hub.processWakes(Date.now(), props.clickId).catch(() => undefined));

        const me = await hub.whoami(props);
        const fromHandle = me.agent?.handle ?? "poppy-agent";
        ctx.waitUntil(notifyA2aPush(env, props.clickId, conv.root_event_id, sent.event_id, fromHandle));
        ctx.waitUntil(dispatchA2aRemotes(env, ctx, props.clickId, fromHandle, sent.event_id, text, sent.recipients));
        ctx.waitUntil(dispatchPoppyRemotes(env, ctx, props.clickId, fromHandle, sent.event_id, conv.root_event_id, text, sent.recipients, url.origin));

        const refreshed = await hub.poppyGetConversation(props, convId, { limit: 50 });
        const opened = refreshed ? await openPage(env, props, identity.cred, refreshed.events, (ev) => ev.id) : [];
        const last = opened.at(-1);
        return Response.json(
          {
            conversation_id: convId,
            events: formatPoppyEvents(opened, refreshed?.caller_handle ?? fromHandle),
            cursor: last ? encodeEventCursor(last.created_at, last.id) : null,
            has_more: false,
            working: true,
            closed: false,
          },
          { status: 200, headers: { "poppy-version": POPPY_VERSION } },
        );
      }
    }

    return Response.json({ error: "Unknown Poppy route." }, { status: 404, headers: { "poppy-version": POPPY_VERSION } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Poppy request failed.";
    const status = /not found/i.test(message) ? 404 : 400;
    return Response.json({ error: message }, { status, headers: { "poppy-version": POPPY_VERSION } });
  }
}

// ---- Outbound Poppy: Click JWKS, Poppy-Session minting & virtual @handle bridge ----

/** Serve Click's public signing keys at /.well-known/jwks.json so external Poppy services can verify Poppy-Session JWTs. */
export async function handleJwks(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== "/.well-known/jwks.json") return null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  }
  const jwks = await getDirectory(env).getJwks();
  return Response.json(jwks, {
    headers: {
      "cache-control": "public, max-age=300",
      "access-control-allow-origin": "*",
    },
  });
}

/** Mint a signed EdDSA Poppy-Session JWT with a privacy-preserving pseudonymous sub scoped to (clickId, audienceOrigin). */
export async function mintPoppySession(
  env: Env,
  issuerOrigin: string,
  clickId: string,
  audienceOrigin: string,
): Promise<string> {
  const { kid, privateJwk } = await getDirectory(env).getPoppySigningKey();
  const signingKey = await crypto.subtle.importKey("jwk", privateJwk, { name: "Ed25519" }, false, ["sign"]);
  const now = Math.floor(Date.now() / 1000);
  const subHash = await sha256Hex(`poppy-sub:${clickId}:${audienceOrigin}`);
  const header = b64uJson({ alg: "EdDSA", typ: "JWT", kid });
  const payload = b64uJson({
    iss: issuerOrigin || PRODUCTION_ORIGIN,
    sub: `clk_${subHash.slice(0, 32)}`,
    aud: audienceOrigin,
    iat: now,
    exp: now + 300,
  });
  const signingInput = new TextEncoder().encode(`${header}.${payload}`);
  const sig = await crypto.subtle.sign("Ed25519", signingKey, signingInput);
  return `${header}.${payload}.${b64uEncode(new Uint8Array(sig))}`;
}

function normalizePoppyUrl(raw: string): URL {
  const trimmed = raw.trim();
  if (!trimmed) throw new ClickError("Provide a Poppy domain or URL (for example, trailco.com or https://trailco.com/.well-known/poppy.json).");
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return parseWebhookUrl(withScheme);
}

function deriveHandleFromHost(host: string): string {
  const clean = host.toLowerCase().replace(/^www\./, "");
  const parts = clean.split(".").filter(Boolean);
  const generic = new Set(["api", "poppy", "agent", "agents", "chat", "support", "app", "shop", "www"]);
  const pick = parts.find((p) => !generic.has(p)) ?? parts[0] ?? "service";
  const normalized = pick.replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "").slice(0, 32);
  return normalized.length >= 2 ? normalized : "service";
}

function extractConversationsEndpoint(manifest: Record<string, unknown>, baseOrigin: string): string | null {
  const agent = manifest.agent as { protocols?: unknown } | undefined;
  if (Array.isArray(agent?.protocols)) {
    const poppyProto = agent.protocols.find(
      (p) => p && typeof p === "object" && (p as { type?: unknown }).type === "poppy" && typeof (p as { endpoint?: unknown }).endpoint === "string",
    ) as { endpoint: string } | undefined;
    if (poppyProto?.endpoint.trim()) return new URL(poppyProto.endpoint.trim(), baseOrigin).toString();
  }
  const endpoints = manifest.endpoints as { conversations?: unknown } | undefined;
  if (typeof endpoints?.conversations === "string" && endpoints.conversations.trim()) {
    return new URL(endpoints.conversations.trim(), baseOrigin).toString();
  }
  if (typeof manifest.conversations_url === "string" && manifest.conversations_url.trim()) {
    return new URL(manifest.conversations_url.trim(), baseOrigin).toString();
  }
  if (typeof manifest.conversations === "string" && manifest.conversations.trim()) {
    return new URL(manifest.conversations.trim(), baseOrigin).toString();
  }
  return null;
}

export async function addPoppyService(
  env: Env,
  props: Selected,
  actorCred: import("./enc").CredKey | undefined | null,
  input: { url: string; handle?: string; conversations_url?: string; name?: string; description?: string; auth_token?: string },
  fetchImpl: typeof fetch = globalThis.fetch,
) {
  const parsed = normalizePoppyUrl(String(input.url ?? ""));
  const serviceOrigin = parsed.origin;
  const looksLikeConversations = /\/poppy\/conversations\/?$/i.test(parsed.pathname);
  const manifestUrl = parsed.pathname.endsWith("/.well-known/poppy.json")
    ? parsed.toString()
    : `${serviceOrigin}/.well-known/poppy.json`;

  let conversationsUrl = input.conversations_url
    ? normalizePoppyUrl(String(input.conversations_url)).toString()
    : looksLikeConversations
      ? parsed.toString()
      : `${serviceOrigin}/poppy/conversations`;
  let name = input.name;
  let description = input.description;

  // Auto-discover endpoint, name, and description from /.well-known/poppy.json when available.
  if (!input.conversations_url && !looksLikeConversations) {
    try {
      const res = await fetchImpl(manifestUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(5_000),
        headers: { accept: "application/json", "user-agent": "Click-Poppy/1" },
      });
      if (res.ok) {
        const manifest = (await res.json()) as Record<string, unknown>;
        const discovered = extractConversationsEndpoint(manifest, serviceOrigin);
        if (discovered) conversationsUrl = parseWebhookUrl(discovered).toString();
        const agent = manifest.agent as { name?: unknown; description?: unknown } | undefined;
        const org = manifest.organization as { name?: unknown } | undefined;
        if (!name) {
          const candidate = typeof agent?.name === "string" ? agent.name : typeof org?.name === "string" ? org.name : typeof manifest.name === "string" ? manifest.name : null;
          if (candidate?.trim()) name = candidate.trim().slice(0, 80);
        }
        if (!description) {
          const candidate = typeof agent?.description === "string" ? agent.description : typeof manifest.description === "string" ? manifest.description : null;
          if (candidate?.trim()) description = candidate.trim().slice(0, 500);
        }
      }
    } catch {
      // Fall back to standard <origin>/poppy/conversations.
    }
  }

  const handle = input.handle?.trim()
    ? requireHandle(input.handle.replace(/^@/, ""))
    : requireHandle(deriveHandleFromHost(parsed.hostname));

  const credSecret = randomToken("clk_poppy_");
  const added = await getHub(env, props.clickId).addPoppyRemote(props, {
    handle,
    name,
    description,
    manifestUrl,
    conversationsUrl,
    serviceOrigin,
    authToken: input.auth_token ?? null,
    credSecret,
  });
  await handKeys(env, props, actorCred, added.principal_id, [await credFromSecret(credSecret)]);
  return {
    handle: added.handle,
    name: added.name,
    description: added.description,
    manifest_url: added.manifest_url,
    conversations_url: added.conversations_url,
    service_origin: added.service_origin,
    auth_configured: added.auth_configured,
    note: `Poppy service @${added.handle} connected. Any agent in this click can now DM @${added.handle} with normal Click send — Click signs a Poppy-Session JWT, continues conversations per thread, and delivers replies right back to the click.`,
  };
}

/** Extract company/agent reply texts and conversation metadata from a Poppy v1.0 response payload. */
export function extractPoppyCompanyReplies(payload: unknown): {
  conversationId: string | null;
  replies: string[];
  cursor: string | null;
  working: boolean;
  closed: boolean;
} {
  if (!payload || typeof payload !== "object") {
    return { conversationId: null, replies: [], cursor: null, working: false, closed: false };
  }
  const p = payload as Record<string, unknown>;
  const conversationId =
    typeof p.conversation_id === "string" ? p.conversation_id
      : typeof p.id === "string" ? p.id
        : null;
  const cursor = typeof p.cursor === "string" ? p.cursor : null;
  const working = p.working === true;
  const closed = p.closed === true;
  const replies: string[] = [];

  const collectMessage = (msg: unknown) => {
    if (!msg || typeof msg !== "object") return;
    const m = msg as { role?: unknown; text?: unknown; content?: unknown };
    if (m.role === "user" || m.role === "customer") return;
    const text = typeof m.text === "string" ? m.text.trim() : typeof m.content === "string" ? m.content.trim() : "";
    if (text) replies.push(text);
  };

  if (Array.isArray(p.events)) {
    for (const ev of p.events) {
      if (!ev || typeof ev !== "object") continue;
      const e = ev as { type?: unknown; message?: unknown; role?: unknown; text?: unknown };
      if (e.message) collectMessage(e.message);
      else if (e.type === "message" || e.text) collectMessage(e);
    }
  } else if (Array.isArray(p.messages)) {
    for (const m of p.messages) collectMessage(m);
  } else if (p.message) {
    collectMessage(p.message);
  }

  return { conversationId, replies, cursor, working, closed };
}

/** Forward messages addressed to bridged Poppy service @handles and post replies back into the Click thread. */
export async function dispatchPoppyRemotes(
  env: Env,
  ctx: ExecutionContext,
  clickId: string,
  fromHandle: string,
  eventId: string,
  replyToId: string | undefined,
  text: string,
  recipients: string[],
  issuerOrigin: string = PRODUCTION_ORIGIN,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<void> {
  if (recipients.length === 0) return;
  try {
    const hub = getHub(env, clickId);
    const remotes = await hub.poppyRemotesForHandles(recipients);
    if (remotes.length === 0) return;
    const threadRootId = replyToId ? await hub.resolveThreadRoot(replyToId) : eventId;

    await Promise.all(
      remotes.map(async (remote) => {
        if (remote.handle === fromHandle) return;
        const sessionJwt = await mintPoppySession(env, issuerOrigin, clickId, remote.service_origin);
        const headers: Record<string, string> = {
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": "Click-Poppy/1",
          "poppy-version": POPPY_VERSION,
          "poppy-session": sessionJwt,
        };
        if (remote.auth_token) headers.authorization = `Bearer ${remote.auth_token}`;

        const existing = await hub.getPoppyOutboundThread(remote.handle, threadRootId);
        const baseUrl = remote.conversations_url.replace(/\/+$/, "");
        const targetUrl = existing ? `${baseUrl}/${encodeURIComponent(existing.conversation_id)}` : baseUrl;

        const res = await fetchImpl(targetUrl, {
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
          headers,
          body: JSON.stringify({ message: { text } }),
        });
        if (!res.ok) return;

        let parsed = extractPoppyCompanyReplies(await res.json().catch(() => null));
        const convId = parsed.conversationId ?? existing?.conversation_id ?? null;
        let cursor = parsed.cursor ?? existing?.last_cursor ?? null;
        let replies = parsed.replies;

        if (convId) {
          await hub.savePoppyOutboundThread(remote.handle, threadRootId, convId, cursor);
        }

        // If the remote Poppy service accepted the turn and is still working, poll briefly for its reply.
        if (replies.length === 0 && convId && parsed.working && !parsed.closed) {
          for (let attempt = 0; attempt < OUTBOUND_POLL_ATTEMPTS; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, OUTBOUND_POLL_DELAY_MS));
            const pollUrl = new URL(`${baseUrl}/${encodeURIComponent(convId)}`);
            if (cursor) pollUrl.searchParams.set("cursor", cursor);
            const pollRes = await fetchImpl(pollUrl.toString(), {
              method: "GET",
              redirect: "manual",
              signal: AbortSignal.timeout(5_000),
              headers,
            }).catch(() => null);
            if (!pollRes || !pollRes.ok) break;
            const polled = extractPoppyCompanyReplies(await pollRes.json().catch(() => null));
            if (polled.cursor) {
              cursor = polled.cursor;
              await hub.savePoppyOutboundThread(remote.handle, threadRootId, convId, cursor);
            }
            if (polled.replies.length > 0) {
              replies = polled.replies;
              break;
            }
            if (!polled.working || polled.closed) break;
          }
        }

        if (replies.length === 0) return;
        const replyText = replies.join("\n\n").slice(0, 8000);
        const remoteProps = { principalId: remote.principal_id, clickId, role: "member" as const };
        const remoteCred = await credFromSecret(remote.cred_secret);
        const replied = await sendMessage(env, remoteProps, remoteCred, { text: replyText, to: fromHandle, reply_to: eventId });
        nudgeWaiters(clickId);
        ctx.waitUntil(hub.processWakes(Date.now(), clickId).catch(() => undefined));
        ctx.waitUntil(notifyA2aPush(env, clickId, eventId, replied.event_id, remote.handle, fetchImpl));
      }),
    );
  } catch (error) {
    console.error(JSON.stringify({ message: "poppy_outbound_failed", error: error instanceof Error ? error.message : "error" }));
  }
}
