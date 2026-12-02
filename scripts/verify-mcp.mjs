import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createLocalAuth } from "../src/adapters/http/identity-config.ts";
import { createAnalyticsServer } from "../src/adapters/http/server.ts";
import { createLocalMcpServer } from "../src/adapters/mcp/local-server.ts";
import { createAnalyticsSession } from "../src/adapters/pi/sdk-session.ts";
import stage4HttpModel from "../tests/fixtures/stage4-http-model.ts";
import { exactAmount, postgresAnswers, postgresEastNetTotals, postgresGrossByRegion } from "./verification/stage3-postgres.mjs";

const args = process.argv.slice(2);
assert.ok(!args.length || args.length === 1 && args[0] === "--live", "用法：npm run verify:mcp [-- --live]");
const live = args.includes("--live");
const model = process.env.DEEPSEEK_MODEL || "deepseek-flash";
if (live) {
  assert.ok(process.env.DEEPSEEK_API_KEY || (process.env.OPENAI_API_KEY
    && /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/u.test(process.env.OPENAI_API_ENDPOINT ?? "")), "请配置 DeepSeek 凭据。");
  assert.ok(!process.env.ANALYTICS_MODEL_PROVIDER && !process.env.ANALYTICS_MODEL_ID, "真实验收使用 DEEPSEEK_MODEL 选择模型。");
}
const batch = randomBytes(8).toString("hex");
const users = ["east", "south"].map((region) => ({
  subject: "mcp-check-" + region + "-" + batch, regions: [region], accessTags: ["sales"], token: randomBytes(32).toString("base64url"),
}));
const expected = postgresAnswers();
const expectedRegions = postgresGrossByRegion();
const eastNet = postgresEastNetTotals();
const normalize = (rows) => rows.map((row) => ({ ...row, gross_revenue: exactAmount(row.gross_revenue) }));
const credentials = JSON.stringify(users);
const mcp = (await createLocalMcpServer(credentials)).listen(0, "127.0.0.1");
const http = createAnalyticsServer({
  auth: createLocalAuth(credentials),
  createSession: (identity, sessionId) => createAnalyticsSession(identity, {
    sessionId,
    ...(live ? {} : { model: { provider: "stage4-http", id: "analytics-fixture" }, additionalFactories: [stage4HttpModel] }),
  }),
}).listen(0, "127.0.0.1");
await Promise.all([once(mcp, "listening"), once(http, "listening")]);
const url = new URL("http://127.0.0.1:" + mcp.address().port + "/mcp");
const httpUrl = "http://127.0.0.1:" + http.address().port;
const input = {
  metric: "gross_revenue", time: { month: "2026-10" }, groupBy: ["product"],
  sort: { field: "gross_revenue", direction: "desc" }, limit: 5,
};
const report = [];

