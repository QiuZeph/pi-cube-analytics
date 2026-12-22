import { createHash } from "node:crypto";
import { createClient } from "redis";
import salesCatalog from "../../../config/catalog.sales.zh-CN.json" with { type: "json" };
import { policyKey, tenantOf, type AnalyticsIdentity } from "../../application/access-scope.ts";
import type { RuntimeEvent } from "../../application/runtime-events.ts";
import { QueryError } from "../../domain/query-state.ts";
import { salesClaims, type CubeQuery, type createLocalCubeClient } from "../cube/client.ts";
import { resultVersion } from "./sales-versions.ts";

type Load = ReturnType<typeof createLocalCubeClient>["load"];
type Cache = { get(key: string): Promise<string | null | undefined>; set(key: string, value: string, ttl: number): Promise<void> };
type Settings = { scope: AnalyticsIdentity; release: string; versionKey: string; ttl: number };

type PolicySnapshot = {
  tenantId: string;
  subject: string;
  maskProductNames: boolean;
  accessTags: string[];
  regions: string[];
  members: string[];
};

const CACHE_VERSION = 3 as const;
const CACHE_KEY_PREFIX = "analytics:results:v3:";

type CacheEnvelope = PolicySnapshot & {
  v: typeof CACHE_VERSION;
  keyHash: string;
  rows: Record<string, unknown>[];
};

const timeGranularities = salesCatalog.dimensions.find(({ id }) => id === "order_date")?.granularities ?? [];

function hashCacheKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function snapshotPolicy(scope: AnalyticsIdentity): PolicySnapshot {
  const claims = salesClaims(scope);
  return {
    tenantId: tenantOf(scope),
    subject: scope.subject,
    maskProductNames: Boolean(scope.maskProductNames),
    accessTags: [...scope.accessTags].sort(),
    regions: [...claims.regions].sort(),
    members: [...claims.members].sort(),
  };
}

function sameList(left: unknown, right: readonly string[]) {
  return Array.isArray(left) && left.length === right.length && left.every((item, index) => item === right[index]);
}

function samePolicy(left: PolicySnapshot, right: PolicySnapshot) {
  return left.tenantId === right.tenantId
    && left.subject === right.subject
    && left.maskProductNames === right.maskProductNames
    && sameList(left.accessTags, right.accessTags)
    && sameList(left.regions, right.regions)
    && sameList(left.members, right.members);
}

function isPlainRow(row: unknown): row is Record<string, unknown> {
  return Boolean(row && typeof row === "object" && !Array.isArray(row));
}

function verifyFilterNode(filter: unknown, allowedMembers: ReadonlySet<string>, allowedRegions: ReadonlySet<string>): boolean {
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) return false;
  const node = filter as Record<string, unknown>;
  if (Array.isArray(node.and)) return node.and.every(item => verifyFilterNode(item, allowedMembers, allowedRegions));
  if (Array.isArray(node.or)) return node.or.every(item => verifyFilterNode(item, allowedMembers, allowedRegions));
  if (typeof node.member !== "string" || !allowedMembers.has(node.member)) return false;
  if (node.member.endsWith(".region_id")) {
    if (!Array.isArray(node.values) || !node.values.length
      || node.values.some(value => typeof value !== "string" || !allowedRegions.has(value))) {
      return false;
    }
  }
  return true;
}

function verifyQueryAuthorized(query: CubeQuery, policy: PolicySnapshot): boolean {
  if (!policy.regions.length || !policy.members.length) return false;
  const allowedMembers = new Set(policy.members);
  const allowedRegions = new Set(policy.regions);
  if (!Array.isArray(query.measures) || !query.measures.length) return false;
  if (query.measures.some(member => !allowedMembers.has(member))) return false;
  if (query.dimensions?.some(member => !allowedMembers.has(member))) return false;
  if (query.timeDimensions?.some(({ dimension }) => !allowedMembers.has(dimension))) return false;
  if (query.filters?.some(filter => !verifyFilterNode(filter, allowedMembers, allowedRegions))) return false;
  if (query.order) {
    for (const member of Object.keys(query.order)) {
      if (allowedMembers.has(member)) continue;
      const validTimeSort = timeGranularities.some(unit => {
        const suffix = "." + unit;
        return member.endsWith(suffix) && allowedMembers.has(member.slice(0, -suffix.length));
      });
      if (!validTimeSort) return false;
    }
  }
  return true;
}

