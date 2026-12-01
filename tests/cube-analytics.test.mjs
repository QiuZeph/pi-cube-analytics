import assert from "node:assert/strict";
import test from "node:test";
import config from "../config/catalog.zh-CN.json" with { type: "json" };

test("Cube adapter maps business filters and decodes its result without losing monetary precision", async () => {
  const { createCubeAnalytics } = await import("../src/infrastructure/cube/analytics-data.ts");
  const catalog = {
    ...config,
    version: "test",
    metrics: config.metrics.map((metric) => ({ ...metric, title: metric.aliases[0], definition: "测试口径" })),
  };
  const calls = [];
  const data = createCubeAnalytics(catalog, async (query, options) => {
    calls.push({ query, options });
    const customer = { "customers.customer_id": "101", "customers.customer_name": "张三" };
    if (!query.measures.length) return [customer, { ...customer, "customers.customer_id": "103" }];
    const row = { ...customer, "orders.order_date.month": "2026-10-01T00:00:00.000", "orders.net_revenue": "9007199254740993.01" };
    return [row, { ...row, "orders.net_revenue": "0.00" }];
  });
  assert.ok(!("member" in data.catalog.metrics[0]));
  assert.ok(!("groupMembers" in data.catalog.dimensions[0]));
  const options = { requestId: "matrix", signal: new AbortController().signal };
  assert.deepEqual(await data.lookupCustomers("张三", options), [
    { id: "101", label: "张三（101）" }, { id: "103", label: "张三（103）" },
  ]);
  assert.deepEqual(calls[0].query.filters, [{ member: "customers.customer_name", operator: "equals", values: ["张三"] }]);
  const table = await data.execute({
    metric: "net_revenue", groupBy: ["customer", "order_date"], customer: "101", granularity: "month",
    time: { start: "2026-10-01", endExclusive: "2026-11-01" }, sort: { field: "order_date", direction: "asc" }, limit: 1,
  }, options);
  const expectedFilters = [
    { member: "customers.customer_id", operator: "equals", values: ["101"] },
    { member: "orders.order_date", operator: "afterOrOnDate", values: ["2026-10-01T00:00:00.000"] },
    { member: "orders.order_date", operator: "beforeDate", values: ["2026-11-01T00:00:00.000"] },
  ];
  assert.deepEqual(calls[1].query.filters, expectedFilters);
  assert.deepEqual(calls[1].query.order, { "orders.order_date.month": "asc" });
  assert.equal(calls[1].query.limit, 2);
  assert.equal(calls[1].options, options);
  assert.deepEqual(table.query, calls[1].query);
  assert.deepEqual(table.rows, [{ "customer.id": "101", "customer.name": "张三", order_date: "2026-10-01T00:00:00.000", net_revenue: "9007199254740993.01" }]);
  assert.equal(table.truncated, true);
});

test("Cube 请求探测第 101 行但对外只返回 100 行并标记截断", async () => {
  const { createCubeAnalytics } = await import("../src/infrastructure/cube/analytics-data.ts");
  const catalog = {
    ...config, version: "test",
    metrics: config.metrics.map((metric) => ({ ...metric, title: metric.aliases[0], definition: "测试口径" })),
  };
  const rows = Array.from({ length: 101 }, (_, index) => ({
    "customers.customer_id": index + 1, "customers.customer_name": "客户 " + (index + 1),
    "orders.net_revenue": "1.25",
  }));
  const data = createCubeAnalytics(catalog, async ({ limit }) => rows.slice(0, limit));
  const result = await data.execute({
    metric: "net_revenue", groupBy: ["customer"], limit: 100,
  }, { requestId: "row-limit", signal: new AbortController().signal });
  assert.equal(result.query.limit, 101);
  assert.equal(result.rows.length, 100);
  assert.equal(result.rows.at(-1)["customer.id"], 100);
  assert.equal(result.truncated, true);
});
