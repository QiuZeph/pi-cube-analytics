import type { IncomingMessage } from "node:http";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { AnalyticsIdentity } from "../../application/access-scope.ts";
import { createLocalAuth, readDirectory } from "../http/identity-config.ts";

export const catalogScope = "catalog:read";
export const queryScope = "query:execute";
export type McpScope = typeof catalogScope | typeof queryScope;
const supportedScopes: McpScope[] = [catalogScope, queryScope];

export type McpAuth = {
  authenticate(request: IncomingMessage): (AnalyticsIdentity & { scopes?: ReadonlySet<string> }) | undefined
    | Promise<(AnalyticsIdentity & { scopes?: ReadonlySet<string> }) | undefined>;
  dispose?: () => void;
  oauth?: {
    metadataPath: string;
    metadataUrl: string;
    metadata: { resource: string; authorization_servers: string[]; scopes_supported: McpScope[] };
  };
};

function readUrl(value: string | undefined, name: string) {
  const url = URL.parse(value ?? "");
  const loopback = url?.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);
  if (!url || (!loopback && url.protocol !== "https:") || url.username || url.password || url.hash || url.search) {
    throw new Error(name + " 必须是 HTTPS URL，本地测试可使用环回 HTTP。");
  }
  return url;
}

export function createMcpAuth(env: NodeJS.ProcessEnv): McpAuth {
  const mode = env.ANALYTICS_MCP_AUTH ?? "local";
  if (mode === "local") {
    const users = env.ANALYTICS_MCP_LOCAL_USERS;
    if (!users) throw new Error("请配置 ANALYTICS_MCP_LOCAL_USERS。");
    return createLocalAuth(users, "ANALYTICS_MCP_LOCAL_USERS");
  }
  if (mode !== "oauth") throw new Error("ANALYTICS_MCP_AUTH 必须是 local 或 oauth。");

  const issuer = env.ANALYTICS_MCP_OAUTH_ISSUER ?? "";
  readUrl(issuer, "ANALYTICS_MCP_OAUTH_ISSUER");
  const jwksUri = readUrl(env.ANALYTICS_MCP_OAUTH_JWKS_URI, "ANALYTICS_MCP_OAUTH_JWKS_URI");
  const resource = readUrl(env.ANALYTICS_MCP_OAUTH_RESOURCE, "ANALYTICS_MCP_OAUTH_RESOURCE");
  if (resource.pathname !== "/mcp") throw new Error("ANALYTICS_MCP_OAUTH_RESOURCE 必须指向 /mcp。");
  const directory = readDirectory(env.ANALYTICS_MCP_DIRECTORY ?? "", "ANALYTICS_MCP_DIRECTORY");
  const jwks = createRemoteJWKSet(jwksUri);
  const metadataPath = "/.well-known/oauth-protected-resource" + resource.pathname;

  return {
    oauth: {
      metadataPath,
      metadataUrl: resource.origin + metadataPath,
      metadata: { resource: resource.href, authorization_servers: [issuer], scopes_supported: supportedScopes },
    },
    async authenticate(request) {
      const authorization = request.headers.authorization ?? "";
      const token = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/iu.exec(authorization)?.[1];
      if (!token) return;
      try {
        const { payload } = await jwtVerify(token, jwks, {
          issuer, audience: resource.href, typ: "at+jwt", algorithms: ["RS256", "PS256", "ES256"],
          requiredClaims: ["iss", "aud", "sub", "exp"],
        });
        const identity = directory.get(payload.sub ?? "");
        if (identity) {
          const scopes = typeof payload.scope === "string" ? payload.scope.split(" ") : [];
          const expMs = typeof payload.exp === "number" ? payload.exp * 1000 : undefined;
          return {
            ...identity,
            scopes: new Set(scopes),
            ...(expMs !== undefined ? { isActive: () => Date.now() < expMs } : {}),
          };
        }
      } catch {
        return;
      }
    },
  };
}
