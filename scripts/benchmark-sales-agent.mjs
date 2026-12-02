import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createAnalyticsSession } from "../src/adapters/pi/sdk-session.ts";

assert(process.env.ANALYTICS_REDIS_URL, "请配置销售结果缓存");
const prefix = "perf-agent-" + randomUUID();
const question = "请统计华东区 2026 年 10 月的净收入合计。";
async function sample(subject) {
  const sessionId = randomUUID();
  const session = await createAnalyticsSession({ subject, regions: ["east"], accessTags: ["sales"] }, { sessionId });
  try {
    const events = [];
    const start = performance.now();
    await session.ask(question, event => events.push(event));
    const duration = performance.now() - start;
    const owner = createHash("sha256").update(subject).digest("hex");
    const file = new URL("../.pi-local/host/" + owner + "/" + sessionId + "/trace.jsonl", import.meta.url);
    const trace = JSON.parse((await readFile(file, "utf8")).trim().split("\n").at(-1));
    const kinds = trace.runtimeEvents.map(event => event.kind);
    return { duration, result: events.some(e => e.type === "result"), hit: kinds.includes("cache_hit"), miss: kinds.includes("cache_miss") };
  } finally { session.dispose(); }
}

for (const [scenario, concurrency] of [["cold", 1], ["hot", 1], ["concurrent-hot", 4]]) {
  const subject = prefix + scenario;
  if (scenario !== "cold") await sample(subject);
  const samples = [];
  for (let i = 0; i < 8; i += concurrency) {
    samples.push(...await Promise.all(Array.from({ length: concurrency }, (_, j) =>
      sample(scenario === "cold" ? subject + (i+j) : subject))));
  }
  const times = samples.map(s => s.duration).sort((a,b) => a-b);
  const errors = samples.filter(s => !s.result).length;
  const hits = samples.filter(s => s.hit).length, misses = samples.filter(s => s.miss).length;
  console.log(JSON.stringify({ scenario, concurrency, samples: times.length, errors, hits, misses,
    warmups: scenario === "cold" ? 0 : 1, p50Ms: times[3], p95Ms: times[7] }));
  if (errors || (scenario === "cold" ? misses : hits) !== samples.length) process.exitCode = 1;
}
