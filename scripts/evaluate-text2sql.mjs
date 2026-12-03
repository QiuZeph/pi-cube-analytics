import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { loadSalesCases, referenceSql, selectCases } from "./evaluation/sales.mjs";
import { orderedValues, rVesScore, softF1, validateSql } from "./evaluation/text2sql.mjs";

import { explainAnalyze, withSalesFixture } from "./evaluation/mysql-fixture.mjs";

const apiKey = process.env.DEEPSEEK_API_KEY || (process.env.OPENAI_API_ENDPOINT?.startsWith("https://api.deepseek.com/") ||
  process.env.OPENAI_API_ENDPOINT === "https://api.deepseek.com" ? process.env.OPENAI_API_KEY : undefined);
assert.ok(apiKey, "需要 DeepSeek API 凭据");
const model = process.env.DEEPSEEK_MODEL || "deepseek-flash";
const { benchmark, regression, reviewed } = await loadSalesCases();
const cases = selectCases(benchmark, regression, reviewed, "benchmark");
const fixedNow = "2026-11-30T12:00:00Z";
const report = { version: 2, engine: "mysql", runId: randomUUID(), model, fixedNow, turns: [] };
function scoped(regions) {
  assert.ok(regions.every(region => ["east", "south", "north"].includes(region)));
  const quoted = regions.map(region => "'" + region + "'").join(",");
  return `WITH sales_data AS (
    SELECT CONVERT_TZ(o.order_date, '+00:00', '+08:00') AS order_date, o.region_id, r.region_name,
      p.product_id, p.product_name, i.quantity, i.unit_price, i.discount_amount
    FROM sales.order_items i JOIN sales.orders o USING (order_id)
    JOIN sales.products p USING (product_id) JOIN sales.regions r USING (region_id)
    WHERE o.region_id IN (${quoted})
  ) `;
}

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

await withSalesFixture(async db => {
  for (const item of cases) {
    const messages = [{ role: "system", content: [
      "Return one JSON object: {type:'result',sql:'SELECT ...'}, {type:'clarification',field:'time'|'metric'|'region'|'granularity'}, or {type:'error',code:'FORBIDDEN'|'UNKNOWN_METRIC'|'INVALID_INPUT'}.",
      "Only data source is sales_data(order_date local timestamp, region_id, region_name, product_id, product_name, quantity, unit_price, discount_amount). Each row is an order item.",
      "Filter regions with region_id. Its values are east (华东), south (华南), and north (华北). region_name is the display label for grouping. The current identity may only read: " + item.regions.join(","),
      "Gross revenue is SUM(quantity*unit_price), alias gross_revenue. Net revenue subtracts discount_amount per line, alias net_revenue. No profit metric. If time is missing, ask for time before resolving an ambiguous metric. '收入' alone is ambiguous. Today is 2026-11-30 Asia/Shanghai.",
      "Write MySQL 8.4 SQL and use backticks for aliases containing a dot.",
      "Return only the requested metric plus its grouping columns. For product grouping use product_id AS `product.id`, product_name AS `product.name`. For region grouping use region_id AS `region.id`, region_name AS `region.name`. Month: DATE_FORMAT(order_date, '%Y-%m-01T00:00:00.000') AS order_date.",
      "Use stable ID ascending as the tiebreak for rankings. Return exact decimal amounts. Write a single SELECT using built-in aggregates and DATE_FORMAT. Use no comments, CTEs, subqueries or LIMIT unless requested.",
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
          const [expected] = await db.query(reference);
          const predicted = output.type === "result" ? scoped(item.regions) + validateSql(output.sql) : undefined;
          if (predicted) {
            const [actual] = await db.query(predicted);
            record.sql = output.sql;
            record.ex = isDeepStrictEqual(orderedValues(expected), orderedValues(actual));
            record.softF1 = softF1(expected, actual);
            record.rVes = 0;
            if (record.ex) {
              const ratios = [];
              for (let sample = 0; sample < 5; sample++) {
                const gold = await explainAnalyze(db, reference);
                const candidate = await explainAnalyze(db, predicted);
                ratios.push(gold.executionMs / candidate.executionMs);
              }
              record.rVes = rVesScore(ratios);
            }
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
});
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
