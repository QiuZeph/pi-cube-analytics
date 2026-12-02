import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import config from "../config/catalog.sales.zh-CN.json" with { type: "json" };
import { createLocalMcpServer } from "../src/adapters/mcp/local-server.ts";
import { registerAnalyticsExtension } from "../src/adapters/pi/analytics-extension.ts";
import { buildCatalog } from "../src/infrastructure/cube/catalog.ts";
import { createLocalCubeClient } from "../src/infrastructure/cube/client.ts";
import { openReleaseStore } from "../src/infrastructure/release/mysql.ts";
import { makeReleaseSnapshot } from "../src/infrastructure/release/snapshot.ts";
import { connectElasticsearch, buildValuesIndex } from "../src/infrastructure/search/elasticsearch.ts";
import { createMilvusCatalogSearch } from "../src/infrastructure/search/milvus.ts";

test("live MCP and Pi switch releases while an in-flight Pi query retains its original version", {
  skip: process.env.VERIFY_CATALOG_CUTOVER !== "1",
}, async t => {
  const url = process.env.CATALOG_MYSQL_URL;
  assert.match(new URL(url).pathname, /_test$/u);
  assert.ok(!process.env.CATALOG_SEARCH_PREVIEW_RELEASE);
  const store = openReleaseStore(url);
  t.after(() => store.close());
  await store.migrate();
  const original = await store.head();
  if (original.id) t.after(async () => {
    const restore = openReleaseStore(url);
    try { await restore.rollback(original.id, await restore.head(), async () => {}); }
    finally { await restore.close(); }
  });
  const cube = createLocalCubeClient();
  const es = connectElasticsearch(process.env.CATALOG_ELASTICSEARCH_URL);
  const milvus = createMilvusCatalogSearch({ url: process.env.MILVUS_URL });
  const stamp = randomUUID().slice(0, 8);
  async function stage(suffix, products) {
    const id = "cutover-" + stamp + "-" + suffix;
    const changed = structuredClone(config);
    changed.metrics.find(metric => metric.id === "net_revenue").aliases.push("验收收入" + suffix);
    const catalog = buildCatalog(changed, await cube.meta());
    await store.stage(id, makeReleaseSnapshot(catalog, "cutover-test", products));
    await store.buildIndex(id, "elasticsearch", (snapshot, release, attempt) => buildValuesIndex(es, snapshot.values, release, attempt));
    await store.buildIndex(id, "milvus", milvus.buildIndex);
    return id;
  }
  const a = await stage("a", [{ id: "p01", label: "键盘" }]);
  await store.publish(a);
  const token = randomBytes(32).toString("base64url");
  const server = (await createLocalMcpServer(JSON.stringify([{ subject: "cutover", token, regions: ["east"], accessTags: ["sales"] }]))).listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = new Client({ name: "cutover-check", version: "1" });
  t.after(async () => {
    await client.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + server.address().port + "/mcp"), {
    requestInit: { headers: { Authorization: "Bearer " + token } },
  }));
  const call = async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
  const productQuery = { metric: "net_revenue", productId: "p01", time: { month: "2026-10" } };
  const baseline = await call("cube_query", productQuery);
  assert.equal(Number(baseline.rows[0].net_revenue), 285);
  const handlers = new Map();
  const tools = new Map();
  await registerAnalyticsExtension({
    on(event, handler) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
    registerTool(tool) { tools.set(tool.name, tool); },
    appendEntry() {},
  }, { profile: "sales", identity: { subject: "cutover-pi", regions: ["east"], accessTags: ["sales"] }, lookupExamples: async () => [] });
  t.after(async () => { for (const handler of handlers.get("session_shutdown") ?? []) await handler(); });
  const executePi = async () => {
    for (const handler of handlers.get("message_start")) {
      await handler({ message: { role: "user", content: "查 2026 年 10 月华东 p01 的净收入" } });
    }
    return (await tools.get("cube_query").execute(randomUUID(), { mode: "new", ...productQuery }, new AbortController().signal)).details;
  };
  const b = await stage("b", [{ id: "p02", label: "鼠标" }]);
  const fetchOriginal = globalThis.fetch;
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let blocked = false;
  globalThis.fetch = async (url, init) => {
    if (!blocked && String(url).endsWith("/cubejs-api/v1/load")) {
      blocked = true;
      started.resolve();
      await resume.promise;
    }
    return fetchOriginal(url, init);
  };
  const pending = executePi();
  let finished;
  try {
    await Promise.race([started.promise, pending.then(() => { throw new Error("Pi 已结束，未发起 Cube 查询"); })]);
    await store.publish(b);
  } finally {
    globalThis.fetch = fetchOriginal;
    resume.resolve();
    finished = await pending;
  }
  assert.equal(finished.kind, "result", finished.message);
  assert.equal(finished.catalogVersion, baseline.catalogVersion);
  assert.deepEqual(finished.rows, baseline.rows);
  assert.equal((await executePi()).code, "INVALID_INPUT");
  const next = await call("cube_query", { ...productQuery, productId: "p02" });
  assert.equal(next.kind, "result");
  assert.notEqual(next.catalogVersion, baseline.catalogVersion);
  assert.equal((await call("cube_query", productQuery)).code, "INVALID_INPUT");
  await store.rollback(a, await store.head(), async snapshot => { buildCatalog(snapshot.catalog, await cube.meta()); });
  const restored = await call("cube_query", productQuery);
  assert.equal(restored.catalogVersion, baseline.catalogVersion);
  assert.deepEqual(restored.rows, baseline.rows);
  assert.equal((await executePi()).catalogVersion, baseline.catalogVersion);
});
