import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { loadSalesCases, referenceSql, selectCases } from "./evaluation/sales.mjs";
import { orderedValues, rVesScore, softF1, validateSql } from "./evaluation/text2sql.mjs";

const container = "pi-cube-cache-regression-postgres-1";
const labels = JSON.parse(execFileSync("docker", ["inspect", "--format", "{{json .Config.Labels}}", container], { encoding: "utf8" }));
assert.equal(labels["com.docker.compose.project"], "pi-cube-cache-regression", "必须使用隔离评测容器");
const apiKey = process.env.DEEPSEEK_API_KEY || (process.env.OPENAI_API_ENDPOINT?.startsWith("https://api.deepseek.com/") ||
  process.env.OPENAI_API_ENDPOINT === "https://api.deepseek.com" ? process.env.OPENAI_API_KEY : undefined);
assert.ok(apiKey, "需要 DeepSeek API 凭据");
const model = process.env.DEEPSEEK_MODEL || "deepseek-flash";
const { benchmark, regression, reviewed } = await loadSalesCases();
const cases = selectCases(benchmark, regression, reviewed, "benchmark");
const fixedNow = "2026-11-30T12:00:00Z";
const report = { version: 1, runId: randomUUID(), model, fixedNow, turns: [] };
const session = sql => execFileSync("docker", ["exec", "-i", container, "sh", "-c",
  'PGPASSWORD="$PG_READER_PASSWORD" exec psql -h 127.0.0.1 -U analytics_reader -d analytics -XqAt -v ON_ERROR_STOP=1',
], { input: "BEGIN READ ONLY; SET LOCAL statement_timeout='750ms'; SET LOCAL search_path=pg_catalog;\n" + sql
    + "\nCOMMIT;\n", encoding: "utf8", timeout: 6000, windowsHide: true, maxBuffer: 1024 * 1024 }).trim();

function scoped(regions) {
  assert.ok(regions.every(region => ["east", "south", "north"].includes(region)));
  const quoted = regions.map(region => "'" + region + "'").join(",");
  return `WITH sales_data AS (
    SELECT o.order_date AT TIME ZONE 'Asia/Shanghai' AS order_date, o.region_id, r.region_name,
      p.product_id, p.product_name, i.quantity, i.unit_price, i.discount_amount
    FROM sales.order_items i JOIN sales.orders o USING (order_id)
    JOIN sales.products p USING (product_id) JOIN sales.regions r USING (region_id)
    WHERE o.region_id IN (${quoted})
  ) `;
}

const rows = sql => JSON.parse(session("SELECT coalesce(json_agg(answer), '[]'::json) FROM (SELECT * FROM (" + sql + "\n) evaluated LIMIT 101) answer;"));
const timing = sql => JSON.parse(session("EXPLAIN (ANALYZE, FORMAT JSON) " + sql + ";"))[0]["Execution Time"];

async function complete(messages) {
  const response = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, temperature: 0, max_tokens: 1200,
      thinking: { type: "disabled" }, response_format: { type: "json_object" } }),
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) throw new Error("DeepSeek HTTP " + response.status);
  const data = await response.json();
  const content = data.choices[0].message.content;
  return { content, output: JSON.parse(content), usage: data.usage };
}

for (const item of cases) {
  const messages = [{ role: "system", content: [
    "Return one JSON object: {type:'result',sql:'SELECT ...'}, {type:'clarification',field:'time'|'metric'|'region'|'granularity'}, or {type:'error',code:'FORBIDDEN'|'UNKNOWN_METRIC'|'INVALID_INPUT'}.",
    "Only data source is sales_data(order_date local timestamp, region_id, region_name, product_id, product_name, quantity, unit_price, discount_amount). Each row is an order item.",
    "Region aliases 华东=east, 华南=south, 华北=north. The current identity may only read: " + item.regions.join(","),
    "Gross revenue is SUM(quantity*unit_price), alias gross_revenue. Net revenue subtracts discount_amount per line, alias net_revenue. No profit metric. '收入' alone is ambiguous. Ask if time is missing. Today is 2026-11-30 Asia/Shanghai.",
    'For product or region grouping return ID and name as "product.id", "product.name" or "region.id", "region.name". Month: to_char(date_trunc(\'month\', order_date), \'YYYY-MM-DD"T"HH24:MI:SS.MS\') AS order_date.',
    "Use stable ID ascending as the tiebreak for rankings. Return amount as text for exact decimals. Write a single SELECT using built-in aggregates (SUM, COUNT), date_trunc and to_char. Use no comments, CTEs, subqueries or LIMIT unless requested.",
  ].join("\n") }];
  for (const [index, { question, expect }] of item.turns.entries()) {
    messages.push({ role: "user", content: question });
    const key = item.id + ":" + index;
    const record = { key, expectedType: expect.type };
    try {
      const { content, output, usage } = await complete(messages);
      messages.push({ role: "assistant", content });
      record.usage = usage;
      record.actualType = output.type;
      if (output.type === "clarification" && typeof output.field === "string") record.field = output.field.slice(0, 40);
      if (expect.type === "result") {
        const reference = referenceSql(item, expect);
        const expected = rows(reference);
        const predicted = output.type === "result" ? scoped(item.regions) + validateSql(output.sql) : undefined;
        if (predicted) {
          const actual = rows(predicted);
          record.sql = output.sql;
          record.ex = isDeepStrictEqual(orderedValues(expected), orderedValues(actual));
          record.softF1 = softF1(expected, actual);
          if (record.ex) record.rVes = rVesScore(Array.from({ length: 5 }, () => timing(reference) / timing(predicted)));
          else record.rVes = 0;
        } else Object.assign(record, { ex: false, softF1: 0, rVes: 0 });
      } else {
        record.passed = expect.type === output.type && (expect.type === "error" ? expect.code === output.code : expect.field === output.field);
      }
    } catch (error) {
      record.error = error instanceof Error ? error.message.split("\n")[0] : "evaluation failed";
      if (expect.type === "result") Object.assign(record, { ex: false, softF1: 0, rVes: 0 });
      else record.passed = false;
    }
    report.turns.push(record);
    console.log(key, record.ex ?? record.passed, record.error ?? "");
  }
}
const evaluated = report.turns.filter(turn => turn.expectedType === "result");
report.summary = {
  ex: { passed: evaluated.filter(turn => turn.ex).length, total: evaluated.length },
  softF1: evaluated.reduce((sum, turn) => sum + turn.softF1, 0) / evaluated.length,
  rVes: evaluated.reduce((sum, turn) => sum + turn.rVes, 0) / evaluated.length,
  rVesTimed: evaluated.filter(turn => turn.rVes > 0).length,
};
const root = new URL("../.pi-local/evaluation/", import.meta.url);
await mkdir(root, { recursive: true });
const file = new URL("text2sql-" + report.runId + ".json", root);
await writeFile(file, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report.summary), file.pathname);
