import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createAnalyticsServer } from "../src/adapters/http/server.ts";

const identities = {
  east: { subject: "east-user", accessTags: ["sales"], regions: ["east"] },
  south: { subject: "south-user", accessTags: ["sales"], regions: ["south"] },
};

async function start(t, createSession) {
  const server = createAnalyticsServer({
    auth: { authenticate: (request) => identities[request.headers.authorization] },
    createSession,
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
  return { send, newSession };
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
