import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Analytics } from "../../application/analytics.ts";
import type { AnalyticsIdentity } from "../../application/access-scope.ts";
import { parseHttpsOrigin } from "../http/public-origin.ts";
import type { HttpAuth } from "../http/server.ts";
import { createSalesMcp } from "./tools.ts";

const maxBodyBytes = 16 * 1024;
type Options = {
  auth: Pick<HttpAuth, "authenticate" | "dispose">;
  createApp: (identity: AnalyticsIdentity) => Analytics;
  publicOrigin?: string;
  readiness?: () => Promise<boolean>;
};

class RequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function fail(response: ServerResponse, status: number, message: string) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  const code = status >= 500 ? -32603 : status === 400 ? -32700 : -32000;
  response.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } }));
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const contentType = request.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") throw new RequestError(415, "MCP 请求正文应为 JSON。");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBodyBytes) {
      request.resume();
      throw new RequestError(413, "MCP 请求正文过大。");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError(400, "MCP 请求正文不是有效 JSON。");
  }
}

export function createMcpHttpServer({ auth, createApp, publicOrigin, readiness }: Options) {
  const publicSite = publicOrigin ? parseHttpsOrigin(publicOrigin, "ANALYTICS_MCP_ORIGIN") : undefined;
  const server = createServer({ requestTimeout: 15_000 }, (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    void handle(request, response).catch((error: unknown) => {
      if (response.writableEnded || response.destroyed) return;
      if (response.headersSent) response.destroy();
      else if (error instanceof RequestError) fail(response, error.status, error.message);
      else fail(response, 500, "MCP 请求处理失败。");
    });
  });
  server.once("close", () => auth.dispose?.());
  return server;

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const allowedHosts = ["127.0.0.1", "localhost"].map((host) => host + ":" + request.socket.localPort);
    const host = request.headers.host?.toLowerCase() ?? "";
    const origin = publicSite?.host === host ? publicSite.origin
      : allowedHosts.includes(host) ? "http://" + host : undefined;
    if (!origin || (request.headers.origin && request.headers.origin !== origin)) {
      return fail(response, 403, "MCP 请求来源不受信任。");
    }
    if (request.url === "/health" && request.method === "GET") {
      const ready = !readiness || await readiness();
      response.writeHead(ready ? 200 : 503, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ status: ready ? "ready" : "unavailable" }));
      return;
    }
    if (request.url !== "/mcp") return fail(response, 404, "MCP 路径不存在。");
    const identity = await auth.authenticate(request);
    if (!identity) {
      response.setHeader("WWW-Authenticate", "Bearer");
      return fail(response, 401, "需要有效的 MCP 调用令牌。");
    }
    if (request.method !== "POST") {
      response.setHeader("Allow", "POST");
      return fail(response, 405, "请使用 POST 请求。");
    }

    const body = await readBody(request);
    const disconnect = new AbortController();
    const onClose = () => { if (!response.writableEnded) disconnect.abort(); };
    response.once("close", onClose);
    if (response.destroyed) disconnect.abort();
    const mcp = createSalesMcp(() => createApp(identity), { requestSignal: disconnect.signal });
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(request, response, body);
    } finally {
      response.off("close", onClose);
      await mcp.close();
    }
  }
}
