import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { caseDigest } from "../scripts/evaluation/sales.mjs";
import { buildPromotion, promoteToFile, questionKey, verifyPromotion } from "../scripts/promote-failure-to-exemplar.mjs";

const holdoutSecretText = "SYNTHETIC_HOLDOUT_SECRET_QUESTION_DO_NOT_LEAK_9481";
const holdoutSecretId = "synthetic-holdout-case-9481";

function syntheticFixture(caseId = "synthetic-reviewed-case", regions = ["east", "south"]) {
  const source = {
    id: caseId,
    regions,
    turns: [{
      question: "2026年10月华东原始失败测试题",
      expect: {
        type: "result", metric: "net_revenue", group: "total",
        start: "2026-10-01", endExclusive: "2026-11-01", region: "east",
      },
    }],
  };
  const runId = "11111111-1111-4111-8111-111111111111";
  const digest = caseDigest(source);
  const review = {
    caseId, runId, digest, suite: "benchmark",
    reason: "合成审核记录", traceIds: ["22222222-2222-4222-8222-222222222222"],
  };
  const holdout = [{
    id: holdoutSecretId,
    regions: ["east"],
    turns: [{
      question: holdoutSecretText,
      expect: {
        type: "result", metric: "gross_revenue", group: "total",
        start: "2026-10-01", endExclusive: "2026-11-01", region: "east",
      },
    }],
  }];
  const cases = {
    benchmark: [source],
    regression: [],
    holdout,
    reviewed: [{ caseId, runId, digest, reason: review.reason, traceIds: review.traceIds }],
  };
  const examples = [{
    id: "seed-existing-example",
    pattern: "filter",
    keywords: ["已有示例"],
    turns: [{
      question: "已有示例问题",
      query: { mode: "new", metric: "gross_revenue", region: "east", time: { month: "2026-10" } },
      evidence: { columns: ["gross_revenue"], rows: [["1585"]] },
    }],
  }];
  return { cases, examples, review };
}

function fakeDb(resolver) {
  const calls = [];
  return {
    calls,
    async query(sql) {
      calls.push(sql);
      return [resolver(sql)];
    },
  };
}

async function withTempTarget(t, examples) {
  const targetPath = join(tmpdir(), "promote-test-" + randomUUID() + ".json");
  const initial = JSON.stringify(examples, null, 2) + "\n";
  await writeFile(targetPath, initial, "utf8");
  t.after(async () => {
    for (const file of [targetPath, targetPath + ".promoting"]) {
      await unlink(file).catch(error => { if (error.code !== "ENOENT") throw error; });
    }
  });
  return { targetPath, initial };
}

test("buildPromotion preserves old API, promotes verified single-turn inclusive total, and leaks no holdout text", async (t) => {
  assert.equal(questionKey(" 华东 2026-10 净收入！"), "华东202610净收入");
  const { cases, examples, review } = syntheticFixture("synthetic-inclusive");
  const correction = {
    reviewer: "reviewer-a",
    pattern: "filter",
    question: "汇总华东2026年10月1日到11月1日含末日的净收入",
    keywords: ["汇总", "含末日", "净收入"],
    query: {
      mode: "new", metric: "net_revenue", region: "east",
      time: { start: "2026-10-01", endInclusive: "2026-11-01" },
    },
    evidence: { columns: ["net_revenue"], rows: [["3021"]] },
  };
  const built = await buildPromotion(cases, examples, review, correction);
  assert.equal(built.example.id, "reviewed-synthetic-inclusive");
  assert.equal(built.updated.length, 2);
  assert.equal(built.state.time.endExclusive, "2026-11-02");
  assert.ok(!JSON.stringify(built).includes(holdoutSecretText));
  assert.ok(!JSON.stringify(built).includes(holdoutSecretId));

  const db = fakeDb((sql) => {
    assert.match(sql, /'2026-11-02'/);
    assert.match(sql, /o\.region_id IN \('east'\)/);
    return [{ net_revenue: "3021.00" }];
  });
  const { targetPath } = await withTempTarget(t, examples);
  const output = await promoteToFile({ targetPath, cases, review, correction, db });
  assert.equal(output.promoted, "reviewed-synthetic-inclusive");
  assert.equal(output.exactDuplicateCount, 0);
  assert.match(output.verification.queryDigest, /^[a-f0-9]{64}$/u);
  assert.match(output.verification.sqlDigest, /^[a-f0-9]{64}$/u);
  assert.match(output.verification.resultDigest, /^[a-f0-9]{64}$/u);
  assert.match(output.verification.fixtureDigest, /^[a-f0-9]{64}$/u);
  assert.ok(!JSON.stringify(output).includes(holdoutSecretText));
  assert.ok(!JSON.stringify(output).includes(holdoutSecretId));

  const written = JSON.parse(await readFile(targetPath, "utf8"));
  assert.equal(written.length, 2);
  assert.deepEqual(written[1].source.verification, output.verification);
  await assert.rejects(access(targetPath + ".promoting"));
});

