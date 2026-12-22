// Real Elasticsearch 8.x brand/category value search & Cube filter verification.
// Never falls back to in-memory search; fails loudly if Elasticsearch is unreachable or bypassed.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createAnalytics } from "../src/application/analytics.ts";
import type { AnalyticsData } from "../src/application/analytics-data.ts";
import { createCubeAnalytics } from "../src/infrastructure/cube/analytics-data.ts";
import { catalogProfile } from "../src/infrastructure/cube/catalog-profile.ts";
import { buildCatalog, type Catalog } from "../src/infrastructure/cube/catalog.ts";
import { createLocalCubeClient } from "../src/infrastructure/cube/client.ts";
import { buildQueryPlan } from "../src/infrastructure/cube/query-plan.ts";
import { makeReleaseSnapshot } from "../src/infrastructure/release/snapshot.ts";
import { buildValuesIndex, connectElasticsearch, searchValues } from "../src/infrastructure/search/elasticsearch.ts";

const SYNTHETIC_PRODUCTS = [
  { id: "p01", label: "键盘" },
  { id: "p02", label: "鼠标" },
  { id: "p03", label: "显示器" },
  { id: "p04", label: "耳机" },
  { id: "p05", label: "扩展坞" },
  { id: "p06", label: "摄像头" },
  { id: "p07", label: "充电器" },
];

function redactSecrets(text: string): string {
  let safe = text.replace(/(https?:\/\/)([^/\s@]+)@/gi, "$1***@");
  for (const secret of [process.env.CATALOG_ELASTICSEARCH_API_KEY, process.env.CUBEJS_API_SECRET]) {
    if (secret) safe = safe.split(secret).join("***");
  }
  return safe;
}

function parseSafeEsOrigin(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Elasticsearch URL 配置无效，请提供合法的 HTTP 或 HTTPS 地址。");
  }
  if (!["http:", "https:"].includes(parsed.protocol)
    || parsed.username || parsed.password
    || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error("Elasticsearch URL 只能包含协议、主机和端口，禁止在 URL 中嵌入凭据、路径或查询参数。");
  }
  return parsed.origin;
}

