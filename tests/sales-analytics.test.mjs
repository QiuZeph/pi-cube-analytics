import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import salesConfig from "../config/catalog.sales.zh-CN.json" with { type: "json" };
import { createAnalytics } from "../src/application/analytics.ts";
import { createCubeAnalytics } from "../src/infrastructure/cube/analytics-data.ts";
import { buildCatalog } from "../src/infrastructure/cube/catalog.ts";

function setup(accessTags = ["sales"], firstRows = [{ "region.id": "north", gross_revenue: "305.00" }],
  { onQuery, onExecute, secondStepError, identity } = {}) {
  const catalog = {
    version: "sales-v1", timezone: "Asia/Shanghai",
    metrics: [{
      id: "gross_revenue", title: "销售总额", aliases: ["销售额", "销售总额"], definition: "明细数量乘单价",
      unit: "CNY", allowedGroupBy: ["product", "region", "order_date"], allowedFilters: ["region", "order_date"],
      requiredFilters: salesConfig.metrics.find(({ id }) => id === "gross_revenue").requiredFilters, accessTags: ["sales"],
    }],
    dimensions: [
      { id: "product", title: "商品", aliases: ["产品", "商品"], granularities: [] },
      { id: "order_date", title: "下单日期", aliases: ["时间"], granularities: ["month"] },
      { id: "region", title: "区域", aliases: ["地区"], granularities: [], values: [
        { id: "east", label: "华东", aliases: ["华东区", "华东大区"] },
        { id: "south", label: "华南", aliases: ["华南区", "华南大区"] },
        { id: "north", label: "华北", aliases: ["华北区"] },
      ] },
    ],
  };
  const requests = [];
  const app = createAnalytics({
    catalog, accessTags, identity, now: () => new Date("2026-11-30T12:00:00Z"), onQuery,
    data: {
      async lookupCustomers() { throw new Error("销售场景没有开放客户维度"); },
      async execute(state, options) {
        requests.push({ state, options });
        await onExecute?.(state, options);
        if (secondStepError && requests.length === 2) throw secondStepError;
        return {
          rows: state.groupBy.includes("region") ? firstRows : [{ "product.id": "p06", gross_revenue: "120.00" }],
          columns: [{ key: state.metric, title: "销售总额" }], truncated: false,
        };
      },
    },
  });
  return { app, requests };
}

test("销售排名匹配区域别名，追问只替换区域并继续保留十月", async () => {
  const { app, requests } = setup();
  app.beginTurn("上个月华东大区销售额 Top 5 商品");
  assert.deepEqual((await app.search("华东大区", "region", "gross_revenue")).candidates.map(({ id }) => id), ["east"]);
  assert.equal((await app.query({
    mode: "new", groupBy: ["product"], metric: "gross_revenue", time: { month: "last" },
    sort: { field: "gross_revenue", direction: "desc" }, limit: 5,
  })).kind, "result");
  app.beginTurn("只改成华南");
  assert.equal((await app.query({ mode: "followup", region: "south" })).kind, "result");
  assert.equal(requests[0].state.region, "east");
  assert.deepEqual(requests[1].state, { ...requests[0].state, region: "south" });
  assert.deepEqual(requests[1].state.time, { start: "2026-10-01", endExclusive: "2026-11-01" });
});

test("模型传空区域时保留用户明确指定的区域，只有用户要求取消才查所有区域", async () => {
  const { app, requests } = setup();
  const draft = { mode: "new", metric: "gross_revenue", time: { month: "last" }, region: null };
  app.beginTurn("只查 east 的销售额");
  assert.equal((await app.query(draft)).state?.region, "east");
  app.beginTurn("改成全国");
  assert.equal((await app.query({ mode: "followup" })).state?.region, undefined);
  assert.deepEqual(requests.map(({ state }) => state.region), ["east", undefined]);
});

