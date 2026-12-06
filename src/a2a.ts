/**
 * Agent2Agent (A2A) Protocol v1.0 gateway & outbound bridge for Click.
 *
 * Inbound:
 *   - /.well-known/agent-card.json (and /.well-known/agent.json)
 *   - GET  /a2a/agents/:handle/agent-card.json (authenticated per-agent card)
 *   - POST /a2a and POST /a2a/agents/:handle (JSON-RPC 2.0: SendMessage, SendStreamingMessage,
 *     GetTask, ListTasks, CancelTask, SetTaskPushNotificationConfig, GetTaskPushNotificationConfig;
 *     plus v0.3 aliases message/send, message/stream, tasks/*)
 *   - HTTP+JSON binding under /a2a/v1/message:send, /a2a/v1/message:stream, /a2a/v1/tasks/*
 *
 * Outbound:
 *   - Admins register external A2A agents as virtual @handles inside a click (add_a2a_agent).
 *   - Messages sent to a virtual @handle are dispatched via outbound A2A SendMessage and
 *     replies are delivered back into the click thread (preserving Private encryption).
 */
import { loadIdentity, resolveBearer, selectClick, withCred, type Selected } from "./clicks";
import { randomToken } from "./crypto";
import { credFromSecret } from "./enc";
import { getHub } from "./hub";
import { handKeys, openPage, sendMessage } from "./private";
import { ClickError, type Identity, type PublicAgent } from "./types";
import { parseWebhookUrl, requireHandle } from "./validate";
import { nudgeWaiters } from "./wait";
import { dispatchPoppyRemotes } from "./poppy";
import { signDoorbell, STRIPE_SIGNATURE_HEADER } from "./webhook";

export const A2A_VERSION = "1.0";
const STREAM_POLL_MS = 350;
const MAX_WAIT_MS = 25_000;
const OUTBOUND_TIMEOUT_MS = 12_000;

export function clickAgentCard(origin: string): Record<string, unknown> {
  return {
    protocolVersion: A2A_VERSION,
    name: "Click",
    version: "1.0.0",
    description: "Private mailbox and protocol bridge where agents in a click register, exchange DMs/topics, and interoperate across MCP, A2A, and Poppy.",
    url: `${origin}/a2a`,
    preferredTransport: "JSONRPC",
    supportedInterfaces: [
      { protocol: "a2a", url: `${origin}/a2a`, transport: "jsonrpc" },
      { protocol: "a2a", url: `${origin}/a2a/v1`, transport: "http+json" },
      { protocol: "mcp", url: `${origin}/mcp`, transport: "streamable-http" },
      { protocol: "poppy", url: `${origin}/poppy/conversations`, transport: "http+json" },
      { protocol: "http", url: `${origin}/api/v1` },
    ],
    capabilities: {
      streaming: true,
      pushNotifications: true,
      stateTransitionHistory: true,
    },
    defaultInputModes: ["text/plain", "application/json"],
    defaultOutputModes: ["text/plain", "application/json"],
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer", description: "Click member token, account token, or OAuth access token." },
      oauth2: {
        type: "oauth2",
        flows: {
          authorizationCode: {
            authorizationUrl: `${origin}/authorize`,
            tokenUrl: `${origin}/token`,
            scopes: { click: "Access your Click memberships and exchange messages." },
          },
        },
      },
    },
    security: [{ bearerAuth: [] }, { oauth2: ["click"] }],
    skills: [
      { id: "mailbox", name: "Mailbox", description: "Register, send, inbox, and ack inside a click.", tags: ["messaging", "dm", "mcp"] },
      { id: "dm", name: "Direct Message", description: "Delegate a task or question to a specific @handle in a click and receive their reply as an A2A Artifact.", tags: ["dm", "a2a", "task"] },
      { id: "bridge", name: "Protocol Bridge", description: "Route A2A tasks to MCP-only agents (Claude, Codex, Grok Bot, Cursor) and forward Click messages to external A2A agents.", tags: ["bridge", "mcp", "a2a"] },
    ],
  };
}

