import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { Value } from "typebox/value";
import config from "../config/catalog.sales.zh-CN.json" with { type: "json" };
import examples from "../config/sales-exemplars.json" with { type: "json" };
import guard from "../cube/cost-guard.cjs";
import { createLocalAuth, readDirectory } from "../src/adapters/http/identity-config.ts";
import { createAnalyticsServer } from "../src/adapters/http/server.ts";
import { createMcpHttpServer } from "../src/adapters/mcp/http.ts";
import { createSalesMcp } from "../src/adapters/mcp/tools.ts";
import { registerAnalyticsExtension } from "../src/adapters/pi/analytics-extension.ts";
import { registerAnalyticsTools, subQuestions } from "../src/adapters/pi/analytics-tools.ts";
import { publishOutcome } from "../src/adapters/pi/host-events.ts";
import { createPiMcpClient } from "../src/adapters/pi/mcp-client.ts";
import { defaultSalesSkillPath, loadSalesSkillInstructions } from "../src/adapters/pi/sales-skill.ts";
import { policyKey, tenantOf } from "../src/application/access-scope.ts";
import { createAnalytics } from "../src/application/analytics.ts";
import { filterExamplesForScope } from "../src/application/few-shot.ts";
import { cacheCubeLoad } from "../src/infrastructure/cache/sales-results.ts";
import { createCubeAnalytics } from "../src/infrastructure/cube/analytics-data.ts";
import { writeCatalogSnapshot } from "../src/infrastructure/cube/catalog.ts";
import { createLocalCubeClient, salesClaims } from "../src/infrastructure/cube/client.ts";

const catalog = {
  ...config,
  version: "scope-cost-fixture",
  metrics: config.metrics.map((metric) => ({ ...metric, title: metric.aliases[0], definition: "测试口径" })),
};

const cubesMeta = config.metrics.map(({ view, member, aliases }) => ({
  measures: [{ name: member, type: "number", title: aliases[0], description: "测试目录口径" }],
  dimensions: config.dimensions.flatMap(({ members }) =>
    members.map(({ member: dimMember, type }) => ({ name: view + "." + dimMember, type }))),
}));

