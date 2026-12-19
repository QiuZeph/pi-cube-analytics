import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import Value from "typebox/value";
import salesConfig from "../config/catalog.sales.zh-CN.json" with { type: "json" };
import { createSalesMcp } from "../src/adapters/mcp/tools.ts";
import { registerAnalyticsTools } from "../src/adapters/pi/analytics-tools.ts";
import { createPiMcpClient } from "../src/adapters/pi/mcp-client.ts";
import { createAnalytics } from "../src/application/analytics.ts";
import { resolveRange } from "../src/domain/query-state.ts";
import { createCubeAnalytics } from "../src/infrastructure/cube/analytics-data.ts";

const now = new Date("2026-11-30T12:00:00Z");
const tz = "Asia/Shanghai";

const catalog = {
  ...salesConfig,
  version: "date-boundary-test",
  metrics: salesConfig.metrics.map((metric) => ({ ...metric, title: metric.aliases[0], definition: "测试口径" })),
};

test("resolveRange converts endInclusive once across calendar boundaries and rejects invalid or mutually exclusive inputs", () => {
  // 10 月 1 日至 11 月 1 日（含末日）
  assert.deepEqual(resolveRange({ start: "2026-10-01", endInclusive: "2026-11-01" }, now, tz),
    { start: "2026-10-01", endExclusive: "2026-11-02" });
  // 11 月 1 日之前（显式排他，兼容旧客户端）
  assert.deepEqual(resolveRange({ start: "2026-10-01", endExclusive: "2026-11-01" }, now, tz),
    { start: "2026-10-01", endExclusive: "2026-11-01" });
  // 同日
  assert.deepEqual(resolveRange({ start: "2026-10-31", endInclusive: "2026-10-31" }, now, tz),
    { start: "2026-10-31", endExclusive: "2026-11-01" });
  // 跨 30 天 / 31 天月
  assert.deepEqual(resolveRange({ start: "2026-04-01", endInclusive: "2026-04-30" }, now, tz),
    { start: "2026-04-01", endExclusive: "2026-05-01" });
  assert.deepEqual(resolveRange({ start: "2026-10-01", endInclusive: "2026-10-31" }, now, tz),
    { start: "2026-10-01", endExclusive: "2026-11-01" });
  // 跨年
  assert.deepEqual(resolveRange({ start: "2025-12-15", endInclusive: "2025-12-31" }, now, tz),
    { start: "2025-12-15", endExclusive: "2026-01-01" });
  // 闰年闰日与非闰年 2 月底
  assert.deepEqual(resolveRange({ start: "2024-02-01", endInclusive: "2024-02-28" }, now, tz),
    { start: "2024-02-01", endExclusive: "2024-02-29" });
  assert.deepEqual(resolveRange({ start: "2024-02-01", endInclusive: "2024-02-29" }, now, tz),
    { start: "2024-02-01", endExclusive: "2024-03-01" });
  assert.deepEqual(resolveRange({ start: "2025-02-01", endInclusive: "2025-02-28" }, now, tz),
    { start: "2025-02-01", endExclusive: "2025-03-01" });

  // 互斥字段与非法日期
  for (const invalid of [
    { start: "2026-10-01", endInclusive: "2026-11-01", endExclusive: "2026-11-02" },
    { start: "2026-10-01", endInclusive: "2026-11-01", endExclusive: "" },
    { start: "2026-10-01" },
    { start: "2025-02-01", endInclusive: "2025-02-29" },
    { start: "2026-04-01", endInclusive: "2026-04-31" },
    { start: "2026-01-01", endInclusive: "2026-13-01" },
    { start: "9999-12-01", endInclusive: "9999-12-31" },
    { start: "2026-11-02", endInclusive: "2026-11-01" },
    { start: "2026-11-01", endExclusive: "2026-11-01" },
    { start: "2026-10-1", endInclusive: "2026-11-01" },
  ]) {
    assert.throws(() => resolveRange(invalid, now, tz), (error) => error.code === "INVALID_INPUT" && error.field === "time",
      JSON.stringify(invalid));
  }
});

