import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { createClient } from "redis";
import { cacheCubeLoad } from "../src/infrastructure/cache/sales-results.ts";
import { createLocalCubeClient } from "../src/infrastructure/cube/client.ts";

const url = process.env.ANALYTICS_REDIS_URL;
assert.ok(url, "请设置 ANALYTICS_REDIS_URL");
const redis = createClient({ url, socket: { reconnectStrategy: false } });
redis.on("error", () => {});
await redis.connect();
const sample = "cache-perf-" + randomUUID();
const versionKey = sample + ":version";
const identity = { subject: sample, regions: ["east"], accessTags: ["sales"] };
const cube = createLocalCubeClient(identity);
let cubeCalls = 0;
const load = cacheCubeLoad((query, options) => {
  cubeCalls++;
  return cube.load(query, options);
}, {
  get: key => redis.get(key),
  set: async (key, value, ttl) => { await redis.set(key, value, { EX: ttl }); },
}, { scope: identity, release: sample, versionKey, ttl: 30 });
const query = {
  measures: ["sales_net.net_revenue"], timezone: "Asia/Shanghai",
  filters: [
    { member: "sales_net.product_id", operator: "equals", values: ["p01"] },
    { member: "sales_net.order_date", operator: "afterOrOnDate", values: ["2026-10-01"] },
    { member: "sales_net.order_date", operator: "beforeDate", values: ["2026-11-01"] },
  ],
};
const timings = { cold: [], warm: [] };
async function timed(kind) {
  const start = performance.now();
  const rows = await load(query);
  timings[kind].push(performance.now() - start);
  assert.equal(Number(rows[0]["sales_net.net_revenue"]), 285);
  return rows;
}
try {
  for (let index = 0; index < 7; index++) {
    await redis.set(versionKey, String(index), { EX: 30 });
    assert.deepEqual(await timed("cold"), await timed("warm"));
  }
  assert.equal(cubeCalls, 7);
  console.log(JSON.stringify({
    pairs: 7, cubeCalls, rowsIdentical: true, medianMs: {
      cold: timings.cold.toSorted((a, b) => a - b)[3],
      warm: timings.warm.toSorted((a, b) => a - b)[3],
    }, timings,
  }));
} finally {
  await redis.close();
}
