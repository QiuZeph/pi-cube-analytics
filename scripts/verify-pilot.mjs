import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { exactAmount } from "./verification/stage3-postgres.mjs";

const origin = new URL("https://" + (process.env.PILOT_DOMAIN || "localhost") + ":" + (process.env.PILOT_PORT || "8443")).origin;
const users = JSON.parse(process.env.ANALYTICS_HTTP_LOCAL_USERS);
const clients = JSON.parse(process.env.ANALYTICS_MCP_LOCAL_USERS);
const expected = { east: "1585", south: "1400" };
const auth = (user) => ({ Authorization: "Bearer " + user.token, Origin: origin });
const send = (path, options = {}) => fetch(origin + path, { ...options, signal: AbortSignal.timeout(40_000) });

for (const path of ["/health", "/mcp/health"]) {
  const response = await send(path);
  assert.equal(response.status, 200, path);
  assert.equal((await response.json()).status, "ready");
}
assert.equal((await send("/mcp")).status, 401);
assert.equal((await send("/api/sessions", { method: "POST" })).status, 401);
assert.equal((await send("/mcp/health", { headers: { Origin: "https://untrusted.example" } })).status, 403);
assert.equal((await send("/health", { headers: { Origin: "https://untrusted.example" } })).status, 403);

const report = [];
for (const [region, amount] of Object.entries(expected)) {
  const sessionOwner = users.find(({ regions }) => regions.length === 1 && regions[0] === region);
  const mcpCaller = clients.find(({ regions }) => regions.length === 1 && regions[0] === region);
  assert.ok(sessionOwner && mcpCaller, "试点验收需分别配置华东和华南身份。");
  const client = new Client({ name: "pilot-verification", version: "1.0.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(origin + "/mcp"), {
      requestInit: { headers: auth(mcpCaller) },
    }));
    assert.equal((await client.listTools()).tools.length, 3);
    const parameters = { metric: "gross_revenue", groupBy: ["region"], time: { month: "2026-10" } };
    const query = async (args) => (await client.callTool({
      name: "cube_query", arguments: args,
    })).structuredContent;
    const result = await query(parameters);
    assert.equal(result.kind, "result", JSON.stringify(result));
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0]["region.id"], region);
    assert.equal(exactAmount(result.rows[0].gross_revenue), amount);
    const other = region === "east" ? "south" : "east";
    assert.equal((await query({ ...parameters, region: other })).code, "FORBIDDEN");

    const headers = { ...auth(sessionOwner), "Content-Type": "application/json" };
    const session = await send("/api/sessions", { method: "POST", headers });
    assert.equal(session.status, 201);
    const { sessionId } = await session.json();
    const sessionPath = "/api/sessions/" + sessionId;
    try {
      const response = await send(sessionPath + "/ask", {
        method: "POST", headers, body: JSON.stringify({ question: "按区域列出 2026 年 10 月的销售总额" }),
      });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type"), /^text\/event-stream/u);
      const events = (await response.text()).split("\n").filter((line) => line.startsWith("data: "))
        .map((line) => JSON.parse(line.slice(6)));
      assert.equal(events[0]?.type, "progress");
      assert.equal(events.at(-1)?.type, "done");
      const answer = events.find(({ type }) => type === "result");
      assert.deepEqual(answer?.rows, result.rows, JSON.stringify(events));
      assert.equal(answer.catalogVersion, result.catalogVersion);
      assert.ok(answer.requestId && result.requestId);
      report.push({ region, requestId: answer.requestId, mcpRequestId: result.requestId, rows: answer.rows });
      console.log(region, "HTTPS 数据和区域权限通过，Agent 请求号", answer.requestId);
    } finally {
      assert.equal((await send(sessionPath, { method: "DELETE", headers })).status, 204);
    }
  } finally {
    await client.close();
  }
}

const directory = new URL("../.pi-local/", import.meta.url);
await mkdir(directory, { recursive: true });
await writeFile(new URL("pilot-verification.json", directory), JSON.stringify({ origin, checks: report }, null, 2) + "\n");
