import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import config from "../config/catalog.sales.zh-CN.json" with { type: "json" };
import { writeCatalogSnapshot } from "../src/infrastructure/cube/catalog.ts";
import { registerAnalyticsExtension } from "../src/adapters/pi/analytics-extension.ts";

async function setup(t, identity = { subject: "test", regions: ["east", "north"], accessTags: ["sales"] }, loadSearch) {
  const env = {
    CUBE_URL: "http://cube.test", CUBEJS_API_SECRET: "fixture-only", CATALOG_ELASTICSEARCH_URL: undefined,
    MILVUS_URL: undefined, ANALYTICS_REDIS_URL: undefined, ANALYTICS_FEW_SHOT: "vector",
  };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  const handlers = new Map();
  const tools = new Map();
  const retrieved = [];
  const queries = [];
  const tracePath = fileURLToPath(new URL("../.pi-local/sales/u2-" + randomUUID() + ".jsonl", import.meta.url));
  const snapshotPath = join(tmpdir(), "pi-sales-catalog-" + randomUUID() + ".json");
  const cubes = config.metrics.map(({ view, member, aliases }) => ({
    measures: [{ name: member, type: "number", title: aliases[0], description: "测试目录口径" }],
    dimensions: config.dimensions.flatMap(({ members }) => members.map(({ member, type }) => ({ name: view + "." + member, type }))),
  }));
  await writeCatalogSnapshot(snapshotPath, config, { cubes });
  t.after(() => unlink(snapshotPath));
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/meta")) return Response.json({ cubes });
    assert.ok(url.endsWith("/load"));
    queries.push(JSON.parse(options.body).query);
    if (queries.at(-1).dimensions?.includes("sales_gross.region_id")) {
      return Response.json({ data: [{ "sales_gross.region_id": "east", "sales_gross.region_name": "华东",
        "sales_gross.gross_revenue": "305" }] });
    }
    return Response.json({ data: [{ "sales_gross.gross_revenue": "305" }] });
  });
  const emit = async (type, event) => {
    let output;
    for (const handler of handlers.get(type) ?? []) output = await handler({ type, ...event }) ?? output;
    return output;
  };
  t.after(async () => {
    await emit("session_shutdown", {});
    await unlink(tracePath).catch(error => { if (error.code !== "ENOENT") throw error; });
  });
  await registerAnalyticsExtension({
    on(event, handler) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
    registerTool(tool) { tools.set(tool.name, tool); },
    appendEntry() {},
    setActiveTools() {},
  }, {
    profile: "sales", identity, tracePath, snapshotPath, loadSearch,
    lookupExamples: async (question, ids) => {
      retrieved.push({ question, ids });
      return [...ids, "south-october-product-ranking"];
    },
  });
  const start = async (prompt) => {
    await emit("before_agent_start", { messageType: "user", prompt, systemPromptOptions: {} });
    await emit("message_start", { message: { role: "user", content: prompt } });
  };
  const context = () => emit("context_with_system", { messages: [{ role: "system", sections: {} }] });
  const query = async (input) => (await tools.get("cube_query").execute("test-query", input, new AbortController().signal)).details;
  return {
    start, context, query, queries, retrieved,
    async settle() { await emit("agent_settled", { aborted: false }); },
    async trace() { return JSON.parse((await readFile(tracePath, "utf8")).trim().split("\n").at(-1)); },
  };
}

test("Pi injects authorized few-shot examples before the first query, once, and traces their IDs", async (t) => {
  const app = await setup(t);
  const question = "2026 年 10 月华北的销售总额是多少";
  await app.start(question);
  assert.equal(app.retrieved[0]?.question, question);
  const { ids } = app.retrieved[0];
  assert.ok(ids.includes("north-october-gross-total"));
  assert.ok(!ids.includes("south-october-product-ranking"));
  assert.ok(!ids.includes("south-to-east-october-gross-comparison"));
  assert.ok(!ids.includes("north-october-net-month"));
  const prompt = (await app.context()).messages[0].sections.analyticsExamples;
  assert.match(prompt, /严禁照抄/);
  assert.match(prompt, /gross_revenue/);
  assert.doesNotMatch(prompt, /net_revenue|华南/);
  assert.equal(await app.context(), undefined);
  const outcome = await app.query({ mode: "new", metric: "gross_revenue", time: { month: "2026-10" } });
  assert.equal(outcome.kind, "result", outcome.code);
  assert.equal(app.queries.length, 1);
  await app.settle();
  const trace = await app.trace();
  assert.equal(trace.fewShotSource, "vector");
  assert.deepEqual(trace.fewShotRecalledIds, ids);
  assert.deepEqual(trace.fewShotIds, ids);
});

