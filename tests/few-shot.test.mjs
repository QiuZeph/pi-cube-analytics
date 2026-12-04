import assert from "node:assert/strict";
import { retrieveExamples } from "../src/application/few-shot.ts";
import { randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const example = (id, pattern, keywords) => ({ id, pattern, keywords, turns: [] });

test("few-shot selection ranks unique keyword matches and keeps one example per pattern", async () => {
  const { chooseExamples } = await import("../src/application/few-shot.ts");
  const examples = [
    example("single-ranking", "ranking", ["top", "ＴＯＰ", "Ｔｏｐ"]),
    example("strong-ranking", "ranking", ["top", "商品"]),
    example("comparison", "comparison", ["对比"]),
    example("trend", "trend", ["走势"]),
    example("filter", "filter", ["区域"]),
  ];
  const question = "ＴＯＰ 商品对比走势与区域";
  assert.deepEqual(chooseExamples(question, examples).map(({ id }) => id),
    ["strong-ranking", "comparison", "trend"]);
  assert.deepEqual(chooseExamples(question, examples, 1).map(({ id }) => id), ["strong-ranking"]);
  assert.deepEqual(chooseExamples(question, examples, 0), []);
  assert.deepEqual(chooseExamples("利润", [...examples, example("empty", "filter", ["  "])]), []);
});

test("sales examples cover four patterns with fixture results and a minimal follow-up", async () => {
  const { chooseExamples } = await import("../src/application/few-shot.ts");
  const { default: examples } = await import("../config/sales-exemplars.json", { with: { type: "json" } });
  const examplesByPattern = Object.fromEntries(examples.map((item) => [item.pattern, item]));
  assert.deepEqual(Object.keys(examplesByPattern).sort(), ["comparison", "filter", "ranking", "trend"]);
  assert.deepEqual(examplesByPattern.ranking.turns[0].evidence.rows.map(([id, , gross]) => [id, gross]),
    [["p04", "410"], ["p02", "325"], ["p03", "260"]]);
  const [first, followup] = examplesByPattern.comparison.turns;
  assert.deepEqual(first.evidence.rows, [["1400"]]);
  assert.deepEqual(followup.query, { mode: "followup", region: "east" });
  assert.deepEqual(followup.evidence.rows, [["1585"]]);
  assert.equal(chooseExamples("找出销售总额排行前三的产品", examples)[0]?.pattern, "ranking");
  assert.equal(chooseExamples("按月看华东净收入走势", examples)[0]?.pattern, "trend");
  assert.deepEqual(chooseExamples("收入", examples), []);
});

test("Few-shot evidence validation fails when independent SQL no longer matches the saved rows", async () => {
  const { checkExampleEvidence } = await import("../scripts/verification/stage3-mysql.mjs");
  const examples = [{ id: "january", turns: [{
    evidence: { columns: ["gross_revenue"], rows: [["12.35"]] },
  }] }];
  const sql = "SELECT '12.3500' AS gross_revenue";
  const evidence = { "january:1": { sql, rows: [{ gross_revenue: "12.3500" }] } };
  assert.equal(checkExampleEvidence(examples, evidence)[0].sql, sql);
  evidence["january:1"].rows[0].gross_revenue = "12.36";
  assert.throws(() => checkExampleEvidence(examples, evidence), /january:1/u);
  assert.throws(() => checkExampleEvidence(examples, {}), /january:1/u);
});

test("sales tracing links actual backend requests to one redacted, timed settled run", async () => {
  const { installSalesTracing } = await import("../src/adapters/pi/sales-tracing.ts");
  const file = join(tmpdir(), "pi-sales-trace-" + randomUUID() + ".jsonl");
  const handlers = new Map();
  const tracing = installSalesTracing({ on: (name, callback) => handlers.set(name, callback) }, "sales-v1", file);
  const emit = (type, fields = {}) => handlers.get(type)?.({ type, ...fields });
  const scope = { metric: "gross_revenue", groupBy: ["product"], region: "north", limit: 5 };
  const query = { measures: ["orders.gross_revenue"], limit: 6, headers: { Authorization: "secret-value" } };

  try {
    emit("before_agent_start", { messageType: "user", prompt: "继续这个查询" });
    tracing.setContext({ originalQuestion: "最低的区域有哪些商品", authorizedCandidates: [{ id: "gross_revenue", label: "销售总额" }],
      fewShotIds: ["south-october-product-ranking"] });
    emit("turn_start", { turnIndex: 0, timestamp: Date.now() });
    emit("message_end", { message: {
      role: "assistant", provider: "test", model: "local", responseId: "model-response-1",
      stopReason: "toolUse", durationMs: 8, content: [{ type: "text", text: "secret-value" }],
    } });
    emit("tool_execution_start", { toolCallId: "tool-1", toolName: "cube_query", args: { ...scope, apiKey: "secret-value" } });
    tracing.recordQuery({ requestId: "cube-1", step: "lowest_region", scope: { groupBy: ["region"] }, status: "result", durationMs: 4, rowCount: 1 });
    tracing.recordQuery({ requestId: "cube-2", step: "product_ranking", scope, status: "result", durationMs: 7, rowCount: 1 });
    emit("tool_execution_end", { toolCallId: "tool-1", toolName: "cube_query", durationMs: 12, isError: false, result: {
      details: { kind: "result", state: scope, requestId: "cube-2", steps: [
        { id: "lowest_region", requestId: "cube-1", state: { groupBy: ["region"] }, rows: [{ "region.id": "north" }], query },
        { id: "product_ranking", requestId: "cube-2", dependsOn: "lowest_region", state: scope, rows: [{}], query },
      ] },
    } });
    emit("tool_execution_start", { toolCallId: "tool-2", toolName: "cube_query", args: { mode: "new" } });
    emit("tool_execution_end", { toolCallId: "tool-2", toolName: "cube_query", durationMs: 1, isError: true, result: {
      details: { kind: "error", code: "INVALID_INPUT", requestId: "unused", message: "secret-value" },
    } });
    await emit("agent_settled", { aborted: false });

    const contents = await readFile(file, "utf8");
    assert.doesNotMatch(contents, /secret-value/u);
    assert.doesNotMatch(contents, /unused/u);
    const [trace, ...extra] = contents.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(extra, []);
    assert.match(trace.traceId, /^[0-9a-f-]{36}$/u);
    assert.equal(trace.catalogVersion, "sales-v1");
    assert.equal(trace.question, "继续这个查询");
    assert.equal(trace.originalQuestion, "最低的区域有哪些商品");
    assert.deepEqual(trace.authorizedCandidates, [{ id: "gross_revenue", label: "销售总额" }]);
    assert.deepEqual(trace.fewShotIds, ["south-october-product-ranking"]);
    assert.deepEqual(trace.requestIds, ["cube-1", "cube-2"]);
    assert.equal(trace.queryCount, 2);
    assert.deepEqual(trace.queries[1], { requestId: "cube-2", step: "product_ranking", scope, status: "result", durationMs: 7, rowCount: 1 });
    assert.equal(trace.tools[0].toolCallId, "tool-1");
    assert.equal(trace.tools[0].durationMs, 12);
    assert.equal(trace.tools[0].steps[0].confirmedRegion, "north");
    assert.deepEqual(trace.tools[0].steps[1], {
      id: "product_ranking", requestId: "cube-2", dependsOn: "lowest_region", scope,
      rowCount: 1, query: { measures: ["orders.gross_revenue"], limit: 6 },
    });
    assert.equal(trace.tools[1].errorCode, "INVALID_INPUT");
    assert.equal(trace.modelTurns[0].responseId, "model-response-1");
    assert.equal(trace.modelTurns[0].durationMs, 8);
  } finally {
    await unlink(file).catch((error) => { if (error.code !== "ENOENT") throw error; });
  }
});

test("Milvus failure reports a sanitized degradation while retaining keyword results", async () => {
  const example = { id: "sample", pattern: "filter", keywords: ["sample"], turns: [] };
  const events = [];
  const result = await retrieveExamples("vector", "sample", [example], async () => {
    throw new Error("sensitive");
  }, event => events.push(event));
  assert.deepEqual(result.chosen, [example]);
  assert.deepEqual(events, [{ kind: "degraded", stage: "retrieve", cause: "milvus_keyword_fallback" }]);
});
