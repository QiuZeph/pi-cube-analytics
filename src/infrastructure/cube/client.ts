import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import salesCatalog from "../../../config/catalog.sales.zh-CN.json" with { type: "json" };
import type { RecordRuntimeEvent } from "../../application/runtime-events.ts";
import { tenantOf, type AnalyticsIdentity } from "../../application/access-scope.ts";
import { QueryAborted, QueryError, type ServerCancellation } from "../../domain/query-state.ts";
import { resolveDimension } from "./catalog.ts";

export type CubeQuery = {
  measures: string[];
  dimensions?: string[];
  timeDimensions?: { dimension: string; granularity: string }[];
  filters?: { member: string; operator: "equals" | "contains" | "afterOrOnDate" | "beforeDate"; values: string[] }[];
  order?: Record<string, "asc" | "desc">;
  limit?: number;
  timezone: string;
};

export function salesClaims(identity: AnalyticsIdentity) {
  const metrics = salesCatalog.metrics.filter(({ accessTags }) => accessTags.every((tag) => identity.accessTags.includes(tag)));
  const members = [...new Set(metrics.flatMap((metric) => {
    const ids = new Set([...metric.allowedGroupBy, ...metric.allowedFilters]);
    return [metric.member, ...salesCatalog.dimensions.filter(({ id }) => ids.has(id))
      .flatMap((dimension) => resolveDimension(dimension, metric.view).members.map(({ member }) => member))];
  }))];
  const regions = salesCatalog.dimensions.find(({ id }) => id === "region")!.values!
    .map(({ id }) => id).filter((id) => identity.regions.includes(id));
  return { scope: "sales", sub: identity.subject, tenantId: tenantOf(identity), regions,
    members: members.filter(member => !identity.maskProductNames || !member.endsWith(".product_name")) };
}

function cubeOrigin() {
  const configured = process.env.CUBE_URL;
  if (configured) {
    let url: URL;
    try {
      url = new URL(configured);
    } catch {
      throw new Error("CUBE_URL 必须为 Cube 服务的 HTTP 或 HTTPS 地址。");
    }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password
      || url.pathname !== "/" || url.search || url.hash) {
      throw new Error("CUBE_URL 只能包含协议、主机和端口。");
    }
    return url.origin;
  }
  const port = Number(process.env.CUBE_PORT ?? 4000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("CUBE_PORT 必须是有效端口");
  }
  return "http://127.0.0.1:" + port;
}

type LoadOptions = { planId?: string; requestId?: string; signal?: AbortSignal; fresh?: boolean; onRuntimeEvent?: RecordRuntimeEvent };

