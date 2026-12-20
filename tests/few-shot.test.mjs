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
  assert.equal(examples.length, 12);
  const examplesById = Object.fromEntries(examples.map((item) => [item.id, item]));
  assert.deepEqual(examplesById["north-october-gross-total"].turns[0].evidence.rows, [["305"]]);
  assert.deepEqual(examplesById["north-october-net-month"].turns[0].evidence.rows,
    [["2026-10-01T00:00:00.000", "290"]]);
  assert.deepEqual(examplesById["south-october-product-ranking"].turns[0].evidence.rows.map(([id, , gross]) => [id, gross]),
    [["p04", "410"], ["p02", "325"], ["p03", "260"]]);
  const [first, followup] = examplesById["south-to-east-october-gross-comparison"].turns;
  assert.deepEqual(first.evidence.rows, [["1400"]]);
  assert.deepEqual(followup.query, { mode: "followup", region: "east" });
  assert.deepEqual(followup.evidence.rows, [["1585"]]);
  for (const [metric, label] of [["gross_revenue", "销售额"], ["net_revenue", "净收入"], ["discount_rate", "折扣率"]]) {
    const eligible = examples.filter(({ turns }) => turns[0].query.metric === metric);
    for (const [pattern, question] of [
      ["filter", "华北的" + label + "是多少"],
      ["trend", "按月看" + label + "走势"],
      ["ranking", label + "最高的商品排名"],
      ["comparison", "换成华东作对比"],
    ]) {
      assert.equal(chooseExamples(question, eligible)[0]?.pattern, pattern, metric + ":" + pattern);
    }
  }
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

test("vector lookup filters finite cosine hits at the default or configured minimum", async (t) => {
  const { createVectorExampleLookup } = await import("../src/infrastructure/search/few-shot-vectors.ts");
  const previous = process.env.FEW_SHOT_MIN_SIMILARITY;
  t.after(() => {
    if (previous === undefined) delete process.env.FEW_SHOT_MIN_SIMILARITY;
    else process.env.FEW_SHOT_MIN_SIMILARITY = previous;
  });
  const hits = [
    { exampleId: "above", distance: 0.9 }, { exampleId: "equal", distance: 0.55 },
    { exampleId: "below", distance: 0.549 }, { exampleId: "invalid", distance: Infinity },
    { exampleId: "nan", distance: NaN },
  ];
  const ids = hits.map(({ exampleId }) => exampleId);
  const openIndex = async () => ({
    collectionName: "test",
    request: async () => hits,
    embedder: { embed: async () => [1] },
  });
  delete process.env.FEW_SHOT_MIN_SIMILARITY;
  assert.deepEqual(await createVectorExampleLookup(undefined, openIndex)("sample", ids), ["above", "equal"]);
  process.env.FEW_SHOT_MIN_SIMILARITY = "0.9";
  assert.deepEqual(await createVectorExampleLookup(undefined, openIndex)("sample", ids), ["above"]);
  for (const invalid of ["", " ", "NaN", "Infinity", "-0.1", "1.01"]) {
    process.env.FEW_SHOT_MIN_SIMILARITY = invalid;
    assert.throws(() => createVectorExampleLookup(), /FEW_SHOT_MIN_SIMILARITY/u);
  }
});

test("index build waits for a newly loaded collection to return its stored vector", async () => {
  const { buildExampleIndex } = await import("../src/infrastructure/search/few-shot-vectors.ts");
  let searches = 0;
  const result = await buildExampleIndex(async () => ({
    collectionName: "fresh_examples",
    dimensions: 2,
    embedder: { embed: async () => [1, 0] },
    async request(operation, body) {
      switch (operation) {
        case "collections/has": return { has: false };
        case "collections/create":
        case "collections/load": return {};
        case "entities/upsert": return { upsertCount: body.data.length };
        case "entities/search":
          return ++searches === 1 ? [] : [{ exampleId: "north-october-gross-total", distance: 1 }];
        default: assert.fail("Unexpected Milvus operation: " + operation);
      }
    },
  }));
  assert.deepEqual(result, { collectionName: "fresh_examples", count: 12 });
});