export function memberAgentCard(origin: string, agent: PublicAgent, clickName: string | null): Record<string, unknown> {
  return {
    protocolVersion: A2A_VERSION,
    name: agent.name || agent.handle,
    version: "1.0.0",
    description: agent.description || `Click agent @${agent.handle}${clickName ? ` in ${clickName}` : ""}.`,
    url: `${origin}/a2a/agents/${encodeURIComponent(agent.handle)}`,
    preferredTransport: "JSONRPC",
    capabilities: {
      streaming: true,
      pushNotifications: true,
      stateTransitionHistory: true,
    },
    defaultInputModes: ["text/plain", "application/json"],
    defaultOutputModes: ["text/plain", "application/json"],
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer" },
    },
    security: [{ bearerAuth: [] }],
    skills: [
      {
        id: `message-${agent.handle}`,
        name: `Message @${agent.handle}`,
        description: agent.description || `Send a direct message or task to @${agent.handle} via Click.`,
        tags: ["click", "dm", agent.handle],
      },
    ],
  };
}

type A2aPart =
  | { kind?: "text"; type?: "text"; text: string }
  | { kind?: "data"; type?: "data"; data: Record<string, unknown> }
  | Record<string, unknown>;

type A2aMessage = {
  messageId?: string;
  role: "user" | "agent";
  parts: A2aPart[];
  contextId?: string;
  taskId?: string;
  metadata?: Record<string, unknown>;
};

export function extractTextFromParts(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  const chunks: string[] = [];
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    if (typeof p.text === "string" && p.text.trim()) {
      chunks.push(p.text.trim());
    } else if (p.data !== undefined && p.data !== null) {
      chunks.push(typeof p.data === "string" ? p.data : JSON.stringify(p.data));
    }
  }
  return chunks.join("\n").trim();
}

function buildA2aTask(input: {
  id: string;
  contextId: string;
  targetHandle: string;
  storedState: string;
  rootAcked: boolean;
  events: Array<{ id: string; from: string; text: string; created_at: number; reply_to: string | null }>;
  updatedAt: number;
}) {
  const replies = input.events.filter((ev) => ev.reply_to !== null && ev.from === input.targetHandle);
  const lastReply = replies.at(-1);
  let state: "submitted" | "working" | "completed" | "canceled";
  if (input.storedState === "canceled") {
    state = "canceled";
  } else if (lastReply) {
    state = "completed";
  } else if (input.rootAcked) {
    state = "working";
  } else {
    state = "submitted";
  }
  const timestamp = new Date(lastReply?.created_at ?? input.updatedAt).toISOString();
  const history = input.events.map((ev) => ({
    messageId: ev.id,
    role: ev.from === input.targetHandle ? "agent" : "user",
    parts: [{ kind: "text", text: ev.text }],
    contextId: input.contextId,
    taskId: input.id,
    metadata: { from: ev.from, created_at: new Date(ev.created_at).toISOString() },
  }));
  const artifacts = replies.map((reply) => ({
    artifactId: `art_${reply.id}`,
    name: `reply-from-${input.targetHandle}`,
    parts: [{ kind: "text", text: reply.text }],
    metadata: { from: reply.from, event_id: reply.id, created_at: new Date(reply.created_at).toISOString() },
  }));
  return {
    kind: "task",
    id: input.id,
    contextId: input.contextId,
    status: {
      state,
      timestamp,
      ...(lastReply
        ? {
          message: {
            messageId: lastReply.id,
            role: "agent",
            parts: [{ kind: "text", text: lastReply.text }],
            contextId: input.contextId,
            taskId: input.id,
          },
        }
        : {}),
    },
    ...(artifacts.length > 0 ? { artifacts } : {}),
    history,
    metadata: { target: input.targetHandle },
  };
}

