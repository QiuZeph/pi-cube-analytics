import assert from "node:assert/strict";
import test from "node:test";
import sales from "../config/catalog.sales.zh-CN.json" with { type: "json" };
import { createAnalytics } from "../src/application/analytics.ts";

function setup({ products = [{ id: "p01", label: "键盘" }], fiscal = false, hasProduct } = {}) {
  const queries = [];
  const lookups = [];
  const app = createAnalytics({
    catalog: { ...sales, version: "test", metrics: sales.metrics.map((metric) => ({
      ...metric, title: metric.aliases[0], definition: "验收",
      ...(fiscal ? { yearCalendars: ["calendar", "fiscal"], fiscalYearStartMonth: 4 } : {}),
    })) },
    accessTags: ["sales"], identity: { subject: "east-reader", accessTags: ["sales"], regions: ["east"] },
    now: () => new Date("2026-11-30T16:00:00Z"),
    hasProduct,
    lookupValues: async (kind, term) => { lookups.push([kind, term]); return products; },
    data: { async execute(state) { queries.push(state); return { rows: [], columns: [], query: {} }; } },
  });
  return { app, queries, lookups };
}

test("fiscal year stays confirmed across a later product clarification", async () => {
  const { app, queries } = setup({ fiscal: true, products: [{ id: "p01", label: "键盘" }, { id: "p09", label: "键盘" }] });
  app.beginTurn("2025年键盘销售总额");
  assert.equal((await app.query({ mode: "new", time: { year: "2025" }, product: "键盘" })).field, "time");
  app.beginTurn("财年");
  assert.equal((await app.query({ mode: "new" })).field, "product");
  app.beginTurn("1");
  assert.equal((await app.query({ mode: "new" })).kind, "result");
  assert.deepEqual(queries[0].time, { start: "2025-04-01", endExclusive: "2026-04-01" });
});

test("a known ID supplied after an empty product search avoids another search", async () => {
  const { app, queries, lookups } = setup({ products: [], hasProduct: id => id === "p03" });
  app.beginTurn("查华东未知商品的净收入");
  assert.equal((await app.query({ mode: "new", time: { month: "2026-10" }, product: "未知商品" })).field, "product");
  app.beginTurn("p03");
  assert.equal((await app.query({ mode: "new" })).kind, "result");
  assert.equal(queries[0].productId, "p03");
  assert.equal(lookups.length, 1);
});

test("confirmed metric restores original October, East and resolved product", async () => {
  const { app, queries, lookups } = setup();
  app.beginTurn("2026 年 10 月华东键盘的收入");
  const draft = { mode: "new", time: { month: "2026-10" }, product: "键盘" };
  assert.equal((await app.ask(draft, "metric")).field, "metric");
  assert.deepEqual(lookups, []);
  app.beginTurn("扣完折扣的");
  const result = await app.query({ mode: "new" });
  assert.equal(result.kind, "result", result.message);
  assert.equal(queries[0].metric, "net_revenue");
  assert.equal(queries[0].productId, "p01");
  assert.equal(queries[0].region, "east");
  assert.deepEqual(queries[0].time, { start: "2026-10-01", endExclusive: "2026-11-01" });
});

test("same-name product asks for ID selection and no match does not query", async () => {
  const products = [{ id: "p01", label: "键盘" }, { id: "p09", label: "键盘" }];
  const { app, queries } = setup({ products });
  app.beginTurn("上个月华东键盘的净收入");
  const draft = { mode: "new", time: { month: "last" }, product: "键盘" };
  const pending = await app.query(draft);
  assert.equal(pending.field, "product");
  assert.equal(queries.length, 0);
  app.beginTurn("2");
  assert.equal((await app.query({ mode: "new" })).state.productId, "p09");
  assert.equal(queries.length, 1);
  const missing = setup({ products: [] });
  missing.app.beginTurn("上个月华东键盘的净收入");
  assert.equal((await missing.app.query(draft)).field, "product");
  assert.equal(missing.queries.length, 0);
});

test("last calendar quarter and clarified fiscal year replace only the date", async () => {
  const { app, queries } = setup({ fiscal: true });
  app.beginTurn("上个月华东 p01 的净收入");
  assert.equal((await app.query({ mode: "new", productId: "p01", time: { month: "last" } })).kind, "result");
  assert.deepEqual(queries[0].time, { start: "2026-11-01", endExclusive: "2026-12-01" });
  app.beginTurn("改成上个季度");
  assert.equal((await app.query({ mode: "followup", time: { quarter: "last" } })).kind, "result");
  assert.deepEqual(queries[1].time, { start: "2026-07-01", endExclusive: "2026-10-01" });
  app.beginTurn("改查 2026 年");
  const choice = await app.query({ mode: "followup", time: { year: "2026" } });
  assert.deepEqual(choice.options.map(({ id }) => id), ["calendar", "fiscal"]);
  app.beginTurn("财年");
  assert.equal((await app.query({ mode: "followup" })).kind, "result");
  assert.deepEqual(queries[2], { ...queries[1], time: { start: "2026-04-01", endExclusive: "2027-04-01" } });
});

test("explicit fiscal year without a configured calendar stops before query", async () => {
  const { app, queries } = setup();
  app.beginTurn("查询 2026 财年的净收入");
  const result = await app.query({ mode: "new", time: { year: "2026", basis: "fiscal" } });
  assert.equal(result.field, "time");
  assert.match(result.message, /财年/);
  assert.equal(queries.length, 0);
});