test("按名称去掉当前区域筛选时保留其余查询条件", async () => {
  const { app, requests } = setup();
  app.beginTurn("上个月华东销售额最高的五种商品");
  await app.query({ mode: "new", metric: "gross_revenue", time: { month: "last" },
    groupBy: ["product"], sort: { field: "gross_revenue", direction: "desc" }, limit: 5 });
  assert.equal(requests[0].state.region, "east");

  app.beginTurn("去掉华南筛选");
  assert.equal((await app.query({ mode: "followup", region: null })).code, "INVALID_INPUT");
  assert.equal(requests.length, 1);

  app.beginTurn("去掉华东筛选");
  assert.equal((await app.query({ mode: "followup", region: null })).kind, "result");
  assert.equal(requests.length, 2);
  const { region, ...expected } = requests[0].state;
  assert.deepEqual(requests[1].state, expected);
});

test("模型传空区域时也要澄清多个候选，并使用用户确认的区域", async () => {
  const { app, requests } = setup();
  app.beginTurn("查上个月华东或华南的销售额");
  const result = await app.query({ mode: "new", metric: "gross_revenue", time: { month: "last" }, region: null });
  assert.equal(result.kind, "clarification");
  assert.deepEqual(result.options.map(({ id }) => id), ["east", "south"]);
  assert.equal(requests.length, 0);
  app.beginTurn("2");
  assert.equal((await app.query({ mode: "new", region: null })).state?.region, "south");
});

test("销售查询必须有日期，澄清后可继续，追问清空日期也不能查询全期", async () => {
  const { app, requests } = setup();
  app.beginTurn("查询华东销售额");
  assert.equal((await app.query({ mode: "new", metric: "gross_revenue" })).field, "time");
  assert.equal(requests.length, 0);
  app.beginTurn("2026-10");
  assert.deepEqual((await app.query({ mode: "new" })).state?.time, { start: "2026-10-01", endExclusive: "2026-11-01" });
  app.beginTurn("改查全期");
  assert.equal((await app.query({ mode: "followup", time: null })).field, "time");
  assert.equal(requests.length, 1);
});

test("销售时间跨度上限包含第 366 天", async () => {
  const { app, requests } = setup();
  app.beginTurn("查销售额");
  const draft = { mode: "new", metric: "gross_revenue" };
  assert.equal((await app.query({ ...draft, time: { start: "2024-01-01", endExclusive: "2025-01-02" } })).field, "time");
  assert.equal(requests.length, 0);
  assert.equal((await app.query({ ...draft, time: { start: "2024-01-01", endExclusive: "2025-01-01" } })).kind, "result");
  assert.equal(requests.length, 1);
});

test("销售区域汇总默认按区域 ID 升序，澄清前漏传排序也能稳定执行", async () => {
  const { app, requests } = setup();
  app.beginTurn("按地区 ID 从小到大列出上个月各地区的销售总额。");
  assert.equal((await app.query({
    mode: "new", metric: "gross_revenue", groupBy: ["region"], time: { month: "last" },
  })).kind, "result");
  assert.deepEqual(requests[0].state.sort, { field: "region", direction: "asc" });
});

test("目录没有利润指标时拒绝用销售额替代，也不返回收入口径候选", async () => {
  const { app, requests } = setup();
  const draft = { mode: "new", groupBy: ["region"], time: { month: "last" } };
  app.beginTurn("上个月各地区的利润是多少？");
  assert.equal((await app.ask(draft, "metric")).code, "UNKNOWN_METRIC");
  assert.equal((await app.query({ ...draft, metric: "gross_revenue" })).code, "UNKNOWN_METRIC");
  assert.equal(app.getState().pending, undefined);
  assert.equal(requests.length, 0);
});

