import assert from "node:assert/strict";
import test from "node:test";
import { createAnalytics } from "../src/application/analytics.ts";

const metricDefaults = {
  definition: "测试口径", unit: "CNY", accessTags: ["sales"],
  allowedGroupBy: ["customer", "order_date"], allowedFilters: ["customer", "order_date"], requiredFilters: [],
};
const catalog = {
  version: "test",
  timezone: "Asia/Shanghai",
  metrics: [
    { ...metricDefaults, id: "gross_revenue", title: "销售总额", aliases: ["销售总额", "收入"] },
    { ...metricDefaults, id: "net_revenue", title: "净收入", aliases: ["净收入", "收入"] },
  ],
  dimensions: [
    { id: "customer", title: "客户", aliases: ["客户"], granularities: [] },
    { id: "order_date", title: "下单时间", aliases: ["日期"], granularities: ["day", "month"] },
  ],
};

function setup({ accessTags = ["sales"], execute, lookupCustomers } = {}) {
  const requests = [];
  const lookups = [];
  const app = createAnalytics({
    catalog, accessTags, now: () => new Date("2026-11-30T12:00:00Z"),
    data: {
      async lookupCustomers(term) {
        lookups.push(term);
        return lookupCustomers?.(term) ?? [{ id: "101", label: "张三（101）" }];
      },
      async execute(state, options) {
        requests.push(state);
        if (execute) return execute(state, options);
        return {
          columns: [{ key: state.metric, title: state.metric }],
          rows: [{ [state.metric]: "9007199254740993.01" }],
          truncated: false,
        };
      },
    },
  });
  return { app, requests, lookups };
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
  assert.deepEqual(requests[0].groupBy, ["customer"]);
  assert.equal(requests[0].metric, "net_revenue");
  assert.equal(result.rows[0].net_revenue, "9007199254740993.01");
});

test("明确回复确认用净收入时恢复原题，模型填写的口径不得替代选择", async () => {
  const { app, requests } = setup();
  app.beginTurn("按客户列出 2026 年 10 月的收入");
  const draft = { mode: "new", groupBy: ["customer"], time: { month: "2026-10" } };
  assert.equal((await app.ask(draft, "metric")).kind, "clarification");
  app.beginTurn("确认用净收入。");
  assert.equal((await app.query({ mode: "new", metric: "gross_revenue" })).kind, "result");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].metric, "net_revenue");
  assert.deepEqual(requests[0].groupBy, ["customer"]);
  assert.deepEqual(requests[0].time, { start: "2026-10-01", endExclusive: "2026-11-01" });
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
  assert.equal(requests[0].metric, "net_revenue");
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
  assert.equal(requests[0].metric, "net_revenue");
});

test("追问合并日期和客户，支持清空筛选和切回旧分支", async () => {
  const { app, requests } = await setup();
  app.beginTurn("净收入");
  await app.query({ mode: "new", metric: "net_revenue" });
  const original = app.getState();
  app.beginTurn("只看张三");
  await app.query({ mode: "followup", customer: "张三" });
  assert.equal(requests.at(-1).customer, "101");
  app.beginTurn("只看上个月");
  await app.query({ mode: "followup", time: { month: "last" } });
  assert.equal(requests.at(-1).customer, "101");
  assert.deepEqual(requests.at(-1).time, { start: "2026-10-01", endExclusive: "2026-11-01" });
  app.beginTurn("去掉客户筛选");
  await app.query({ mode: "followup", customer: null });
  assert.equal(requests.at(-1).customer, undefined);
  assert.deepEqual(requests.at(-1).time, { start: "2026-10-01", endExclusive: "2026-11-01" });
  app.restore(original);
  app.beginTurn("按客户拆分");
  await app.query({ mode: "followup", groupBy: ["customer"] });
  assert.equal(requests.at(-1).time, undefined);
  assert.equal(requests.at(-1).customer, undefined);
  app.beginTurn("销售总额");
  await app.query({ mode: "new", metric: "gross_revenue" });
  assert.deepEqual(requests.at(-1).groupBy, []);
});

test("明确清除分组或时间粒度都会移除时间分组", async () => {
  const { app, requests } = await setup();
  app.beginTurn("按月看净收入");
  await app.query({ mode: "new", metric: "net_revenue", granularity: "month" });
  assert.equal(requests.at(-1).granularity, "month");
  app.beginTurn("取消粒度");
  await app.query({ mode: "followup", granularity: null });
  assert.equal(requests.at(-1).granularity, undefined);
  assert.deepEqual(requests.at(-1).groupBy, []);
  app.beginTurn("继续按月");
  await app.query({ mode: "followup", granularity: "month" });
  app.beginTurn("不要分组");
  await app.query({ mode: "followup", groupBy: [] });
  assert.equal(requests.at(-1).granularity, undefined);
  assert.deepEqual(requests.at(-1).groupBy, []);
});

test("按下单时间分组缺少粒度时追问，确认后保留原时间范围", async () => {
  const { app, requests } = setup();
  app.beginTurn("按下单时间统计十月净收入");
  const pending = await app.query({ mode: "new", groupBy: ["order_date"], time: { month: "2026-10" } });
  assert.equal(pending.kind, "clarification");
  assert.equal(pending.field, "granularity");
  assert.ok(pending.options.some(({ id }) => id === "month"));
  assert.equal(requests.length, 0);
  app.beginTurn("按月");
  const result = await app.query({ mode: "new" });
  assert.equal(result.kind, "result");
  assert.equal(requests[0].granularity, "month");
  assert.deepEqual(requests[0].time, { start: "2026-10-01", endExclusive: "2026-11-01" });
});

test("同名客户只接受真实用户选择，取消后保留上次成功状态", async () => {
  const { app, requests, lookups } = await setup({ lookupCustomers(term) {
    return ["101", "103"].filter((id) => term === "张三" || term === id)
      .map((id) => ({ id, label: "张三（" + id + "）" }));
  } });
  app.beginTurn("净收入");
  await app.query({ mode: "new", metric: "net_revenue" });
  const previous = app.getState().last;
  app.beginTurn("只看张三");
  const forged = await app.query({ mode: "followup", customer: "103" });
  assert.equal(forged.code, "INVALID_INPUT");
  assert.equal(requests.length, 1);
  assert.deepEqual(lookups, []);
  const ask = await app.ask({ mode: "followup", customer: "张三" }, "customer");
  assert.equal(ask.kind, "clarification");
  assert.deepEqual(ask.options.map(({ id }) => id), ["101", "103"]);
  assert.equal((await app.query({ mode: "followup", customer: "103" })).kind, "clarification");
  app.beginTurn("取消");
  assert.equal((await app.query({ mode: "followup" })).kind, "cancelled");
  assert.equal(requests.length, 1);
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
  const { app, requests } = await setup({ execute: async (_state, { signal }) => {
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    return { columns: [{ key: "net_revenue", title: "净收入" }], rows: [{ net_revenue: "90" }], truncated: false };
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