async function main() {
  const rawEsUrl = process.env.VERIFY_ELASTICSEARCH_URL
    ?? process.env.CATALOG_ELASTICSEARCH_URL
    ?? "http://127.0.0.1:19200";
  const esUrl = parseSafeEsOrigin(rawEsUrl);
  const esApiKey = process.env.CATALOG_ELASTICSEARCH_API_KEY;
  const rawClient = connectElasticsearch(esUrl, esApiKey);

  let esHttpCalls = 0;
  let esSearchHttpCalls = 0;
  const tracedClient: typeof rawClient = async (path, options) => {
    esHttpCalls++;
    if (path.endsWith("/_search")) esSearchHttpCalls++;
    return rawClient(path, options);
  };

  // 1. Verify live Elasticsearch cluster (no in-memory fallback allowed)
  const clusterInfo = await tracedClient("/") as { version?: { number?: string }; cluster_name?: string };
  assert.ok(clusterInfo?.version?.number, "Elasticsearch 版本信息缺失");

  // 2. Load sales catalog snapshot and build a real ES values index via buildValuesIndex
  const { config, snapshotPath } = catalogProfile("sales");
  const snapshotCatalog = JSON.parse(await readFile(snapshotPath, "utf8")) as Catalog;
  const releaseSnapshot = makeReleaseSnapshot(snapshotCatalog, "verify-values-es-synthetic", SYNTHETIC_PRODUCTS);
  const attempt = `${new Date().toISOString().replace(/[^0-9]/g, "")}-${randomUUID().slice(0, 8)}`;
  const receipt = await buildValuesIndex(tracedClient, releaseSnapshot.values, "verify-values-es", attempt);
  assert.match(receipt.artifact, /^values_[a-z0-9_]+$/);
  assert.equal(receipt.count, releaseSnapshot.values.length);

  // 3. Wire real searchValues into createAnalytics.lookupValues (no fallback catch)
  const lookupValues = async (
    kind: "product" | "region" | "brand" | "category",
    term: string,
    allowed: readonly string[] | undefined,
    signal: AbortSignal,
  ) => searchValues(tracedClient, receipt.artifact, releaseSnapshot.values, kind, term, allowed, signal);

  const capturedStates: Parameters<typeof buildQueryPlan>[0][] = [];
  const captureData: AnalyticsData = {
    async lookupCustomers() {
      return [];
    },
    async execute(state) {
      capturedStates.push(state);
      return {
        columns: [{ key: state.metric, title: state.metric }],
        rows: [{ [state.metric]: "0" }],
        truncated: false,
      };
    },
  };

  const fullIdentity = { subject: "es-verify-full", accessTags: ["sales"], regions: ["east", "south", "north"] };
  const app = createAnalytics({
    catalog: snapshotCatalog,
    accessTags: fullIdentity.accessTags,
    identity: fullIdentity,
    now: () => new Date("2026-11-02T00:00:00Z"),
    data: captureData,
    lookupValues,
  });

  // 4. Positive brand & category search through app.search -> real ES /_search
  const beforeBrand = esSearchHttpCalls;
  const brandRes = await app.search("云杉", "brand", "gross_revenue");
  assert.equal(esSearchHttpCalls, beforeBrand + 1, "品牌查询必须真实命中 Elasticsearch /_search");
  assert.equal(brandRes.kind, "candidates");
  assert.equal(brandRes.candidates.length, 1);
  assert.equal(brandRes.candidates[0].id, "云杉");

  const beforeBrandPartial = esSearchHttpCalls;
  const brandPartial = await app.search("云", "brand", "gross_revenue");
  assert.equal(esSearchHttpCalls, beforeBrandPartial + 1);
  assert.equal(brandPartial.kind, "candidates");
  assert.deepEqual(brandPartial.candidates.map((c) => c.id), ["云杉"]);

  const beforeCategory = esSearchHttpCalls;
  const categoryRes = await app.search("输入设备", "category", "gross_revenue");
  assert.equal(esSearchHttpCalls, beforeCategory + 1, "品类查询必须真实命中 Elasticsearch /_search");
  assert.equal(categoryRes.kind, "candidates");
  assert.equal(categoryRes.candidates.length, 1);
  assert.equal(categoryRes.candidates[0].id, "输入设备");

  const beforeCategoryPartial = esSearchHttpCalls;
  const categoryPartial = await app.search("输入", "category", "gross_revenue");
  assert.equal(esSearchHttpCalls, beforeCategoryPartial + 1);
  assert.equal(categoryPartial.kind, "candidates");
  assert.deepEqual(categoryPartial.candidates.map((c) => c.id), ["输入设备"]);

  // 5. Negative cases through app.search -> real ES /_search
  const beforeNeg = esSearchHttpCalls;
  const missingBrand = await app.search("不存在品牌", "brand", "gross_revenue");
  const missingCategory = await app.search("不存在品类", "category", "gross_revenue");
  const crossBrandAsCategory = await app.search("云杉", "category", "gross_revenue");
  const crossCategoryAsBrand = await app.search("输入设备", "brand", "gross_revenue");
  assert.equal(esSearchHttpCalls, beforeNeg + 4, "负例查询必须全部经由真实 ES");
  for (const res of [missingBrand, missingCategory, crossBrandAsCategory, crossCategoryAsBrand]) {
    assert.equal(res.kind, "candidates");
    assert.equal(res.candidates.length, 0);
  }

  // 6. Permission allowlist checks (both ES-level terms filter & application-level identity/catalog)
  // 6a. Direct ES allowlist filtering on brand & category via searchValues
  const beforeAllowlist = esSearchHttpCalls;
  const blockedBrand = await searchValues(tracedClient, receipt.artifact, releaseSnapshot.values, "brand", "云杉", ["星河"]);
  const allowedBrand = await searchValues(tracedClient, receipt.artifact, releaseSnapshot.values, "brand", "星河", ["星河"]);
  const blockedCategory = await searchValues(tracedClient, receipt.artifact, releaseSnapshot.values, "category", "输入设备", ["配件"]);
  const allowedCategory = await searchValues(tracedClient, receipt.artifact, releaseSnapshot.values, "category", "输入设备", ["输入设备"]);
  const emptyAllowlist = await searchValues(tracedClient, receipt.artifact, releaseSnapshot.values, "brand", "云杉", []);
  assert.equal(esSearchHttpCalls, beforeAllowlist + 4, "非空白名单查询必须经由真实 ES 过滤");
  assert.deepEqual(blockedBrand, []);
  assert.deepEqual(allowedBrand.map((v) => v.id), ["星河"]);
  assert.deepEqual(blockedCategory, []);
  assert.deepEqual(allowedCategory.map((v) => v.id), ["输入设备"]);
  assert.deepEqual(emptyAllowlist, []);

  // 6b. Identity region allowlist via app.search -> ES
  const eastOnlyIdentity = { subject: "es-verify-east-only", accessTags: ["sales"], regions: ["east"] };
  const eastApp = createAnalytics({
    catalog: snapshotCatalog,
    accessTags: eastOnlyIdentity.accessTags,
    identity: eastOnlyIdentity,
    now: () => new Date("2026-11-02T00:00:00Z"),
    data: captureData,
    lookupValues,
  });
  const eastHit = await eastApp.search("华东", "region", "gross_revenue");
  const southBlocked = await eastApp.search("华南", "region", "gross_revenue");
  assert.equal(eastHit.kind, "candidates");
  assert.deepEqual(eastHit.candidates.map((c) => c.id), ["east"]);
  assert.equal(southBlocked.kind, "candidates");
  assert.deepEqual(southBlocked.candidates, []);

  // 6c. Unauthorized metric tag via app.search -> FORBIDDEN before touching ES
  const unauthorizedApp = createAnalytics({
    catalog: snapshotCatalog,
    accessTags: ["sales"],
    identity: { subject: "es-verify-no-tag", accessTags: [], regions: ["east"] },
    now: () => new Date("2026-11-02T00:00:00Z"),
    data: captureData,
    lookupValues,
  });
  const beforeForbidden = esSearchHttpCalls;
  const forbiddenBrand = await unauthorizedApp.search("云杉", "brand", "gross_revenue");
  assert.equal(forbiddenBrand.kind, "error");
  assert.equal(forbiddenBrand.code, "FORBIDDEN");
  assert.equal(esSearchHttpCalls, beforeForbidden, "无权指标应被拒绝且不触发 ES 请求");

  // 6d. Narrowed metric allowedFilters (disallowing brand) -> FORBIDDEN
  const restrictedFilterCatalog: Catalog = {
    ...snapshotCatalog,
    metrics: snapshotCatalog.metrics.map((m) =>
      m.id === "gross_revenue" ? { ...m, allowedFilters: m.allowedFilters.filter((f) => f !== "brand") } : m),
  };
  const restrictedFilterApp = createAnalytics({
    catalog: restrictedFilterCatalog,
    accessTags: fullIdentity.accessTags,
    identity: fullIdentity,
    now: () => new Date("2026-11-02T00:00:00Z"),
    data: captureData,
    lookupValues,
  });
  const forbiddenDim = await restrictedFilterApp.search("云杉", "brand", "gross_revenue");
  assert.equal(forbiddenDim.kind, "error");
  assert.equal(forbiddenDim.code, "FORBIDDEN");

  // 7. Verify ES-matched brand & category IDs enter Cube filter via app.query + buildQueryPlan
  const matchedBrandId = brandRes.candidates[0].id;
  const matchedCategoryId = categoryRes.candidates[0].id;
  app.beginTurn("2026年10月云杉品牌输入设备品类销售额");
  const plannedOut = await app.query({
    mode: "new",
    metric: "gross_revenue",
    brand: matchedBrandId,
    category: matchedCategoryId,
    time: { month: "2026-10" },
  });
  assert.equal(plannedOut.kind, "result", plannedOut.kind === "error" ? plannedOut.message : "");
  const cubeQuery = buildQueryPlan(plannedOut.state, snapshotCatalog);
  const brandFilter = cubeQuery.filters?.find((f) => f.member === "sales_gross.brand");
  const categoryFilter = cubeQuery.filters?.find((f) => f.member === "sales_gross.category");
  assert.deepEqual(brandFilter, { member: "sales_gross.brand", operator: "equals", values: ["云杉"] });
  assert.deepEqual(categoryFilter, { member: "sales_gross.category", operator: "equals", values: ["输入设备"] });

  // 8. Live synthetic DB + Cube verification.
  // Cube may ONLY be skipped when VERIFY_REQUIRE_CUBE!==1 and Cube is unconfigured or /readyz fails.
  // Once live integration starts, any error or mismatch must fail with non-zero exit code.
  let liveCube: Record<string, unknown>;
  const requireCube = process.env.VERIFY_REQUIRE_CUBE === "1";
  const reproCommand = "VERIFY_REQUIRE_CUBE=1 npm run verify:values-es";
  if (!process.env.CUBEJS_API_SECRET) {
    if (requireCube) {
      throw new Error("VERIFY_REQUIRE_CUBE=1 强制模式：未配置 CUBEJS_API_SECRET，拒绝跳过实时 Cube 联调。");
    }
    liveCube = {
      status: "skipped",
      reason: "未配置 CUBEJS_API_SECRET，跳过实时 Cube 合成库联调。",
      reproCommand,
    };
  } else {
    const probe = createLocalCubeClient();
    const ready = await probe.ready();
    if (!ready) {
      if (requireCube) {
        throw new Error("VERIFY_REQUIRE_CUBE=1 强制模式：本地 Cube /readyz 探测失败，拒绝跳过实时 Cube 联调。");
      }
      liveCube = {
        status: "skipped",
        reason: "本地 Cube /readyz 暂不可用，跳过实时合成库联调。",
        reproCommand,
      };
    } else {
      const liveCatalog = buildCatalog(config, await probe.meta());
      const scopedClient = createLocalCubeClient(fullIdentity);
      const liveAdapter = createCubeAnalytics(liveCatalog, (q, options) =>
        scopedClient.load(q, { ...options, fresh: true }));
      const liveApp = createAnalytics({
        catalog: liveAdapter.catalog,
        accessTags: fullIdentity.accessTags,
        identity: fullIdentity,
        now: () => new Date("2026-11-02T00:00:00Z"),
        data: liveAdapter,
        lookupValues,
      });
      liveApp.beginTurn("2026年10月云杉品牌输入设备品类销售额");
      const liveOut = await liveApp.query({
        mode: "new",
        metric: "gross_revenue",
        brand: matchedBrandId,
        category: matchedCategoryId,
        time: { month: "2026-10" },
      });
      assert.equal(liveOut.kind, "result", liveOut.kind === "error" ? liveOut.message : "");
      const totalAmount = Number(liveOut.rows[0]?.gross_revenue);
      assert.equal(totalAmount, 1080, `预期合成库 2026-10 云杉+输入设备 销售额为 1080，实测 ${totalAmount}`);
      assert.ok(liveOut.cubeQuery?.filters?.some((f) => f.member === "sales_gross.brand" && f.values[0] === "云杉"));
      assert.ok(liveOut.cubeQuery?.filters?.some((f) => f.member === "sales_gross.category" && f.values[0] === "输入设备"));

      // Also check east-only scoped live Cube execution
      const eastClient = createLocalCubeClient(eastOnlyIdentity);
      const eastAdapter = createCubeAnalytics(liveCatalog, (q, options) =>
        eastClient.load(q, { ...options, fresh: true }));
      const eastLiveApp = createAnalytics({
        catalog: eastAdapter.catalog,
        accessTags: eastOnlyIdentity.accessTags,
        identity: eastOnlyIdentity,
        now: () => new Date("2026-11-02T00:00:00Z"),
        data: eastAdapter,
        lookupValues,
      });
      eastLiveApp.beginTurn("2026年10月云杉品牌输入设备品类销售额");
      const eastLiveOut = await eastLiveApp.query({
        mode: "new",
        metric: "gross_revenue",
        brand: matchedBrandId,
        category: matchedCategoryId,
        time: { month: "2026-10" },
      });
      assert.equal(eastLiveOut.kind, "result", eastLiveOut.kind === "error" ? eastLiveOut.message : "");
      const eastAmount = Number(eastLiveOut.rows[0]?.gross_revenue);
      assert.equal(eastAmount, 600, `预期合成库华东 2026-10 云杉+输入设备 销售额为 600，实测 ${eastAmount}`);
      assert.ok(eastLiveOut.cubeQuery?.filters?.some((f) => f.member === "sales_gross.region_id" && f.values[0] === "east"));

      liveCube = {
        status: "verified",
        allRegionsGrossRevenue: totalAmount,
        eastOnlyGrossRevenue: eastAmount,
        cubeFilters: liveOut.cubeQuery?.filters,
        eastCubeFilters: eastLiveOut.cubeQuery?.filters,
      };
    }
  }

  console.log(JSON.stringify({
    ok: true,
    elasticsearch: {
      url: esUrl,
      version: clusterInfo.version.number,
      cluster: clusterInfo.cluster_name,
      index: receipt.artifact,
      indexedCount: receipt.count,
      totalHttpCalls: esHttpCalls,
      searchHttpCalls: esSearchHttpCalls,
      memoryFallbackUsed: false,
    },
    checks: {
      brandExact: brandRes.candidates.map((c) => c.id),
      brandPartial: brandPartial.candidates.map((c) => c.id),
      categoryExact: categoryRes.candidates.map((c) => c.id),
      categoryPartial: categoryPartial.candidates.map((c) => c.id),
      negativesEmpty: true,
      allowlistEnforced: true,
      cubeFilterCompiled: {
        brand: brandFilter,
        category: categoryFilter,
      },
    },
    liveCube,
  }, null, 2));
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(redactSecrets(message));
  process.exitCode = 1;
}
