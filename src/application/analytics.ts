import { randomUUID } from "node:crypto";
import type { AnalyticsCatalog, DimensionValue, Metric } from "../domain/analytics-catalog.ts";
import {
  maxRows, maxSalesDays, normalize, QueryAborted, QueryError, resolveRange, salesTurnTimeoutMs,
  type DateRange, type QueryPatch, type QueryState, type RepairField, type SalesPlan, type ServerCancellation,
  type TimeInput, type YearCalendar,
} from "../domain/query-state.ts";
import type { AnalyticsData, AnalyticsTable, QueryReceipt, RequestOptions } from "./analytics-data.ts";
import type { FailureDetails, FailureStage } from "./runtime-events.ts";
import type { AnalyticsIdentity } from "./access-scope.ts";
import { canAccess, findMetric, mentionedMetrics, metricCandidate, names, type Candidate } from "./catalog-search.ts";

type Field = "metric" | "customer" | "region" | "product" | "time" | "granularity" | "query";
type AskField = Exclude<Field, "query">;
type Clarification = { kind: "clarification"; field: Field; message: string; options: Candidate[]; scope?: QueryState };
export type ErrorResult = FailureDetails & { kind: "error"; code: string; message: string; requestId?: string; field?: RepairField };
type Cancelled = { kind: "cancelled"; message: string; requestId?: string; serverCancellation?: ServerCancellation };
export type CatalogLookup = (
  term: string, kind: "metric" | "dimension" | "region" | "product", metricId: string | undefined, signal: AbortSignal,
) => Promise<{
  kind: "candidates";
  ambiguous: boolean;
  candidates: (Candidate | AnalyticsCatalog["dimensions"][number])[];
} | ErrorResult | Cancelled>;
type Result = AnalyticsTable & {
  kind: "result";
  requestId: string;
  catalogVersion: string;
  state: QueryState;
  metric: { id: string; title: string; definition: string; unit: string };
  timezone: string;
  regionLabel?: string;
  productLabel?: string;
  steps?: PlanStep[];
};
type PlanStep = Pick<AnalyticsTable, "rows" | "query"> & {
  id: NonNullable<QueryReceipt["step"]>;
  dependsOn?: QueryReceipt["step"];
  requestId: string;
  state: QueryState;
};
type Pending = { draft?: QueryPatch; clarification: Clarification; asks: number; originalQuestion?: string; verifyScope?: boolean; confirmedYearCalendar?: "calendar" | "fiscal" };
type Repair = { draft: QueryPatch; field: RepairField; originalQuestion?: string; verifyScope?: boolean };
export type AnalyticsState = { schemaVersion: 1; catalogVersion: string; last?: QueryState; pending?: Pending; repair?: Repair };
type Turn = {
  text: string;
  resumed?: QueryPatch;
  confirmedMetric?: string;
  confirmedRegion?: string;
  confirmedYearCalendar?: YearCalendar;
  originalQuestion?: string;
  verifyScope?: boolean;
  repairField?: RepairField;
  searchChoices?: Metric[];
  examplePreview?: string;
  explicitNew?: boolean;
  canReplaceDraft?: boolean;
  cancelled?: boolean;
  requests: number;
  errors: number;
  startedAt: number;
  failedRequest?: string;
  plannedMetrics?: boolean;
  validated?: QueryState;
};
type Dependencies = {
  catalog: AnalyticsCatalog;
  accessTags: readonly string[];
  identity?: AnalyticsIdentity;
  now: () => Date;
  data: AnalyticsData;
  lookupCatalog?: CatalogLookup;
  hasProduct?: (id: string) => boolean;
  lookupValues?: (kind: "product" | "region" | "brand" | "category", term: string, allowed: readonly string[] | undefined, signal: AbortSignal) => Promise<Candidate[]>;
  lookupSemantic?: (kind: "metric" | "dimension", term: string, allowed: readonly string[], signal: AbortSignal) => Promise<{id: string; score: number}[]>;
  onQuery?: (receipt: QueryReceipt) => void;
};

const cancelled: Cancelled = { kind: "cancelled", message: "已取消本轮查询。" };
const fieldNames = { metric: "指标口径", customer: "客户", region: "区域", product: "商品", time: "时间范围", granularity: "时间粒度" };
const yearChoices = [
  { id: "calendar", label: "自然年", aliases: ["公历年"] },
  { id: "fiscal", label: "财年", aliases: ["财政年度", "会计年度"] },
] as const;
const granularityLabels: Record<string, string> = {
  second: "秒", minute: "分钟", hour: "小时", day: "天", week: "周", month: "月", quarter: "季度", year: "年",
};

function cancelledResult(error: unknown): Cancelled {
  if (error instanceof QueryAborted) {
    return { ...cancelled, requestId: error.requestId, serverCancellation: error.serverCancellation };
  }
  return cancelled;
}

function clarify(field: AskField, options: Candidate[] = []): Clarification {
  const choices = options.map((candidate, index) => (index + 1) + ". " + candidate.label).join("\n");
  const message = choices ? "请选择" + fieldNames[field] + "，可回复编号或名称。\n" + choices : "请补充" + fieldNames[field] + "。";
  return { kind: "clarification", field, message, options };
}

function selectedOption(text: string, options: Candidate[]) {
  const answer = normalize(text).replace(/^(?:我选择|我选|选择|选|确认\s*(?:使用|用))\s*/u, "");
  const matched = options.filter(({ id, label, aliases }) => [id, label, ...(aliases ?? [])].map(normalize).includes(answer));
  if (matched.length === 1) return matched[0];
  return matched.length === 0 && /^[1-9]\d*$/.test(answer) ? options[Number(answer) - 1] : undefined;
}

function isNewQuestion(text: string) {
  return /(?:多少|什么|怎么|如何|[？?]$)|^(?:请|帮我)?(?:查询|查看|统计|计算)/u.test(text.trim());
}

function regionNames(value: DimensionValue) {
  return [value.id, value.label, ...value.aliases].map(normalize).filter(Boolean);
}

export function mentionsRegion(question: string, value: DimensionValue) {
  const words: string[] = question.match(/[a-z0-9_-]+/gu) ?? [];
  return regionNames(value).some((name) => /^[a-z0-9_-]+$/u.test(name) ? words.includes(name) : question.includes(name));
}

function requestKey(request: QueryPatch | SalesPlan | QueryState) {
  return JSON.stringify(request, (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)));
  });
}

export function turnLimit(cause: "tool_calls" | "token_budget" | "repeated_request",
  stage: FailureStage, message: string) {
  return { kind: "error" as const, code: "TURN_LIMIT" as const, stage, cause, retryable: false, message };
}

function rejectRepeatedRequest(active: Turn, key: string | undefined): ErrorResult | undefined {
  if (!key || key !== active.failedRequest) return;
  active.errors = 2;
  return turnLimit("repeated_request", "compile", "本轮重复提交了相同的无效查询条件。");
}

function mentionsCustomer(text: string, customer: string) {
  const prompt = normalize(text);
  const candidate = normalize(customer);
  if (!/^\d+$/.test(candidate)) return candidate.length > 0 && prompt.includes(candidate);
  return prompt === candidate || new RegExp("(?:客户|编号|id)\\s*(?:编号|id)?[：:\\s]*" + candidate + "(?!\\d)", "u").test(prompt);
}

function asError(error: unknown, requestId: string): ErrorResult {
  if (error instanceof QueryError) {
    const base = { kind: "error" as const, code: error.code, message: error.message, requestId, field: error.field };
    if (error.code === "TIME_LIMIT") return { ...base, stage: "session", cause: "turn_timeout", retryable: true };
    if (error.code === "QUERY_TIMEOUT") return { ...base, stage: "execute", cause: error.timeoutCause ?? "cube_timeout", retryable: true };
    return base;
  }
  return { kind: "error", code: "CUBE_UNAVAILABLE", message: "Cube 查询失败，请重试。", requestId };
}

