import assert from "node:assert/strict";
import { createAnalytics } from "../src/application/analytics.ts";
import { publishOutcome } from "../src/adapters/pi/host-events.ts";
import { createCubeAnalytics } from "../src/infrastructure/cube/analytics-data.ts";
import { catalogProfile } from "../src/infrastructure/cube/catalog-profile.ts";
import { readVerifiedCatalog } from "../src/infrastructure/cube/catalog.ts";
import { createLocalCubeClient } from "../src/infrastructure/cube/client.ts";
import { businessReader } from "./verification/mysql.ts";
import { caseDigest, loadDemoCases, referenceSql, referenceLowestRegionSql, scoreTurn, summarize } from "./evaluation/sales.mjs";
import { buildPromotion, verifyPromotion } from "./promote-failure-to-exemplar.mjs";

// The inputs below are hand-written tool calls. No model, exemplar lookup or judge.
const gross = "gross_revenue", net = "net_revenue";
const october = { month: "2026-10" };
const short = { start: "2026-10-13", endInclusive: "2026-10-31" };
const total = (metric, time = october, region = "east") => ({ mode: "new", metric, time, region });
const plan = time => app => app.runPlan({ kind: "lowest_region_products", metric: gross, time, limit: 5 });
const actions = {
  "demo-inclusive": [app => app.query(total(net, { start: "2026-10-01", endInclusive: "2026-11-01" }))],
  "demo-exclusive": [app => app.query(total(gross, { start: "2026-10-01", endExclusive: "2026-11-01" }))],
  "demo-monthly": [app => app.query({ ...total(gross, { start: "2026-10-01", endInclusive: "2026-11-30" }),
    groupBy: ["order_date"], granularity: "month", sort: { field: "order_date", direction: "asc" } })],
  "demo-top-four": [app => app.query({ ...total(gross, october, "south"), groupBy: ["product"],
    sort: { field: gross, direction: "desc" }, limit: 4 })],
  "demo-retain": [plan(october), app => app.query({ mode: "followup", time: short })],
  "demo-recompute": [plan(october), plan(short)],
  "demo-clarify": [app => app.ask(total(undefined), "metric"), app => app.query({ mode: "new" })],
  "demo-deny": [app => app.search("毛利润", "metric"), app => app.query(total(gross, october, "north"))],
};
const profile = catalogProfile("sales");
const catalog = await readVerifiedCatalog(profile.snapshotPath, profile.config, await createLocalCubeClient().meta());
function setup(regions, queries) {
  const identity = { subject: "interview-local", regions, accessTags: ["sales"] };
  const data = createCubeAnalytics(catalog, createLocalCubeClient(identity).load);
  return createAnalytics({ catalog: data.catalog, data, identity, accessTags: identity.accessTags,
    now: () => new Date("2026-11-30T12:00:00Z"), onQuery: q => queries.push(q) });
}

