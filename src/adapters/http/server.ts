import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AnalyticsIdentity } from "../../application/access-scope.ts";
import type { HostEvent, HostSession } from "../pi/sdk-session.ts";

export type HttpAuth = {
  authenticate: (request: IncomingMessage) => AuthenticatedIdentity | undefined | Promise<AuthenticatedIdentity | undefined>;
  handle?: (request: IncomingMessage, response: ServerResponse, url: URL) => Promise<boolean>;
  onRevoke?: (listener: (authSessionId: string) => Promise<void> | void) => () => void;
  dispose?: () => void;
};

export type AuthenticatedIdentity = AnalyticsIdentity & {
  authSessionId: string;
  authExpiresAt?: number;
  isActive?: () => boolean;
};

type Options = {
  auth: HttpAuth;
  createSession: (identity: AnalyticsIdentity, sessionId: string) => Promise<HostSession>;
  origin?: string;
  demoRoot?: string;
  readiness?: () => Promise<boolean>;
  maxSessions?: number;
  maxSessionsPerSubject?: number;
  sessionIdleTimeoutMs?: number;
  sessionSweepIntervalMs?: number;
  now?: () => number;
};

type Entry = {
  identity: AnalyticsIdentity;
  authSessionId: string;
  authExpiresAt?: number;
  session: HostSession;
  busy: boolean;
  lastActivityAt: number;
  closing?: Promise<void>;
};
const maxBodyBytes = 8192;
const defaultDemoRoot = fileURLToPath(new URL("../../../examples/sse-demo/public/", import.meta.url));
const demoAssets = new Map([
  ["/demo/", ["index.html", "text/html"]],
  ["/demo/index.html", ["index.html", "text/html"]],
  ["/demo/app.js", ["app.js", "text/javascript"]],
  ["/demo/style.css", ["style.css", "text/css"]],
]);

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function json(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(data));
}

async function serveDemo(request: IncomingMessage, response: ServerResponse, path: string, demoRoot: string) {
  const asset = demoAssets.get(path);
  if (!asset) throw new HttpError(404, "未找到演示资源。");
  if (request.method !== "GET") {
    response.setHeader("Allow", "GET");
    throw new HttpError(405, "演示资源仅支持 GET。");
  }
  const [file, mime] = asset;
  let body: Buffer;
  try {
    const root = await realpath(demoRoot);
    const target = await realpath(join(root, file));
    if (dirname(target) !== root || !(await stat(target)).isFile()) throw new HttpError(404, "未找到演示资源。");
    body = await readFile(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new HttpError(404, "未找到演示资源。");
    throw error;
  }
  response.writeHead(200, {
    "Content-Type": mime + "; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
  }).end(body);
}

async function readQuestion(request: IncomingMessage) {
  if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new HttpError(415, "请求正文应为 JSON。");
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBodyBytes) {
      request.resume();
      throw new HttpError(413, "请求正文过大。");
    }
    chunks.push(chunk);
  }
  let input: unknown;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "请求正文格式有误。");
  }
  if (!input || typeof input !== "object" || Object.keys(input).length !== 1
    || !("question" in input) || typeof input.question !== "string"
    || !input.question.trim() || input.question.length > 2000) {
    throw new HttpError(400, "请仅提交 1 到 2000 个字符的 question。");
  }
  return input.question.trim();
}

function sameAccess(left: AnalyticsIdentity, right: AnalyticsIdentity) {
  return (left.tenantId ?? "default") === (right.tenantId ?? "default") && !!left.maskProductNames === !!right.maskProductNames
    && left.subject === right.subject
    && left.regions.length === right.regions.length && left.regions.every((region) => right.regions.includes(region))
    && left.accessTags.length === right.accessTags.length && left.accessTags.every((tag) => right.accessTags.includes(tag));
}