test("end-day and next-day midnight transactions are neither under-counted nor over-counted", async () => {
  const transactions = [
    { ts: "2026-10-01T00:00:00+08:00", region: "east", amount: 100 },
    { ts: "2026-10-31T23:59:59+08:00", region: "east", amount: 200 },
    { ts: "2026-11-01T00:00:00+08:00", region: "east", amount: 400 },
    { ts: "2026-11-01T23:59:59+08:00", region: "east", amount: 800 },
    { ts: "2026-11-02T00:00:00+08:00", region: "east", amount: 1600 },
  ];
  const cubeQueries = [];
  const data = createCubeAnalytics(catalog, async (query) => {
    cubeQueries.push(query);
    const startFilter = query.filters.find((f) => f.operator === "afterOrOnDate")?.values[0];
    const endFilter = query.filters.find((f) => f.operator === "beforeDate")?.values[0];
    const startMs = Date.parse(startFilter + "+08:00");
    const endMs = Date.parse(endFilter + "+08:00");
    const total = transactions
      .filter((tx) => {
        const ms = Date.parse(tx.ts);
        return ms >= startMs && ms < endMs;
      })
      .reduce((sum, tx) => sum + tx.amount, 0);
    return [{ "sales_gross.gross_revenue": total.toFixed(2) }];
  });
  const app = createAnalytics({
    catalog: data.catalog, data, accessTags: ["sales"],
    identity: { subject: "east-user", accessTags: ["sales"], regions: ["east"] }, now: () => now,
  });

  // 含末日：10 月 1 日至 11 月 1 日（包含 11-01 零点与 23:59:59，排除 11-02 零点）
  app.beginTurn("2026年10月1日至11月1日华东销售总额");
  const inclusive = await app.query({ mode: "new", metric: "gross_revenue", time: { start: "2026-10-01", endInclusive: "2026-11-01" } });
  assert.equal(inclusive.kind, "result");
  assert.deepEqual(inclusive.state.time, { start: "2026-10-01", endExclusive: "2026-11-02" });
  assert.equal(inclusive.rows[0].gross_revenue, "1500.00");
  assert.equal(cubeQueries[0].filters.find((f) => f.operator === "beforeDate").values[0], "2026-11-02T00:00:00.000");

  // 显式排他：10 月 1 日至 11 月 1 日之前（排除 11-01 零点及之后）
  app.beginTurn("2026年10月1日至11月1日之前华东销售总额");
  const exclusive = await app.query({ mode: "new", metric: "gross_revenue", time: { start: "2026-10-01", endExclusive: "2026-11-01" } });
  assert.equal(exclusive.kind, "result");
  assert.deepEqual(exclusive.state.time, { start: "2026-10-01", endExclusive: "2026-11-01" });
  assert.equal(exclusive.rows[0].gross_revenue, "300.00");
  assert.equal(cubeQueries[1].filters.find((f) => f.operator === "beforeDate").values[0], "2026-11-01T00:00:00.000");
});