test("Pi caps prompt injection at the evaluation k while preserving recalled IDs", async (t) => {
  const previous = process.env.ANALYTICS_FEW_SHOT_K;
  process.env.ANALYTICS_FEW_SHOT_K = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.ANALYTICS_FEW_SHOT_K;
    else process.env.ANALYTICS_FEW_SHOT_K = previous;
  });
  const app = await setup(t);
  await app.start("2026 年 10 月华北的销售总额是多少");
  const prompt = (await app.context()).messages[0].sections.analyticsExamples;
  assert.equal(JSON.parse(prompt.slice(prompt.indexOf("\n[") + 1)).length, 1);
  await app.settle();
  const trace = await app.trace();
  assert.ok(trace.fewShotRecalledIds.length > 1);
  assert.equal(trace.fewShotIds.length, 1);
});

test("Pi skips few-shot recall for ambiguous, unknown, and out-of-scope questions", async (t) => {
  const app = await setup(t);
  for (const prompt of ["华北十月收入是多少", "华北十月利润排名", "华北十月退货率", "华南销售额最高的商品"]) {
    await app.start(prompt);
    assert.equal(await app.context(), undefined);
    await app.settle();
    assert.deepEqual((await app.trace()).fewShotRecalledIds, []);
  }
  assert.deepEqual(app.retrieved, []);
});

test("Pi inherits a verified metric for a region-only follow-up but skips unsupported metric changes", async (t) => {
  const app = await setup(t);
  await app.start("2026 年 10 月华北的销售总额");
  assert.equal((await app.query({ mode: "new", metric: "gross_revenue", time: { month: "2026-10" } })).kind, "result");
  await app.settle();
  await app.start("改看华东");
  assert.equal(app.retrieved.at(-1)?.question, "改看华东");
  assert.ok(await app.context());
  await app.settle();
  for (const prompt of ["改看利润", "改看华东退款率", "改看华东的客单价", "新问题：华东是多少"]) {
    await app.start(prompt);
    assert.equal(await app.context(), undefined);
    await app.settle();
  }
  assert.equal(app.retrieved.length, 2);
});

test("Pi skips few-shot recall when the identity lacks access to the named metric", async (t) => {
  const app = await setup(t, { subject: "test", regions: ["north"], accessTags: [] });
  await app.start("2026 年 10 月华北的销售总额是多少");
  assert.equal(await app.context(), undefined);
  assert.deepEqual(app.retrieved, []);
  await app.settle();
  const { authorizedCandidates, fewShotIds } = await app.trace();
  assert.deepEqual(authorizedCandidates, []);
  assert.deepEqual(fewShotIds, []);
});

test("no prompt write means zero actual examples, even after selection", async t => {
  const app = await setup(t);
  await app.start("华北十月销售总额是多少");
  await app.settle();
  const trace = await app.trace();
  assert.equal(trace.selection.fewShotDecision, "not_injected");
  assert.ok(trace.selection.fewShotSelectedIds.length);
  assert.deepEqual(trace.fewShotIds, []);
});

test("a catalog switch after selection discards stale examples before writing the prompt", async t => {
  let version = 0;
  const app = await setup(t, undefined, async () => {
    version++;
    return { catalog: { ...config, version: String(version),
      metrics: config.metrics.filter(m => version === 1 || m.id !== "gross_revenue").map(m => ({ ...m, title: m.aliases[0] })) } };
  });
  await app.start("华北十月销售总额是多少");
  assert.equal(await app.context(), undefined);
  await app.settle();
  const trace = await app.trace();
  assert.ok(trace.selection.fewShotSelectedIds.length);
  assert.equal(trace.selection.fewShotDecision, "catalog_changed");
  assert.equal(trace.catalogVersion, "2");
  assert.deepEqual(trace.fewShotIds, []);
});

