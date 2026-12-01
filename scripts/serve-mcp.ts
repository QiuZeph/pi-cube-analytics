import { createLocalMcpServer } from "../src/adapters/mcp/local-server.ts";

const host = process.env.ANALYTICS_MCP_HOST || "127.0.0.1";
const port = Number(process.env.ANALYTICS_MCP_PORT ?? 3210);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("ANALYTICS_MCP_PORT 必须是有效端口。");
const users = process.env.ANALYTICS_MCP_LOCAL_USERS;
if (!users) throw new Error("请配置 ANALYTICS_MCP_LOCAL_USERS。");
const server = await createLocalMcpServer(users, process.env.ANALYTICS_MCP_ORIGIN);
server.listen(port, host, () => console.log("MCP 查询服务监听 http://" + host + ":" + port + "/mcp"));
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close();
    server.closeAllConnections();
  });
}
