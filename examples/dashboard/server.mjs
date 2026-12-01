import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { renderDashboard } from "./view.mjs";

export const regions = { east: "华东", north: "华北", south: "华南" };
const token = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/u);
const directory = z.array(z.object({
  subject: z.string().regex(/^[A-Za-z0-9_.-]{1,120}$/u),
  token, regions: z.array(z.enum(["east", "north", "south"])).min(1)
    .refine((values) => new Set(values).size === values.length),
  accessTags: z.tuple([z.literal("sales")]),
})).min(1);
const fingerprint = (value) => createHash("sha256").update(value).digest();
const scopeKey = (regions) => [...regions].sort().join(",");
const css = readFileSync(new URL("./style.css", import.meta.url));
const monthPattern = /^[1-9]\d{3}-(?:0[1-9]|1[0-2])$/u;
const resultSchema = z.object({
  kind: z.literal("result"), requestId: z.string().min(1), catalogVersion: z.string().min(1),
  rows: z.array(z.object({
    "region.id": z.enum(["east", "north", "south"]),
    "region.name": z.string(),
    gross_revenue: z.string().regex(/^-?\d+(?:\.\d{1,2})?$/u).nullable(),
  })),
});

export function dashboardAccounts(viewerConfig, mcpConfig) {
  const parse = (value) => {
    try {
      const entries = directory.parse(JSON.parse(value));
      if (new Set(entries.map(({ subject }) => subject)).size !== entries.length
          || new Set(entries.map(({ token }) => token)).size !== entries.length) throw new Error();
      return entries;
    } catch {
      throw new Error("看板测试账号目录无效。");
    }
  };
  const viewers = parse(viewerConfig);
  const clients = parse(mcpConfig);
  const accounts = new Map(viewers.map((viewer) => {
    const matches = clients.filter((entry) => scopeKey(entry.regions) === scopeKey(viewer.regions));
    if (matches.length !== 1 || viewers.some(({ token }) => token === matches[0].token)) {
      throw new Error("每位看板用户需对应一个范围相同、凭据独立的 MCP 客户端。");
    }
    return [viewer.subject, { regions: viewer.regions, hash: fingerprint(viewer.token), mcpToken: matches[0].token }];
  }));
  return (authorization = "") => {
    const encoded = /^Basic ([A-Za-z0-9+/]{1,400}={0,2})$/iu.exec(authorization)?.[1];
    if (!encoded) return;
    const [subject, secret, extra] = Buffer.from(encoded, "base64").toString("utf8").split(":");
    const account = accounts.get(subject);
    if (!account || extra !== undefined || !token.safeParse(secret).success) return;
    if (timingSafeEqual(fingerprint(secret), account.hash)) return account;
  };
}

export function queryThroughMcp(endpoint) {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/mcp") {
    throw new Error("看板需要有效的 HTTPS MCP 地址。");
  }
  return async (token, args, requestSignal) => {
    const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(12000)]);
    const client = new Client({ name: "sales-dashboard-example", version: "1.0.0" });
    try {
      await client.connect(new StreamableHTTPClientTransport(url, {
        requestInit: { signal, headers: { Authorization: "Bearer " + token } },
      }), { signal });
      const response = await client.callTool({ name: "cube_query", arguments: args }, undefined, { signal });
      if (response.structuredContent?.code === "FORBIDDEN") return { forbidden: true };
      return resultSchema.parse(response.structuredContent);
    } finally {
      await client.close();
    }
  };
}

export function createDashboard({ authenticate, query }) {
  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    void handle(request, response).catch(() => {
      if (!response.destroyed && !response.writableEnded) {
        response.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" }).end("暂时无法连接销售数据服务。");
      }
    });
  });

  async function handle(request, response) {
    const port = request.socket.localPort;
    if (request.headers.host !== "127.0.0.1:" + port || request.method !== "GET") {
      return response.writeHead(403).end();
    }
    const url = new URL(request.url, "http://127.0.0.1:" + port);
    if (url.pathname === "/style.css") {
      return response.writeHead(200, { "Content-Type": "text/css; charset=utf-8" }).end(css);
    }
    if (url.pathname !== "/") return response.writeHead(404).end();
    const account = authenticate(request.headers.authorization);
    if (!account) {
      return response.writeHead(401, {
        "WWW-Authenticate": 'Basic realm="Sales dashboard", charset="UTF-8"',
        "Content-Type": "text/plain; charset=utf-8",
      }).end("请输入测试身份的用户名和令牌。");
    }
    const selectedMonth = url.searchParams.get("month") ?? "2026-10";
    const region = url.searchParams.get("region") ?? "";
    const month = monthPattern.test(selectedMonth) ? selectedMonth : "2026-10";
    const choices = Object.entries(regions).filter(([id]) => account.regions.includes(id));
    const render = (status, extra) => {
      if (!response.destroyed) response.writeHead(status, { "Content-Type": "text/html; charset=utf-8" })
        .end(renderDashboard({ month, region, choices, ...extra }));
    };
    if (month !== selectedMonth || [...new Set(url.searchParams.keys())].some((key) =>
      !["month", "region"].includes(key) || url.searchParams.getAll(key).length !== 1)) {
      return render(400, { error: "请选择有效的统计月份。" });
    }
    if (region && !account.regions.includes(region)) return render(403, { error: "当前账号没有该区域的查询权限。" });

    const disconnect = new AbortController();
    response.once("close", () => { if (!response.writableEnded) disconnect.abort(); });
    try {
      const result = await query(account.mcpToken, {
        metric: "gross_revenue", groupBy: ["region"], time: { month }, ...(region ? { region } : {}),
      }, disconnect.signal);
      if (result.forbidden) return render(403, { error: "当前账号没有该区域的查询权限。" });
      if (result.rows.some((row) => !account.regions.includes(row["region.id"]) || region && row["region.id"] !== region)) {
        return render(502, { error: "返回数据与授权区域不一致，请重试。" });
      }
      render(200, { result });
    } catch {
      if (!disconnect.signal.aborted) render(502, { error: "暂时无法取数，请稍后重试。" });
    }
  }
}
