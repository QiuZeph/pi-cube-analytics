import assert from "node:assert/strict";
import { runPostgres } from "./postgres.ts";

const amount = "sum(i.quantity * i.unit_price)";
const net = "sum(i.quantity * i.unit_price - i.discount_amount)";
const sales = `FROM sales.order_items i
JOIN sales.orders o USING (order_id)`;
const october = `o.order_date >= TIMESTAMP '2026-10-01' AT TIME ZONE 'Asia/Shanghai'
AND o.order_date < TIMESTAMP '2026-11-01' AT TIME ZONE 'Asia/Shanghai'`;
const month = "date_trunc('month', o.order_date AT TIME ZONE 'Asia/Shanghai')";

function topProducts(regionSql, limit = 5) {
  return `SELECT p.product_id AS "product.id", p.product_name AS "product.name",
  ${amount}::numeric(38,2)::text AS gross_revenue
${sales}
JOIN sales.products p USING (product_id)
WHERE ${october} AND o.region_id = ${regionSql}
GROUP BY p.product_id, p.product_name
ORDER BY ${amount} DESC, p.product_id ASC
LIMIT ${limit}`;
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

function readAnswers(statements) {
  const names = Object.keys(statements);
  const sql = "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;\nSELECT json_build_object(\n" +
    names.map((name) => "  '" + name + "', (SELECT coalesce(json_agg(result_row), '[]'::json) FROM (\n"
      + statements[name] + "\n  ) result_row)").join(",\n") + "\n);\nCOMMIT;";
  const rows = JSON.parse(runPostgres(sql, true));
  return Object.fromEntries(names.map((name) => [name, { sql: statements[name], rows: rows[name] }]));
}

export function postgresAnswers() {
  const lowestRegionProducts = topProducts('(SELECT "region.id" FROM (' + lowestRegion + ') lowest)');
  return readAnswers({
    east: topProducts("'east'"), south: topProducts("'south'"), lowestRegion,
    lowestRegionProducts, trend, netByRegion,
  });
}

export function postgresGrossByRegion() {
  return readAnswers({ grossByRegion: `SELECT r.region_id AS "region.id", r.region_name AS "region.name",
  ${amount}::numeric(38,2)::text AS gross_revenue
${sales}
JOIN sales.regions r USING (region_id)
WHERE ${october}
GROUP BY r.region_id, r.region_name
ORDER BY r.region_id ASC` }).grossByRegion.rows;
}

export function postgresEastNetTotals() {
  const total = `SELECT ${net}::numeric(38,2)::text AS net_revenue
${sales}
WHERE ${october} AND o.region_id = 'east'`;
  return readAnswers({ all: total, keyboard: total + " AND i.product_id = 'p01'" });
}

function grossTotal(region) {
  return `SELECT ${amount}::numeric(38,2)::text AS gross_revenue
${sales}
WHERE ${october} AND o.region_id = '${region}'`;
}

export function postgresExampleAnswers() {
  return readAnswers({
    "north-october-gross-total:1": grossTotal("north"),
    "north-october-net-month:1": `SELECT to_char(${month}, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS order_date,
  ${net}::numeric(38,2)::text AS net_revenue
${sales}
WHERE ${october} AND o.region_id = 'north'
GROUP BY ${month}
ORDER BY ${month} ASC`,
    "south-october-product-ranking:1": topProducts("'south'", 3),
    "south-to-east-october-gross-comparison:1": grossTotal("south"),
    "south-to-east-october-gross-comparison:2": grossTotal("east"),
  });
}

export function exactAmount(value) {
  if (value === null) return value;
  assert.equal(typeof value, "string", "金额应以十进制字符串返回");
  assert.match(value, /^-?\d+(?:\.\d+)?$/u, "金额应为有效十进制");
  return value.replace(/(\.\d*?)0+$/u, "$1").replace(/\.$/u, "");
}

export function checkExampleEvidence(examples, answers) {
  const evidence = examples.flatMap(({ id, turns }) => turns.map((turn, index) => {
    const key = id + ":" + (index + 1);
    const answer = answers[key];
    assert.ok(answer?.sql, "Few-shot 示例缺少独立 SQL：" + key);
    const { columns, rows } = turn.evidence;
    for (const row of answer.rows) {
      assert.deepEqual(Object.keys(row).sort(), [...columns].sort(), "Few-shot 示例的 SQL 列不匹配：" + key);
    }
    const normalizeRows = (matrix) => matrix.map((row) => row.map((value, position) =>
      ["gross_revenue", "net_revenue"].includes(columns[position]) ? exactAmount(value) : value));
    const actualRows = answer.rows.map((row) => columns.map((column) => row[column]));
    assert.deepEqual(normalizeRows(actualRows), normalizeRows(rows), "Few-shot 示例的 SQL 结果不匹配：" + key);
    return { key, sql: answer.sql, columns, expectedRows: rows, actualRows };
  }));
  assert.deepEqual(evidence.map(({ key }) => key).sort(), Object.keys(answers).sort(), "Few-shot 示例与独立 SQL 要一一对应");
  return evidence;
}
