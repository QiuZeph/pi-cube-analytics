import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { createLocalCubeClient } from "../src/infrastructure/cube/client.ts";

test("Cube client waits with the same request ID and stops retrying on cancellation", async () => {
  const received = [];
  const abort = new AbortController();
  const server = createServer((request, response) => {
    request.resume();
    response.setHeader("Content-Type", "application/json");
    if (request.method === "DELETE") {
      received.push(request.url);
      response.end(JSON.stringify({ result: [{ requestId: "abort-test" }] }));
      return;
    }
    received.push(request.headers["x-request-id"]);
    const id = request.headers["x-request-id"];
    if (id === "persistent-test" || (id === "transient-test" && received.filter(item => item === id).length === 1)) {
      response.writeHead(503).end(JSON.stringify({ error: "Temporarily unavailable" }));
      return;
    }
    if (id === "transient-test") {
      response.end(JSON.stringify({ data: [] }));
      return;
    }
    const forbidden = id === "forbidden-test";
    if (forbidden) response.statusCode = 403;
    response.end(JSON.stringify(forbidden ? { error: "Forbidden" } : received.length === 2 ? { data: [] } : { error: "Continue wait" }));
    if (received.length === 3) abort.abort();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const previousPort = process.env.CUBE_PORT;
  const previousSecret = process.env.CUBEJS_API_SECRET;
  process.env.CUBE_PORT = String(server.address().port);
  process.env.CUBEJS_API_SECRET = "test-only";
  try {
    const client = createLocalCubeClient();
    const runtimeEvents = [];
    const onRuntimeEvent = event => runtimeEvents.push(event);
    const query = { measures: ["orders.net_revenue"], timezone: "Asia/Shanghai" };
    assert.deepEqual(await client.load(query, { requestId: "wait-test", onRuntimeEvent }), []);
    await assert.rejects(client.load(query, { requestId: "abort-test", signal: abort.signal }), {
      name: "AbortError", requestId: "abort-test", serverCancellation: "acknowledged",
    });
    await assert.rejects(client.load(query, { requestId: "forbidden-test" }), { code: "FORBIDDEN" });
    assert.deepEqual(received, ["wait-test", "wait-test", "abort-test", "/cubejs-api/v1/running-query/abort-test", "forbidden-test"]);
    assert.deepEqual(await client.load(query, { requestId: "transient-test", onRuntimeEvent }), []);
    await assert.rejects(client.load(query, { requestId: "persistent-test", onRuntimeEvent }));
    assert.deepEqual(received.slice(-4), ["transient-test", "transient-test", "persistent-test", "persistent-test"]);
    assert.deepEqual(runtimeEvents, [
      { kind: "cube_continue_wait", requestId: "wait-test" },
      { kind: "cube_retry", requestId: "transient-test" },
      { kind: "cube_retry", requestId: "persistent-test" },
    ]);
  } finally {
    if (previousPort === undefined) delete process.env.CUBE_PORT;
    else process.env.CUBE_PORT = previousPort;
    if (previousSecret === undefined) delete process.env.CUBEJS_API_SECRET;
    else process.env.CUBEJS_API_SECRET = previousSecret;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Cube reports a MySQL lock wait as a query timeout", async t => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: "Lock wait timeout exceeded; try restarting transaction" }, { status: 400 }));
  const oldSecret = process.env.CUBEJS_API_SECRET;
  process.env.CUBEJS_API_SECRET = "test-only";
  t.after(() => {
    if (oldSecret === undefined) delete process.env.CUBEJS_API_SECRET;
    else process.env.CUBEJS_API_SECRET = oldSecret;
  });
  await assert.rejects(createLocalCubeClient().load({ measures: [], timezone: "UTC" }), {
    code: "QUERY_TIMEOUT", timeoutCause: "lock_wait",
  });
});
