import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { generateKeyPair } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ClientCredentialsProvider } from "@modelcontextprotocol/sdk/client/auth-extensions.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import config from "../config/catalog.sales.zh-CN.json" with { type: "json" };
import { createMcpAuth } from "../src/adapters/mcp/auth.ts";
import { createMcpHttpServer } from "../src/adapters/mcp/http.ts";
import { createAuthenticatedMcpServer } from "../src/adapters/mcp/local-server.ts";
import { createAnalytics } from "../src/application/analytics.ts";
import { createCubeAnalytics } from "../src/infrastructure/cube/analytics-data.ts";
import { catalogScope, closeServer, queryScope, startIssuer } from "./fixtures/mcp-issuer.mjs";

const input = { metric: "gross_revenue", time: { month: "2026-10" }, groupBy: ["region"] };

test("MCP SDK discovers OAuth, obtains a scoped grant and preserves application data permissions", async (t) => {
  // Reserve the listener before creating the issuer, so its audience is the exact ephemeral resource URL.
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => closeServer(listener));
  const resource = "http://127.0.0.1:" + listener.address().port + "/mcp";
  const provider = await startIssuer(resource);
  t.after(provider.close);
  const directory = {
    east: { regions: ["east"], accessTags: ["sales"] }, south: { regions: ["south"], accessTags: ["sales"] },
    unlicensed: { regions: ["east"], accessTags: [] },
  };
  const env = {
    ANALYTICS_MCP_AUTH: "oauth", ANALYTICS_MCP_OAUTH_ISSUER: provider.issuer,
    ANALYTICS_MCP_OAUTH_JWKS_URI: provider.issuer + "/jwks", ANALYTICS_MCP_OAUTH_RESOURCE: resource,
    ANALYTICS_MCP_DIRECTORY: JSON.stringify(directory),
  };
  assert.throws(() => createMcpAuth({ ...env, ANALYTICS_MCP_OAUTH_JWKS_URI: "" }));
  assert.throws(() => createMcpAuth({ ...env, ANALYTICS_MCP_OAUTH_RESOURCE: "http://example.com/mcp" }));
  assert.throws(() => createMcpAuth({ ...env, ANALYTICS_MCP_AUTH: "typo" }));
  const auth = createMcpAuth(env);
  const live = process.env.ANALYTICS_VERIFY_OAUTH_CUBE === "1";
  const server = live ? await createAuthenticatedMcpServer(auth) : createMcpHttpServer({
    auth, createApp(identity) {
      const snapshot = { ...config, version: "oauth-test",
        metrics: config.metrics.map((metric) => ({ ...metric, title: metric.aliases[0] })) };
      const data = createCubeAnalytics(snapshot, async (query) => {
        const region = identity.regions[0];
        const keys = [...query.measures, ...query.dimensions];
        return [Object.fromEntries(keys.map((key) => [key, query.measures.includes(key)
          ? region === "east" ? "1585" : "1400" : region]))];
      });
      return createAnalytics({ catalog: data.catalog, data, identity, accessTags: identity.accessTags, now: () => new Date() });
    },
  });
  listener.on("request", (req, res) => server.emit("request", req, res));
  t.after(() => server.emit("close"));

  const challenge = await fetch(resource);
  const metadataUrl = resource.replace("/mcp", "/.well-known/oauth-protected-resource/mcp");
  assert.equal(challenge.status, 401);
  assert.ok(challenge.headers.get("www-authenticate").includes('resource_metadata="' + metadataUrl + '"'));
  const metadata = await (await fetch(metadataUrl)).json();
  assert.equal(metadata.resource, resource);
  assert.deepEqual(metadata.authorization_servers, [provider.issuer]);
  assert.deepEqual(metadata.scopes_supported, [catalogScope, queryScope]);

  const rawCall = (token, name, args) => fetch(resource, { method: "POST",
    headers: { Authorization: "Bearer " + token, Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  for (const token of [
    "invalid", await provider.issue("east", queryScope, { exp: 1 }), await provider.issue("east", queryScope, { exp: undefined }),
    await provider.issue("east", queryScope, { iss: provider.issuer + "/other" }),
    await provider.issue("east", queryScope, { aud: provider.issuer }),
    await provider.issue("unmapped", queryScope), await provider.issue("", queryScope),
    await provider.issue("east", queryScope, {}, (await generateKeyPair("RS256")).privateKey),
    await provider.issue("east", queryScope, {}, undefined, "JWT"),
  ]) {
    const denied = await rawCall(token, "cube_query", input);
    assert.equal(denied.status, 401);
    assert.match(denied.headers.get("www-authenticate"), /error="invalid_token"/u);
  }

  async function connect(subject, scopes) {
    const { id, secret } = provider.register(subject, scopes);
    const credentials = new ClientCredentialsProvider({ clientId: id, clientSecret: secret,
      expectedIssuer: provider.issuer, scope: scopes.join(" ") });
    const client = new Client({ name: "oauth-acceptance", version: "1" });
    t.after(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(resource), { authProvider: credentials }));
    assert.equal(provider.grants.at(-1).resource, resource);
    return { client, token: credentials.tokens().access_token };
  }
  const { client: reader, token: catalogToken } = await connect("east", [catalogScope]);
  assert.deepEqual((await reader.listTools()).tools.map((tool) => tool.name).sort(), ["cube_dimensions", "cube_search"]);
  const call = async (client, name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
  const dims = await call(reader, "cube_dimensions", { metric: input.metric });
  assert.deepEqual(dims.candidates.find((dim) => dim.id === "region").values.map((row) => row.id), ["east"]);
  const productSearch = await call(reader, "cube_dimensions", { metric: input.metric, kind: "product", term: "键盘" });
  if (live && process.env.CATALOG_ELASTICSEARCH_URL) {
    assert.equal(productSearch.kind, "candidates");
  } else {
    assert.equal(productSearch.code, "CUBE_UNAVAILABLE");
  }
  const insufficient = await rawCall(catalogToken, "cube_query", input);
  assert.equal(insufficient.status, 403);
  assert.match(insufficient.headers.get("www-authenticate"), /error="insufficient_scope"/u);
  assert.match(insufficient.headers.get("www-authenticate"), /scope="query:execute"/u);

  for (const [subject, amount] of [["east", 1585], ["south", 1400]]) {
    const { client, token } = await connect(subject, [queryScope]);
    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), ["cube_query"]);
    assert.equal((await rawCall(token, "cube_search", { term: "收入" })).status, 403);
    assert.equal((await rawCall(token, "cube_dimensions", { metric: input.metric, kind: "product", term: "键盘" })).status, 403);
    const result = await call(client, "cube_query", input);
    assert.equal(result.kind, "result", JSON.stringify(result));
    assert.deepEqual(result.rows.map((row) => [row["region.id"], Number(row.gross_revenue)]), [[subject, amount]]);
    assert.equal((await call(client, "cube_query", { ...input, region: subject === "east" ? "south" : "east" })).code, "FORBIDDEN");
    for (const denied of [{ groupBy: ["fixture_private_note"] }, { time: { start: "2020-01-01", endExclusive: "2026-11-01" } }]) {
      assert.notEqual((await call(client, "cube_query", { ...input, ...denied })).kind, "result");
    }
  }
  const { client: unlicensed } = await connect("unlicensed", [catalogScope, queryScope]);
  assert.deepEqual((await call(unlicensed, "cube_search", { term: "销售额" })).candidates, []);
  assert.equal((await call(unlicensed, "cube_query", input)).code, "FORBIDDEN");
});