test("销售额和利润混问时各入口都说明利润未定义且不查数", async () => {
  const { app, requests } = setup();
  const draft = { mode: "new", metric: "gross_revenue", time: { month: "last" }, groupBy: ["region"] };
  app.beginTurn("上个月的销售额和利润分别是多少？");
  const results = [
    await app.search("销售额", "metric"),
    await app.ask(draft, "metric"),
    await app.query(draft),
  ];
  assert.deepEqual(results.map(({ code }) => code), ["UNKNOWN_METRIC", "UNKNOWN_METRIC", "UNKNOWN_METRIC"]);
  assert.ok(results.every(({ message }) => /利润/u.test(message)));
  assert.equal(requests.length, 0);
});

test("同一轮的两步计划串行执行，第二步仅使用第一步返回的标准区域", async () => {
  const { app, requests } = setup();
  app.beginTurn("先找上个月销售额最低的区域，再查该区域产品排名");
  const result = await app.runPlan({ kind: "lowest_region_products", metric: "gross_revenue", time: { month: "last" }, limit: 5 });
  assert.equal(result.kind, "result");
  assert.deepEqual(result.steps.map(({ id }) => id), ["lowest_region", "product_ranking"]);
  assert.equal(requests[0].state.region, undefined);
  assert.equal(requests[0].state.sort.direction, "asc");
  assert.equal(requests[1].state.region, "north");
  assert.deepEqual(requests[1].state.time, requests[0].state.time);
  assert.notEqual(requests[0].options.requestId, requests[1].options.requestId);
  assert.equal(requests[0].options.signal, requests[1].options.signal);
  assert.equal(app.getState().last.region, "north");
});

test("区域与商品排序独立，依赖继承区域、时间与剩余预算", async () => {
  const plan = { kind: "region_products", metric: "gross_revenue", time: { month: "last" }, limit: 3,
    selectRegion: { direction: "desc" }, rankProducts: { regionFrom: "selectRegion.id", direction: "asc" } };
  const { app, requests } = setup();
  app.beginTurn("先找上月销售额最高的区域，再看该区域销售额最低的三件商品");
  const result = await app.runPlan(plan);
  assert.equal(result.kind, "result");
  assert.deepEqual(result.steps.map(s => s.id), ["top_region", "product_ranking"]);
  assert.equal(result.steps[1].dependsOn, "top_region");
  assert.deepEqual(requests.map(r => r.state.sort.direction), ["desc", "asc"]);
  assert.deepEqual(requests.map(r => r.state.limit), [1, 3]);
  assert.equal(requests[1].state.region, "north");
  assert.deepEqual(requests[1].state.time, requests[0].state.time);
  assert.equal(requests[1].options.signal, requests[0].options.signal);
  for (const patch of [{ rankProducts: { direction: "asc", regionFrom: "other.id" } },
    { selectRegion: { direction: "random" } }, { limit: 101 }]) {
    const bad = setup();
    bad.app.beginTurn("先找上月销售额最高的区域，再查商品");
    assert.equal((await bad.app.runPlan({ ...plan, ...patch })).code, "INVALID_INPUT");
    assert.equal(bad.requests.length, 0);
  }
});

test("未定义的件数指标不能用金额替代，单步与两步均在执行前终止", async () => {
  const { app, requests } = setup();
  const patch = { mode: "new", metric: "gross_revenue", time: { month: "last" }, limit: 5 };
  app.beginTurn("上月商品销量排名");
  assert.equal((await app.query(patch)).code, "UNKNOWN_METRIC");
  app.beginTurn("上月销售额最低的区域里商品销量最高的是哪些");
  assert.equal((await app.runPlan({ ...patch, kind: "lowest_region_products" })).code, "UNKNOWN_METRIC");
  assert.equal(requests.length, 0);
});