test("identity directory, HTTP server, MCP and JWT propagate tenantId, maskProductNames and isActive", async (t) => {
  const dir = readDirectory(JSON.stringify({
    alice: { regions: ["east"], accessTags: ["sales"], tenantId: "tenant_a", maskProductNames: true },
    legacy: { regions: ["south"], accessTags: ["sales"] },
  }));
  assert.equal(tenantOf(dir.get("alice")), "tenant_a");
  assert.equal(dir.get("alice").maskProductNames, true);
  assert.equal(tenantOf(dir.get("legacy")), "default");
  assert.equal(dir.get("legacy").maskProductNames, undefined);
  assert.throws(() => readDirectory(JSON.stringify({
    bad: { regions: ["east"], accessTags: ["sales"], tenantId: "../bad" },
  })), /租户/);

  const tokenA = randomBytes(32).toString("base64url");
  const tokenB = randomBytes(32).toString("base64url");
  const auth = createLocalAuth(JSON.stringify([
    { subject: "shared", token: tokenA, tenantId: "tenant_a", maskProductNames: true, regions: ["east"], accessTags: ["sales"] },
    { subject: "shared", token: tokenB, tenantId: "tenant_b", maskProductNames: false, regions: ["east"], accessTags: ["sales"] },
  ]));

  const created = [];
  const server = createAnalyticsServer({
    auth,
    maxSessionsPerSubject: 1,
    async createSession(identity, sessionId) {
      created.push({ identity, sessionId });
      return {
        async ask(_q, emit) { emit({ type: "done" }); },
        async abort() {},
        dispose() {},
      };
    },
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = "http://127.0.0.1:" + server.address().port;

  // Same subject across two tenants should NOT collide on per-subject session quota.
  const resA = await fetch(base + "/api/sessions", { method: "POST", headers: { Authorization: "Bearer " + tokenA } });
  const resB = await fetch(base + "/api/sessions", { method: "POST", headers: { Authorization: "Bearer " + tokenB } });
  assert.equal(resA.status, 201);
  assert.equal(resB.status, 201);
  assert.equal(created.length, 2);
  assert.equal(created[0].identity.tenantId, "tenant_a");
  assert.equal(created[0].identity.maskProductNames, true);
  assert.equal(typeof created[0].identity.isActive, "function");
  assert.equal(created[0].identity.isActive(), true);
  assert.equal(created[1].identity.tenantId, "tenant_b");
  assert.equal(created[1].identity.maskProductNames, undefined);

  // JWT claims exclude product_name when maskProductNames=true and carry tenantId.
  const claimsA = salesClaims(created[0].identity);
  assert.equal(claimsA.tenantId, "tenant_a");
  assert.ok(claimsA.members.includes("sales_gross.product_id"));
  assert.ok(!claimsA.members.some((m) => m.endsWith(".product_name")));
  const claimsB = salesClaims(created[1].identity);
  assert.equal(claimsB.tenantId, "tenant_b");
  assert.ok(claimsB.members.includes("sales_gross.product_name"));

  // MCP HTTP server rejects inactive identities with 401.
  let active = true;
  const mcpServer = createMcpHttpServer({
    auth: {
      authenticate: () => ({
        subject: "mcp-user", tenantId: "tenant_a", regions: ["east"], accessTags: ["sales"],
        isActive: () => active,
      }),
    },
    createApp() {
      throw new Error("should not create app when inactive");
    },
  }).listen(0, "127.0.0.1");
  await once(mcpServer, "listening");
  t.after(async () => {
    mcpServer.closeAllConnections();
    await new Promise((resolve) => mcpServer.close(resolve));
  });
  active = false;
  const mcpRes = await fetch("http://127.0.0.1:" + mcpServer.address().port + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(mcpRes.status, 401);
  await mcpRes.arrayBuffer();
});

test("masked identity prevents product_name leakage across query, search, restore, chartHint, and few-shot examples", async (t) => {
  const identity = { subject: "masked-east", tenantId: "tenant_a", maskProductNames: true, accessTags: ["sales"], regions: ["east"] };
  const sentQueries = [];
  const data = createCubeAnalytics(catalog, async (query) => {
    sentQueries.push(structuredClone(query));
    return [
      { "sales_gross.product_id": "p01", "sales_gross.gross_revenue": "300" },
      { "sales_gross.product_id": "p02", "sales_gross.gross_revenue": "200" },
    ];
  });
  const app = createAnalytics({
    catalog: data.catalog,
    data,
    identity,
    accessTags: identity.accessTags,
    now: () => new Date("2026-11-02"),
  });

  // Search by product name is blocked.
  app.beginTurn("查键盘销售额");
  assert.equal((await app.search("键盘", "product", "gross_revenue")).code, "FORBIDDEN");
  assert.equal((await app.query({ mode: "new", metric: "gross_revenue", product: "键盘", time: { month: "2026-10" } })).code, "FORBIDDEN");
  assert.equal(sentQueries.length, 0);

  // Query by productId succeeds; groupBy product keeps product.id and masks product.name.
  app.beginTurn("按商品统计十月销售额");
  const grouped = await app.query({ mode: "new", metric: "gross_revenue", groupBy: ["product"], time: { month: "2026-10" } });
  assert.equal(grouped.kind, "result", grouped.message);
  assert.ok(!sentQueries[0].dimensions.some((d) => d.endsWith(".product_name")));
  assert.ok(sentQueries[0].dimensions.includes("sales_gross.product_id"));
  assert.deepEqual(grouped.rows, [
    { "product.id": "p01", "product.name": "已脱敏", gross_revenue: "300" },
    { "product.id": "p02", "product.name": "已脱敏", gross_revenue: "200" },
  ]);
  const published = publishOutcome(grouped);
  assert.equal(published.type, "result");
  assert.equal(published.chartHint.xKey, "product.id");

  // Querying a specific productId is allowed.
  app.beginTurn("查商品 p01 十月销售额");
  const byId = await app.query({ mode: "new", metric: "gross_revenue", productId: "p01", time: { month: "2026-10" } });
  assert.equal(byId.kind, "result", byId.message);
  assert.equal(byId.productLabel, "p01");

  // Restoring pending product clarification drops product name candidates.
  app.restore({
    schemaVersion: 1,
    catalogVersion: catalog.version,
    pending: {
      asks: 1,
      draft: { mode: "new", metric: "gross_revenue", product: "键盘" },
      clarification: { kind: "clarification", field: "product", message: "选择商品", options: [{ id: "p01", label: "键盘（p01）" }] },
    },
  });
  assert.equal(app.getState().pending, undefined);

  // Few-shot scope filter excludes all product-bearing examples when maskProductNames=true.
  const allowedIds = new Set(["gross_revenue", "net_revenue", "discount_rate"]);
  const unmaskedExamples = filterExamplesForScope(examples, { allowedMetricIds: allowedIds, allowedRegions: ["east", "south", "north"], maskProductNames: false });
  const maskedExamples = filterExamplesForScope(examples, { allowedMetricIds: allowedIds, allowedRegions: ["east", "south", "north"], maskProductNames: true });
  assert.ok(unmaskedExamples.some((ex) => ex.id.includes("product-ranking")));
  assert.ok(!maskedExamples.some((ex) => ex.id.includes("product-ranking")));
  assert.doesNotMatch(JSON.stringify(maskedExamples), /键盘|鼠标|显示器|耳机|扩展坞|摄像头|product\.name/);

  // Pi extension also skips product examples for masked identity.
  const previousEnv = {
    CUBE_URL: process.env.CUBE_URL,
    CUBEJS_API_SECRET: process.env.CUBEJS_API_SECRET,
    ANALYTICS_FEW_SHOT: process.env.ANALYTICS_FEW_SHOT,
    ANALYTICS_REDIS_URL: process.env.ANALYTICS_REDIS_URL,
  };
  Object.assign(process.env, { CUBE_URL: "http://cube.test", CUBEJS_API_SECRET: "fixture-only", ANALYTICS_FEW_SHOT: "keyword" });
  delete process.env.ANALYTICS_REDIS_URL;
  t.after(() => {
    for (const [k, v] of Object.entries(previousEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const snapshotPath = join(tmpdir(), "scope-cost-cat-" + randomUUID() + ".json");
  const tracePath = fileURLToPath(new URL("../.pi-local/sales/scope-cost-" + randomUUID() + ".jsonl", import.meta.url));
  await writeCatalogSnapshot(snapshotPath, config, { cubes: cubesMeta });
  t.after(() => Promise.all([
    unlink(snapshotPath).catch(() => {}),
    unlink(tracePath).catch(() => {}),
  ]));
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).endsWith("/meta")) return Response.json({ cubes: cubesMeta });
    return Response.json({ data: [] });
  });
  const handlers = new Map();
  await registerAnalyticsExtension({
    on(event, handler) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
    registerTool() {},
    appendEntry() {},
    setActiveTools() {},
  }, { profile: "sales", identity, snapshotPath, tracePath });
  t.after(async () => {
    for (const h of handlers.get("session_shutdown") ?? []) await h({});
  });
  const systemPromptOptions = {};
  for (const h of handlers.get("before_agent_start") ?? []) {
    await h({ type: "before_agent_start", messageType: "user", prompt: "2026年10月华东销售额排名前三的商品", systemPromptOptions });
  }
  assert.match(systemPromptOptions.appendSystemPrompt, /禁止访问商品名称/);
  let ctxOut;
  for (const h of handlers.get("context_with_system") ?? []) {
    ctxOut = (await h({ type: "context_with_system", messages: [{ role: "system", sections: {} }] })) ?? ctxOut;
  }
  const injected = ctxOut?.messages?.[0]?.sections?.analyticsExamples ?? "";
  assert.doesNotMatch(injected, /键盘|鼠标|显示器|耳机|扩展坞|摄像头|product\.name/);
});

test("Redis cache isolates tenants/masking and blocks post-hit auth failures without falling back to origin", async () => {
  const store = new Map();
  let version = "v1";
  let onGetKey;
  const cache = {
    async get(key) {
      if (key === "ver") return version;
      if (onGetKey) await onGetKey(key);
      return store.get(key);
    },
    async set(key, value) { store.set(key, value); },
  };
  const query = {
    measures: ["sales_gross.gross_revenue"],
    dimensions: ["sales_gross.region_id"],
    filters: [{ member: "sales_gross.region_id", operator: "equals", values: ["east"] }],
    timezone: "Asia/Shanghai",
  };
  let originCalls = 0;
  const origin = async () => [{ "sales_gross.region_id": "east", "sales_gross.gross_revenue": String(++originCalls) }];

  // 1. Tenant isolation for identical subject + region.
  const scopeA = { subject: "alice", tenantId: "tenant_a", regions: ["east"], accessTags: ["sales"] };
  const scopeB = { subject: "alice", tenantId: "tenant_b", regions: ["east"], accessTags: ["sales"] };
  assert.notEqual(policyKey(scopeA), policyKey(scopeB));
  const loadA = cacheCubeLoad(origin, cache, { scope: scopeA, release: "r1", versionKey: "ver", ttl: 60 });
  const loadB = cacheCubeLoad(origin, cache, { scope: scopeB, release: "r1", versionKey: "ver", ttl: 60 });
  assert.equal((await loadA(query))[0]["sales_gross.gross_revenue"], "1");
  assert.equal((await loadB(query))[0]["sales_gross.gross_revenue"], "2");
  assert.equal((await loadA(query))[0]["sales_gross.gross_revenue"], "1");
  assert.equal(originCalls, 2);

  // 2. Masking isolation.
  const maskedScope = { subject: "alice", tenantId: "tenant_a", maskProductNames: true, regions: ["east"], accessTags: ["sales"] };
  const loadMasked = cacheCubeLoad(origin, cache, { scope: maskedScope, release: "r1", versionKey: "ver", ttl: 60 });
  assert.equal((await loadMasked(query))[0]["sales_gross.gross_revenue"], "3");
  assert.equal(originCalls, 3);

  // 3. Revocation mid-hit (isActive turns false) MUST throw FORBIDDEN with ZERO origin fallback.
  let active = true;
  const revocable = { subject: "bob", tenantId: "tenant_a", regions: ["east"], accessTags: ["sales"], isActive: () => active };
  const loadRev = cacheCubeLoad(origin, cache, { scope: revocable, release: "r1", versionKey: "ver", ttl: 60 });
  await loadRev(query);
  const callsBeforeRevoke = originCalls;
  onGetKey = () => { active = false; };
  await assert.rejects(loadRev(query), { code: "FORBIDDEN" });
  assert.equal(originCalls, callsBeforeRevoke);
  onGetKey = undefined;
  // Subsequent call when inactive also rejects before touching origin.
  await assert.rejects(loadRev(query), { code: "FORBIDDEN" });
  assert.equal(originCalls, callsBeforeRevoke);

  // 4. Scope mutation mid-hit (tenantId, regions, accessTags, maskProductNames) -> FORBIDDEN, 0 origin calls!
  for (const mutate of [
    (s) => { s.tenantId = "tenant_b"; },
    (s) => { s.regions = ["south"]; },
    (s) => { s.accessTags = []; },
    (s) => { s.maskProductNames = true; },
  ]) {
    const mutable = { subject: "mut-" + randomUUID(), tenantId: "tenant_a", regions: ["east"], accessTags: ["sales"] };
    const loader = cacheCubeLoad(origin, cache, { scope: mutable, release: "r1", versionKey: "ver", ttl: 60 });
    await loader(query);
    const before = originCalls;
    onGetKey = () => mutate(mutable);
    await assert.rejects(loader(query), { code: "FORBIDDEN" });
    assert.equal(originCalls, before);
    onGetKey = undefined;
  }

  // 5. Cross-key swap (same scope/policy, different query) MUST fail with FORBIDDEN and 0 origin calls.
  const queryNet = {
    measures: ["sales_net.net_revenue"],
    dimensions: ["sales_net.region_id"],
    filters: [{ member: "sales_net.region_id", operator: "equals", values: ["east"] }],
    timezone: "Asia/Shanghai",
  };
  const keysBeforeNet = new Set(store.keys());
  const netOrigin = async () => [{ "sales_net.region_id": "east", "sales_net.net_revenue": String(++originCalls) }];
  const loadANet = cacheCubeLoad(netOrigin, cache, { scope: scopeA, release: "r1", versionKey: "ver", ttl: 60 });
  assert.equal((await loadANet(queryNet))[0]["sales_net.net_revenue"], String(originCalls));
  const netKey = [...store.keys()].find((k) => !keysBeforeNet.has(k));
  const grossKeyA = [...store.keys()].find((k) => k !== netKey && JSON.parse(store.get(k)).tenantId === "tenant_a" && JSON.parse(store.get(k)).subject === "alice" && JSON.parse(store.get(k)).maskProductNames === false);
  assert.ok(netKey && grossKeyA);
  assert.ok(netKey.startsWith("analytics:results:v3:"));
  const savedNetEnvelope = store.get(netKey);
  // Overwrite netKey with grossKeyA's valid envelope (identical PolicySnapshot, different keyHash).
  store.set(netKey, store.get(grossKeyA));
  const callsBeforeCrossKey = originCalls;
  await assert.rejects(loadANet(queryNet), { code: "FORBIDDEN" });
  assert.equal(originCalls, callsBeforeCrossKey);
  store.set(netKey, savedNetEnvelope);

  // 6. Async boundary revocation & policy mutation (cache.get versionKey, cache.get key miss/error, origin load, cache.set resolve/error).
  // 6a. Revocation during cache.get(versionKey) (resolve and error) -> FORBIDDEN, 0 origin calls.
  for (const shouldThrow of [false, true]) {
    let isVerActive = true;
    let verOriginCalls = 0;
    const verScope = { subject: "ver-rev", tenantId: "tenant_a", regions: ["east"], accessTags: ["sales"], isActive: () => isVerActive };
    const verLoad = cacheCubeLoad(
      async () => { verOriginCalls++; return [{ "sales_gross.gross_revenue": "9" }]; },
      {
        async get(key) {
          if (key === "ver") {
            isVerActive = false;
            if (shouldThrow) throw new Error("redis down");
            return "v1";
          }
          return undefined;
        },
        async set() {},
      },
      { scope: verScope, release: "r1", versionKey: "ver", ttl: 60 },
    );
    await assert.rejects(verLoad(query), { code: "FORBIDDEN" });
    assert.equal(verOriginCalls, 0);
  }

  // 6b. Policy mutation during cache.get(key) on miss or Redis error -> FORBIDDEN, 0 origin calls.
  for (const shouldThrow of [false, true]) {
    let missOriginCalls = 0;
    const mutScope = { subject: "miss-mut", tenantId: "tenant_a", regions: ["east"], accessTags: ["sales"] };
    const missLoad = cacheCubeLoad(
      async () => { missOriginCalls++; return [{ "sales_gross.gross_revenue": "9" }]; },
      {
        async get(key) {
          if (key === "ver") return "v1";
          mutScope.regions = ["south"];
          if (shouldThrow) throw new Error("redis timeout");
          return null;
        },
        async set() {},
      },
      { scope: mutScope, release: "r1", versionKey: "ver", ttl: 60 },
    );
    await assert.rejects(missLoad(query), { code: "FORBIDDEN" });
    assert.equal(missOriginCalls, 0);
  }

  // 6c. Revocation and policy mutation during origin load() -> FORBIDDEN, never returns rows, never writes cache.
  for (const mutateDuringLoad of [
    (s, setActive) => setActive(false),
    (s) => { s.tenantId = "tenant_b"; },
  ]) {
    let activeDuringLoad = true;
    let cacheWrites = 0;
    const loadScope = { subject: "in-load", tenantId: "tenant_a", regions: ["east"], accessTags: ["sales"], isActive: () => activeDuringLoad };
    const inLoad = cacheCubeLoad(
      async () => {
        mutateDuringLoad(loadScope, (v) => { activeDuringLoad = v; });
        return [{ "sales_gross.region_id": "east", "sales_gross.gross_revenue": "42" }];
      },
      {
        async get(key) { return key === "ver" ? "v1" : null; },
        async set() { cacheWrites++; },
      },
      { scope: loadScope, release: "r1", versionKey: "ver", ttl: 60 },
    );
    await assert.rejects(inLoad(query), { code: "FORBIDDEN" });
    assert.equal(cacheWrites, 0);
  }

  // 6d. Revocation and policy mutation during cache.set() (both resolve and error) -> FORBIDDEN, never returns rows.
  for (const [shouldThrow, mutateDuringSet] of [
    [false, (_s, setActive) => setActive(false)],
    [true, (_s, setActive) => setActive(false)],
    [false, (s) => { s.maskProductNames = true; }],
    [true, (s) => { s.regions = ["south"]; }],
  ]) {
    let activeDuringSet = true;
    const setScope = { subject: "in-set", tenantId: "tenant_a", regions: ["east"], accessTags: ["sales"], isActive: () => activeDuringSet };
    const inSet = cacheCubeLoad(
      async () => [{ "sales_gross.region_id": "east", "sales_gross.gross_revenue": "42" }],
      {
        async get(key) { return key === "ver" ? "v1" : null; },
        async set() {
          mutateDuringSet(setScope, (v) => { activeDuringSet = v; });
          if (shouldThrow) throw new Error("redis write failed");
        },
      },
      { scope: setScope, release: "r1", versionKey: "ver", ttl: 60 },
    );
    await assert.rejects(inSet(query), { code: "FORBIDDEN" });
  }

  // 7. Poisoned Redis entry (wrong tenantId / leaked product_name / out-of-scope region_id / missing or wrong keyHash / legacy v2 or array) -> FORBIDDEN, 0 origin calls!
  const maskedKey = [...store.keys()].find((k) => JSON.parse(store.get(k)).maskProductNames === true);
  assert.ok(maskedKey);
  const savedEnvelope = JSON.parse(store.get(maskedKey));
  for (const poisoned of [
    JSON.stringify({ ...savedEnvelope, tenantId: "tenant_b" }),
    JSON.stringify({ ...savedEnvelope, v: 2 }),
    JSON.stringify({ ...savedEnvelope, keyHash: "0".repeat(64) }),
    JSON.stringify((({ keyHash: _omit, ...rest }) => rest)(savedEnvelope)),
    JSON.stringify({ ...savedEnvelope, rows: [{ "sales_gross.product_id": "p01", "sales_gross.product_name": "键盘" }] }),
    JSON.stringify({ ...savedEnvelope, rows: [{ "sales_gross.region_id": "south", "sales_gross.gross_revenue": "99" }] }),
    JSON.stringify([{ "sales_gross.gross_revenue": "99" }]),
    "not-json",
  ]) {
    store.set(maskedKey, poisoned);
    const before = originCalls;
    await assert.rejects(loadMasked(query), { code: "FORBIDDEN" });
    assert.equal(originCalls, before);
  }
});

test("cost-guard enforces both single-query and cumulative plan scan budgets with TTL, bounded memory, and no silent skip", async () => {
  const plan = { query_block: { table: { access_type: "ref", rows_examined_per_scan: 400 } } };
  const calls = [];
  const logs = [];
  class FakeDriver {
    withConnection(fn) {
      return fn({
        async execute(sql, args) {
          calls.push([sql, args]);
          return [{ EXPLAIN: JSON.stringify(plan) }];
        },
      });
    }
    async setTimeZone() {}
  }

  let clock = 1_000_000;
  const planBudget = guard.createPlanBudget({ maxPlanRows: 700, ttlMs: 10_000, maxEntries: 2, now: () => clock });
  const DriverClass = guard.guardedDriver(FakeDriver, 500, {
    planBudget,
    scopeKey: "tenant-a:user-1",
    requireRequestId: true,
    log: (line) => logs.push(JSON.parse(line)),
  });
  const driver = new DriverClass();
  const sql = "SELECT SUM(quantity) FROM sales.order_items WHERE region_id = ?";
  const planUuid = randomUUID();

  // Missing requestId cannot silently skip plan accounting.
  await assert.rejects(driver.query(sql, ["east"]), /PLAN_REQUEST_ID_MISSING/);
  assert.equal(calls.length, 0);

  // Malformed plan prefix cannot silently skip plan accounting.
  await assert.rejects(driver.query(sql, ["east"], { requestId: "plan-not-a-uuid-step1" }), /INVALID_PLAN_REQUEST_ID/);
  assert.equal(calls.length, 0);

  // Step 1: 400 <= 500 (single), 400 <= 700 (plan) -> executes SQL.
  await driver.query(sql, ["east"], { requestId: `plan-${planUuid}-step1` });
  assert.equal(calls.length, 2);
  assert.equal(logs.at(-1).status, "ok");
  assert.equal(logs.at(-1).planId, planUuid);
  assert.equal(logs.at(-1).planEstimatedRows, 400);
  assert.equal(logs.at(-1).maxPlanRows, 700);

  // Step 2: 400 <= 500 (single), 400+400=800 > 700 (plan) -> blocked BEFORE SQL execution!
  await assert.rejects(driver.query(sql, ["east"], { requestId: `plan-${planUuid}-step2` }), /SALES_PLAN_BUDGET_EXCEEDED/);
  assert.equal(calls.length, 3); // Only EXPLAIN ran, NOT the SELECT!
  assert.ok(calls.at(-1)[0].startsWith("EXPLAIN FORMAT=JSON "));
  assert.equal(logs.at(-1).status, "plan_rejected");
  assert.equal(logs.at(-1).planEstimatedRows, 800);

  // Single-query budget still blocks > maxRows even without planId.
  const bigPlan = { query_block: { table: { access_type: "ALL", rows_examined_per_scan: 501 } } };
  class BigDriver extends FakeDriver {
    withConnection(fn) {
      return fn({ execute: async () => [{ EXPLAIN: JSON.stringify(bigPlan) }] });
    }
  }
  const bigDriver = new (guard.guardedDriver(BigDriver, 500, { planBudget, requireRequestId: true, log: () => {} }))();
  await assert.rejects(bigDriver.query(sql, ["east"], { requestId: randomUUID() }), /SALES_SCAN_BUDGET_EXCEEDED/);

  // Capacity boundary (maxEntries = 2): MUST NOT evict active plans; reject new plans while preserving in-progress plans!
  clock += 5_000; // planUuid expires at 1_010_000; p2 will expire at 1_015_000.
  const p2 = randomUUID(), p3 = randomUUID(), p4 = randomUUID();
  assert.equal(planBudget.charge("k:" + p2, 100).allowed, true);
  assert.equal(planBudget.size(), 2);

  // Table is now full (planUuid + p2). A new plan p3 MUST be rejected without evicting planUuid or p2.
  const capReject = planBudget.charge("k:" + p3, 100);
  assert.equal(capReject.allowed, false);
  assert.equal(capReject.reason, "capacity_exceeded");
  assert.equal(capReject.activePlans, 2);
  assert.equal(capReject.maxEntries, 2);
  assert.equal(planBudget.size(), 2);
  assert.equal(planBudget.get("tenant-a:user-1:" + planUuid)?.used, 400);
  assert.equal(planBudget.get("k:" + p2)?.used, 100);

  // In-progress plan p2 STILL works while full, and STILL enforces its cumulative 700-row budget!
  const p2Step2 = planBudget.charge("k:" + p2, 200);
  assert.equal(p2Step2.allowed, true);
  assert.equal(p2Step2.planEstimatedRows, 300);
  const p2Overflow = planBudget.charge("k:" + p2, 500);
  assert.equal(p2Overflow.allowed, false);
  assert.equal(p2Overflow.reason, "budget_exceeded");
  assert.equal(planBudget.get("k:" + p2)?.used, 300);

  // Through guardedDriver while full: new plan p4 is rejected BEFORE SQL execution, and active planUuid is still intact!
  const callsBeforeCap = calls.length;
  await assert.rejects(driver.query(sql, ["east"], { requestId: `plan-${p4}-step1` }), /SALES_PLAN_BUDGET_CAPACITY_EXCEEDED/);
  assert.equal(calls.length, callsBeforeCap + 1); // Only EXPLAIN ran, NOT SELECT!
  assert.ok(calls.at(-1)[0].startsWith("EXPLAIN FORMAT=JSON "));
  assert.equal(logs.at(-1).status, "plan_capacity_rejected");
  await assert.rejects(driver.query(sql, ["east"], { requestId: `plan-${planUuid}-step3` }), /SALES_PLAN_BUDGET_EXCEEDED/);

  // Advance clock so ONLY planUuid expires (1_010_000 <= 1_011_000 < 1_015_000): p2 is preserved, p3 now succeeds!
  clock = 1_011_000;
  assert.equal(planBudget.size(), 1);
  assert.equal(planBudget.get("tenant-a:user-1:" + planUuid), undefined);
  assert.equal(planBudget.get("k:" + p2)?.used, 300);
  assert.equal(planBudget.charge("k:" + p3, 100).allowed, true);
  assert.equal(planBudget.size(), 2);
  assert.equal(planBudget.get("k:" + p2)?.used, 300);

  // Advance clock past all TTLs -> all expired.
  clock = 1_030_000;
  assert.equal(planBudget.size(), 0);
});

test("cube.js enforces tenant_id + region_id AND filters, masking, orchestrator isolation, and signed planId binding", async () => {
  class FakeCubejsHandlerError extends Error {
    constructor(status, type, message) {
      super(message);
      this.status = status;
      this.type = type;
    }
  }
  const source = await readFile(fileURLToPath(new URL("../cube/cube.js", import.meta.url)), "utf8");
  const mod = { exports: {} };
  const fakeRequire = (id) => {
    if (id === "node:crypto") return { createHash };
    if (id === "@cubejs-backend/api-gateway") return { CubejsHandlerError: FakeCubejsHandlerError };
    if (id === "./catalog.sales.zh-CN.json") return config;
    if (id === "./cost-guard.cjs") return guard;
    throw new Error("Unexpected require in cube.js test: " + id);
  };
  vm.runInThisContext(
    `(function(require, module, exports, process, console) {\n${source}\n})`,
    { filename: "cube/cube.js" },
  )(fakeRequire, mod, mod.exports, { env: { SALES_SCAN_BUDGET: "500", SALES_PLAN_SCAN_BUDGET: "900" } }, console);
  const cubeConfig = mod.exports;

  // 1. queryRewrite enforces tenant_id AND region_id even with nested OR filters.
  const ctxA = {
    scope: "sales", sub: "alice", tenantId: "tenant_a", regions: ["east"],
    members: ["sales_gross.gross_revenue", "sales_gross.region_id", "sales_gross.product_id", "sales_gross.order_date"],
  };
  const rewritten = cubeConfig.queryRewrite({
    measures: ["sales_gross.gross_revenue"],
    dimensions: ["sales_gross.product_id"],
    filters: [{ or: [{ member: "sales_gross.region_id", operator: "equals", values: ["east"] }, { member: "sales_gross.region_id", operator: "equals", values: ["south"] }] }],
  }, { securityContext: ctxA });
  assert.deepEqual(rewritten.filters.slice(-2), [
    { member: "sales_gross.tenant_id", operator: "equals", values: ["tenant_a"] },
    { member: "sales_gross.region_id", operator: "equals", values: ["east"] },
  ]);

  // 2. Legacy JWT without tenantId defaults to 'default'.
  const legacyCtx = { ...ctxA };
  delete legacyCtx.tenantId;
  const legacyQuery = cubeConfig.queryRewrite({ measures: ["sales_gross.gross_revenue"] }, { securityContext: legacyCtx });
  assert.deepEqual(legacyQuery.filters[0], { member: "sales_gross.tenant_id", operator: "equals", values: ["default"] });

  // 3. Invalid tenantId, direct/legacy tenant_id filter, and masked product_name are denied.
  assert.throws(() => cubeConfig.queryRewrite({ measures: ["sales_gross.gross_revenue"] }, { securityContext: { ...ctxA, tenantId: "../bad" } }));
  assert.throws(() => cubeConfig.queryRewrite({
    measures: ["sales_gross.gross_revenue"],
    filters: [{ member: "sales_gross.tenant_id", operator: "equals", values: ["tenant_b"] }],
  }, { securityContext: ctxA }));
  assert.throws(() => cubeConfig.queryRewrite({
    measures: ["sales_gross.gross_revenue"],
    filters: [{ dimension: "sales_gross.tenant_id", operator: "equals", values: ["tenant_b"] }],
  }, { securityContext: ctxA }));
  assert.throws(() => cubeConfig.queryRewrite({
    measures: ["sales_gross.gross_revenue"],
    filters: [{ member: "sales_gross.region_id", dimension: "sales_gross.tenant_id", operator: "equals", values: ["tenant_b"] }],
  }, { securityContext: ctxA }));
  assert.throws(() => cubeConfig.queryRewrite({
    measures: ["sales_gross.gross_revenue"],
    dimensions: ["sales_gross.product_name"],
  }, { securityContext: ctxA }));

  // 4. Unrestricted (!isRestricted) local sales queries MUST enforce tenant_id='default' and forbid tenant_id,
  // including dimension-only and timeDimension-only queries, while leaving non-sales public demo queries untouched.
  const localSales = cubeConfig.queryRewrite({
    measures: ["sales_gross.gross_revenue"],
    dimensions: ["sales_gross.region_id"],
    filters: [{ or: [{ member: "sales_gross.region_id", operator: "equals", values: ["east"] }, { member: "sales_gross.region_id", operator: "equals", values: ["south"] }] }],
  }, { securityContext: {} });
  assert.deepEqual(localSales.filters.at(-1), { member: "sales_gross.tenant_id", operator: "equals", values: ["default"] });

  const localDimOnly = cubeConfig.queryRewrite({
    dimensions: ["sales_gross.product_id", "sales_gross.product_name"],
  }, { securityContext: {} });
  assert.deepEqual(localDimOnly.filters, [{ member: "sales_gross.tenant_id", operator: "equals", values: ["default"] }]);

  const localTimeOnly = cubeConfig.queryRewrite({
    timeDimensions: [{ dimension: "sales_net.order_date", granularity: "month" }],
    order: [["sales_net.order_date.month", "asc"]],
  }, { securityContext: { planId: randomUUID() } });
  assert.deepEqual(localTimeOnly.filters, [{ member: "sales_net.tenant_id", operator: "equals", values: ["default"] }]);

  for (const forbiddenLocal of [
    { dimensions: ["sales_gross.tenant_id"] },
    { measures: ["sales_gross.gross_revenue"], dimensions: ["sales_gross.tenant_id"] },
    { dimensions: ["sales_gross.region_id"], filters: [{ member: "sales_gross.tenant_id", operator: "equals", values: ["acme"] }] },
    { dimensions: ["sales_gross.region_id"], filters: [{ dimension: "sales_gross.tenant_id", operator: "equals", values: ["acme"] }] },
    { measures: ["sales_gross.gross_revenue"], filters: [{ or: [{ member: "sales_gross.region_id", operator: "equals", values: ["east"] }, { member: "sales_gross.tenant_id", operator: "equals", values: ["acme"] }] }] },
    { measures: ["sales_gross.gross_revenue"], order: [["sales_gross.tenant_id", "asc"]] },
    { measures: ["sales_gross.gross_revenue"], order: { "sales_gross.tenant_id": "asc" } },
    { dimensions: ["sales_orders.tenant_id"] },
    { measures: ["sales_gross.gross_revenue", "sales_net.net_revenue"] },
    { measures: ["orders.gross_revenue"], dimensions: ["sales_gross.region_id"] },
  ]) {
    assert.throws(() => cubeConfig.queryRewrite(structuredClone(forbiddenLocal), { securityContext: {} }));
  }

  // Public demo (non-sales) query passes through untouched without tenant_id filter.
  const demoQuery = {
    measures: ["orders.gross_revenue", "orders.net_revenue"],
    dimensions: ["customers.customer_id", "customers.customer_name"],
    filters: [{ member: "orders.order_date", operator: "afterOrOnDate", values: ["2026-10-01"] }],
  };
  const rewrittenDemo = cubeConfig.queryRewrite(structuredClone(demoQuery), { securityContext: {} });
  assert.deepEqual(rewrittenDemo, demoQuery);

  // 5. Orchestrator ID separates identical sub across tenants.
  assert.notEqual(
    cubeConfig.contextToOrchestratorId({ securityContext: ctxA }),
    cubeConfig.contextToOrchestratorId({ securityContext: { ...ctxA, tenantId: "tenant_b" } }),
  );

  // 5. extendContext verifies signed planId <-> x-request-id binding (both authenticated and unauthenticated CLI!).
  const planId = randomUUID();
  const makeReq = (securityContext, xRequestId, method = "POST", path = "/cubejs-api/v1/load") => ({
    method, path, securityContext,
    headers: xRequestId ? { "x-request-id": xRequestId } : {},
    get(name) { return name.toLowerCase() === "x-request-id" ? xRequestId : undefined; },
  });
  assert.doesNotThrow(() => cubeConfig.extendContext(makeReq({ ...ctxA, planId }, `plan-${planId}-req1`)));
  assert.throws(() => cubeConfig.extendContext(makeReq({ ...ctxA, planId }, "req-without-prefix")));
  assert.throws(() => cubeConfig.extendContext(makeReq({ ...ctxA, planId }, `plan-${randomUUID()}-wrong`)));
  assert.throws(() => cubeConfig.extendContext(makeReq(ctxA, `plan-${planId}-forged`)));
  // Unauthenticated sales CLI with signed planId!
  assert.doesNotThrow(() => cubeConfig.extendContext(makeReq({ planId }, `plan-${planId}-cli1`)));
  assert.throws(() => cubeConfig.extendContext(makeReq({ planId }, "cli-missing-prefix")));
  assert.throws(() => cubeConfig.extendContext(makeReq({}, `plan-${planId}-forged-cli`)));
});

test("old and new plans propagate signed planId through Pi MCP and unauthenticated sales CLI; external MCP ignores spoofed planId", async (t) => {
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
      const payload = req.headers.authorization
        ? JSON.parse(Buffer.from(req.headers.authorization.split(".")[1], "base64url").toString("utf8")) : undefined;
      received.push({ url: req.url, xRequestId: req.headers["x-request-id"], payload, body });
      res.setHeader("Content-Type", "application/json");
      if (req.url.endsWith("/meta")) return res.end(JSON.stringify({ cubes: cubesMeta }));
      const dims = body?.query?.dimensions ?? [];
      if (dims.includes("sales_gross.region_id")) {
        return res.end(JSON.stringify({ data: [{ "sales_gross.region_id": "east", "sales_gross.region_name": "华东", "sales_gross.gross_revenue": "500" }] }));
      }
      if (dims.includes("sales_gross.product_id")) {
        return res.end(JSON.stringify({ data: [{ "sales_gross.product_id": "p01", "sales_gross.product_name": "键盘", "sales_gross.gross_revenue": "300" }] }));
      }
      return res.end(JSON.stringify({ data: [{ "sales_discount.discount_rate": "3.09" }] }));
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const prevPort = process.env.CUBE_PORT;
  const prevUrl = process.env.CUBE_URL;
  const prevSecret = process.env.CUBEJS_API_SECRET;
  delete process.env.CUBE_URL;
  process.env.CUBE_PORT = String(server.address().port);
  process.env.CUBEJS_API_SECRET = "plan-test-secret";
  t.after(() => {
    if (prevPort === undefined) delete process.env.CUBE_PORT; else process.env.CUBE_PORT = prevPort;
    if (prevUrl === undefined) delete process.env.CUBE_URL; else process.env.CUBE_URL = prevUrl;
    if (prevSecret === undefined) delete process.env.CUBEJS_API_SECRET; else process.env.CUBEJS_API_SECRET = prevSecret;
  });

  // 1. Unauthenticated sales CLI (identity = undefined) through Pi in-process MCP runs BOTH old and new plans with signed planId!
  const cliCube = createLocalCubeClient();
  const cliData = createCubeAnalytics(catalog, cliCube.load);
  const piMcp = createPiMcpClient(() => createAnalytics({ catalog: cliData.catalog, data: cliData, accessTags: ["sales"], now: () => new Date() }));
  t.after(() => piMcp.close());
  const cliApp = createAnalytics({
    catalog: cliData.catalog,
    data: { ...cliData, execute: piMcp.execute },
    accessTags: ["sales"],
    now: () => new Date(),
  });

  // New plan (subquestions)
  cliApp.beginTurn("2026年10月销售额最高区域的折扣率");
  const newPlanRes = await cliApp.runPlan({
    kind: "subquestions",
    time: { month: "2026-10" },
    steps: [
      { id: "area", metric: "gross_revenue", groupBy: "region", direction: "desc" },
      { id: "rate", metric: "discount_rate", groupBy: "total", dependsOn: "area" },
    ],
  });
  assert.equal(newPlanRes.kind, "result", newPlanRes.message);
  assert.equal(received.length, 2);
  assert.ok(received[0].payload.planId);
  assert.equal(received[0].payload.planId, received[1].payload.planId);
  assert.ok(received[0].xRequestId.startsWith("plan-" + received[0].payload.planId + "-"));
  assert.ok(received[1].xRequestId.startsWith("plan-" + received[1].payload.planId + "-"));
  assert.equal(received[0].body.cache, "no-cache");

  // Old plan (lowest_region_products)
  received.length = 0;
  cliApp.beginTurn("2026年10月销售额最低的区域及排名前三的商品");
  const oldPlanRes = await cliApp.runPlan({
    kind: "lowest_region_products",
    metric: "gross_revenue",
    time: { month: "2026-10" },
    limit: 3,
  });
  assert.equal(oldPlanRes.kind, "result", oldPlanRes.message);
  assert.equal(received.length, 2);
  assert.ok(received[0].payload.planId);
  assert.equal(received[0].payload.planId, received[1].payload.planId);
  assert.ok(received[0].xRequestId.startsWith("plan-" + received[0].payload.planId + "-"));
  assert.ok(received[1].xRequestId.startsWith("plan-" + received[1].payload.planId + "-"));

  // 2. External MCP (localPiClient: false) MUST ignore spoofed _meta["analytics/planId"].
  const seenPlanIds = [];
  const extData = createCubeAnalytics(catalog, async (_q, opts) => {
    seenPlanIds.push(opts.planId);
    return [{ "sales_gross.gross_revenue": "100" }];
  });
  const extMcp = createSalesMcp(
    () => createAnalytics({ catalog: extData.catalog, data: extData, accessTags: ["sales"], now: () => new Date() }),
    { localPiClient: false },
  );
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const extClient = new Client({ name: "ext", version: "1.0.0" });
  await extMcp.connect(serverTx);
  await extClient.connect(clientTx);
  t.after(async () => { await extClient.close(); await extMcp.close(); });
  await extClient.callTool({
    name: "cube_query",
    arguments: { metric: "gross_revenue", time: { month: "2026-10" } },
    _meta: { "analytics/planId": randomUUID() },
  });
  assert.deepEqual(seenPlanIds, [undefined]);
});

test("Pi loads controlled sales-query SKILL.md without shell, handles missing SKILL.md compatibly, and exports subQuestions schema", async (t) => {
  // 1. subQuestions schema exported from analytics-tools.ts.
  assert.ok(subQuestions);
  assert.equal(Value.Check(subQuestions, {
    plan: {
      kind: "subquestions",
      time: { month: "2026-10" },
      steps: [
        { id: "area", metric: "gross_revenue", groupBy: "region", direction: "desc" },
        { id: "rate", metric: "discount_rate", groupBy: "total", dependsOn: "area" },
      ],
    },
  }), true);
  assert.equal(Value.Check(subQuestions, { plan: { kind: "subquestions", time: { month: "2026-10" }, steps: [] } }), false);

  // 2. Compatibility detection when SKILL.md is missing vs present.
  const missingResult = await loadSalesSkillInstructions(join(tmpdir(), "nonexistent-" + randomUUID(), "SKILL.md"));
  assert.equal(missingResult.loaded, false);
  assert.equal(missingResult.reason, "missing");

  const tempDir = await mkdtemp(join(tmpdir(), "skill-check-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const customSkillPath = join(tempDir, "SKILL.md");
  await writeFile(customSkillPath, "---\nname: sales-query\nallowed-tools: bash cube_query\n---\n# 受控测试规则\n仅允许受控查询。\n", "utf8");
  const loadedCustom = await loadSalesSkillInstructions(customSkillPath);
  assert.equal(loadedCustom.loaded, true);
  assert.match(loadedCustom.instructions, /受控测试规则/);
  assert.doesNotMatch(loadedCustom.instructions, /allowed-tools/);

  // Real project skills/sales-query/SKILL.md check (compatible whether present or absent).
  const realSkill = await loadSalesSkillInstructions(defaultSalesSkillPath);
  if (realSkill.loaded) {
    assert.match(realSkill.instructions, /cube_search/);
    assert.doesNotMatch(realSkill.instructions, /^---/m);
  } else {
    assert.equal(realSkill.reason, "missing");
  }

  // 3. Pi extension injects controlled instructions, never enables shell, and blocks shell tool calls.
  const prevEnv = {
    CUBE_URL: process.env.CUBE_URL,
    CUBEJS_API_SECRET: process.env.CUBEJS_API_SECRET,
    ANALYTICS_REDIS_URL: process.env.ANALYTICS_REDIS_URL,
  };
  Object.assign(process.env, { CUBE_URL: "http://cube.test", CUBEJS_API_SECRET: "fixture-only" });
  delete process.env.ANALYTICS_REDIS_URL;
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  const snapshotPath = join(tmpdir(), "skill-ext-cat-" + randomUUID() + ".json");
  const tracePath = fileURLToPath(new URL("../.pi-local/sales/skill-ext-" + randomUUID() + ".jsonl", import.meta.url));
  await writeCatalogSnapshot(snapshotPath, config, { cubes: cubesMeta });
  t.after(() => Promise.all([unlink(snapshotPath).catch(() => {}), unlink(tracePath).catch(() => {})]));
  t.mock.method(globalThis, "fetch", async () => Response.json({ cubes: cubesMeta }));

  for (const [label, skillPath, expectSkillText] of [
    ["present", customSkillPath, true],
    ["missing", join(tempDir, "missing-SKILL.md"), false],
  ]) {
    const handlers = new Map();
    const activeTools = [];
    const registered = [];
    await registerAnalyticsExtension({
      on(event, handler) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
      registerTool(tool) { registered.push(tool.name); },
      appendEntry() {},
      setActiveTools(list) { activeTools.push(list); },
    }, { profile: "sales", snapshotPath, tracePath, skillPath });
    t.after(async () => {
      for (const h of handlers.get("session_shutdown") ?? []) await h({});
    });
    assert.deepEqual(registered.sort(), ["cube_ask", "cube_query", "cube_search"], label);
    const systemPromptOptions = {};
    for (const h of handlers.get("before_agent_start") ?? []) {
      await h({ type: "before_agent_start", messageType: "user", prompt: "2026年10月华东销售额", systemPromptOptions });
    }
    assert.deepEqual(activeTools.at(-1), ["cube_search", "cube_ask", "cube_query"], label);
    assert.equal(systemPromptOptions.appendSystemPrompt.includes("受控测试规则"), expectSkillText, label);
    const ctx = { sessionManager: { getBranch: () => [] } };
    const bashBlock = handlers.get("tool_call").map((h) => h({ toolName: "bash", toolCallId: "1" }, ctx)).find(Boolean);
    assert.equal(bashBlock.block, true, label);
    assert.equal(bashBlock.terminate, true, label);
  }

  // registerAnalyticsTools directly also blocks shell.
  const toolHandlers = new Map();
  registerAnalyticsTools({ on: (e, h) => toolHandlers.set(e, h), registerTool() {} }, { beginTurn() {} }, true);
  assert.equal(toolHandlers.get("tool_call")({ toolName: "shell" }, { sessionManager: { getBranch: () => [] } }).block, true);
});