test("Pi tool schema enforces endInclusive/endExclusive mutual exclusion and converts once across clarifications and Pi-MCP", async (t) => {
  const registered = new Map();
  registerAnalyticsTools(
    { on() {}, registerTool(def) { registered.set(def.name, def); } },
    { beginTurn() {}, getState: () => ({}), restore() {} },
    true,
  );
  const querySchema = registered.get("cube_query").parameters;
  assert.equal(Value.Check(querySchema, { mode: "new", metric: "gross_revenue", time: { start: "2026-10-01", endInclusive: "2026-11-01" } }), true);
  assert.equal(Value.Check(querySchema, { mode: "new", metric: "gross_revenue", time: { start: "2026-10-01", endExclusive: "2026-11-01" } }), true);
  assert.equal(Value.Check(querySchema, {
    mode: "new", metric: "gross_revenue", time: { start: "2026-10-01", endInclusive: "2026-11-01", endExclusive: "2026-11-02" },
  }), false);
  assert.equal(Value.Check(querySchema, {
    plan: { kind: "lowest_region_products", metric: "gross_revenue", time: { start: "2026-10-01", endInclusive: "2026-11-01" }, limit: 3 },
  }), true);
  assert.equal(Value.Check(querySchema, {
    plan: { kind: "lowest_region_products", metric: "gross_revenue", time: { start: "2026-10-01", endInclusive: "2026-11-01", endExclusive: "2026-11-02" }, limit: 3 },
  }), false);

  // End-to-end Pi -> in-process MCP -> Cube: endInclusive converts once, never double-shifted
  const cubeQueries = [];
  const data = createCubeAnalytics(catalog, async (query) => {
    cubeQueries.push(query);
    return [{ "sales_net.net_revenue": "500.00" }];
  });
  const identity = { subject: "pi-user", accessTags: ["sales"], regions: ["east"] };
  const mcp = createPiMcpClient(() => createAnalytics({ catalog: data.catalog, data, accessTags: ["sales"], identity, now: () => now }));
  t.after(() => mcp.close());
  const app = createAnalytics({
    catalog: data.catalog, data: { ...data, execute: mcp.execute }, accessTags: ["sales"], identity, now: () => now,
  });

  // 1) Ambiguous metric clarification -> resume -> single conversion
  app.beginTurn("2026年10月1日至11月1日华东收入");
  const askRes = await app.ask({ mode: "new", time: { start: "2026-10-01", endInclusive: "2026-11-01" } }, "metric");
  assert.equal(askRes.field, "metric");
  app.beginTurn("净收入");
  const resumed = await app.query({ mode: "new" });
  assert.equal(resumed.kind, "result");
  assert.deepEqual(resumed.state.time, { start: "2026-10-01", endExclusive: "2026-11-02" });
  assert.equal(cubeQueries[0].filters.find((f) => f.operator === "beforeDate").values[0], "2026-11-02T00:00:00.000");

  // 2) Followup without time keeps the already-normalized range without adding another day
  app.beginTurn("再查一次");
  const followup = await app.query({ mode: "followup" });
  assert.equal(followup.kind, "result");
  assert.deepEqual(followup.state.time, { start: "2026-10-01", endExclusive: "2026-11-02" });
  assert.equal(cubeQueries[1].filters.find((f) => f.operator === "beforeDate").values[0], "2026-11-02T00:00:00.000");

  // 3) Deferred metric clarification (verifyScope) -> confirm -> single conversion
  app.beginTurn("新问题，2026年10月1日至11月1日华东收入");
  assert.equal(app.deferMetricClarification().field, "metric");
  app.beginTurn("净收入");
  const verify = await app.query({ mode: "new", time: { start: "2026-10-01", endInclusive: "2026-11-01" } });
  assert.equal(verify.field, "query");
  assert.deepEqual(verify.scope.time, { start: "2026-10-01", endExclusive: "2026-11-02" });
  app.beginTurn("确认执行");
  const confirmed = await app.query({ mode: "new" });
  assert.equal(confirmed.kind, "result");
  assert.deepEqual(confirmed.state.time, { start: "2026-10-01", endExclusive: "2026-11-02" });
  assert.equal(cubeQueries[2].filters.find((f) => f.operator === "beforeDate").values[0], "2026-11-02T00:00:00.000");
});

test("MCP server supports endInclusive, preserves legacy endExclusive, and rejects mutual exclusion or invalid dates", async (t) => {
  const cubeQueries = [];
  const data = createCubeAnalytics(catalog, async (query) => {
    cubeQueries.push(query);
    return [{ "sales_gross.gross_revenue": "42.00" }];
  });
  const identity = { subject: "mcp-user", accessTags: ["sales"], regions: ["east"] };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createSalesMcp(() => createAnalytics({ catalog: data.catalog, data, accessTags: ["sales"], identity, now: () => now }));
  const client = new Client({ name: "date-boundary-mcp-test", version: "1.0.0" });
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const inclusive = await client.callTool({
    name: "cube_query",
    arguments: { metric: "gross_revenue", time: { start: "2026-10-01", endInclusive: "2026-11-01" } },
  });
  assert.equal(inclusive.structuredContent.kind, "result");
  assert.deepEqual(inclusive.structuredContent.state.time, { start: "2026-10-01", endExclusive: "2026-11-02" });
  assert.equal(cubeQueries[0].filters.find((f) => f.operator === "beforeDate").values[0], "2026-11-02T00:00:00.000");

  const exclusive = await client.callTool({
    name: "cube_query",
    arguments: { metric: "gross_revenue", time: { start: "2026-10-01", endExclusive: "2026-11-01" } },
  });
  assert.equal(exclusive.structuredContent.kind, "result");
  assert.deepEqual(exclusive.structuredContent.state.time, { start: "2026-10-01", endExclusive: "2026-11-01" });
  assert.equal(cubeQueries[1].filters.find((f) => f.operator === "beforeDate").values[0], "2026-11-01T00:00:00.000");

  const both = await client.callTool({
    name: "cube_query",
    arguments: { metric: "gross_revenue", time: { start: "2026-10-01", endInclusive: "2026-11-01", endExclusive: "2026-11-02" } },
  });
  assert.equal(both.isError, true);

  const badLeap = await client.callTool({
    name: "cube_query",
    arguments: { metric: "gross_revenue", time: { start: "2025-02-01", endInclusive: "2025-02-29" } },
  });
  assert.equal(badLeap.isError, true);
  assert.equal(badLeap.structuredContent.code, "INVALID_INPUT");
  assert.equal(cubeQueries.length, 2);
});