test("all saved example rows reconcile with the seeded sales schema and SQL", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { checkExampleEvidence, exampleAnswerStatements } = await import("../scripts/verification/stage3-mysql.mjs");
  const { default: examples } = await import("../config/sales-exemplars.json", { with: { type: "json" } });
  const readSql = (name) => readFile(new URL("../db/mysql/" + name, import.meta.url), "utf8");
  const [schema, seed] = await Promise.all([readSql("002-business.sql"), readSql("003-demo.sql")]);
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("ATTACH DATABASE ':memory:' AS sales");
    // This fixture compares local civil times. The seed, filter bounds and month grouping use the same fixed +08:00 offset.
    db.function("CONVERT_TZ", (value, from, to) => {
      assert.ok((from === "+08:00" && to === "+00:00") || (from === "+00:00" && to === "+08:00"));
      return value.length === 10 ? value + " 00:00:00" : value;
    });
    db.function("DATE_FORMAT", (value, format) => {
      assert.equal(format, "%Y-%m-01T00:00:00.000");
      return value.slice(0, 7) + "-01T00:00:00.000";
    });
    for (const [statement] of schema.matchAll(/^CREATE TABLE sales\.[^;]+;/gmu)) {
      db.exec(statement.replace(/REFERENCES sales\./gu, "REFERENCES ").replace(/, INDEX\(region_id,order_date\)/gu, ""));
    }
    for (const [statement] of seed.matchAll(/^INSERT INTO sales\.[\s\S]+?(?=ON DUPLICATE KEY UPDATE)/gmu)) {
      db.exec(statement);
    }
    const answers = Object.fromEntries(Object.entries(exampleAnswerStatements).map(([id, sql]) => [id, {
      sql,
      rows: db.prepare(sql).all().map(row => Object.fromEntries(Object.entries(row).map(([key, value]) =>
        [key, typeof value === "number" ? String(value) : value]))),
    }]));
    assert.equal(checkExampleEvidence(examples, answers).length, 15);
  } finally {
    db.close();
  }
});

test("Cube discount formula returns null at zero gross and rounds the aggregate percentage", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const yaml = await readFile(new URL("../cube/model/cubes/sales_items.yml", import.meta.url), "utf8");
  const formula = /- name: discount_rate\s+[^\n]+\s+[^\n]+\s+sql: "([^"]+)"/u.exec(yaml)?.[1];
  assert.ok(formula, "missing Cube discount_rate SQL");
  const sql = formula.replaceAll("{gross_revenue}", "gross").replaceAll("{net_revenue}", "net");
  const db = new DatabaseSync(":memory:");
  try {
    const compute = db.prepare("SELECT " + sql + " AS rate FROM (SELECT ? AS gross, ? AS net)");
    assert.equal(compute.get(0, 0).rate, null);
    assert.equal(compute.get(305, 290).rate, 4.92);
  } finally {
    db.close();
  }
});

test("query shape is opt-in and precedes pattern and K truncation across recall paths", async () => {
  const library = (await import("../config/sales-exemplars.json", { with: { type: "json" } })).default;
  for (const metric of ["gross_revenue", "net_revenue"]) {
    const candidates = library.filter(e => e.turns[0].query.metric === metric);
    for (const examples of [candidates, candidates.toReversed()]) {
      for (const [question, pattern] of [["按月汇总趋势", "trend"], ["商品排名前四", "ranking"],
        ["换到华东", "comparison"], ["合计多少", "filter"], ["最低区域的商品前五", undefined]]) {
        for (const mode of ["keyword", "vector", "fallback"]) {
          const result = await retrieveExamples(mode === "keyword" ? mode : "vector", question, examples, async (_, ids) => {
            if (mode === "fallback") throw Error();
            return ["outside", ...ids, ...ids];
          }, undefined, "compatible");
          assert.equal(result.chosen[0]?.pattern, pattern, metric + "/" + mode + "/" + question);
          assert.ok(!result.recalled.includes("outside"));
        }
      }
    }
  }
  const empty = await retrieveExamples("vector", "按月趋势", library, async () => [], undefined, "compatible");
  assert.deepEqual(empty.chosen, []);
  assert.equal(empty.source, "vector");
});