async function streamTurn(response: ServerResponse, session: HostSession, question: string) {
  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-store",
    "X-Accel-Buffering": "no", "X-Content-Type-Options": "nosniff",
  });
  response.flushHeaders();
  let finished = false;
  let cancellation: Promise<void> | undefined;
  const onClose = () => {
    if (!response.writableEnded) cancellation = session.abort().catch(() => {});
  };
  const emit = (event: HostEvent) => {
    if (finished || response.destroyed) return;
    response.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
    finished = event.type === "done";
  };
  response.once("close", onClose);
  try {
    await session.ask(question, emit);
  } catch {
    emit({ type: "error", code: "ASK_FAILED", message: "本轮未能完成，请重试。" });
  } finally {
    emit({ type: "done" });
    if (!response.destroyed) response.end();
    response.off("close", onClose);
    await cancellation;
  }
}

export function createAnalyticsServer({
  auth, createSession, origin, demoRoot = defaultDemoRoot, readiness, maxSessions = 64, maxSessionsPerSubject = 8,
  sessionIdleTimeoutMs = 30 * 60_000, sessionSweepIntervalMs = 10_000, now = Date.now,
}: Options) {
  for (const [name, value] of Object.entries({ maxSessions, maxSessionsPerSubject, sessionIdleTimeoutMs, sessionSweepIntervalMs })) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(name + " 必须为正整数。");
  }
  const sessions = new Map<string, Entry>();
  let creating = 0;
  const creatingBySubject = new Map<string, number>();
  const creatingByAuthSession = new Map<string, number>();
  const revokedAuthSessions = new Set<string>();
  let sweepTask: Promise<void> | undefined;

  function increment(map: Map<string, number>, key: string, amount: number) {
    const next = (map.get(key) ?? 0) + amount;
    if (next > 0) map.set(key, next);
    else map.delete(key);
  }

  async function disposeSession(session: HostSession) {
    try { await session.abort(); } catch { /* cleanup continues */ }
    try { session.dispose(); } catch { /* cleanup continues */ }
  }

  function closeSession(sessionId: string, entry: Entry) {
    if (entry.closing) return entry.closing;
    entry.closing = (async () => {
      await disposeSession(entry.session);
      if (sessions.get(sessionId) === entry) sessions.delete(sessionId);
    })();
    return entry.closing;
  }

  async function sweepSessions() {
    if (sweepTask) return sweepTask;
    const timestamp = now();
    const expired = [...sessions.entries()].filter(([, entry]) => !entry.closing
      && (entry.authExpiresAt !== undefined && entry.authExpiresAt <= timestamp
        || !entry.busy && timestamp - entry.lastActivityAt >= sessionIdleTimeoutMs));
    sweepTask = Promise.all(expired.map(([id, entry]) => closeSession(id, entry))).then(() => {}).finally(() => {
      sweepTask = undefined;
    });
    return sweepTask;
  }

  const unsubscribeRevocations = auth.onRevoke?.(async (authSessionId) => {
    if ((creatingByAuthSession.get(authSessionId) ?? 0) > 0) revokedAuthSessions.add(authSessionId);
    const owned = [...sessions.entries()].filter(([, entry]) => entry.authSessionId === authSessionId);
    await Promise.all(owned.map(([id, entry]) => closeSession(id, entry)));
  });

  const sweepTimer = setInterval(() => { void sweepSessions(); }, sessionSweepIntervalMs);
  sweepTimer.unref();

  const server = createServer({ headersTimeout: 10000, requestTimeout: 30000 }, async (request, response) => {
    try {
      if (request.headers.origin && request.headers.origin !== origin) {
        throw new HttpError(403, "请求来源不受信任。");
      }
      // URL parsing removes dot segments. Match the raw target before parsing it.
      const rawPath = (request.url ?? "/").split("?", 1)[0];
      if (rawPath.startsWith("/demo/")) {
        await serveDemo(request, response, rawPath, demoRoot);
        return;
      }
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      await sweepSessions();
      if (await auth.handle?.(request, response, url)) return;
      if (url.pathname === "/health" && request.method === "GET") {
        const ready = !readiness || await readiness();
        json(response, ready ? 200 : 503, { status: ready ? "ready" : "unavailable" });
        return;
      }
      const principal = await auth.authenticate(request);
      if (!principal || principal.isActive?.() === false) throw new HttpError(401, "请先提供有效的登录凭据。");
      const identity: AnalyticsIdentity = {
        ...(principal.tenantId ? { tenantId: principal.tenantId } : {}),
        ...(principal.maskProductNames ? { maskProductNames: true } : {}),
        ...(principal.isActive ? { isActive: principal.isActive } : {}),
        subject: principal.subject, regions: [...principal.regions], accessTags: [...principal.accessTags],
      };
      const principalKey = JSON.stringify([identity.tenantId ?? "default", identity.subject]);
      if (url.pathname === "/api/sessions" && request.method === "POST") {
        const subjectCreating = creatingBySubject.get(principalKey) ?? 0;
        const subjectSessions = [...sessions.values()].filter((entry) =>
          (entry.identity.tenantId ?? "default") === (identity.tenantId ?? "default")
          && entry.identity.subject === identity.subject).length;
        if (subjectSessions + subjectCreating >= maxSessionsPerSubject) {
          throw new HttpError(429, "当前身份的问数会话已达到上限，请关闭或等待空闲会话回收。");
        }
        if (sessions.size + creating >= maxSessions) throw new HttpError(503, "问数服务当前会话已满，请稍后重试。");
        const sessionId = randomUUID();
        creating++;
        increment(creatingBySubject, principalKey, 1);
        increment(creatingByAuthSession, principal.authSessionId, 1);
        try {
          const session = await createSession(identity, sessionId);
          if (revokedAuthSessions.has(principal.authSessionId) || principal.isActive?.() === false) {
            await disposeSession(session);
            throw new HttpError(401, "登录凭据已失效，请重新登录。");
          }
          if (response.destroyed) {
            await disposeSession(session);
            return;
          }
          sessions.set(sessionId, {
            identity, authSessionId: principal.authSessionId, authExpiresAt: principal.authExpiresAt,
            session, busy: false, lastActivityAt: now(),
          });
          json(response, 201, { sessionId });
        } finally {
          creating--;
          increment(creatingBySubject, principalKey, -1);
          increment(creatingByAuthSession, principal.authSessionId, -1);
          if ((creatingByAuthSession.get(principal.authSessionId) ?? 0) === 0) revokedAuthSessions.delete(principal.authSessionId);
        }
        return;
      }

      const path = /^\/api\/sessions\/([0-9a-f-]{36})(\/ask)?$/u.exec(url.pathname);
      if (!path) throw new HttpError(404, "未找到该会话。");
      const candidate = sessions.get(path[1]);
      const entry = candidate && !candidate.closing ? candidate : undefined;
      if (!entry || entry.authSessionId !== principal.authSessionId || !sameAccess(entry.identity, identity)) {
        throw new HttpError(404, "未找到该会话。");
      }
      if (!path[2] && request.method === "DELETE") {
        await closeSession(path[1], entry);
        response.writeHead(204).end();
        return;
      }
      if (!path[2] || request.method !== "POST") throw new HttpError(405, "此接口不支持该请求方法。");
      if (entry.busy) throw new HttpError(409, "该会话正在执行查询。");
      entry.busy = true;
      try {
        const question = await readQuestion(request);
        if (response.destroyed) return;
        if (entry.closing || sessions.get(path[1]) !== entry) throw new HttpError(404, "会话已关闭。");
        entry.lastActivityAt = now();
        await streamTurn(response, entry.session, question);
      } finally {
        entry.busy = false;
        if (!entry.closing) entry.lastActivityAt = now();
      }
    } catch (error) {
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) response.end();
      else if (error instanceof HttpError) json(response, error.status, { error: error.message });
      else json(response, 500, { error: "请求处理失败。" });
    }
  });
  server.on("close", () => {
    clearInterval(sweepTimer);
    unsubscribeRevocations?.();
    void Promise.all([...sessions.entries()].map(([id, entry]) => closeSession(id, entry)))
      .finally(() => auth.dispose?.());
  });
  return server;
}
