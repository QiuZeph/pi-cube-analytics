import { runPostgres } from "./postgres.ts";

const amount = "sum(i.quantity * i.unit_price)";
const net = "sum(i.quantity * i.unit_price - i.discount_amount)";
const sales = `FROM sales.order_items i
JOIN sales.orders o USING (order_id)`;
const october = `o.order_date >= TIMESTAMP '2026-10-01' AT TIME ZONE 'Asia/Shanghai'
AND o.order_date < TIMESTAMP '2026-11-01' AT TIME ZONE 'Asia/Shanghai'`;
const month = "date_trunc('month', o.order_date AT TIME ZONE 'Asia/Shanghai')";

function topProducts(regionSql) {
  return `SELECT p.product_id AS "product.id", p.product_name AS "product.name",
  ${amount}::numeric(38,2)::text AS gross_revenue
${sales}
JOIN sales.products p USING (product_id)
WHERE ${october} AND o.region_id = ${regionSql}
GROUP BY p.product_id, p.product_name
ORDER BY ${amount} DESC, p.product_id ASC
LIMIT 5`;
}

const lowestRegion = `SELECT r.region_id AS "region.id", r.region_name AS "region.name",
  ${amount}::numeric(38,2)::text AS gross_revenue
${sales}
JOIN sales.regions r USING (region_id)
WHERE ${october}
GROUP BY r.region_id, r.region_name
ORDER BY ${amount} ASC, r.region_id ASC
LIMIT 1`;

const trend = `SELECT to_char(${month}, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS order_date,
  ${net}::numeric(38,2)::text AS net_revenue
${sales}
WHERE o.order_date >= TIMESTAMP '2026-10-01' AT TIME ZONE 'Asia/Shanghai'
  AND o.order_date < TIMESTAMP '2026-12-01' AT TIME ZONE 'Asia/Shanghai'
  AND o.region_id = 'east'
GROUP BY ${month}
ORDER BY ${month} ASC`;

const netByRegion = `SELECT r.region_id AS "region.id", r.region_name AS "region.name",
  ${net}::numeric(38,2)::text AS net_revenue
${sales}
JOIN sales.regions r USING (region_id)
WHERE ${october}
GROUP BY r.region_id, r.region_name
ORDER BY r.region_id ASC`;

export function postgresAnswers() {
  const lowestRegionProducts = topProducts('(SELECT "region.id" FROM (' + lowestRegion + ') lowest)');
  const statements = {
    east: topProducts("'east'"), south: topProducts("'south'"), lowestRegion,
    lowestRegionProducts, trend, netByRegion,
  };
  const names = Object.keys(statements);
  const sql = "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;\nSELECT json_build_object(\n" +
    names.map((name) => "  '" + name + "', (SELECT coalesce(json_agg(result_row), '[]'::json) FROM (\n"
      + statements[name] + "\n  ) result_row)").join(",\n") + "\n);\nCOMMIT;";
  const rows = JSON.parse(runPostgres(sql, true));
  return Object.fromEntries(names.map((name) => [name, { sql: statements[name], rows: rows[name] }]));
}