test("a release digest change after selection discards stale examples and compatible strategy suppresses two-step misleading examples", async t => {
  let digest = "rel-1";
  const app = await setup(t, undefined, async () => ({
    releaseDigest: digest,
    catalog: { ...config, version: "same-v1", metrics: config.metrics.map(m => ({ ...m, title: m.aliases[0] })) },
  }));
  // Switch releaseDigest between before_agent_start and message_start.
  await app.start("华北十月销售总额是多少");
  digest = "rel-2";
  // Trigger a second user message_start with a fresh releaseDigest on next turn.
  assert.ok(await app.context());
  assert.equal(await app.context(), undefined);
  await app.settle();
  const firstTrace = await app.trace();
  assert.equal(firstTrace.selection.fewShotDecision, "injected");
  assert.equal(firstTrace.fewShotIds.length, firstTrace.selection.fewShotSelectedIds.length);

  // Now simulate releaseDigest changing mid-turn before context_with_system.
  let call = 0;
  const switching = await setup(t, undefined, async () => {
    call++;
    return {
      releaseDigest: "rel-" + call,
      catalog: { ...config, version: "same-v1", metrics: config.metrics.map(m => ({ ...m, title: m.aliases[0] })) },
    };
  });
  await switching.start("华北十月销售总额是多少");
  assert.equal(await switching.context(), undefined);
  await switching.settle();
  const switchedTrace = await switching.trace();
  assert.equal(switchedTrace.selection.fewShotDecision, "catalog_changed");
  assert.deepEqual(switchedTrace.fewShotIds, []);

  // Compatible strategy records recalled candidates but injects zero examples for lowest-region two-step requests.
  const previous = process.env.ANALYTICS_FEW_SHOT_STRATEGY;
  process.env.ANALYTICS_FEW_SHOT_STRATEGY = "compatible";
  t.after(() => {
    if (previous === undefined) delete process.env.ANALYTICS_FEW_SHOT_STRATEGY;
    else process.env.ANALYTICS_FEW_SHOT_STRATEGY = previous;
  });
  const compat = await setup(t, { subject: "test", regions: ["east", "south"], accessTags: ["sales"] });
  await compat.start("2026年10月销售额最低的区域及其排名前五的商品");
  assert.equal(await compat.context(), undefined);
  await compat.settle();
  const compatTrace = await compat.trace();
  assert.ok(compatTrace.fewShotRecalledIds.length > 0);
  assert.equal(compatTrace.selection.fewShotDecision, "incompatible");
  assert.deepEqual(compatTrace.fewShotIds, []);
});

test("Pi 区域计划向 Cube 传递最高区域并跟踪步骤依赖", async t => {
  const session = await setup(t);
  await session.start("2026年10月销售额最高的区域中销售额最低的三种商品");
  const result = await session.query({ plan: {
    kind: "region_products", metric: "gross_revenue", time: { month: "2026-10" }, limit: 3,
    selectRegion: { direction: "desc" }, rankProducts: { direction: "asc", regionFrom: "selectRegion.id" },
  } });
  await session.settle();
  assert.equal(result.kind, "result");
  assert.equal(session.queries.length, 2);
  const [first, second] = session.queries;
  assert.equal(first.order["sales_gross.gross_revenue"], "desc");
  assert.equal(second.order["sales_gross.gross_revenue"], "asc");
  assert.ok(second.filters.some(filter => filter.member === "sales_gross.region_id"
    && filter.values.length === 1 && filter.values[0] === "east"));
  assert.equal(result.steps[1].dependsOn, "top_region");
  const trace = await session.trace();
  assert.deepEqual(trace.queries.map(q => q.step), ["top_region", "product_ranking"]);
});
