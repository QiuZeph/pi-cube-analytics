import { createLocalAuth, readDirectory } from "../src/adapters/http/identity-config.ts";
import { createOidcAuth } from "../src/adapters/http/oidc.ts";
import { createAnalyticsServer } from "../src/adapters/http/server.ts";
import { createAnalyticsSession } from "../src/adapters/pi/sdk-session.ts";

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error("请配置 " + name + "。");
  return value;
}

const host = "127.0.0.1";
const port = Number(process.env.ANALYTICS_HTTP_PORT || 3200);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("HTTP 端口无效。");
const mode = process.env.ANALYTICS_HTTP_AUTH || "local";
const endpoint = process.env.OPENAI_API_ENDPOINT?.replace(/\/$/u, "");
const compatibleKey = process.env.OPENAI_API_KEY;
if (!process.env.DEEPSEEK_API_KEY && compatibleKey
  && ["https://api.deepseek.com", "https://api.deepseek.com/v1"].includes(endpoint ?? "")) {
  process.env.DEEPSEEK_API_KEY = compatibleKey;
}
const model = { provider: "deepseek", id: process.env.DEEPSEEK_MODEL || "deepseek-flash" };
const redirectUri = mode === "oidc" ? required("OIDC_REDIRECT_URI") : undefined;
let auth;
if (redirectUri) {
  auth = await createOidcAuth({
    issuer: required("OIDC_ISSUER"), clientId: required("OIDC_CLIENT_ID"), clientSecret: required("OIDC_CLIENT_SECRET"),
    redirectUri, directory: readDirectory(required("ANALYTICS_HTTP_DIRECTORY")),
  });
} else if (mode === "local") {
  auth = createLocalAuth(required("ANALYTICS_HTTP_LOCAL_USERS"));
} else {
  throw new Error("ANALYTICS_HTTP_AUTH 需为 local 或 oidc。");
}
required("DEEPSEEK_API_KEY");

const origin = redirectUri ? new URL(redirectUri).origin : "http://" + host + ":" + port;
const server = createAnalyticsServer({
  auth, origin,
  createSession: (identity, sessionId) => createAnalyticsSession(identity, { model, sessionId }),
});
server.listen(port, host, () => console.log("问数服务监听 http://" + host + ":" + port));
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close();
    server.closeAllConnections();
  });
}
