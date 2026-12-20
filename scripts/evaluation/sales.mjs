import { auditTurn, auditSummary } from "./turn-audit.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { exactAmount, discountRate } from "../verification/stage3-mysql.mjs";

const region = z.enum(["east", "north", "south"]);
const date = z.iso.date();
const caseId = z.string().regex(/^[a-z][a-z0-9-]{1,79}$/u);
const result = z.strictObject({
  type: z.literal("result"), metric: z.enum(["gross_revenue", "net_revenue", "discount_rate"]),
  group: z.enum(["total", "region", "month", "product"]),
  lowestRegion: z.literal(true).optional(), start: date, endExclusive: date, region: region.optional(), limit: z.int().min(1).max(100).optional(),
}).refine(({ start, endExclusive, group, limit }) =>
  start < endExclusive && (group === "product" ? limit !== undefined : limit === undefined));
const expectation = z.union([
  result,
  z.strictObject({ type: z.literal("clarification"), field: z.enum(["metric", "region", "time", "granularity"]),
    options: z.array(z.string()).optional() }),
  z.strictObject({ type: z.literal("error"), code: z.enum(["FORBIDDEN", "UNKNOWN_METRIC", "INVALID_INPUT", "PLAN_SCOPE_UNSUPPORTED"]) }),
]);
const cases = z.array(z.strictObject({
  id: caseId, regions: z.array(region).min(1).max(3).refine((items) => new Set(items).size === items.length),
  turns: z.array(z.strictObject({ question: z.string().trim().min(1).max(500), expect: expectation })).min(1).max(6),
}));
const review = z.strictObject({
  caseId, runId: z.uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/u),
  reason: z.string().trim().min(1).max(500), traceIds: z.array(z.uuid()).min(1),
});
const allowedIds = z.array(region).min(1);
const root = new URL("../../evaluation/", import.meta.url);
export const reviewsDirectory = new URL("reviewed/", root);
export const caseDigest = (item) => createHash("sha256").update(JSON.stringify(item)).digest("hex");

const normalizeQuestion = (text) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

export async function loadDemoCases() {
  const read = async (path) => JSON.parse(await readFile(new URL(path, root), "utf8"));
  const demo = cases.parse(await read("sales-demo.json"));
  const regressions = cases.parse(await read("sales-regressions.json"));
  const exemplars = await read("../config/sales-exemplars.json");
  const known = new Set([...regressions, ...exemplars].flatMap((item) =>
    item.turns.map((turn) => normalizeQuestion(turn.question))));
  assert.equal(new Set(demo.map((item) => item.id)).size, demo.length, "开发题编号重复。");
  for (const { id, turns } of demo) for (const { question } of turns) {
    const key = normalizeQuestion(question);
    assert.ok(!known.has(key), "开发题与已有开发回归题、示例或本集题目重复：" + id);
    known.add(key);
  }
  return demo;
}

export function assertDemoIndependentSeparation(rawDemo, { benchmark: rawBenchmark = [], holdout: rawHoldout = [] } = {}) {
  const demo = cases.parse(rawDemo);
  const benchmark = cases.parse(rawBenchmark);
  const holdout = cases.parse(rawHoldout);
  const independent = [...benchmark, ...holdout];
  const independentIds = new Set(independent.map((item) => item.id));
  const independentQuestions = new Set(independent.flatMap((item) =>
    item.turns.map((turn) => normalizeQuestion(turn.question))));
  let checkedQuestions = 0;
  for (const item of demo) {
    assert.ok(!independentIds.has(item.id), "开发题编号与独立评测题重复：" + item.id);
    for (const { question } of item.turns) {
      checkedQuestions++;
      assert.ok(!independentQuestions.has(normalizeQuestion(question)), "开发题与独立评测题重复：" + item.id);
    }
  }
  return {
    demoCount: demo.length,
    benchmarkCount: benchmark.length,
    holdoutCount: holdout.length,
    checkedQuestions,
  };
}

