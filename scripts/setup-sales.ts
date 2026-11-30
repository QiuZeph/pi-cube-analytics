import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runPostgres } from "./verification/postgres.ts";

const fixture = await readFile(new URL("../db/fixtures/003-sales.sql", import.meta.url), "utf8");
runPostgres(fixture);

const counts: Record<string, number> = JSON.parse(runPostgres(`
  SELECT json_build_object(
    'regions', (SELECT count(*) FROM sales.regions),
    'products', (SELECT count(*) FROM sales.products),
    'orders', (SELECT count(*) FROM sales.orders),
    'items', count(*),
    'discountedItems', count(*) FILTER (WHERE discount_amount > 0)
  )
  FROM sales.order_items;
`, true));

const minimumCounts = { regions: 3, products: 7, orders: 10, items: 23, discountedItems: 1 };
for (const [table, minimum] of Object.entries(minimumCounts)) {
  assert.ok(counts[table] >= minimum, `销售演示样本 ${table} 至少应有 ${minimum} 条，实际为 ${counts[table]}`);
}

console.log("销售演示样本已导入，只读角色可查询 " + JSON.stringify(counts));
