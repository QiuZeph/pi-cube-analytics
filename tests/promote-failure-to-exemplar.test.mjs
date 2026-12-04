import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { retrieveExamples } from "../src/application/few-shot.ts";
import { loadSalesCases, selectCases } from "../scripts/evaluation/sales.mjs";
import { buildPromotion, questionKey } from "../scripts/promote-failure-to-exemplar.mjs";

const examples = JSON.parse(await readFile(new URL("../config/sales-exemplars.json", import.meta.url), "utf8"));
const cases = await loadSalesCases();
const review = cases.reviewed.find(({ caseId }) => caseId === "clarify-income");
const correction = {
  reviewer: "test reviewer",
  pattern: "filter",
  question: "请按区域汇总 2026 年 10 月的净收入，只报授权区域。",
  keywords: ["授权区域", "按区域汇总"],
  query: { mode: "new", metric: "net_revenue", groupBy: ["region"], time: { month: "2026-10" } },
  evidence: { columns: ["region.id", "region.name", "net_revenue"], rows: [["south", "华南", "1345"]] },
};

test("approved clarify-income regression promotes its self-contained query and is recalled", async () => {
  assert.ok(selectCases(cases.benchmark, cases.regression, cases.reviewed, "regression").some(({ id }) => id === review.caseId));
  const { example, updated } = await buildPromotion(cases, examples, review, correction);
  assert.deepEqual(example.source, { caseId: review.caseId, runId: review.runId, reviewer: correction.reviewer, suite: "benchmark" });
  assert.equal(updated.length, examples.length + 1);
  const result = await retrieveExamples("keyword", correction.question, updated);
  assert.equal(result.chosen[0].id, example.id);
  assert.ok(updated.every(item => item.turns.every(turn => turn.evidence.columns.length > 0)));
});

test("promotion refuses holdout provenance even with a relabelled suite", async () => {
  await assert.rejects(buildPromotion(cases, examples, { ...review, suite: "holdout" }, correction), /holdout/);
  await assert.rejects(buildPromotion(cases, examples, { ...review, caseId: cases.holdout[0].id }, correction), /holdout/);
});

test("production examples have no normalized holdout duplicates", () => {
  const keys = new Set(cases.holdout.flatMap(({ turns }) => turns.map(({ question }) => questionKey(question))));
  for (const { turns } of examples) {
    for (const { question } of turns) assert.equal(keys.has(questionKey(question)), false);
  }
});

test("promotion rejects changed source, normalized duplicates and invalid query state", async () => {
  await assert.rejects(buildPromotion(cases, examples, { ...review, digest: "0".repeat(64) }, correction), /摘要/);
  const { updated } = await buildPromotion(cases, examples, review, correction);
  await assert.rejects(buildPromotion(cases, updated, review, { ...correction, question: correction.question + " ! " }), /重复/);
  await assert.rejects(buildPromotion(cases, examples, review, {
    ...correction, query: { ...correction.query, groupBy: ["unsupported"] },
  }));
  await assert.rejects(buildPromotion(cases, examples, review, {
    ...correction, question: cases.holdout[0].turns[0].question,
  }), /重复/);
});
