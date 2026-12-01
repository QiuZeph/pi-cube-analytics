import assert from "node:assert/strict";
import { once } from "node:events";
import { createDashboard, dashboardAccounts, queryThroughMcp } from "../examples/dashboard/server.mjs";
import { exactAmount, postgresGrossByRegion } from "./verification/stage3-postgres.mjs";

const origin = "https://" + (process.env.PILOT_DOMAIN || "localhost") + ":" + (process.env.PILOT_PORT || "8443");
const config = process.env.ANALYTICS_HTTP_LOCAL_USERS;
const users = JSON.parse(config);
const postgres = postgresGrossByRegion();
const dashboard = createDashboard({
  authenticate: dashboardAccounts(config, process.env.ANALYTICS_MCP_LOCAL_USERS),
  query: queryThroughMcp(origin + "/mcp"),
}).listen(0, "127.0.0.1");
await once(dashboard, "listening");
const url = "http://127.0.0.1:" + dashboard.address().port;
const amount = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

try {
  assert.equal((await fetch(url)).status, 401);
  for (const region of ["east", "south"]) {
    const user = users.find(({ regions }) => regions.length === 1 && regions[0] === region);
    const expected = postgres.find((row) => row["region.id"] === region);
    assert.ok(expected && user);
    const basic = "Basic " + Buffer.from(user.subject + ":" + user.token).toString("base64");
    const view = (filter) => fetch(url + "/?" + filter, { headers: { Authorization: basic }, signal: AbortSignal.timeout(15000) });
    const opposite = region === "east" ? "south" : "east";
    const response = await view("month=2026-10&region=" + region);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(html.includes(amount.format(expected.gross_revenue)));
    assert.ok(html.includes(expected["region.name"]));
    assert.doesNotMatch(html, new RegExp('option value="' + opposite + '"'));
    assert.equal((await view("month=2026-10&region=" + opposite)).status, 403);
    assert.match(await (await view("month=2001-01")).text(), /没有符合条件的销售记录/);
    const headers = { Authorization: "Bearer " + user.token, "Content-Type": "application/json" };
    const opened = await fetch(origin + "/api/sessions", { method: "POST", headers, signal: AbortSignal.timeout(10000) });
    assert.equal(opened.status, 201);
    const { sessionId } = await opened.json();
    const sessionUrl = origin + "/api/sessions/" + sessionId;
    try {
      const response = await fetch(sessionUrl + "/ask", {
        method: "POST", headers, signal: AbortSignal.timeout(35000),
        body: JSON.stringify({ question: "按区域列出 2026 年 10 月的销售总额" }),
      });
      assert.equal(response.status, 200);
      const result = (await response.text()).split("\n").filter((line) => line.startsWith("data: "))
        .map((line) => JSON.parse(line.slice(6))).find(({ type }) => type === "result");
      assert.equal(result?.rows?.length, 1);
      assert.equal(result.rows[0]["region.id"], region);
      assert.equal(exactAmount(result.rows[0].gross_revenue), exactAmount(expected.gross_revenue));
      console.log(region, "看板、Pi 和 PostgreSQL 一致，空结果和跨区拒绝通过。");
    } finally {
      await fetch(sessionUrl, { method: "DELETE", headers, signal: AbortSignal.timeout(10000) });
    }
  }
} finally {
  await new Promise((resolve) => { dashboard.close(resolve); dashboard.closeAllConnections(); });
}
