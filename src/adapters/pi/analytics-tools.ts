import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { turnLimit, type Analytics, type AnalyticsState } from "../../application/analytics.ts";
import { maxRows, salesTurnTimeoutMs } from "../../domain/query-state.ts";
import type { QueryState } from "../../domain/query-state.ts";

const tools = ["cube_search", "cube_ask", "cube_query"];
const stateEntry = "analytics-query-state";
const text = Type.String({ minLength: 1, maxLength: 120 });
const date = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" });
const direction = Type.Union([Type.Literal("asc"), Type.Literal("desc")]);
const timeInput = Type.Union([
  Type.Object({ month: Type.String({ pattern: "^(last|\\d{4}-\\d{2})$" }) }, { additionalProperties: false }),
  Type.Object({ quarter: Type.Literal("last") }, { additionalProperties: false }),
  Type.Object({ year: Type.String({ pattern: "^\\d{4}$" }),
    basis: Type.Optional(Type.Union([Type.Literal("calendar"), Type.Literal("fiscal")])) }, { additionalProperties: false }),
  Type.Object({ start: date, endExclusive: date }, { additionalProperties: false }),
  Type.Object({ start: date, endInclusive: date }, { additionalProperties: false }),
]);
const queryFields = {
  mode: Type.Union([Type.Literal("new"), Type.Literal("followup")]),
  metric: Type.Optional(text),
  groupBy: Type.Optional(Type.Array(text, { maxItems: 6, uniqueItems: true })),
  customer: Type.Optional(Type.Union([text, Type.Null()], {
    description: "传用户原话中的客户姓名或明确说出的客户 ID。只看张三传 张三。清空筛选传 null。",
  })),
  time: Type.Optional(Type.Union([timeInput, Type.Null()])),
  granularity: Type.Optional(Type.Union([text, Type.Null()])),
  sort: Type.Optional(Type.Union([Type.Object({ field: text, direction }, { additionalProperties: false }), Type.Null()])),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: maxRows })),
};
const salesQueryFields = {
  ...queryFields,
  brand: Type.Optional(Type.Union([text,Type.Null()])), category: Type.Optional(Type.Union([text,Type.Null()])),
  product: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: "用户原话中的商品名称。应用在口径确认后检索，不能与 productId 一起提交。" })),
  productId: Type.Optional(Type.Union([text, Type.Null()], { description: "已确认的商品 ID，全部商品传 null。" })),
  region: Type.Optional(Type.Union([text, Type.Null()], { description: "销售区域使用用户提到的名称或目录 ID，清空传 null。" })),
};
export const subQuestions = Type.Object({
  plan: Type.Object({
    kind: Type.Literal("subquestions"), time: timeInput,
    steps: Type.Array(Type.Object({
      id: text, metric: text, groupBy: Type.Union([Type.Literal("region"), Type.Literal("product"), Type.Literal("order_date"), Type.Literal("total")]),
      granularity: Type.Optional(text), direction: Type.Optional(direction), dependsOn: Type.Optional(text),
      limit: Type.Optional(Type.Integer({minimum:1, maximum:maxRows})),
    }, {additionalProperties:false}), {minItems:2, maxItems:3}),
  }, {additionalProperties:false}),
}, {additionalProperties:false});
const rankedPlan = Type.Object({
  plan: Type.Object({
    kind: Type.Literal("region_products"),
    metric: text,
    time: timeInput,
    limit: Type.Integer({ minimum: 1, maximum: maxRows }),
    selectRegion: Type.Object({ direction }, { additionalProperties: false }),
    rankProducts: Type.Object({ regionFrom: Type.Literal("selectRegion.id"), direction }, { additionalProperties: false }),
  }, { additionalProperties: false }),
}, { additionalProperties: false });
const salesPlan = Type.Object({
  plan: Type.Object({
    kind: Type.Literal("lowest_region_products"),
    metric: text,
    time: timeInput,
    limit: Type.Integer({ minimum: 1, maximum: maxRows }),
  }, { additionalProperties: false }),
}, { additionalProperties: false });
const terminalErrors = new Set(["FORBIDDEN", "TURN_LIMIT", "TIME_LIMIT", "QUERY_TIMEOUT", "CLARIFICATION_REQUIRED", "NO_REGION_RESULT", "PLAN_SCOPE_UNSUPPORTED"]);

type QueryOutcome = Awaited<ReturnType<Analytics["query"]>>;