test("两步计划遇到第一步空结果或无权指标时停止", async () => {
  const plan = { kind: "lowest_region_products", metric: "gross_revenue", time: { month: "last" }, limit: 5 };
  const empty = setup(["sales"], []);
  empty.app.beginTurn("先找销售额最低的区域");
  assert.equal((await empty.app.runPlan(plan)).code, "NO_REGION_RESULT");
  assert.equal(empty.requests.length, 1);
  assert.equal(empty.app.getState().last, undefined);

  const denied = setup([]);
  denied.app.beginTurn("先找销售额最低的区域");
  assert.equal((await denied.app.runPlan(plan)).code, "FORBIDDEN");
  assert.equal(denied.requests.length, 0);
});

test("明确区域范围约束两个步骤", async () => {
  for (const winner of ["south", "north"]) {
    const { app, requests } = setup(["sales"], [{ "region.id": winner }]);
    app.beginTurn("只在华东和华南里找上个月销售额最低的地区，再列出该地区的商品排名");
    const result = await app.runPlan({ kind: "lowest_region_products", metric: "gross_revenue", time: { month: "last" }, limit: 5 });
    assert.deepEqual(requests[0].state.regionIds, ["east", "south"]);
    if (winner === "south") assert.equal(requests[1].state.region, winner);
    else assert.equal(result.code, "NO_REGION_RESULT");
  }
});

test("当前两步模板遇到限定区域的请求时不查询全量区域", async () => {
  const { app, requests } = setup();
  const plan = { kind: "lowest_region_products", metric: "gross_revenue", time: { month: "last" }, limit: 5 };
  for (const question of [
    "只在华东和未知地区里找上个月销售额最低的地区，再列出该地区的商品排名",
    "先找出上个月销售额最低的地区，不含华北，再查该地区商品排名",
    "只在上面两个地区里找上个月销售额最低的地区，再查该地区商品排名",
  ]) {
    app.beginTurn(question);
    assert.equal((await app.runPlan(plan)).code, "PLAN_SCOPE_UNSUPPORTED");
  }
  assert.equal(requests.length, 0);
});

test("两步计划遇到指代的区域子集时不发出查询", async () => {
  const { app, requests } = setup();
  app.beginTurn("从这两个地区中找上个月销售额最低的地区，再查该地区的商品排名");
  const result = await app.runPlan({ kind: "lowest_region_products", metric: "gross_revenue", time: { month: "last" }, limit: 5 });
  assert.equal(requests.length, 0);
  assert.equal(result.code, "PLAN_SCOPE_UNSUPPORTED");
});

test("限定地区的两步问题改走普通查询或澄清入口仍不会扩大范围", async () => {
  const { app, requests } = setup();
  const draft = { mode: "new", metric: "gross_revenue", time: { month: "last" }, groupBy: ["region"] };
  for (const question of [
    "新问题，从这两个地区中找上个月销售额最低的地区，再查该地区的商品排名",
    "只在华东和华南里找上个月销售额最低的地区，再查该地区的商品排名",
  ]) {
    app.beginTurn(question);
    const results = [await app.ask(draft, "region"), await app.query(draft)];
    assert.deepEqual(results.map(({ code }) => code), ["PLAN_SCOPE_UNSUPPORTED", "PLAN_SCOPE_UNSUPPORTED"]);
  }
  assert.equal(requests.length, 0);
});

test("只查华东并按月展示时仍可完成普通查询", async () => {
  const { app, requests } = setup();
  app.beginTurn("先看上个月华东的销售额，再列出每月金额");
  const result = await app.query({ mode: "new", metric: "gross_revenue", time: { month: "last" },
    groupBy: ["order_date"], granularity: "month" });
  assert.equal(result.kind, "result");
  assert.equal(requests[0].state.region, "east");
});

test("销售回合耗尽 30 秒预算时取消第一步且不启动第二步", async (t) => {
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const { app, requests } = setup(undefined, undefined, {
    onExecute: (_state, { signal }) => delay(1000, undefined, { signal }),
  });
  app.beginTurn("找上个月销售额最低的地区，再查商品排名");
  elapsed = 29_980;
  const result = await app.runPlan({ kind: "lowest_region_products", metric: "gross_revenue", time: { month: "last" }, limit: 5 });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.signal.aborted, true);
  assert.equal(result.code, "TIME_LIMIT");
  assert.equal(app.getState().last, undefined);
});

