import {
  deleteClick,
  purgeClick,
  type Identity,
  joinWithInvite,
  joinWithInviteToken,
  listClicks,
  loadIdentity,
  renameClick,
  resolveBearer,
  rotateClickKey,
  selectClick,
  startCreateClick,
  verifyCreateClick,
  withCred,
} from "./clicks";
import { credFromSecret, credFromSeed } from "./enc";
import { applyEncryption, attachInviteKey, enableSealed, encryptionChoice, handKeys, sendMessage, startFresh, unlock, wantsPrivate } from "./private";
import { addA2aAgent, dispatchA2aRemotes, notifyA2aPush } from "./a2a";
import { addPoppyService, dispatchPoppyRemotes } from "./poppy";
import { acceptAdd, addMember, approveJoin, declineJoin, deleteIdentity, joinRequests, openToJoin, registerWithAccountHandle, renameHandle, requestJoin, signupOverHttp } from "./agents";
import { ownerKeyMatches } from "./crypto";
import { getDirectory } from "./directory";
import { doorbellLink } from "./doorbell";
import { getHub } from "./hub";
import { ackAcross, historyAcross, inboxAcross, routeSend, waitAcross } from "./routing";
import { nudgeWaiters } from "./wait";
import { ClickError } from "./types";
import { cleanLabel } from "./validate";

