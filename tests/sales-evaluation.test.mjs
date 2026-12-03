import assert from "node:assert/strict";
import test from "node:test";
import { caseDigest, referenceSql, scoreTurn, selectCases, reviewFailure, summarize } from "../scripts/evaluation/sales.mjs";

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
  assert.deepEqual(summary.clarification, { passed: 1, total: 1 });
  assert.deepEqual(summary.refusal, { passed: 0, total: 1 });
  assert.equal(summary.usage.totalTokens, 10);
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