test("重复无效的两步计划在第二次提交时就结束本轮", async () => {
  const { app, requests } = setup();
  const plan = { kind: "lowest_region_products", metric: "gross_revenue", time: { month: "2026-13" }, limit: 5 };
  app.beginTurn("找上个月销售额最低的地区，再查商品排名");
  assert.equal((await app.runPlan(plan)).code, "INVALID_INPUT");
  assert.equal((await app.runPlan(plan)).code, "TURN_LIMIT");
  assert.equal(requests.length, 0);
});

test("无效查询的嵌套字段换序仍算重复提交", async () => {
  const { app, requests } = setup();
  app.beginTurn("查询销售额");
  const draft = { mode: "new", metric: "gross_revenue", time: { month: "last" } };
  assert.equal((await app.query({ ...draft, sort: { field: "invalid", direction: "desc" } })).code, "INVALID_INPUT");
  assert.equal((await app.query({ ...draft, sort: { direction: "desc", field: "invalid" } })).code, "TURN_LIMIT");
  assert.equal(requests.length, 0);
});

test("两步查询按实际区域 ID 排序和传参，不依赖 Catalog 的分组成员顺序", async () => {
  const config = structuredClone(salesConfig);
  for (const dimension of config.dimensions) dimension.groupMembers.reverse();
  const catalog = buildCatalog(config, { cubes: [{
    measures: config.metrics.map(({ member, aliases }) =>
      ({ name: member, title: aliases[0], description: aliases[0], type: "number" })),
    dimensions: config.metrics.flatMap(({ view }) => config.dimensions.flatMap(({ members }) =>
      members.map(({ member, type }) => ({ name: view + "." + member, type })))),
  }] });
  const queries = [];
  const data = createCubeAnalytics(catalog, async (query) => {
    queries.push(query);
    return queries.length === 1
      ? [{ "sales_gross.region_name": "华北", "sales_gross.region_id": "north", "sales_gross.gross_revenue": "305" }]
      : [{ "sales_gross.product_name": "摄像头", "sales_gross.product_id": "p06", "sales_gross.gross_revenue": "120" }];
  });
  const app = createAnalytics({ catalog: data.catalog, data, accessTags: ["sales"], now: () => new Date("2026-11-30") });
  app.beginTurn("找上个月销售额最低的地区，再查商品排名");
  const result = await app.runPlan({ kind: "lowest_region_products", metric: "gross_revenue", time: { month: "last" }, limit: 5 });
  assert.equal(result.kind, "result");
  assert.equal(result.steps[0].rows[0]["region.id"], "north");
  assert.equal(result.rows[0]["product.id"], "p06");
  assert.deepEqual(queries[0].order, { "sales_gross.gross_revenue": "asc", "sales_gross.region_id": "asc" });
  assert.deepEqual(queries[1].order, { "sales_gross.gross_revenue": "desc", "sales_gross.product_id": "asc" });
  assert.deepEqual(queries[1].filters[0], { member: "sales_gross.region_id", operator: "equals", values: ["north"] });
});

test("第二步失败仍记录已经执行的两步和第一步的行数及各自耗时", async () => {
  const receipts = [];
  const { app, requests } = setup(undefined, undefined, {
    onQuery: (receipt) => receipts.push(receipt), secondStepError: new Error("第二步读库失败"),
  });
  app.beginTurn("找上个月销售额最低的地区，再查商品排名");
  const result = await app.runPlan({ kind: "lowest_region_products", metric: "gross_revenue", time: { month: "last" }, limit: 5 });
  assert.equal(result.code, "CUBE_UNAVAILABLE");
  assert.deepEqual(receipts.map(({ requestId, step, status, rowCount, errorCode }) => ({ requestId, step, status, rowCount, errorCode })), [
    { requestId: requests[0].options.requestId, step: "lowest_region", status: "result", rowCount: 1, errorCode: undefined },
    { requestId: requests[1].options.requestId, step: "product_ranking", status: "error", rowCount: undefined, errorCode: "CUBE_UNAVAILABLE" },
  ]);
  assert.ok(receipts.every(({ durationMs }) => Number.isFinite(durationMs) && durationMs >= 0));
  assert.equal(app.getState().last, undefined);
});

