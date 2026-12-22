import type { Degradation, FailureDetails, FailureStage } from "../../application/runtime-events.ts";
import type { Analytics } from "../../application/analytics.ts";
import type { QueryState } from "../../domain/query-state.ts";

type QueryOutcome = Awaited<ReturnType<Analytics["query"]>>;
type CatalogOption = { id: string; label?: string; title?: string };
type Outcome = QueryOutcome | { kind: "candidates"; candidates: CatalogOption[] };
type Result = Extract<Outcome, { kind: "result" }>;

export type HostAuditStep = {
  id: NonNullable<Result["steps"]>[number]["id"];
  requestId: string;
  dependsOn?: NonNullable<Result["steps"]>[number]["dependsOn"];
};

export type HostAuditEvidence = {
  requestId: string;
  catalogVersion: string;
  steps?: HostAuditStep[];
};

export type HostErrorDetails = FailureDetails & {
  incomplete?: boolean;
  audit?: HostAuditEvidence;
};

export const maxSummaryLength = 1_000;

const clarificationMessages = {
  metric: "请选择指标口径，可回复编号或名称。",
  customer: "请选择客户，可回复编号或名称。",
  region: "请选择区域，可回复编号或名称。",
  product: "请核对商品名称，或回复候选编号或商品 ID。",
  time: "请补充时间范围，月份可用 YYYY-MM。",
  granularity: "请选择时间粒度，可回复编号或名称。",
  query: "请核对恢复的查询条件，回复「确认执行」继续。",
  catalog: "目录找到以下候选项。",
};

const errorMessages = new Map([
  ["CANCELLED", "已取消本轮查询。"],
  ["CLARIFICATION_REQUIRED", "请先确认查询条件。"],
  ["CUBE_UNAVAILABLE", "问数服务暂时不可用，请重试。"],
  ["FORBIDDEN", "当前身份无权执行此查询。"],
  ["INVALID_INPUT", "查询条件无效，请核对输入。"],
  ["NO_CLARIFICATION", "没有待确认的条件，请明确提出查询。"],
  ["NO_MATCH", "目录中没有匹配的条目。"],
  ["NO_REGION_RESULT", "未查到可用于第二步计算的区域。"],
  ["NO_RESULT", "本轮未获得可验证的查询结果。"],
  ["PLAN_SCOPE_UNSUPPORTED", "当前两步模板无法在该范围内执行。"],
  ["QUERY_TIMEOUT", "查询执行超时，请重试。"],
  ["TIME_LIMIT", "本轮问数已达到时间上限。"],
  ["TURN_LIMIT", "本轮已达到查询或纠错上限。"],
  ["UNKNOWN_METRIC", "目录中没有可查询的该指标。"],
]);

const incompleteCauseMessages: Record<string, string> = {
  model_error: "模型服务异常，本轮问数未能完成，请重试。",
  model_aborted: "本轮模型输出被中断，未能正常完成，请重试。",
  model_length: "本轮模型输出达到长度上限被截断，未能正常完成，请重试。",
  agent_aborted: "本轮会话被中断，未能正常完成，请重试。",
  incomplete_turn: "本轮问数未正常结束，请重试。",
  session_error: "问数执行异常中断，请重试。",
};

