import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import config from "../config/catalog.sales.zh-CN.json" with { type: "json" };
import { createLocalAuth } from "../src/adapters/http/identity-config.ts";
import { createMcpHttpServer } from "../src/adapters/mcp/http.ts";
import { createAnalytics } from "../src/application/analytics.ts";
import { createCubeAnalytics } from "../src/infrastructure/cube/analytics-data.ts";

const users = ["east", "south", "unlicensed"].map((subject) => ({
  subject, token: randomBytes(32).toString("base64url"),
  regions: [subject === "unlicensed" ? "east" : subject], accessTags: subject === "unlicensed" ? [] : ["sales"],
}));
const input = { metric: "gross_revenue", time: { month: "2026-10" }, groupBy: ["region"] };

async function start(t, load, recordTrace) {
  const server = createMcpHttpServer({
    recordTrace,
    auth: createLocalAuth(JSON.stringify(users)),
    createApp(identity) {
      const snapshot = {
        ...config, version: "mcp-fixture",
        metrics: config.metrics.map((metric) => ({ ...metric, title: metric.aliases[0] })),
      };
      const data = createCubeAnalytics(snapshot, (query, options) => load(identity, query, options));
      return createAnalytics({ catalog: data.catalog, accessTags: identity.accessTags, identity, data, now: () => new Date() });
    },
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const url = new URL("http://127.0.0.1:" + server.address().port + "/mcp");
  async function connect(user) {
    const client = new Client({ name: "mcp-check", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: "Bearer " + user.token } },
    });
    t.after(() => client.close());
    await client.connect(transport);
    assert.equal(transport.sessionId, undefined);
    return client;
  }
  return { url, connect };
}

test("external MCP traces include outcomes and request IDs without request data", async t => {
  const traces = [];
  const { url, connect } = await start(t, async () => [{ "sales_gross.gross_revenue": "12.34" }], trace => traces.push(trace));
  const east = await connect(users[0]);
  const result = await east.callTool({ name: "cube_query", arguments: input });
  assert.equal(result.structuredContent.kind, "result");
  const denied = await fetch(url, { method: "POST" });
  assert.equal(denied.status, 401);
  const deniedId = denied.headers.get("x-trace-id");
  await denied.arrayBuffer();
  assert.ok(deniedId);
  assert.equal(traces.length, 2);
  const success = traces.find(trace => trace.outcome === "result");
  assert.equal(success.source, "mcp");
  assert.equal(success.queries[0].requestId, result.structuredContent.requestId);
  assert.equal(traces.find(trace => trace.traceId === deniedId).httpStatus, 401);
  assert.ok(!JSON.stringify(traces).includes(users[0].token));
  assert.ok(!JSON.stringify(traces).includes("12.34"));
});

test("MCP discovers read-only tools, restricts dimensions and returns structured query results per identity", async (t) => {
  const calls = [];
  const { url, connect } = await start(t, (identity, query) => {
    calls.push([identity.subject, query]);
    const region = query.filters.find(({ member }) => member === "sales_gross.region_id").values[0];
    return [{ "sales_gross.region_id": region, "sales_gross.region_name": region, "sales_gross.gross_revenue": "12.34" }];
  });
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { Origin: "https://invalid.example", Authorization: "Bearer " + users[0].token } })).status, 403);
  const east = await connect(users[0]);
  const south = await connect(users[1]);
  const unlicensed = await connect(users[2]);
  const { tools } = await east.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), ["cube_dimensions", "cube_query", "cube_search"]);
  assert.ok(tools.every(({ annotations }) => annotations?.readOnlyHint));
  const call = (client, name, args) => client.callTool({ name, arguments: args });

  const metrics = await call(east, "cube_search", { term: "收入" });
  assert.equal(metrics.structuredContent.ambiguous, true);
  assert.deepEqual(metrics.structuredContent.candidates.map(({ id }) => id).sort(), ["gross_revenue", "net_revenue"]);
  assert.deepEqual((await call(unlicensed, "cube_search", { term: "销售额" })).structuredContent.candidates, []);
  const dims = await call(east, "cube_dimensions", { metric: input.metric });
  assert.deepEqual(dims.structuredContent.candidates.find(({ id }) => id === "region").values.map(({ id }) => id), ["east"]);
  assert.equal((await call(unlicensed, "cube_dimensions", { metric: input.metric })).structuredContent.code, "FORBIDDEN");

  for (const [client, id] of [[east, "east"], [south, "south"]]) {
    const suppliedId = randomUUID();
    const result = await client.callTool({
      name: "cube_query", arguments: { ...input, region: id }, _meta: { "analytics/requestId": suppliedId },
    });
    assert.equal(result.structuredContent.kind, "result", JSON.stringify(result));
    assert.notEqual(result.structuredContent.requestId, suppliedId);
    assert.equal(result.structuredContent.rows[0]["region.id"], id);
    assert.equal(result.structuredContent.rows[0].gross_revenue, "12.34");
    assert.equal(result.structuredContent.metric.unit, "CNY");
    assert.doesNotMatch(JSON.stringify(result), /sales_gross|sales_net|sales_items|sales_orders|credential/u);
  }
  assert.equal((await call(east, "cube_query", { ...input, region: "south" })).structuredContent.code, "FORBIDDEN");
  assert.equal((await call(east, "cube_query", { ...input, metric: "收入" })).structuredContent.kind, "clarification");
  assert.equal((await call(east, "cube_query", { ...input, time: { month: "2026-02", start: "2026-01-01" } })).isError, true);
  assert.equal((await call(east, "cube_query", { ...input, sql: "select 1", regions: ["south"] })).isError, true);
  assert.deepEqual(calls.map(([id]) => id), ["east", "south"]);
});

test("disconnecting from the MCP HTTP response cancels the active data request", async (t) => {
  const started = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const { url } = await start(t, async (_identity, _query, { signal }) => {
    started.resolve();
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    cancelled.resolve();
    return [];
  });
  const abort = new AbortController();
  const request = fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + users[0].token, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
    },
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(2000)]),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "cube_query", arguments: input } }),
  });
  const expected = assert.rejects(request, { name: "AbortError" });
  await Promise.race([started.promise, expected]);
  abort.abort();
  await expected;
  const timeout = AbortSignal.timeout(2000);
  await Promise.race([cancelled.promise, new Promise((_, reject) => timeout.addEventListener("abort", () => reject(timeout.reason), { once: true }))]);
});
