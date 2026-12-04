import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import config from "../config/catalog.sales.zh-CN.json" with { type: "json" };
import { createPiMcpClient } from "../src/adapters/pi/mcp-client.ts";
import { QueryError } from "../src/domain/query-state.ts";
import { createAnalytics } from "../src/application/analytics.ts";
import { createCubeAnalytics } from "../src/infrastructure/cube/analytics-data.ts";

const identity = { subject: "pi-east", accessTags: ["sales"], regions: ["east"] };
const state = {
  metric: "gross_revenue", time: { start: "2026-10-01", endExclusive: "2026-11-01" },
  groupBy: ["region"], limit: 5,
};
const snapshot = {
  ...config, version: "mcp-fixture",
  metrics: config.metrics.map((metric) => ({ ...metric, title: metric.aliases[0] })),
};

function createClient(t, load, scope = identity) {
  const data = createCubeAnalytics(snapshot, load);
  const client = createPiMcpClient(() =>
    createAnalytics({ catalog: data.catalog, data, identity: scope ?? undefined, accessTags: ["sales"], now: () => new Date() }));
  t.after(() => client.close());
  return client;
}

test("Pi's MCP client carries the authorized scope, exact amount and Cube request ID", async (t) => {
  const calls = [];
  const client = createClient(t, async (query, options) => {
    calls.push({ query, options });
    return [{ "sales_gross.region_id": "east", "sales_gross.region_name": "华东", "sales_gross.gross_revenue": "12.34" }];
  });
  const signal = new AbortController().signal;
  const options = { requestId: randomUUID(), signal };
  const metrics = await client.search("收入", "metric", undefined, signal);
  assert.equal(metrics.ambiguous, true);
  const dims = await client.search("区域", "dimension", state.metric, signal);
  assert.deepEqual(dims.candidates[0].values.map(({ id }) => id), ["east"]);
  const table = await client.execute(state, options);
  assert.equal(table.rows[0].gross_revenue, "12.34");
  assert.equal(calls[0].options.requestId, options.requestId);
  assert.deepEqual(table.query, calls[0].query);
  assert.deepEqual(table.cubeQuery, calls[0].query);
  assert.equal(table.query.order, undefined, "撤销排序时不能由 MCP 重新加上默认排序");
  assert.deepEqual(calls[0].options.allowedRegions, ["east"]);
  await assert.rejects(client.execute({ ...state, region: "south" }, options), { code: "FORBIDDEN" });
  assert.equal(calls.length, 1);
});

test("Pi can submit an explicit region already resolved from the user's turn", async (t) => {
  const client = createClient(t, async (query) => {
    assert.deepEqual(query.filters.find(({ member }) => member === "sales_gross.region_id").values, ["north"]);
    return [];
  }, null);
  const options = { requestId: randomUUID(), signal: new AbortController().signal };
  assert.deepEqual((await client.execute({ ...state, region: "north" }, options)).rows, []);
});

test("cancelling Pi's MCP call aborts the Cube request and the next call can still query", { timeout: 5000 }, async (t) => {
  const started = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  let calls = 0;
  const client = createClient(t, async (_query, { signal, requestId }) => {
    if (++calls === 1) {
      started.resolve(requestId);
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      cancelled.resolve(requestId);
    }
    return [];
  });
  const abort = new AbortController();
  const requestId = randomUUID();
  const result = assert.rejects(client.execute(state, { requestId, signal: abort.signal }), { name: "AbortError", requestId });
  assert.equal(await Promise.race([started.promise, result]), requestId);
  abort.abort();
  await result;
  assert.equal(await cancelled.promise, requestId);
  assert.deepEqual((await client.execute(state, { requestId: randomUUID(), signal: new AbortController().signal })).rows, []);
});

test("Pi's in-process MCP preserves the downstream lock-wait classification", async t => {
  const client = createClient(t, async () => {
    throw new QueryError("QUERY_TIMEOUT", "查询执行超时，请重试。", undefined, "lock_wait");
  });
  const options = { requestId: randomUUID(), signal: new AbortController().signal };
  await assert.rejects(client.execute(state, options), { code: "QUERY_TIMEOUT", timeoutCause: "lock_wait" });
});