test("two-step plan inherits normalized dates and authorized region, handles ties, empty results, followup and permission shrink", async () => {
  function buildApp(regions, executor) {
    const queries = [];
    const data = createCubeAnalytics(catalog, async (query, options) => {
      queries.push(query);
      return executor(query, options);
    });
    const app = createAnalytics({
      catalog: data.catalog, data, accessTags: ["sales"],
      identity: { subject: "planner", accessTags: ["sales"], regions }, now: () => now,
    });
    return { app, queries };
  }

  // 1) Tie-breaking & two-step inheritance with endInclusive + followup "换成上个月"
  const regionTotals = { east: "100.00", south: "100.00" };
  const wider = buildApp(["east", "south"], (query) => {
    if (query.dimensions?.includes("sales_gross.region_id")) {
      // Simulate Cube obeying order { gross_revenue: asc, region_id: asc } -> east wins tie over south
      assert.deepEqual(query.order, { "sales_gross.gross_revenue": "asc", "sales_gross.region_id": "asc" });
      const allowed = query.filters.find((f) => f.member === "sales_gross.region_id").values;
      const sorted = [...allowed].sort((a, b) => Number(regionTotals[a]) - Number(regionTotals[b]) || a.localeCompare(b));
      return [{ "sales_gross.region_id": sorted[0], "sales_gross.region_name": sorted[0], "sales_gross.gross_revenue": regionTotals[sorted[0]] }];
    }
    return [{ "sales_gross.product_id": "p01", "sales_gross.product_name": "键盘", "sales_gross.gross_revenue": "60.00" }];
  });

  wider.app.beginTurn("先找2026年10月1日至11月1日销售额最低的区域，再查该区域前三名商品");
  const planRes = await wider.app.runPlan({
    kind: "lowest_region_products", metric: "gross_revenue", time: { start: "2026-10-01", endInclusive: "2026-11-01" }, limit: 3,
  });
  assert.equal(planRes.kind, "result");
  assert.equal(planRes.steps.length, 2);
  assert.equal(planRes.steps[0].state.metric, "gross_revenue");
  assert.equal(planRes.steps[1].state.metric, "gross_revenue");
  assert.deepEqual(planRes.steps[0].state.time, { start: "2026-10-01", endExclusive: "2026-11-02" });
  assert.deepEqual(planRes.steps[1].state.time, { start: "2026-10-01", endExclusive: "2026-11-02" });
  assert.equal(planRes.steps[1].state.region, "east");
  assert.deepEqual(wider.queries[1].filters.find((f) => f.member === "sales_gross.region_id").values, ["east"]);
  assert.equal(wider.queries[0].filters.find((f) => f.operator === "beforeDate").values[0], "2026-11-02T00:00:00.000");
  assert.equal(wider.queries[1].filters.find((f) => f.operator === "beforeDate").values[0], "2026-11-02T00:00:00.000");

  // Followup "换成上个月" only replaces time
  wider.app.beginTurn("换成上个月");
  const prevMonth = await wider.app.query({ mode: "followup", time: { month: "last" } });
  assert.equal(prevMonth.kind, "result");
  assert.deepEqual(prevMonth.state, { ...planRes.steps[1].state, time: { start: "2026-10-01", endExclusive: "2026-11-01" } });

  // 2) Empty step-1 result stops before step 2
  const empty = buildApp(["east", "south"], () => []);
  empty.app.beginTurn("先找销售额最低的区域，再查商品排名");
  const emptyRes = await empty.app.runPlan({
    kind: "lowest_region_products", metric: "gross_revenue", time: { start: "2026-10-01", endInclusive: "2026-11-01" }, limit: 3,
  });
  assert.equal(emptyRes.code, "NO_REGION_RESULT");
  assert.equal(empty.queries.length, 1);

  // 3) Mid-conversation permission shrink: south won step 1, then scope shrinks to ["east"] -> followup denied
  const southWins = buildApp(["east", "south"], (query) => {
    if (query.dimensions?.includes("sales_gross.region_id")) {
      return [{ "sales_gross.region_id": "south", "sales_gross.region_name": "华南", "sales_gross.gross_revenue": "50.00" }];
    }
    return [{ "sales_gross.product_id": "p02", "sales_gross.product_name": "鼠标", "sales_gross.gross_revenue": "50.00" }];
  });
  southWins.app.beginTurn("先找2026年10月1日至11月1日销售额最低的区域，再查该区域前三名商品");
  const southPlan = await southWins.app.runPlan({
    kind: "lowest_region_products", metric: "gross_revenue", time: { start: "2026-10-01", endInclusive: "2026-11-01" }, limit: 3,
  });
  assert.equal(southPlan.kind, "result");
  assert.equal(southPlan.state.region, "south");

  const shrunk = buildApp(["east"], () => { throw new Error("should not execute after permission shrink"); });
  shrunk.app.restore(southWins.app.getState());
  shrunk.app.beginTurn("换成上个月");
  const denied = await shrunk.app.query({ mode: "followup", time: { month: "last" } });
  assert.equal(denied.code, "FORBIDDEN");
  assert.equal(shrunk.queries.length, 0);
});

