import { mkdtemp, writeFile, unlink, rmdir } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { degradedProgress, publishOutcome } from "../src/adapters/pi/host-events.ts";
import { createAnalytics } from "../src/application/analytics.ts";
import { createCubeAnalytics } from "../src/infrastructure/cube/analytics-data.ts";
import salesCatalog from "../config/catalog.sales.zh-CN.json" with { type: "json" };
import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createAnalyticsServer } from "../src/adapters/http/server.ts";

const identities = {
  east: { subject: "east-user", accessTags: ["sales"], regions: ["east"] },
  south: { subject: "south-user", accessTags: ["sales"], regions: ["south"] },
};

async function start(t, createSession, serverOptions = {}) {
  const { auth, ...options } = serverOptions;
  const server = createAnalyticsServer({
    auth: auth ?? { authenticate: (request) => {
      const identity = identities[request.headers.authorization];
      return identity && { ...identity, authSessionId: request.headers.authorization + "-credential" };
    } },
    createSession,
    ...options,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  const url = "http://127.0.0.1:" + server.address().port;
  function send(path, user, method = "POST", payload, options = {}) {
    return fetch(url + path, {
      method, headers: { ...(user ? { authorization: user } : {}), ...(payload ? { "content-type": "application/json" } : {}) },
      body: payload ? JSON.stringify(payload) : undefined, ...options,
    });
  }
  const newSession = async (user) => {
    const response = await send("/api/sessions", user);
    assert.equal(response.status, 201);
    const { sessionId } = await response.json();
    return "/api/sessions/" + sessionId;
  };
  return { send, newSession, url };
}

test("SSE requires an identity, keeps sessions separate and forwards structured events", async (t) => {
  const { send, newSession } = await start(t, async (identity) => {
    let turns = 0;
    return {
      async ask(question, emit) {
        emit({ type: "progress", message: "正在查数" });
        emit({ type: "result", message: question, rows: [{ region: identity.regions[0], turn: ++turns }] });
        emit({ type: "done" });
      },
      async abort() {},
      dispose() {},
    };
  });
  assert.equal((await send("/api/sessions")).status, 401);
  const first = await newSession("east");
  const second = await newSession("south");
  assert.equal((await send(first + "/ask", "south", "POST", { question: "越权测试" })).status, 404);
  assert.equal((await send(first + "/ask", "east", "POST", { question: "权限不能来自请求体", regions: ["south"] })).status, 400);
  const ask = (path, user) => send(path + "/ask", user, "POST", { question: "查询月度销售额" });
  const response = await ask(first, "east");
  assert.match(response.headers.get("content-type"), /^text\/event-stream/u);
  const parse = (text) => text.split("\n\n").filter(Boolean).map((frame) =>
    JSON.parse(frame.split("\n").find((line) => line.startsWith("data: ")).slice(6)));
  const events = parse(await response.text());
  assert.deepEqual(events.map(({ type }) => type), ["progress", "result", "done"]);
  assert.deepEqual(events[1].rows, [{ region: "east", turn: 1 }]);
  assert.deepEqual(parse(await (await ask(first, "east")).text())[1].rows, [{ region: "east", turn: 2 }]);
  assert.deepEqual(parse(await (await ask(second, "south")).text())[1].rows, [{ region: "south", turn: 1 }]);
});

test("closing the SSE stream aborts the active turn and concurrent calls are rejected", async (t) => {
  let finish;
  let signalAbort;
  const aborted = new Promise((resolve) => { signalAbort = resolve; });
  const { send, newSession } = await start(t, async () => ({
    async ask(_question, emit) {
      emit({ type: "progress", message: "正在查数" });
      await new Promise((resolve) => { finish = resolve; });
      emit({ type: "done" });
    },
    async abort() { finish?.(); signalAbort(); },
    dispose() {},
  }));
  const path = await newSession("east");
  const response = await send(path + "/ask", "east", "POST", { question: "等待中" });
  assert.equal(response.status, 200);
  assert.equal((await send(path + "/ask", "east", "POST", { question: "并发请求" })).status, 409);
  await response.body.cancel();
  await aborted;
});

test("idle sessions are cancelled and disposed before a new session is admitted", async (t) => {
  let now = 1_000;
  const closed = [];
  const { send, newSession } = await start(t, async (_identity, id) => ({
    async ask() {},
    async abort() { closed.push([id, "abort"]); },
    dispose() { closed.push([id, "dispose"]); },
  }), { now: () => now, sessionIdleTimeoutMs: 100, sessionSweepIntervalMs: 10_000 });

  const oldSession = await newSession("east");
  now += 100;
  assert.equal((await send("/api/sessions", "east")).status, 201);
  assert.equal((await send(oldSession + "/ask", "east", "POST", { question: "旧会话" })).status, 404);
  assert.deepEqual(closed, [[oldSession.split("/").at(-1), "abort"], [oldSession.split("/").at(-1), "dispose"]]);
});

test("periodic cleanup reclaims an idle session without waiting for another request", async (t) => {
  let now = 1_000;
  let abortCount = 0;
  let disposeCount = 0;
  const { send, newSession } = await start(t, async () => ({
    async ask() {},
    async abort() { abortCount++; },
    dispose() { disposeCount++; },
  }), { now: () => now, sessionIdleTimeoutMs: 100, sessionSweepIntervalMs: 5 });

  const path = await newSession("east");
  now += 100;
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(abortCount, 1);
  assert.equal(disposeCount, 1);
  assert.equal((await send(path + "/ask", "east", "POST", { question: "已经回收" })).status, 404);
});

test("session limits apply per subject so one identity cannot occupy the whole process quota", async (t) => {
  const { send, newSession } = await start(t, async () => ({
    async ask() {}, async abort() {}, dispose() {},
  }), { maxSessions: 4, maxSessionsPerSubject: 2 });

  await newSession("east");
  const eastSecond = await newSession("east");
  assert.equal((await send("/api/sessions", "east")).status, 429);
  assert.equal((await send("/api/sessions", "south")).status, 201);
  assert.equal((await send(eastSecond, "east", "DELETE")).status, 204);
  assert.equal((await send("/api/sessions", "east")).status, 201);
});

test("an active query does not count as an idle session", async (t) => {
  let now = 1_000;
  let finishAsk;
  let signalStarted;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const auth = { authenticate: (request) => {
    const identity = identities[request.headers.authorization];
    return identity && { ...identity, authSessionId: "active-auth", authExpiresAt: 10_000,
      isActive: () => now < 10_000 };
  } };
  const { send, newSession } = await start(t, async () => ({
    async ask(_question, emit) {
      emit({ type: "progress", message: "查询进行中" });
      signalStarted();
      await new Promise((resolve) => { finishAsk = resolve; });
    },
    async abort() { finishAsk?.(); },
    dispose() {},
  }), { auth, now: () => now, sessionIdleTimeoutMs: 100, sessionSweepIntervalMs: 10_000 });

  const activePath = await newSession("east");
  const activeResponsePromise = send(activePath + "/ask", "east", "POST", { question: "运行中的问题" });
  const activeResponse = await activeResponsePromise;
  await started;
  now = 1_100;
  assert.equal((await send("/api/sessions", "east")).status, 201);
  finishAsk();
  await activeResponse.text();
  assert.equal((await send(activePath, "east", "DELETE")).status, 204);
});

test("expired login credentials cancel even a currently running query", async (t) => {
  let now = 1_000;
  let finishAsk;
  let signalStarted;
  let abortCount = 0;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const auth = { authenticate: (request) => {
    const identity = identities[request.headers.authorization];
    return identity && { ...identity, authSessionId: "expiring-auth", authExpiresAt: 1_100,
      isActive: () => now < 1_100 };
  } };
  const { send, newSession } = await start(t, async () => ({
    async ask(_question, emit) {
      emit({ type: "progress", message: "查询进行中" });
      signalStarted();
      await new Promise((resolve) => { finishAsk = resolve; });
    },
    async abort() { abortCount++; finishAsk?.(); },
    dispose() {},
  }), { auth, now: () => now, sessionIdleTimeoutMs: 10_000, sessionSweepIntervalMs: 10_000 });

  const path = await newSession("east");
  const activeResponse = await send(path + "/ask", "east", "POST", { question: "凭据到期时的查询" });
  await started;
  now = 1_100;
  assert.equal((await send("/health", undefined, "GET")).status, 200);
  assert.equal(abortCount, 1);
  await activeResponse.text();
  assert.equal((await send(path + "/ask", "east", "POST", { question: "过期后不可继续" })).status, 401);
});

test("demo mounts the three static assets with media types and no-store", async t => {
  const demoRoot = await mkdtemp(join(tmpdir(), "analytics-demo-"));
  const assets = { "index.html": "text/html", "app.js": "text/javascript", "style.css": "text/css" };
  for (const file of Object.keys(assets)) {
    await writeFile(join(demoRoot, file), file);
  }
  t.after(async () => {
    for (const file of Object.keys(assets)) await unlink(join(demoRoot, file));
    await rmdir(demoRoot);
  });
  const { send } = await start(t, async () => assert.fail("session creation"), { demoRoot });
  for (const [file, type] of Object.entries(assets)) {
    const response = await send("/demo/" + (file === "index.html" ? "" : file), undefined, "GET");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), type + "; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(await response.text(), file);
  }
});

test("demo rejects literal and encoded traversal with 404", async t => {
  const { url } = await start(t, async () => assert.fail("session creation"), { demoRoot: tmpdir() });
  for (const path of ["/demo/../api/sessions", "/demo/%2e%2e/api/sessions", "/demo/%2e%2e%2fsecret", "/demo/nested/app.js"]) {
    const status = await new Promise((resolve, reject) => {
      request(url, { method: "GET", path }, response => {
        response.resume();
        resolve(response.statusCode);
      }).on("error", reject).end();
    });
    assert.equal(status, 404);
  }
});

test("demo rejects non-GET and API still requires authentication", async t => {
  const { send } = await start(t, async () => assert.fail("session creation"), { demoRoot: tmpdir() });
  const denied = await send("/demo/", undefined, "POST");
  assert.equal(denied.status, 405);
  assert.equal(denied.headers.get("allow"), "GET");
  assert.equal((await send("/api/sessions")).status, 401);
});

test("SSE preserves degradation and error receipts and emits the Cube load query", async t => {
  const snapshot = { ...salesCatalog, version: "test",
    metrics: salesCatalog.metrics.map(metric => ({ ...metric, title: metric.aliases[0] })) };
  let submitted;
  const data = createCubeAnalytics(snapshot, async query => { submitted = query; return []; });
  const { send, newSession } = await start(t, async () => ({
    async ask(question, emit) {
      emit(degradedProgress({ stage: "retrieve", cause: "milvus_keyword_fallback" }));
      if (question === "超时") {
        emit(publishOutcome({ kind: "error", code: "QUERY_TIMEOUT", message: "internal", stage: "execute",
          cause: "lock_wait", retryable: true }, "", true));
        return;
      }
      const app = createAnalytics({ catalog: data.catalog, data, accessTags: ["sales"], now: () => new Date(0) });
      app.beginTurn(question);
      const outcome = await app.query({ mode: "new", metric: "gross_revenue", time: { month: "2026-10" } });
      emit(publishOutcome(outcome));
    },
    async abort() {}, dispose() {},
  }));
  const session = await newSession("east");
  const ask = async question => {
    const response = await send(session + "/ask", "east", "POST", { question });
    return (await response.text()).split("\n").filter(line => line.startsWith("data: "))
      .map(line => JSON.parse(line.slice(6)));
  };
  const [progress, result] = await ask("查询 2026 年 10 月的销售额");
  assert.equal(progress.type, "progress");
  assert.equal(progress.stage, "retrieve");
  assert.equal(progress.degraded, true);
  assert.equal(result.type, "result");
  assert.deepEqual(result.cubeQuery, submitted);
  assert.equal(result.cubeQuery.filters.length, 2);
  const [, error] = await ask("超时");
  assert.deepEqual(error, { type: "error", code: "QUERY_TIMEOUT", message: "查询执行超时，请重试。",
    stage: "execute", cause: "lock_wait", retryable: true, degraded: true });
});