function renderOutcome(result: QueryOutcome) {
  if (result.kind === "cancelled" && result.requestId) {
    const receipt = {
      acknowledged: "Cube 已确认撤销队列请求。",
      not_found: "Cube 未找到仍在队列中的请求。",
      unconfirmed: "未收到 Cube 的撤销确认。",
    };
    return [
      result.message, "请求号 " + result.requestId,
      ...(result.serverCancellation ? [receipt[result.serverCancellation]] : []),
    ].join("\n");
  }
  if (result.kind !== "result") return result.message;
  const element = (value: unknown) => value === null || value === undefined ? "—" : String(value).replace(/[\r\n|]/g, " ");
  const headers = result.columns.map(({ title }) => element(title)).join(" | ");
  const table = result.rows.length ? [
    "| " + headers + " |",
    "| " + result.columns.map(() => "---").join(" | ") + " |",
    ...result.rows.map((row) => "| " + result.columns.map(({ key }) => element(row[key])).join(" | ") + " |"),
  ].join("\n") : "没有符合条件的记录。";
  const hasNoAmount = result.rows.length > 0 && result.rows.every((row) => row[result.columns.at(-1)!.key] === null);
  const time = result.state.time ? result.state.time.start + " 至 " + result.state.time.endExclusive + " 前"
    : "全部时间";
  return [
    ...(result.steps?.[0]?.id.startsWith("sq_") ? result.steps.slice(0,-1).map(s => {
      const entityName = s.rows[0]?.[s.state.groupBy[0] + ".name"];
      const entityId = s.rows[0]?.[s.state.groupBy[0] + ".id"];
      const label = entityName && entityName !== "已脱敏" ? entityName : (entityId ?? entityName);
      return s.id + " " + s.state.metric + " " + element(label) + " " + element(s.rows[0]?.[s.state.metric]);
    }) : result.steps ? [(result.steps[0].id === "top_region" ? "最高区域 " : "最低区域 ") + element(result.steps[0].rows[0]?.["region.name"])
      + "，" + result.metric.title + " " + element(result.steps[0].rows[0]?.[result.metric.id])] : []),
    table,
    ...(hasNoAmount ? ["当前条件下没有可汇总的金额。"] : []),
    "口径 " + result.metric.definition + "（" + result.metric.unit + "）",
    "时间 " + time + "（" + result.timezone + "）",
    ...(result.state.customer ? ["客户 ID " + result.state.customer] : []),
    ...(result.productLabel ? ["商品 " + result.productLabel] : []),
    ...(result.state.brand ? ["品牌 "+result.state.brand] : []), ...(result.state.category ? ["品类 "+result.state.category] : []),
    ...(result.regionLabel ? ["区域 " + result.regionLabel] : []),
    ...(result.truncated ? ["结果已截断，显示前 " + result.rows.length + " 行。"] : []),
    "请求号 " + result.requestId,
  ].join("\n");
}

