import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Analytics } from "../../application/analytics.ts";
import { maxRows } from "../../domain/query-state.ts";
import { catalogScope, queryScope, type McpScope } from "./auth.ts";

const toolScopes = new Map<string, McpScope>([
  ["cube_search", catalogScope],
  ["cube_dimensions", catalogScope],
  ["cube_query", queryScope],
]);

export function requiredToolScope(name: unknown) {
  return typeof name === "string" ? toolScopes.get(name) : undefined;
}

const text = z.string().trim().min(1).max(120);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const time = z.union([
  z.strictObject({ month: z.string().regex(/^(last|\d{4}-\d{2})$/u) }),
  z.strictObject({ quarter: z.literal("last") }),
  z.strictObject({ year: z.string().regex(/^\d{4}$/u), basis: z.enum(["calendar", "fiscal"]).optional() }),
  z.strictObject({ start: date, endExclusive: date }),
  z.strictObject({ start: date, endInclusive: date }),
]);
const queryInput = z.strictObject({
  metric: text,
  time,
  groupBy: z.array(text).max(6).refine((values) => new Set(values).size === values.length).optional(),
  region: text.optional(),
  productId: text.optional(),
  brand: text.optional(), category: text.optional(),
  granularity: text.optional(),
  sort: z.strictObject({ field: text, direction: z.enum(["asc", "desc"]) }).nullable().optional(),
  limit: z.number().int().min(1).max(maxRows).optional(),
});
const readOnly = { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false };

function reply(result: { kind: string }): CallToolResult {
  const json = JSON.stringify(result);
  return {
    content: [{ type: "text", text: json }],
    structuredContent: JSON.parse(json),
    ...(result.kind === "error" || result.kind === "cancelled" ? { isError: true } : {}),
  };
}

type Options = { requestSignal?: AbortSignal; localPiClient?: boolean; scopes?: ReadonlySet<string>;
  onResult?: (tool: string, result: { kind: string; code?: string; requestId?: string }) => void };

export function createSalesMcp(createApp: () => Analytics | Promise<Analytics>, { requestSignal, localPiClient = false, scopes, onResult }: Options = {}) {
  const server = new McpServer({ name: "pi-cube-analytics", version: "1.0.0" });
  const signalFor = (signal: AbortSignal) => requestSignal ? AbortSignal.any([signal, requestSignal]) : signal;

  const canUse = (name: string) => !scopes || scopes.has(toolScopes.get(name) ?? "");
  function complete(tool: string, result: { kind: string; code?: string; requestId?: string }) {
    onResult?.(tool, result);
    return reply(result);
  }

  if (canUse("cube_search")) server.registerTool("cube_search", {
    description: "按名称或别名查找当前身份可用的销售指标。",
    inputSchema: z.strictObject({ term: text }),
    annotations: readOnly,
  }, async ({ term }, { signal }) => complete("cube_search", await (await createApp()).search(term, "metric", undefined, signalFor(signal))));

  if (canUse("cube_dimensions")) server.registerTool("cube_dimensions", {
    description: "列出指定指标的维度。可按名称或别名搜索维度，或按名称查找商品和授权区域。",
    inputSchema: z.strictObject({ metric: text, term: text.optional(), kind: z.enum(["dimension", "region", "product", "brand", "category"]).optional() }),
    annotations: readOnly,
  }, async ({ metric, term = "", kind = "dimension" }, { signal }) =>
    complete("cube_dimensions", await (await createApp()).search(term, kind, metric, signalFor(signal))));

  if (canUse("cube_query")) server.registerTool("cube_query", {
    description: "执行一条完整的销售查询。日期区间支持 time.endInclusive（包含结束日，由服务端转换为半开区间）或 time.endExclusive（不包含结束日），两字段互斥；金额以字符串返回。",
    inputSchema: queryInput,
    annotations: readOnly,
  }, async (input, { signal, _meta }) => {
    const app = await createApp();
    // Only the in-process Pi adapter may carry its trace/plan metadata to Cube.
    const traceId = localPiClient ? z.uuid().safeParse(_meta?.["analytics/requestId"]).data : undefined;
    const planId = localPiClient ? z.uuid().safeParse(_meta?.["analytics/planId"]).data : undefined;
    const regionIds = localPiClient ? z.array(text).min(1).max(8).safeParse(_meta?.["analytics/regionIds"]).data : undefined;
    const result = await app.queryStructured(input, signalFor(signal), traceId, planId, regionIds);
    if (result.kind !== "result" || localPiClient) return complete("cube_query", result);
    const { query: _query, cubeQuery: _cubeQuery, ...businessResult } = result;
    return complete("cube_query", businessResult);
  });

  return server;
}
