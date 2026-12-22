import assert from "node:assert/strict";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAnalyticsServer } from "../src/adapters/http/server.ts";
import { hostError } from "../src/adapters/pi/host-events.ts";
import { createMockServer } from "../examples/sse-demo/mock/mock-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "..", "examples", "sse-demo", "public");

test("built Vue 3 demo static bundle complies with whitelist, relative paths, and CSP safety", () => {
  const files = readdirSync(PUBLIC_DIR).sort();
  assert.deepEqual(files, ["app.js", "index.html", "style.css"]);

  const indexHtml = readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  assert.match(indexHtml, /<script type="module" src="\.\/app\.js"><\/script>/);
  assert.match(indexHtml, /<link rel="stylesheet" href="\.\/style\.css">/);
  assert.doesNotMatch(indexHtml, /https?:\/\//i);
  assert.doesNotMatch(indexHtml, /<script(?![^>]*\bsrc=)/i, "no inline script blocks");
  assert.doesNotMatch(indexHtml, /<style\b/i, "no inline style blocks");

  const appJs = readFileSync(path.join(PUBLIC_DIR, "app.js"), "utf8");
  // Ensure pre-compiled Vue runtime bundle uses no dynamic code evaluation (CSP safe)
  assert.doesNotMatch(appJs, /\bnew Function\s*\(/, "must not use new Function (CSP unsafe-eval)");
  assert.doesNotMatch(appJs, /\beval\s*\(/, "must not use eval (CSP unsafe-eval)");
  assert.ok(appJs.includes("http://www.w3.org/2000/svg"), "uses SVG namespace");
  assert.ok(appJs.includes("createElementNS"), "uses native SVG createElementNS");
});

test("real analytics HTTP server mounts the default built Vue 3 /demo/ without X-Mock and streams error audit events", async (t) => {
  const server = createAnalyticsServer({
    auth: {
      authenticate(request) {
        if (request.headers.authorization === "Bearer demo-token") {
          return {
            subject: "demo-east",
            regions: ["east"],
            accessTags: ["sales"],
            authSessionId: "demo-auth-1",
          };
        }
        return undefined;
      },
    },
    createSession: async () => ({
      async ask(_question, emit) {
        emit({ type: "progress", stage: "plan", message: "正在处理问数请求。" });
        emit(
          hostError("QUERY_FAILED", {
            stage: "plan",
            cause: "model_length",
            retryable: true,
            incomplete: true,
            audit: {
              requestId: "req-live-audit-01",
              catalogVersion: "sales-v-live",
              steps: [{ id: "lowest_region", requestId: "req-step-01" }],
            },
          })
        );
        emit({ type: "done" });
      },
      async abort() {},
      dispose() {},
    }),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  for (const [assetPath, expectedMime] of [
    ["/demo/", "text/html; charset=utf-8"],
    ["/demo/index.html", "text/html; charset=utf-8"],
    ["/demo/app.js", "text/javascript; charset=utf-8"],
    ["/demo/style.css", "text/css; charset=utf-8"],
  ]) {
    const res = await fetch(baseUrl + assetPath);
    assert.equal(res.status, 200, `GET ${assetPath}`);
    assert.equal(res.headers.get("content-type"), expectedMime);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-mock"), null);
  }

  const createRes = await fetch(baseUrl + "/api/sessions", {
    method: "POST",
    headers: { Authorization: "Bearer demo-token" },
  });
  assert.equal(createRes.status, 201);
  const { sessionId } = await createRes.json();

  const askRes = await fetch(`${baseUrl}/api/sessions/${sessionId}/ask`, {
    method: "POST",
    headers: {
      Authorization: "Bearer demo-token",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ question: "模拟中断校验" }),
  });
  assert.equal(askRes.status, 200);
  const events = (await askRes.text())
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)));

  const errEvt = events.find((e) => e.type === "error");
  assert.equal(errEvt.code, "QUERY_FAILED");
  assert.equal(errEvt.incomplete, true);
  assert.equal(errEvt.audit.requestId, "req-live-audit-01");
  assert.equal(errEvt.audit.steps[0].id, "lowest_region");
});

test("mock server supports interrupted-turn audit scenario and lowest-region two-step phrasing", async (t) => {
  process.env.MOCK_FRAME_DELAY_MS = "10";
  const server = createMockServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const createRes = await fetch(baseUrl + "/api/sessions", { method: "POST" });
  const { sessionId } = await createRes.json();

  const ask = async (question) => {
    const res = await fetch(`${baseUrl}/api/sessions/${sessionId}/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question }),
    });
    assert.equal(res.status, 200);
    return (await res.text())
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)));
  };

  const interrupted = await ask("模拟中断");
  const errEvt = interrupted.find((e) => e.type === "error");
  assert.equal(errEvt.code, "QUERY_FAILED");
  assert.equal(errEvt.incomplete, true);
  assert.equal(errEvt.cause, "model_length");
  assert.ok(errEvt.audit?.requestId);
  assert.equal(errEvt.audit?.steps?.length, 2);

  const twoStep = await ask("找出上月销售总额最低的区域并看其商品排名");
  const resultEvt = twoStep.find((e) => e.type === "result");
  assert.ok(Array.isArray(resultEvt?.steps) && resultEvt.steps.length === 2);
});
