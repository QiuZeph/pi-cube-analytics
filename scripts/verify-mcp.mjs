import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createLocalMcpServer } from "../src/adapters/mcp/local-server.ts";
import { createAnalyticsSession } from "../src/adapters/pi/sdk-session.ts";
import stage4HttpModel from "../tests/fixtures/stage4-http-model.ts";
import { exactAmount, postgresAnswers } from "./verification/stage3-postgres.mjs";

const users = ["east", "south"].map((region) => ({
  subject: "mcp-check-" + region, regions: [region], accessTags: ["sales"], token: randomBytes(32).toString("base64url"),
}));
const expected = postgresAnswers();
const normalize = (rows) => rows.map((row) => ({ ...row, gross_revenue: exactAmount(row.gross_revenue) }));
const server = (await createLocalMcpServer(JSON.stringify(users))).listen(0, "127.0.0.1");
await once(server, "listening");
const url = new URL("http://127.0.0.1:" + server.address().port + "/mcp");
const input = {
  metric: "gross_revenue", time: { month: "2026-10" }, groupBy: ["product"],
  sort: { field: "gross_revenue", direction: "desc" }, limit: 5,
};

try {
  assert.equal((await fetch(url)).status, 401);
  for (const user of users) {
    const [region] = user.regions;
    const client = new Client({ name: "mcp-verification", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: "Bearer " + user.token } },
    });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      assert.equal(tools.length, 3);
      const call = async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
      const metrics = await call("cube_search", { term: "销售额" });
      assert.deepEqual(metrics.candidates.map(({ id }) => id), ["gross_revenue"]);
      const dims = await call("cube_dimensions", { metric: "gross_revenue" });
      assert.deepEqual(dims.candidates.find(({ id }) => id === "region").values.map(({ id }) => id), [region]);
      const result = await call("cube_query", input);
      assert.equal(result.kind, "result", JSON.stringify(result));
      assert.equal(result.regionLabel, "授权区域");
      assert.ok(expected[region].rows.length > 0);
      assert.deepEqual(normalize(result.rows), normalize(expected[region].rows));
      const denied = await call("cube_query", { ...input, region: region === "east" ? "south" : "east" });
      assert.equal(denied.code, "FORBIDDEN");
      console.log("MCP", region, "查数与独立 PostgreSQL 一致，越区查询被拒绝。");

      const session = await createAnalyticsSession(user, {
        model: { provider: "stage4-http", id: "analytics-fixture" }, additionalFactories: [stage4HttpModel],
      });
      try {
        const grouped = await call("cube_query", { metric: input.metric, time: input.time, groupBy: ["region"] });
        assert.equal(grouped.kind, "result", JSON.stringify(grouped));
        async function ask(question) {
          const events = [];
          await session.ask(question, (event) => events.push(event));
          assert.equal(events.at(-1)?.type, "done");
          return events;
        }
        const first = await ask("按区域列出 2026 年 10 月的销售总额");
        const followup = await ask("改查全国");
        for (const events of [first, followup]) {
          const pi = events.find(({ type }) => type === "result");
          assert.deepEqual(pi?.rows, grouped.rows, JSON.stringify(events));
          assert.deepEqual(pi?.columns, grouped.columns);
          assert.deepEqual(pi?.metric, grouped.metric);
        }
        const opposite = region === "east" ? "华南" : "华东";
        const rejected = await ask("只查" + opposite + "销售额");
        assert.equal(rejected.find(({ type }) => type === "error")?.code, "FORBIDDEN");
        console.log("Pi", region, "首轮和追问都与 MCP 一致，越区追问被拒绝。");
      } finally {
        session.dispose();
      }
    } finally {
      await client.close();
    }
  }
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