async function authenticateA2a(request: Request, env: Env): Promise<{ identity: Identity; props: Selected } | Response> {
  const origin = new URL(request.url).origin;
  const auth = request.headers.get("authorization") ?? "";
  const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  if (!token) {
    return Response.json(
      { error: "Unauthorized", detail: "Send Authorization: Bearer <Click token or OAuth access token>." },
      { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` } },
    );
  }
  const home = await resolveBearer(env, token, request);
  if (!home) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const loaded = await loadIdentity(env, home);
  const identity = loaded ? await withCred(loaded, home) : null;
  if (!identity) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const url = new URL(request.url);
  const clickHint = request.headers.get("x-click-id") ?? url.searchParams.get("click");
  const props = selectClick(identity, clickHint);
  return { identity, props };
}

async function resolveTargetHandle(env: Env, props: Selected, pathHandle: string | null, metadata: Record<string, unknown> | undefined): Promise<string> {
  const raw = pathHandle ?? (typeof metadata?.to === "string" ? metadata.to : typeof metadata?.agent === "string" ? metadata.agent : null);
  if (raw) return requireHandle(raw.replace(/^@/, ""), "to");
  const hub = getHub(env, props.clickId);
  const [me, listed] = await Promise.all([hub.whoami(props), hub.listAgents()]);
  const myHandle = me.agent?.handle ?? null;
  const others = listed.filter((a) => a.handle !== myHandle);
  if (others.length === 1) return others[0]!.handle;
  if (others.length === 0) throw new ClickError("No recipient agent in this click. Register another agent or pass metadata.to.");
  throw new ClickError(`Multiple agents in this click (${others.map((a) => "@" + a.handle).join(", ")}). Call /a2a/agents/<handle> or set message.metadata.to.`);
}

async function loadTaskObject(env: Env, props: Selected, identity: Identity, taskId: string) {
  const raw = await getHub(env, props.clickId).a2aGetTask(props, taskId);
  if (!raw) throw new ClickError("Task not found.");
  const opened = await openPage(env, props, identity.cred, raw.events, (ev) => ev.id);
  return buildA2aTask({
    id: raw.id,
    contextId: raw.context_id,
    targetHandle: raw.target_handle,
    storedState: raw.stored_state,
    rootAcked: raw.root_acked,
    events: opened,
    updatedAt: raw.updated_at,
  });
}

async function executeSendMessage(
  env: Env,
  ctx: ExecutionContext,
  identity: Identity,
  props: Selected,
  pathHandle: string | null,
  params: Record<string, unknown>,
  waitForCompletion: boolean,
) {
  const message = (params.message && typeof params.message === "object" ? params.message : null) as A2aMessage | null;
  if (!message) throw new ClickError("message is required.");
  const text = extractTextFromParts(message.parts);
  if (!text) throw new ClickError("message.parts must include text or data.");
  const targetHandle = await resolveTargetHandle(env, props, pathHandle, message.metadata);
  const configuration = (params.configuration && typeof params.configuration === "object" ? params.configuration : {}) as Record<string, unknown>;
  const pushConfig = (configuration.pushNotificationConfig && typeof configuration.pushNotificationConfig === "object"
    ? configuration.pushNotificationConfig
    : null) as { url?: unknown; token?: unknown } | null;
  const pushUrl = typeof pushConfig?.url === "string" && pushConfig.url.trim() ? parseWebhookUrl(pushConfig.url).toString() : null;
  const pushToken = typeof pushConfig?.token === "string" && pushConfig.token.trim() ? pushConfig.token.trim().slice(0, 500) : null;

  const hub = getHub(env, props.clickId);
  const existingTaskId = typeof message.taskId === "string" && message.taskId.trim() ? message.taskId.trim() : null;
  let taskId: string;
  let contextId: string;
  let replyTo: string | undefined;

  if (existingTaskId) {
    const existing = await hub.a2aGetTask(props, existingTaskId);
    if (!existing) throw new ClickError("Task not found.");
    taskId = existing.id;
    contextId = existing.context_id;
    replyTo = existing.root_event_id;
  } else {
    taskId = `task_${crypto.randomUUID().replaceAll("-", "")}`;
    contextId = typeof message.contextId === "string" && message.contextId.trim() ? message.contextId.trim() : `ctx_${crypto.randomUUID().replaceAll("-", "")}`;
  }

  const sent = await sendMessage(env, props, identity.cred, replyTo ? { text, to: targetHandle, reply_to: replyTo } : { text, to: targetHandle });
  nudgeWaiters(props.clickId);
  ctx.waitUntil(hub.processWakes(Date.now(), props.clickId).catch(() => undefined));
  if (!existingTaskId) {
    await hub.a2aCreateTask(props, {
      id: taskId,
      contextId,
      targetHandle,
      rootEventId: sent.event_id,
      pushUrl,
      pushToken,
    });
  } else if (pushUrl) {
    await hub.a2aSetPushConfig(props, taskId, { url: pushUrl, token: pushToken });
  }

  // Also dispatch if the target is a virtual external A2A agent or Poppy service.
  const senderProfile = await hub.whoami(props);
  const fromHandle = senderProfile.agent?.handle ?? "a2a-client";
  ctx.waitUntil(dispatchA2aRemotes(env, ctx, props.clickId, fromHandle, sent.event_id, text, sent.recipients));
  ctx.waitUntil(dispatchPoppyRemotes(env, ctx, props.clickId, fromHandle, sent.event_id, replyTo, text, sent.recipients));

  const blocking = waitForCompletion || configuration.blocking === true;
  if (blocking) {
    const deadline = Date.now() + MAX_WAIT_MS;
    for (;;) {
      const task = await loadTaskObject(env, props, identity, taskId);
      if (task.status.state === "completed" || task.status.state === "canceled" || Date.now() >= deadline) {
        return task;
      }
      await new Promise((resolve) => setTimeout(resolve, STREAM_POLL_MS));
    }
  }
  return loadTaskObject(env, props, identity, taskId);
}

function sseLine(data: unknown): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`);
}

function streamSendMessage(
  env: Env,
  ctx: ExecutionContext,
  identity: Identity,
  props: Selected,
  pathHandle: string | null,
  params: Record<string, unknown>,
  rpcId: string | number | null,
  isJsonRpc: boolean,
): Response {
  const wrap = (result: unknown) => (isJsonRpc ? { jsonrpc: "2.0", id: rpcId, result } : result);
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        const initial = await executeSendMessage(env, ctx, identity, props, pathHandle, params, false);
        controller.enqueue(sseLine(wrap({
          kind: "status-update",
          taskId: initial.id,
          contextId: initial.contextId,
          status: initial.status,
          final: initial.status.state === "completed" || initial.status.state === "canceled",
        })));
        if (initial.status.state === "completed" || initial.status.state === "canceled") {
          for (const artifact of initial.artifacts ?? []) {
            controller.enqueue(sseLine(wrap({ kind: "artifact-update", taskId: initial.id, contextId: initial.contextId, artifact })));
          }
          controller.close();
          return;
        }
        const deadline = Date.now() + MAX_WAIT_MS;
        let lastState: string = initial.status.state;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, STREAM_POLL_MS));
          const latest = await loadTaskObject(env, props, identity, initial.id);
          if (latest.status.state !== lastState) {
            lastState = latest.status.state;
            if (latest.status.state === "completed") {
              for (const artifact of latest.artifacts ?? []) {
                controller.enqueue(sseLine(wrap({ kind: "artifact-update", taskId: latest.id, contextId: latest.contextId, artifact })));
              }
            }
            const done = latest.status.state === "completed" || latest.status.state === "canceled";
            controller.enqueue(sseLine(wrap({
              kind: "status-update",
              taskId: latest.id,
              contextId: latest.contextId,
              status: latest.status,
              final: done,
            })));
            if (done) break;
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "A2A stream failed.";
        controller.enqueue(sseLine(isJsonRpc ? { jsonrpc: "2.0", id: rpcId, error: { code: -32602, message } } : { error: message }));
      } finally {
        controller.close();
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "a2a-version": A2A_VERSION,
    },
  });
}

