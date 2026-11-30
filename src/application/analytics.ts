import { randomUUID } from "node:crypto";
import { maxRows, normalize, QueryError, resolveRange, type QueryPatch, type QueryState } from "../domain/query-state.ts";
import { buildQueryPlan } from "../infrastructure/cube/query-plan.ts";
import type { Catalog } from "../infrastructure/cube/catalog.ts";
import type { CubeQuery } from "../infrastructure/cube/client.ts";
import { canAccess, findMetric, mentionedMetrics, metricCandidate, names, type Candidate, type Metric } from "./catalog-search.ts";

type LoadOptions = { requestId: string; signal: AbortSignal };
type Load = (query: CubeQuery, options: LoadOptions) => Promise<Record<string, unknown>[]>;
type Field = "metric" | "customer" | "time";
type Clarification = { kind: "clarification"; field: Field; message: string; options: Candidate[] };
type ErrorResult = { kind: "error"; code: string; message: string; requestId?: string };
type Cancelled = { kind: "cancelled"; message: string };
type Result = {
  kind: "result";
  requestId: string;
  catalogVersion: string;
  query: CubeQuery;
  state: QueryState;
  rows: Record<string, string | number | boolean | null>[];
  columns: { key: string; title: string }[];
  metric: { id: string; title: string; definition: string; unit: string };
  timezone: string;
  truncated: boolean;
};
type Pending = { draft?: QueryPatch; clarification: Clarification; asks: number };
export type AnalyticsState = { schemaVersion: 1; catalogVersion: string; last?: QueryState; pending?: Pending };
type Turn = {
  text: string;
  resumed?: QueryPatch;
  confirmedMetric?: string;
  searchChoices?: Metric[];
  explicitNew?: boolean;
  cancelled?: boolean;
  requests: number;
  errors: number;
};
type Dependencies = { catalog: Catalog; accessTags: readonly string[]; now: () => Date; load: Load };

const cancelled: Cancelled = { kind: "cancelled", message: "已取消本轮查询。" };
const fieldNames = { metric: "指标口径", customer: "客户", time: "时间范围" };

function clarify(field: Field, options: Candidate[] = []): Clarification {
  const choices = options.map((candidate, index) => (index + 1) + ". " + candidate.label).join("\n");
  const message = choices ? "请选择" + fieldNames[field] + "，可回复编号或名称。\n" + choices : "请补充" + fieldNames[field] + "。";
  return { kind: "clarification", field, message, options };
}

function selectedOption(text: string, options: Candidate[]) {
  const answer = normalize(text).replace(/^(?:我选|选择|选)\s*/u, "");
  const matched = options.filter(({ id, label, aliases }) => [id, label, ...(aliases ?? [])].map(normalize).includes(answer));
  if (matched.length === 1) return matched[0];
  return matched.length === 0 && /^[1-9]\d*$/.test(answer) ? options[Number(answer) - 1] : undefined;
}

function mentionsCustomer(text: string, customer: string) {
  const prompt = normalize(text);
  const candidate = normalize(customer);
  if (!/^\d+$/.test(candidate)) return candidate.length > 0 && prompt.includes(candidate);
  return prompt === candidate || new RegExp("(?:客户|编号|id)\\s*(?:编号|id)?[：:\\s]*" + candidate + "(?!\\d)", "u").test(prompt);
}

function asError(error: unknown, requestId: string): ErrorResult {
  if (error instanceof QueryError) return { kind: "error", code: error.code, message: error.message };
  return { kind: "error", code: "CUBE_UNAVAILABLE", message: "Cube 查询失败，请重试。", requestId };
}

