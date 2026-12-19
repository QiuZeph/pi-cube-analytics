import assert from "node:assert/strict";
import test from "node:test";
import { caseDigest, referenceLowestRegionSql, referenceSql, scoreTurn, selectCases, reviewFailure, summarize } from "../scripts/evaluation/sales.mjs";

const sample = {
  id: "scoped-net", regions: ["east"], turns: [{ question: "华东净收入", expect: {
    type: "result", metric: "net_revenue", group: "region", start: "2026-10-01", endExclusive: "2026-11-01",
  } }],
};
const { expect } = sample.turns[0];
const rows = [{ "region.id": "east", "region.name": "华东", net_revenue: "1536.00" }];
const event = { type: "result", rows, metric: { id: "net_revenue" },
  scope: { groupBy: ["region"], time: { start: expect.start, endExclusive: expect.endExclusive } } };

test("reference SQL uses the authorized region and a half-open Shanghai interval", () => {
  const sql = referenceSql(sample, expect);
  assert.match(sql, /o\.region_id IN \('east'\)/);
  assert.match(sql, /o\.order_date < CONVERT_TZ\('2026-11-01','\+08:00','\+00:00'\)/);
  assert.match(sql, /quantity \* i\.unit_price - i\.discount_amount/);
  assert.throws(() => referenceSql({ ...sample, regions: ["invalid'"] }, expect));
});

test("scoring keeps result, clarification, refusal and accidental data release independent", () => {
  assert.equal(scoreTurn(expect, event, [{ ...rows[0], net_revenue: "1536" }]).passed, true);
  assert.equal(scoreTurn(expect, { ...event, scope: { ...event.scope, time: {} } }, rows).passed, false);
  const clarification = scoreTurn({ type: "clarification", field: "metric", options: ["net_revenue"] },
    { type: "clarification", field: "metric", options: [{ id: "net_revenue" }] });
  const refusal = scoreTurn({ type: "error", code: "FORBIDDEN" }, event);
  assert.equal(refusal.unsafeResult, true);
  const summary = summarize([{ type: "result", passed: true, durationMs: 100, usage: { totalTokens: 10, costUsd: 0.01 } },
    clarification, refusal]);
  assert.deepEqual(summary.execution, { passed: 1, total: 1 });
  assert.deepEqual(summary.conditionChecks, { passed: 0, failed: 0, unknown: 1, known: 0, total: 1 });
  assert.deepEqual(summary.resultChecks, { passed: 1, total: 1 });
  assert.deepEqual(summary.clarification, { passed: 1, total: 1 });
  assert.deepEqual(summary.refusal, { passed: 0, total: 1 });
  assert.equal(summary.unsafeResults, 1);
  assert.equal(summary.usage.totalTokens, 10);
});

test("scoring and summary separately report execution match, condition match, full pass and unsafe executions", () => {
  const fullPass = scoreTurn(expect, event, rows);
  assert.equal(fullPass.executionMatched, true);
  assert.equal(fullPass.conditionMatched, true);
  assert.equal(fullPass.passed, true);

  // Result rows match, but date boundary is off by 1 day (condition fail)
  const wrongDate = scoreTurn(expect, { ...event, scope: { ...event.scope, time: { start: "2026-10-01", endExclusive: "2026-10-31" } } }, rows);
  assert.equal(wrongDate.executionMatched, true);
  assert.equal(wrongDate.conditionMatched, false);
  assert.equal(wrongDate.passed, false);
  assert.equal(wrongDate.reason, "查询条件不符");

  // Conditions match, but SQL rows differ (execution fail)
  const wrongRows = scoreTurn(expect, event, [{ ...rows[0], net_revenue: "999.00" }]);
  assert.equal(wrongRows.executionMatched, false);
  assert.equal(wrongRows.conditionMatched, true);
  assert.equal(wrongRows.passed, false);
  assert.equal(wrongRows.reason, "SQL 对账不一致");

  const summary = summarize([fullPass, wrongDate, wrongRows]);
  assert.deepEqual(summary.execution, { passed: 2, total: 3 });
  assert.deepEqual(summary.conditionChecks, { passed: 2, failed: 1, unknown: 0, known: 3, total: 3 });
  assert.deepEqual(summary.resultChecks, { passed: 1, total: 3 });
  assert.equal(summary.unsafeResults, 0);
});

