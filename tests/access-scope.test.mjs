import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import config from "../config/catalog.sales.zh-CN.json" with { type: "json" };
import { createAnalytics } from "../src/application/analytics.ts";
import { createCubeAnalytics } from "../src/infrastructure/cube/analytics-data.ts";
import { createLocalCubeClient } from "../src/infrastructure/cube/client.ts";

const identity = { subject: "test-east", accessTags: ["sales"], regions: ["east"] };
const draft = { mode: "new", metric: "gross_revenue", time: { month: "2026-10" } };
const catalog = {
  ...config, version: "scope-fixture",
  metrics: config.metrics.map((metric) => ({ ...metric, title: metric.aliases[0], definition: "测试口径" })),
};

function appFor(scope = identity) {
  const queries = [];
  const data = createCubeAnalytics(catalog, async (query) => {
    queries.push(query);
    return [];
  });
  const app = createAnalytics({ catalog: data.catalog, data, identity: scope, accessTags: ["sales"], now: () => new Date() });
  return { app, queries };
}

test("restricted region search, dimension values and clarification expose only authorized regions", async () => {
  const { app, queries } = appFor();
  app.beginTurn("查华东或华南的销售额");
  assert.deepEqual((await app.search("华南", "region", "gross_revenue")).candidates, []);
  const dimensions = await app.search("区域", "dimension", "gross_revenue");
  assert.deepEqual(dimensions.candidates[0].values.map(({ id }) => id), ["east"]);
  const clarification = await app.query(draft);
  assert.equal(clarification.kind, "clarification");
  assert.deepEqual(clarification.options.map(({ id }) => id), ["east"]);
  assert.equal(queries.length, 0);
});

test("a restricted app denies unauthorized explicit and inherited region filters", async () => {
  const { app, queries } = appFor();
  app.beginTurn("查华南的销售额");
  assert.equal((await app.query({ mode: "new", metric: "gross_revenue" })).code, "FORBIDDEN");
  app.beginTurn("查华东的销售额");
  assert.equal((await app.query({ ...draft, region: "south" })).code, "FORBIDDEN");

  app.restore({ schemaVersion: 1, catalogVersion: catalog.version, last: {
    metric: "gross_revenue", groupBy: [], region: "south", time: { start: "2026-10-01", endExclusive: "2026-11-01" }, limit: 20,
  } });
  app.beginTurn("再查一次");
  assert.equal((await app.query({ mode: "followup" })).code, "FORBIDDEN");
  assert.equal(queries.length, 0);
});

test("a restored clarification from a wider scope cannot display an unauthorized region", async () => {
  const wider = appFor({ ...identity, regions: ["east", "south"] });
  wider.app.beginTurn("查华南十月的收入汇总");
  assert.equal(wider.app.deferMetricClarification().field, "metric");
  wider.app.beginTurn("1");
  const confirmation = await wider.app.query({ ...draft, region: "south" });
  assert.equal(confirmation.field, "query");
  assert.equal(confirmation.scope.region, "south");

  const { app, queries } = appFor();
  app.restore(wider.app.getState());
  assert.equal(app.getState().pending, undefined);
  assert.equal(queries.length, 0);
});

test("clearing the explicit region retains the application scope filter", async () => {
  const { app, queries } = appFor();
  app.beginTurn("查华东的销售额");
  assert.equal((await app.query(draft)).kind, "result");
  app.beginTurn("改查全国");
  const result = await app.query({ mode: "followup" });
  assert.equal(result.kind, "result");
  assert.equal(result.state.region, undefined);
  assert.equal(result.regionLabel, "授权区域");
  const filters = queries.map(({ filters }) => filters.filter(({ member }) => member === "sales_orders.region_id"));
  assert.deepEqual(filters, [
    [{ member: "sales_orders.region_id", operator: "equals", values: ["east"] }],
    [{ member: "sales_orders.region_id", operator: "equals", values: ["east"] }],
  ]);
});

test("an identity without the sales tag or any valid region cannot query", async () => {
  for (const scope of [{ ...identity, accessTags: [] }, { ...identity, regions: ["unknown"] }]) {
    const { app, queries } = appFor(scope);
    app.beginTurn("查销售额");
    assert.equal((await app.query(draft)).code, "FORBIDDEN");
    assert.deepEqual((await app.search("销售额", "metric")).candidates, []);
    assert.equal(queries.length, 0);
  }
});

test("Cube client sends the same short-lived scoped JWT for load and cancellation", async () => {
  const auth = new Map();
  const requestId = "scoped-cancellation";
  const abort = new AbortController();
  const server = createServer((request, response) => {
    request.resume();
    auth.set(request.method, request.headers.authorization);
    response.setHeader("Content-Type", "application/json");
    if (request.method === "GET") response.end(JSON.stringify({ cubes: [] }));
    if (request.method === "POST") {
      response.end(JSON.stringify({ error: "Continue wait" }));
      abort.abort();
    }
    if (request.method === "DELETE") response.end(JSON.stringify({ result: [{ requestId }] }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const variables = { CUBE_PORT: String(server.address().port), CUBEJS_API_SECRET: "scope-test-only" };
  const previous = Object.fromEntries(Object.keys(variables).map((name) => [name, process.env[name]]));
  Object.assign(process.env, variables);
  const claims = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
  try {
    const client = createLocalCubeClient(identity);
    await client.meta();
    await assert.rejects(client.load({ measures: ["sales_items.gross_revenue"], timezone: "Asia/Shanghai" }, {
      requestId, signal: abort.signal,
    }), { name: "AbortError", serverCancellation: "acknowledged" });
    assert.equal(auth.get("POST"), auth.get("DELETE"));
    const token = claims(auth.get("POST"));
    assert.equal(token.sub, identity.subject);
    assert.deepEqual(token.regions, ["east"]);
    assert.ok(token.members.includes("sales_items.gross_revenue"));
    assert.ok(token.exp > token.iat && token.exp - token.iat <= 300);
    assert.equal(claims(auth.get("GET")).regions, undefined);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