try {
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(httpUrl + "/api/sessions", { method: "POST" })).status, 401);
  for (const user of users) {
    const [region] = user.regions;
    const client = new Client({ name: "mcp-verification", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: "Bearer " + user.token } },
    });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      assert.equal(tools.length, 3);
      const call = async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
      const metrics = await call("cube_search", { term: "销售额" });
      assert.deepEqual(metrics.candidates.map(({ id }) => id), ["gross_revenue"]);
      const dims = await call("cube_dimensions", { metric: "gross_revenue" });
      assert.deepEqual(dims.candidates.find(({ id }) => id === "region").values.map(({ id }) => id), [region]);
      const result = await call("cube_query", input);
      assert.equal(result.kind, "result", JSON.stringify(result));
      assert.equal(result.regionLabel, "授权区域");
      assert.ok(expected[region].rows.length > 0);
      assert.deepEqual(normalize(result.rows), normalize(expected[region].rows));
      const denied = await call("cube_query", { ...input, region: region === "east" ? "south" : "east" });
      assert.equal(denied.code, "FORBIDDEN");
      console.log("MCP", region, "查数与独立 PostgreSQL 一致，越区查询被拒绝。");

      const grouped = await call("cube_query", { metric: input.metric, time: input.time, groupBy: ["region"] });
      assert.equal(grouped.kind, "result", JSON.stringify(grouped));
      const expectedRows = expectedRegions.filter((row) => row["region.id"] === region);
      assert.equal(expectedRows.length, 1);
      assert.deepEqual(normalize(grouped.rows), normalize(expectedRows));
      const headers = { Authorization: "Bearer " + user.token, "Content-Type": "application/json" };
      const opened = await fetch(httpUrl + "/api/sessions", { method: "POST", headers, signal: AbortSignal.timeout(10000) });
      assert.equal(opened.status, 201, await opened.clone().text());
      const { sessionId } = await opened.json();
      async function ask(question) {
        const response = await fetch(httpUrl + "/api/sessions/" + sessionId + "/ask", {
          method: "POST", headers, body: JSON.stringify({ question }), signal: AbortSignal.timeout(35000),
        });
        assert.equal(response.status, 200, await response.clone().text());
        assert.match(response.headers.get("content-type"), /^text\/event-stream/u);
        const events = (await response.text()).split("\n\n").filter(Boolean).map((frame) =>
          JSON.parse(frame.split("\n").find((line) => line.startsWith("data: ")).slice(6)));
        assert.equal(events.at(-1)?.type, "done");
        assert.equal(events.filter(({ type }) => type === "done").length, 1);
        return events;
      }
      const missingTime = await ask("授权区域的销售总额是多少？");
      assert.equal(missingTime.find(({ type }) => type === "clarification")?.field, "time", JSON.stringify(missingTime));
      assert.ok(!missingTime.some(({ type }) => type === "result"));
      const dated = await ask("2026-10");
      const datedResult = dated.find(({ type }) => type === "result");
      assert.equal(exactAmount(datedResult?.rows[0]?.gross_revenue), exactAmount(expectedRows[0].gross_revenue));
      const first = await ask("按区域列出 2026 年 10 月的收入");
      const clarification = first.find(({ type }) => type === "clarification");
      assert.equal(clarification?.field, "metric", JSON.stringify(first));
      assert.deepEqual(clarification.options.map(({ id }) => id).sort(), ["gross_revenue", "net_revenue"]);
      assert.equal(first.some(({ type }) => type === "result"), false);
      const confirmed = await ask("销售总额");
      const followup = await ask("改查全国");
      const piRequests = [];
      const ranking = (await ask("2026 年 10 月按销售总额从高到低列出授权区域内排名前五的商品。"))
        .find(({ type }) => type === "result");
      assert.ok(ranking?.requestId && result.requestId);
      assert.deepEqual(normalize(ranking.rows), normalize(result.rows));
      assert.equal(ranking.catalogVersion, result.catalogVersion);
      for (const events of [confirmed, followup]) {
        const pi = events.find(({ type }) => type === "result");
        assert.deepEqual(pi?.rows, grouped.rows, JSON.stringify(events));
        assert.deepEqual(pi.columns, grouped.columns);
        assert.deepEqual(pi.metric, grouped.metric);
        assert.deepEqual(pi.time, grouped.state.time);
        assert.ok(pi.requestId && pi.catalogVersion === grouped.catalogVersion);
        piRequests.push(pi.requestId);
      }
      const opposite = region === "east" ? "华南" : "华东";
      const rejected = await ask("只查" + opposite + "销售额");
      assert.equal(rejected.some(({ type }) => type === "result"), false);
      assert.equal(rejected.find(({ type }) => type === "error")?.code, "FORBIDDEN", JSON.stringify(rejected));
      const keyboardQuestion = process.env.CATALOG_ELASTICSEARCH_URL && !live
        ? "查 2026 年 10 月华东键的净收入" : "查 2026 年 10 月华东商品 p01 的净收入";
      const keyboardInput = { metric: "net_revenue", time: input.time, region: "east", productId: "p01" };
      if (process.env.MILVUS_URL) {
        const exact = await call("cube_search", { term: "收入" });
        assert.equal(exact.ambiguous, true);
        assert.deepEqual(exact.candidates.map(({ id }) => id).sort(), ["gross_revenue", "net_revenue"]);
        const semantic = await call("cube_search", { term: "扣完折扣收了多少钱" });
        assert.ok(semantic.candidates?.some(({ id }) => id === "net_revenue"), JSON.stringify(semantic));
      }
      if (process.env.CATALOG_ELASTICSEARCH_URL) {
        const product = await call("cube_dimensions", { kind: "product", term: "键", metric: keyboardInput.metric });
        assert.deepEqual(product.candidates.map(({ id }) => id), ["p01"]);
        keyboardInput.productId = product.candidates[0].id;
        const regions = await call("cube_dimensions", { kind: "region", term: "华", metric: keyboardInput.metric });
        assert.deepEqual(regions.candidates.map(({ id }) => id), [region]);
        const missing = await call("cube_dimensions", { kind: "product", term: "没有这个商品", metric: keyboardInput.metric });
        assert.deepEqual(missing.candidates, []);
        console.log("Elasticsearch:", region, "部分商品名解析为", keyboardInput.productId, "区域候选已隔离");
      }
      const mcpKeyboard = await call("cube_query", keyboardInput);
      const piKeyboardEvents = await ask(keyboardQuestion);
      const productChecks = [];
      if (region === "east") {
        const allInput = { metric: keyboardInput.metric, time: keyboardInput.time, region: keyboardInput.region };
        const mcpAll = await call("cube_query", allInput);
        const piAllEvents = await ask("改查全部商品的净收入");
        for (const [mcpResult, piEvents, productId, expectedNet, pinned] of [
          [mcpKeyboard, piKeyboardEvents, "p01", eastNet.keyboard, "285"],
          [mcpAll, piAllEvents, undefined, eastNet.all, "1536"],
        ]) {
          const pi = piEvents.find(({ type }) => type === "result");
          assert.equal(mcpResult.kind, "result", JSON.stringify(mcpResult));
          assert.deepEqual(pi?.rows, mcpResult.rows, JSON.stringify(piEvents));
          assert.equal(pi.scope.productId, productId);
          assert.equal(mcpResult.state.productId, productId);
          assert.equal(pi.scope.region, "east");
          assert.equal(exactAmount(expectedNet.rows[0].net_revenue), pinned);
          assert.equal(exactAmount(mcpResult.rows[0].net_revenue), pinned);
          productChecks.push({ productId, rows: mcpResult.rows, postgres: expectedNet, mcpRequestId: mcpResult.requestId, piRequestId: pi.requestId });
        }
      } else {
        assert.equal(mcpKeyboard.code, "FORBIDDEN");
        assert.equal(piKeyboardEvents.find(({ type }) => type === "error")?.code, "FORBIDDEN", JSON.stringify(piKeyboardEvents));
      }
      report.push({ region, rows: grouped.rows, postgres: expectedRows, catalogVersion: grouped.catalogVersion,
        mcpRequestId: grouped.requestId, piRequests, clarification: clarification.field, deniedCode: "FORBIDDEN", productChecks,
        ranking: { rows: result.rows, piRequestId: ranking.requestId, mcpRequestId: result.requestId } });
      console.log("HTTP/SSE", region, "澄清、查数、追问与 MCP/PostgreSQL 对账通过，越区请求被拒绝。");
    } finally {
      await client.close();
    }
  }
  const reports = new URL("../.pi-local/", import.meta.url);
  await mkdir(reports, { recursive: true });
  await writeFile(new URL(live ? "mcp-live.json" : "mcp-verification.json", reports),
    JSON.stringify({ live, model: live ? model : "analytics-fixture", checks: report }, null, 2) + "\n");
} finally {
  await Promise.all([mcp, http].map((server) => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  })));
}
