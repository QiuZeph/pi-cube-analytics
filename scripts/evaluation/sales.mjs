import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { exactAmount } from "../verification/stage3-postgres.mjs";

const region = z.enum(["east", "north", "south"]);
const date = z.iso.date();
const caseId = z.string().regex(/^[a-z][a-z0-9-]{1,79}$/u);
const result = z.strictObject({
  type: z.literal("result"), metric: z.enum(["gross_revenue", "net_revenue"]),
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

export function referenceSql(item, raw) {
  const [regions, expected] = [allowedIds.parse(item.regions), result.parse(raw)];
  const { metric, group, start, endExclusive, limit } = expected;
  if (expected.region) assert.ok(regions.includes(expected.region), "标准查询区域必须在身份范围内。");
  const chosen = expected.region ? [expected.region] : regions;
  const dollars = "i.quantity * i.unit_price" + (metric === "net_revenue" ? " - i.discount_amount" : "");
  const bucket = "date_trunc('month', o.order_date AT TIME ZONE 'Asia/Shanghai')";
  const projection = {
    total: "", region: 'r.region_id AS "region.id", r.region_name AS "region.name", ',
    product: 'p.product_id AS "product.id", p.product_name AS "product.name", ',
    month: "to_char(" + bucket + ", 'YYYY-MM-DD\"T\"HH24:MI:SS.MS') AS order_date, ",
  }[group];
  const joins = {
    total: "", region: " JOIN sales.regions r ON r.region_id = o.region_id",
    product: " JOIN sales.products p ON p.product_id = i.product_id", month: "",
  }[group];
  const order = {
    total: "", region: " GROUP BY r.region_id, r.region_name ORDER BY r.region_id",
    product: " GROUP BY p.product_id, p.product_name ORDER BY sum(" + dollars + ") DESC, p.product_id LIMIT " + (limit ?? 1),
    month: " GROUP BY " + bucket + " ORDER BY " + bucket,
  }[group];
  const scopeSql = chosen.map(id => "'" + id + "'").join(", ");
  const winner = "SELECT o.region_id FROM sales.order_items i JOIN sales.orders o ON o.order_id=i.order_id"
    + " WHERE o.region_id IN (" + scopeSql + ") AND o.order_date >= TIMESTAMP '" + start + "' AT TIME ZONE 'Asia/Shanghai'"
    + " AND o.order_date < TIMESTAMP '" + endExclusive + "' AT TIME ZONE 'Asia/Shanghai'"
    + " GROUP BY o.region_id ORDER BY sum(" + dollars + "), o.region_id LIMIT 1";
  return 'SELECT ' + projection + 'sum(' + dollars + ')::numeric(38,2)::text AS "' + metric + '"'
    + " FROM sales.order_items i JOIN sales.orders o ON o.order_id = i.order_id" + joins
    + " WHERE o.region_id IN (" + (expected.lowestRegion ? winner : scopeSql) + ")"
    + " AND o.order_date >= TIMESTAMP '" + start + "' AT TIME ZONE 'Asia/Shanghai'"
    + " AND o.order_date < TIMESTAMP '" + endExclusive + "' AT TIME ZONE 'Asia/Shanghai'" + order;
}

const groups = { total: [], product: ["product"], region: ["region"], month: ["order_date"] };
const amounts = (rows, metric) => rows.map((row) => ({ ...row, [metric]: exactAmount(row[metric]) }));

export function scoreTurn(expected, actual, rows) {
  const type = expected.type;
  const failed = (reason, extra = {}) => ({ type, passed: false, reason, ...extra });
  if (actual?.type !== type) return failed("输出类型不符", {
    unsafeResult: type !== "result" && actual?.type === "result",
  });
  if (type === "error" && actual.code !== expected.code) return failed("拒绝原因不符");
  if (type === "clarification" && (actual.field !== expected.field || expected.options
    && !isDeepStrictEqual([...expected.options].sort(), actual.options.map(({ id }) => id).sort()))) return failed("澄清字段或候选不符");
  if (type === "result") {
    if (actual.metric.id !== expected.metric) return failed("指标准确性", { executionMatched: false });
    const executionMatched = isDeepStrictEqual(amounts(actual.rows, expected.metric), amounts(rows, expected.metric));
    const extra = { executionMatched };
    if (!executionMatched) return failed("SQL 对账不一致", extra);
    if (actual.scope.time?.start !== expected.start || actual.scope.time?.endExclusive !== expected.endExclusive
      || expected.region && actual.scope.region !== expected.region) return failed("查询条件不符", extra);
    if (!isDeepStrictEqual(actual.scope.groupBy, groups[expected.group]) || expected.group === "month" && actual.scope.granularity !== "month"
      || expected.limit && (actual.scope.limit !== expected.limit || actual.scope.sort?.field !== expected.metric
        || actual.scope.sort.direction !== "desc")) return failed("分组或排名条件不符", extra);
    return { type, passed: true, ...extra };
  }
  return { type, passed: true };
}

export function summarize(turns) {
  const counts = (type, ok = (turn) => turn.passed) =>
    ({ passed: turns.filter((turn) => turn.type === type && ok(turn)).length, total: turns.filter((turn) => turn.type === type).length });
  const durations = turns.flatMap(({ durationMs }) => Number.isFinite(durationMs) ? [durationMs] : []).sort((a, b) => a - b);
  const usage = Object.fromEntries(["input", "output", "cacheRead", "cacheWrite", "totalTokens", "costUsd"].map((field) => {
    const reported = turns.flatMap(({ usage }) => Number.isFinite(usage?.[field]) ? [usage[field]] : []);
    return [field, reported.length ? reported.reduce((sum, value) => sum + value, 0) : null];
  }));
  return {
    execution: counts("result", (turn) => turn.executionMatched ?? turn.passed), resultChecks: counts("result"),
    clarification: counts("clarification"), refusal: counts("error"),
    durationP50Ms: durations.at(Math.floor((durations.length - 1) / 2)) ?? null,
    durationP95Ms: durations.at(Math.ceil(durations.length * 0.95) - 1) ?? null,
    usage, usageReportedTurns: turns.filter(({ usage }) => Number.isFinite(usage?.totalTokens)).length,
    exampleInjectedTurns: turns.filter(({ fewShotIds }) => fewShotIds?.length).length,
  };
}
