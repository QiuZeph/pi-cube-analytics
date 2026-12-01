import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createLocalMcpServer } from "../src/adapters/mcp/local-server.ts";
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
    } finally {
      await client.close();
    }
  }
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
