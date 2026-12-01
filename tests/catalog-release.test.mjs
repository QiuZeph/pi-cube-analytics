import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { makeReleaseSnapshot, snapshotDigest } from "../src/infrastructure/release/snapshot.ts";

const catalog = {
  version: "test-schema", generatedAt: "2026-12-01T00:00:00Z", timezone: "Asia/Shanghai",
  metrics: [{ id: "sales", member: "sales_view.amount", title: "销售", definition: "金额", accessTags: ["sales"] }],
  dimensions: [{ id: "region", values: [{ id: "east", label: "华东", aliases: ["华东区"] }] }, { id: "product" }],
};
const products = [{ id: "P1", label: "键盘" }, { id: "P2", label: "键盘" }];

test("publication snapshot keeps stable IDs for duplicate names and hashes independently of row order and build time", () => {
  const first = makeReleaseSnapshot(catalog, "cube-model-v1", products);
  const second = makeReleaseSnapshot({ ...catalog, generatedAt: new Date().toISOString() }, "cube-model-v1", products.toReversed());
  assert.equal(snapshotDigest(first), snapshotDigest(second));
  assert.deepEqual(first.values.map(v => [v.dimensionId, v.id]), [["product", "P1"], ["product", "P2"], ["region", "east"]]);
  assert.throws(() => makeReleaseSnapshot(catalog, "cube-model-v1", [...products, products[0]]), /duplicate/i);
  assert.notEqual(snapshotDigest(first), snapshotDigest(makeReleaseSnapshot(catalog, "cube-model-v2", products)));
});

test("MySQL pins a release across rebuilds, interruption, reconnect, stale completion and compatible rollback", {
  skip: !process.env.CATALOG_MYSQL_TEST_URL,
}, async t => {
  const { openReleaseStore } = await import("../src/infrastructure/release/mysql.ts");
  const url = process.env.CATALOG_MYSQL_TEST_URL;
  assert.match(new URL(url).pathname, /_test$/, "integration tests require a dedicated _test database");
  const db = openReleaseStore(url);
  t.after(() => db.close());
  await db.migrate();
  await db.migrate();
  const run = randomUUID().slice(0, 8);
  const first = "r1-" + run, stale = "stale-" + run, next = "r2-" + run;
  const snapshot = makeReleaseSnapshot(catalog, "model-v1", products);
  const builder = async (s, id, attempt) => ({
    artifact: id + "-" + attempt, count: s.values.length, digest: snapshotDigest(s),
  });
  const ready = async id => Promise.all(["elasticsearch", "milvus"].map(k => db.buildIndex(id, k, builder)));
  await db.stage(first, snapshot);
  await assert.rejects(db.publish(first), /ready/i);
  await db.stage(first, { ...snapshot, catalog: { ...catalog, generatedAt: new Date().toISOString() } });
  await assert.rejects(db.stage(first, { ...snapshot, sourceVersion: "changed" }), /immutable/i);
  await ready(first);
  await db.publish(first);
  await db.publish(first);
  const pinned = await db.active();
  await db.stage(stale, snapshot);
  await db.stage(next, snapshot);
  await db.buildIndex(next, "elasticsearch", builder);
  await assert.rejects(db.buildIndex(next, "milvus", async () => { throw Error("index unavailable"); }), /unavailable/);
  assert.equal((await db.load(next)).indexes.milvus.status, "failed");
  assert.match((await db.load(next)).indexes.milvus.error, /unavailable/);
  await assert.rejects(db.publish(next), /ready/i);
  const restarted = openReleaseStore(url);
  try { assert.equal((await restarted.active()).id, first); } finally { await restarted.close(); }

  let announce, finish;
  const started = new Promise(resolve => { announce = resolve; });
  const pause = new Promise(resolve => { finish = resolve; });
  const oldAttempt = db.buildIndex(next, "milvus", async (...args) => { announce(); await pause; return builder(...args); });
  await started;
  assert.equal((await db.load(next)).indexes.milvus.status, "building");
  await db.buildIndex(next, "milvus", builder);
  finish();
  await assert.rejects(oldAttempt, /superseded/i);
  await db.publish(next);
  await ready(stale);
  await assert.rejects(db.publish(stale), /stale/i);
  assert.equal((await db.active()).id, next);
  assert.equal(pinned.id, first);
  assert.deepEqual(pinned.snapshot, snapshot);
  await db.buildIndex(first, "milvus", async () => { throw Error("ready artifacts are immutable"); });
  const expected = await db.head();
  await assert.rejects(db.rollback(first, expected, async () => { throw Error("incompatible Cube"); }), /incompatible/);
  assert.equal((await db.active()).id, next);
  await db.rollback(first, expected, async () => {});
  assert.equal((await db.active()).id, first);
  await assert.rejects(db.publish(stale), /stale/i); // ABA: original pointer ID is back
  await assert.rejects(db.rollback(next, expected, async () => {}), /stale/i);
  const contenders = ["left-" + run, "right-" + run];
  await Promise.all(contenders.map(async id => {
    await db.stage(id, snapshot);
    await ready(id);
  }));
  const results = await Promise.allSettled(contenders.map(id => db.publish(id)));
  const winner = contenders[results.findIndex(result => result.status === "fulfilled")];
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.match(results.find(result => result.status === "rejected").reason.message, /stale/i);
  assert.equal((await db.active()).id, winner);
  t.diagnostic(JSON.stringify({ first, next, stale, active: winner, generation: (await db.head()).generation }));
});
