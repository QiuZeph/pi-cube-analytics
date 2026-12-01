import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AnalyticsIdentity } from "../../application/access-scope.ts";
import type { HostEvent, HostSession } from "../pi/sdk-session.ts";

export type HttpAuth = {
  authenticate: (request: IncomingMessage) => AnalyticsIdentity | undefined | Promise<AnalyticsIdentity | undefined>;
  handle?: (request: IncomingMessage, response: ServerResponse, url: URL) => Promise<boolean>;
  dispose?: () => void;
};

type Options = {
  auth: HttpAuth;
  createSession: (identity: AnalyticsIdentity, sessionId: string) => Promise<HostSession>;
  origin?: string;
};

type Entry = { identity: AnalyticsIdentity; session: HostSession; busy: boolean };
const maxSessions = 64;
const maxBodyBytes = 8192;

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
  return left.subject === right.subject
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

export function createAnalyticsServer({ auth, createSession, origin }: Options) {
  const sessions = new Map<string, Entry>();
  let creating = 0;
  const server = createServer({ headersTimeout: 10000, requestTimeout: 30000 }, async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.headers.origin && request.headers.origin !== origin) {
        throw new HttpError(403, "请求来源不受信任。");
      }
      if (await auth.handle?.(request, response, url)) return;
      if (url.pathname === "/health" && request.method === "GET") {
        json(response, 200, { status: "ready" });
        return;
      }
      const identity = await auth.authenticate(request);
      if (!identity) throw new HttpError(401, "请先提供有效的登录凭据。");
      if (url.pathname === "/api/sessions" && request.method === "POST") {
        if (sessions.size + creating >= maxSessions) throw new HttpError(503, "会话数已达到上限，请关闭一个会话。");
        const sessionId = randomUUID();
        creating++;
        try {
          const session = await createSession(identity, sessionId);
          if (response.destroyed) {
            session.dispose();
            return;
          }
          sessions.set(sessionId, { identity, session, busy: false });
          json(response, 201, { sessionId });
        } finally {
          creating--;
        }
        return;
      }

      const path = /^\/api\/sessions\/([0-9a-f-]{36})(\/ask)?$/u.exec(url.pathname);
      const entry = path && sessions.get(path[1]);
      if (!entry || !sameAccess(entry.identity, identity)) throw new HttpError(404, "未找到该会话。");
      if (!path[2] && request.method === "DELETE") {
        sessions.delete(path[1]);
        try {
          await entry.session.abort();
        } finally {
          entry.session.dispose();
        }
        response.writeHead(204).end();
        return;
      }
      if (!path[2] || request.method !== "POST") throw new HttpError(405, "此接口不支持该请求方法。");
      if (entry.busy) throw new HttpError(409, "该会话正在执行查询。");
      entry.busy = true;
      try {
        const question = await readQuestion(request);
        if (response.destroyed) return;
        if (!sessions.has(path[1])) throw new HttpError(404, "会话已关闭。");
        await streamTurn(response, entry.session, question);
      } finally {
        entry.busy = false;
      }
    } catch (error) {
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) response.end();
      else if (error instanceof HttpError) json(response, error.status, { error: error.message });
      else json(response, 500, { error: "请求处理失败。" });
    }
  });
  server.on("close", () => {
    for (const { session } of sessions.values()) session.dispose();
    sessions.clear();
    auth.dispose?.();
  });
  return server;
}
