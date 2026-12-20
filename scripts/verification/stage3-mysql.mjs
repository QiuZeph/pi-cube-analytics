import assert from "node:assert/strict";
import { businessReader } from "./mysql.ts";

const amount = "sum(i.quantity * i.unit_price)";
const net = "sum(i.quantity * i.unit_price - i.discount_amount)";
const sales = `FROM sales.order_items i
JOIN sales.orders o USING (order_id)`;
const october = `o.order_date >= CONVERT_TZ('2026-10-01', '+08:00', '+00:00')
AND o.order_date < CONVERT_TZ('2026-11-01', '+08:00', '+00:00')`;
const month = "DATE_FORMAT(CONVERT_TZ(o.order_date, '+00:00', '+08:00'), '%Y-%m-01T00:00:00.000')";

function topProducts(regionSql, limit = 5) {
  return `SELECT p.product_id AS \`product.id\`, p.product_name AS \`product.name\`,
  ${amount} AS gross_revenue
${sales}
JOIN sales.products p USING (product_id)
WHERE ${october} AND o.region_id = ${regionSql}
GROUP BY p.product_id, p.product_name
ORDER BY ${amount} DESC, p.product_id ASC
LIMIT ${limit}`;
}

const lowestRegion = `SELECT r.region_id AS \`region.id\`, r.region_name AS \`region.name\`,
  ${amount} AS gross_revenue
${sales}
JOIN sales.regions r USING (region_id)
WHERE ${october}
GROUP BY r.region_id, r.region_name
ORDER BY ${amount} ASC, r.region_id ASC
LIMIT 1`;

const trend = `SELECT ${month} AS order_date,
  ${net} AS net_revenue
${sales}
WHERE o.order_date >= CONVERT_TZ('2026-10-01', '+08:00', '+00:00')
  AND o.order_date < CONVERT_TZ('2026-12-01', '+08:00', '+00:00')
  AND o.region_id = 'east'
GROUP BY ${month}
ORDER BY ${month} ASC`;

const netByRegion = `SELECT r.region_id AS \`region.id\`, r.region_name AS \`region.name\`,
  ${net} AS net_revenue
${sales}
JOIN sales.regions r USING (region_id)
WHERE ${october}
GROUP BY r.region_id, r.region_name
ORDER BY r.region_id ASC`;

async function readAnswers(statements) {
  const db = businessReader();
  try {
    const connection = await db.getConnection();
    try {
      await connection.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      await connection.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
      const answers = {};
      for (const [name, sql] of Object.entries(statements)) {
        const [rows] = await connection.query(sql);
        answers[name] = { sql, rows };
      }
      return answers;
    } finally {
      await connection.rollback().finally(() => connection.release());
    }
  } finally {
    await db.end();
  }
}

export function mysqlAnswers() {
  const lowestRegionProducts = topProducts('(SELECT `region.id` FROM (' + lowestRegion + ') lowest)');
  return readAnswers({
    east: topProducts("'east'"), south: topProducts("'south'"), lowestRegion,
    lowestRegionProducts, trend, netByRegion,
  });
}

export async function mysqlGrossByRegion() {
  return (await readAnswers({ grossByRegion: `SELECT r.region_id AS \`region.id\`, r.region_name AS \`region.name\`,
  ${amount} AS gross_revenue
${sales}
JOIN sales.regions r USING (region_id)
WHERE ${october}
GROUP BY r.region_id, r.region_name
ORDER BY r.region_id ASC` })).grossByRegion.rows;
}

export function mysqlEastNetTotals() {
  const total = `SELECT ${net} AS net_revenue
${sales}
WHERE ${october} AND o.region_id = 'east'`;
  return readAnswers({ all: total, keyboard: total + " AND i.product_id = 'p01'" });
}

export const discountRate = "ROUND(100.0 * SUM(i.discount_amount) / NULLIF(SUM(i.quantity * i.unit_price), 0), 2)";

function exampleTotal(metric, expression, region, dateFilter = october) {
  return `SELECT ${expression} AS ${metric}
${sales}
WHERE ${dateFilter} AND o.region_id = '${region}'`;
}

function exampleTrend(metric, expression, region, dateFilter) {
  return `SELECT ${month} AS order_date, ${expression} AS ${metric}
${sales}
WHERE ${dateFilter} AND o.region_id = '${region}'
GROUP BY ${month}
ORDER BY ${month} ASC`;
}

function exampleRanking(metric, expression, region, limit) {
  return `SELECT p.product_id AS "product.id", p.product_name AS "product.name", ${expression} AS ${metric}
${sales}
JOIN sales.products p USING (product_id)
WHERE ${october} AND o.region_id = '${region}'
GROUP BY p.product_id, p.product_name
ORDER BY ${expression} DESC, p.product_id ASC
LIMIT ${limit}`;
}

const november = `o.order_date >= CONVERT_TZ('2026-11-01', '+08:00', '+00:00')
AND o.order_date < CONVERT_TZ('2026-12-01', '+08:00', '+00:00')`;
const autumn = `o.order_date >= CONVERT_TZ('2026-10-01', '+08:00', '+00:00')
AND o.order_date < CONVERT_TZ('2026-12-01', '+08:00', '+00:00')`;

export const exampleAnswerStatements = {
  "north-october-gross-total:1": exampleTotal("gross_revenue", amount, "north"),
  "north-october-net-month:1": exampleTrend("net_revenue", net, "north", october),
  "south-october-product-ranking:1": topProducts("'south'", 3),
  "south-to-east-october-gross-comparison:1": exampleTotal("gross_revenue", amount, "south"),
  "south-to-east-october-gross-comparison:2": exampleTotal("gross_revenue", amount, "east"),
  "east-autumn-gross-trend:1": exampleTrend("gross_revenue", amount, "east", autumn),
  "east-november-net-total:1": exampleTotal("net_revenue", net, "east", november),
  "north-october-net-product-ranking:1": exampleRanking("net_revenue", net, "north", 2),
  "north-to-south-october-net-comparison:1": exampleTotal("net_revenue", net, "north"),
  "north-to-south-october-net-comparison:2": exampleTotal("net_revenue", net, "south"),
  "east-october-discount-total:1": exampleTotal("discount_rate", discountRate, "east"),
  "east-autumn-discount-trend:1": exampleTrend("discount_rate", discountRate, "east", autumn),
  "south-october-discount-product-ranking:1": exampleRanking("discount_rate", discountRate, "south", 3),
  "north-to-east-october-discount-comparison:1": exampleTotal("discount_rate", discountRate, "north"),
  "north-to-east-october-discount-comparison:2": exampleTotal("discount_rate", discountRate, "east"),
};

export function mysqlExampleAnswers() {
  return readAnswers(exampleAnswerStatements);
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
      ["gross_revenue", "net_revenue", "discount_rate"].includes(columns[position]) ? exactAmount(value) : value));
    const actualRows = answer.rows.map((row) => columns.map((column) => row[column]));
    assert.deepEqual(normalizeRows(actualRows), normalizeRows(rows), "Few-shot 示例的 SQL 结果不匹配：" + key);
    return { key, sql: answer.sql, columns, expectedRows: rows, actualRows };
  }));
  assert.deepEqual(evidence.map(({ key }) => key).sort(), Object.keys(answers).sort(), "Few-shot 示例与独立 SQL 要一一对应");
  return evidence;
}
