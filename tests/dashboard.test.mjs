import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createDashboard, dashboardAccounts } from "../examples/dashboard/server.mjs";

const users = ["east", "south"].map((region) => ({
  subject: "test-" + region, regions: [region], accessTags: ["sales"], token: "test-viewer-" + region + "-01234567890123456789",
}));
const clients = users.map(({ subject, ...user }) => ({ ...user, subject: "mcp-" + subject, token: "mcp-" + user.token }));
const directory = (entries) => JSON.stringify(entries);
const basic = (user) => "Basic " + Buffer.from(user.subject + ":" + user.token).toString("base64");

test("dashboard binds viewers to matching MCP scope and rejects ambiguous pairings", () => {
  const accounts = dashboardAccounts(directory(users), directory(clients));
  assert.equal(accounts(basic(users[0])).mcpToken, clients[0].token);
  assert.equal(accounts(basic({ ...users[1], token: users[0].token })), undefined);
  assert.throws(() => dashboardAccounts(directory(users), directory([clients[1]])), /对应/);
});

test("dashboard renders scoped data, a useful empty state and rejects unauthorized filters before MCP", async (t) => {
  const calls = [];
  const server = createDashboard({
    authenticate: dashboardAccounts(directory(users), directory(clients)),
    async query(token, input) {
      calls.push({ token, input });
      return { rows: input.time.month === "2001-01" ? [] : [
        { "region.id": "east", "region.name": "<华东>", gross_revenue: "1585.00" },
      ], requestId: "test-request", catalogVersion: "catalog-test" };
    },
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const url = "http://127.0.0.1:" + server.address().port;
  const request = (path, user = users[0]) => fetch(url + path, { headers: { Authorization: basic(user) } });
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await request("/?month=2026-10&region=south")).status, 403);
  assert.equal((await request("/?month=2026-13")).status, 400);
  assert.deepEqual(calls, []);
  const result = await request("/?month=2026-10&region=east");
  const html = await result.text();
  assert.equal(result.status, 200);
  assert.match(html, /1,585\.00/);
  assert.match(html, /&lt;华东&gt;/);
  assert.match(html, /<th scope="col">/);
  assert.ok(users.concat(clients).every(({ token }) => !html.includes(token)));
  assert.deepEqual(calls[0], { token: clients[0].token, input: {
    metric: "gross_revenue", groupBy: ["region"], time: { month: "2026-10" }, region: "east",
  } });
  assert.match(await (await request("/?month=2001-01")).text(), /没有符合条件的销售记录/);
});