test("verifyPromotion passes valid ranking, trend and region shapes, and rejects wrong amount, order or time without writing", async (t) => {
  const { cases, examples, review } = syntheticFixture("synthetic-shapes");
  const { targetPath, initial } = await withTempTarget(t, examples);

  const rankingCorrection = {
    reviewer: "reviewer-a",
    pattern: "ranking",
    question: "华南2026年10月销售额商品排名前两款",
    keywords: ["商品", "排名", "前两款"],
    query: {
      mode: "new", metric: "gross_revenue", groupBy: ["product"], region: "south",
      time: { month: "2026-10" }, sort: { field: "gross_revenue", direction: "desc" }, limit: 2,
    },
    evidence: {
      columns: ["product.id", "product.name", "gross_revenue"],
      rows: [["p04", "耳机", "410"], ["p02", "鼠标", "325"]],
    },
  };
  const rankingDb = fakeDb(() => [
    { "product.id": "p04", "product.name": "耳机", gross_revenue: "410.00" },
    { "product.id": "p02", "product.name": "鼠标", gross_revenue: "325.00" },
  ]);
  const builtRanking = await buildPromotion(cases, examples, review, rankingCorrection);
  const rankingVerification = await verifyPromotion(builtRanking, rankingDb);
  assert.match(rankingVerification.resultDigest, /^[a-f0-9]{64}$/u);

  // Wrong row order must fail and leave target file untouched.
  const wrongOrder = {
    ...rankingCorrection,
    evidence: { ...rankingCorrection.evidence, rows: [...rankingCorrection.evidence.rows].reverse() },
  };
  await assert.rejects(promoteToFile({ targetPath, cases, review, correction: wrongOrder, db: rankingDb }), /SQL 结果不匹配/);
  assert.equal(await readFile(targetPath, "utf8"), initial);
  await assert.rejects(access(targetPath + ".promoting"));

  // Wrong sort direction on product ranking must fail and leave target file untouched.
  const wrongDirection = {
    ...rankingCorrection,
    query: { ...rankingCorrection.query, sort: { field: "gross_revenue", direction: "asc" } },
  };
  await assert.rejects(promoteToFile({ targetPath, cases, review, correction: wrongDirection, db: rankingDb }), /商品榜需按指标倒序/);
  assert.equal(await readFile(targetPath, "utf8"), initial);

  // Wrong amount must fail and leave target file untouched.
  const wrongAmount = {
    ...rankingCorrection,
    evidence: { ...rankingCorrection.evidence, rows: [["p04", "耳机", "999"], ["p02", "鼠标", "325"]] },
  };
  await assert.rejects(promoteToFile({ targetPath, cases, review, correction: wrongAmount, db: rankingDb }), /SQL 结果不匹配/);
  assert.equal(await readFile(targetPath, "utf8"), initial);

  // Wrong time boundary (endExclusive instead of endInclusive) mismatches oracle rows and must not write.
  const wrongTime = {
    reviewer: "reviewer-a",
    pattern: "filter",
    question: "华东2026年10月1日到11月1日含当天净收入汇总",
    keywords: ["含当天", "净收入", "汇总"],
    query: {
      mode: "new", metric: "net_revenue", region: "east",
      time: { start: "2026-10-01", endExclusive: "2026-11-01" },
    },
    evidence: { columns: ["net_revenue"], rows: [["3021"]] },
  };
  const dateAwareDb = fakeDb((sql) => sql.includes("'2026-11-02'")
    ? [{ net_revenue: "3021.00" }]
    : [{ net_revenue: "1536.00" }]);
  await assert.rejects(promoteToFile({ targetPath, cases, review, correction: wrongTime, db: dateAwareDb }), /SQL 结果不匹配/);
  assert.equal(await readFile(targetPath, "utf8"), initial);

  // Monthly trend passes with asc sort + month granularity, fails with desc sort.
  const trendCorrection = {
    reviewer: "reviewer-a",
    pattern: "trend",
    question: "按月查看华东2026年10月和11月销售总额趋势",
    keywords: ["按月", "趋势", "销售总额"],
    query: {
      mode: "new", metric: "gross_revenue", groupBy: ["order_date"], region: "east",
      time: { start: "2026-10-01", endExclusive: "2026-12-01" },
      granularity: "month", sort: { field: "order_date", direction: "asc" },
    },
    evidence: {
      columns: ["order_date", "gross_revenue"],
      rows: [["2026-10-01T00:00:00.000", "1585"], ["2026-11-01T00:00:00.000", "1500"]],
    },
  };
  const trendDb = fakeDb(() => [
    { order_date: "2026-10-01T00:00:00.000", gross_revenue: "1585.00" },
    { order_date: "2026-11-01T00:00:00.000", gross_revenue: "1500.00" },
  ]);
  const builtTrend = await buildPromotion(cases, examples, review, trendCorrection);
  await verifyPromotion(builtTrend, trendDb);
  await assert.rejects(
    promoteToFile({
      targetPath, cases, review,
      correction: { ...trendCorrection, query: { ...trendCorrection.query, sort: { field: "order_date", direction: "desc" } } },
      db: trendDb,
    }),
    /按维度正序/,
  );
  assert.equal(await readFile(targetPath, "utf8"), initial);

  // Region grouping passes with explicit ascending region sort.
  const regionCorrection = {
    reviewer: "reviewer-a",
    pattern: "comparison",
    question: "按区域列出2026年10月销售总额分布",
    keywords: ["按区域", "分布", "销售总额"],
    query: {
      mode: "new", metric: "gross_revenue", groupBy: ["region"],
      time: { month: "2026-10" }, sort: { field: "region", direction: "asc" },
    },
    evidence: {
      columns: ["region.id", "region.name", "gross_revenue"],
      rows: [["east", "华东", "1585"], ["south", "华南", "1400"]],
    },
  };
  const regionDb = fakeDb(() => [
    { "region.id": "east", "region.name": "华东", gross_revenue: "1585.00" },
    { "region.id": "south", "region.name": "华南", gross_revenue: "1400.00" },
  ]);
  const builtRegion = await buildPromotion(cases, examples, review, regionCorrection);
  await verifyPromotion(builtRegion, regionDb);

  // Unsupported composite groupBy / productId / multi-turn rejected directly.
  await assert.rejects(
    verifyPromotion({ ...builtRegion, state: { ...builtRegion.state, productId: "p01" } }, regionDb),
    /缺少独立 SQL/,
  );
  await assert.rejects(
    verifyPromotion({ ...builtRegion, example: { ...builtRegion.example, turns: [...builtRegion.example.turns, ...builtRegion.example.turns] } }, regionDb),
    /仅支持单轮新查询/,
  );
});