test("限定区域的最低地区及其商品排名与 MySQL 对账", {skip: process.env.VERIFY_SCOPED_PLAN !== "1"}, async () => {
  const { createLocalCubeClient } = await import("../src/infrastructure/cube/client.ts");
  const { referenceSql } = await import("../scripts/evaluation/sales.mjs");
  const { businessReader } = await import("../scripts/verification/mysql.ts");
  const identity = {subject: "scope-test", regions: ["east", "south", "north"], accessTags: ["sales"]};
  const cube = createLocalCubeClient(identity);
  const data = createCubeAnalytics(buildCatalog(salesConfig, await cube.meta()), cube.load);
  const app = createAnalytics({data, catalog: data.catalog, identity, accessTags: identity.accessTags, now: () => new Date("2026-11-30T12:00:00Z")});
  app.beginTurn("只在华东和华南里找十月销售额最低的地区，再看商品排名");
  const result = await app.runPlan({kind: "lowest_region_products", metric: "gross_revenue", time: {month: "2026-10"}, limit: 3});
  assert.equal(result.kind, "result", result.message);
  assert.equal(result.steps[0].rows[0]["region.id"], "south");
  const sql = referenceSql({regions: ["east", "south"]}, {type: "result", lowestRegion: true, metric: "gross_revenue",
    start:"2026-10-01", endExclusive:"2026-11-01", group:"product", limit:3});
  const db = businessReader();
  const [expected] = await db.query(sql).finally(() => db.end());
  assert.deepEqual(result.rows, expected);
});

test("限定区域计划拒绝越区，并在两步之间撤销请求时停止", async () => {
  const plan = {kind: "lowest_region_products", metric: "gross_revenue", time: {month:"last"}, limit: 5};
  const question = "先从华东和华南中选出销售额最低的区域，再查该区域的商品排名";
  const restricted = setup(["sales"], [], {identity:{subject:"east",regions:["east"],accessTags:["sales"]}});
  restricted.app.beginTurn(question);
  assert.equal((await restricted.app.runPlan(plan)).code, "FORBIDDEN");
  assert.equal(restricted.requests.length, 0);

  const controller = new AbortController();
  const allowed = setup(["sales"], [{"region.id":"south"}], {onExecute: () => controller.abort()});
  allowed.app.beginTurn(question);
  await allowed.app.runPlan(plan, controller.signal);
  assert.equal(allowed.requests.length, 1);
  assert.equal(allowed.app.getState().last, undefined);
});

test("execution timeout has a receipt distinct from the turn deadline", async () => {
  const { app } = setup(undefined, undefined, {
    onExecute() { throw new DOMException("deadline", "TimeoutError"); },
  });
  app.beginTurn("上个月销售额");
  const result = await app.query({ mode: "new", metric: "gross_revenue", time: { month: "last" } });
  assert.deepEqual([result.code, result.stage, result.cause, result.retryable],
    ["QUERY_TIMEOUT", "execute", "cube_timeout", true]);
});