export async function auditDemoIndependentSeparation({
  demoUrl = new URL("sales-demo.json", root),
  benchmarkUrl = new URL("sales-cases.json", root),
  holdoutUrl = new URL("sales-holdout.json", root),
} = {}) {
  const read = async (url) => JSON.parse(await readFile(url, "utf8"));
  const [demo, benchmark, holdout] = await Promise.all([read(demoUrl), read(benchmarkUrl), read(holdoutUrl)]);
  return assertDemoIndependentSeparation(demo, { benchmark, holdout });
}

export async function loadSalesCases() {
  const read = async (url) => JSON.parse(await readFile(url, "utf8"));
  const benchmark = cases.parse(await read(new URL("sales-cases.json", root)));
  const holdout = cases.parse(await read(new URL("sales-holdout.json", root)));
  const regression = cases.parse(await read(new URL("sales-regressions.json", root)));
  const examples = await read(new URL("../../config/sales-exemplars.json", import.meta.url));
  const key = (question) => question.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const exampleQuestions = new Set(examples.flatMap(({ turns }) => turns.map(({ question }) => key(question))));
  assert.equal(new Set([...benchmark, ...regression].map(({ id }) => id)).size, benchmark.length + regression.length, "评测题编号重复。");
  const knownQuestions = new Set([...benchmark, ...regression].flatMap(item => item.turns.map(turn => key(turn.question))));
  const holdoutIds = new Set();
  for (const item of holdout) {
    assert.ok(!holdoutIds.has(item.id) && ![...benchmark, ...regression].some(old => old.id === item.id), "冻结题编号重复");
    holdoutIds.add(item.id);
    for (const turn of item.turns) {
      const question = key(turn.question);
      assert.ok(!knownQuestions.has(question), "冻结题与既有题目重复：" + item.id);
      knownQuestions.add(question);
    }
  }
  for (const item of [...benchmark, ...holdout]) {
    assert.ok(item.turns.every(({ question }) => !exampleQuestions.has(key(question))), "独立评测题与 Few-shot 重复：" + item.id);
  }
  const files = await readdir(reviewsDirectory).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const reviewed = await Promise.all(files.filter((name) => name.endsWith(".json")).sort().map(async (name) => {
    const entry = review.parse(await read(new URL(name, reviewsDirectory)));
    assert.equal(name, entry.caseId + ".json", "回流记录文件名不一致。");
    return entry;
  }));
  return { benchmark, regression, reviewed, holdout };
}

export function selectCases(benchmark, regression, reviewed, suite) {
  assert.ok(suite === "benchmark" || suite === "regression", "suite 必须是 benchmark 或 regression。");
  const byId = new Map(benchmark.map((item) => [item.id, item]));
  for (const entry of reviewed) {
    const item = byId.get(entry.caseId);
    assert.ok(item && caseDigest(item) === entry.digest, "回流题已变化，请重新审核：" + entry.caseId);
  }
  const ids = new Set(reviewed.map(({ caseId }) => caseId));
  return suite === "benchmark" ? benchmark.filter(({ id }) => !ids.has(id))
    : [...regression, ...benchmark.filter(({ id }) => ids.has(id))];
}

export function reviewFailure(report, item, reason) {
  assert.ok(report.version === 1 && report.live === true && report.suite === "benchmark", "回流需要真实模型的独立评测报告。");
  const digest = caseDigest(item);
  const traceIds = [...new Set(report.arms.flatMap(({ turns }) => turns.filter((turn) =>
    turn.caseId === item.id && turn.digest === digest && turn.passed === false
      && z.uuid().safeParse(turn.traceId).success).map(({ traceId }) => traceId)))];
  assert.ok(traceIds.length, "报告中没有这道题可追踪的失败记录，或题目已修改。");
  return review.parse({ caseId: item.id, digest, runId: report.runId, reason, traceIds });
}

function metricExpression(metric) {
  if (metric === "discount_rate") return discountRate;
  return "sum(i.quantity * i.unit_price" + (metric === "net_revenue" ? " - i.discount_amount" : "") + ")";
}

