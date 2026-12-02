import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";
import sales from "../config/catalog.sales.zh-CN.json" with { type: "json" };
import { createAnalytics } from "../src/application/analytics.ts";
import { withSalesResultCache } from "../src/infrastructure/cache/sales-results.ts";
import { createCubeAnalytics } from "../src/infrastructure/cube/analytics-data.ts";
import { buildCatalog } from "../src/infrastructure/cube/catalog.ts";
import { createLocalCubeClient } from "../src/infrastructure/cube/client.ts";

test("Redis refreshes changed sales data, respects revoked scope and falls back while disconnected", {
  skip: process.env.VERIFY_REDIS_RELEASE !== "1",
}, async t => {
  assert.equal(process.env.CUBE_URL, "http://127.0.0.1:4402");
  assert.equal(process.env.ANALYTICS_REDIS_URL, "redis://127.0.0.1:16390");
  const docker = (args, input) => execFileSync("docker", args, { input, encoding: "utf8", windowsHide: true, timeout: 20000 });
  const sql = input => docker(["exec", "-i", "pi-cube-cache-regression-postgres-1",
    "psql", "-U", "analytics_admin", "-d", "analytics", "-v", "ON_ERROR_STOP=1"], input);
  const redis = "pi-cube-cache-redis-regression-redis-1";
  const batch = () => docker(["exec", redis, "redis-cli", "SET", "analytics:sales:data-version", randomUUID()]);
  t.after(() => sql("UPDATE sales.order_items SET discount_amount=5 WHERE item_id='demo-east-01-1';"));
  t.after(() => docker(["start", redis]));
  const admin = createLocalCubeClient();
  const snapshot = buildCatalog(sales, await admin.meta());
  const east = { subject: "redis-regression-" + randomUUID(), regions: ["east"], accessTags: ["sales"] };
  let calls = 0;
  function app(identity) {
    const cube = createLocalCubeClient(identity);
    const load = withSalesResultCache((query, options) => { calls++; return cube.load(query, options); }, identity, snapshot.version);
    const data = createCubeAnalytics(snapshot, load);
    return createAnalytics({ data, catalog: data.catalog, identity, accessTags: identity.accessTags, now: () => new Date() });
  }
  async function query(identity) {
    return app(identity).queryStructured({ metric: "net_revenue", region: "east", productId: "p01", time: { month: "2026-10" } }, new AbortController().signal);
  }
  async function amount(identity) {
    const result = await query(identity);
    assert.equal(result.kind, "result", result.message);
    return Number(result.rows[0].net_revenue);
  }
  sql("UPDATE sales.order_items SET discount_amount=5 WHERE item_id='demo-east-01-1';");
  batch();
  assert.equal(await amount(east), 285);
  assert.equal(await amount(east), 285);
  assert.equal(calls, 1);
  sql("UPDATE sales.order_items SET discount_amount=6 WHERE item_id='demo-east-01-1';");
  batch();
  assert.equal(await amount(east), 284);
  const revoked = await query({ ...east, regions: ["south"] });
  assert.equal(revoked.code, "FORBIDDEN");
  assert.equal(calls, 2);
  docker(["stop", redis]);
  assert.equal(await amount(east), 284);
  assert.equal(calls, 3);
});
