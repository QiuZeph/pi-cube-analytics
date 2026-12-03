import { createLocalCubeClient } from "../src/infrastructure/cube/client.ts";
import { referenceSql } from "../scripts/evaluation/sales.mjs";
import { businessReader } from "../scripts/verification/mysql.ts";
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
        iss: issuer, sub: code.subject, aud: clientId, iat: code.expired ? now - 7200 : now, exp: code.expired ? now - 3600 : now + 300, nonce: code.nonce, regions: ["north"],
      } ].map((x) => Buffer.from(JSON.stringify(x)).toString("base64url")).join(".");
      const signature = sign("RSA-SHA256", Buffer.from(code.wrongSignature ? jwt + "tampered" : jwt), privateKey).toString("base64url");
      response.setHeader("Content-Type", "application/json");
      return response.end(JSON.stringify({ token_type: "Bearer", access_token: "idp-access-only", id_token: jwt + "." + signature }));
    }
    return response.writeHead(404).end();
  }));

  let implementation;
  const seen = [];
  const sessionPaths = [];
  const hosts = [];
  let abortCount = 0;
  let disposeCount = 0;
  let blockNextCreation = false;
  let creationStarted;
  let releaseCreation;
  const attachRevocationListeners = [];
  const origin = await listen(t, createAnalyticsServer({
    auth: {
      authenticate: (...args) => implementation.authenticate(...args),
      handle: (...args) => implementation.handle(...args),
      onRevoke(listener) {
        let remove;
        let active = true;
        const attach = () => { if (active) remove = implementation.onRevoke(listener); };
        attachRevocationListeners.push(attach);
        return () => { active = false; remove?.(); };
      },
    },
    createSession: async (identity) => {
      seen.push(identity);
      if (blockNextCreation) {
        blockNextCreation = false;
        creationStarted();
        await new Promise((resolve) => { releaseCreation = resolve; });
      }
      let finishAsk;
      const host = {
        async ask(_question, emit) {
          if (_question === "查询十月销售额") {
            const rows = await createLocalCubeClient(identity).load({
              measures: ["sales_gross.gross_revenue"], timezone: "Asia/Shanghai",
              filters: [
                { member: "sales_gross.order_date", operator: "afterOrOnDate", values: ["2026-10-01"] },
                { member: "sales_gross.order_date", operator: "beforeDate", values: ["2026-11-01"] },
              ],
            });
            emit({ type: "result", rows });
            return;
          }
          emit({ type: "progress", message: "正在处理查询条件与数据。" });
          await new Promise((resolve) => { finishAsk = resolve; });
        },
        async abort() { abortCount++; finishAsk?.(); },
        dispose() { disposeCount++; },
      };
      hosts.push(host);
      return host;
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
  attachRevocationListeners.forEach((attach) => attach());
  const cookie = (response, prefix) => response.headers.getSetCookie().find((value) => value.startsWith(prefix))?.split(";")[0];
  async function beginLogin(subject, code, { wrongNonce = false, wrongSignature = false, expired = false, sessionCookie } = {}) {
    const login = await fetch(origin + "/auth/login", { redirect: "manual" });
    assert.equal(login.status, 302);
    const authUrl = new URL(login.headers.get("location"));
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    assert.ok(authUrl.searchParams.get("state") && authUrl.searchParams.get("nonce"));
    assert.equal(authUrl.searchParams.get("redirect_uri"), redirectUri);
    codes.set(code, {
      subject, nonce: wrongNonce ? "wrong-nonce" : authUrl.searchParams.get("nonce"),
      challenge: authUrl.searchParams.get("code_challenge"), redirectUri, wrongSignature, expired,
    });
    const state = authUrl.searchParams.get("state");
    const transaction = cookie(login, "analytics_oidc_tx=");
    const callback = (suppliedState = state) => fetch(redirectUri + "?" + new URLSearchParams({ code, state: suppliedState }),
      { headers: { cookie: [transaction, sessionCookie].filter(Boolean).join("; ") } });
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
    const created = await fetch(origin + "/api/sessions", { method: "POST", headers: { cookie: session } });
    assert.equal(created.status, 201);
    sessionPaths.push("/api/sessions/" + (await created.json()).sessionId);
  }
  if (process.env.VERIFY_OIDC_CUBE === "1") {
    for (const [index, cookie] of [eastCookie, southCookie].entries()) {
      const response = await fetch(origin + sessionPaths[index] + "/ask", {
        method: "POST", headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ question: "查询十月销售额" }),
      });
      const event = (await response.text()).split("\n").find(line => line.startsWith('data: {"type":"result"'));
      assert.ok(event, "缺少实际查询结果");
      const sql = referenceSql({ regions: [index ? "south" : "east"] }, {
        type: "result", metric: "gross_revenue", group: "total", start: "2026-10-01", endExclusive: "2026-11-01",
      });
      const db = businessReader();
      const [[row]] = await db.query(sql).finally(() => db.end());
      assert.equal(JSON.parse(event.slice(6)).rows[0]["sales_gross.gross_revenue"], row.gross_revenue);
    }
  }
  assert.deepEqual(seen.map(({ regions }) => regions), [["east"], ["south"]]);
  assert.equal((await (await beginLogin("outsider", "three"))()).status, 403);
  assert.equal((await (await beginLogin("oidc-east", "four", { wrongNonce: true }))()).status, 400);
  assert.equal((await (await beginLogin("oidc-east", "five", { wrongSignature: true }))()).status, 400);

  assert.equal((await (await beginLogin("oidc-east", "expired-token", { expired: true }))()).status, 400);
  const crossRegion = await fetch(origin + sessionPaths[0] + "/ask", {
    method: "POST", headers: { cookie: southCookie, "content-type": "application/json" },
    body: JSON.stringify({ question: "查询华东销售额" }),
  });
  assert.equal(crossRegion.status, 404);

  const reauthenticated = await (await beginLogin("oidc-east", "six", { sessionCookie: eastCookie }))();
  const reauthenticatedCookie = cookie(reauthenticated, "analytics_oidc_session=");
  assert.equal(abortCount, 1);
  assert.equal(disposeCount, 1);
  const replacement = await fetch(origin + "/api/sessions", { method: "POST", headers: { cookie: reauthenticatedCookie } });
  assert.equal(replacement.status, 201);
  const replacementPath = "/api/sessions/" + (await replacement.json()).sessionId;
  assert.equal((await fetch(origin + sessionPaths[0] + "/ask", {
    method: "POST", headers: { cookie: reauthenticatedCookie, "content-type": "application/json" },
    body: JSON.stringify({ question: "重新登录后不能接管旧会话" }),
  })).status, 404);

  const activeAsk = await fetch(origin + replacementPath + "/ask", {
    method: "POST", headers: { cookie: reauthenticatedCookie, "content-type": "application/json" },
    body: JSON.stringify({ question: "等待中的查询" }),
  });
  assert.equal(activeAsk.status, 200);
  assert.equal((await fetch(origin + "/auth/logout", { method: "POST", headers: { cookie: reauthenticatedCookie } })).status, 200);
  assert.equal(abortCount, 2);
  assert.equal(disposeCount, 2);
  await activeAsk.text();
  assert.equal((await fetch(origin + replacementPath + "/ask", {
    method: "POST", headers: { cookie: reauthenticatedCookie, "content-type": "application/json" },
    body: JSON.stringify({ question: "退出后不可继续" }),
  })).status, 401);

  const eastAgain = await (await beginLogin("oidc-east", "seven"))();
  const eastAgainCookie = cookie(eastAgain, "analytics_oidc_session=");
  const creationBegun = new Promise((resolve) => { creationStarted = resolve; });
  blockNextCreation = true;
  const pendingCreate = fetch(origin + "/api/sessions", { method: "POST", headers: { cookie: eastAgainCookie } });
  await creationBegun;
  assert.equal((await fetch(origin + "/auth/logout", {
    method: "POST", headers: { cookie: eastAgainCookie },
  })).status, 200);
  releaseCreation();
  assert.equal((await pendingCreate).status, 401);
  assert.equal(abortCount, 3);
  assert.equal(disposeCount, 3);
  assert.equal(hosts.length, 4);
});
