import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Analytics } from "../../application/analytics.ts";
import type { AnalyticsIdentity } from "../../application/access-scope.ts";
import { parseHttpsOrigin } from "../http/public-origin.ts";
import type { McpAuth } from "./auth.ts";
import { createSalesMcp, requiredToolScope } from "./tools.ts";

const maxBodyBytes = 16 * 1024;
type Options = {
  auth: McpAuth;
  createApp: (identity: AnalyticsIdentity) => Analytics | Promise<Analytics>;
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
  const oauth = auth.oauth;
  const resource = oauth && new URL(oauth.metadata.resource);
  const publicSite = publicOrigin ? parseHttpsOrigin(publicOrigin, "ANALYTICS_MCP_ORIGIN")
    : resource?.protocol === "https:" ? resource : undefined;
  if (resource && publicOrigin && resource.origin !== publicSite?.origin) {
    throw new Error("ANALYTICS_MCP_OAUTH_RESOURCE 与 ANALYTICS_MCP_ORIGIN 必须使用相同来源。");
  }
  const bearerChallenge = oauth ? 'Bearer resource_metadata="' + oauth.metadataUrl + '"' : "Bearer";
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
    if (oauth && request.url === oauth.metadataPath && request.method === "GET") {
      response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(oauth.metadata));
      return;
    }
    if (request.url !== "/mcp") return fail(response, 404, "MCP 路径不存在。");
    const identity = await auth.authenticate(request);
    if (!identity) {
      const invalid = oauth && request.headers.authorization !== undefined ? ', error="invalid_token"' : "";
      response.setHeader("WWW-Authenticate", bearerChallenge + invalid);
      return fail(response, 401, "需要有效的 MCP 调用令牌。");
    }
    if (request.method !== "POST") {
      response.setHeader("Allow", "POST");
      return fail(response, 405, "请使用 POST 请求。");
    }

    const body = await readBody(request);
    const scopes = oauth ? identity.scopes ?? new Set<string>() : undefined;
    if (scopes) {
      for (const message of Array.isArray(body) ? body : [body]) {
        if (message?.method !== "tools/call") continue;
        const scope = requiredToolScope(message.params?.name);
        if (scope && !scopes.has(scope)) {
          response.setHeader("WWW-Authenticate", bearerChallenge + ', error="insufficient_scope", scope="' + scope + '"');
          return fail(response, 403, "MCP 令牌缺少工具调用范围。");
        }
      }
    }
    const disconnect = new AbortController();
    const onClose = () => { if (!response.writableEnded) disconnect.abort(); };
    response.once("close", onClose);
    if (response.destroyed) disconnect.abort();
    let app: Analytics | Promise<Analytics> | undefined;
    const mcp = createSalesMcp(() => app ??= createApp(identity), { requestSignal: disconnect.signal, scopes });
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
