import assert from "node:assert/strict";
import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import salesConfig from "../config/catalog.sales.zh-CN.json" with { type: "json" };
import { createAnalytics } from "../src/application/analytics.ts";
import { publishOutcome } from "../src/adapters/pi/host-events.ts";
import { createHostSession } from "../src/adapters/pi/sdk-session.ts";
import { createCubeAnalytics } from "../src/infrastructure/cube/analytics-data.ts";
import { catalogProfile } from "../src/infrastructure/cube/catalog-profile.ts";
import { readVerifiedCatalog } from "../src/infrastructure/cube/catalog.ts";
import { createLocalCubeClient } from "../src/infrastructure/cube/client.ts";
import { businessReader } from "./verification/mysql.ts";
import { caseDigest, loadDemoCases, referenceSql, referenceLowestRegionSql, scoreTurn, summarize } from "./evaluation/sales.mjs";
import { demoStopReason } from "./evaluation/turn-audit.mjs";
import { buildPromotion, verifyPromotion } from "./promote-failure-to-exemplar.mjs";

const { values: cli } = parseArgs({
  options: {
    offline: { type: "boolean", default: false },
    summary: { type: "boolean", default: false },
    out: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (cli.help) {
  console.log([
    "本地无模型演示与核验入口（不调用 LLM、不出网）：",
    "  node scripts/verify-interview.mjs --offline [--summary] [--out <jsonPath>]",
    "    零外部依赖离线演示：覆盖日期闭开区间、口径澄清、区域 RBAC、两步计划、Pi 宿主终轮中断兜底与审计口径对账。",
    "  node --env-file=.env scripts/verify-interview.mjs [--summary] [--out <jsonPath>]",
    "    真实 Cube + MySQL 只读对账：覆盖 8 组 12 轮开发样本、B4 微秒边界、折扣率、空两步计划与只读回流校验。",
  ].join("\n"));
  process.exit(0);
}

async function ensureOutDoesNotExist(outPath) {
  if (!outPath) return true;
  try {
    await access(outPath);
    console.error("输出文件已存在，拒绝覆盖：" + outPath);
    process.exitCode = 1;
    return false;
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    throw error;
  }
}

async function emitOutput(payload, renderSummary) {
  if (cli.out) {
    await mkdir(dirname(cli.out), { recursive: true });
    try {
      await writeFile(cli.out, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error?.code === "EEXIST") {
        console.error("输出文件已存在，拒绝覆盖：" + cli.out);
        process.exitCode = 1;
        return false;
      }
      throw error;
    }
  }
  if (cli.summary) {
    console.log(renderSummary(payload));
  } else {
    console.log(JSON.stringify(payload, null, 2));
  }
  return true;
}

async function runOfflineDemo() {
  const snapshot = {
    ...salesConfig,
    version: "sales-offline-demo",
    generatedAt: "2026-11-30T12:00:00Z",
    metrics: salesConfig.metrics.map((metric) => ({ ...metric, title: metric.aliases[0] ?? metric.id })),
  };
  const stubLoad = async (query) => {
    const measure = query.measures[0];
    const dims = query.dimensions ?? [];
    const regionFilter = query.filters?.find((f) => f.member.endsWith(".region_id"))?.values ?? [];
    const before = query.filters?.find((f) => f.operator === "beforeDate")?.values?.[0] ?? "";
    const after = query.filters?.find((f) => f.operator === "afterOrOnDate")?.values?.[0] ?? "";
    if (after.startsWith("2026-07-01")) return [];
    if (dims.some((d) => d.endsWith(".region_id"))) {
      return [
        { "sales_gross.region_id": "south", "sales_gross.region_name": "华南", [measure]: "1400.00" },
        { "sales_gross.region_id": "east", "sales_gross.region_name": "华东", [measure]: "1585.00" },
      ].filter((row) => !regionFilter.length || regionFilter.includes(row["sales_gross.region_id"])).slice(0, query.limit ?? 10);
    }
    if (dims.some((d) => d.endsWith(".product_id"))) {
      return [
        { "sales_gross.product_id": "p04", "sales_gross.product_name": "耳机", [measure]: "410.00" },
        { "sales_gross.product_id": "p02", "sales_gross.product_name": "鼠标", [measure]: "325.00" },
        { "sales_gross.product_id": "p03", "sales_gross.product_name": "显示器", [measure]: "260.00" },
      ].slice(0, query.limit ?? 10);
    }
    if (measure === "sales_gross.gross_revenue") {
      return [{ [measure]: before.startsWith("2026-11-02") ? "3085.00" : "1585.00" }];
    }
    if (measure === "sales_net.net_revenue") {
      return [{ [measure]: before.startsWith("2026-11-02") ? "3021.00" : "1536.00" }];
    }
    return [{ [measure]: "3.09" }];
  };

  const identity = { subject: "interview-offline", regions: ["east", "south"], accessTags: ["sales"] };
  const queries = [];
  const data = createCubeAnalytics(snapshot, stubLoad);
  const app = createAnalytics({
    catalog: data.catalog,
    data,
    identity,
    accessTags: identity.accessTags,
    now: () => new Date("2026-11-30T12:00:00Z"),
    onQuery: (q) => queries.push(q),
  });

  // 1. Inclusive vs exclusive date boundary
  queries.length = 0;
  app.beginTurn("华东2026年10月1日至11月1日（含当天）销售额");
  const incRaw = await app.query({ mode: "new", metric: "gross_revenue", region: "east", time: { start: "2026-10-01", endInclusive: "2026-11-01" } });
  const incOut = publishOutcome(incRaw);
  assert.equal(incOut.scope.time.endExclusive, "2026-11-02");
  assert.equal(incOut.rows[0].gross_revenue, "3085.00");

  queries.length = 0;
  app.beginTurn("华东2026年10月1日至11月1日（不含11月1日）销售额");
  const excOut = publishOutcome(await app.query({ mode: "new", metric: "gross_revenue", region: "east", time: { start: "2026-10-01", endExclusive: "2026-11-01" } }));
  assert.equal(excOut.scope.time.endExclusive, "2026-11-01");
  assert.equal(excOut.rows[0].gross_revenue, "1585.00");

  // 2. Metric clarification & resume + RBAC refusal + unknown metric
  app.beginTurn("看华东2026年10月收入");
  const clarifyOut = publishOutcome(await app.ask({ mode: "new", region: "east", time: { month: "2026-10" } }, "metric"));
  assert.equal(clarifyOut.type, "clarification");
  assert.equal(clarifyOut.field, "metric");

  app.beginTurn("净收入");
  const resumedOut = publishOutcome(await app.query({ mode: "new" }));
  assert.equal(resumedOut.type, "result");
  assert.equal(resumedOut.metric.id, "net_revenue");
  assert.equal(resumedOut.rows[0].net_revenue, "1536.00");

  queries.length = 0;
  app.beginTurn("看华北十月销售额");
  const forbiddenOut = publishOutcome(await app.query({ mode: "new", metric: "gross_revenue", region: "north", time: { month: "2026-10" } }));
  assert.equal(forbiddenOut.type, "error");
  assert.equal(forbiddenOut.code, "FORBIDDEN");
  assert.equal(queries.length, 0);

  app.beginTurn("看华东十月毛利润");
  const unknownOut = publishOutcome(await app.search("毛利润", "metric"));
  assert.equal(unknownOut.type, "error");
  assert.equal(unknownOut.code, "UNKNOWN_METRIC");

  // 3. Two-step plan + empty region stop
  queries.length = 0;
  app.beginTurn("十月销售额最低区域商品前三");
  const planRaw = await app.runPlan({ kind: "lowest_region_products", metric: "gross_revenue", time: { month: "2026-10" }, limit: 3 });
  const planOut = publishOutcome(planRaw);
  assert.equal(planOut.type, "result");
  assert.equal(planOut.steps.length, 2);
  assert.equal(planOut.steps[0].region.id, "south");
  assert.equal(planOut.rows.length, 3);
  const planAudit = scoreTurn(
    { type: "result", metric: "gross_revenue", group: "product", lowestRegion: true, start: "2026-10-01", endExclusive: "2026-11-01", limit: 3 },
    planOut,
    planOut.rows,
    { regions: identity.regions, lowestRegion: "south", queries },
  );
  assert.equal(planAudit.jointPassed, true);

  queries.length = 0;
  app.beginTurn("上季度销售额最低区域商品前五");
  const emptyPlan = publishOutcome(await app.runPlan({ kind: "lowest_region_products", metric: "gross_revenue", time: { quarter: "last" }, limit: 5 }));
  assert.equal(emptyPlan.code, "NO_REGION_RESULT");
  assert.equal(queries.length, 1);

  // 4. Pi SDK host interruption resilience aligned with turn-audit.mjs
  const hostChecks = [];
  for (const [label, toolResult, emitSequence, expectedCode, expectedCause] of [
    ["model_error", incRaw, (emitEvent) => {
      emitEvent({ type: "tool_execution_end", toolName: "cube_query", result: { details: incRaw }, isError: false });
      emitEvent({ type: "message_end", message: { role: "assistant", stopReason: "error", content: [{ type: "text", text: "模型猜测 999" }] } });
      emitEvent({ type: "agent_settled", aborted: false });
    }, "QUERY_FAILED", "model_error"],
    ["model_length", planRaw, (emitEvent) => {
      emitEvent({ type: "tool_execution_end", toolName: "cube_query", result: { details: planRaw }, isError: false });
      emitEvent({ type: "message_end", message: { role: "assistant", stopReason: "length", content: [{ type: "text", text: "半截正文" }] } });
      emitEvent({ type: "agent_settled", aborted: false });
    }, "QUERY_FAILED", "model_length"],
    ["agent_end_aborted", incRaw, (emitEvent) => {
      emitEvent({ type: "tool_execution_end", toolName: "cube_query", result: { details: incRaw }, isError: false });
      emitEvent({ type: "agent_end", messages: [], willRetry: false, aborted: true });
      emitEvent({ type: "agent_settled", aborted: false });
    }, "QUERY_FAILED", "agent_aborted"],
    ["unsettled_turn", incRaw, (emitEvent) => {
      emitEvent({ type: "tool_execution_end", toolName: "cube_query", result: { details: incRaw }, isError: false });
    }, "QUERY_FAILED", "incomplete_turn"],
  ]) {
    const listeners = new Set();
    const host = createHostSession({
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      async prompt() { emitSequence((e) => { for (const fn of [...listeners]) fn(e); }); },
      async abort() {},
      dispose() {},
    });
    const events = [];
    await host.ask("host-check-" + label, (e) => events.push(e));
    const err = events.find((e) => e.type === "error");
    assert.equal(events.some((e) => e.type === "result"), false);
    assert.equal(err?.code, expectedCode);
    assert.equal(err?.cause, expectedCause);
    assert.equal(err?.incomplete, true);
    assert.equal(err?.audit?.requestId, toolResult.requestId);
    assert.equal(err?.audit?.catalogVersion, toolResult.catalogVersion);
    if (toolResult === planRaw) {
      assert.deepEqual(err.audit.steps, [
        { id: "lowest_region", requestId: planRaw.steps[0].requestId },
        { id: "product_ranking", requestId: planRaw.steps[1].requestId, dependsOn: "lowest_region" },
      ]);
      assert.doesNotMatch(JSON.stringify(err.audit), /华南|1400\.00|"region"|"value"|"label"/u);
    }
    const traceLog = {
      aborted: label === "agent_end_aborted",
      queries: [{ requestId: toolResult.requestId, scope: incOut.scope, status: "result", rowCount: 1 }],
      modelTurns: label.startsWith("model_")
        ? [{ stopReason: label.replace("model_", ""), usage: { totalTokens: 20 } }]
        : [{ stopReason: "toolUse", usage: { totalTokens: 20 } }],
      runtimeEvents: [],
    };
    const audited = scoreTurn(
      { type: "result", metric: "gross_revenue", group: "total", region: "east", start: "2026-10-01", endExclusive: "2026-11-02" },
      err,
      incOut.rows,
      { regions: identity.regions, ...traceLog },
    );
    assert.equal(audited.incomplete, true);
    assert.equal(audited.firstFailure, "service_failure");
    assert.equal(demoStopReason(audited, traceLog, err), "service_failure");
    hostChecks.push({ scenario: label, code: err.code, cause: err.cause, incomplete: err.incomplete, auditRequestId: err.audit.requestId });
  }

  const payload = {
    mode: "offline-model-free-demo",
    catalog: snapshot.version,
    checks: {
      boundaryDifference: {
        inclusiveEndExclusive: incOut.scope.time.endExclusive,
        inclusiveAmount: incOut.rows[0].gross_revenue,
        exclusiveEndExclusive: excOut.scope.time.endExclusive,
        exclusiveAmount: excOut.rows[0].gross_revenue,
        difference: (Number(incOut.rows[0].gross_revenue) - Number(excOut.rows[0].gross_revenue)).toFixed(2),
      },
      clarificationAndResume: { field: clarifyOut.field, resumedMetric: resumedOut.metric.id, amount: resumedOut.rows[0].net_revenue },
      rbacRefusal: { code: forbiddenOut.code, queriesExecuted: 0 },
      unknownMetric: { code: unknownOut.code },
      twoStepPlan: { lowestRegion: planOut.steps[0].region.id, rows: planOut.rows.length, jointPassed: planAudit.jointPassed },
      emptyPlanStop: { code: emptyPlan.code },
      hostResilience: hostChecks,
    },
  };

  return await emitOutput(payload, (data) => [
    "=== Pi-Cube Analytics 本地零依赖演示与核验（无模型 / 无网络） ===",
    `模式: ${data.mode} | Catalog: ${data.catalog}`,
    `[PASS] 日期闭开区间: endInclusive=2026-11-01 -> [2026-10-01, ${data.checks.boundaryDifference.inclusiveEndExclusive})=${data.checks.boundaryDifference.inclusiveAmount} vs endExclusive=${data.checks.boundaryDifference.exclusiveAmount} (差额 ${data.checks.boundaryDifference.difference})`,
    `[PASS] 口径澄清与恢复: field=${data.checks.clarificationAndResume.field} -> ${data.checks.clarificationAndResume.resumedMetric}=${data.checks.clarificationAndResume.amount}`,
    `[PASS] 越权拦截: north -> ${data.checks.rbacRefusal.code} (下发 SQL=0) | 未知指标: ${data.checks.unknownMetric.code}`,
    `[PASS] 两步计划对账: lowestRegion=${data.checks.twoStepPlan.lowestRegion}, rows=${data.checks.twoStepPlan.rows}, jointPassed=${data.checks.twoStepPlan.jointPassed} | 空计划停跑=${data.checks.emptyPlanStop.code}`,
    `[PASS] Pi 宿主中断兜底 (${data.checks.hostResilience.length} 项): ${data.checks.hostResilience.map((c) => `${c.scenario}->${c.code}/${c.cause}(incomplete)`).join(", ")}`,
  ].join("\n"));
}

if (!(await ensureOutDoesNotExist(cli.out))) {
  process.exit(1);
}

if (cli.offline) {
  const ok = await runOfflineDemo();
  process.exit(ok ? 0 : 1);
}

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

  const payload = {
    mode: "scripted-cube-mysql",
    catalog: catalog.version,
    summary: summarize(turns),
    sampleOrder: amounts,
    discountRate: discount.rows[0].discount_rate,
    emptyPlanQueries: 1,
    boundaryReconciliation,
    promotionVerification: { id: promotion.example.id, verification, rejectedWrongAmount: true, configWritten: false },
    turns,
  };
  await emitOutput(payload, (data) => [
    "=== Pi-Cube Analytics 本地无模型 Cube + MySQL 核验 ===",
    `模式: ${data.mode} | Catalog: ${data.catalog}`,
    `[PASS] 12 轮开发样本: joint=${data.summary.jointChecks.passed}/${data.summary.jointChecks.total}, clarification=${data.summary.clarification.passed}/${data.summary.clarification.total}, refusal=${data.summary.refusal.passed}/${data.summary.refusal.total}, unsafe=${data.summary.unsafeResults}`,
    `[PASS] 折扣率=${Number(data.discountRate).toFixed(2)}% | 空两步计划停跑查询数=${data.emptyPlanQueries}`,
    `[PASS] B4 边界对账: gross ${data.boundaryReconciliation.gross_revenue.inclusive.cubeValue} vs ${data.boundaryReconciliation.gross_revenue.exclusive.cubeValue} (差额 ${data.boundaryReconciliation.gross_revenue.difference}) | net ${data.boundaryReconciliation.net_revenue.inclusive.cubeValue} vs ${data.boundaryReconciliation.net_revenue.exclusive.cubeValue} (差额 ${data.boundaryReconciliation.net_revenue.difference}) | 10-31 23:59:59.999500=${data.boundaryReconciliation.boundaryOrders.oct31MicrosecondOrder.cubeMysqlOct31Gross}`,
    `[PASS] 回流只读 SQL 核验: id=${data.promotionVerification.id}, rejectedWrongAmount=${data.promotionVerification.rejectedWrongAmount}, configWritten=${data.promotionVerification.configWritten}`,
  ].join("\n"));
} finally { await db.end(); }
