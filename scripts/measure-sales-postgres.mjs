import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const image = "postgres:17.7-alpine";
const container = `pi-sales-perf-${randomUUID()}`;
const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
const docker = (args, input) => execFileSync("docker", args, {
  encoding: "utf8", input, maxBuffer: 16 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"],
});
const pg = (sql) => docker(["exec", "-i", container, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1",
  "-h", "127.0.0.1", "-U", "postgres", "-d", "analytics"], sql).trim();

const query = read("../evaluation/october-east.sql");
const reader = "SET ROLE analytics_reader; SET max_parallel_workers_per_gather = 0;\n";
const explain = () => JSON.parse(pg(reader + "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)\n" + query))[0];

function scans(plan) {
  const childScans = (plan.Plans ?? []).flatMap(scans);
  if (!["orders", "order_items"].includes(plan["Relation Name"])) return childScans;
  return [{
    relation: plan["Relation Name"],
    node: plan["Node Type"],
    index: plan["Index Name"],
    loops: plan["Actual Loops"],
    visitedRowsApprox: plan["Actual Loops"] * (plan["Actual Rows"] +
      (plan["Rows Removed by Filter"] ?? 0) + (plan["Rows Removed by Index Recheck"] ?? 0)),
    heapFetches: plan["Heap Fetches"],
  }, ...childScans];
}

function measure(name) {
  const result = JSON.parse(pg(reader + query));
  explain();
  const plans = Array.from({ length: 5 }, explain);
  const sorted = [...plans].sort((a, b) => a["Execution Time"] - b["Execution Time"]);
  const median = sorted[2];
  return {
    name,
    result,
    cost: median.Plan["Total Cost"],
    executionMs: plans.map((plan) => plan["Execution Time"]),
    medianExecutionMs: median["Execution Time"],
    sharedBlocks: median.Plan["Shared Hit Blocks"] + median.Plan["Shared Read Blocks"],
    scans: scans(median.Plan),
    plan: median,
  };
}

docker(["run", "--detach", "--rm", "--name", container, "--network", "none",
  "--tmpfs", "/var/lib/postgresql/data", "-e", "POSTGRES_HOST_AUTH_METHOD=trust",
  "-e", "POSTGRES_DB=analytics", image]);
try {
  for (let attempt = 0; ; attempt++) {
    try {
      pg("SELECT 1;");
      break;
    } catch (error) {
      if (attempt === 59) throw error;
      await delay(1000);
    }
  }
  pg("CREATE ROLE analytics_reader;\n" + read("../db/fixtures/003-sales.sql"));
  const fixed = JSON.parse(read("../evaluation/october-east.json")).expected;
  assert.deepEqual(JSON.parse(pg(reader + query)), fixed);
  pg(read("../db/fixtures/004-sales-performance.sql"));
  const rows = JSON.parse(pg(`SELECT json_build_object(
    'orders', (SELECT count(*) FROM sales.orders),
    'order_items', (SELECT count(*) FROM sales.order_items),
    'qualifying_orders', (SELECT count(*) FROM sales.orders WHERE region_id = 'east'
      AND order_date >= TIMESTAMPTZ '2026-10-01 00:00:00 Asia/Shanghai'
      AND order_date < TIMESTAMPTZ '2026-11-01 00:00:00 Asia/Shanghai')
  );`));
  assert.equal(rows.orders, 300010);
  assert.equal(rows.order_items, 690023);
  assert.ok(rows.qualifying_orders > 4 && rows.qualifying_orders < rows.orders * 0.01);

  const before = measure("primary keys only");
  pg("CREATE INDEX sales_orders_region_date ON sales.orders (region_id, order_date) INCLUDE (order_id);");
  const ordersIndex = measure("orders filter index");
  pg("CREATE INDEX sales_order_items_order ON sales.order_items (order_id);");
  const bothIndexes = measure("orders filter and narrow items join indexes");
  pg("CREATE INDEX sales_order_items_order_cover ON sales.order_items (order_id) INCLUDE (item_id, product_id, quantity, unit_price, discount_amount);");
  const coveringItems = measure("orders filter and covering items join indexes");
  const measurements = [before, ordersIndex, bothIndexes, coveringItems];
  for (const { result } of measurements) assert.deepEqual(result, before.result);
  assert.equal(before.result.role, "analytics_reader");
  assert.ok(before.result.keyboardItems.length > fixed.keyboardItems.length);

  console.log(JSON.stringify({
    image,
    serverVersion: pg("SHOW server_version;"),
    rows,
    resultsEqual: true,
    result: before.result,
    measurements: measurements.map(({ result, ...metrics }) => metrics),
  }, null, 2));
} finally {
  docker(["stop", container]);
}
