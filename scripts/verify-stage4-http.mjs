import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalAuth } from "../src/adapters/http/identity-config.ts";
import { createAnalyticsServer } from "../src/adapters/http/server.ts";
import { createAnalyticsSession } from "../src/adapters/pi/sdk-session.ts";
import stage4HttpModel from "../tests/fixtures/stage4-http-model.ts";
import { runPostgres, withOrdersLock } from "./verification/postgres.ts";
import { exactAmount } from "./verification/stage3-postgres.mjs";

const expected = new Map(JSON.parse(runPostgres(`
  SELECT json_agg(json_build_array(o.region_id, s.amount::text)) FROM (
    SELECT o.region_id, sum(i.quantity * i.unit_price) AS amount
    FROM sales.order_items i JOIN sales.orders o USING (order_id)
    WHERE o.order_date >= TIMESTAMP '2026-10-01' AT TIME ZONE 'Asia/Shanghai'
      AND o.order_date < TIMESTAMP '2026-11-01' AT TIME ZONE 'Asia/Shanghai'
    GROUP BY o.region_id
  ) s JOIN sales.regions o USING (region_id);
`, true)));
const batchId = randomBytes(8).toString("hex");
const users = ["east", "south"].map((region) => ({
  subject: "stage4-" + region + "-" + batchId, regions: [region], accessTags: ["sales"], token: randomBytes(32).toString("base64url"),
}));
const server = createAnalyticsServer({
  auth: createLocalAuth(JSON.stringify(users)),
  createSession: (identity, sessionId) => createAnalyticsSession(identity, {
    sessionId, model: { provider: "stage4-http", id: "analytics-fixture" }, additionalFactories: [stage4HttpModel],
  }),
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = "http://127.0.0.1:" + server.address().port;
const report = [];
try {
  function send(user, path, question, signal = AbortSignal.timeout(35000)) {
    return fetch(origin + path, {
      method: "POST", headers: { Authorization: "Bearer " + user.token, "Content-Type": "application/json" },
      body: question ? JSON.stringify({ question }) : undefined, signal,
    });
  }
  const sessions = [];
  for (const user of users) {
    const response = await send(user, "/api/sessions");
    assert.equal(response.status, 201, await response.clone().text());
    sessions.push((await response.json()).sessionId);
  }
  async function ask(index, question) {
    const response = await send(users[index], "/api/sessions/" + sessions[index] + "/ask", question);
    assert.equal(response.status, 200, await response.clone().text());
    const wire = await response.text();
    assert.doesNotMatch(wire, /170\s*万/u);
    const events = wire.split("\n\n").filter(Boolean).map((frame) =>
      JSON.parse(frame.split("\n").find((line) => line.startsWith("data: ")).slice(6)));
    assert.equal(events.at(-1).type, "done");
    assert.equal(events.filter(({ type }) => type === "done").length, 1);
    report.push({ subject: users[index].subject, question, events });
    return events;
  }
  function checkResult(events, region) {
    const rows = events.find(({ type }) => type === "result")?.rows;
    assert.equal(rows?.length, 1);
    assert.equal(rows[0]["region.id"], region);
    assert.equal(exactAmount(rows[0].gross_revenue), exactAmount(expected.get(region)));
  }
  const sameQuestion = "按区域列出 2026 年 10 月的销售总额";
  checkResult(await ask(0, sameQuestion), "east");
  checkResult(await ask(1, sameQuestion), "south");
  checkResult(await ask(0, "只查华东销售额"), "east");
  checkResult(await ask(0, "改查全国"), "east");
  assert.equal((await ask(0, "只查华南销售额")).find(({ type }) => type === "error")?.code, "FORBIDDEN");
  assert.equal((await send(users[1], "/api/sessions/" + sessions[0] + "/ask", sameQuestion)).status, 404);
  function sessionDirectory(index) {
    const user = users[index];
    const owner = createHash("sha256").update(user.subject).digest("hex");
    return new URL("../.pi-local/host/" + owner + "/" + sessions[index] + "/", import.meta.url);
  }
  async function until(read) {
    const deadline = Date.now() + 5000;
    do {
      const result = await read();
      if (result) return result;
      await delay(100);
    } while (Date.now() < deadline);
  }
  await withOrdersLock(async (lockPid) => {
    const disconnect = new AbortController();
    const question = "查询 2001 年 1 月销售额";
    const cancellationRequests = new Map();
    const fetchOriginal = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const response = await fetchOriginal(url, init);
      if (typeof url === "string" && init?.method === "DELETE") {
        const match = /^\/cubejs-api\/v1\/running-query\/([a-f\d-]+)$/u.exec(new URL(url).pathname);
        if (match) cancellationRequests.set(match[1], { status: response.status });
      }
      return response;
    };
    try {
      const response = await send(users[0], "/api/sessions/" + sessions[0] + "/ask", question,
        AbortSignal.any([disconnect.signal, AbortSignal.timeout(15000)]));
      assert.equal(response.status, 200);
      const blocked = await until(() => runPostgres("SELECT EXISTS (SELECT FROM pg_stat_activity "
        + "WHERE usename = 'analytics_reader' AND " + lockPid + " = ANY(pg_blocking_pids(pid)));") === "t");
      assert.ok(blocked, "未观测到正在数据库中等待的查询");
      disconnect.abort();
      const tracePath = new URL("trace.jsonl", sessionDirectory(0));
      const trace = await until(async () => (await readFile(tracePath, "utf8")).trim().split(/\r?\n/u)
        .map((line) => JSON.parse(line)).find((record) => record.question === question));
      assert.equal(trace?.queryCount, 1);
      assert.equal(trace.queries[0].status, "cancelled", "SSE 客户端断开应取消在途 Cube 请求");
      const [{ requestId }] = trace.queries;
      const cancellation = await until(() => cancellationRequests.get(requestId));
      assert.equal(cancellation?.status, 200, "Cube 应收到与 Pi 追踪请求号一致的撤销请求");
      report.push({ question, cancellation: { traceId: trace.traceId, requestId, status: "cancelled", cubeHttpStatus: cancellation.status } });
    } finally {
      disconnect.abort();
      globalThis.fetch = fetchOriginal;
    }
  }, "sales");
  for (const [index] of users.entries()) {
    const directory = sessionDirectory(index);
    const files = (await readdir(directory)).filter((file) => file.endsWith(".jsonl"));
    assert.ok(files.length > 0, "应存在归属到单一身份的 JSONL 会话记录");
    for (const file of files) {
      const contents = await readFile(new URL(file, directory), "utf8");
      for (const { token } of users) assert.ok(!contents.includes(token), "凭据不可写入会话");
      const secret = process.env.CUBEJS_API_SECRET;
      if (secret) assert.ok(!contents.includes(secret), "Cube 密钥不可写入会话");
      assert.doesNotMatch(contents, /eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/u);
    }
  }
  await writeFile(new URL("../.pi-local/stage4-http.json", import.meta.url), JSON.stringify(report, null, 2) + "\n");
  console.log("HTTP/SSE 对账通过：两组身份隔离，错误模型文字未发布，断开确实取消在途查询。");
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