function verifyRowsForPolicy(rows: unknown, policy: PolicySnapshot): rows is Record<string, unknown>[] {
  if (!Array.isArray(rows)) return false;
  const allowedRegions = new Set(policy.regions);
  for (const row of rows) {
    if (!isPlainRow(row)) return false;
    for (const [key, value] of Object.entries(row)) {
      if (policy.maskProductNames && key.endsWith(".product_name")) return false;
      if (key.endsWith(".region_id") && (typeof value !== "string" || !allowedRegions.has(value))) return false;
      if (key.endsWith(".tenant_id") && value !== policy.tenantId) return false;
    }
  }
  return true;
}

function assertLivePolicy(scope: AnalyticsIdentity, expectedPolicy: PolicySnapshot): PolicySnapshot {
  if (scope.isActive?.() === false) throw new QueryError("FORBIDDEN", "当前授权已失效");
  let livePolicy: PolicySnapshot;
  try {
    livePolicy = snapshotPolicy(scope);
  } catch {
    throw new QueryError("FORBIDDEN", "当前授权已变更");
  }
  if (!samePolicy(livePolicy, expectedPolicy)) {
    throw new QueryError("FORBIDDEN", "当前授权已变更");
  }
  return livePolicy;
}

function verifyCacheHit(
  scope: AnalyticsIdentity,
  query: CubeQuery,
  expectedPolicy: PolicySnapshot,
  expectedKeyHash: string,
  raw: string,
): Record<string, unknown>[] {
  const livePolicy = assertLivePolicy(scope, expectedPolicy);
  if (!verifyQueryAuthorized(query, livePolicy)) {
    throw new QueryError("FORBIDDEN", "缓存命中复核失败，当前授权已变更");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new QueryError("FORBIDDEN", "缓存条目完整性校验失败");
  }
  if (!isPlainRow(parsed) || parsed.v !== CACHE_VERSION) {
    throw new QueryError("FORBIDDEN", "缓存条目格式不受信任");
  }
  const envelope = parsed as Partial<CacheEnvelope>;
  if (typeof envelope.keyHash !== "string" || envelope.keyHash !== expectedKeyHash) {
    throw new QueryError("FORBIDDEN", "缓存条目键绑定校验失败");
  }
  if (envelope.tenantId !== livePolicy.tenantId
    || envelope.subject !== livePolicy.subject
    || envelope.maskProductNames !== livePolicy.maskProductNames
    || !sameList(envelope.accessTags, livePolicy.accessTags)
    || !sameList(envelope.regions, livePolicy.regions)
    || !sameList(envelope.members, livePolicy.members)
    || !verifyRowsForPolicy(envelope.rows, livePolicy)) {
    throw new QueryError("FORBIDDEN", "缓存条目授权范围复核失败");
  }
  return envelope.rows;
}

