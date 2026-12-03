import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { explainAnalyze, image, withSalesFixture } from "./evaluation/mysql-fixture.mjs";

const read = file => readFileSync(new URL(file, import.meta.url), "utf8");
const query = read("../evaluation/october-east.sql").trim().replace(/;$/u, "");
const fixed = JSON.parse(read("../evaluation/october-east.json")).expected;

function amount(rows, field) {
  const cents = rows.reduce((sum, row) => sum + Number(row[field].replace(".", "")), 0);
  assert.ok(Number.isSafeInteger(cents));
  return (cents / 100).toFixed(2);
}

function summarize(rows) {
  const keyboard = rows.filter(row => row.product_id === "p01");
  return {
    role: rows[0]?.reader_role,
    keyboardGross: amount(keyboard, "gross"),
    keyboardNet: amount(keyboard, "net"),
    allProductsNet: amount(rows, "net"),
    keyboardItems: keyboard.map(row => [row.order_id, row.item_id, row.net]),
  };
}

async function measure(db, name) {
  const [result] = await db.query(query);
  await explainAnalyze(db, query);
  const samples = [];
  for (let i = 0; i < 5; i++) samples.push(await explainAnalyze(db, query));
  const median = [...samples].sort((a, b) => a.executionMs - b.executionMs)[2];
  return { name, result, executionMs: samples.map(sample => sample.executionMs),
    medianExecutionMs: median.executionMs, plan: median.plan };
}

await withSalesFixture(async (db, root) => {
  await db.query("SET SESSION max_execution_time = 10000");
  const [seed] = await db.query(query);
  assert.deepEqual(summarize(seed), fixed);
  root(read("../db/mysql/005-sales-performance.sql"));
  const [[rows]] = await db.query(`SELECT
    (SELECT COUNT(*) FROM sales.orders) AS orders,
    (SELECT COUNT(*) FROM sales.order_items) AS order_items,
    (SELECT COUNT(*) FROM sales.orders WHERE region_id = 'east'
      AND order_date >= CONVERT_TZ('2026-10-01','+08:00','+00:00')
      AND order_date < CONVERT_TZ('2026-11-01','+08:00','+00:00')) AS qualifying_orders`);
  assert.equal(rows.orders, 300010);
  assert.equal(rows.order_items, 690023);
  assert.ok(rows.qualifying_orders > 4 && rows.qualifying_orders < rows.orders * 0.01);

  const before = await measure(db, "primary keys only");
  root("CREATE INDEX sales_orders_region_date ON sales.orders (region_id, order_date);");
  const ordersIndex = await measure(db, "orders filter index");
  root("CREATE INDEX sales_order_items_order ON sales.order_items (order_id);");
  const bothIndexes = await measure(db, "orders filter and narrow items join indexes");
  root("CREATE INDEX sales_order_items_order_cover ON sales.order_items (order_id, item_id, product_id, quantity, unit_price, discount_amount);");
  const coveringItems = await measure(db, "orders filter and covering items join indexes");
  const measurements = [before, ordersIndex, bothIndexes, coveringItems];
  for (const { result } of measurements) assert.deepEqual(result, before.result);
  const result = summarize(before.result);
  assert.equal(result.role, "analytics_reader");
  assert.ok(result.keyboardItems.length > fixed.keyboardItems.length);

  const [[{ serverVersion }]] = await db.query("SELECT VERSION() AS serverVersion");
  console.log(JSON.stringify({
    image, serverVersion, rows, resultsEqual: true, result,
    measurements: measurements.map(({ result, ...metrics }) => metrics),
  }, null, 2));
}, { primaryKeysOnly: true });