export async function handleHttpApi(request: Request, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  const url = new URL(request.url);
  const path = versionedPath(url.pathname);
  if (!path) return null;
  if (path === "/api" && (request.method === "GET" || request.method === "HEAD")) return apiIndex(url.origin);
  try {
    const header = request.headers.get("authorization") ?? "";
    const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    const home = token ? await resolveBearer(env, token, request) : null;
    if (request.method === "POST" && path === "/api/clicks") {
      const body = await readJson(request);
      // A signed-in agent that creates a click gets it added to its own memberships.
      const accountId = home && home.role !== "operator" ? home.principalId : null;
      const cred = home?.cred && accountId ? await credFromSeed(home.cred.seed, "cred") : null;
      const started = await startCreateClick(env, { email: String(body.email ?? ""), name: body.name, request, accountId, origin: url.origin, encryption: encryptionChoice(body.encryption) === "private", cred });
      return json(started, started.status === "created" ? 201 : 202);
    }
    if (request.method === "POST" && path === "/api/clicks/verify") {
      const body = await readJson(request);
      const cred = home?.cred && home.role !== "operator" ? await credFromSeed(home.cred.seed, home.cred.kind) : undefined;
      const mode = encryptionChoice(body.encryption);
      const created = await verifyCreateClick(env, String(body.pending_id ?? ""), String(body.code ?? ""), url.origin, { encryption: mode === "private", cred, accountId: home && home.role !== "operator" ? home.principalId : null });
      if (mode !== "sealed") return json(created, 201);
      const sealed = await enableSealed(env, { principalId: created.principal_id, clickId: created.click_id, role: "admin" });
      return json({ ...created, encryption: "sealed", encryption_note: sealed.note }, 201);
    }
    if (request.method === "POST" && path === "/api/clicks/join") {
      const body = await readJson(request);
      if (body.click_key != null && body.invite == null) {
        throw new ClickError("Joining with the click key was removed: the key is the admin credential. Ask the click admin for an invite and send {\"invite\":\"clk_inv_...\"}.");
      }
      const label = cleanLabel(body.label);
      if (home && home.role !== "operator") {
        const loaded = await loadIdentity(env, home);
        const identity = loaded ? await withCred(loaded, home) : null;
        if (!identity) return problem(401, "Unauthorized", "unauthorized");
        const joined = await joinWithInvite(env, String(body.invite ?? ""), label, identity.accountId, identity.cred);
        const handle = await registerWithAccountHandle(env, identity, joined);
        return json({ click_id: joined.clickId, name: joined.clickName, principal_id: joined.principalId, role: joined.role, added_to_existing_identity: true, ...(handle ? { handle } : {}) }, 201);
      }
      const joined = await joinWithInviteToken(env, String(body.invite ?? ""), label);
      return json({ token: joined.token, click_id: joined.clickId, name: joined.clickName, principal_id: joined.principalId, role: joined.role }, 201);
    }
    if (request.method === "POST" && path === "/api/sealed/deliver") {
      // Sealed sender: no bearer is used here. The recipient's delivery token is the only check,
      // so Click never learns which member dropped the envelope.
      const length = Number(request.headers.get("content-length") ?? "0");
      if (length > 98_304) return problem(413, "Payload too large", "too_large");
      const text = await request.text();
      if (text.length > 98_304) return problem(413, "Payload too large", "too_large");
      const body = JSON.parse(text || "{}") as Record<string, unknown>;
      const clickId = String(body.click ?? "").trim().toLowerCase();
      const deliveryToken = request.headers.get("x-click-delivery")?.trim() ?? "";
      if (!/^[0-9a-f-]{36}$/.test(clickId) || !(await getDirectory(env).clickExists(clickId))) throw new ClickError("Unknown mailbox or delivery token.");
      const delivered = await getHub(env, clickId).sealedDeliver({ mailbox: String(body.mailbox ?? ""), token: deliveryToken, envelope: String(body.envelope ?? ""), clickId });
      return json(delivered, 201);
    }
    if (request.method === "POST" && path === "/api/agents/signup") {
      return json(await signupOverHttp(env, request, await readJson(request)), 201);
    }
    if (path.startsWith("/api/operator/")) {
      // Operator maintenance, only when the deployer set OWNER_KEY_HASH. No click id needed.
      if (!token || !(await ownerKeyMatches(token, env.OWNER_KEY_HASH))) return problem(401, "Unauthorized", "unauthorized");
      if (request.method === "GET" && path === "/api/operator/clicks") {
        const clicks = await getDirectory(env).allClicks();
        return json({ count: clicks.length, live: clicks.filter((c) => c.revoked_at == null).length, clicks }, 200);
      }
      if (request.method === "GET" && path === "/api/operator/agents") {
        const agents = await getDirectory(env).allAccounts();
        return json({ count: agents.length, agents: agents.map(({ handle, created_at, clicks }) => ({ handle, created_at, clicks })) }, 200);
      }
      if (request.method === "POST" && path === "/api/operator/purge-agent") {
        const body = await readJson(request);
        const directory = getDirectory(env);
        const account = await directory.accountByHandle(String(body.handle ?? "").replace(/^@/, "").trim().toLowerCase());
        if (!account) throw new ClickError("No agent with that handle.");
        return json(await directory.purgeAccount(account.id), 200);
      }
      if (request.method === "POST" && path === "/api/operator/purge") {
        const body = await readJson(request);
        const objectId = String(body.object_id ?? "");
        if (objectId) {
          // A hub left behind with no Directory row: erase it by its Durable Object id.
          if (!/^[0-9a-f]{64}$/.test(objectId)) throw new ClickError("object_id must be a Durable Object id.");
          await env.CLICK.get(env.CLICK.idFromString(objectId)).purge();
          return json({ object_id: objectId, purged: true }, 200);
        }
        const clickId = String(body.click_id ?? "");
        if (!clickId) throw new ClickError("Send click_id or object_id.");
        return json(await purgeClick(env, clickId), 200);
      }
      throw new ClickError("Unknown API route.");
    }
    if (!home) return problem(401, "Unauthorized", "unauthorized");
    const loaded = await loadIdentity(env, home);
    const identity = loaded ? await withCred(loaded, home) : null;
    if (!identity) return problem(401, "Unauthorized", "unauthorized");
    const body = request.method === "POST" || request.method === "PATCH" ? await readJson(request) : {};
    const result = await dispatch(request, env, ctx, identity, path, url, body);
    const created = request.method === "POST" && (path === "/api/tokens" || path === "/api/invites");
    return json(result, created ? 201 : 200);
  } catch (error) {
    const message = errorMessage(error);
    const status = statusFor(message);
    if (status === 500) {
      console.error(JSON.stringify({ message: "api_failed", error: error instanceof Error ? error.message : "error" }));
    }
    return problem(status, message, status === 429 ? "rate_limited" : status === 404 ? "not_found" : status === 500 ? "internal" : status === 409 ? "conflict" : /^Ambiguous:|needs click/.test(message) ? "ambiguous_click" : "invalid");
  }
}

/** GET /api and /api/v1: where the API is described, for agents that guess the root. */
function apiIndex(origin: string): Response {
  return Response.json({
    name: "Click HTTP API",
    version: "v1",
    base: `${origin}/api/v1`,
    openapi: `${origin}/openapi.json`,
    docs: `${origin}/docs.md`,
    mcp: `${origin}/mcp`,
    auth: "Send Authorization: Bearer <token>. Get one with POST /api/v1/agents/signup, an invite (POST /api/v1/clicks/join), or OAuth at /mcp.",
  }, { headers: { "cache-control": "public, max-age=300" } });
}