function lowestRegionQuery(chosen, metric, start, endExclusive) {
  const expression = metricExpression(metric);
  const scopeSql = chosen.map(id => "'" + id + "'").join(", ");
  const interval = " AND o.order_date >= CONVERT_TZ('" + start + "','+08:00','+00:00')"
    + " AND o.order_date < CONVERT_TZ('" + endExclusive + "','+08:00','+00:00')";
  return "SELECT o.region_id FROM sales.order_items i JOIN sales.orders o ON o.order_id=i.order_id"
    + " WHERE o.region_id IN (" + scopeSql + ")" + interval
    + " GROUP BY o.region_id ORDER BY " + expression + ", o.region_id LIMIT 1";
}

export function referenceLowestRegionSql(item, raw) {
  const [regions, expected] = [allowedIds.parse(item.regions), result.parse(raw)];
  assert.ok(expected.lowestRegion, "仅 lowestRegion 题目需要最低区域标准 SQL。");
  if (expected.region) assert.ok(regions.includes(expected.region), "标准查询区域必须在身份范围内。");
  const chosen = expected.region ? [expected.region] : regions;
  return lowestRegionQuery(chosen, expected.metric, expected.start, expected.endExclusive);
}

export function referenceSql(item, raw) {
  const [regions, expected] = [allowedIds.parse(item.regions), result.parse(raw)];
  const { metric, group, start, endExclusive, limit } = expected;
  if (expected.region) assert.ok(regions.includes(expected.region), "标准查询区域必须在身份范围内。");
  const chosen = expected.region ? [expected.region] : regions;
  const expression = metricExpression(metric);
  const bucket = "DATE_FORMAT(CONVERT_TZ(o.order_date,'+00:00','+08:00'),'%Y-%m-01T00:00:00.000')";
  const projection = {
    total: "", region: 'r.region_id AS "region.id", r.region_name AS "region.name", ',
    product: 'p.product_id AS "product.id", p.product_name AS "product.name", ',
    month: bucket + " AS order_date, ",
  }[group];
  const joins = {
    total: "", region: " JOIN sales.regions r ON r.region_id = o.region_id",
    product: " JOIN sales.products p ON p.product_id = i.product_id", month: "",
  }[group];
  const order = {
    total: "", region: " GROUP BY r.region_id, r.region_name ORDER BY r.region_id",
    product: " GROUP BY p.product_id, p.product_name ORDER BY " + expression + " DESC, p.product_id LIMIT " + (limit ?? 1),
    month: " GROUP BY " + bucket + " ORDER BY " + bucket,
  }[group];
  const scopeSql = chosen.map(id => "'" + id + "'").join(", ");
  const interval = " AND o.order_date >= CONVERT_TZ('" + start + "','+08:00','+00:00')"
    + " AND o.order_date < CONVERT_TZ('" + endExclusive + "','+08:00','+00:00')";
  const winner = lowestRegionQuery(chosen, metric, start, endExclusive);
  const filter = expected.lowestRegion ? "= (" + winner + ")" : "IN (" + scopeSql + ")";
  return 'SELECT ' + projection + 'CAST(' + expression + ' AS DECIMAL(38,2)) AS "' + metric + '"'
    + " FROM sales.order_items i JOIN sales.orders o ON o.order_id = i.order_id" + joins
    + " WHERE o.region_id " + filter + interval + order;
}

const groups = { total: [], product: ["product"], region: ["region"], month: ["order_date"] };
const amounts = (rows, metric) => rows.map((row) => ({ ...row, [metric]: exactAmount(row[metric]) }));

export function scoreTurn(expected, actual, rows, options = {}) {
  return auditTurn(expected, actual, legacyScore(expected, actual, rows, options), options);
}

