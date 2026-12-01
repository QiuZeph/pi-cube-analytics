import assert from "node:assert/strict";
import test from "node:test";
import sales from "../config/catalog.sales.zh-CN.json" with { type: "json" };
import { createAnalytics } from "../src/application/analytics.ts";
import { createCubeAnalytics } from "../src/infrastructure/cube/analytics-data.ts";

const time = { month: "2026-10" };
const identity = { subject: "east-reader", accessTags: ["sales"], regions: ["east"] };
function setup(config = sales) {
  const calls = [];
  const data = createCubeAnalytics({ ...config, version: "product-test",
    metrics: config.metrics.map((m) => ({ ...m, title: m.aliases[0], definition: "测试口径" })),
  }, async (query) => { calls.push(query); return []; });
  const app = createAnalytics({ data, catalog: data.catalog, identity, accessTags: identity.accessTags, now: () => new Date() });
  return { app, calls };
}

for (const [metric, view] of [["gross_revenue", "sales_gross"], ["net_revenue", "sales_net"]]) {
  test(metric + " resolves every member against its own view, including the required row scope", async () => {
    const { app, calls } = setup();
    const result = await app.queryStructured({ metric, groupBy: ["product"], productId: "p01", time,
      sort: { field: metric, direction: "desc" } }, new AbortController().signal);
    assert.equal(result.kind, "result", result.message);
    assert.equal(result.state.productId, "p01");
    const [query] = calls;
    assert.deepEqual(query.measures, [view + "." + metric]);
    assert.deepEqual(query.dimensions, [view + ".product_id", view + ".product_name"]);
    for (const [field, operator, value] of [
      ["product_id", "equals", "p01"], ["region_id", "equals", "east"],
      ["order_date", "afterOrOnDate", "2026-10-01T00:00:00.000"], ["order_date", "beforeDate", "2026-11-01T00:00:00.000"],
    ]) assert.ok(query.filters.some((f) => f.member === view + "." + field && f.operator === operator && f.values[0] === value));
    assert.deepEqual(query.order, { [view + "." + metric]: "desc", [view + ".product_id"]: "asc" });
  });
}

test("followups inherit the product across restore, then explicitly remove it for all products", async () => {
  const { app } = setup();
  app.beginTurn("查华东 p01 的净收入");
  const input = { mode: "new", metric: "net_revenue", productId: "p01", region: "east", time };
  await app.query(input);
  const next = setup();
  next.app.restore(app.getState());
  next.app.beginTurn("改查 11 月");
  assert.equal((await next.app.query({ mode: "followup", time: { month: "2026-11" } })).state.productId, "p01");
  next.app.beginTurn("看全部商品");
  const all = await next.app.query({ mode: "followup", productId: null });
  assert.equal(all.state.productId, undefined);
  assert.equal(all.state.region, "east");
  assert.equal(all.state.time.start, "2026-11-01");
  assert.ok(next.calls[1].filters.every((f) => !f.member.endsWith(".product_id")));
});

test("unsupported or blank product filters stop before Cube", async () => {
  for (const [productId, allow] of [["p01", false], ["  ", true]]) {
    const config = structuredClone(sales);
    if (!allow) config.metrics[1].allowedFilters = ["order_date", "region"];
    const { app, calls } = setup(config);
    const result = await app.queryStructured({ metric: "net_revenue", productId, time }, new AbortController().signal);
    assert.equal(result.code, "INVALID_INPUT");
    assert.equal(result.field, "productId");
    assert.equal(calls.length, 0);
  }
});