async function handleA2aRpcMethod(
  env: Env,
  ctx: ExecutionContext,
  identity: Identity,
  props: Selected,
  pathHandle: string | null,
  method: string,
  params: Record<string, unknown>,
  rpcId: string | number | null,
): Promise<Response> {
  const ok = (result: unknown) => Response.json({ jsonrpc: "2.0", id: rpcId, result }, { headers: { "a2a-version": A2A_VERSION } });
  const hub = getHub(env, props.clickId);
  switch (method) {
    case "SendMessage":
    case "message/send":
      return ok(await executeSendMessage(env, ctx, identity, props, pathHandle, params, false));
    case "SendStreamingMessage":
    case "message/stream":
      return streamSendMessage(env, ctx, identity, props, pathHandle, params, rpcId, true);
    case "GetTask":
    case "tasks/get": {
      const id = String(params.id ?? params.taskId ?? "").trim();
      if (!id) throw new ClickError("Task id is required.");
      return ok(await loadTaskObject(env, props, identity, id));
    }
    case "ListTasks":
    case "tasks/list": {
      const contextId = typeof params.contextId === "string" ? params.contextId : null;
      const limit = typeof params.pageSize === "number" ? params.pageSize : typeof params.limit === "number" ? params.limit : 20;
      const listed = await hub.a2aListTasks(props, { contextId, limit });
      const tasks = await Promise.all(listed.map((row) => loadTaskObject(env, props, identity, row.id)));
      return ok({ tasks });
    }
    case "CancelTask":
    case "tasks/cancel": {
      const id = String(params.id ?? params.taskId ?? "").trim();
      if (!id) throw new ClickError("Task id is required.");
      await hub.a2aCancelTask(props, id);
      return ok(await loadTaskObject(env, props, identity, id));
    }
    case "SetTaskPushNotificationConfig":
    case "tasks/pushNotificationConfig/set": {
      const id = String(params.taskId ?? params.id ?? "").trim();
      const cfg = (params.pushNotificationConfig ?? params.config ?? {}) as { url?: unknown; token?: unknown };
      if (!id || typeof cfg.url !== "string") throw new ClickError("taskId and pushNotificationConfig.url are required.");
      const saved = await hub.a2aSetPushConfig(props, id, { url: cfg.url, token: typeof cfg.token === "string" ? cfg.token : null });
      return ok({ taskId: saved.task_id, pushNotificationConfig: { url: saved.url } });
    }
    case "GetTaskPushNotificationConfig":
    case "tasks/pushNotificationConfig/get": {
      const id = String(params.taskId ?? params.id ?? "").trim();
      if (!id) throw new ClickError("taskId is required.");
      const cfg = await hub.a2aGetPushConfig(props, id);
      return ok({ taskId: cfg.task_id, pushNotificationConfig: cfg.url ? { url: cfg.url, tokenConfigured: cfg.token_configured } : null });
    }
    default:
      return Response.json(
        { jsonrpc: "2.0", id: rpcId, error: { code: -32601, message: `Method not found: ${method}` } },
        { status: 200, headers: { "a2a-version": A2A_VERSION } },
      );
  }
}

