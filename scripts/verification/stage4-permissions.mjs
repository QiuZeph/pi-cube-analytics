import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import config from "../../config/catalog.sales.zh-CN.json" with { type: "json" };
import { createAnalytics } from "../../src/application/analytics.ts";
import { createCubeAnalytics } from "../../src/infrastructure/cube/analytics-data.ts";
import { buildCatalog } from "../../src/infrastructure/cube/catalog.ts";
import { createLocalCubeClient } from "../../src/infrastructure/cube/client.ts";

const metric = "sales_gross.gross_revenue";
const region = "sales_gross.region_id";
const month = { month: "2026-10" };
const query = {
  measures: [metric], dimensions: [region], timezone: config.timezone,
  filters: [
    { member: "sales_gross.order_date", operator: "afterOrOnDate", values: ["2026-10-01"] },
    { member: "sales_gross.order_date", operator: "beforeDate", values: ["2026-11-01"] },
  ],
};
const catalog = buildCatalog(config, await createLocalCubeClient().meta());

for (const [allowed, denied, amount] of [["east", "south", 1585], ["south", "east", 1400]]) {
  const identity = { subject: `stage4-${allowed}`, accessTags: ["sales"], regions: [allowed] };
  const client = createLocalCubeClient(identity);
  const rows = await client.load(query);
  assert.deepEqual(rows.map((row) => [row[region], Number(row[metric])]), [[allowed, amount]]);
  const contradictory = await client.load({
    ...query, filters: [...query.filters, { member: region, operator: "equals", values: [denied] }],
  });
  assert.deepEqual(contradictory, []);
  const alternatives = await client.load({
    ...query, filters: [...query.filters, { or: [allowed, denied].map((id) => ({ member: region, operator: "equals", values: [id] })) }],
  });
  assert.deepEqual(alternatives.map((row) => [row[region], Number(row[metric])]), [[allowed, amount]]);

  await assert.rejects(client.load({ measures: ["orders.net_revenue"], timezone: config.timezone }), { code: "FORBIDDEN" });
  await assert.rejects(client.load({ ...query, dimensions: ["customers.customer_name"] }), { code: "FORBIDDEN" });
  await assert.rejects(client.load({ ...query, dimensions: ["sales_net.product_id"] }), { code: "FORBIDDEN" });

  const trend = await client.load({
    ...query, dimensions: [], timeDimensions: [{ dimension: "sales_gross.order_date", granularity: "month" }],
    order: { "sales_gross.order_date.month": "asc" },
  });
  assert.deepEqual(trend.map((row) => Number(row[metric])), [amount]);

  const data = createCubeAnalytics(catalog, client.load);
  const app = createAnalytics({ catalog: data.catalog, data, identity, accessTags: identity.accessTags, now: () => new Date() });
  app.beginTurn("查十月各地区销售额");
  const grouped = await app.query({ mode: "new", metric: "gross_revenue", groupBy: ["region"], time: month });
  assert.equal(grouped.kind, "result");
  assert.deepEqual(grouped.rows.map((row) => [row["region.id"], Number(row.gross_revenue)]), [[allowed, amount]]);

  app.beginTurn(`查 ${denied} 的销售额`);
  assert.equal((await app.query({ mode: "followup", region: denied })).code, "FORBIDDEN");
  app.beginTurn(`只查 ${allowed}`);
  assert.equal((await app.query({ mode: "followup", region: allowed })).kind, "result");
  app.beginTurn("改查全国");
  const aggregate = await app.query({ mode: "followup", groupBy: [], sort: null });
  assert.equal(aggregate.kind, "result", aggregate.message);
  assert.equal(aggregate.state.region, undefined);
  assert.equal(aggregate.regionLabel, "授权区域");
  assert.deepEqual(aggregate.rows.map((row) => Number(row.gross_revenue)), [amount]);
}

await assert.rejects(createLocalCubeClient({ subject: "stage4-empty", accessTags: ["sales"], regions: [] }).load(query), {
  code: "FORBIDDEN",
});

// Verify Cube honors a narrower signed member list than the full sales catalog.
const encode = (json) => Buffer.from(JSON.stringify(json)).toString("base64url");
const iat = Math.floor(Date.now() / 1000);
const unsigned = encode({ alg: "HS256", typ: "JWT" }) + "." + encode({
  iat, exp: iat + 60, scope: "sales", sub: "stage4-narrow", regions: ["east"], members: [metric, region],
});
const signature = createHmac("sha256", process.env.CUBEJS_API_SECRET).update(unsigned).digest("base64url");
const cubeUrl = `http://127.0.0.1:${process.env.CUBE_PORT ?? 4000}/cubejs-api/v1`;
async function cubeRequest(path, body, method = "POST") {
  const response = await fetch(cubeUrl + path, {
    method, headers: { Authorization: `${unsigned}.${signature}`, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(5_000),
  });
  const payload = await response.json();
  return { status: response.status, payload };
}

const allowed = await cubeRequest("/load", { query: { measures: [metric], dimensions: [region], timezone: config.timezone } });
assert.equal(allowed.status, 200);
assert.deepEqual(allowed.payload.data.map((row) => row[region]), ["east"]);
const deniedMeasure = await cubeRequest("/load", { query: { measures: ["sales_net.net_revenue"], timezone: config.timezone } });
assert.equal(deniedMeasure.status, 403);
const deniedFilter = await cubeRequest("/load", { query: { ...query, filters: [{ or: query.filters }] } });
assert.equal(deniedFilter.status, 403);
assert.equal((await cubeRequest("/meta", undefined, "GET")).status, 403);
assert.equal((await cubeRequest("/cubesql", { query: "SELECT 1" })).status, 403);

console.log("Stage 4 Cube and application authorization verified for East and South.");