test("beginTurn resumes candidate-free time clarification for explicit ISO and Chinese date ranges while rejecting invalid or ambiguous replies", async () => {
  function buildApp(regions = ["east", "south"], extraCatalog = catalog) {
    const queries = [];
    const data = createCubeAnalytics(extraCatalog, async (query) => {
      queries.push(query);
      return [{ "sales_net.product_id": "p01", "sales_net.product_name": "键盘", "sales_net.net_revenue": "120.00" }];
    });
    const app = createAnalytics({
      catalog: data.catalog, data, accessTags: ["sales"],
      identity: { subject: "clarify-user", accessTags: ["sales"], regions }, now: () => now,
    });
    return { app, queries };
  }

  // 1) ISO to ISO (inclusive default) inherits original metric, region, groupBy, sort, limit
  const isoCase = buildApp(["east", "south"]);
  isoCase.app.beginTurn("查华东净收入前三名商品");
  const askIso = await isoCase.app.query({
    mode: "new", metric: "net_revenue", region: "east", groupBy: ["product"],
    sort: { field: "net_revenue", direction: "desc" }, limit: 3,
  });
  assert.equal(askIso.kind, "clarification");
  assert.equal(askIso.field, "time");
  assert.equal(askIso.options.length, 0);
  isoCase.app.beginTurn("2026-10-01 到 2026-11-01");
  assert.equal(isoCase.app.getState().pending, undefined);
  const resIso = await isoCase.app.query({ mode: "new", metric: "gross_revenue", region: "south", limit: 1 });
  assert.equal(resIso.kind, "result");
  assert.deepEqual(resIso.state, {
    metric: "net_revenue", groupBy: ["product"], customer: undefined, region: "east",
    time: { start: "2026-10-01", endExclusive: "2026-11-02" }, granularity: undefined,
    sort: { field: "net_revenue", direction: "desc" }, limit: 3,
  });
  assert.equal(isoCase.queries.length, 1);
  assert.equal(isoCase.queries[0].filters.find((f) => f.operator === "beforeDate").values[0], "2026-11-02T00:00:00.000");

  // 2) Chinese YYYY年M月D日至M月D日 (inclusive default) & explicit exclusive (之前)
  const zhCase = buildApp(["east"]);
  zhCase.app.beginTurn("查华东净收入");
  assert.equal((await zhCase.app.query({ mode: "new", metric: "net_revenue" })).field, "time");
  zhCase.app.beginTurn("2026年10月1日至11月1日");
  const resZh = await zhCase.app.query({ mode: "new" });
  assert.equal(resZh.kind, "result");
  assert.deepEqual(resZh.state.time, { start: "2026-10-01", endExclusive: "2026-11-02" });

  // Explicit exclusive suffix
  zhCase.app.beginTurn("改查全期");
  assert.equal((await zhCase.app.query({ mode: "followup", time: null })).field, "time");
  zhCase.app.beginTurn("2026年10月1日至11月1日之前");
  const resExcl = await zhCase.app.query({ mode: "new" });
  assert.equal(resExcl.kind, "result");
  assert.deepEqual(resExcl.state.time, { start: "2026-10-01", endExclusive: "2026-11-01" });

  // 3) Legacy year-month still works
  zhCase.app.beginTurn("改查全期");
  assert.equal((await zhCase.app.query({ mode: "followup", time: null })).field, "time");
  zhCase.app.beginTurn("2026年10月");
  const resMonth = await zhCase.app.query({ mode: "new" });
  assert.equal(resMonth.kind, "result");
  assert.deepEqual(resMonth.state.time, { start: "2026-10-01", endExclusive: "2026-11-01" });

  // 4) Invalid or ambiguous replies keep state.pending and never guess or execute
  const invalidReplies = [
    "10月1日至11月1日", // missing start year
    "2026年12月1日至1月1日", // cross-year without explicit end year
    "2025-02-01 到 2025-02-29", // non-leap year invalid date
    "2026-11-02 到 2026-11-01", // reversed range
    "2026-10-01 至 2026-10-01 之前", // empty exclusive range
    "2026-10-01 到 2026-11-01 华南", // extra trailing text
    "最近30天", // relative phrase
    "2026-13", // invalid month
  ];
  for (const reply of invalidReplies) {
    const bad = buildApp(["east"]);
    bad.app.beginTurn("查华东净收入");
    assert.equal((await bad.app.query({ mode: "new", metric: "net_revenue" })).field, "time");
    bad.app.beginTurn(reply);
    assert.ok(bad.app.getState().pending, "should keep pending for: " + reply);
    const blocked = await bad.app.query({ mode: "new" });
    assert.equal(blocked.kind, "clarification", "should not execute for: " + reply);
    assert.equal(blocked.field, "time");
    assert.equal(bad.queries.length, 0);
  }

  // 5) Permission shrink across restore drops unauthorized pending time draft
  const wide = buildApp(["east", "south"]);
  wide.app.beginTurn("查华南净收入");
  assert.equal((await wide.app.query({ mode: "new", metric: "net_revenue", region: "south" })).field, "time");
  const narrow = buildApp(["east"]);
  narrow.app.restore(wide.app.getState());
  assert.equal(narrow.app.getState().pending, undefined);
  narrow.app.beginTurn("2026-10-01 到 2026-11-01");
  const afterShrink = await narrow.app.query({ mode: "new", metric: "net_revenue", region: "south", time: { start: "2026-10-01", endInclusive: "2026-11-01" } });
  assert.equal(afterShrink.code, "FORBIDDEN");
  assert.equal(narrow.queries.length, 0);

  // 6) Fiscal/calendar year clarification with options remains preserved
  const fiscalCatalog = {
    ...catalog,
    metrics: catalog.metrics.map((m) => m.id === "net_revenue"
      ? { ...m, yearCalendars: ["calendar", "fiscal"], fiscalYearStartMonth: 4 }
      : m),
  };
  const fiscal = buildApp(["east"], fiscalCatalog);
  fiscal.app.beginTurn("查2026年华东净收入");
  const askFiscal = await fiscal.app.query({ mode: "new", metric: "net_revenue", time: { year: "2026" } });
  assert.equal(askFiscal.kind, "clarification");
  assert.equal(askFiscal.field, "time");
  assert.deepEqual(askFiscal.options.map(({ id }) => id), ["calendar", "fiscal"]);
  fiscal.app.beginTurn("财年");
  const resFiscal = await fiscal.app.query({ mode: "new" });
  assert.equal(resFiscal.kind, "result");
  assert.deepEqual(resFiscal.state.time, { start: "2026-04-01", endExclusive: "2027-04-01" });
});