export function hostError(code: string, { stage, cause, retryable, degraded, incomplete, audit }: HostErrorDetails = {}) {
  const known = errorMessages.get(code);
  const resolvedCode = known ? code : "QUERY_FAILED";
  const message = known
    ?? (incomplete && cause ? incompleteCauseMessages[cause] : undefined)
    ?? "问数未能完成，请重试。";
  return {
    type: "error" as const, code: resolvedCode, message,
    ...(stage !== undefined ? { stage } : {}),
    ...(cause !== undefined ? { cause } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
    ...(degraded !== undefined ? { degraded } : {}),
    ...(incomplete !== undefined ? { incomplete } : {}),
    ...(audit !== undefined ? { audit } : {}),
  };
}

const degradationMessages: Record<Degradation["cause"], string> = {
  milvus_keyword_fallback: "向量示例检索暂不可用，已改用关键词检索。",
  es_snapshot_fallback: "目录检索暂不可用，已改用发布快照。",
  redis_origin_fallback: "结果缓存暂不可用，已从查询服务读取。",
  redis_write_error: "结果缓存写入失败，本次查询继续返回。",
};

export function degradedProgress({ stage, cause }: Degradation): HostEvent {
  return { type: "progress", stage, degraded: true, message: degradationMessages[cause] };
}

function scopeOf(state: QueryState) {
  const { metric, groupBy, customer, region, productId, time, granularity, sort, limit } = state;
  return {
    metric, groupBy: [...groupBy], customer, region, ...(state.brand ? {brand:state.brand} : {}), ...(state.category ? {category:state.category} : {}), ...(productId ? { productId } : {}),
    time: time && { start: time.start, endExclusive: time.endExclusive }, granularity,
    sort: sort && { field: sort.field, direction: sort.direction }, limit,
  };
}

function stepsOf(result: Result) {
  return result.steps?.map((step) => {
    if (step.id.startsWith("sq_")) {
      return {id:step.id, requestId:step.requestId, dependsOn:step.dependsOn, metric:step.state.metric,
        groupBy:step.state.groupBy, rowCount:step.rows.length};
    }
    if (step.id === "product_ranking") {
      return { id: step.id, requestId: step.requestId, dependsOn: step.dependsOn };
    }
    const row = step.rows[0];
    return {
      id: step.id, requestId: step.requestId,
      region: { id: row["region.id"], label: row["region.name"] }, value: row[result.metric.id],
    };
  });
}

function auditStepsOf(result: Result): HostAuditStep[] | undefined {
  return result.steps?.map(({ id, requestId, dependsOn }) => ({
    id,
    requestId,
    ...(dependsOn !== undefined ? { dependsOn } : {}),
  }));
}

export function auditEvidenceOf(outcome: Outcome | undefined): HostAuditEvidence | undefined {
  if (outcome?.kind !== "result") return undefined;
  const steps = auditStepsOf(outcome);
  return {
    requestId: outcome.requestId,
    catalogVersion: outcome.catalogVersion,
    ...(steps !== undefined ? { steps } : {}),
  };
}

function resultSummary(result: Result, bufferedText: string) {
  const { columns, rows, metric, truncated } = result;
  if (!rows.length) return "没有符合条件的记录。";
  const suffix = truncated ? "结果已截断。" : "";
  if (columns.length === 1 && rows.length === 1) {
    const amount = rows[0][metric.id];
    if (amount === null) return "当前条件下没有可汇总的金额。";
    const fact = metric.title + "为 " + amount + " " + metric.unit + "。" + suffix;
    return bufferedText.length <= maxSummaryLength && bufferedText.trim() === fact ? fact : "查询结果，" + fact;
  }
  const fact = "共返回 " + rows.length + " 行，指标为" + metric.title + "（" + metric.unit + "）。" + suffix;
  return bufferedText.length <= maxSummaryLength && bufferedText.trim() === fact
    ? fact : metric.title + "（" + metric.unit + "）查询返回 " + rows.length + " 行。" + suffix;
}

type ChartHint =
  | { type: "table" }
  | { type: "bar" | "line"; xKey: string; yKey: string; seriesLabel: string };

function inferChartHint({ columns, rows, metric, state }: Result): ChartHint {
  const keys = columns.map(({ key }) => key);
  if (rows.length < 2 || !keys.includes(metric.id)) return { type: "table" };

  const series = { yKey: metric.id, seriesLabel: metric.title };
  if (state.granularity === "month" || keys.includes("order_date")) {
    return { type: "line", xKey: "order_date", ...series };
  }
  if (rows.length <= 20) {
    const productMasked = keys.includes("product.id") && rows.every(row => row["product.name"] === "已脱敏");
    const preferred = productMasked ? ["product.id", "region.name", "customer.name"] : ["product.name", "region.name", "customer.name"];
    const xKey = preferred.find(key => keys.includes(key))
      ?? keys.find(key => key !== metric.id);
    if (xKey) return { type: "bar", xKey, ...series };
  }
  return { type: "table" };
}

export function publishOutcome(outcome: Outcome, bufferedText = "", degraded?: true) {
  switch (outcome.kind) {
    case "result": {
      const columns = outcome.columns.map(({ key, title }) => ({ key, title }));
      const scope = scopeOf(outcome.state);
      const { id, title, definition, unit } = outcome.metric;
      return {
        type: "result" as const, message: resultSummary(outcome, bufferedText), columns,
        rows: outcome.rows.map((row) => Object.fromEntries(columns.map(({ key }) => [key, row[key]]))),
        metric: { id, title, definition, unit }, time: scope.time, scope, chartHint: inferChartHint(outcome),
        ...(outcome.cubeQuery === undefined ? {} : { cubeQuery: outcome.cubeQuery }),
        requestId: outcome.requestId, catalogVersion: outcome.catalogVersion, timezone: outcome.timezone,
        regionLabel: outcome.regionLabel, ...(outcome.productLabel ? { productLabel: outcome.productLabel } : {}), truncated: outcome.truncated, steps: stepsOf(outcome),
      };
    }
    case "candidates":
    case "clarification": {
      const field = outcome.kind === "clarification" ? outcome.field : "catalog";
      const candidates: CatalogOption[] = outcome.kind === "clarification" ? outcome.options : outcome.candidates;
      if (field === "catalog" && !candidates.length) return hostError("NO_MATCH");
      return {
        type: "clarification" as const, field, message: field === "time" && candidates.length
          ? "请选择时间口径，可回复编号或名称。" : clarificationMessages[field],
        options: candidates.map(({ id, label, title }) => ({ id, label: label ?? title ?? id })),
        scope: outcome.kind === "clarification" && outcome.scope ? scopeOf(outcome.scope) : undefined,
      };
    }
    case "cancelled":
      return hostError("CANCELLED");
    case "error":
      return hostError(outcome.code, { ...outcome, degraded });
  }
}

export type HostEvent = ReturnType<typeof publishOutcome>
  | { type: "progress"; message: string; stage?: FailureStage; degraded?: true }
  | { type: "done" };

export type { Outcome };
