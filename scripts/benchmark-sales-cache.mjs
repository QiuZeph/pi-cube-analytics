import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient } from "redis";
import { cacheCubeLoad } from "../src/infrastructure/cache/sales-results.ts";
import { createLocalCubeClient } from "../src/infrastructure/cube/client.ts";

const redis = createClient({ url: process.env.ANALYTICS_REDIS_TEST_URL ?? "redis://127.0.0.1:16389" });
await redis.connect();
try {
  const scope = { subject: "perf-" + randomUUID(), regions: ["east"], accessTags: ["sales"] };
  const cube = createLocalCubeClient(scope);
  const versionKey = scope.subject + ":versions";
  const cache = { get: key => redis.get(key), set: (key, value, ttl) => redis.set(key, value, { EX: ttl }) };
  let hits = 0, misses = 0;
  const load = cacheCubeLoad(cube.load, cache, { scope, release: "perf", versionKey, ttl: 300 });
  const query = { measures: ["sales_net.net_revenue"], timezone: "Asia/Shanghai", filters: [
    { member: "sales_net.order_date", operator: "afterOrOnDate", values: ["2026-10-01T00:00:00.000"] },
    { member: "sales_net.order_date", operator: "beforeDate", values: ["2026-11-01T00:00:00.000"] },
  ] };
  const results = [];
  for (const [scenario, concurrency] of [["cold", 1], ["hot", 1], ["concurrent-hot", 4]]) {
    const durations = [];
    let errors = 0;
    hits = misses = 0;
    for (let offset = 0; offset < 24; offset += concurrency) {
      if (scenario === "cold") await redis.set(versionKey, randomUUID(), { EX: 300 });
      await Promise.all(Array.from({ length: concurrency }, async () => {
        const start = performance.now();
        try {
          const rows = await load(query, { signal: AbortSignal.timeout(10000), requestId: randomUUID(),
            onRuntimeEvent: e => { if (e.kind === "cache_hit") hits++; if (e.kind === "cache_miss") misses++; } });
          assert.ok(rows.length && rows[0]["sales_net.net_revenue"] != null);
        } catch { errors++; }
        durations.push(performance.now() - start);
      }));
    }
    durations.sort((a,b) => a-b);
    results.push({ scenario, concurrency, samples: durations.length, errors, hits, misses,
      p50Ms: durations[11], p95Ms: durations[22] });
  }
  console.log(JSON.stringify(results, null, 2));
  assert.ok(results.every(r => !r.errors && (r.scenario === "cold" ? r.misses : r.hits) === r.samples));
} finally { await redis.quit(); }