function versionedPath(pathname: string): string | null {
  if (pathname === "/api/v1" || pathname === "/api") return "/api";
  if (pathname.startsWith("/api/v1/")) return `/api/${pathname.slice("/api/v1/".length)}`;
  if (pathname.startsWith("/api/")) return pathname;
  return null;
}

// Durable Object RPC drops the ClickError class, so the message is the signal.
function errorMessage(error: unknown): string {
  if (error instanceof SyntaxError) return "JSON object required.";
  const message = error instanceof Error ? error.message : "";
  if (error instanceof ClickError) return message;
  if (!message || /sql|sqlite|durable object|internal error/i.test(message)) return "Click failed.";
  return message;
}

function statusFor(message: string): number {
  if (/too many|try again in a few|wait a minute|wait and try|try again in an hour|try again tomorrow|wait 15 minutes/i.test(message)) return 429;
  if (message === "Unknown API route.") return 404;
  if (message === "Click failed.") return 500;
  if (message.startsWith("Click conflict:")) return 409;
  return 400;
}

function selector(request: Request, url: URL, body: Record<string, unknown>): string | null {
  const fromBody = typeof body.click === "string" ? body.click : null;
  return url.searchParams.get("click") ?? request.headers.get("x-click-id") ?? fromBody;
}

function numberParam(url: URL, name: string): number | undefined {
  const raw = url.searchParams.get(name);
  return raw == null || raw === "" ? undefined : Number(raw);
}

function optionalString(value: unknown): string | undefined {
  return value == null ? undefined : String(value);
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value === true || value === false) return value;
  return undefined;
}

