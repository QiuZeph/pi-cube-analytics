import assert from "node:assert/strict";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import catalogConfig from "../config/catalog.sales.zh-CN.json" with { type: "json" };
import { createAnalytics } from "../src/application/analytics.ts";
import { chooseExamples } from "../src/application/few-shot.ts";
import { createCubeAnalytics } from "../src/infrastructure/cube/analytics-data.ts";
import { caseDigest, loadSalesCases, reviewsDirectory } from "./evaluation/sales.mjs";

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
  const nearest = cases.holdout.flatMap(({ id, turns }) => turns.map(({ question }) => ({
    id, question, keywordMatches: [...new Set(keywords.map(questionKey))]
      .filter(keyword => keyword && questionKey(question).includes(keyword)).length,
  }))).toSorted((a, b) => b.keywordMatches - a.keywordMatches || a.id.localeCompare(b.id, "en"))[0];
  const original = examples.filter(item => !item.source);
  const promoted = [...examples.filter(item => item.source), example].sort((a, b) => a.id.localeCompare(b.id, "en"));
  return { updated: [...original, ...promoted], example, nearest };
}

async function main() {
  const [reviewPath, correctionPath, ...extra] = process.argv.slice(2);
  assert.ok(reviewPath && correctionPath && !extra.length,
    "用法：node scripts/promote-failure-to-exemplar.mjs evaluation/reviewed/<caseId>.json 修正示例.json");
  const caseId = reviewId.parse(resolve(reviewPath).split(/[\\/]/u).at(-1)?.replace(/\.json$/u, ""));
  assert.equal(resolve(reviewPath), fileURLToPath(new URL(caseId + ".json", reviewsDirectory)), "审核文件必须位于 evaluation/reviewed/。");
  const read = async (path) => JSON.parse(await readFile(path, "utf8"));
  const target = new URL("../config/sales-exemplars.json", import.meta.url);
  const temporary = new URL("sales-exemplars.json.promoting", target);
  const handle = await open(temporary, "wx");
  let renamed = false;
  try {
    const [cases, examples, review, correction] = await Promise.all([
      loadSalesCases(), read(target), read(reviewPath), read(correctionPath),
    ]);
    assert.equal(review.caseId, caseId, "审核文件名须匹配源题 ID。");
    const { updated, example, nearest } = await buildPromotion(cases, examples, review, correction);
    await handle.writeFile(JSON.stringify(updated, null, 2) + "\n");
    await handle.close();
    await rename(temporary, target);
    renamed = true;
    console.log(JSON.stringify({ promoted: example.id, holdoutNearestByKeyword: nearest }));
  } finally {
    await handle.close();
    if (!renamed) await unlink(temporary);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
