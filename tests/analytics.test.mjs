import assert from "node:assert/strict";
import test from "node:test";
import config from "../config/catalog.zh-CN.json" with { type: "json" };

const moduleUrl = new URL("../src/application/analytics.ts", import.meta.url);
const catalog = {
  ...config,
  version: "test",
  metrics: config.metrics.map((metric) => ({ ...metric, title: metric.aliases[0], definition: "测试口径" })),
};

async function setup({ accessTags = ["sales"], load } = {}) {
  const { createAnalytics } = await import(moduleUrl);
  const requests = [];
  const app = createAnalytics({
    catalog, accessTags, now: () => new Date("2026-11-30T12:00:00Z"),
    async load(query, options) {
      requests.push(query);
      if (load) return load(query, options);
      if (query.measures.length === 0) {
        return [{ "customers.customer_id": "101", "customers.customer_name": "张三" }];
      }
      return [{ [query.measures[0]]: "9007199254740993.01" }];
    },
  });
  return { app, requests };
}

test("待澄清时拦截查数，用户确认后恢复原分组并保留金额精度", async () => {
  const { app, requests } = await setup();
  app.beginTurn("每个客户的收入是多少");
  const blocked = await app.query({ mode: "new", metric: "net_revenue", groupBy: ["customer"] });
  assert.equal(blocked.kind, "clarification");
  assert.deepEqual(blocked.options.map(({ id }) => id), ["gross_revenue", "net_revenue"]);
  assert.equal((await app.query({ mode: "new", metric: "net_revenue" })).kind, "clarification");
  assert.equal(requests.length, 0);
  app.beginTurn("净收入");
  const result = await app.query({ mode: "new", metric: "gross_revenue" });
  assert.equal(result.kind, "result");
  assert.deepEqual(requests[0].dimensions, ["customers.customer_id", "customers.customer_name"]);
  assert.deepEqual(requests[0].measures, ["orders.net_revenue"]);
  assert.equal(result.rows[0]["orders.net_revenue"], "9007199254740993.01");
});

test("搜索发现歧义后不可猜指标，显式新问题会清掉待澄清草稿", async () => {
  const { app, requests } = await setup();
  app.beginTurn("按客户看营收");
  assert.equal((await app.search("收入", "metric")).ambiguous, true);
  const blocked = await app.query({ mode: "new", metric: "gross_revenue", groupBy: ["customer"] });
  assert.equal(blocked.kind, "clarification");
  assert.equal(requests.length, 0);
  app.beginTurn("2026 年 11 月销售总额是多少");
  assert.equal((await app.query({ mode: "followup", metric: "gross_revenue" })).kind, "clarification");
  const result = await app.query({ mode: "new", metric: "gross_revenue" });
  assert.equal(result.kind, "result");
  assert.deepEqual(result.state.groupBy, []);
});

test("兜底澄清保留原问题，重建的范围要经用户确认才查数", async () => {
  const { app, requests } = await setup();
  const originalQuestion = "按客户查 2026 年 10 月收入";
  app.beginTurn(originalQuestion);
  assert.equal(app.deferMetricClarification().kind, "clarification");
  assert.equal(app.getState().pending.originalQuestion, originalQuestion);
  app.restore(app.getState());
  app.beginTurn("净收入");
  const preview = await app.query({
    mode: "new", metric: "gross_revenue", groupBy: ["customer"], time: { month: "2026-10" },
  });
  assert.equal(preview.kind, "clarification");
  assert.equal(preview.field, "query");
  assert.match(preview.message, /净收入/u);
  assert.match(preview.message, /2026-10-01/u);
  assert.match(preview.message, /客户/u);
  assert.equal(requests.length, 0);
  app.beginTurn("确认执行");
  const result = await app.query({ mode: "new", metric: "gross_revenue" });
  assert.equal(result.kind, "result");
  assert.deepEqual(result.state.groupBy, ["customer"]);
  assert.deepEqual(result.state.time, { start: "2026-10-01", endExclusive: "2026-11-01" });
  assert.deepEqual(requests[0].measures, ["orders.net_revenue"]);
});

test("口径确认后能修正出错字段，并保留原分组和已确认指标", async () => {
  const { app, requests } = await setup();
  app.beginTurn("按客户查询收入");
  await app.ask({ mode: "new", groupBy: ["customer"], time: { month: "2026-13" } }, "metric");
  app.beginTurn("净收入");
  const invalid = await app.query({ mode: "new" });
  assert.equal(invalid.code, "INVALID_INPUT");
  assert.equal(invalid.field, "time");
  assert.equal(requests.length, 0);
  app.restore(app.getState());
  app.beginTurn("改成 2026 年 10 月");
  const result = await app.query({ mode: "followup", metric: "gross_revenue", time: { month: "2026-10" } });
  assert.equal(result.kind, "result");
  assert.deepEqual(result.state.groupBy, ["customer"]);
  assert.deepEqual(result.state.time, { start: "2026-10-01", endExclusive: "2026-11-01" });
  assert.deepEqual(requests[0].measures, ["orders.net_revenue"]);
});