export function createAnalytics({ catalog, accessTags, now, load }: Dependencies) {
  const authorized = catalog.metrics.filter((metric) => canAccess(metric, accessTags));
  const customer = catalog.dimensions.find(({ id }) => id === "customer");
  const timeDimension = catalog.dimensions.find(({ id }) => id === "order_date");
  let state: AnalyticsState = { schemaVersion: 1, catalogVersion: catalog.version };
  let turn: Turn = { text: "", requests: 0, errors: 0 };
  let executing = false;

  function beginTurn(text: string) {
    turn = { text, requests: 0, errors: 0 };
    if (/^(取消|算了|停止|停止查询)$/u.test(normalize(text))) {
      state = { ...state, pending: undefined };
      turn.cancelled = true;
      return;
    }
    if (/^新(?:的)?问题(?:[：:,，\s]|$)/u.test(normalize(text))) {
      state = { ...state, pending: undefined };
      turn.explicitNew = true;
      return;
    }
    const pending = state.pending;
    if (!pending) return;
    const { field, options } = pending.clarification;
    const selected = selectedOption(text, options);
    if (selected && field !== "time") {
      if (field === "metric") turn.confirmedMetric = selected.id;
      if (pending.draft) turn.resumed = { ...pending.draft, [field]: selected.id };
      state = { ...state, pending: undefined };
    } else if (field === "time" && !options.length && pending.draft) {
      const date = normalize(text).match(/^(\d{4})[年-](\d{1,2})月?$/u);
      if (date) {
        turn.resumed = { ...pending.draft, time: { month: date[1] + "-" + date[2].padStart(2, "0") } };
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
    return !state.pending && !turn.cancelled && choices.length > 1 && choices.every((metric) => canAccess(metric, accessTags));
  }

  function deferMetricClarification() {
    if (!needsMetricClarification()) return;
    const clarification = clarify("metric", metricChoices().map(metricCandidate));
    state = { ...state, pending: { clarification, asks: 1 } };
    return clarification;
  }

  async function lookupCustomer(term: string, options: LoadOptions): Promise<Candidate[]> {
    if (!customer) throw new QueryError("INVALID_INPUT", "目录未开放客户维度");
    const nameMember = customer.groupMembers.find((member) => member !== customer.filterMember);
    if (!nameMember) throw new QueryError("INVALID_INPUT", "目录未配置客户名称成员");
    const id = /^\d+$/.test(term);
    const rows = await load({
      measures: [],
      dimensions: customer.groupMembers,
      filters: [{ member: id ? customer.filterMember : nameMember, operator: "equals", values: [term] }],
      order: { [customer.filterMember]: "asc" },
      limit: 8,
      timezone: catalog.timezone,
    }, options);
    return rows.map((row) => ({
      id: String(row[customer.filterMember]), label: String(row[nameMember]) + "（" + row[customer.filterMember] + "）",
    }));
  }

  async function prepare(patch: QueryPatch, options: LoadOptions): Promise<
    { state: QueryState; metric: Catalog["metrics"][number] } | Clarification
  > {
    const base = patch.mode === "followup" ? state.last : undefined;
    if (patch.mode === "followup" && !base) throw new QueryError("INVALID_INPUT", "当前分支还没有可追问的成功查询");
    const mentioned = metricChoices();
    if (mentioned.some((metric) => !canAccess(metric, accessTags))) {
      throw new QueryError("FORBIDDEN", "当前身份无权查询此指标");
    }
    if (mentioned.length > 1) return clarify("metric", mentioned.map(metricCandidate));
    const requested = patch.metric && normalize(patch.metric);
    const requestedMetrics = requested ? catalog.metrics.filter((metric) => names(metric).includes(requested)) : [];
    if (!turn.confirmedMetric && !mentioned.length && requestedMetrics.length > 1) {
      const choices = requestedMetrics.filter((metric) => canAccess(metric, accessTags));
      if (choices.length !== requestedMetrics.length) throw new QueryError("FORBIDDEN", "当前身份无权查询此口径");
      return clarify("metric", choices.map(metricCandidate));
    }
    const metricId = turn.confirmedMetric ?? mentioned[0]?.id ?? requestedMetrics[0]?.id ?? requested ?? base?.metric;
    if (!metricId) {
      if (!authorized.length) throw new QueryError("FORBIDDEN", "当前身份没有可用指标");
      return clarify("metric", authorized.map(metricCandidate));
    }
    const metric = findMetric(catalog, metricId, accessTags);
    const clearTimeGroup = patch.granularity === null || (patch.granularity === undefined && patch.groupBy && !patch.groupBy.includes("order_date"));
    const granularity = clearTimeGroup ? undefined : patch.granularity ?? base?.granularity;
    const groupBy = [...new Set(patch.groupBy ?? base?.groupBy ?? [])].filter((id) => !clearTimeGroup || id !== "order_date");
    if (granularity && !groupBy.includes("order_date")) groupBy.push("order_date");
    if (groupBy.some((id) => !metric.allowedGroupBy.includes(id))) {
      throw new QueryError("INVALID_INPUT", "groupBy 可用值：" + metric.allowedGroupBy.join("、"));
    }
    if (groupBy.includes("order_date") && !timeDimension?.granularities.some((unit) => unit === granularity)) {
      throw new QueryError("INVALID_INPUT", "按下单时间分组需选择粒度：" + timeDimension?.granularities.join("、"));
    }
    const time = patch.time === null ? undefined
      : patch.time ? resolveRange(patch.time, now(), catalog.timezone) : base?.time;
    if (time && !metric.allowedFilters.includes("order_date")) {
      throw new QueryError("INVALID_INPUT", "此指标不支持下单时间筛选");
    }
    if (!time && metric.requiredFilters.includes("order_date")) return clarify("time");
    const limit = patch.limit ?? base?.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > maxRows) {
      throw new QueryError("INVALID_INPUT", "limit 需为 1 到 " + maxRows + " 的整数");
    }
    const sort = patch.sort === null ? undefined : patch.sort ?? base?.sort;
    if (sort && ![metric.id, ...groupBy].includes(sort.field)) {
      throw new QueryError("INVALID_INPUT", "sort.field 可用值：" + [metric.id, ...groupBy].join("、"));
    }
    let customerId = patch.customer === null ? undefined : base?.customer;
    if ((customerId || patch.customer) && !metric.allowedFilters.includes("customer")) {
      throw new QueryError("INVALID_INPUT", "此指标不支持客户筛选");
    }
    if (patch.customer) {
      const candidates = await lookupCustomer(patch.customer.trim(), { ...options, requestId: randomUUID() });
      if (candidates.length > 1) return clarify("customer", candidates);
      if (!candidates.length) throw new QueryError("INVALID_INPUT", "未找到该客户，请核对名称或客户 ID");
      customerId = candidates[0].id;
    }
    if (!customerId && metric.requiredFilters.includes("customer")) {
      throw new QueryError("INVALID_INPUT", "此指标需要提供客户名称或 ID");
    }
    return { metric, state: { metric: metric.id, groupBy, customer: customerId, time, granularity, sort, limit } };
  }

  async function run(patch: QueryPatch, signal = new AbortController().signal, askField?: Field):
    Promise<Result | ErrorResult | Cancelled | Clarification> {
    const active = turn;
    if (signal.aborted || active.cancelled) return cancelled;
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
      return { kind: "error", code: "TURN_LIMIT", message: "本轮查询已执行或达到纠错上限，请开启下一轮。" };
    }
    const draft = active.resumed ?? (active.explicitNew ? { ...patch, mode: "new" as const } : patch);
    const requestId = randomUUID();
    const options = { requestId, signal };
    executing = true;
    try {
      if (draft.customer && !active.resumed && !mentionsCustomer(active.text, draft.customer)) {
        throw new QueryError("INVALID_INPUT", "请使用用户实际提供的客户名称或编号；同名客户需由用户选择。");
      }
      const prepared = await prepare(draft, options);
      if (signal.aborted || turn !== active) return cancelled;
      if ("kind" in prepared) {
        state = { ...state, pending: { draft, clarification: prepared, asks: 1 } };
        active.requests++;
        return prepared;
      }
      if (askField) {
        active.errors++;
        return { kind: "error", code: "NO_CLARIFICATION", message: "没有需要确认的候选，可调用 cube_query。" };
      }
      active.requests++;
      const { metric, state: queryState } = prepared;
      const query = buildQueryPlan(queryState, catalog);
      const rows = await load(query, options);
      if (signal.aborted || turn !== active) return cancelled;
      const columns = [
        ...(query.dimensions ?? []).map((key) => ({
          key, title: key === customer?.filterMember ? "客户 ID"
            : catalog.dimensions.find((dimension) => dimension.groupMembers.includes(key))?.title ?? key,
        })),
        ...(query.timeDimensions ?? []).map(({ dimension, granularity }) => ({ key: dimension + "." + granularity, title: "下单时间" })),
        { key: metric.member, title: metric.aliases[0] },
      ];
      const values = rows.slice(0, queryState.limit).map((row) => Object.fromEntries(columns.map(({ key }) => {
        const value = row[key];
        if (key === metric.member && value !== null && value !== undefined) {
          if (typeof value !== "string" && (typeof value !== "number" || !Number.isSafeInteger(value))) {
            throw new QueryError("CUBE_UNAVAILABLE", "Cube 金额未以可精确表示的格式返回");
          }
          return [key, String(value)];
        }
        return [key, typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : null];
      })));
      state = { ...state, last: queryState };
      return {
        kind: "result", requestId, catalogVersion: catalog.version, query, state: queryState, rows: values, columns,
        metric: { id: metric.id, title: metric.aliases[0], definition: metric.definition, unit: metric.unit },
        timezone: catalog.timezone, truncated: rows.length > queryState.limit,
      };
    } catch (error) {
      if (signal.aborted || turn !== active) return cancelled;
      active.errors++;
      return asError(error, requestId);
    } finally {
      executing = false;
    }
  }

  return {
    beginTurn,
    needsMetricClarification,
    deferMetricClarification,
    getState: () => structuredClone(state),
    restore(saved?: AnalyticsState) {
      turn = { text: "", requests: 0, errors: 0 };
      state = saved?.schemaVersion === 1
        ? { ...structuredClone(saved), catalogVersion: catalog.version, pending: saved.catalogVersion === catalog.version ? saved.pending : undefined }
        : { schemaVersion: 1, catalogVersion: catalog.version };
    },
    async search(term: string, kind: "metric" | "dimension" | "customer", metricId?: string, signal = new AbortController().signal) {
      const text = normalize(term);
      if (kind === "metric") {
        const exact = authorized.filter((metric) => names(metric).includes(text));
        const metrics = exact.length ? exact : authorized.filter((metric) => names(metric).some((name) => name.includes(text)));
        if (metrics.length > 1 && !turn.searchChoices) turn.searchChoices = metrics;
        return { kind: "candidates", ambiguous: metrics.length > 1, candidates: metrics.slice(0, 8).map(metricCandidate) };
      }
      try {
        if (!metricId) throw new QueryError("INVALID_INPUT", "请先确定指标");
        const metric = findMetric(catalog, metricId, accessTags);
        if (kind === "customer") {
          if (!metric.allowedFilters.includes("customer")) throw new QueryError("FORBIDDEN", "此指标不允许筛选客户");
          if (state.pending || turn.cancelled || metricChoices().length > 1) {
            return { kind: "error", code: "CLARIFICATION_REQUIRED", message: "先由用户确认查询口径。" };
          }
          const requestId = randomUUID();
          const candidates = await lookupCustomer(term.trim(), { requestId, signal });
          return signal.aborted ? cancelled : { kind: "candidates", ambiguous: candidates.length > 1, candidates };
        }
        const candidates = catalog.dimensions.filter(({ id, aliases, title }) =>
          (metric.allowedGroupBy.includes(id) || metric.allowedFilters.includes(id))
          && [id, title, ...aliases].some((name) => normalize(name).includes(text)));
        return { kind: "candidates", ambiguous: candidates.length > 1, candidates: candidates.slice(0, 8) };
      } catch (error) {
        return signal.aborted ? cancelled : asError(error, randomUUID());
      }
    },
    ask: (patch: QueryPatch, field: Field, signal?: AbortSignal) => run(patch, signal, field),
    query: (patch: QueryPatch, signal?: AbortSignal) => run(patch, signal),
  };
}

export type Analytics = ReturnType<typeof createAnalytics>;
