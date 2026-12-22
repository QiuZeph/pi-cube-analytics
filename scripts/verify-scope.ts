// Real integration verification for tenant/region scope, product masking, Redis cache post-hit re-verification,
// multi-step plan cumulative scan budget, and controlled Pi skill loading.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { createClient } from "redis";
import config from "../config/catalog.sales.zh-CN.json" with { type: "json" };
import { subQuestions } from "../src/adapters/pi/analytics-tools.ts";
import { loadSalesSkillInstructions } from "../src/adapters/pi/sales-skill.ts";
import { createAnalytics } from "../src/application/analytics.ts";
import { cacheCubeLoad } from "../src/infrastructure/cache/sales-results.ts";
import { createCubeAnalytics } from "../src/infrastructure/cube/analytics-data.ts";
import { buildCatalog } from "../src/infrastructure/cube/catalog.ts";
import { createLocalCubeClient, type CubeQuery } from "../src/infrastructure/cube/client.ts";

const cubePort = Number(process.env.CUBE_PORT ?? 41927);
const cubeOrigin = process.env.CUBE_URL ?? `http://127.0.0.1:${cubePort}`;
const redisUrl = process.env.ANALYTICS_REDIS_URL ?? "redis://127.0.0.1:16389";
const secretEnv = process.env.CUBEJS_API_SECRET;
if (!secretEnv) throw new Error("Set CUBEJS_API_SECRET");
const secret: string = secretEnv;
const checkPlanBudget = process.env.CHECK_PLAN_BUDGET === "1";
const checkSingleBudget = process.env.CHECK_SINGLE_BUDGET === "1";

const metaClient = createLocalCubeClient();
const catalog = buildCatalog(config, await metaClient.meta());
const oct = { month: "2026-10" } as const;

function signJwt(payload: Record<string, unknown>) {
  const encode = (obj: Record<string, unknown>) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const unsigned = encode({ alg: "HS256", typ: "JWT" }) + "." + encode({ iat: now, exp: now + 120, ...payload });
  const sig = createHmac("sha256", secret).update(unsigned).digest("base64url");
  return unsigned + "." + sig;
}

async function rawCubeLoad(token: string, query: Record<string, unknown>, xRequestId?: string) {
  const res = await fetch(cubeOrigin + "/cubejs-api/v1/load", {
    method: "POST",
    headers: {
      Authorization: token,
      "Content-Type": "application/json",
      ...(xRequestId ? { "x-request-id": xRequestId } : {}),
    },
    body: JSON.stringify({ query, cache: "no-cache" }),
    signal: AbortSignal.timeout(8000),
  });
  return { status: res.status, body: await res.json().catch(() => null) as { data?: Record<string, unknown>[]; error?: string } | null };
}

