import assert from "node:assert/strict";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import catalogConfig from "../config/catalog.sales.zh-CN.json" with { type: "json" };
import { createAnalytics } from "../src/application/analytics.ts";
import { chooseExamples } from "../src/application/few-shot.ts";
import { createCubeAnalytics } from "../src/infrastructure/cube/analytics-data.ts";
import { createHash } from "node:crypto";
import { businessReader } from "./verification/mysql.ts";
import { checkExampleEvidence } from "./verification/stage3-mysql.mjs";
import { caseDigest, loadSalesCases, referenceSql, reviewsDirectory } from "./evaluation/sales.mjs";

const shortText = z.string().trim().min(1).max(120);
const question = z.string().trim().min(1).max(500);
const metric = z.enum(["gross_revenue", "net_revenue", "discount_rate"]);
const dimension = z.enum(["product", "region", "order_date"]);
const region = z.enum(["east", "north", "south"]);
const reviewId = z.string().regex(/^[a-z][a-z0-9-]{1,79}$/u);
const correctionSchema = z.strictObject({
  reviewer: shortText,
  pattern: z.enum(["filter", "trend", "ranking", "comparison"]),
  question,
  keywords: z.array(shortText).min(1).max(20),
  query: z.strictObject({
    mode: z.literal("new"),
    metric,
    groupBy: z.array(dimension).max(3).optional(),
    region: region.optional(),
    time: z.union([
      z.strictObject({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/u) }),
      z.strictObject({ start: z.iso.date(), endExclusive: z.iso.date() }),
      z.strictObject({ start: z.iso.date(), endInclusive: z.iso.date() }),
    ]),
    granularity: z.literal("month").optional(),
    sort: z.strictObject({ field: z.union([metric, dimension]), direction: z.enum(["asc", "desc"]) }).optional(),
    limit: z.int().min(1).max(100).optional(),
  }),
  evidence: z.strictObject({
    columns: z.array(shortText).min(1),
    rows: z.array(z.array(z.union([z.string(), z.null()]))).max(100),
  }),
});