export function cacheCubeLoad(load: Load, cache: Cache, { scope, release, versionKey, ttl }: Settings): Load {
  return async (query, options) => {
    options?.signal?.throwIfAborted();
    if (scope.isActive?.() === false) throw new QueryError("FORBIDDEN", "当前授权已失效");
    const expectedPolicy = snapshotPolicy(scope);
    const record = (kind: Extract<RuntimeEvent["kind"], `cache_${string}`>) =>
      options?.onRuntimeEvent?.({ kind, requestId: options.requestId });
    let key: string | undefined;
    let keyHash: string | undefined;
    let cached: string | null | undefined;
    let cacheLookupCompleted = false;
    try {
      const batch = await cache.get(versionKey);
      options?.signal?.throwIfAborted();
      assertLivePolicy(scope, expectedPolicy);
      if (batch) {
        const filters = query.filters?.toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
        const normalized = { ...query, filters };
        key = CACHE_KEY_PREFIX + createHash("sha256").update(JSON.stringify([
          policyKey(scope), expectedPolicy.members, release, resultVersion(batch, query), normalized,
        ])).digest("hex");
        keyHash = hashCacheKey(key);
        cached = await cache.get(key);
        options?.signal?.throwIfAborted();
        assertLivePolicy(scope, expectedPolicy);
        cacheLookupCompleted = true;
      } else {
        record("cache_bypass");
      }
    } catch (error) {
      if (error instanceof QueryError) throw error;
      options?.signal?.throwIfAborted();
      assertLivePolicy(scope, expectedPolicy);
      record("cache_read_error");
      options?.onRuntimeEvent?.({ kind: "degraded", stage: "execute", cause: "redis_origin_fallback" });
    }
    if (cacheLookupCompleted) {
      if (cached !== null && cached !== undefined) {
        // Post-hit authorization re-verification runs outside Redis error fallback so FORBIDDEN can never fall back to origin.
        const rows = verifyCacheHit(scope, query, expectedPolicy, keyHash!, cached);
        options?.signal?.throwIfAborted();
        record("cache_hit");
        return rows;
      }
      record("cache_miss");
    }
    assertLivePolicy(scope, expectedPolicy);
    const rows = await load(query, { ...options, fresh: true });
    options?.signal?.throwIfAborted();
    const writePolicy = assertLivePolicy(scope, expectedPolicy);
    if (key && keyHash && verifyRowsForPolicy(rows, writePolicy)) {
      const envelope: CacheEnvelope = { v: CACHE_VERSION, keyHash, ...writePolicy, rows };
      try {
        await cache.set(key, JSON.stringify(envelope), ttl);
      } catch (error) {
        if (error instanceof QueryError) throw error;
        options?.signal?.throwIfAborted();
        assertLivePolicy(scope, expectedPolicy);
        record("cache_write_error");
        options?.onRuntimeEvent?.({ kind: "degraded", stage: "execute", cause: "redis_write_error" });
      }
      options?.signal?.throwIfAborted();
      assertLivePolicy(scope, expectedPolicy);
    }
    return rows;
  };
}

let connection: ReturnType<typeof createClient> | undefined;
let starting: Promise<unknown> | undefined;
function redisCache(url: string): Cache {
  async function getClient() {
    if (!connection) {
      const client = createClient({ url, disableOfflineQueue: true, socket: { connectTimeout: 500, reconnectStrategy: false } });
      client.on("error", () => {});
      connection = client;
      starting = client.connect().then(() => client.unref()).catch(error => {
        if (connection === client) connection = undefined;
        throw error;
      });
    }
    const client = connection;
    await starting;
    if (!client.isReady) {
      if (connection === client) connection = undefined;
      throw new Error("Redis connection unavailable");
    }
    return client.withCommandOptions({ abortSignal: AbortSignal.timeout(500) });
  }
  return {
    async get(key) { return (await getClient()).get(key); },
    async set(key, value, ttl) { await (await getClient()).set(key, value, { expiration: { type: "EX", value: ttl } }); },
  };
}

export function withSalesResultCache(load: Load, identity: AnalyticsIdentity | undefined, release: string): Load {
  const url = process.env.ANALYTICS_REDIS_URL;
  if (!url || !identity) return load;
  const ttl = Number(process.env.ANALYTICS_REDIS_TTL_SECONDS ?? 60);
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 3600) throw new Error("Redis TTL 必须为 1 到 3600 秒");
  return cacheCubeLoad(load, redisCache(url), {
    scope: identity, release, versionKey: "analytics:sales:data-version", ttl,
  });
}
