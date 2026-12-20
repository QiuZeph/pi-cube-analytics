import assert from "node:assert/strict";
import test from "node:test";
import { auditEvidenceOf, hostError, publishOutcome } from "../src/adapters/pi/host-events.ts";

const result = {
  kind: "result", requestId: "58ca13a9-8d70-48ce-9300-2197d47f16b1", catalogVersion: "sales-v1",
  metric: { id: "gross_revenue", title: "销售总额", definition: "折前销售金额", unit: "元" },
  timezone: "Asia/Shanghai", regionLabel: "华东",
  state: { metric: "gross_revenue", groupBy: [], region: "east", time: { start: "2026-10-01", endExclusive: "2026-11-01" }, limit: 5 },
  columns: [{ key: "gross_revenue", title: "销售总额" }],
  rows: [{ gross_revenue: "2400.00", internal: "private-data" }], truncated: false,
  query: { measures: ["raw_private_member"], authorization: "private-credential" },
};

test("发布工具确认的金额和单位，丢弃模型编造的数值及内部查询", () => {
  const unverified = "销售总额（万元）为 240000.00。Authorization private-credential";
  const event = publishOutcome(result, unverified);
  assert.equal(event.type, "result");
  assert.match(event.message, /销售总额.*2400\.00\s*元/u);
  assert.deepEqual(event.columns, [{ key: "gross_revenue", title: "销售总额" }]);
  assert.deepEqual(event.rows, [{ gross_revenue: "2400.00" }]);
  assert.deepEqual(event.time, { start: "2026-10-01", endExclusive: "2026-11-01" });
  assert.equal(event.regionLabel, "华东");
  assert.doesNotMatch(JSON.stringify(event), /240000|万元|internal|private|authorization/i);
});

test("校验完整摘要，拒绝带额外主张的文本", () => {
  const verified = "销售总额为 2400.00 元。";
  assert.equal(publishOutcome(result, verified).message, verified);
  assert.equal(publishOutcome(result, verified + " 已覆盖全国。 ").message, "查询结果，" + verified);
});

test("两步结果暴露最低地区及依赖的可对账事实", () => {
  const event = publishOutcome({ ...result, steps: [
    { id: "lowest_region", requestId: "first", rows: [{ "region.id": "east", "region.name": "华东", gross_revenue: "500.00" }], query: result.query },
    { id: "product_ranking", requestId: result.requestId, dependsOn: "lowest_region", rows: result.rows, query: result.query },
  ] });
  assert.deepEqual(event.steps, [
    { id: "lowest_region", requestId: "first", region: { id: "east", label: "华东" }, value: "500.00" },
    { id: "product_ranking", requestId: result.requestId, dependsOn: "lowest_region" },
  ]);
  assert.doesNotMatch(JSON.stringify(event), /private|measures/);
});

test("失败回执 auditEvidenceOf 仅保留请求、目录、步骤标识与依赖，不泄露区域名、数值或查询正文", () => {
  assert.deepEqual(auditEvidenceOf(result), {
    requestId: result.requestId,
    catalogVersion: "sales-v1",
  });

  const twoStepResult = {
    ...result,
    steps: [
      { id: "lowest_region", requestId: "first", rows: [{ "region.id": "east", "region.name": "华东", gross_revenue: "500.00", internal: "secret-row" }], query: result.query },
      { id: "product_ranking", requestId: result.requestId, dependsOn: "lowest_region", rows: result.rows, query: result.query },
    ],
  };
  const audit = auditEvidenceOf(twoStepResult);
  assert.deepEqual(audit, {
    requestId: result.requestId,
    catalogVersion: "sales-v1",
    steps: [
      { id: "lowest_region", requestId: "first" },
      { id: "product_ranking", requestId: result.requestId, dependsOn: "lowest_region" },
    ],
  });
  for (const step of audit.steps) {
    assert.ok(Object.keys(step).every((key) => ["id", "requestId", "dependsOn"].includes(key)));
  }

  const errEvent = hostError("QUERY_FAILED", {
    stage: "plan", cause: "model_error", retryable: true, incomplete: true, audit,
  });
  const serialized = JSON.stringify(errEvent);
  assert.doesNotMatch(serialized, /华东|500\.00|2400\.00|secret-row|private|raw_private_member|"region"|"label"|"value"|"rows"|"scope"/u);

  // Non-result outcomes must not produce audit evidence
  assert.equal(auditEvidenceOf(undefined), undefined);
  assert.equal(auditEvidenceOf({ kind: "error", code: "FORBIDDEN", message: "denied" }), undefined);
  assert.equal(auditEvidenceOf({ kind: "cancelled" }), undefined);
  assert.equal(auditEvidenceOf({ kind: "candidates", candidates: [{ id: "gross_revenue", title: "销售总额" }] }), undefined);
  assert.equal(auditEvidenceOf({ kind: "clarification", field: "metric", message: "choose", options: [] }), undefined);
});