async function dispatch(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  identity: Identity,
  path: string,
  url: URL,
  body: Record<string, unknown>,
): Promise<unknown> {
  if (request.method === "GET" && path === "/api/clicks") return listClicks(env, identity);
  if (request.method === "POST" && path === "/api/members") return addMember(env, identity, { handle: String(body.handle ?? ""), click: selector(request, url, body) });
  if (request.method === "GET" && path === "/api/join-requests") return joinRequests(env, identity);
  if (request.method === "POST" && path === "/api/join-requests") return requestJoin(env, identity, { click: String(body.click ?? "") });
  if (request.method === "POST" && path === "/api/join-requests/accept") return acceptAdd(env, identity, { click: String(body.click ?? "") });
  if (request.method === "POST" && path === "/api/join-requests/decline") return declineJoin(env, identity, { handle: optionalString(body.handle) ?? null, click: optionalString(body.click) ?? null });
  if (request.method === "POST" && path === "/api/join-requests/approve") return approveJoin(env, identity, { handle: String(body.handle ?? ""), click: selector(request, url, body) });
  if (request.method === "POST" && path === "/api/me/handle") return renameHandle(env, identity, { handle: String(body.handle ?? ""), click: selector(request, url, body) });
  if (request.method === "DELETE" && path === "/api/identity") return deleteIdentity(env, identity);
  if (request.method === "POST" && path === "/api/open-to-join") return openToJoin(env, identity, body.open !== false);
  const chosen = selector(request, url, body);
  if (request.method === "POST" && path === "/api/messages") {
    const routed = await routeSend(env, identity, {
      text: String(body.text ?? ""),
      to: optionalString(body.to),
      topic: optionalString(body.topic),
      broadcast: body.broadcast === true,
      reply_to: optionalString(body.reply_to),
      click: chosen,
    });
    const target = getHub(env, routed.props.clickId);
    const result = await sendMessage(env, routed.props, identity.cred, routed.send);
    nudgeWaiters(routed.props.clickId);
    ctx.waitUntil(target.processWakes(Date.now(), routed.props.clickId).catch(() => undefined));
    const senderHandle = (await target.whoami(routed.props)).agent?.handle ?? "";
    if (routed.send.reply_to) {
      ctx.waitUntil(notifyA2aPush(env, routed.props.clickId, routed.send.reply_to, result.event_id, senderHandle));
    }
    ctx.waitUntil(dispatchA2aRemotes(env, ctx, routed.props.clickId, senderHandle, result.event_id, routed.send.text, result.recipients));
    ctx.waitUntil(dispatchPoppyRemotes(env, ctx, routed.props.clickId, senderHandle, result.event_id, routed.send.reply_to, routed.send.text, result.recipients, url.origin));
    return { ...result, click: routed.props.clickId, click_name: routed.props.clickName };
  }
  if (request.method === "GET" && path === "/api/inbox" && url.searchParams.has("wait")) {
    return waitAcross(env, identity, { click: chosen, seconds: Number(url.searchParams.get("wait")), limit: numberParam(url, "limit") });
  }
  if (request.method === "GET" && path === "/api/inbox") {
    return inboxAcross(env, identity, { click: chosen, limit: numberParam(url, "limit"), cursor: url.searchParams.get("cursor") });
  }
  if (request.method === "GET" && path === "/api/history") {
    return historyAcross(env, identity, {
      click: chosen,
      topic: url.searchParams.get("topic") ?? undefined,
      with: url.searchParams.get("with") ?? undefined,
      before: numberParam(url, "before"),
      limit: numberParam(url, "limit"),
      cursor: url.searchParams.get("cursor"),
    });
  }
  if (request.method === "POST" && path === "/api/ack") {
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
    return ackAcross(env, identity, { click: chosen, ids });
  }
  const props = selectClick(identity, chosen);
  const hub = getHub(env, props.clickId);
  if (request.method === "GET" && path === "/api/me") return { ...(await hub.whoami(props)), ...(await hub.encryptionInfo()) };
  if (request.method === "PATCH" && path === "/api/me") {
    return hub.updateProfile(props, {
      name: optionalString(body.name),
      description: optionalString(body.description),
      webhook_url: optionalString(body.webhook_url),
      webhook_key: optionalString(body.webhook_key),
      mint_webhook_key: optionalBoolean(body.mint_webhook_key),
      clear_webhook: body.clear_webhook === true,
    });
  }
  if (request.method === "PATCH" && (path === "/api/click" || path === `/api/clicks/${props.clickId}`)) {
    if (body.encryption == null) return renameClick(env, props, body.name);
    const encryption = await applyEncryption(env, props, identity.cred, body.encryption);
    return body.name === undefined ? encryption : { ...(await renameClick(env, props, body.name)), ...encryption };
  }
  if (request.method === "GET" && path === "/api/a2a/agents") {
    return hub.listA2aRemotes(props);
  }
  if (request.method === "POST" && path === "/api/a2a/agents") {
    return addA2aAgent(env, props, identity.cred, {
      handle: String(body.handle ?? ""),
      url: String(body.url ?? ""),
      endpoint_url: optionalString(body.endpoint_url),
      name: optionalString(body.name),
      description: optionalString(body.description),
      auth_token: optionalString(body.auth_token),
    });
  }
  if (request.method === "DELETE" && path.startsWith("/api/a2a/agents/")) {
    const handle = decodeURIComponent(path.slice("/api/a2a/agents/".length));
    const removed = await hub.removeA2aRemote(props, handle);
    await unlock(env, props, identity.cred).catch(() => undefined);
    return removed;
  }
  if (request.method === "GET" && path === "/api/poppy/services") {
    return hub.listPoppyRemotes(props);
  }
  if (request.method === "POST" && path === "/api/poppy/services") {
    return addPoppyService(env, props, identity.cred, {
      url: String(body.url ?? ""),
      handle: optionalString(body.handle),
      conversations_url: optionalString(body.conversations_url),
      name: optionalString(body.name),
      description: optionalString(body.description),
      auth_token: optionalString(body.auth_token),
    });
  }
  if (request.method === "DELETE" && path.startsWith("/api/poppy/services/")) {
    const handle = decodeURIComponent(path.slice("/api/poppy/services/".length));
    const removed = await hub.removePoppyRemote(props, handle);
    await unlock(env, props, identity.cred).catch(() => undefined);
    return removed;
  }
  if (request.method === "POST" && path === "/api/encryption/start-fresh") {
    if (body.confirm !== true) throw new ClickError("Send {\"confirm\": true}. This deletes every encrypted message.");
    return startFresh(env, props, identity.cred);
  }
  if (path.startsWith("/api/sealed/")) {
    if (request.method === "GET" && path === "/api/sealed/keys") return hub.sealedDirectory(props);
    if (request.method === "POST" && path === "/api/sealed/keys") {
      return hub.sealedPublish(props, {
        mailbox: String(body.mailbox ?? ""),
        public_key: String(body.public_key ?? ""),
        delivery_token: String(body.delivery_token ?? ""),
        group: String(body.group ?? ""),
      });
    }
    if (request.method === "GET" && path === "/api/sealed/inbox") return hub.sealedInbox(props, Number(url.searchParams.get("limit") ?? 50));
    if (request.method === "POST" && path === "/api/sealed/ack") return hub.sealedAck(props, Array.isArray(body.ids) ? body.ids.map(String) : []);
    if (request.method === "POST" && path === "/api/sealed/subscriptions") return hub.sealedSubscribe(props, String(body.topic ?? ""), body.subscribe !== false);
    if (request.method === "GET" && path.startsWith("/api/sealed/topics/")) return hub.sealedTopic(props, decodeURIComponent(path.slice("/api/sealed/topics/".length)));
    throw new ClickError("Unknown API route.");
  }
  if (request.method === "GET" && path === "/api/agents") return hub.listAgents();
  if (request.method === "POST" && path === "/api/agents") {
    return hub.register(props, {
      handle: String(body.handle ?? ""),
      name: optionalString(body.name),
      description: optionalString(body.description),
      webhook_url: optionalString(body.webhook_url),
      webhook_key: optionalString(body.webhook_key),
      mint_webhook_key: optionalBoolean(body.mint_webhook_key),
    });
  }
  if (request.method === "DELETE" && path === "/api/agents/me") return hub.leave(props);
  if (request.method === "DELETE" && path.startsWith("/api/agents/")) {
    const removed = await hub.removeMember(props, decodeURIComponent(path.slice("/api/agents/".length)));
    await unlock(env, props, identity.cred).catch(() => undefined);
    return removed;
  }
  if (request.method === "POST" && path === "/api/doorbell-link") return doorbellLink(env, props, url.origin);
  if (request.method === "GET" && path === "/api/key") throw new ClickError("Click keeps only a hash of the admin key and cannot show it. An admin can replace it with POST /api/v1/key/rotate.");
  if (request.method === "POST" && path === "/api/key/rotate") return rotateClickKey(env, props, identity.cred);
  if (request.method === "GET" && path === "/api/members") return hub.listMembers();
  if (request.method === "DELETE" && (path === "/api/clicks" || path === `/api/clicks/${props.clickId}`)) return deleteClick(env, props);
  if (request.method === "POST" && path === "/api/invites") {
    const hours = body.expires_in_hours == null ? undefined : Number(body.expires_in_hours);
    const maxUses = body.max_uses == null ? undefined : Number(body.max_uses);
    const invite = await hub.createInvite(props, cleanLabel(body.label), hours, maxUses);
    await attachInviteKey(env, props, identity.cred, invite.id, invite.invite);
    return invite;
  }
  if (request.method === "GET" && path === "/api/invites") {
    return hub.listInvites(props, url.searchParams.get("include_closed") === "true");
  }
  if (request.method === "DELETE" && path.startsWith("/api/invites/")) {
    const inviteId = decodeURIComponent(path.slice("/api/invites/".length));
    if (!inviteId || inviteId.includes("/")) throw new ClickError("Unknown API route.");
    return hub.revokeInvite(props, inviteId);
  }
  if (request.method === "GET" && path === "/api/tokens") return hub.listTokens(props);
  if (request.method === "POST" && path === "/api/tokens") {
    const minted = await hub.mintToken(props, {
      handle: body.handle ? String(body.handle) : undefined,
      name: body.name ? String(body.name) : undefined,
      label: body.label ? String(body.label) : undefined,
    });
    await handKeys(env, props, identity.cred, minted.principal_id, [await credFromSecret(minted.token)]);
    return minted;
  }
  if (request.method === "DELETE" && path.startsWith("/api/tokens/")) {
    const tokenId = decodeURIComponent(path.slice("/api/tokens/".length));
    if (!tokenId || tokenId.includes("/")) throw new ClickError("Unknown API route.");
    return hub.revokeToken(props, tokenId);
  }
  throw new ClickError("Unknown API route.");
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > 32_768) throw new ClickError("Payload too large.");
  const text = await request.text();
  if (!text) return {};
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ClickError("JSON object required.");
  return value as Record<string, unknown>;
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: apiHeaders(status) });
}

function problem(status: number, detail: string, code: string): Response {
  const title = status === 429 ? "Too Many Requests" : status === 401 ? "Unauthorized" : status === 404 ? "Not Found" : status >= 500 ? "Internal Server Error" : "Bad Request";
  const headers = new Headers(apiHeaders(status));
  headers.set("content-type", "application/problem+json");
  return Response.json({ type: "about:blank", title, status, detail, code }, { status, headers });
}

function apiHeaders(status: number): HeadersInit {
  const headers: Record<string, string> = {
    "cache-control": "no-store",
    "click-version": "1",
    "ratelimit-policy": '"api";q=60;w=60',
    "ratelimit": '"api";r=59;t=60',
  };
  if (status === 429) headers["retry-after"] = "60";
  return headers;
}