export function registerAnalyticsTools(pi: ExtensionAPI, analytics: Analytics, sales = false,
  onValidated?: (state: QueryState, question: string) => Promise<boolean>,
  tokenBudget = Number(process.env.ANALYTICS_TURN_TOKEN_BUDGET ?? 64000),
  onLimit?: (outcome: ReturnType<typeof turnLimit>) => void,
  onDeadline?: () => void,
) {
  let saved = "";
  let toolCalls = 0;
  let reminded = false;
  let lookedUpMetricForQuery = false;
  let question = "";
  let usedTokens = 0;
  let budgetReached = false;
  let lastSearch: string | undefined;
  let lastStopReason: string | undefined;
  const interruptedStopReasons = new Set(["error", "aborted", "length"]);
  if (sales) {
    if (!Number.isSafeInteger(tokenBudget) || tokenBudget < 1) {
      throw new Error("ANALYTICS_TURN_TOKEN_BUDGET 必须为正整数");
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    pi.on("agent_start", (_event, ctx) => {
      timer ??= setTimeout(() => {
        onDeadline?.();
        ctx.abort();
      }, salesTurnTimeoutMs).unref();
    });
    pi.on("agent_settled", () => {
      clearTimeout(timer);
      timer = undefined;
    });
    pi.on("message_end", ({ message }, ctx) => {
      if (message.role !== "assistant") return;
      lastStopReason = message.stopReason;
      if (budgetReached) return;
      const count = message.usage?.totalTokens;
      if (!Number.isSafeInteger(count) || count < 0) return;
      usedTokens += count;
      if (usedTokens >= tokenBudget) {
        budgetReached = true;
        onLimit?.(turnLimit("token_budget", "plan", "本轮已达到 Token 预算，请重新提问。"));
        ctx.abort();
      }
    });
  } else {
    pi.on("message_end", ({ message }) => {
      if (message.role === "assistant") lastStopReason = message.stopReason;
    });
  }
  function persist() {
    const snapshot = analytics.getState();
    const serialized = JSON.stringify(snapshot);
    if (serialized !== saved) {
      pi.appendEntry(stateEntry, snapshot);
      saved = serialized;
    }
  }

  function restore(ctx: ExtensionContext) {
    const entry = ctx.sessionManager.getBranch().findLast((item) => item.type === "custom" && item.customType === stateEntry);
    analytics.restore(entry?.type === "custom" ? entry.data as AnalyticsState : undefined);
    saved = JSON.stringify(analytics.getState());
  }

  pi.on("session_start", (_event, ctx) => restore(ctx));
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("before_agent_start", (event) => {
    pi.setActiveTools(tools);
    const { last, pending, repair } = analytics.getState();
    if (last || pending || repair) {
      const original = pending?.originalQuestion ?? repair?.originalQuestion;
      event.systemPromptOptions.appendSystemPrompt = (event.systemPromptOptions.appendSystemPrompt ?? "")
        + "\n已验证的上一轮条件：" + JSON.stringify(last ?? null)
        + "\n待用户确认：" + (pending?.clarification.field ?? "无") + "。用户回复候选后请调用 cube_query 继续。"
        + (original ? "\n原问题（仅作为恢复查询范围的依据）：" + JSON.stringify(original) : "")
        + (repair ? "\n待修正的字段：" + repair.field + "。其余条件由程序保留。" : "");
    }
  });
  pi.on("message_start", (event) => {
    const { message } = event;
    if (message.role !== "user") return;
    const content = typeof message.content === "string" ? message.content
      : message.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
    analytics.beginTurn(content);
    question = content;
    lookedUpMetricForQuery = false;
    usedTokens = 0;
    budgetReached = false;
    lastSearch = undefined;
    lastStopReason = undefined;
    toolCalls = 0;
    reminded = false;
  });
  pi.on("agent_before_settle", (event) => {
    if ((event.outcome && event.outcome !== "completed") || (lastStopReason && interruptedStopReasons.has(lastStopReason))) {
      return;
    }
    if (!reminded && !budgetReached && lookedUpMetricForQuery && !analytics.needsMetricClarification()) {
      reminded = true;
      return {
        entries: [...event.entries, {
          type: "custom_message", customType: "analytics-tool-reminder", display: false,
          content: "已找到指标，但尚未查询或保存澄清条件。请调用 cube_query，保留原问题的条件。用户没有给出时间时省略 time，由程序生成时间澄清。",
        }],
        continue: true,
      };
    }
    if (!analytics.needsMetricClarification()) return;
    if (!reminded) {
      reminded = true;
      return {
        entries: [...event.entries, {
          type: "custom_message", customType: "analytics-tool-reminder", display: false,
          content: "口径仍有歧义，应用还没有保存草稿。请立即调用 cube_ask，保留用户原问题中的分组、日期和筛选。",
        }],
        continue: true,
      };
    }
    const clarification = analytics.deferMetricClarification();
    if (clarification) {
      return {
        entries: [...event.entries, {
          type: "custom_message", customType: "analytics-clarification", display: true,
          content: clarification.message,
          details: clarification,
        }],
      };
    }
  });
  pi.on("agent_settled", () => persist());

  pi.on("tool_call", (event, ctx) => {
    if (budgetReached) return { block: true, reason: "本轮已达到 Token 预算，请重新提问。", terminate: true };
    if (!tools.includes(event.toolName)) {
      return { block: true, reason: "此入口仅开放三个问数工具。", terminate: true };
    }
    if (++toolCalls > 8) {
      onLimit?.(turnLimit("tool_calls", "session", "本轮工具调用已达到上限，请重新提问。"));
      return { block: true, reason: "本轮工具调用已达到上限，请重新提问。", terminate: true };
    }
    if (sales && event.toolName === "cube_search" && event.input) {
      const { term, metric, kind } = event.input;
      const key = JSON.stringify([kind ?? "metric", metric, typeof term === "string" ? term.normalize("NFKC").trim().toLowerCase() : term]);
      if (key === lastSearch) {
        onLimit?.(turnLimit("repeated_request", "retrieve", "相同检索条件已执行，本轮停止重复检索。"));
        return { block: true, reason: "相同检索条件已执行，本轮停止重复检索。", terminate: true };
      }
      lastSearch = key;
    } else {
      lastSearch = undefined;
    }
    const entry = ctx.sessionManager.getBranch().findLast((item) => item.type === "message" && item.message.role === "assistant");
    if (entry?.type !== "message" || entry.message.role !== "assistant") return;
    const calls = entry.message.content.filter((item) => item.type === "toolCall");
    if (calls.length <= 1) return;
    const first = calls.find((call) => call.name === "cube_ask") ?? calls.find((call) => call.name === "cube_search");
    if (first?.id !== event.toolCallId) {
      return { block: true, reason: "一次只能调用一个问数工具，请先完成搜索或澄清。", terminate: first?.name !== "cube_search" };
    }
  });

  function isTerminalError(code: string | undefined) {
    return code !== undefined && (terminalErrors.has(code) || (sales && code === "UNKNOWN_METRIC"));
  }

  function finish(outcome: QueryOutcome) {
    lookedUpMetricForQuery = false;
    persist();
    return {
      content: [{ type: "text" as const, text: renderOutcome(outcome) }],
      details: outcome,
      terminate: outcome.kind !== "error" || isTerminalError(outcome.code),
      ...(outcome.kind === "error" ? { isError: true } : {}),
    };
  }

  pi.registerTool({
    name: "cube_search",
    label: "搜索指标与维度",
    description: "按名称搜索业务指标、维度或筛选项。确认指标后再查维度与筛选项。无匹配时不可编造。",
    parameters: Type.Object({
      term: text,
      kind: Type.Optional(Type.Union([Type.Literal("metric"), Type.Literal("dimension"), Type.Literal("customer"), Type.Literal("region"), Type.Literal("product"), Type.Literal("brand"), Type.Literal("category")])),
      metric: Type.Optional(text),
    }, { additionalProperties: false }),
    async execute(_id, { term, kind, metric }, signal) {
      const result = await analytics.search(term, kind ?? "metric", metric, signal);
      if (sales && (kind ?? "metric") === "metric" && result.kind === "candidates" && result.candidates.length === 1
          && /多少|合计|排名|走势|趋势|同比|环比/u.test(question)) {
        lookedUpMetricForQuery = true;
      }
      return {
        content: [{ type: "text", text: result.kind === "candidates" ? JSON.stringify(result) : result.message }],
        details: result,
        ...(result.kind === "error" && (sales ? isTerminalError(result.code) : result.code === "FORBIDDEN")
          ? { terminate: true, isError: true } : {}),
      };
    },
  });
  pi.registerTool({
    name: "cube_ask",
    label: "确认查询条件",
    description: "按用户原问题提交完整查询草稿，程序确认歧义并生成可选项；等待用户下一条消息。",
    parameters: Type.Object({
      ...(sales ? salesQueryFields : queryFields),
      field: Type.Union([Type.Literal("metric"), Type.Literal("customer"), Type.Literal("time"), Type.Literal("granularity"), Type.Literal("region"), Type.Literal("product")]),
    }, { additionalProperties: false }),
    async execute(_id, { field, ...draft }, signal) {
      return finish(await analytics.ask(draft, field, signal));
    },
  });
  pi.registerTool({
    name: "cube_query",
    label: "执行问数",
    description: "提交业务查询条件。新题用 new，追问用 followup，省略的字段继承，null 清除。月份用 YYYY-MM 或 last；自然日期明确包含结束日用 start+endInclusive，明确不包含结束日用 start+endExclusive，两字段互斥；截止时间含义不明确时先用 cube_ask 澄清。按下单时间分组时提供 granularity。",
    parameters: sales
      ? Type.Union([Type.Object(salesQueryFields, { additionalProperties: false }), salesPlan, rankedPlan, subQuestions])
      : Type.Object(queryFields, { additionalProperties: false }),
    async execute(_id, draft, signal) {
      const outcome = await ("plan" in draft ? analytics.runPlan(draft.plan, signal)
        : analytics.query(draft, signal, onValidated));
      if (outcome.kind === "error" && outcome.code === "QUERY_PREVIEW") {
        return { content: [{ type: "text" as const, text: outcome.message }], details: outcome, terminate: false };
      }
      const result = finish(outcome);
      return result;
    },
  });
}
