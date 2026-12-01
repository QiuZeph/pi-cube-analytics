import { createDashboard, dashboardAccounts, queryThroughMcp } from "../examples/dashboard/server.mjs";

const port = Number(process.env.DASHBOARD_PORT ?? 3220);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("DASHBOARD_PORT 无效。");
const endpoint = "https://" + (process.env.PILOT_DOMAIN || "localhost") + ":" + (process.env.PILOT_PORT || "8443") + "/mcp";
const server = createDashboard({
  authenticate: dashboardAccounts(process.env.ANALYTICS_HTTP_LOCAL_USERS, process.env.ANALYTICS_MCP_LOCAL_USERS),
  query: queryThroughMcp(endpoint),
});
server.listen(port, "127.0.0.1", () => console.log("运营看板监听 http://127.0.0.1:" + port));
