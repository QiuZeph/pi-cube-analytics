import { runMysql as sql } from "../scripts/verification/mysql.ts";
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
  assert.match(process.env.COMPOSE_PROJECT_NAME, /^pi-cube-guards-[a-f0-9]{12}$/);
  const redis = process.env.COMPOSE_PROJECT_NAME + "-redis-1";
  const initial = randomUUID();
  const publish = (old, next) => execFileSync(process.execPath, ["scripts/publish-sales-months.mjs", old, next, "2026-10"]); 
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
  async function query(identity, month = "2026-10") {
    return app(identity).queryStructured({ metric: "net_revenue", region: "east", productId: "p01", time: { month } }, new AbortController().signal);
  }
  async function amount(identity) {
    const result = await query(identity);
    assert.equal(result.kind, "result", result.message);
    return Number(result.rows[0].net_revenue);
  }
  sql("UPDATE sales.order_items SET discount_amount=5 WHERE item_id='demo-east-01-1';");
  docker(["exec", redis, "redis-cli", "SET", "analytics:sales:data-version", initial]);
  const monthVersion = randomUUID();
  publish(initial, monthVersion);
  assert.equal(await amount(east), 285);
  assert.equal(await amount(east), 285);
  assert.equal(calls, 1);
  const november = await query(east, "2026-11");
  assert.equal(november.kind, "result");
  const nextVersion = randomUUID();
  const change = `START TRANSACTION;
    UPDATE sales.order_items SET discount_amount=6 WHERE item_id='demo-east-01-1';
    CALL sales.enqueue_release('${monthVersion}','${nextVersion}',JSON_ARRAY('2026-10'));`;
  sql(change + "ROLLBACK;");
  assert.equal(String(sql("SELECT COUNT(*) FROM sales.release_pending")).trim(), "0");
  sql(change + "COMMIT;");
  execFileSync(process.execPath, ["scripts/drain-sales-releases.mjs"]);
  assert.equal(String(sql("SELECT COUNT(*) FROM sales.release_pending WHERE delivered_at IS NOT NULL")).trim(), "1");
  publish(monthVersion, nextVersion);
  assert.deepEqual((await query(east, "2026-11")).rows, november.rows);
  assert.equal(calls, 2);
  assert.equal(await amount(east), 284);
  const revoked = await query({ ...east, regions: ["south"] });
  assert.equal(revoked.code, "FORBIDDEN");
  assert.equal(calls, 3);
  docker(["exec", redis, "redis-cli", "SAVE"]);
  docker(["stop", redis]);
  assert.equal(await amount(east), 284);
  assert.equal(calls, 4);
  sql(`START TRANSACTION;
    UPDATE sales.order_items SET discount_amount=5 WHERE item_id='demo-east-01-1';
    CALL sales.enqueue_release('${nextVersion}','${randomUUID()}',JSON_ARRAY('2026-10'));
    COMMIT;`);
  const drain = () => execFileSync(process.execPath, ["scripts/drain-sales-releases.mjs"],
    { stdio: "pipe", timeout: 15000 });
  assert.throws(drain, error => error.status === 1);
  const pending = () => sql("SELECT COUNT(*) FROM sales.release_pending WHERE delivered_at IS NULL");
  assert.equal(pending(), "1");
  docker(["start", redis]);
  drain();
  assert.equal(pending(), "0");
  assert.equal(await amount(east), 285);
});