test("追问合并日期和客户，支持清空筛选和切回旧分支", async () => {
  const { app, requests } = await setup();
  app.beginTurn("净收入");
  await app.query({ mode: "new", metric: "net_revenue" });
  const original = app.getState();
  app.beginTurn("只看张三");
  await app.query({ mode: "followup", customer: "张三" });
  assert.equal(requests.at(-1).filters[0].values[0], "101");
  app.beginTurn("只看上个月");
  await app.query({ mode: "followup", time: { month: "last" } });
  assert.deepEqual(requests.at(-1).filters, [
    { member: "customers.customer_id", operator: "equals", values: ["101"] },
    { member: "orders.order_date", operator: "afterOrOnDate", values: ["2026-10-01T00:00:00.000"] },
    { member: "orders.order_date", operator: "beforeDate", values: ["2026-11-01T00:00:00.000"] },
  ]);
  app.beginTurn("去掉客户筛选");
  await app.query({ mode: "followup", customer: null });
  assert.equal(requests.at(-1).filters.length, 2);
  app.restore(original);
  app.beginTurn("按客户拆分");
  await app.query({ mode: "followup", groupBy: ["customer"] });
  assert.equal(requests.at(-1).filters, undefined);
  app.beginTurn("销售总额");
  await app.query({ mode: "new", metric: "gross_revenue" });
  assert.equal(requests.at(-1).dimensions, undefined);
});

test("明确清除分组或时间粒度都会移除时间分组", async () => {
  const { app, requests } = await setup();
  app.beginTurn("按月看净收入");
  await app.query({ mode: "new", metric: "net_revenue", granularity: "month" });
  assert.equal(requests.at(-1).timeDimensions[0].granularity, "month");
  app.beginTurn("取消粒度");
  await app.query({ mode: "followup", granularity: null });
  assert.equal(requests.at(-1).timeDimensions, undefined);
  app.beginTurn("继续按月");
  await app.query({ mode: "followup", granularity: "month" });
  app.beginTurn("不要分组");
  await app.query({ mode: "followup", groupBy: [] });
  assert.equal(requests.at(-1).timeDimensions, undefined);
});

test("同名客户只接受真实用户选择，取消后保留上次成功状态", async () => {
  const { app, requests } = await setup({ load(query) {
    if (query.measures.length) return [];
    const filter = query.filters[0];
    return [101, 103].filter((id) => filter.member !== "customers.customer_id" || filter.values[0] === String(id))
      .map((id) => ({ "customers.customer_id": id, "customers.customer_name": "张三" }));
  } });
  app.beginTurn("净收入");
  await app.query({ mode: "new", metric: "net_revenue" });
  const previous = app.getState().last;
  app.beginTurn("只看张三");
  const forged = await app.query({ mode: "followup", customer: "103" });
  assert.equal(forged.code, "INVALID_INPUT");
  assert.equal(requests.length, 1);
  const ask = await app.ask({ mode: "followup", customer: "张三" }, "customer");
  assert.equal(ask.kind, "clarification");
  assert.deepEqual(ask.options.map(({ id }) => id), ["101", "103"]);
  assert.equal((await app.query({ mode: "followup", customer: "103" })).kind, "clarification");
  app.beginTurn("取消");
  assert.equal((await app.query({ mode: "followup" })).kind, "cancelled");
  assert.equal(requests.filter((query) => query.measures.length).length, 1);
  assert.deepEqual(app.getState().last, previous);
  app.beginTurn("只看张三");
  await app.ask({ mode: "followup", customer: "张三" }, "customer");
  app.beginTurn("2");
  const confirmed = await app.query({ mode: "followup" });
  assert.equal(confirmed.kind, "result");
  assert.equal(confirmed.state.customer, "103");
});

test("未知指标、授权不足、日期无效和在途取消都不会污染已成功状态", async () => {
  const denied = await setup({ accessTags: [] });
  denied.app.beginTurn("净收入");
  assert.equal((await denied.app.query({ mode: "new", metric: "net_revenue" })).code, "FORBIDDEN");
  assert.equal(denied.requests.length, 0);
  const { app, requests } = await setup({ load: async (_query, { signal }) => {
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    return [{ "orders.net_revenue": "90" }];
  } });
  app.beginTurn("不存在的指标");
  assert.equal((await app.query({ mode: "new", metric: "missing" })).code, "UNKNOWN_METRIC");
  app.beginTurn("净收入");
  const invalid = await app.query({ mode: "new", metric: "net_revenue", time: { start: "2026-02-30", endExclusive: "2026-03-01" } });
  assert.equal(invalid.code, "INVALID_INPUT");
  assert.equal(requests.length, 0);
  app.beginTurn("净收入");
  const abort = new AbortController();
  const running = app.query({ mode: "new", metric: "net_revenue" }, abort.signal);
  await new Promise((resolve) => setImmediate(resolve));
  abort.abort();
  assert.equal((await running).kind, "cancelled");
  assert.equal(app.getState().last, undefined);
});