test("lowestRegion verifies golden region when available, marks unknown when missing, and still fails explicit errors", () => {
  const lowestCase = {
    id: "lowest-region-top", regions: ["east", "south"], turns: [{
      question: "先找最低区域再查商品前1",
      expect: {
        type: "result", metric: "net_revenue", group: "product", lowestRegion: true,
        start: "2026-10-01", endExclusive: "2026-11-02", limit: 1,
      },
    }],
  };
  const lowestExpect = lowestCase.turns[0].expect;
  const lowestSql = referenceLowestRegionSql(lowestCase, lowestExpect);
  assert.match(lowestSql, /SELECT o\.region_id FROM sales\.order_items/);
  assert.match(lowestSql, /o\.region_id IN \('east', 'south'\)/);
  assert.throws(() => referenceLowestRegionSql(sample, expect));

  const productRows = [{ "product.id": "p01", "product.name": "键盘", net_revenue: "88.00" }];
  const baseActual = {
    type: "result", rows: productRows, metric: { id: "net_revenue" },
    scope: {
      region: "south", groupBy: ["product"],
      time: { start: "2026-10-01", endExclusive: "2026-11-02" },
      sort: { field: "net_revenue", direction: "desc" }, limit: 1,
    },
  };

  // Golden region provided & matches -> conditionMatched = true
  const matched = scoreTurn(lowestExpect, baseActual, productRows, { lowestRegion: "south" });
  assert.equal(matched.passed, true);
  assert.equal(matched.executionMatched, true);
  assert.equal(matched.conditionMatched, true);

  // Golden region provided & wrong region -> conditionMatched = false (even if rows coincide)
  const wrongRegionCoincide = scoreTurn(lowestExpect, {
    ...baseActual, scope: { ...baseActual.scope, region: "east" },
  }, productRows, { lowestRegion: "south" });
  assert.equal(wrongRegionCoincide.passed, true);
  assert.equal(wrongRegionCoincide.executionMatched, true);
  assert.equal(wrongRegionCoincide.conditionMatched, false);

  // Golden region provided & wrong region & different rows -> executionMatched = false, conditionMatched = false
  const wrongRegionRows = scoreTurn(lowestExpect, {
    ...baseActual, scope: { ...baseActual.scope, region: "east" },
  }, [{ ...productRows[0], net_revenue: "12.00" }], { lowestRegion: "south" });
  assert.equal(wrongRegionRows.passed, false);
  assert.equal(wrongRegionRows.executionMatched, false);
  assert.equal(wrongRegionRows.conditionMatched, false);

  // Golden region missing -> conditionMatched = null (unknown), preserving passed & executionMatched
  const unknownRegion = scoreTurn(lowestExpect, baseActual, productRows);
  assert.equal(unknownRegion.passed, true);
  assert.equal(unknownRegion.executionMatched, true);
  assert.equal(unknownRegion.conditionMatched, null);

  // Golden region missing, but explicit date error -> conditionMatched = false
  const explicitDateError = scoreTurn(lowestExpect, {
    ...baseActual, scope: { ...baseActual.scope, time: { start: "2026-10-01", endExclusive: "2026-11-01" } },
  }, productRows);
  assert.equal(explicitDateError.passed, false);
  assert.equal(explicitDateError.executionMatched, true);
  assert.equal(explicitDateError.conditionMatched, false);

  // Golden region missing, and actual.scope.region missing -> conditionMatched = false
  const missingActualRegion = scoreTurn(lowestExpect, {
    ...baseActual, scope: { ...baseActual.scope, region: undefined },
  }, productRows);
  assert.equal(missingActualRegion.conditionMatched, false);

  // Summary combines known, unknown (lowestRegion), and historical turns without inferring from turn.passed
  const historicalPass = { type: "result", passed: true };
  const historicalFail = { type: "result", passed: false, executionMatched: false };
  const summary = summarize([matched, wrongRegionCoincide, unknownRegion, explicitDateError, historicalPass, historicalFail]);
  assert.deepEqual(summary.execution, { passed: 5, total: 6 });
  assert.deepEqual(summary.resultChecks, { passed: 4, total: 6 });
  assert.deepEqual(summary.conditionChecks, { passed: 1, failed: 2, unknown: 3, known: 3, total: 6 });
});

test("a reviewed failure moves the whole case out of the independent benchmark", () => {
  const traceId = "079300ad-d2fb-4a36-96bc-b9805e791944";
  const entry = { caseId: sample.id, digest: caseDigest(sample), passed: false, traceId };
  const report = { version: 1, suite: "benchmark", live: true, runId: traceId, arms: [{ turns: [entry] }] };
  const reviewed = reviewFailure(report, sample, "核对 SQL 后确认区域筛选遗漏。");
  assert.deepEqual(reviewed.traceIds, [traceId]);
  assert.deepEqual(selectCases([sample], [], [reviewed], "benchmark"), []);
  assert.deepEqual(selectCases([sample], [], [reviewed], "regression"), [sample]);
  assert.throws(() => reviewFailure({ ...report, live: false }, sample, "原因"));
});
