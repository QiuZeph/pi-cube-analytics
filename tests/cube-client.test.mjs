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
    received.push(request.headers["x-request-id"]);
    response.setHeader("Content-Type", "application/json");
    const forbidden = request.headers["x-request-id"] === "forbidden-test";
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
    const query = { measures: ["orders.net_revenue"], timezone: "Asia/Shanghai" };
    assert.deepEqual(await client.load(query, { requestId: "wait-test" }), []);
    await assert.rejects(client.load(query, { requestId: "abort-test", signal: abort.signal }), /abort/i);
    await assert.rejects(client.load(query, { requestId: "forbidden-test" }), { code: "FORBIDDEN" });
    assert.deepEqual(received, ["wait-test", "wait-test", "abort-test", "forbidden-test"]);
  } finally {
    if (previousPort === undefined) delete process.env.CUBE_PORT;
    else process.env.CUBE_PORT = previousPort;
    if (previousSecret === undefined) delete process.env.CUBEJS_API_SECRET;
    else process.env.CUBEJS_API_SECRET = previousSecret;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
