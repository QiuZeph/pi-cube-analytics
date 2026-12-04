import { resultVersion } from "./sales-versions.ts";
import { createHash } from "node:crypto";
import { createClient } from "redis";
import type { RuntimeEvent } from "../../application/runtime-events.ts";
import type { AnalyticsIdentity } from "../../application/access-scope.ts";
import type { createLocalCubeClient } from "../cube/client.ts";

type Load = ReturnType<typeof createLocalCubeClient>["load"];
type Cache = { get(key: string): Promise<string | null | undefined>; set(key: string, value: string, ttl: number): Promise<void> };
type Settings = { scope: AnalyticsIdentity; release: string; versionKey: string; ttl: number };

export function cacheCubeLoad(load: Load, cache: Cache, { scope, release, versionKey, ttl }: Settings): Load {
  return async (query, options) => {
    options?.signal?.throwIfAborted();
    const record = (kind: Extract<RuntimeEvent["kind"], `cache_${string}`>) =>
      options?.onRuntimeEvent?.({ kind, requestId: options.requestId });
    let key: string | undefined;
    try {
      const batch = await cache.get(versionKey);
      if (batch) {
        const filters = query.filters?.toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
        const normalized = { ...query, filters };
        key = "analytics:results:v1:" + createHash("sha256").update(JSON.stringify([
          scope.subject, [...scope.accessTags].sort(), [...scope.regions].sort(), release, resultVersion(batch, query), normalized,
        ])).digest("hex");
        const cached = await cache.get(key);
        if (cached) {
          const rows: unknown = JSON.parse(cached);
          if (Array.isArray(rows) && rows.every(row => row && typeof row === "object" && !Array.isArray(row))) {
            options?.signal?.throwIfAborted();
            record("cache_hit");
            return rows;
          }
        }
        record("cache_miss");
      } else {
        record("cache_bypass");
      }
    } catch {
      options?.signal?.throwIfAborted();
      record("cache_read_error");
      options?.onRuntimeEvent?.({ kind: "degraded", stage: "execute", cause: "redis_origin_fallback" });
    }
    const rows = await load(query, { ...options, fresh: true });
    options?.signal?.throwIfAborted();
    if (key) {
      try { await cache.set(key, JSON.stringify(rows), ttl); }
      catch {
        options?.signal?.throwIfAborted();
        record("cache_write_error");
        options?.onRuntimeEvent?.({ kind: "degraded", stage: "execute", cause: "redis_write_error" });
      }
    }
    options?.signal?.throwIfAborted();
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