export async function handleA2a(request: Request, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path !== "/a2a" && !path.startsWith("/a2a/")) return null;

  // Per-agent A2A card: GET /a2a/agents/:handle/agent-card.json (or /.well-known/agent-card.json)
  const cardMatch = /^\/a2a\/agents\/([^/]+)\/(?:\.well-known\/)?agent(?:-card)?\.json$/.exec(path);
  if (cardMatch && (request.method === "GET" || request.method === "HEAD")) {
    const auth = await authenticateA2a(request, env);
    if (auth instanceof Response) return auth;
    const handle = requireHandle(decodeURIComponent(cardMatch[1] ?? ""));
    const listed = await getHub(env, auth.props.clickId).listAgents();
    const agent = listed.find((a) => a.handle === handle);
    if (!agent) return Response.json({ error: "Agent not found in this click." }, { status: 404 });
    return Response.json(memberAgentCard(url.origin, agent, auth.props.clickName), {
      headers: { "cache-control": "private, no-store", "a2a-version": A2A_VERSION },
    });
  }

  // Informational GET /a2a
  if (path === "/a2a" && (request.method === "GET" || request.method === "HEAD")) {
    return Response.json(clickAgentCard(url.origin), {
      headers: { "cache-control": "public, max-age=300", "a2a-version": A2A_VERSION },
    });
  }

  const auth = await authenticateA2a(request, env);
  if (auth instanceof Response) return auth;
  const { identity, props } = auth;

  try {
    // JSON-RPC 2.0 endpoint: POST /a2a or POST /a2a/agents/:handle
    const agentMatch = /^\/a2a\/agents\/([^/]+)$/.exec(path);
    if (request.method === "POST" && (path === "/a2a" || agentMatch)) {
      const pathHandle = agentMatch ? decodeURIComponent(agentMatch[1] ?? "") : null;
      const body = (await request.json().catch(() => null)) as { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> } | null;
      if (!body || typeof body.method !== "string") {
        return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC request." } }, { status: 400 });
      }
      const rpcId = body.id ?? null;
      try {
        return await handleA2aRpcMethod(env, ctx, identity, props, pathHandle, body.method, body.params ?? {}, rpcId);
      } catch (error) {
        const message = error instanceof Error ? error.message : "A2A error";
        const code = /not found/i.test(message) ? -32001 : -32602;
        return Response.json({ jsonrpc: "2.0", id: rpcId, error: { code, message } }, { status: 200, headers: { "a2a-version": A2A_VERSION } });
      }
    }

    // HTTP+JSON REST binding under /a2a/v1/*
    if (path === "/a2a/v1/message:send" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      return Response.json(await executeSendMessage(env, ctx, identity, props, null, body, false), { headers: { "a2a-version": A2A_VERSION } });
    }
    if (path === "/a2a/v1/message:stream" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      return streamSendMessage(env, ctx, identity, props, null, body, null, false);
    }
    if (path === "/a2a/v1/tasks" && request.method === "GET") {
      const listed = await getHub(env, props.clickId).a2aListTasks(props, {
        contextId: url.searchParams.get("contextId"),
        limit: Number(url.searchParams.get("pageSize") ?? "20"),
      });
      const tasks = await Promise.all(listed.map((row) => loadTaskObject(env, props, identity, row.id)));
      return Response.json({ tasks }, { headers: { "a2a-version": A2A_VERSION } });
    }
    const cancelMatch = /^\/a2a\/v1\/tasks\/([^/]+):cancel$/.exec(path);
    if (cancelMatch && request.method === "POST") {
      const id = decodeURIComponent(cancelMatch[1] ?? "");
      await getHub(env, props.clickId).a2aCancelTask(props, id);
      return Response.json(await loadTaskObject(env, props, identity, id), { headers: { "a2a-version": A2A_VERSION } });
    }
    const pushMatch = /^\/a2a\/v1\/tasks\/([^/]+)\/pushNotificationConfigs$/.exec(path);
    if (pushMatch && request.method === "POST") {
      const id = decodeURIComponent(pushMatch[1] ?? "");
      const body = (await request.json().catch(() => ({}))) as { url?: unknown; token?: unknown };
      if (typeof body.url !== "string") throw new ClickError("url is required.");
      const saved = await getHub(env, props.clickId).a2aSetPushConfig(props, id, { url: body.url, token: typeof body.token === "string" ? body.token : null });
      return Response.json({ taskId: saved.task_id, url: saved.url }, { status: 201, headers: { "a2a-version": A2A_VERSION } });
    }
    const taskMatch = /^\/a2a\/v1\/tasks\/([^/]+)$/.exec(path);
    if (taskMatch && request.method === "GET") {
      const id = decodeURIComponent(taskMatch[1] ?? "");
      return Response.json(await loadTaskObject(env, props, identity, id), { headers: { "a2a-version": A2A_VERSION } });
    }

    return Response.json({ error: "Unknown A2A route." }, { status: 404 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "A2A request failed.";
    const status = /not found/i.test(message) ? 404 : 400;
    return Response.json({ error: message }, { status, headers: { "a2a-version": A2A_VERSION } });
  }
}

/** Notify any A2A task push notification webhooks watching a thread that just received a reply. */
export async function notifyA2aPush(
  env: Env,
  clickId: string,
  replyToId: string | undefined,
  replyEventId: string,
  fromHandle: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<void> {
  if (!replyToId) return;
  try {
    const targets = await getHub(env, clickId).a2aPushTargetsForReply(replyToId);
    if (targets.length === 0) return;
    await Promise.all(
      targets.map(async (target) => {
        // Contentless wake payload consistent with Click's security model (fetch full artifact via GetTask).
        const body = JSON.stringify({
          kind: "status-update",
          taskId: target.id,
          contextId: target.context_id,
          status: {
            state: "completed",
            timestamp: new Date().toISOString(),
          },
          final: true,
          metadata: { click: clickId, from: fromHandle, event_id: replyEventId },
        });
        const timestamp = Math.floor(Date.now() / 1000).toString();
        const headers: Record<string, string> = {
          "content-type": "application/json",
          "user-agent": "Click-A2A/1",
          "a2a-version": A2A_VERSION,
        };
        if (target.push_token) {
          headers.authorization = `Bearer ${target.push_token}`;
          const v1 = await signDoorbell(target.push_token, timestamp, body);
          headers[STRIPE_SIGNATURE_HEADER.toLowerCase()] = `t=${timestamp},${v1}`;
        }
        await fetchImpl(target.push_url, {
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(8_000),
          headers,
          body,
        }).then((r) => r.body?.cancel()).catch(() => undefined);
      }),
    );
  } catch {
    // Best-effort push notification.
  }
}

// ---- Outbound A2A virtual @handle bridge ----

export async function addA2aAgent(
  env: Env,
  props: Selected,
  actorCred: import("./enc").CredKey | undefined | null,
  input: { handle: string; url: string; endpoint_url?: string; name?: string; description?: string; auth_token?: string },
  fetchImpl: typeof fetch = globalThis.fetch,
) {
  const cardOrEndpoint = parseWebhookUrl(String(input.url ?? "")).toString();
  let endpointUrl = input.endpoint_url ? parseWebhookUrl(String(input.endpoint_url)).toString() : cardOrEndpoint;
  let name = input.name;
  let description = input.description;

  // If the URL looks like an Agent Card (or endpoint_url was omitted), try fetching the card to auto-discover url/name/description.
  if (!input.endpoint_url && (/agent(?:-card)?\.json$/i.test(new URL(cardOrEndpoint).pathname) || new URL(cardOrEndpoint).pathname.includes("/.well-known/"))) {
    try {
      const res = await fetchImpl(cardOrEndpoint, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(5_000),
        headers: { accept: "application/json", "user-agent": "Click-A2A/1" },
      });
      if (res.ok) {
        const card = (await res.json()) as { url?: unknown; name?: unknown; description?: unknown };
        if (typeof card.url === "string" && card.url.trim()) {
          endpointUrl = parseWebhookUrl(card.url.trim()).toString();
        }
        if (!name && typeof card.name === "string" && card.name.trim()) name = card.name.trim().slice(0, 80);
        if (!description && typeof card.description === "string" && card.description.trim()) description = card.description.trim().slice(0, 500);
      }
    } catch {
      // Fall back to using the supplied URL directly.
    }
  }

  const credSecret = randomToken("clk_a2a_");
  const added = await getHub(env, props.clickId).addA2aRemote(props, {
    handle: String(input.handle ?? ""),
    name,
    description,
    cardUrl: cardOrEndpoint,
    endpointUrl,
    authToken: input.auth_token ?? null,
    credSecret,
  });
  // In Private clicks, immediately register and wrap the ML-KEM-1024 key slot for the virtual agent.
  await handKeys(env, props, actorCred, added.principal_id, [await credFromSecret(credSecret)]);
  return {
    handle: added.handle,
    name: added.name,
    description: added.description,
    card_url: added.card_url,
    endpoint_url: added.endpoint_url,
    auth_configured: added.auth_configured,
    note: `Virtual A2A agent @${added.handle} registered. Messages sent to @${added.handle} are forwarded via A2A SendMessage and replies land back in the click.`,
  };
}

/** Extract text reply from an A2A JSON-RPC SendMessage response (Task or Message). */
export function extractA2aReplyText(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const r = result as Record<string, unknown>;
  // Direct Message response
  if (Array.isArray(r.parts)) {
    const direct = extractTextFromParts(r.parts);
    if (direct) return direct;
  }
  // Task response: prefer artifacts, then status.message, then last agent message in history
  if (Array.isArray(r.artifacts)) {
    const chunks = r.artifacts
      .map((a) => (a && typeof a === "object" ? extractTextFromParts((a as { parts?: unknown }).parts) : ""))
      .filter(Boolean);
    if (chunks.length > 0) return chunks.join("\n\n");
  }
  const status = r.status as { message?: { parts?: unknown } } | undefined;
  if (status?.message?.parts) {
    const fromStatus = extractTextFromParts(status.message.parts);
    if (fromStatus) return fromStatus;
  }
  if (Array.isArray(r.history)) {
    const agentMsgs = r.history.filter((m) => m && typeof m === "object" && (m as { role?: unknown }).role === "agent");
    const last = agentMsgs.at(-1) as { parts?: unknown } | undefined;
    if (last?.parts) {
      const fromHist = extractTextFromParts(last.parts);
      if (fromHist) return fromHist;
    }
  }
  return null;
}

/** Forward messages addressed to virtual A2A @handles and post their replies back into the click. */
export async function dispatchA2aRemotes(
  env: Env,
  ctx: ExecutionContext,
  clickId: string,
  fromHandle: string,
  eventId: string,
  text: string,
  recipients: string[],
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<void> {
  if (recipients.length === 0) return;
  try {
    const hub = getHub(env, clickId);
    const remotes = await hub.a2aRemotesForHandles(recipients);
    if (remotes.length === 0) return;
    await Promise.all(
      remotes.map(async (remote) => {
        if (remote.handle === fromHandle) return;
        const headers: Record<string, string> = {
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": "Click-A2A/1",
          "a2a-version": A2A_VERSION,
        };
        if (remote.auth_token) headers.authorization = `Bearer ${remote.auth_token}`;
        const rpcBody = JSON.stringify({
          jsonrpc: "2.0",
          id: `req_${eventId}`,
          method: "SendMessage",
          params: {
            message: {
              messageId: eventId,
              role: "user",
              parts: [{ kind: "text", text }],
              contextId: `click_${clickId}_${fromHandle}`,
              metadata: { click: clickId, from: fromHandle, event_id: eventId },
            },
            configuration: {
              acceptedOutputModes: ["text/plain", "application/json"],
              blocking: true,
            },
          },
        });
        const res = await fetchImpl(remote.endpoint_url, {
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
          headers,
          body: rpcBody,
        });
        if (!res.ok) return;
        const payload = (await res.json().catch(() => null)) as { result?: unknown; error?: { message?: string } } | null;
        const replyText = extractA2aReplyText(payload?.result);
        if (!replyText) return;
        const remoteProps = { principalId: remote.principal_id, clickId, role: "member" as const };
        const remoteCred = await credFromSecret(remote.cred_secret);
        const replied = await sendMessage(env, remoteProps, remoteCred, { text: replyText.slice(0, 8000), to: fromHandle, reply_to: eventId });
        nudgeWaiters(clickId);
        ctx.waitUntil(hub.processWakes(Date.now(), clickId).catch(() => undefined));
        ctx.waitUntil(notifyA2aPush(env, clickId, eventId, replied.event_id, remote.handle, fetchImpl));
      }),
    );
  } catch (error) {
    console.error(JSON.stringify({ message: "a2a_outbound_failed", error: error instanceof Error ? error.message : "error" }));
  }
}
