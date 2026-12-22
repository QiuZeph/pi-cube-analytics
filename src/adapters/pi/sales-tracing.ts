import { randomUUID } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RuntimeEvent } from "../../application/runtime-events.ts";
import type { QueryReceipt } from "../../application/analytics-data.ts";

const toolNames = new Set(["cube_search", "cube_ask", "cube_query"]);
type Candidate = { id: string; label?: string; title?: string };
type SelectionTrace = { fewShotStrategy?: string; fewShotK?: number; fewShotSelectedIds?: readonly string[]; fewShotDecision?: string };
type TraceContext = SelectionTrace & { originalQuestion?: string; authorizedCandidates?: readonly Candidate[]; fewShotIds?: readonly string[]; fewShotRecalledIds?: readonly string[]; fewShotMode?: string; fewShotSource?: string };
type LoggedQuery = Omit<QueryReceipt, "scope"> & { scope: ReturnType<typeof scopeOf> };
type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

function selectFields(value: unknown, keys: string[]): Fields | undefined {
  const source = fields(value);
  const entries = keys.flatMap((key) => typeof source[key] === "string" || typeof source[key] === "number"
    || source[key] === null ? [[key, source[key]]] : []);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
}

function scopeOf(value: unknown) {
  if (!value || typeof value !== "object") return undefined;
  const scope = fields(value);
  return {
    ...selectFields(scope, ["mode", "metric", "customer", "region", "productId", "brand", "category", "granularity", "limit", "kind", "field", "workflow"]),
    groupBy: strings(scope.groupBy), regionIds: strings(scope.regionIds),
    time: scope.time === null ? null : selectFields(scope.time, ["month", "quarter", "year", "basis", "start", "endInclusive", "endExclusive"]),
    sort: scope.sort === null ? null : selectFields(scope.sort, ["field", "direction"]),
  };
}

function queryOf(value: unknown) {
  if (!value || typeof value !== "object") return undefined;
  const query = fields(value);
  return {
    ...selectFields(query, ["limit", "timezone"]),
    measures: strings(query.measures),
    dimensions: strings(query.dimensions),
    timeDimensions: Array.isArray(query.timeDimensions)
      ? query.timeDimensions.map((item) => selectFields(item, ["dimension", "granularity"])) : undefined,
    filters: Array.isArray(query.filters) ? query.filters.map((item) => ({
      ...selectFields(item, ["member", "operator"]), values: strings(fields(item).values),
    })) : undefined,
    order: query.order ? Object.fromEntries(Object.entries(fields(query.order))
      .filter(([field, direction]) => /^[a-z][a-z0-9_.]*$/iu.test(field) && (direction === "asc" || direction === "desc"))) : undefined,
  };
}

function candidatesOf(value: unknown) {
  return Array.isArray(value) ? value.flatMap((item) => {
    const { id, label, title } = fields(item);
    return typeof id === "string" ? [{ id, label: typeof label === "string" ? label : typeof title === "string" ? title : undefined }] : [];
  }) : undefined;
}

function stepsOf(value: unknown) {
  return Array.isArray(value) ? value.map((item) => {
    const step = fields(item);
    const rows = Array.isArray(step.rows) ? step.rows : undefined;
    const region = (step.id === "lowest_region" || step.id === "top_region") ? fields(rows?.[0])["region.id"] : step.confirmedRegion;
    return {
      ...selectFields(step, ["id", "requestId", "dependsOn"]),
      scope: scopeOf(step.state),
      confirmedRegion: typeof region === "string" ? region : undefined,
      rowCount: rows?.length,
      query: queryOf(step.query),
    };
  }) : undefined;
}

