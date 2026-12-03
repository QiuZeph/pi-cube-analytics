import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";

const deepseekKey = process.env.DEEPSEEK_API_KEY
  || (/^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/u.test(process.env.OPENAI_API_ENDPOINT ?? "") ? process.env.OPENAI_API_KEY : undefined);
if (!deepseekKey || !/^[A-Za-z0-9_-]+$/u.test(deepseekKey)) {
  throw new Error("请先在本地 .env 配置可用的 DeepSeek 凭据。");
}
const model = process.env.DEEPSEEK_MODEL || "deepseek-flash";
if (!/^[A-Za-z0-9_.-]+$/u.test(model)) throw new Error("DEEPSEEK_MODEL 格式无效。");

const secret = () => randomBytes(32).toString("base64url");
const identities = (entry) => ["east", "south"].map((region) => ({
  subject: "pilot-" + entry + "-" + region, regions: [region], accessTags: ["sales"], token: secret(),
}));

try {
  await writeFile(new URL("../.env.pilot", import.meta.url), [
    "PILOT_IMAGE=pi-cube-analytics:pilot",
    "PILOT_DOMAIN=localhost",
    "PILOT_BIND_ADDRESS=127.0.0.1",
    "PILOT_PORT=8443",
    "MYSQL_ADMIN_PASSWORD=" + secret(),
    "MYSQL_READER_PASSWORD=" + secret(),
    "CUBEJS_API_SECRET=" + secret(),
    "DEEPSEEK_API_KEY=" + deepseekKey,
    "DEEPSEEK_MODEL=" + model,
    "ANALYTICS_HTTP_LOCAL_USERS='" + JSON.stringify(identities("agent")) + "'",
    "ANALYTICS_MCP_LOCAL_USERS='" + JSON.stringify(identities("mcp")) + "'",
    "",
  ].join("\n"), { flag: "wx", mode: 0o600 });
  console.log("已生成 .env.pilot，使用独立的本地测试目录和令牌。");
} catch (error) {
  if (error.code !== "EEXIST") throw error;
  console.log(".env.pilot 已存在，继续使用现有配置。");
}