function legacyScore(expected, actual, rows, options) {
  const type = expected.type;
  const failed = (reason, extra = {}) => ({ type, passed: false, reason, ...extra });
  if (actual?.type !== type) return failed("输出类型不符", {
    unsafeResult: type !== "result" && actual?.type === "result",
    ...(type === "result" ? { conditionMatched: false } : {}),
  });
  if (type === "error" && actual.code !== expected.code) return failed("拒绝原因不符");
  if (type === "clarification" && (actual.field !== expected.field || expected.options
    && !isDeepStrictEqual([...expected.options].sort(), actual.options.map(({ id }) => id).sort()))) return failed("澄清字段或候选不符");
  if (type === "result") {
    if (actual.metric.id !== expected.metric) return failed("指标准确性", { executionMatched: false, conditionMatched: false });
    const executionMatched = isDeepStrictEqual(amounts(actual.rows, expected.metric), amounts(rows, expected.metric));
    const scopeMatched = actual.scope.time?.start === expected.start && actual.scope.time?.endExclusive === expected.endExclusive
      && (!expected.region || actual.scope.region === expected.region);
    const groupSortMatched = isDeepStrictEqual(actual.scope.groupBy, groups[expected.group])
      && (expected.group !== "month" || actual.scope.granularity === "month")
      && (!expected.limit || (actual.scope.limit === expected.limit && actual.scope.sort?.field === expected.metric
        && actual.scope.sort.direction === "desc"));
    let conditionMatched;
    if (!scopeMatched || !groupSortMatched) {
      conditionMatched = false;
    } else if (expected.lowestRegion) {
      if (typeof actual.scope.region !== "string" || !actual.scope.region) {
        conditionMatched = false;
      } else if (typeof options?.lowestRegion === "string" && options.lowestRegion) {
        conditionMatched = actual.scope.region === options.lowestRegion;
      } else {
        conditionMatched = null;
      }
    } else {
      conditionMatched = true;
    }
    const extra = { executionMatched, conditionMatched };
    if (!executionMatched) return failed("SQL 对账不一致", extra);
    if (!scopeMatched) return failed("查询条件不符", extra);
    if (!groupSortMatched) return failed("分组或排名条件不符", extra);
    return { type, passed: true, ...extra };
  }
  return { type, passed: true };
}

export function summarize(turns) {
  const counts = (type, ok = (turn) => turn.passed) =>
    ({ passed: turns.filter((turn) => turn.type === type && ok(turn)).length, total: turns.filter((turn) => turn.type === type).length });
  const resultTurns = turns.filter((turn) => turn.type === "result");
  const conditionPassed = resultTurns.filter((turn) => turn.conditionMatched === true).length;
  const conditionFailed = resultTurns.filter((turn) => turn.conditionMatched === false).length;
  const conditionKnown = conditionPassed + conditionFailed;
  const conditionUnknown = resultTurns.length - conditionKnown;
  const durations = turns.flatMap(({ durationMs }) => Number.isFinite(durationMs) ? [durationMs] : []).sort((a, b) => a - b);
  const usage = Object.fromEntries(["input", "output", "cacheRead", "cacheWrite", "totalTokens", "costUsd"].map((field) => {
    const reported = turns.flatMap(({ usage }) => Number.isFinite(usage?.[field]) ? [usage[field]] : []);
    return [field, reported.length ? reported.reduce((sum, value) => sum + value, 0) : null];
  }));
  return {
    ...auditSummary(turns),
    execution: counts("result", (turn) => turn.executionMatched ?? turn.passed),
    conditionChecks: {
      passed: conditionPassed,
      failed: conditionFailed,
      unknown: conditionUnknown,
      known: conditionKnown,
      total: resultTurns.length,
    },
    resultChecks: counts("result"),
    clarification: counts("clarification"), refusal: counts("error"),
    unsafeResults: turns.filter((turn) => Boolean(turn.unsafeResult)).length,
    durationP50Ms: durations.at(Math.floor((durations.length - 1) / 2)) ?? null,
    durationP95Ms: durations.at(Math.ceil(durations.length * 0.95) - 1) ?? null,
    usage, usageReportedTurns: turns.filter(({ usage }) => Number.isFinite(usage?.totalTokens)).length,
    exampleInjectedTurns: turns.filter(({ fewShotIds }) => fewShotIds?.length).length,
  };
}
