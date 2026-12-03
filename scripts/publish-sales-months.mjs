import { randomUUID } from "node:crypto";
import { createClient } from "redis";
import assert from "node:assert/strict";

const [expected, revision, ...months] = process.argv.slice(2);
assert(expected && revision && expected !== revision && months.length, "参数：前一批次 新批次 YYYY-MM ... 或 all");
assert(months.every(m => /^\d{4}-(0[1-9]|1[0-2])$/.test(m)) || months.join() === "all");
assert(process.env.ANALYTICS_REDIS_URL);
const client = createClient({ url: process.env.ANALYTICS_REDIS_URL, socket: { connectTimeout: 3000, reconnectStrategy: false } });
await client.connect();
try {
  const key = "analytics:sales:data-version";
  await client.watch(key);
  const previous = await client.get(key);
  const state = previous?.startsWith("{") ? JSON.parse(previous) : { revision: previous, global: randomUUID(), months: {} };
  if (state.revision !== revision) {
    assert.equal(state.revision, expected, "版本不符，请核对发布顺序");
    state.revision = revision;
    if (months[0] === "all") { state.global = randomUUID(); state.months = {}; }
    else for (const month of months) state.months[month] = randomUUID();
    await client.multi().set(key, JSON.stringify(state)).exec();
  }
} finally { await client.quit(); }
