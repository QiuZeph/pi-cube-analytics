import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import type { CubeQuery } from "../../infrastructure/cube/client.ts";
import type { AnalyticsData } from "../../application/analytics-data.ts";
import type { Analytics, CatalogLookup } from "../../application/analytics.ts";
import { QueryAborted, QueryError } from "../../domain/query-state.ts";
import { createSalesMcp } from "../mcp/tools.ts";

const candidate = z.object({
  id: z.string(), label: z.string(), aliases: z.array(z.string()).optional(), definition: z.string().optional(),
});
const dimension = z.object({
  id: z.string(), title: z.string(), aliases: z.array(z.string()), granularities: z.array(z.string()),
  values: z.array(z.object({ id: z.string(), label: z.string(), aliases: z.array(z.string()) })).optional(),
});
const failure = z.object({
  kind: z.literal("error"), code: z.string(), message: z.string(),
  cause: z.enum(["lock_wait", "cube_timeout", "turn_timeout"]).optional(),
});
const candidates = z.object({
  kind: z.literal("candidates"), ambiguous: z.boolean(), candidates: z.array(z.union([dimension, candidate])),
});
const table = z.object({
  kind: z.literal("result"), requestId: z.uuid(), truncated: z.boolean(), query: z.unknown(),
  // This table arrives only from the in-process sales adapter.
  cubeQuery: z.custom<CubeQuery>().optional(),
  columns: z.array(z.object({ key: z.string(), title: z.string() })),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))),
});
const unavailable = { kind: "error", code: "CUBE_UNAVAILABLE", message: "MCP 查询服务未能返回有效结果，请重试。" } as const;

export function createPiMcpClient(createApp: () => Analytics) {
  let connection: Promise<Client> | undefined;

  async function connect() {
    const [transport, service] = InMemoryTransport.createLinkedPair();
    const server = createSalesMcp(createApp, { localPiClient: true });
    const client = new Client({ name: "pi-analytics-agent", version: "1.0.0" });
    try {
      await server.connect(service);
      await client.connect(transport);
      return client;
    } catch (error) {
      await server.close();
      throw error;
    }
  }

  async function call(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    requestId?: string,
    extraMeta?: { planId?: string; regionIds?: readonly string[] },
  ) {
    signal.throwIfAborted();
    connection ??= connect().catch((error) => {
      connection = undefined;
      throw error;
    });
    const client = await connection;
    signal.throwIfAborted();
    const meta: Record<string, unknown> = {
      ...(requestId ? { "analytics/requestId": requestId } : {}),
      ...(extraMeta?.planId ? { "analytics/planId": extraMeta.planId } : {}),
      ...(extraMeta?.regionIds?.length ? { "analytics/regionIds": [...extraMeta.regionIds] } : {}),
    };
    const result = await client.callTool({
      name, arguments: args, ...(Object.keys(meta).length ? { _meta: meta } : {}),
    }, undefined, { signal });
    return result.structuredContent;
  }

  const search: CatalogLookup = async (term, kind, metric, signal) => {
    try {
      const result = kind === "metric" ? await call("cube_search", { term }, signal)
        : await call("cube_dimensions", { metric, kind, ...(term.trim() ? { term } : {}) }, signal);
      return candidates.safeParse(result).data ?? failure.safeParse(result).data ?? unavailable;
    } catch {
      return signal.aborted ? { kind: "cancelled", message: "已取消本轮查询。" } : unavailable;
    }
  };

  const execute: AnalyticsData["execute"] = async (state, { requestId, signal, planId }) => {
    let response: unknown;
    try {
      const { metric, groupBy, time, region, regionIds, productId, brand, category, granularity, sort, limit } = state;
      response = await call("cube_query", {
        metric, groupBy, time, limit, sort: sort ?? null,
        ...(productId ? { productId } : {}), ...(region ? { region } : {}),
        ...(brand ? { brand } : {}), ...(category ? { category } : {}),
        ...(granularity ? { granularity } : {}),
      }, signal, requestId, { planId, regionIds });
    } catch {
      if (signal.aborted) throw new QueryAborted(requestId, "unconfirmed");
      throw new QueryError(unavailable.code, unavailable.message);
    }
    const result = table.safeParse(response).data;
    if (result && result.requestId === requestId) {
      const { columns, rows, truncated, query, cubeQuery } = result;
      return { columns, rows, truncated, query, cubeQuery };
    }
    const error = failure.safeParse(response).data;
    if (error?.code === "QUERY_TIMEOUT") {
      throw new QueryError("QUERY_TIMEOUT", error.message, undefined, error.cause === "lock_wait" ? "lock_wait" : "cube_timeout");
    }
    if (error?.code === "FORBIDDEN" || error?.code === "INVALID_INPUT" || error?.code === "TIME_LIMIT") {
      throw new QueryError(error.code, error.message);
    }
    throw new QueryError(unavailable.code, unavailable.message);
  };

  return {
    search,
    execute,
    async close() {
      const active = connection;
      connection = undefined;
      if (active) await (await active.catch(() => undefined))?.close();
    },
  };
}