function hasTimedOut(signal?: AbortSignal) {
  return signal?.aborted && signal.reason?.name === "TimeoutError";
}

export function createAnalytics({ catalog, accessTags, identity, now, data, lookupCatalog, lookupValues, lookupSemantic, hasProduct, onQuery }: Dependencies) {
  const timeDimension = catalog.dimensions.find(({ id }) => id === "order_date");
  const regions = catalog.dimensions.find(({ id }) => id === "region")?.values ?? [];
  const allowedRegions = identity && regions.filter(({ id }) => identity.regions.includes(id)).map(({ id }) => id);
  const effectiveTags = identity ? accessTags.filter((tag) => identity.accessTags.includes(tag)) : accessTags;
  const authorized = catalog.metrics.filter((metric) => canAccess(metric, effectiveTags)
    && (!identity || (allowedRegions?.length && metric.accessTags.includes("sales") && metric.allowedFilters.includes("region"))));
  let state: AnalyticsState = { schemaVersion: 1, catalogVersion: catalog.version };
  let turn: Turn = { text: "", requests: 0, errors: 0, startedAt: performance.now() };
  let executing = false;

  function authorizedRegion(id: string) {
    return !allowedRegions || allowedRegions.includes(id);
  }

  function getMetric(id: string) {
    const metric = findMetric(catalog, id, effectiveTags);
    if (!authorized.includes(metric)) throw new QueryError("FORBIDDEN", "当前身份无权查询此指标");
    return metric;
  }

  function requestOptions(requestId: string, signal: AbortSignal): RequestOptions {
    return { requestId, signal, ...(identity?.maskProductNames ? {maskProductNames:true} : {}), ...(allowedRegions ? { allowedRegions } : {}) };
  }

  function regionLabel(id?: string) {
    return id ? regions.find((region) => region.id === id)?.label : allowedRegions ? "授权区域" : undefined;
  }

  function parseTimeReply(text: string): DateRange | undefined {
    const value = normalize(text);
    const tryResolve = (input: TimeInput): DateRange | undefined => {
      try {
        return resolveRange(input, now(), catalog.timezone);
      } catch (error) {
        if (error instanceof QueryError) return undefined;
        throw error;
      }
    };
    const month = value.match(/^(\d{4})(?:-(\d{1,2})|\s*年\s*(\d{1,2})\s*月?)$/u);
    if (month) {
      const m = month[2] ?? month[3];
      return tryResolve({ month: month[1] + "-" + m.padStart(2, "0") });
    }
    const iso = value.match(
      /^(?:从|自)?\s*(\d{4}-\d{2}-\d{2})(?:\s*(?:到|至|~|—|–|——)\s*|\s+-\s+)(\d{4}-\d{2}-\d{2})\s*(?:(之前|前|不含(?:末日|结束日|当天)?|\(不含(?:末日|结束日|当天)?\))|(?:(?:含|包含)(?:末日|结束日|当天)?|\((?:含|包含)(?:末日|结束日|当天)?\)|期间))?$/u,
    );
    if (iso) {
      const [, start, end, exclusive] = iso;
      return tryResolve(exclusive ? { start, endExclusive: end } : { start, endInclusive: end });
    }
    const zh = value.match(
      /^(?:从|自)?\s*(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]\s*(?:到|至|~|—|–|——|-)\s*(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]\s*(?:(之前|前|不含(?:末日|结束日|当天)?|\(不含(?:末日|结束日|当天)?\))|(?:(?:含|包含)(?:末日|结束日|当天)?|\((?:含|包含)(?:末日|结束日|当天)?\)|期间))?$/u,
    );
    if (zh) {
      const [, startYear, startMonth, startDay, endYear, endMonth, endDay, exclusive] = zh;
      const start = startYear + "-" + startMonth.padStart(2, "0") + "-" + startDay.padStart(2, "0");
      const end = (endYear ?? startYear) + "-" + endMonth.padStart(2, "0") + "-" + endDay.padStart(2, "0");
      return tryResolve(exclusive ? { start, endExclusive: end } : { start, endInclusive: end });
    }
    return undefined;
  }

  function beginTurn(text: string) {
    turn = { text, requests: 0, errors: 0, startedAt: performance.now() };
    if (/^(取消|算了|停止|停止查询)$/u.test(normalize(text))) {
      state = { ...state, pending: undefined, repair: undefined };
      turn.cancelled = true;
      return;
    }
    if (/^新(?:的)?问题(?:[：:,，\s]|$)/u.test(normalize(text))) {
      state = { ...state, pending: undefined, repair: undefined };
      turn.explicitNew = true;
      return;
    }
    const pending = state.pending;
    turn.canReplaceDraft = Boolean(pending || state.repair) && isNewQuestion(text);
    if (!pending) {
      if (state.repair) {
        const { draft, field, originalQuestion, verifyScope } = state.repair;
        Object.assign(turn, { resumed: draft, confirmedMetric: draft.metric, repairField: field, originalQuestion, verifyScope });
      }
      return;
    }
    const { field, options } = pending.clarification;
    const discountAnswer = field === "metric" && /^(?:(?:查|看|用|选)\s*)?(?:扣完|扣除|减去)(?:了)?折扣(?:之后|以后|后)?(?:的)?$/u.test(normalize(text));
    const selected = selectedOption(text, options) ?? (discountAnswer ? options.find(({ id }) => id === "net_revenue") : undefined);
    if (selected && field !== "time") {
      if (pending.draft) {
        turn.resumed = field === "query" ? pending.draft : field === "product"
          ? { ...pending.draft, product: undefined, productId: selected.id }
          : { ...pending.draft, [field]: selected.id };
      }
      turn.confirmedMetric = field === "metric" ? selected.id : turn.resumed?.metric;
      turn.confirmedYearCalendar = pending.confirmedYearCalendar;
      if (field === "region") turn.confirmedRegion = selected.id;
      turn.originalQuestion = pending.originalQuestion;
      turn.verifyScope = field !== "query" && (pending.verifyScope || !pending.draft);
      state = { ...state, pending: undefined };
    } else if (field === "time" && pending.draft?.time && "year" in pending.draft.time
      && (selected?.id === "calendar" || selected?.id === "fiscal")) {
      turn.confirmedYearCalendar = selected.id;
      turn.resumed = { ...pending.draft, time: { year: pending.draft.time.year, basis: selected.id } };
      turn.confirmedMetric = pending.draft.metric;
      turn.originalQuestion = pending.originalQuestion;
      turn.verifyScope = pending.verifyScope;
      state = { ...state, pending: undefined };
    } else if (field === "product" && !options.length && pending.draft && !isNewQuestion(text)) {
      const term = text.trim();
      if (term && term.length <= 120) {
        const knownId = hasProduct?.(term);
        turn.resumed = { ...pending.draft, product: knownId ? undefined : term, productId: knownId ? term : undefined };
        turn.confirmedMetric = pending.draft.metric;
        turn.confirmedYearCalendar = pending.confirmedYearCalendar;
        turn.originalQuestion = pending.originalQuestion;
        turn.verifyScope = pending.verifyScope;
        state = { ...state, pending: undefined };
      }
    } else if (field === "time" && !options.length && pending.draft) {
      const time = parseTimeReply(text);
      if (time) {
        turn.resumed = { ...pending.draft, time };
        turn.confirmedMetric = turn.resumed.metric;
        turn.confirmedYearCalendar = pending.confirmedYearCalendar;
        turn.originalQuestion = pending.originalQuestion;
        turn.verifyScope = pending.verifyScope;
        state = { ...state, pending: undefined };
      }
    }
  }

  function metricChoices() {
    if (turn.confirmedMetric) return [];
    const mentioned = mentionedMetrics(turn.text, catalog.metrics);
    return mentioned.length ? mentioned : turn.searchChoices ?? [];
  }

  function needsMetricClarification() {
    const choices = metricChoices();
    return !state.pending && !turn.cancelled && !turn.plannedMetrics && choices.length > 1
      && !salesQuestionError(turn) && choices.every((metric) => authorized.includes(metric));
  }

  function deferMetricClarification() {
    if (!needsMetricClarification()) return;
    const clarification = clarify("metric", metricChoices().map(metricCandidate));
    state = { ...state, pending: { clarification, asks: 1, originalQuestion: turn.text } };
    return clarification;
  }

  function signalForTurn(signal: AbortSignal, active: Turn) {
    if (!regions.length) return signal;
    const remaining = Math.floor(salesTurnTimeoutMs - (performance.now() - active.startedAt));
    if (remaining <= 0) throw new QueryError("TIME_LIMIT", "本轮销售问数已达到 30 秒上限。");
    return AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
  }

  async function observeQuery<T extends AnalyticsTable | { id: string; label: string }[]>(
    scope: QueryReceipt["scope"], options: RequestOptions, execute: () => Promise<T>, step?: QueryReceipt["step"],
  ): Promise<T> {
    const started = performance.now();
    const receipt = () => ({ requestId: options.requestId, step, scope, durationMs: performance.now() - started });
    let result: T;
    try {
      result = await execute();
      options.signal.throwIfAborted();
    } catch (error) {
      if (!options.signal.aborted && error instanceof Error && error.name === "TimeoutError") {
        error = new QueryError("QUERY_TIMEOUT", "查询执行超时，请重试。");
      }
      const cancelled = options.signal.aborted || error instanceof QueryAborted;
      const timedOut = hasTimedOut(options.signal);
      const status = cancelled && !timedOut ? "cancelled" : "error";
      const errorCode = timedOut ? "TIME_LIMIT" : cancelled ? "CANCELLED" : asError(error, options.requestId).code;
      onQuery?.({ ...receipt(), status, errorCode });
      throw error;
    }
    onQuery?.({ ...receipt(), status: "result", rowCount: Array.isArray(result) ? result.length : result.rows.length });
    return result;
  }

  function unsupportedSalesMetric(text: string) {
    const quantity = /销量|销售件数|售出件数|销售数量|\bunits sold\b/iu;
    if (regions.length && quantity.test(text)
      && !mentionedMetrics(text, catalog.metrics).some((metric) => names(metric).some((name) => quantity.test(name)))) {
      return new QueryError("UNKNOWN_METRIC", "销售目录没有定义销量指标，无法按件数排名。");
    }
    const profit = /利润|\bprofit\b/iu;
    if (regions.length && profit.test(text)
      && !mentionedMetrics(text, catalog.metrics).some((metric) => names(metric).some((name) => profit.test(name)))) {
      return new QueryError("UNKNOWN_METRIC", "销售目录没有定义利润指标。请单独查询已定义的指标。");
    }
  }

  function explicitPlanRegions(question: string) {
    const scope = /^(?:请)?(?:先)?(?:只在|仅在|在|从)(.+?)(?:里|中)(?:先)?(?:找|选|比较)/u.exec(normalize(question))?.[1];
    if (!scope || /排除|剔除|不含|不包括|除外/u.test(question)) return [];
    const ids = scope.split(/和|与|、|及/u).map(label => regions.find(value => regionNames(value).includes(label))?.id);
    return ids.every((id): id is string => !!id) ? [...new Set(ids)] : [];
  }

  function salesQuestionError(active: Turn, fromPlan = false) {
    if (!regions.length) return;
    const question = normalize(active.originalQuestion ?? active.text);
    const [firstStepText, secondStepText] = question.split(/再(?:查|列|找|看|统计|给)|然后|接着|随后/u, 2);
    const referencesSubset = /[这那]\s*(?:些|几\s*个?|[一二两三四五六七八九十\d]+\s*个)\s*(?:地区|区域|大区)/u.test(firstStepText);
    const requestsRegionRanking = secondStepText !== undefined
      && /最低|最少|倒数第[一1]|最高|最多/u.test(firstStepText) && /地区|区域|大区/u.test(firstStepText);
    const namedScope = (fromPlan || requestsRegionRanking)
      && (active.confirmedRegion || regions.some((value) => mentionsRegion(question, value))
        || /只在|仅在|(?:只|仅)(?:看|比较)|限定|限于|排除|剔除|不含|不包括|除外|上面|刚才/u.test(firstStepText));
    if (referencesSubset || (namedScope && !(fromPlan && explicitPlanRegions(question).length))) {
      return new QueryError("PLAN_SCOPE_UNSUPPORTED", "请明确要比较的地区，例如“只在华东和华南里找销售额最低的区域”。当前不支持排除或指代范围。");
    }
    return unsupportedSalesMetric(question);
  }

  function resolveRegion(
    patch: QueryPatch, base: QueryState | undefined, fromPlan: boolean, structured: boolean,
  ): string | Clarification | undefined {
    const question = normalize(turn.originalQuestion ?? turn.text);
    const removalTarget = /^(?:请|帮我)?\s*(?:去掉|取消|清除)\s*(.+?)\s*(?:的)?(?:筛选|限制|条件)$/u.exec(question)?.[1];
    const namedRemoval = removalTarget && regions.find((value) => regionNames(value).includes(normalize(removalTarget)));
    const clearRegion = !fromPlan && !turn.confirmedRegion
      && (Boolean(namedRemoval) || /^(?:请|帮我)?(?:(?:改查|改成|改为|扩大到|查看|查询|只看|查|看)?(?:全国|全部(?:地区|区域)|所有(?:地区|区域))|(?:去掉|取消|清除)(?:区域|地区)(?:筛选|限制|条件)?)$/u.test(question));
    if (clearRegion) {
      if (namedRemoval && namedRemoval.id !== base?.region) {
        throw new QueryError("INVALID_INPUT", "当前查询没有使用该区域筛选。", "region");
      }
      return undefined;
    }
    const mentioned = fromPlan || turn.confirmedRegion ? [] : regions.filter((value) => mentionsRegion(question, value));
    const regionInput = fromPlan ? patch.region : turn.confirmedRegion ?? patch.region;
    const requested = regionInput ? regions.filter((value) => regionNames(value).includes(normalize(regionInput))) : [];
    const candidates = mentioned.length ? mentioned : requested;
    const visible = candidates.filter(({ id }) => authorizedRegion(id));
    const forbidden = () => new QueryError("FORBIDDEN", "当前身份无权查询该区域", "region");
    if (requested.some(({ id }) => !authorizedRegion(id)) || (candidates.length && !visible.length)) throw forbidden();
    if (candidates.length > 1) return clarify("region", visible);
    if (regionInput && !candidates.length) {
      throw new QueryError("INVALID_INPUT", "未找到该区域，请使用已开放的区域名称。", "region");
    }
    if (regionInput && !structured && !fromPlan && !turn.resumed && !turn.confirmedRegion && !mentioned.length) {
      throw new QueryError("INVALID_INPUT", "请根据用户提供的区域名称确定筛选。", "region");
    }
    const region = visible[0]?.id ?? base?.region;
    if (region && !authorizedRegion(region)) throw forbidden();
    return region;
  }

  async function prepare(patch: QueryPatch, options: RequestOptions, fromPlan = false, structured = false, stepMetric?: string): Promise<
    { state: QueryState; metric: Metric } | (Clarification & { resolvedMetric?: string })
  > {
    const base = patch.mode === "followup" ? state.last : undefined;
    if (patch.mode === "followup" && !base) throw new QueryError("INVALID_INPUT", "当前分支还没有可追问的成功查询");
    const unsupported = salesQuestionError(turn, fromPlan);
    if (unsupported) throw unsupported;
    const mentioned = stepMetric ? [] : metricChoices();
    if (mentioned.some((metric) => !authorized.includes(metric))) {
      throw new QueryError("FORBIDDEN", "当前身份无权查询此指标");
    }
    if (mentioned.length > 1) return clarify("metric", mentioned.map(metricCandidate));
    const requested = patch.metric && normalize(patch.metric);
    const requestedMetrics = requested ? catalog.metrics.filter((metric) => names(metric).includes(requested)) : [];
    if (!turn.confirmedMetric && !mentioned.length && requestedMetrics.length > 1) {
      const choices = requestedMetrics.filter((metric) => authorized.includes(metric));
      if (choices.length !== requestedMetrics.length) throw new QueryError("FORBIDDEN", "当前身份无权查询此口径");
      return clarify("metric", choices.map(metricCandidate));
    }
    const metricId = stepMetric ?? turn.confirmedMetric ?? mentioned[0]?.id ?? requestedMetrics[0]?.id ?? requested ?? base?.metric;
    if (!metricId) {
      if (!authorized.length) throw new QueryError("FORBIDDEN", "当前身份没有可用指标");
      return clarify("metric", authorized.map(metricCandidate));
    }
    const metric = getMetric(metricId);
    const scopedRegion = allowedRegions ? resolveRegion(patch, base, fromPlan, structured) : undefined;
    const clearTimeGroup = patch.granularity === null || (patch.granularity === undefined && patch.groupBy && !patch.groupBy.includes("order_date"));
    const granularity = clearTimeGroup ? undefined : patch.granularity ?? base?.granularity;
    const groupBy = [...new Set(patch.groupBy ?? base?.groupBy ?? [])].filter((id) => !clearTimeGroup || id !== "order_date");
    if (granularity && !groupBy.includes("order_date")) groupBy.push("order_date");
    if (groupBy.some((id) => !metric.allowedGroupBy.includes(id))) {
      throw new QueryError("INVALID_INPUT", "groupBy 可用值：" + metric.allowedGroupBy.join("、"), "groupBy");
    }
    if (groupBy.includes("order_date")) {
      const allowed = timeDimension?.granularities ?? [];
      if (!granularity && allowed.length) {
        const choices = allowed.map((id) => {
          const unit = granularityLabels[id] ?? id;
          return { id, label: "按" + unit, aliases: [unit, ...(id === "day" ? ["日", "按日"] : [])] };
        });
        return { ...clarify("granularity", choices), resolvedMetric: metric.id };
      }
      if (!granularity || !allowed.includes(granularity)) {
        throw new QueryError("INVALID_INPUT", "按下单时间分组需选择粒度：" + allowed.join("、"), "granularity");
      }
    }
    let timeInput = patch.time;
    if (timeInput && "year" in timeInput) {
      const calendars = metric.yearCalendars ?? ["calendar"];
      const question = normalize(turn.originalQuestion ?? turn.text);
      const namesFiscal = /财年|财政年度|会计年度/u.test(question);
      const namesCalendar = /自然年|公历年/u.test(question);
      const namedBasis = namesFiscal === namesCalendar ? undefined : namesFiscal ? "fiscal" : "calendar";
      const basis = turn.confirmedYearCalendar ?? namedBasis ?? (structured ? timeInput.basis : undefined);
      if (!basis && calendars.length > 1) return { ...clarify("time", yearChoices.map(({ id, label, aliases }) => ({ id, label, aliases: [...aliases] }))), resolvedMetric: metric.id };
      const resolvedBasis = basis ?? (turn.text ? calendars[0] : timeInput.basis ?? calendars[0]);
      if (!calendars.includes(resolvedBasis)) {
        throw new QueryError("INVALID_INPUT", resolvedBasis === "fiscal" ? "此指标未配置财年，请提供具体起止日期。" : "此指标不支持自然年，请提供具体起止日期。", "time");
      }
      timeInput = { ...timeInput, basis: resolvedBasis };
    }
    const time = timeInput === null ? undefined
      : timeInput ? resolveRange(timeInput, now(), catalog.timezone, metric.fiscalYearStartMonth) : base?.time;
    if (time && !metric.allowedFilters.includes("order_date")) {
      throw new QueryError("INVALID_INPUT", "此指标不支持下单时间筛选", "time");
    }
    if (!time && metric.requiredFilters.includes("order_date")) return { ...clarify("time"), resolvedMetric: metric.id };
    if (regions.length && time && Date.parse(time.endExclusive) - Date.parse(time.start) > maxSalesDays * 86400000) {
      throw new QueryError("INVALID_INPUT", "销售查询的时间范围最多 " + maxSalesDays + " 天。", "time");
    }
    const region = allowedRegions ? scopedRegion : resolveRegion(patch, base, fromPlan, structured);
    if (typeof region === "object") return { ...region, resolvedMetric: metric.id };
    if (region && (!metric.allowedFilters.includes("region") || !regions.some(({ id }) => id === region))) {
      throw new QueryError("INVALID_INPUT", "此指标或目录未开放该区域筛选。", "region");
    }
    let productId = patch.productId === null ? undefined : patch.productId ?? base?.productId;
    if (patch.product !== undefined || productId !== undefined) {
      if (!metric.allowedFilters.includes("product")) throw new QueryError("INVALID_INPUT", "此指标不支持商品筛选", "productId");
      if (productId !== undefined && (typeof productId !== "string" || !productId.trim() || productId !== productId.trim() || productId.length > 120)) {
        throw new QueryError("INVALID_INPUT", "请提供有效的商品 ID", "productId");
      }
    }
    if (patch.product !== undefined) {
      if (identity?.maskProductNames) throw new QueryError("FORBIDDEN", "商品名称受限，请使用商品 ID");
      const term = normalize(patch.product);
      if (!term || term.length > 120 || patch.productId !== undefined
        || ![turn.text, turn.originalQuestion].some((question) => question && normalize(question).includes(term))) {
        throw new QueryError("INVALID_INPUT", "请提交用户原话中的商品名称，或仅提交已确认的商品 ID。", "product");
      }
      const result = lookupCatalog ? await lookupCatalog(term, "product", metric.id, options.signal) : undefined;
      if (result?.kind === "error") throw new QueryError("CUBE_UNAVAILABLE", result.message, "product");
      options.signal.throwIfAborted();
      if (result?.kind === "cancelled") throw new QueryError("CUBE_UNAVAILABLE", result.message, "product");
      if (!result && !lookupValues) throw new QueryError("CUBE_UNAVAILABLE", "商品名称检索暂不可用，请提供商品 ID。", "product");
      const matches = result?.candidates ?? await lookupValues!("product", term, undefined, options.signal);
      const candidates = matches.flatMap((item) => "label" in item ? [item] : []);
      if (candidates.length !== 1) {
        const choices = candidates.map((item) => ({ ...item, label: item.label + "（" + item.id + "）" }));
        return { ...clarify("product", choices), resolvedMetric: metric.id };
      }
      productId = candidates[0].id;
    }
    if (productId && hasProduct && !hasProduct(productId)) {
      throw new QueryError("INVALID_INPUT", "此商品已不在当前目录，请重新选择商品。", "product");
    }
    const attributes: Pick<QueryState, "brand" | "category"> = {};
    for (const key of ["brand", "category"] as const) {
      const input = patch[key] === undefined ? base?.[key] : patch[key];
      if (input == null) continue;
      if (!metric.allowedFilters.includes(key)) throw new QueryError("INVALID_INPUT", "此指标不支持该商品属性。");
      const dimension = catalog.dimensions.find(d => d.id === key);
      const hits = dimension?.values?.filter(v => regionNames(v).includes(normalize(input))) ?? [];
      if (hits.length !== 1) throw new QueryError("INVALID_INPUT", "请使用目录中的唯一品牌或品类。");
      attributes[key] = hits[0].id;
    }
    const limit = patch.limit ?? base?.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > maxRows) {
      throw new QueryError("INVALID_INPUT", "limit 需为 1 到 " + maxRows + " 的整数", "limit");
    }
    const defaultSort = regions.length && groupBy.length === 1 && groupBy[0] === "region"
      ? { field: "region", direction: "asc" as const } : undefined;
    const sort = patch.sort === null ? undefined : patch.sort ?? base?.sort ?? defaultSort;
    if (sort && ![metric.id, ...groupBy].includes(sort.field)) {
      throw new QueryError("INVALID_INPUT", "sort.field 可用值：" + [metric.id, ...groupBy].join("、"), "sort");
    }
    let customerId = patch.customer === null ? undefined : base?.customer;
    if ((customerId || patch.customer) && !metric.allowedFilters.includes("customer")) {
      throw new QueryError("INVALID_INPUT", "此指标不支持客户筛选", "customer");
    }
    if (patch.customer) {
      const term = patch.customer.trim();
      const lookupOptions = { ...options, requestId: randomUUID() };
      const candidates = await observeQuery({ customer: term }, lookupOptions, () => data.lookupCustomers(term, lookupOptions));
      if (candidates.length > 1) return { ...clarify("customer", candidates), resolvedMetric: metric.id };
      if (!candidates.length) throw new QueryError("INVALID_INPUT", "未找到该客户，请核对名称或客户 ID", "customer");
      customerId = candidates[0].id;
    }
    if (!customerId && metric.requiredFilters.includes("customer")) {
      throw new QueryError("INVALID_INPUT", "此指标需要提供客户名称或 ID", "customer");
    }
    return { metric, state: { metric: metric.id, groupBy, customer: customerId, ...(region ? { region } : {}),
      ...attributes, ...(productId ? { productId } : {}), time, granularity, sort, limit } };
  }

  function retainValidated() {
    if (turn.validated) state = { ...state, last: turn.validated, repair: undefined };
  }

  async function run(
    patch: QueryPatch, signal = new AbortController().signal,
    { askField, requestId = randomUUID(), planId, regionIds, structured = false, onValidated }: {
      askField?: AskField; requestId?: string; planId?: string; regionIds?: readonly string[]; structured?: boolean;
      onValidated?: (state: QueryState, question: string) => Promise<boolean>;
    } = {},
  ):
    Promise<Result | ErrorResult | Cancelled | Clarification> {
    const active = turn;
    if (signal.aborted || active.cancelled) return cancelled;
    if (identity?.isActive?.() === false) return asError(new QueryError("FORBIDDEN", "当前授权已失效"), requestId);
    // A new tool mode alone cannot override a pending user confirmation.
    if ((state.pending || state.repair) && active.canReplaceDraft && patch.mode === "new") {
      state = { ...state, pending: undefined, repair: undefined };
      Object.assign(active, { resumed: undefined, confirmedMetric: undefined, confirmedRegion: undefined,
        originalQuestion: undefined, verifyScope: undefined, repairField: undefined });
      active.canReplaceDraft = false;
      active.requests = 0;
    }
    if (state.pending) {
      if (state.pending.asks >= 2 && active.requests === 0) {
        state = { ...state, pending: undefined };
        active.cancelled = true;
        return { kind: "cancelled", message: "未确认查询条件，本题已结束。请重新提出查询。" };
      }
      if (active.requests === 0) state.pending = { ...state.pending, asks: state.pending.asks + 1 };
      active.requests++;
      return state.pending.clarification;
    }
    if (executing || active.requests >= 1 || active.errors >= 2) {
      if (!executing) retainValidated();
      return turnLimit("tool_calls", "compile", "本轮查询已执行或达到纠错上限，请开启下一轮。");
    }
    const repairField = active.repairField;
    const correction = repairField && patch[repairField] !== undefined ? { [repairField]: patch[repairField] } : {};
    const draft: QueryPatch = active.resumed
      ? { ...active.resumed, ...correction }
      : { ...patch, ...(active.explicitNew ? { mode: "new" } : {}), ...(active.confirmedMetric ? { metric: active.confirmedMetric } : {}) };
    const draftKey = regions.length ? requestKey(draft) : undefined;
    const repeated = rejectRepeatedRequest(active, draftKey);
    if (repeated) {
      retainValidated();
      return repeated;
    }
    let querySignal: AbortSignal | undefined;
    executing = true;
    try {
      querySignal = signalForTurn(signal, active);
      const options: RequestOptions = { ...requestOptions(requestId, querySignal), ...(planId ? { planId } : {}) };
      const checkCustomer = !active.resumed || "customer" in correction;
      if (draft.customer && checkCustomer && !mentionsCustomer(active.text, draft.customer)
          && !mentionsCustomer(active.originalQuestion ?? "", draft.customer)) {
        throw new QueryError("INVALID_INPUT", "请使用用户实际提供的客户名称或编号。同名客户需由用户选择。", "customer");
      }
      const prepared = await prepare(draft, options, false, structured);
      if (signal.aborted || turn !== active) return cancelled;
      querySignal.throwIfAborted();
      if ("kind" in prepared) {
        const { resolvedMetric, ...clarification } = prepared;
        const nextDraft = resolvedMetric ? { ...draft, metric: resolvedMetric } : draft;
        state = { ...state, repair: undefined, pending: {
          draft: nextDraft, clarification, asks: 1, originalQuestion: active.originalQuestion ?? active.text, verifyScope: active.verifyScope,
          confirmedYearCalendar: active.confirmedYearCalendar,
        } };
        active.requests++;
        return clarification;
      }
      if (askField) {
        active.errors++;
        return { kind: "error", code: "NO_CLARIFICATION", message: "没有需要确认的候选，可调用 cube_query。" };
      }
      const { metric, state: queryState } = prepared;
      if (regionIds?.length) {
        if (!metric.allowedFilters.includes("region")) throw new QueryError("INVALID_INPUT", "此指标未开放区域筛选", "region");
        if (regionIds.some(id => !authorizedRegion(id) || !regions.some(r => r.id === id))) {
          throw new QueryError("FORBIDDEN", "当前身份无权查询该区域", "region");
        }
        queryState.regionIds = [...new Set(regionIds)];
      }
      if (active.verifyScope) {
        const { time, customer, region, groupBy, granularity, sort, limit } = queryState;
        const dimensions = groupBy.map((id) => catalog.dimensions.find((dimension) => dimension.id === id)?.title ?? id);
        const clarification: Clarification = {
          kind: "clarification", field: "query", options: [{ id: "confirm", label: "确认执行", aliases: ["确认"] }],
          scope: queryState,
          message: [
            "请核对从原问题恢复的查询范围，回复「确认执行」继续。",
            "原问题 " + (active.originalQuestion ?? active.text),
            "指标 " + metric.aliases[0],
            "时间 " + (time ? time.start + " 至 " + time.endExclusive + " 前" : "全部时间"),
            "分组 " + (dimensions.join("、") || "汇总") + (granularity ? "（" + granularity + "）" : ""),
            "客户 " + (customer ?? "全部"),
            ...(region || allowedRegions ? ["区域 " + (regionLabel(region) ?? region)] : []),
            ...(queryState.brand ? ["品牌 "+queryState.brand] : []),
            ...(queryState.category ? ["品类 "+queryState.category] : []),
            ...(metric.allowedFilters.includes("product") ? ["商品 " + (queryState.productId ?? "全部商品")] : []),
            ...(sort ? ["排序 " + sort.field + " " + sort.direction] : []),
            "最多 " + limit + " 行",
          ].join("\n"),
        };
        state = { ...state, repair: undefined, pending: {
          draft: { ...queryState, mode: "new" }, clarification, asks: 1, originalQuestion: active.originalQuestion,
        } };
        active.requests++;
        return clarification;
      }
      if (active.examplePreview && active.examplePreview !== requestKey(queryState)) {
        throw new QueryError("INVALID_INPUT", "请按已校验的查询范围执行。");
      }
      active.validated = queryState;
      if (onValidated && !active.examplePreview && await onValidated(queryState, active.originalQuestion ?? active.text)) {
        querySignal.throwIfAborted();
        active.examplePreview = requestKey(queryState);
        return { kind: "error", code: "QUERY_PREVIEW", message: "查询条件已通过校验。参考随后的示例，使用同一组条件再次调用 cube_query 执行。" };
      }
      active.requests++;
      querySignal.throwIfAborted();
      const table = await observeQuery(queryState, options, () => data.execute(queryState, options));
      if (signal.aborted || turn !== active) return cancelled;
      querySignal.throwIfAborted();
      state = { ...state, last: queryState, repair: undefined };
      return {
        ...table, kind: "result", requestId, catalogVersion: catalog.version, state: queryState,
        metric: { id: metric.id, title: metric.aliases[0], definition: metric.definition, unit: metric.unit },
        timezone: catalog.timezone,
        regionLabel: regionLabel(queryState.region),
        ...(metric.allowedFilters.includes("product") ? { productLabel: queryState.productId ?? "全部商品" } : {}),
      };
    } catch (error) {
      if (signal.aborted || turn !== active) return cancelledResult(error);
      if (hasTimedOut(querySignal)) {
        return asError(new QueryError("TIME_LIMIT", "本轮销售问数已达到 30 秒上限。"), requestId);
      }
      if (error instanceof QueryError && error.code === "INVALID_INPUT") active.failedRequest = draftKey;
      if (error instanceof QueryError && error.field && (active.resumed || active.verifyScope)) {
        active.resumed = draft;
        active.repairField = error.field;
        state = { ...state, repair: { draft, field: error.field, originalQuestion: active.originalQuestion, verifyScope: active.verifyScope } };
      }
      active.errors++;
      return asError(error, requestId);
    } finally {
      executing = false;
    }
  }

  async function runPlan(plan: SalesPlan, signal = new AbortController().signal): Promise<Result | ErrorResult | Cancelled> {
    const active = turn;
    if (signal.aborted || active.cancelled) return cancelled;
    if (identity?.isActive?.() === false) return asError(new QueryError("FORBIDDEN", "当前授权已失效"), randomUUID());
    if (state.pending || state.repair) {
      return { kind: "error", code: "CLARIFICATION_REQUIRED", message: "请先处理上一题的待确认条件，或明确提出新问题。" };
    }
    if (executing || active.requests || active.errors >= 2) {
      if (!executing) retainValidated();
      return turnLimit("tool_calls", "compile", "本轮已经执行查询，请开启下一轮。");
    }
    const planKey = requestKey(plan);
    const repeated = rejectRepeatedRequest(active, planKey);
    if (repeated) {
      retainValidated();
      return repeated;
    }
    const planId = randomUUID();
    let requestId = randomUUID();
    const steps: PlanStep[] = [];
    let deadline: AbortSignal | undefined;
    executing = true;
    try {
      if (plan.kind === "subquestions" && regions.length) {
        deadline = signalForTurn(signal, active);
        const scope = explicitPlanRegions(active.originalQuestion ?? active.text);
        const bad = (message: string) => new QueryError("INVALID_INPUT", message);
        if (!plan.time || !Array.isArray(plan.steps) || plan.steps.length < 2 || plan.steps.length > 3
            || Object.keys(plan).some(k => !["kind","steps","time"].includes(k))) throw bad("计划需要时间和 2 至 3 个子问题。");
        if (scope.some(id => !authorizedRegion(id))) throw new QueryError("FORBIDDEN", "无权查询该区域");
        const ids = new Set<string>();
        const filters = new Set<string>();
        if (plan.steps.some(step => !step || typeof step !== "object" || typeof step.metric !== "string")) throw bad("子问题参数不合法。");
        const planned = new Set(plan.steps.map(step => step.metric));
        const prompt = active.originalQuestion ?? active.text;
        // A single ambiguous alias ("收入") must not authorize two invented metrics.
        if (planned.size > 1) {
          for (const id of planned) {
            const metric = getMetric(id);
            const explicit = names(metric).some(name => normalize(prompt).includes(name)
              && catalog.metrics.filter(other => names(other).includes(name)).length === 1);
            if (!explicit) throw new QueryError("CLARIFICATION_REQUIRED","请分别确认每一步的指标口径。");
          }
        }
        const named = mentionedMetrics(prompt,catalog.metrics);
        if (named.some(m => !authorized.includes(m))) throw new QueryError("FORBIDDEN", "无权查询该指标");
        if ((turn.confirmedMetric && (planned.size !== 1 || !planned.has(turn.confirmedMetric)))
            || named.some(m => !planned.has(m.id)) || (named.length && [...planned].some(id => !named.some(m => m.id === id)))) {
          throw new QueryError("CLARIFICATION_REQUIRED", "请分别明确各步指标。");
        }
        // Validate the complete chain before opening a database request.
        const prepared: {state: QueryState; metric: Metric}[] = [];
        for (const [i, step] of plan.steps.entries()) {
          const last = i === plan.steps.length - 1;
          if (typeof step.id !== "string" || !/^[a-z][a-z0-9_]{0,23}$/.test(step.id) || ids.has(step.id)
              || step.dependsOn !== plan.steps[i-1]?.id || typeof step.metric !== "string"
              || Object.keys(step).some(k => !["id","metric","groupBy","direction","limit","granularity","dependsOn"].includes(k))
              || !["region","product","order_date","total"].includes(step.groupBy)
              || (!last && (!["region","product"].includes(step.groupBy) || !step.direction || (step.limit ?? 1) !== 1))
              || (step.direction !== undefined && !["asc","desc"].includes(step.direction))
              || (step.groupBy === "order_date") !== !!step.granularity || filters.has(step.groupBy)) {
            throw bad("步骤编号、依赖、分组或排序不合法。");
          }
          ids.add(step.id);
          const query = await prepare({
            mode: "new", metric: step.metric, time: plan.time,
            groupBy: step.groupBy === "total" ? [] : [step.groupBy], granularity: step.granularity,
            sort: step.direction ? {field: step.metric, direction:step.direction} : undefined,
            limit: last ? step.limit ?? 20 : 2,
          }, requestOptions(requestId, deadline), true, false, step.metric);
          if ("kind" in query) throw new QueryError("CLARIFICATION_REQUIRED", "请先明确时间、口径或时间粒度。");
          if ([...filters, ...(scope.length ? ["region"] : [])].some(k => !query.metric.allowedFilters.includes(k))) throw bad("指标不支持所需的依赖筛选。");
          if (scope.length && plan.steps[0].groupBy !== "region") throw bad("指定区域范围时须先按区域筛选。");
          if (i > 0 && JSON.stringify(query.state.time) !== JSON.stringify(prepared[0].state.time)) {
            throw new QueryError("CLARIFICATION_REQUIRED", "各指标时间口径不一致，请提供具体日期。");
          }
          filters.add(step.groupBy);
          prepared.push(query);
        }
        active.plannedMetrics = true;
        let region: string | undefined, productId: string | undefined;
        for (const [i, step] of plan.steps.entries()) {
          deadline.throwIfAborted();
          if (turn !== active || active.cancelled) return cancelled;
          const {state: current} = prepared[i];
          const metric = getMetric(step.metric);
          if (identity?.isActive?.() === false
              || !canAccess(metric, identity ? accessTags.filter(t => identity.accessTags.includes(t)) : accessTags)
              || (identity && allowedRegions?.some(id => !identity.regions.includes(id)))) {
            throw new QueryError("FORBIDDEN", "查询过程中权限变化，请重新查询。");
          }
          if (region) current.region = region;
          else if (scope.length) current.regionIds = scope;
          if (productId) current.productId = productId;
          requestId = randomUUID();
          const id = `sq_${step.id}` as const;
          const opts = { ...requestOptions(requestId, deadline), planId };
          active.requests++;
          const table = await observeQuery(current, opts, () => data.execute(current, opts), id);
          deadline.throwIfAborted();
          if (turn !== active || active.cancelled) return cancelled;
          const parent = steps.at(-1)?.id;
          steps.push({ id, requestId, state: current, rows: table.rows, query: table.query, ...(parent ? {dependsOn: parent} : {}) });
          if (i === plan.steps.length - 1) {
            state = { ...state, last: current, repair: undefined };
            return { ...table, kind:"result", requestId, catalogVersion:catalog.version, state:current, steps,
              metric:{id:metric.id,title:metric.aliases[0],definition:metric.definition,unit:metric.unit},timezone:catalog.timezone,
              ...(region ? {regionLabel:regionLabel(region)} : {}), ...(productId ? {productLabel:productId} : {}) };
          }
          const [row, next] = table.rows;
          const value = row?.[metric.id], key = row?.[step.groupBy + ".id"];
          if (typeof key !== "string" || !key.trim() || key.length > 120 || value == null || !Number.isFinite(Number(value))) {
            throw new QueryError("NO_REGION_RESULT", "没有可供下一步引用的有效结果，查询已停止。");
          }
          if (next && next[metric.id] != null && Number(next[metric.id]) === Number(value)) {
            throw new QueryError("CLARIFICATION_REQUIRED", "第一名并列，请明确选择后再查询。");
          }
          if (step.groupBy === "region") {
            if (!authorizedRegion(key) || !regions.some(r => r.id === key) || (scope.length && !scope.includes(key))) {
              throw new QueryError("FORBIDDEN", "区域超出查询范围。");
            }
            region = key;
          } else {
            if (hasProduct && !hasProduct(key)) throw bad("商品不在目录中。");
            productId = key;
          }
        }
        throw bad("计划没有产生结果。");
      }
      if (!regions.length || (plan.kind !== "lowest_region_products" && plan.kind !== "region_products")) {
        throw new QueryError("INVALID_INPUT", "仅销售目录支持先选区域再查商品排名。");
      }
      // Both tool variants compile to the same bounded dependency. Never accept a model-supplied region ID.
      const regionOrder = plan.kind === "region_products" ? plan.selectRegion?.direction : "asc";
      const productOrder = plan.kind === "region_products" ? plan.rankProducts?.direction : "desc";
      if ((plan.kind === "region_products" && plan.rankProducts?.regionFrom !== "selectRegion.id")
          || ![regionOrder, productOrder].every(order => order === "asc" || order === "desc")) {
        throw new QueryError("INVALID_INPUT", "区域依赖或排序方向无效。");
      }
      const regionStep = regionOrder === "asc" ? "lowest_region" : "top_region";
      if (!Number.isInteger(plan.limit) || plan.limit < 1 || plan.limit > maxRows) {
        throw new QueryError("INVALID_INPUT", "计划的 limit 超出允许范围。", "limit");
      }
      deadline = signalForTurn(signal, active);
      const scope = explicitPlanRegions(active.originalQuestion ?? active.text);
      if (scope.some(id => !authorizedRegion(id))) throw new QueryError("FORBIDDEN", "当前身份无权查询该区域");
      const first = await prepare({
        mode: "new", metric: plan.metric, time: plan.time, groupBy: ["region"],
        sort: { field: plan.metric, direction: regionOrder }, limit: 1,
      }, requestOptions(requestId, deadline), true);
      if ("kind" in first) throw new QueryError("CLARIFICATION_REQUIRED", "请明确指标和时间后再提出两步查询。");
      deadline.throwIfAborted();
      active.requests++;
      if (scope.length) {
        if (!first.metric.allowedFilters.includes("region")) throw new QueryError("INVALID_INPUT", "此指标未开放区域筛选");
        first.state.regionIds = scope;
      }
      const firstOptions = { ...requestOptions(requestId, deadline), planId };
      const selected = await observeQuery(first.state, firstOptions, () => data.execute(first.state, firstOptions), regionStep);
      deadline.throwIfAborted();
      if (turn !== active) return cancelled;
      steps.push({ id: regionStep, requestId, state: first.state, rows: selected.rows, query: selected.query });
      const region = selected.rows[0]?.["region.id"];
      if (typeof region !== "string" || (scope.length > 0 && !scope.includes(region)) || !authorizedRegion(region) || !regions.some(({ id }) => id === region)) {
        throw new QueryError("NO_REGION_RESULT", "第一步没有得到有效区域，商品排名已停止。");
      }

      requestId = randomUUID();
      if (identity?.isActive?.() === false) throw new QueryError("FORBIDDEN", "当前授权已失效");
      const second = await prepare({
        mode: "new", metric: first.state.metric, time: first.state.time, groupBy: ["product"], region,
        sort: { field: first.state.metric, direction: productOrder }, limit: plan.limit,
      }, requestOptions(requestId, deadline), true);
      if ("kind" in second) throw new QueryError("CLARIFICATION_REQUIRED", "商品排名仍缺少必填条件。");
      deadline.throwIfAborted();
      active.validated = second.state;
      const secondOptions = { ...requestOptions(requestId, deadline), planId };
      const table = await observeQuery(second.state, secondOptions, () => data.execute(second.state, secondOptions), "product_ranking");
      deadline.throwIfAborted();
      if (turn !== active) return cancelled;
      steps.push({ id: "product_ranking", dependsOn: regionStep, requestId, state: second.state, rows: table.rows, query: table.query });
      const { metric } = second;
      state = { ...state, last: second.state, repair: undefined };
      return {
        ...table, kind: "result", requestId, catalogVersion: catalog.version, state: second.state, steps,
        metric: { id: metric.id, title: metric.aliases[0], definition: metric.definition, unit: metric.unit }, timezone: catalog.timezone,
        regionLabel: regionLabel(region),
        ...(metric.allowedFilters.includes("product") ? { productLabel: "全部商品" } : {}),
      };
    } catch (error) {
      if (signal.aborted || turn !== active) return cancelledResult(error);
      if (error instanceof QueryError && error.code === "INVALID_INPUT") active.failedRequest = planKey;
      active.errors++;
      if (hasTimedOut(deadline)) {
        return asError(new QueryError("TIME_LIMIT", "多步查询已达到 30 秒总时限。"), requestId);
      }
      return asError(error, requestId);
    } finally {
      executing = false;
    }
  }

  return {
    beginTurn,
    retainValidated,
    needsMetricClarification,
    deferMetricClarification,
    getExampleContext() {
      if (state.pending || turn.cancelled || salesQuestionError(turn)) return undefined;
      const choices = metricChoices();
      const metric = turn.confirmedMetric ?? (choices.length === 1 ? choices[0].id : undefined);
      return metric && authorized.some(({ id }) => id === metric)
        ? { metric, question: turn.originalQuestion ?? turn.text }
        : undefined;
    },
    getState: () => structuredClone(state),
    restore(saved?: AnalyticsState) {
      turn = { text: "", requests: 0, errors: 0, startedAt: performance.now() };
      state = saved?.schemaVersion === 1
        ? { ...structuredClone(saved), catalogVersion: catalog.version, ...(saved.catalogVersion === catalog.version ? {} : { pending: undefined, repair: undefined }) }
        : { schemaVersion: 1, catalogVersion: catalog.version };
      if (identity?.maskProductNames) {
        if (state.pending && (state.pending.clarification.field === "product" || state.pending.draft?.product !== undefined)) {
          state.pending = undefined;
        }
        if (state.repair && state.repair.draft.product !== undefined) {
          state.repair = undefined;
        }
      }
      const pending = state.pending;
      if (allowedRegions && pending) {
        const { field, options, scope } = pending.clarification;
        const region = scope?.region ?? pending.draft?.region;
        const metric = scope?.metric ?? pending.draft?.metric;
        if ((region && !regions.some((value) => authorizedRegion(value.id) && regionNames(value).includes(normalize(region))))
          || (metric && !authorized.some(({ id }) => id === metric))
          || (field === "region" && options.some(({ id }) => !authorizedRegion(id)))
          || (field === "metric" && options.some((option) => !authorized.some(({ id }) => id === option.id)))
          || field === "customer") state.pending = undefined;
      }
    },
    async search(
      term: string, kind: "metric" | "dimension" | "customer" | "region" | "product" | "brand" | "category", metricId?: string, signal = new AbortController().signal,
    ): ReturnType<CatalogLookup> {
      if (signal.aborted) return cancelled;
      if (identity?.isActive?.() === false) return { kind: "error", code: "FORBIDDEN", message: "当前授权已失效" };
      if (kind === "product" && identity?.maskProductNames) return {kind:"error",code:"FORBIDDEN",message:"商品名称受限，请使用商品 ID"};
      const text = normalize(term);
      const unsupported = salesQuestionError(turn) ?? (kind === "metric" ? unsupportedSalesMetric(text) : undefined);
      if (unsupported) return { kind: "error", code: unsupported.code, message: unsupported.message };
      if (kind === "metric") {
        if (lookupCatalog) {
          const active = turn;
          const result = await lookupCatalog(term, kind, undefined, signal);
          if (turn !== active || active.cancelled || signal.aborted) return cancelled;
          if (result.kind === "candidates" && !active.searchChoices) {
            active.searchChoices = authorized.filter(({ id }) => result.candidates.some((candidate) => candidate.id === id));
          }
          return result;
        }
        const exact = authorized.filter((metric) => names(metric).includes(text));
        let metrics = exact.length ? exact : authorized.filter((metric) => names(metric).some((name) => name.includes(text)));
        if (!metrics.length && text && lookupSemantic) {
          try {
            const hits = await lookupSemantic("metric", term, authorized.map(({ id }) => id), signal);
            const eligible = hits.filter(({ id, score }) => score >= 0.35 && authorized.some(metric => metric.id === id));
            const best = Math.max(...eligible.map(({ score }) => score));
            metrics = eligible.filter(({ score }) => best - score <= 0.05)
              .flatMap(({ id }) => authorized.filter(metric => metric.id === id));
          } catch {
            if (signal.aborted) return cancelled;
            return { kind: "error", code: "CUBE_UNAVAILABLE", message: "指标语义检索暂不可用，请尝试指标全称。" };
          }
          if (signal.aborted) return cancelled;
        }
        if (metrics.length > 1 && !turn.searchChoices) turn.searchChoices = metrics;
        return { kind: "candidates", ambiguous: metrics.length > 1, candidates: metrics.slice(0, 8).map(metricCandidate) };
      }
      const requestId = randomUUID();
      try {
        if (!metricId) throw new QueryError("INVALID_INPUT", "请先确定指标");
        const metric = getMetric(metricId);
        if (kind === "brand" || kind === "category") {
          if (!metric.allowedFilters.includes(kind)) throw new QueryError("FORBIDDEN","此指标不允许筛选该维度");
          const values = catalog.dimensions.find(d => d.id === kind)?.values ?? [];
          const candidates = lookupValues && text ? await lookupValues(kind, term, values.map(v => v.id), signal)
            : values.filter(v => regionNames(v).some(name => name.includes(text))).slice(0,8);
          return signal.aborted ? cancelled : {kind:"candidates", ambiguous:candidates.length>1, candidates};
        }
        if (lookupCatalog && kind !== "customer") return await lookupCatalog(term, kind, metric.id, signal);
        if ((kind === "product" || kind === "region") && lookupValues) {
          if (!metric.allowedFilters.includes(kind)) throw new QueryError("FORBIDDEN", "此指标不允许筛选该维度");
          const candidates = await lookupValues(kind, term, kind === "region" ? allowedRegions : undefined, signal);
          return signal.aborted ? cancelled : { kind: "candidates", ambiguous: candidates.length > 1, candidates };
        }
        if (kind === "product") throw new QueryError("CUBE_UNAVAILABLE", "商品名称检索暂不可用，请提供商品 ID");
        if (kind === "region") {
          if (!metric.allowedFilters.includes("region")) throw new QueryError("FORBIDDEN", "此指标不允许筛选区域");
          const candidates = regions.filter((value) => authorizedRegion(value.id) && regionNames(value).includes(text)).slice(0, 8);
          return { kind: "candidates", ambiguous: candidates.length > 1, candidates };
        }
        if (kind === "customer") {
          if (!metric.allowedFilters.includes("customer")) throw new QueryError("FORBIDDEN", "此指标不允许筛选客户");
          if (state.pending || turn.cancelled || metricChoices().length > 1) {
            return { kind: "error", code: "CLARIFICATION_REQUIRED", message: "先由用户确认查询口径。" };
          }
          const options = requestOptions(requestId, signalForTurn(signal, turn));
          const candidates = await observeQuery({ customer: term.trim() }, options, () => data.lookupCustomers(term.trim(), options));
          return signal.aborted ? cancelled : { kind: "candidates", ambiguous: candidates.length > 1, candidates };
        }
        const permitted = catalog.dimensions.filter(({ id }) => metric.allowedGroupBy.includes(id) || metric.allowedFilters.includes(id));
        let candidates = permitted.filter(({ id, aliases, title }) =>
          [id, title, ...aliases].some((name) => normalize(name).includes(text)));
        if (!candidates.length && text && lookupSemantic) {
          const hits = await lookupSemantic("dimension", term, permitted.map(({ id }) => id), signal);
          if (signal.aborted) return cancelled;
          candidates = hits.filter(({ score }) => score >= 0.35)
            .flatMap(({ id }) => permitted.filter(dimension => dimension.id === id));
        }
        return { kind: "candidates", ambiguous: candidates.length > 1, candidates: candidates.slice(0, 8).map((dimension) => {
          if (identity?.maskProductNames && dimension.id === "product" && dimension.values) {
            const { values: _values, ...rest } = dimension;
            return rest;
          }
          return allowedRegions && dimension.id === "region" && dimension.values
            ? { ...dimension, values: dimension.values.filter(({ id }) => authorizedRegion(id)) }
            : dimension;
        }) };
      } catch (error) {
        return signal.aborted ? cancelledResult(error) : asError(error, requestId);
      }
    },
    ask: (patch: QueryPatch, field: AskField, signal?: AbortSignal) => run(patch, signal, { askField: field }),
    query: (patch: QueryPatch, signal?: AbortSignal, onValidated?: (state: QueryState, question: string) => Promise<boolean>) =>
      run(patch, signal, { onValidated }),
    queryStructured: (
      input: Omit<QueryPatch, "mode" | "customer">,
      signal: AbortSignal,
      requestId?: string,
      planId?: string,
      regionIds?: readonly string[],
    ) => run({ ...input, mode: "new" }, signal, { requestId, planId, regionIds, structured: true }),
    runPlan,
  };
}

export type Analytics = ReturnType<typeof createAnalytics>;
