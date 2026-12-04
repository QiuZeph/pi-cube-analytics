import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createClient } from "redis";
import { cacheCubeLoad } from "../src/infrastructure/cache/sales-results.ts";
import { createLocalCubeClient } from "../src/infrastructure/cube/client.ts";

test("result cache isolates scope, release and data versions and bypasses Redis failure", async () => {
  let version = "batch-1";
  let broken = false;
  const storage = new Map();
  const cache = {
    get: async key => {
      if (broken) throw new Error("unavailable");
      return key === "batch" ? version : storage.get(key);
    },
    set: async (key, value, ttl) => {
      assert.equal(ttl, 60);
      storage.set(key, value);
    },
  };
  let calls = 0;
  const load = async () => [{ amount: ++calls }];
  const reader = { subject: "reader", regions: ["east"], accessTags: ["sales"] };
  const query = { measures: ["sales_net.net_revenue"], timezone: "Asia/Shanghai" };
  const runtimeEvents = [];
  const options = { signal: new AbortController().signal, requestId: "first", onRuntimeEvent: event => runtimeEvents.push(event) };
  const wrap = (scope, release) => cacheCubeLoad(load, cache, { scope, release, versionKey: "batch", ttl: 60 });
  const east = wrap(reader, "a");
  assert.deepEqual(await east(query, options), [{ amount: 1 }]);
  assert.deepEqual(await east(query, { ...options, requestId: "second" }), [{ amount: 1 }]);
  assert.deepEqual(await wrap({ ...reader, regions: ["south"] }, "a")(query, options), [{ amount: 2 }]);
  assert.deepEqual(await wrap(reader, "b")(query, options), [{ amount: 3 }]);
  version = "batch-2";
  assert.deepEqual(await east(query, options), [{ amount: 4 }]);
  broken = true;
  assert.deepEqual(await east(query, options), [{ amount: 5 }]);
  assert.deepEqual(runtimeEvents.map(event => event.kind), [
    "cache_miss", "cache_hit", "cache_miss", "cache_miss", "cache_miss", "cache_read_error", "degraded",
  ]);
  assert.equal(runtimeEvents[1].requestId, "second");
});

test("real Redis expires Cube rows and uses a new namespace after the data version changes", {
  skip: !process.env.ANALYTICS_REDIS_TEST_URL,
}, async t => {
  const redis = createClient({ url: process.env.ANALYTICS_REDIS_TEST_URL });
  await redis.connect();
  t.after(() => redis.close());
  const subject = "redis-check-" + randomUUID();
  const versionKey = subject + ":version";
  const scope = { subject, regions: ["east"], accessTags: ["sales"] };
  const cube = createLocalCubeClient(scope);
  const cache = {
    get: key => redis.get(key),
    set: async (key, value, ttl) => { await redis.set(key, value, { EX: ttl }); },
  };
  let calls = 0;
  const load = cacheCubeLoad((query, options) => { calls++; return cube.load(query, options); }, cache, {
    scope, release: "redis-test", versionKey, ttl: 2,
  });
  const query = {
    measures: ["sales_net.net_revenue"], timezone: "Asia/Shanghai",
    filters: [
      { member: "sales_net.product_id", operator: "equals", values: ["p01"] },
      { member: "sales_net.order_date", operator: "afterOrOnDate", values: ["2026-10-01"] },
      { member: "sales_net.order_date", operator: "beforeDate", values: ["2026-11-01"] },
    ],
  };
  await redis.set(versionKey, "batch-a", { EX: 60 });
  const first = await load(query);
  assert.equal(Number(first[0]["sales_net.net_revenue"]), 285);
  assert.deepEqual(await load(query), first);
  assert.equal(calls, 1);
  await redis.set(versionKey, "batch-b", { EX: 60 });
  assert.deepEqual(await load(query), first);
  assert.equal(calls, 2);
  await new Promise(resolve => setTimeout(resolve, 2150));
  assert.deepEqual(await load(query), first);
  assert.equal(calls, 3);
});
test("month versions isolate unrelated periods and invalidate spanning queries", async () => {
  let manifest = { revision: "a", global: "a", months: {} };
  const storage = new Map();
  const reader = { subject: "months", regions: ["east"], accessTags: ["sales"] };
  let calls = 0;
  const load = cacheCubeLoad(async () => [{ amount: ++calls }], {
    get: async key => key === "batch" ? JSON.stringify(manifest) : storage.get(key),
    set: async (key, value) => { storage.set(key, value); },
  }, { scope: reader, release: "test", versionKey: "batch", ttl: 60 });
  const run = async (start, end) => (await load({ measures: ["sales_net.net_revenue"], timezone: "Asia/Shanghai", filters: [
    { member: "sales_net.order_date", operator: "afterOrOnDate", values: [start + "T00:00:00.000"] },
    { member: "sales_net.order_date", operator: "beforeDate", values: [end + "T00:00:00.000"] },
  ] }))[0].amount;
  const sample = async () => [await run("2026-01-01", "2026-02-01"), await run("2026-02-01", "2026-03-01"),
    await run("2026-01-01", "2026-03-01")];
  assert.deepEqual(await sample(), [1, 2, 3]);
  manifest = { ...manifest, revision: "b", months: { "2026-01": "b" } };
  assert.deepEqual(await sample(), [4, 2, 5]);
  manifest = { revision: "c", global: "c", months: {} };
  assert.deepEqual(await sample(), [6, 7, 8]);
});

test("Redis failure reports sanitized degradation while returning source rows", async () => {
  const events = [];
  const load = cacheCubeLoad(async () => [{ amount: 3 }], {
    async get() { throw new Error("sensitive"); },
    async set() { assert.fail("read failed before forming a cache key"); },
  }, { scope: { subject: "reader", accessTags: [], regions: [] }, release: "a", versionKey: "batch", ttl: 1 });
  assert.deepEqual(await load({ measures: [], timezone: "UTC" }, { onRuntimeEvent: event => events.push(event) }),
    [{ amount: 3 }]);
  assert.deepEqual(events.filter(({ kind }) => kind === "degraded"),
    [{ kind: "degraded", stage: "execute", cause: "redis_origin_fallback" }]);
});
