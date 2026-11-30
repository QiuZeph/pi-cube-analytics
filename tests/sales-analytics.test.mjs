import assert from "node:assert/strict";
import test from "node:test";
import salesConfig from "../config/catalog.sales.zh-CN.json" with { type: "json" };
import { createAnalytics } from "../src/application/analytics.ts";

function setup(accessTags = ["sales"], firstRows = [{ "region.id": "north", gross_revenue: "305.00" }]) {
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
    catalog, accessTags, now: () => new Date("2026-11-30T12:00:00Z"),
    data: {
      async lookupCustomers() { throw new Error("销售场景没有开放客户维度"); },
      async execute(state, options) {
        requests.push({ state, options });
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