export function createLocalCubeClient(identity?: AnalyticsIdentity) {
  const origin = cubeOrigin();
  const secret = process.env.CUBEJS_API_SECRET;
  if (!secret) {
    throw new Error("请在 .env 中设置 CUBEJS_API_SECRET");
  }
  const baseUrl = origin + "/cubejs-api/v1";


  async function cancelOnServer(requestId: string, authorization: string): Promise<ServerCancellation> {
    try {
      // Use a separate deadline because the query's signal has already been aborted.
      const res = await fetch(baseUrl + "/running-query/" + encodeURIComponent(requestId), {
        method: "DELETE", headers: { Authorization: authorization }, signal: AbortSignal.timeout(1500),
      });
      const payload = await res.json();
      if (!res.ok || !Array.isArray(payload?.result)) return "unconfirmed";
      // A queue acknowledgement says nothing about the warehouse driver's active statement.
      return payload.result.some((entry: { requestId?: string }) => entry?.requestId === requestId)
        ? "acknowledged" : "not_found";
    } catch {
      return "unconfirmed";
    }
  }

  async function request(
    path: "/meta" | "/load",
    query?: CubeQuery,
    options?: LoadOptions,
  ): Promise<unknown> {
    if (identity?.isActive?.() === false) throw new QueryError("FORBIDDEN", "当前授权已失效");
    const planId = path === "/load" ? options?.planId : undefined;
    if (planId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(planId)) {
      throw new QueryError("INVALID_INPUT", "无效的计划编号。");
    }
    const claims = identity ? { ...salesClaims(identity), ...(planId ? { planId } : {}) }
      : planId ? { planId } : undefined;
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ iat: now, exp: now + 300, ...(path === "/load" ? claims : {}) })).toString("base64url");
    const unsigned = header + "." + payload;
    const signature = createHmac("sha256", secret!).update(unsigned).digest("base64url");
    const authorization = unsigned + "." + signature;
    const timeout = AbortSignal.timeout(10000);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const requestId = (planId ? "plan-" + planId + "-" : "") + (options?.requestId ?? randomUUID());
    let transientFailures = 0;
    signal.throwIfAborted();
    try {
      while (true) {
        let response: Response;
        try {
          response = await fetch(baseUrl + path, {
            method: query ? "POST" : "GET",
            headers: { Authorization: authorization, "Content-Type": "application/json", "x-request-id": requestId },
            body: query ? JSON.stringify({ query, ...(options?.fresh || planId ? { cache: "no-cache" } : {}) }) : undefined,
            signal,
          });
        } catch (error) {
          if (!(error instanceof TypeError) || signal.aborted || transientFailures++ >= 1) throw error;
          options?.onRuntimeEvent?.({ kind: "cube_retry", requestId });
          await delay(350, undefined, { signal });
          continue;
        }
        if ([429, 502, 503, 504].includes(response.status) && transientFailures++ < 1) {
          await response.body?.cancel();
          options?.onRuntimeEvent?.({ kind: "cube_retry", requestId });
          await delay(350, undefined, { signal });
          continue;
        }
        const result = await response.json().catch(() => null);
        signal.throwIfAborted();
        if (path === "/load" && result?.error === "Continue wait" && (response.ok || response.status === 400)) {
          options?.onRuntimeEvent?.({ kind: "cube_continue_wait", requestId });
          await delay(350, undefined, { signal });
          continue;
        }
        if (response.status === 401 || response.status === 403) {
          throw new QueryError("FORBIDDEN", "Cube 拒绝访问，请检查凭据和查询权限。");
        }
        if (path === "/load") {
          const message = typeof result?.error === "string" ? result.error : "";
          if (message.includes("SALES_PLAN_BUDGET_EXCEEDED")) {
            throw new QueryError("INVALID_INPUT", "多步查询累计预计扫描量超限，请缩短日期范围。", "time");
          }
          if (message.includes("SALES_SCAN_BUDGET_EXCEEDED")) {
            throw new QueryError("INVALID_INPUT", "预计扫描量过大，请缩短日期范围或增加筛选条件。", "time");
          }
          const lockWait = /ER_LOCK_WAIT_TIMEOUT|lock wait timeout/i.test(message);
          if (lockWait || response.status === 504 || /query (?:execution )?(?:timed? ?out|time limit)|maximum statement execution time exceeded|ER_QUERY_TIMEOUT/i.test(message)) {
            throw new QueryError("QUERY_TIMEOUT", "查询执行超时，请重试。", undefined, lockWait ? "lock_wait" : "cube_timeout");
          }
        }
        if (!response.ok) throw new Error("Cube " + path + " 返回 HTTP " + response.status + "，请求 " + requestId);
        if (!result || result.error) throw new Error("Cube " + path + " 返回错误，请求 " + requestId);
        return result;
      }
    } catch (error) {
      if (path === "/load" && signal.aborted) {
        const serverCancellation = await cancelOnServer(requestId, authorization);
        if (options?.signal?.aborted) throw new QueryAborted(requestId, serverCancellation);
        throw new QueryError("QUERY_TIMEOUT", "查询执行超时，请重试。", undefined, "cube_timeout");
      }
      throw error;
    }
  }

  return {
    async ready() {
      try {
        const response = await fetch(origin + "/readyz", { signal: AbortSignal.timeout(1500), redirect: "error" });
        await response.body?.cancel();
        return response.ok;
      } catch {
        return false;
      }
    },
    meta: () => request("/meta"),
    async load(query: CubeQuery, options?: LoadOptions) {
      const response = await request("/load", query, options) as { data?: Record<string, unknown>[] };
      if (!Array.isArray(response?.data)) {
        throw new Error("Cube /load 返回值缺少 data 数组");
      }
      return response.data;
    },
  };
}