const demo = await loadDemoCases();
const db = businessReader();
const turns = [];
try {
  for (const item of demo) {
    const queries = [];
    const app = setup(item.regions, queries);
    for (const [i, { question, expect }] of item.turns.entries()) {
      queries.length = 0;
      app.beginTurn(question);
      const output = publishOutcome(await actions[item.id][i](app));
      const rows = expect.type === "result" ? (await db.query(referenceSql(item, expect)))[0] : undefined;
      const lowestRegion = expect.lowestRegion ? (await db.query(referenceLowestRegionSql(item, expect)))[0][0]?.region_id : undefined;
      const score = scoreTurn(expect, output, rows, { regions: item.regions, lowestRegion, queries });
      assert.ok(score.jointPassed, JSON.stringify({ id: item.id, output, score, queries, rows }));
      turns.push({ caseId: item.id, turn: i + 1, ...score, scope: output.scope, rows: output.rows, field: output.field,
        code: output.code, firstRegion: output.steps?.[0]?.region.id, firstValue: output.steps?.[0]?.value,
        steps: queries.map(q => ({ step: q.step, status: q.status, scope: q.scope, rowCount: q.rowCount })) });
    }
  }
  const queries = [];
  const app = setup(["east", "south"], queries);
  app.beginTurn("上季度先查销售额最低区域再查商品前五");
  assert.equal((await plan({ quarter: "last" })(app)).code, "NO_REGION_RESULT");
  assert.equal(queries.length, 1);
  assert.equal(queries[0].rowCount, 0);
  app.beginTurn("新问题，2026年10月华东折扣率是多少？");
  const discount = await app.query(total("discount_rate"));
  const [[amounts]] = await db.query("SELECT SUM(quantity*unit_price) gross, SUM(quantity*unit_price-discount_amount) net, "
    + "COUNT(*) items FROM sales.order_items WHERE order_id='demo-east-01'");
  assert.deepEqual([Number(amounts.gross), Number(amounts.net), amounts.items], [400, 395, 2]);
  assert.equal(Number(discount.rows[0].discount_rate).toFixed(2), "3.09");

  // Read-only live MySQL check of verifyPromotion using a synthetic reviewed single-turn example (never writes config).
  const syntheticSource = {
    id: "synthetic-live-inclusive", regions: ["east", "south"],
    turns: [{ question: "合成验证原始题", expect: { type: "result", metric: net, group: "total",
      start: "2026-10-01", endExclusive: "2026-11-02", region: "east" } }],
  };
  const syntheticRunId = "33333333-3333-4333-8333-333333333333";
  const syntheticDigest = caseDigest(syntheticSource);
  const syntheticReview = {
    caseId: syntheticSource.id, runId: syntheticRunId, digest: syntheticDigest, suite: "benchmark",
    reason: "只读对账验证", traceIds: ["44444444-4444-4444-8444-444444444444"],
  };
  const syntheticCases = {
    benchmark: [syntheticSource], regression: [], holdout: [],
    reviewed: [{ caseId: syntheticSource.id, runId: syntheticRunId, digest: syntheticDigest,
      reason: syntheticReview.reason, traceIds: syntheticReview.traceIds }],
  };
  const validCorrection = {
    reviewer: "interview-check", pattern: "filter",
    question: "华东2026年10月1日至11月1日含当天净收入合计",
    keywords: ["含当天", "净收入", "合计"],
    query: { mode: "new", metric: net, region: "east", time: { start: "2026-10-01", endInclusive: "2026-11-01" } },
    evidence: { columns: [net], rows: [["3021"]] },
  };
  const promotion = await buildPromotion(syntheticCases, [], syntheticReview, validCorrection);
  const verification = await verifyPromotion(promotion, db);
  const wrongPromotion = await buildPromotion(syntheticCases, [], syntheticReview, {
    ...validCorrection, evidence: { columns: [net], rows: [["1585"]] },
  });
  await assert.rejects(verifyPromotion(wrongPromotion, db), /SQL 结果不匹配/);

  // Separate controlled B4 boundary reconciliation (independent of the original 12 rounds).
  // Fixed identity ({east, south}), region (east), and metric; toggles only endInclusive vs endExclusive.
  const boundaryRegions = ["east", "south"];
  const boundaryQueries = [];
  const boundaryApp = setup(boundaryRegions, boundaryQueries);
  async function runBoundaryCheck(metric, mode, question, time, expectedEndExclusive, expectedAmount) {
    boundaryQueries.length = 0;
    boundaryApp.beginTurn(question);
    const output = publishOutcome(await boundaryApp.query(total(metric, time, "east")));
    const expect = { type: "result", metric, group: "total", start: time.start, endExclusive: expectedEndExclusive, region: "east" };
    const [mysqlRows] = await db.query(referenceSql({ regions: boundaryRegions }, expect));
    const score = scoreTurn(expect, output, mysqlRows, { regions: boundaryRegions, queries: boundaryQueries });
    assert.ok(score.jointPassed, JSON.stringify({ metric, mode, output, mysqlRows, score }));
    const cubeValue = Number(output.rows[0][metric]).toFixed(2);
    const mysqlValue = Number(mysqlRows[0][metric]).toFixed(2);
    assert.equal(cubeValue, expectedAmount);
    assert.equal(mysqlValue, expectedAmount);
    return {
      mode, question, inputTime: time, resolvedTime: output.scope.time,
      cubeValue, mysqlValue, jointPassed: score.jointPassed,
    };
  }
  const grossInclusive = await runBoundaryCheck(gross, "endInclusive",
    "华东2026年10月1日至11月1日（含11月1日）销售额总额",
    { start: "2026-10-01", endInclusive: "2026-11-01" }, "2026-11-02", "3085.00");
  const grossExclusive = await runBoundaryCheck(gross, "endExclusive",
    "华东2026年10月1日至11月1日（不含11月1日）销售额总额",
    { start: "2026-10-01", endExclusive: "2026-11-01" }, "2026-11-01", "1585.00");
  const netInclusive = await runBoundaryCheck(net, "endInclusive",
    "华东2026年10月1日至11月1日（含11月1日）净收入总额",
    { start: "2026-10-01", endInclusive: "2026-11-01" }, "2026-11-02", "3021.00");
  const netExclusive = await runBoundaryCheck(net, "endExclusive",
    "华东2026年10月1日至11月1日（不含11月1日）净收入总额",
    { start: "2026-10-01", endExclusive: "2026-11-01" }, "2026-11-01", "1536.00");
  const microsecondGross = await runBoundaryCheck(gross, "microsecond-oct31",
    "华东2026年10月31日销售额总额",
    { start: "2026-10-31", endExclusive: "2026-11-01" }, "2026-11-01", "45.00");
  const microsecondNet = await runBoundaryCheck(net, "microsecond-oct31",
    "华东2026年10月31日净收入总额",
    { start: "2026-10-31", endExclusive: "2026-11-01" }, "2026-11-01", "45.00");
  const [[nov1Order]] = await db.query(
    "SELECT o.order_id, DATE_FORMAT(CONVERT_TZ(o.order_date,'+00:00','+08:00'),'%Y-%m-%d %H:%i:%s.%f') AS shanghai_time, "
    + "CAST(SUM(i.quantity*i.unit_price) AS DECIMAL(38,2)) AS gross, "
    + "CAST(SUM(i.discount_amount) AS DECIMAL(38,2)) AS discount, "
    + "CAST(SUM(i.quantity*i.unit_price-i.discount_amount) AS DECIMAL(38,2)) AS net "
    + "FROM sales.orders o JOIN sales.order_items i ON i.order_id=o.order_id WHERE o.order_id='demo-east-05' GROUP BY o.order_id, o.order_date");
  const [[oct31Order]] = await db.query(
    "SELECT o.order_id, DATE_FORMAT(CONVERT_TZ(o.order_date,'+00:00','+08:00'),'%Y-%m-%d %H:%i:%s.%f') AS shanghai_time, "
    + "CAST(SUM(i.quantity*i.unit_price) AS DECIMAL(38,2)) AS gross, "
    + "CAST(SUM(i.quantity*i.unit_price-i.discount_amount) AS DECIMAL(38,2)) AS net "
    + "FROM sales.orders o JOIN sales.order_items i ON i.order_id=o.order_id WHERE o.order_id='demo-east-04' GROUP BY o.order_id, o.order_date");
  const grossDiff = (Number(grossInclusive.cubeValue) - Number(grossExclusive.cubeValue)).toFixed(2);
  const netDiff = (Number(netInclusive.cubeValue) - Number(netExclusive.cubeValue)).toFixed(2);
  assert.equal(grossDiff, "1500.00");
  assert.equal(netDiff, "1485.00");
  assert.deepEqual([nov1Order.gross, nov1Order.discount, nov1Order.net], ["1500.00", "15.00", "1485.00"]);
  assert.equal(oct31Order.shanghai_time, "2026-10-31 23:59:59.999500");
  assert.deepEqual([oct31Order.gross, oct31Order.net], ["45.00", "45.00"]);
  const boundaryReconciliation = {
    separateFromOriginal12Turns: true,
    identityRegions: boundaryRegions,
    region: "east",
    gross_revenue: { inclusive: grossInclusive, exclusive: grossExclusive, difference: grossDiff },
    net_revenue: { inclusive: netInclusive, exclusive: netExclusive, difference: netDiff },
    boundaryOrders: {
      nov1Order,
      oct31MicrosecondOrder: { ...oct31Order, cubeMysqlOct31Gross: microsecondGross.cubeValue, cubeMysqlOct31Net: microsecondNet.cubeValue },
    },
  };

  console.log(JSON.stringify({ mode: "scripted-cube-mysql", catalog: catalog.version, summary: summarize(turns),
    sampleOrder: amounts, discountRate: discount.rows[0].discount_rate, emptyPlanQueries: 1,
    boundaryReconciliation,
    promotionVerification: { id: promotion.example.id, verification, rejectedWrongAmount: true, configWritten: false },
    turns }, null, 2));
} finally { await db.end(); }
