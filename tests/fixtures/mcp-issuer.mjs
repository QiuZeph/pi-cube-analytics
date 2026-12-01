import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

export const catalogScope = "catalog:read";
export const queryScope = "query:execute";

// Loopback-only authorization server for integration tests. Each run creates fresh keys and clients.
export async function startIssuer(resource) {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(publicKey), kid: randomUUID(), alg: "RS256", use: "sig" };
  const clients = new Map();
  const grants = [];
  function register(id, scopes) {
    const client = { id, secret: randomBytes(32).toString("base64url"), scopes };
    clients.set(id, client);
    return client;
  }
  async function issue(subject, scope, claims = {}, key = privateKey, typ = "at+jwt") {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ iss: issuer, aud: resource, sub: subject, scope, client_id: subject,
      iat: now, exp: now + 60, jti: randomUUID(), ...claims })
      .setProtectedHeader({ alg: "RS256", kid: jwk.kid, typ }).sign(key);
  }
  const server = createServer(async (req, res) => {
    const json = (status, value) => res.writeHead(status, {
      "Content-Type": "application/json", "Cache-Control": "no-store",
    }).end(JSON.stringify(value));
    if (req.method === "GET" && req.url === "/.well-known/oauth-authorization-server") {
      return json(200, { issuer, authorization_endpoint: issuer + "/authorize",
        token_endpoint: issuer + "/token", jwks_uri: issuer + "/jwks",
        response_types_supported: [], grant_types_supported: ["client_credentials"],
        scopes_supported: [catalogScope, queryScope], token_endpoint_auth_methods_supported: ["client_secret_basic"] });
    }
    if (req.method === "GET" && req.url === "/jwks") return json(200, { keys: [jwk] });
    if (req.method !== "POST" || req.url !== "/token") return json(404, {});
    const credentials = /^Basic (\S+)$/u.exec(req.headers.authorization ?? "");
    const [id, secret] = Buffer.from(credentials?.[1] ?? "", "base64").toString().split(":");
    const client = clients.get(id);
    if (!client || secret !== client.secret) return json(401, { error: "invalid_client" });
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const form = new URLSearchParams(Buffer.concat(chunks).toString());
    if (form.get("grant_type") !== "client_credentials" || form.get("resource") !== resource) {
      return json(400, { error: "invalid_request" });
    }
    const scope = form.get("scope") || "";
    if (!scope || !scope.split(" ").every((s) => client.scopes.includes(s))) return json(400, { error: "invalid_scope" });
    grants.push({ id, resource, scope });
    return json(200, { token_type: "Bearer", access_token: await issue(id, scope), expires_in: 60, scope });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const issuer = "http://127.0.0.1:" + server.address().port;
  return { issuer, register, issue, grants, close: () => closeServer(server) };
}

export async function closeServer(server) {
  const closed = new Promise((resolve) => server.close(resolve));
  server.closeAllConnections();
  await closed;
}
