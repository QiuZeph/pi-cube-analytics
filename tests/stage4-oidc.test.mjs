import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { createAnalyticsServer } from "../src/adapters/http/server.ts";
import { createOidcAuth } from "../src/adapters/http/oidc.ts";

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  return "http://127.0.0.1:" + server.address().port;
}

test("OIDC verifies PKCE, state and nonce and derives regional access from a server directory", async (t) => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const codes = new Map();
  const clientId = "analytics-test";
  const clientSecret = "oidc-fixture-secret";
  const issuer = await listen(t, createServer(async (request, response) => {
    const url = new URL(request.url, issuer);
    if (url.pathname === "/.well-known/openid-configuration") {
      response.setHeader("Content-Type", "application/json");
      return response.end(JSON.stringify({
        issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
        jwks_uri: issuer + "/jwks", response_types_supported: ["code"], subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"], code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_post"],
      }));
    }
    if (url.pathname === "/jwks") {
      response.setHeader("Content-Type", "application/json");
      return response.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test-key" }] }));
    }
    if (url.pathname === "/token") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const params = new URLSearchParams(Buffer.concat(chunks).toString());
      const code = codes.get(params.get("code"));
      codes.delete(params.get("code"));
      const proof = createHash("sha256").update(params.get("code_verifier") ?? "").digest("base64url");
      if (!code || code.challenge !== proof || params.get("client_secret") !== clientSecret
        || params.get("redirect_uri") !== code.redirectUri) return response.writeHead(400).end();
      const now = Math.floor(Date.now() / 1000);
      const jwt = [ { alg: "RS256", kid: "test-key" }, {
        iss: issuer, sub: code.subject, aud: clientId, iat: now, exp: now + 300, nonce: code.nonce, regions: ["north"],
      } ].map((x) => Buffer.from(JSON.stringify(x)).toString("base64url")).join(".");
      const signature = sign("RSA-SHA256", Buffer.from(code.wrongSignature ? jwt + "tampered" : jwt), privateKey).toString("base64url");
      response.setHeader("Content-Type", "application/json");
      return response.end(JSON.stringify({ token_type: "Bearer", access_token: "idp-access-only", id_token: jwt + "." + signature }));
    }
    return response.writeHead(404).end();
  }));

  let implementation;
  const seen = [];
  const origin = await listen(t, createAnalyticsServer({
    auth: {
      authenticate: (...args) => implementation.authenticate(...args),
      handle: (...args) => implementation.handle(...args),
    },
    createSession: async (identity) => {
      seen.push(identity);
      return { async ask() {}, async abort() {}, dispose() {} };
    },
  }));
  const redirectUri = origin + "/auth/callback";
  implementation = await createOidcAuth({
    issuer, clientId, clientSecret, redirectUri, allowLoopbackIssuer: true,
    directory: new Map([
      ["oidc-east", { subject: "oidc-east", accessTags: ["sales"], regions: ["east"] }],
      ["oidc-south", { subject: "oidc-south", accessTags: ["sales"], regions: ["south"] }],
    ]),
  });
  const cookie = (response, prefix) => response.headers.getSetCookie().find((value) => value.startsWith(prefix))?.split(";")[0];
  async function beginLogin(subject, code, { wrongNonce = false, wrongSignature = false } = {}) {
    const login = await fetch(origin + "/auth/login", { redirect: "manual" });
    assert.equal(login.status, 302);
    const authUrl = new URL(login.headers.get("location"));
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    assert.ok(authUrl.searchParams.get("state") && authUrl.searchParams.get("nonce"));
    assert.equal(authUrl.searchParams.get("redirect_uri"), redirectUri);
    codes.set(code, {
      subject, nonce: wrongNonce ? "wrong-nonce" : authUrl.searchParams.get("nonce"),
      challenge: authUrl.searchParams.get("code_challenge"), redirectUri, wrongSignature,
    });
    const state = authUrl.searchParams.get("state");
    const transaction = cookie(login, "analytics_oidc_tx=");
    const callback = (suppliedState = state) => fetch(redirectUri + "?" + new URLSearchParams({ code, state: suppliedState }),
      { headers: { cookie: transaction } });
    return callback;
  }
  const east = await beginLogin("oidc-east", "one");
  assert.equal((await east("incorrect-state")).status, 400);
  const eastSession = await east();
  assert.equal(eastSession.status, 200);
  assert.equal((await east()).status, 400);
  const eastCookie = cookie(eastSession, "analytics_oidc_session=");
  assert.ok(eastCookie && !eastCookie.includes("idp-access-only"));
  const southSession = await (await beginLogin("oidc-south", "two"))();
  const southCookie = cookie(southSession, "analytics_oidc_session=");
  assert.notEqual(eastCookie, southCookie);
  for (const session of [eastCookie, southCookie]) {
    assert.equal((await fetch(origin + "/api/sessions", { method: "POST", headers: { cookie: session } })).status, 201);
  }
  assert.deepEqual(seen.map(({ regions }) => regions), [["east"], ["south"]]);
  assert.equal((await (await beginLogin("outsider", "three"))()).status, 403);
  assert.equal((await (await beginLogin("oidc-east", "four", { wrongNonce: true }))()).status, 400);
  assert.equal((await (await beginLogin("oidc-east", "five", { wrongSignature: true }))()).status, 400);
});