test("repeated invalid query preserves the verified scope for the next question", async () => {
  const { app } = setup();
  app.beginTurn("上个月华东销售额");
  const verified = await app.query({ mode: "new", metric: "gross_revenue", time: { month: "last" }, region: "east" });
  app.beginTurn("沿用上个月的查询");
  const invalid = { mode: "followup", groupBy: ["invalid"] };
  assert.equal((await app.query(invalid)).code, "INVALID_INPUT");
  const limited = await app.query(invalid);
  assert.deepEqual([limited.code, limited.stage, limited.cause, limited.retryable],
    ["TURN_LIMIT", "compile", "repeated_request", false]);
  assert.deepEqual(app.getState().last, verified.state);
  app.beginTurn("按商品分组");
  const next = await app.query({ mode: "followup", groupBy: ["product"] });
  assert.equal(next.kind, "result");
  assert.equal(next.state.region, "east");
  assert.deepEqual(next.state.time, verified.state.time);
});

test("budget stop retains a fresh validated preview for a follow-up", async () => {
  const { app, requests } = setup();
  app.beginTurn("上个月华东销售额");
  const preview = await app.query({ mode: "new", metric: "gross_revenue", time: { month: "last" }, region: "east" },
    undefined, async () => true);
  assert.equal(preview.code, "QUERY_PREVIEW");
  assert.equal(requests.length, 0);
  app.retainValidated();
  app.beginTurn("按商品分组");
  const followup = await app.query({ mode: "followup", groupBy: ["product"] });
  assert.equal(followup.kind, "result");
  assert.equal(followup.state.region, "east");
  assert.deepEqual(followup.state.time, { start: "2026-10-01", endExclusive: "2026-11-01" });
});

test("discount_rate builds on sales_discount and maps finite decimals and null without relaxing amount precision", async () => {
  const cubes = [
    { view: "sales_gross", metric: "gross_revenue", title: "销售总额" },
    { view: "sales_net", metric: "net_revenue", title: "净收入" },
    { view: "sales_discount", metric: "discount_rate", title: "折扣率" },
  ].map(({ view, metric, title }) => ({
    measures: [{ name: view + "." + metric, type: "number", title, description: "测试口径" }],
    dimensions: ["order_date", "product_id", "product_name", "region_id", "region_name", "brand", "category"]
      .map(member => ({ name: view + "." + member, type: member === "order_date" ? "time" : "string" })),
  }));
  const snapshot = buildCatalog(salesConfig, { cubes });
  const metric = snapshot.metrics.find(({ id }) => id === "discount_rate");
  assert.equal(metric?.member, "sales_discount.discount_rate");
  assert.equal(metric.unit, "%");
  assert.deepEqual(metric.aliases, ["折扣率", "平均折扣率", "优惠率", "让利率"]);
  let value;
  const data = createCubeAnalytics(snapshot, async ({ measures: [member] }) => [{ [member]: value }]);
  const app = createAnalytics({
    catalog: data.catalog, data, accessTags: ["sales"], now: () => new Date("2026-11-30T12:00:00Z"),
  });
  const time = { month: "2026-10" };
  for (const [input, expected] of [[4.92, "4.92"], ["4.92", "4.92"], [null, null]]) {
    value = input;
    app.beginTurn("2026 年 10 月的优惠率");
    const result = await app.query({ mode: "new", metric: "discount_rate", time });
    assert.equal(result.kind, "result", result.code ?? result.message);
    assert.deepEqual(result.rows, [{ discount_rate: expected }]);
    assert.deepEqual(result.cubeQuery.measures, ["sales_discount.discount_rate"]);
  }
  value = Infinity;
  app.beginTurn("2026 年 10 月的折扣率");
  assert.equal((await app.query({ mode: "new", metric: "discount_rate", time })).code, "CUBE_UNAVAILABLE");
  value = 4.92;
  app.beginTurn("2026 年 10 月的销售额");
  assert.equal((await app.query({ mode: "new", metric: "gross_revenue", time })).code, "CUBE_UNAVAILABLE");
  app.beginTurn("2026 年 10 月的收入");
  const clarification = await app.query({ mode: "new", time });
  assert.equal(clarification.field, "metric");
  assert.deepEqual(clarification.options.map(({ id }) => id), ["gross_revenue", "net_revenue"]);
});
