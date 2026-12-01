import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:http";
import test from "node:test";
import { createAnalyticsServer } from "../src/adapters/http/server.ts";
import { createMcpHttpServer } from "../src/adapters/mcp/http.ts";
import { createLocalCubeClient } from "../src/infrastructure/cube/client.ts";

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return "http://127.0.0.1:" + server.address().port;
}

function status(url, headers) {
  return new Promise((resolve, reject) => {
    const req = request(url, { headers }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    req.once("error", reject);
    req.end();
  });
}

test("Cube uses the configured service address and reports readiness without credentials", async (t) => {
  let ready = false;
  const upstream = await listen(t, createServer((request, response) => {
    if (request.url === "/readyz") {
      assert.equal(request.headers.authorization, undefined);
      return response.writeHead(ready ? 200 : 503).end();
    }
    assert.equal(request.url, "/cubejs-api/v1/meta");
    assert.ok(request.headers.authorization);
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ cubes: [] }));
  }));
  for (const [name, value] of Object.entries({ CUBE_URL: upstream, CUBEJS_API_SECRET: "local-test" })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const cube = createLocalCubeClient();
  assert.deepEqual(await cube.meta(), { cubes: [] });
  assert.equal(await cube.ready(), false);
  ready = true;
  assert.equal(await cube.ready(), true);
  process.env.CUBE_URL = upstream + "/unexpected";
  assert.throws(() => createLocalCubeClient(), /CUBE_URL/);
});

test("the gateway origin can connect while foreign Host and Origin are rejected", async (t) => {
  const publicOrigin = "https://pilot.example:8443";
  let ready = true;
  const auth = { authenticate: () => undefined };
  const mcp = await listen(t, createMcpHttpServer({
    auth, publicOrigin, readiness: async () => ready, createApp: () => assert.fail("unauthenticated request queried data"),
  }));
  const headers = { Host: "pilot.example:8443", Origin: publicOrigin };
  assert.equal(await status(mcp + "/health", headers), 200);
  assert.equal(await status(mcp + "/mcp", headers), 401);
  assert.equal(await status(mcp + "/health", { ...headers, Origin: "https://other.example" }), 403);
  assert.equal(await status(mcp + "/health", { Host: "other.example:8443" }), 403);
  const agent = await listen(t, createAnalyticsServer({
    auth, origin: publicOrigin, readiness: async () => ready, createSession: () => assert.fail("health created a session"),
  }));
  assert.equal((await fetch(agent + "/health")).status, 200);
  ready = false;
  assert.equal((await fetch(agent + "/health")).status, 503);
  assert.equal(await status(mcp + "/health", headers), 503);
});