if (checkPlanBudget) {
  // Verify multi-step cumulative plan budget blocks step 2 before SQL execution while single query succeeds.
  const identity = { subject: "plan-budget-user", tenantId: "default", accessTags: ["sales"], regions: ["east", "south", "north"] };
  const client = createLocalCubeClient(identity);
  const data = createCubeAnalytics(catalog, (q, opts) => client.load(q, { ...opts, fresh: true }));
  const app = createAnalytics({ catalog: data.catalog, accessTags: ["sales"], identity, now: () => new Date(), data });

  // Single step query still succeeds within SALES_SCAN_BUDGET.
  app.beginTurn("2026年10月各区域销售额");
  const single = await app.query({ mode: "new", metric: "gross_revenue", groupBy: ["region"], time: oct });
  assert.equal(single.kind, "result", "Single query must pass single scan budget: " + JSON.stringify(single));

  // New subquestions multi-step plan exceeds cumulative SALES_PLAN_SCAN_BUDGET on step 2.
  app.beginTurn("2026年10月销售额最高区域的折扣率");
  const newPlan = await app.runPlan({
    kind: "subquestions",
    time: oct,
    steps: [
      { id: "area", metric: "gross_revenue", groupBy: "region", direction: "desc" },
      { id: "rate", metric: "discount_rate", groupBy: "total", dependsOn: "area" },
    ],
  });
  assert.equal(newPlan.kind, "error", "Expected cumulative plan budget rejection for subquestions");
  assert.match(newPlan.message, /多步查询累计预计扫描量超限/);

  // Old lowest_region_products plan also exceeds cumulative SALES_PLAN_SCAN_BUDGET.
  app.beginTurn("2026年10月销售额最低的区域及排名前三的商品");
  const oldPlan = await app.runPlan({
    kind: "lowest_region_products",
    metric: "gross_revenue",
    time: oct,
    limit: 3,
  });
  assert.equal(oldPlan.kind, "error", "Expected cumulative plan budget rejection for lowest_region_products");
  assert.match(oldPlan.message, /多步查询累计预计扫描量超限/);

  // Unauthenticated sales CLI (no identity) ALSO enforces cumulative SALES_PLAN_SCAN_BUDGET.
  const cliData = createCubeAnalytics(catalog, (q, opts) => metaClient.load(q, { ...opts, fresh: true }));
  const cliApp = createAnalytics({ catalog: cliData.catalog, accessTags: ["sales"], now: () => new Date(), data: cliData });
  cliApp.beginTurn("2026年10月销售额最高区域的折扣率");
  const cliPlan = await cliApp.runPlan({
    kind: "subquestions",
    time: oct,
    steps: [
      { id: "area", metric: "gross_revenue", groupBy: "region", direction: "desc" },
      { id: "rate", metric: "discount_rate", groupBy: "total", dependsOn: "area" },
    ],
  });
  assert.equal(cliPlan.kind, "error", "Expected unauthenticated CLI cumulative plan budget rejection");
  assert.match(cliPlan.message, /多步查询累计预计扫描量超限/);

  console.log("VERIFIED_PLAN_BUDGET_BLOCKING");
} else if (checkSingleBudget) {
  const identity = { subject: "single-budget-user", tenantId: "default", accessTags: ["sales"], regions: ["east"] };
  const client = createLocalCubeClient(identity);
  const data = createCubeAnalytics(catalog, (q, opts) => client.load(q, { ...opts, fresh: true }));
  const app = createAnalytics({ catalog: data.catalog, accessTags: ["sales"], identity, now: () => new Date(), data });
  app.beginTurn("2026年10月华东销售额");
  const res = await app.query({ mode: "new", metric: "gross_revenue", region: "east", time: oct });
  assert.equal(res.kind, "error");
  assert.match(res.message, /预计扫描量过大/);
  console.log("VERIFIED_SINGLE_BUDGET_BLOCKING");
} else {

// 1. Tenant + Region AND isolation (same region 'east', different tenants 'default' vs 'acme').
const defaultEast = { subject: "shared-analyst", tenantId: "default", accessTags: ["sales"], regions: ["east"] };
const acmeEast = { subject: "shared-analyst", tenantId: "acme", accessTags: ["sales"], regions: ["east"] };
const queryEast: CubeQuery = {
  measures: ["sales_gross.gross_revenue"],
  dimensions: ["sales_gross.region_id"],
  filters: [
    { member: "sales_gross.order_date", operator: "afterOrOnDate", values: ["2026-10-01"] },
    { member: "sales_gross.order_date", operator: "beforeDate", values: ["2026-11-01"] },
  ],
  timezone: config.timezone,
};

const defaultRows = await createLocalCubeClient(defaultEast).load(queryEast, { fresh: true });
const acmeRows = await createLocalCubeClient(acmeEast).load(queryEast, { fresh: true });
assert.equal(Number(defaultRows[0]["sales_gross.gross_revenue"]), 1585, "default tenant east must remain 1585");
assert.equal(Number(acmeRows[0]["sales_gross.gross_revenue"]), 777, "acme tenant east must be isolated as 777");

// 1b. Unauthenticated local sales CLI (no identity) MUST still enforce tenant_id='default' (1585, NOT 1585+777=2362),
// forbid tenant_id selection/filtering (including dimension-only queries), and remain compatible with public demo & old/new plans.
const localSalesRows = await metaClient.load({
  ...queryEast,
  filters: [...(queryEast.filters ?? []), { member: "sales_gross.region_id", operator: "equals", values: ["east"] }],
}, { fresh: true });
assert.equal(Number(localSalesRows[0]["sales_gross.gross_revenue"]), 1585, "unauthenticated local sales query must enforce default tenant (1585)");

const unsignedScopeJwt = signJwt({});
const localDimRes = await rawCubeLoad(unsignedScopeJwt, {
  dimensions: ["sales_gross.region_id"],
  timezone: config.timezone,
}, randomUUID());
assert.equal(localDimRes.status, 200);
assert.equal((await rawCubeLoad(unsignedScopeJwt, {
  dimensions: ["sales_gross.tenant_id"],
  timezone: config.timezone,
}, randomUUID())).status, 403);
assert.equal((await rawCubeLoad(unsignedScopeJwt, {
  dimensions: ["sales_gross.region_id"],
  filters: [{ member: "sales_gross.tenant_id", operator: "equals", values: ["acme"] }],
  timezone: config.timezone,
}, randomUUID())).status, 403);

// Non-sales public demo query remains compatible under unrestricted token.
const demoRes = await rawCubeLoad(unsignedScopeJwt, {
  measures: ["orders.gross_revenue", "orders.net_revenue"],
  timezone: config.timezone,
}, randomUUID());
assert.equal(demoRes.status, 200);
assert.equal(Number(demoRes.body?.data?.[0]["orders.gross_revenue"]), 240);
assert.equal(Number(demoRes.body?.data?.[0]["orders.net_revenue"]), 225);

// Unauthenticated sales CLI old & new plans succeed and stay scoped to default tenant.
const cliData = createCubeAnalytics(catalog, (q, opts) => metaClient.load(q, { ...opts, fresh: true }));
const cliApp = createAnalytics({ catalog: cliData.catalog, accessTags: ["sales"], now: () => new Date(), data: cliData });
cliApp.beginTurn("2026年10月销售额最高区域的折扣率");
const cliNewPlan = await cliApp.runPlan({
  kind: "subquestions",
  time: oct,
  steps: [
    { id: "area", metric: "gross_revenue", groupBy: "region", direction: "desc" },
    { id: "rate", metric: "discount_rate", groupBy: "total", dependsOn: "area" },
  ],
});
assert.equal(cliNewPlan.kind, "result", JSON.stringify(cliNewPlan));
if (cliNewPlan.kind !== "result") throw new Error("Expected unauthenticated CLI new plan result");
assert.equal(cliNewPlan.state.region, "east");
assert.equal(Number(cliNewPlan.rows[0].discount_rate), 3.09);

cliApp.beginTurn("2026年10月销售额最低的区域及排名前三的商品");
const cliOldPlan = await cliApp.runPlan({
  kind: "lowest_region_products",
  metric: "gross_revenue",
  time: oct,
  limit: 3,
});
assert.equal(cliOldPlan.kind, "result", JSON.stringify(cliOldPlan));
if (cliOldPlan.kind !== "result") throw new Error("Expected unauthenticated CLI old plan result");
assert.equal(cliOldPlan.state.region, "north");

// Nested OR attempting to bypass tenant or region must still be ANDed with both tenant_id and region_id.
const acmeToken = signJwt({
  scope: "sales", sub: "shared-analyst", tenantId: "acme", regions: ["east"],
  members: ["sales_gross.gross_revenue", "sales_gross.region_id", "sales_gross.order_date"],
});
const orRes = await rawCubeLoad(acmeToken, {
  ...queryEast,
  filters: [
    ...(queryEast.filters ?? []),
    { or: [{ member: "sales_gross.region_id", operator: "equals", values: ["east"] }, { member: "sales_gross.region_id", operator: "equals", values: ["south"] }] },
  ],
}, randomUUID());
assert.equal(orRes.status, 200);
const orRows = orRes.body?.data ?? [];
assert.equal(orRows.length, 1);
assert.equal(orRows[0]["sales_gross.region_id"], "east");
assert.equal(Number(orRows[0]["sales_gross.gross_revenue"]), 777);

// Legacy JWT omitting tenantId defaults to 'default' and cannot see acme.
const legacyJwt = signJwt({
  scope: "sales", sub: "legacy-east", regions: ["east"],
  members: ["sales_gross.gross_revenue", "sales_gross.region_id", "sales_gross.order_date"],
});
const legacyRes = await rawCubeLoad(legacyJwt, queryEast, randomUUID());
assert.equal(legacyRes.status, 200);
assert.equal(Number(legacyRes.body?.data?.[0]["sales_gross.gross_revenue"]), 1585);

// Direct tenant_id filter or forged plan header must be denied with 403.
const forgedPlanRes = await rawCubeLoad(legacyJwt, queryEast, `plan-${randomUUID()}-forged`);
assert.equal(forgedPlanRes.status, 403);
const signedPlanId = randomUUID();
const signedPlanJwt = signJwt({
  scope: "sales", sub: "plan-check", tenantId: "default", regions: ["east"], planId: signedPlanId,
  members: ["sales_gross.gross_revenue", "sales_gross.region_id", "sales_gross.order_date"],
});
assert.equal((await rawCubeLoad(signedPlanJwt, queryEast, "missing-plan-prefix")).status, 403);
assert.equal((await rawCubeLoad(signedPlanJwt, queryEast, `plan-${signedPlanId}-ok`)).status, 200);

// 2. Masked role: product_name blocked in Cube JWT, search, query, while product_id is preserved.
const maskedEast = { subject: "masked-east", tenantId: "acme", maskProductNames: true, accessTags: ["sales"], regions: ["east"] };
const maskedClient = createLocalCubeClient(maskedEast);
await assert.rejects(maskedClient.load({
  ...queryEast,
  dimensions: ["sales_gross.product_id", "sales_gross.product_name"],
}, { fresh: true }), { code: "FORBIDDEN" });
const maskedData = createCubeAnalytics(catalog, (q, opts) => maskedClient.load(q, { ...opts, fresh: true }));
const maskedApp = createAnalytics({ catalog: maskedData.catalog, accessTags: ["sales"], identity: maskedEast, now: () => new Date(), data: maskedData });
maskedApp.beginTurn("2026年10月华东按商品看销售额");
const maskedSearch = await maskedApp.search("键盘", "product", "gross_revenue");
assert.equal(maskedSearch.kind, "error");
if (maskedSearch.kind === "error") assert.equal(maskedSearch.code, "FORBIDDEN");
const maskedTable = await maskedApp.query({ mode: "new", metric: "gross_revenue", groupBy: ["product"], region: "east", time: oct });
assert.equal(maskedTable.kind, "result");
if (maskedTable.kind !== "result") throw new Error("Expected masked query result");
assert.equal(maskedTable.rows[0]["product.id"], "p01");
assert.equal(maskedTable.rows[0]["product.name"], "已脱敏");
assert.equal(Number(maskedTable.rows[0].gross_revenue), 777);

// 3. Real Redis cache isolation, cross-key mismatch rejection, and mid-hit / mid-load revocation (zero origin fallback).
const redis = createClient({ url: redisUrl });
await redis.connect();
const writtenKeys = new Set<string>();
let revokedDuringRealRedisHit = false;
try {
  const versionKey = "verify-scope:ver:" + randomUUID();
  await redis.set(versionKey, "batch-1", { EX: 60 });
  let onRealRedisHit: ((key: string, value: string) => void) | undefined;
  let lastWrittenKey: string | undefined;
  const cache = {
    async get(k: string) {
      const value = await redis.get(k);
      if (k !== versionKey && value !== null && onRealRedisHit) {
        onRealRedisHit(k, value);
      }
      return value;
    },
    async set(k: string, v: string, ttl: number) {
      lastWrittenKey = k;
      writtenKeys.add(k);
      await redis.set(k, v, { EX: ttl });
    },
  };
  let defaultOriginCalls = 0;
  let acmeOriginCalls = 0;
  let acmeActive = true;
  const liveAcme = { ...acmeEast, isActive: () => acmeActive };
  const cachedDefault = cacheCubeLoad((q, opts) => {
    defaultOriginCalls++;
    return createLocalCubeClient(defaultEast).load(q, opts);
  }, cache, { scope: defaultEast, release: "scope-verify", versionKey, ttl: 30 });
  const cachedAcme = cacheCubeLoad((q, opts) => {
    acmeOriginCalls++;
    return createLocalCubeClient(liveAcme).load(q, opts);
  }, cache, { scope: liveAcme, release: "scope-verify", versionKey, ttl: 30 });

  assert.equal(Number((await cachedDefault(queryEast))[0]["sales_gross.gross_revenue"]), 1585);
  const defaultGrossKey = lastWrittenKey;
  assert.ok(defaultGrossKey && defaultGrossKey.startsWith("analytics:results:v3:"));
  assert.equal(Number((await cachedAcme(queryEast))[0]["sales_gross.gross_revenue"]), 777);
  // Second hit comes from Redis for each tenant with zero extra origin calls.
  assert.equal(Number((await cachedDefault(queryEast))[0]["sales_gross.gross_revenue"]), 1585);
  assert.equal(Number((await cachedAcme(queryEast))[0]["sales_gross.gross_revenue"]), 777);
  assert.equal(defaultOriginCalls, 1);
  assert.equal(acmeOriginCalls, 1);

  // 3a. Real Redis cross-key swap under the SAME defaultEast policy MUST reject with FORBIDDEN and 0 origin fallback!
  const queryEastNet: CubeQuery = {
    measures: ["sales_net.net_revenue"],
    dimensions: ["sales_net.region_id"],
    filters: [
      { member: "sales_net.order_date", operator: "afterOrOnDate", values: ["2026-10-01"] },
      { member: "sales_net.order_date", operator: "beforeDate", values: ["2026-11-01"] },
    ],
    timezone: config.timezone,
  };
  assert.equal(Number((await cachedDefault(queryEastNet))[0]["sales_net.net_revenue"]), 1536);
  const defaultNetKey = lastWrittenKey;
  assert.ok(defaultNetKey && defaultNetKey !== defaultGrossKey);
  assert.equal(defaultOriginCalls, 2);
  const grossRaw = await redis.get(defaultGrossKey);
  assert.ok(grossRaw);
  await redis.set(defaultNetKey, grossRaw, { EX: 30 });
  await assert.rejects(cachedDefault(queryEastNet), { code: "FORBIDDEN" });
  assert.equal(defaultOriginCalls, 2);

  // 3b. Revoke acme session DURING real Redis cache hit (acmeActive is STILL true when call starts!) -> FORBIDDEN, 0 origin calls!
  onRealRedisHit = () => {
    revokedDuringRealRedisHit = true;
    acmeActive = false;
  };
  await assert.rejects(cachedAcme(queryEast), { code: "FORBIDDEN" });
  onRealRedisHit = undefined;
  assert.equal(revokedDuringRealRedisHit, true, "Expected revocation to occur after real Redis hit");
  assert.equal(acmeOriginCalls, 1);
  // Subsequent call when already revoked also rejects before touching origin.
  await assert.rejects(cachedAcme(queryEast), { code: "FORBIDDEN" });
  assert.equal(acmeOriginCalls, 1);

  // 3c. Revoke session DURING real origin load (cache miss) -> FORBIDDEN, never returns rows, never writes Redis.
  let midLoadActive = true;
  const midLoadScope = { subject: "mid-load-" + randomUUID(), tenantId: "acme", accessTags: ["sales"], regions: ["east"], isActive: () => midLoadActive };
  const keysBeforeMidLoad = writtenKeys.size;
  const cachedMidLoad = cacheCubeLoad(async (q, opts) => {
    const rows = await createLocalCubeClient(midLoadScope).load(q, opts);
    midLoadActive = false;
    return rows;
  }, cache, { scope: midLoadScope, release: "scope-verify", versionKey, ttl: 30 });
  await assert.rejects(cachedMidLoad(queryEast), { code: "FORBIDDEN" });
  assert.equal(writtenKeys.size, keysBeforeMidLoad);
} finally {
  await redis.quit();
}

// 4. Controlled SKILL.md check & subQuestions schema export check.
assert.ok(subQuestions);
const skill = await loadSalesSkillInstructions();
console.log(JSON.stringify({
  verified: true,
  defaultEast: 1585,
  acmeEast: 777,
  unauthenticatedLocalSalesEast: 1585,
  publicDemoGross: 240,
  revokedDuringRealRedisHit,
  maskedProductId: maskedTable.rows[0]["product.id"],
  maskedProductName: maskedTable.rows[0]["product.name"],
  skillLoaded: skill.loaded,
  skillPath: skill.path,
}));
}