test("发布澄清选项而不复述工具消息中的原始提问", () => {
  const event = publishOutcome({
    kind: "clarification", field: "query", message: "原问题带有 private-credential",
    options: [{ id: "confirm", label: "确认执行", aliases: ["确认"] }],
  }, "private-credential");
  assert.equal(event.type, "clarification");
  assert.equal(event.field, "query");
  assert.deepEqual(event.options, [{ id: "confirm", label: "确认执行" }]);
  assert.doesNotMatch(JSON.stringify(event), /private-credential/);
});

test("发布一个稳定的业务错误代码，过滤工具和模型的详细错误", () => {
  const event = publishOutcome({ kind: "error", code: "FORBIDDEN", message: "private-credential" }, "private-credential");
  assert.equal(event.type, "error");
  assert.equal(event.code, "FORBIDDEN");
  assert.doesNotMatch(JSON.stringify(event), /private-credential/);
});

test("用目录名称显示缺少 label 的维度候选", () => {
  const event = publishOutcome({
    kind: "candidates", candidates: [{ id: "order_date", title: "下单时间", aliases: ["下单日期"] }],
  });
  assert.equal(event.type, "clarification");
  assert.deepEqual(event.options, [{ id: "order_date", label: "下单时间" }]);
});

test("chartHint falls back to table for scalar, empty, missing metric, and large categorical results", () => {
  const columns = [{ key: "region.id" }, { key: "region.name" }, ...result.columns];
  for (const fixture of [
    result,
    { ...result, columns, rows: [] },
    { ...result, columns: columns.slice(0, 2), rows: [{}, {}] },
    { ...result, columns, rows: Array.from({ length: 21 }, () => ({})) },
  ]) {
    assert.deepEqual(publishOutcome(fixture).chartHint, { type: "table" });
  }
});

test("chartHint prefers category labels and falls back to the first non-metric column", () => {
  const columns = [{ key: "region.id" }, { key: "region.name" }, ...result.columns, { key: "product.name" }];
  const rows = Array.from({ length: 20 }, () => ({ gross_revenue: "12.0000" }));
  const event = publishOutcome({ ...result, columns, rows });
  assert.deepEqual(event.chartHint, {
    type: "bar", xKey: "product.name", yKey: "gross_revenue", seriesLabel: "销售总额",
  });
  assert.equal(event.rows[0].gross_revenue, "12.0000");
  assert.equal(publishOutcome({ ...result, rows, columns: [{ key: "region.id" }, ...result.columns] }).chartHint.xKey, "region.id");
});

test("chartHint uses the date axis even for a series longer than 20 rows", () => {
  const columns = [{ key: "region.name" }, { key: "order_date" }, ...result.columns];
  const rows = Array.from({ length: 21 }, () => ({ gross_revenue: null }));
  assert.deepEqual(publishOutcome({ ...result, columns, rows }).chartHint,
    { type: "line", xKey: "order_date", yKey: "gross_revenue", seriesLabel: "销售总额" });
});
