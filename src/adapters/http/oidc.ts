import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  allowInsecureRequests, authorizationCodeGrant, buildAuthorizationUrl, calculatePKCECodeChallenge,
  discovery, enableNonRepudiationChecks, randomNonce, randomPKCECodeVerifier, randomState,
} from "openid-client";
import type { AnalyticsIdentity } from "../../application/access-scope.ts";
import type { HttpAuth } from "./server.ts";

type Options = {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  directory: ReadonlyMap<string, AnalyticsIdentity>;
  allowLoopbackIssuer?: boolean;
};

const txCookie = "analytics_oidc_tx";
const sessionCookie = "analytics_oidc_session";
const callbackPath = "/auth/callback";
const transactionSeconds = 300;
const maxLogins = 128;

function cookieValue(request: IncomingMessage, name: string) {
  return request.headers.cookie?.split(";").map((cookie) => cookie.trim())
    .find((cookie) => cookie.startsWith(name + "="))?.slice(name.length + 1);
}

function loopbackHttp(url: URL) {
  return url.protocol === "http:" && url.hostname === "127.0.0.1";
}

export async function createOidcAuth(options: Options): Promise<HttpAuth> {
  const issuer = new URL(options.issuer);
  const callback = new URL(options.redirectUri);
  const localIssuer = options.allowLoopbackIssuer === true && loopbackHttp(issuer);
  if ((issuer.protocol !== "https:" && !localIssuer) || issuer.username || issuer.password || issuer.search || issuer.hash) {
    throw new Error("OIDC issuer 必须是有效的 HTTPS 地址。");
  }
  if ((callback.protocol !== "https:" && !loopbackHttp(callback)) || callback.pathname !== callbackPath
    || callback.username || callback.password || callback.search || callback.hash) {
    throw new Error("OIDC 回调地址应指向 /auth/callback。");
  }
  const configuration = await discovery(issuer, options.clientId, options.clientSecret, undefined,
    localIssuer ? { execute: [allowInsecureRequests] } : undefined);
  enableNonRepudiationChecks(configuration);
  const transactions = new Map<string, { verifier: string; nonce: string; expires: number }>();
  const sessions = new Map<string, { subject: string; expires: number }>();
  const revocationListeners = new Set<(authSessionId: string) => Promise<void> | void>();
  const secure = callback.protocol === "https:" ? "; Secure" : "";
  const cookie = (name: string, value: string, path: string, seconds: number) =>
    name + "=" + value + "; Path=" + path + "; HttpOnly; SameSite=Lax; Max-Age=" + seconds + secure;
  const clearTransaction = () => cookie(txCookie, "", callbackPath, 0);
  const clearSession = () => cookie(sessionCookie, "", "/", 0);

  function respond(response: ServerResponse, status: number, data: unknown, cookies: string[] = []) {
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer", ...(cookies.length ? { "Set-Cookie": cookies } : {}),
    });
    response.end(JSON.stringify(data));
  }

  function removeExpired<T extends { expires: number }>(entries: Map<string, T>) {
    for (const [key, value] of entries) if (value.expires <= Date.now()) entries.delete(key);
  }

  async function revokeSession(token: string) {
    if (!sessions.delete(token)) return;
    await Promise.all([...revocationListeners].map(async (listener) => {
      try { await listener(token); } catch { /* revocation remains effective even if cleanup fails */ }
    }));
  }

  async function removeExpiredSessions() {
    await Promise.all([...sessions.entries()]
      .filter(([, session]) => session.expires <= Date.now())
      .map(([token]) => revokeSession(token)));
  }

  return {
    async authenticate(request) {
      const token = cookieValue(request, sessionCookie);
      if (!token) return;
      const session = sessions.get(token);
      if (!session) return;
      if (session.expires <= Date.now()) {
        await revokeSession(token);
        return;
      }
      const identity = options.directory.get(session.subject);
      if (!identity) {
        await revokeSession(token);
        return;
      }
      return {
        ...identity,
        authSessionId: token,
        authExpiresAt: session.expires,
        isActive: () => sessions.get(token) === session && session.expires > Date.now(),
      };
    },
    onRevoke(listener) {
      revocationListeners.add(listener);
      return () => revocationListeners.delete(listener);
    },
    async handle(request, response, url) {
      if (request.method === "GET" && url.pathname === "/auth/login") {
        removeExpired(transactions);
        if (transactions.size >= maxLogins) {
          respond(response, 503, { error: "当前登录请求过多。" });
          return true;
        }
        const verifier = randomPKCECodeVerifier();
        const nonce = randomNonce();
        const state = randomState();
        const challenge = await calculatePKCECodeChallenge(verifier);
        const authorization = buildAuthorizationUrl(configuration, {
          redirect_uri: callback.href, scope: "openid", code_challenge: challenge, code_challenge_method: "S256", state, nonce,
        });
        transactions.set(state, { verifier, nonce, expires: Date.now() + transactionSeconds * 1000 });
        response.writeHead(302, { Location: authorization.href, "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer", "Set-Cookie": cookie(txCookie, state, callbackPath, transactionSeconds) }).end();
        return true;
      }
      if (request.method === "GET" && url.pathname === callbackPath) {
        const state = cookieValue(request, txCookie);
        const transaction = state ? transactions.get(state) : undefined;
        if (!state || !transaction || transaction.expires <= Date.now() || url.searchParams.get("state") !== state) {
          respond(response, 400, { error: "登录回调无效或已过期，请重新登录。" });
          return true;
        }
        transactions.delete(state);
        const currentUrl = new URL(callback);
        currentUrl.search = url.search;
        let claims;
        try {
          const tokens = await authorizationCodeGrant(configuration, currentUrl, {
            expectedState: state, expectedNonce: transaction.nonce, pkceCodeVerifier: transaction.verifier, idTokenExpected: true,
          });
          claims = tokens.claims();
        } catch {
          respond(response, 400, { error: "登录校验失败，请重新登录。" }, [clearTransaction()]);
          return true;
        }
        if (!claims || !options.directory.has(claims.sub)) {
          respond(response, 403, { error: "当前身份未获问数权限。" }, [clearTransaction()]);
          return true;
        }
        await removeExpiredSessions();
        const oldSession = cookieValue(request, sessionCookie);
        if (oldSession) await revokeSession(oldSession);
        if (sessions.size >= maxLogins) {
          respond(response, 503, { error: "可用登录会话已满，请稍后重试。" }, [clearTransaction()]);
          return true;
        }
        const seconds = Math.min(3600, claims.exp - Math.floor(Date.now() / 1000));
        if (seconds <= 0) {
          respond(response, 400, { error: "登录凭据已到期。" }, [clearTransaction()]);
          return true;
        }
        const token = randomBytes(32).toString("base64url");
        sessions.set(token, { subject: claims.sub, expires: Date.now() + seconds * 1000 });
        respond(response, 200, { authenticated: true }, [clearTransaction(), cookie(sessionCookie, token, "/", seconds)]);
        return true;
      }
      if (request.method === "POST" && url.pathname === "/auth/logout") {
        const token = cookieValue(request, sessionCookie);
        if (token) await revokeSession(token);
        respond(response, 200, { authenticated: false }, [clearSession()]);
        return true;
      }
      return false;
    },
    dispose() {
      transactions.clear();
      sessions.clear();
    },
  };
}