export function installSalesTracing(pi: Pick<ExtensionAPI, "on">, catalogVersion: string | (() => string), logPath: string) {
  function start(question: string) {
    return {
      traceId: randomUUID(), timestamp: new Date().toISOString(), started: performance.now(),
      catalogVersion: typeof catalogVersion === "function" ? catalogVersion() : catalogVersion, question, originalQuestion: question,
      authorizedCandidates: [] as Candidate[], fewShotIds: [] as string[], fewShotRecalledIds: [] as string[], fewShotMode: undefined as string | undefined, fewShotSource: undefined as string | undefined,
      selection: {} as SelectionTrace,
      runtimeEvents: [] as RuntimeEvent[], outcome: undefined as "result" | "clarification" | "error" | "cancelled" | undefined,
      queries: [] as LoggedQuery[], tools: [] as Fields[], modelTurns: [] as Fields[],
      turnIndex: undefined as number | undefined,
      agentEndAborted: false,
      scopeByCallId: new Map<string, ReturnType<typeof scopeOf>>(),
    };
  }

  let current: ReturnType<typeof start> | undefined;
  pi.on("before_agent_start", (event) => {
    current = event.messageType === "user" ? start(event.prompt) : undefined;
  });
  pi.on("turn_start", (event) => {
    if (current) current.turnIndex = event.turnIndex;
  });
  pi.on("message_end", ({ message }) => {
    if (!current) return;
    if (message.role === "custom" && message.customType === "analytics-clarification") current.outcome = "clarification";
    if (message.role !== "assistant") return;
    const { provider, model, responseModel, responseId, stopReason, durationMs, usage } = message;
    current.modelTurns.push({
      turnIndex: current.turnIndex, provider, model, responseModel, responseId, stopReason, durationMs,
      ...(usage && { usage: {
        input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
        totalTokens: usage.totalTokens, costUsd: usage.cost?.total,
      } }),
    });
  });
  pi.on("tool_execution_start", ({ toolCallId, toolName, args }) => {
    if (toolNames.has(toolName)) current?.scopeByCallId.set(toolCallId, scopeOf(args));
  });
  pi.on("tool_execution_end", ({ toolCallId, toolName, result, durationMs, isError }) => {
    if (!current || !toolNames.has(toolName)) return;
    const details = fields(fields(result).details);
    if (details.kind === "result" || details.kind === "clarification" || details.kind === "error"
      || details.kind === "cancelled") current.outcome = details.kind;
    else if (isError) current.outcome = "error";
    const receipt = current.queries.find(({ requestId }) => requestId === details.requestId);
    current.tools.push({
      turnIndex: current.turnIndex, toolCallId, toolName, durationMs,
      status: typeof details.kind === "string" ? details.kind : isError ? "error" : "completed",
      errorCode: typeof details.code === "string" ? details.code : isError ? "TOOL_ERROR" : undefined,
      ...selectFields(details, ["stage", "cause"]),
      retryable: typeof details.retryable === "boolean" ? details.retryable : undefined,
      requestId: receipt?.requestId, step: receipt?.step,
      scope: scopeOf(details.state) ?? receipt?.scope ?? current.scopeByCallId.get(toolCallId),
      candidates: candidatesOf(details.options ?? details.candidates),
      query: queryOf(details.query), steps: stepsOf(details.steps),
      rowCount: Array.isArray(details.rows) ? details.rows.length : undefined,
    });
    current.scopeByCallId.delete(toolCallId);
  });
  pi.on("agent_end", (event) => {
    if (current && (event as { aborted?: boolean }).aborted === true) {
      current.agentEndAborted = true;
    }
  });
  pi.on("agent_settled", async ({ aborted }) => {
    if (!current) return;
    const { started, scopeByCallId: _scopes, turnIndex: _turnIndex, agentEndAborted, ...trace } = current;
    current = undefined;
    const record = {
      ...trace, catalogVersion: typeof catalogVersion === "function" ? catalogVersion() : catalogVersion,
      aborted: Boolean(aborted || agentEndAborted), durationMs: performance.now() - started, queryCount: trace.queries.length,
      requestIds: [...new Set(trace.queries.map(({ requestId }) => requestId))],
    };
    await mkdir(dirname(logPath), { recursive: true });
    await appendFile(logPath, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600 });
  });

  return {
    recordRuntimeEvent(event: RuntimeEvent) {
      current?.runtimeEvents.push(event);
    },
    setContext({ originalQuestion, authorizedCandidates, fewShotIds, fewShotRecalledIds, fewShotMode, fewShotSource, ...selection }: TraceContext) {
      if (!current) return;
      Object.assign(current.selection, selection);
      if (originalQuestion !== undefined) current.originalQuestion = originalQuestion;
      if (authorizedCandidates) current.authorizedCandidates = candidatesOf(authorizedCandidates) ?? [];
      if (fewShotIds) current.fewShotIds = [...new Set([...current.fewShotIds, ...fewShotIds])];
      if (fewShotRecalledIds) current.fewShotRecalledIds = [...new Set([...current.fewShotRecalledIds, ...fewShotRecalledIds])];
      if (fewShotMode) current.fewShotMode = fewShotMode;
      if (fewShotSource) current.fewShotSource = fewShotSource;
    },
    recordQuery({ requestId, step, scope, durationMs, status, rowCount, errorCode }: QueryReceipt) {
      current?.queries.push({ requestId, step, scope: scopeOf(scope), durationMs, status, rowCount, errorCode });
    },
  };
}