export function questionKey(text) {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

export async function buildPromotion(cases, examples, review, rawCorrection) {
  const caseId = reviewId.parse(review.caseId);
  assert.ok(review.suite !== "holdout" && !cases.holdout.some(({ id }) => id === caseId), "holdout 审核记录禁止转入示例库。");
  const benchmark = cases.benchmark.find(({ id }) => id === caseId);
  const source = benchmark ?? cases.regression.find(({ id }) => id === caseId);
  const suite = benchmark ? "benchmark" : "regression";
  assert.ok(source && (!review.suite || review.suite === suite), "审核记录不属于已知的非留出题库。");
  assert.equal(review.digest, caseDigest(source), "审核记录与源题摘要不一致。");
  assert.ok(cases.reviewed.some(entry => entry.caseId === caseId && entry.runId === review.runId
    && entry.digest === review.digest), "源题没有已审核的回流记录。");

  const { reviewer, pattern, question, keywords, query, evidence } = correctionSchema.parse(rawCorrection);
  const key = questionKey(question);
  assert.ok(key, "示例问题必须包含文字或数字。");
  const existingQuestions = [
    ...examples.flatMap(({ turns }) => turns.map(turn => turn.question)),
    ...[...cases.benchmark, ...cases.holdout].flatMap(({ turns }) => turns.map(turn => turn.question)),
  ];
  assert.ok(existingQuestions.every(text => questionKey(text) !== key), "示例问题与示例库或评测题重复。");

  const catalog = {
    ...catalogConfig, version: "promotion-validation",
    metrics: catalogConfig.metrics.map(metric => ({ ...metric, title: metric.aliases[0] })),
  };
  assert.ok(!query.region || source.regions.includes(query.region), "示例区域超出源题身份范围。");
  const data = createCubeAnalytics(catalog, async () => []);
  const accessTags = ["sales"];
  const app = createAnalytics({ catalog: data.catalog, data, accessTags, now: () => new Date(0),
    identity: { subject: "promotion-validation", accessTags, regions: source.regions },
  });
  app.beginTurn(question);
  const result = await app.query(query);
  assert.equal(result.kind, "result", result.kind === "result" ? undefined : result.message);
  assert.equal(result.state.metric, query.metric, "示例问题与提交指标不一致。");
  assert.equal(result.state.region, query.region, "示例问题与提交区域不一致。");
  assert.deepEqual(evidence.columns, result.columns.map(({ key }) => key), "对账证据列与查询投影不一致。");
  assert.ok(evidence.rows.every(row => row.length === evidence.columns.length), "对账证据行与列数不一致。");
  assert.ok(evidence.rows.length <= result.state.limit, "对账证据超过查询行数上限。");

  const example = {
    id: "reviewed-" + caseId, pattern, keywords, turns: [{ question, query, evidence }],
    source: { caseId, runId: review.runId, reviewer, suite },
  };
  assert.ok(examples.every(({ id }) => id !== example.id), "示例 ID 重复。");
  assert.equal(chooseExamples(question, [example]).length, 1, "示例关键词无法召回本问题。");
  const original = examples.filter(item => !item.source);
  const promoted = [...examples.filter(item => item.source), example].sort((a, b) => a.id.localeCompare(b.id, "en"));
  return { updated: [...original, ...promoted], example, state: result.state, regions: source.regions };
}

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Only the write path needs MySQL. Reject shapes without an independent SQL oracle.
export async function verifyPromotion({ example, state, regions }, db) {
  assert.ok(example.turns.length === 1 && example.turns[0].query.mode === "new",
    "仅支持单轮新查询示例的独立 SQL 对账。");
  assert.ok(state.time && !state.productId && !state.customer && !state.regionIds && state.groupBy.length <= 1,
    "该筛选或组合分组缺少独立 SQL，不能提升。");
  const group = state.groupBy[0] === "order_date" ? "month" : state.groupBy[0] ?? "total";
  const { metric, region, limit, sort } = state;
  if (group === "product") assert.ok(sort?.field === metric && sort.direction === "desc", "商品榜需按指标倒序。");
  if (group === "region" || group === "month") {
    const dimension = group === "region" ? "region" : "order_date";
    assert.ok(sort?.field === dimension && sort.direction === "asc", "分组对账需要显式按维度正序。");
    if (group === "month") assert.equal(state.granularity, "month");
  }
  const { start, endExclusive } = state.time;
  const sql = referenceSql({ regions }, { type: "result", metric, group, start, endExclusive, region,
    ...(group === "product" && { limit }) });
  const [rows] = await db.query(sql);
  const actualRows = rows.slice(0, limit);
  assert.ok(actualRows.length && actualRows.some(row => row[metric] != null), "无有效金额可核实。");
  const key = example.id + ":1";
  checkExampleEvidence([example], { [key]: { sql, rows: actualRows } });
  return { queryDigest: digest({ state, regions }), sqlDigest: digest(sql), resultDigest: digest(actualRows),
    fixtureDigest: digest(await readFile(new URL("../db/mysql/003-demo.sql", import.meta.url), "utf8")),
    checkedAt: new Date().toISOString() };
}

export async function promoteToFile({ targetPath, cases, review, correction, db }) {
  const temporary = typeof targetPath === "string"
    ? targetPath + ".promoting"
    : new URL("sales-exemplars.json.promoting", targetPath);
  const handle = await open(temporary, "wx");
  let closed = false;
  let renamed = false;
  try {
    const examples = JSON.parse(await readFile(targetPath, "utf8"));
    const promotion = await buildPromotion(cases, examples, review, correction);
    const { updated, example } = promotion;
    example.source.verification = await verifyPromotion(promotion, db);
    await handle.writeFile(JSON.stringify(updated, null, 2) + "\n");
    await handle.close();
    closed = true;
    await rename(temporary, targetPath);
    renamed = true;
    return { promoted: example.id, exactDuplicateCount: 0, verification: example.source.verification };
  } finally {
    if (!closed) await handle.close();
    if (!renamed) await unlink(temporary);
  }
}

async function main() {
  const [reviewPath, correctionPath, ...extra] = process.argv.slice(2);
  assert.ok(reviewPath && correctionPath && !extra.length,
    "用法：node scripts/promote-failure-to-exemplar.mjs evaluation/reviewed/<caseId>.json 修正示例.json");
  const caseId = reviewId.parse(resolve(reviewPath).split(/[\\/]/u).at(-1)?.replace(/\.json$/u, ""));
  assert.equal(resolve(reviewPath), fileURLToPath(new URL(caseId + ".json", reviewsDirectory)), "审核文件必须位于 evaluation/reviewed/。");
  const read = async (path) => JSON.parse(await readFile(path, "utf8"));
  const target = new URL("../config/sales-exemplars.json", import.meta.url);
  const [cases, review, correction] = await Promise.all([
    loadSalesCases(), read(reviewPath), read(correctionPath),
  ]);
  assert.equal(review.caseId, caseId, "审核文件名须匹配源题 ID。");
  const db = businessReader();
  try {
    const output = await promoteToFile({ targetPath: target, cases, review, correction, db });
    console.log(JSON.stringify(output));
  } finally { await db.end(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