test("holdout source and holdout question collisions are rejected without writing or leaking holdout text", async (t) => {
  const { cases, examples, review } = syntheticFixture("synthetic-holdout-guard");
  const { targetPath, initial } = await withTempTarget(t, examples);
  const correction = {
    reviewer: "reviewer-a",
    pattern: "filter",
    question: holdoutSecretText,
    keywords: ["SYNTHETIC", "HOLDOUT"],
    query: { mode: "new", metric: "gross_revenue", region: "east", time: { month: "2026-10" } },
    evidence: { columns: ["gross_revenue"], rows: [["1585"]] },
  };
  const db = fakeDb(() => [{ gross_revenue: "1585.00" }]);

  for (const [badReview, badCorrection, expectedPattern] of [
    [{ ...review, suite: "holdout" }, { ...correction, question: "合法新问题2026年10月华东销售额" }, /holdout/],
    [{ ...review, caseId: holdoutSecretId }, { ...correction, question: "合法新问题2026年10月华东销售额" }, /holdout/],
    [review, correction, /重复/],
  ]) {
    let message = "";
    try {
      await promoteToFile({ targetPath, cases, review: badReview, correction: badCorrection, db });
      assert.fail("expected rejection");
    } catch (error) {
      message = String(error?.message ?? error);
    }
    assert.match(message, expectedPattern);
    assert.ok(!message.includes(holdoutSecretText));
    assert.ok(!message.includes(holdoutSecretId));
  }
  assert.equal(await readFile(targetPath, "utf8"), initial);
  assert.equal(db.calls.length, 0);
  await assert.rejects(access(targetPath + ".promoting"));
});
