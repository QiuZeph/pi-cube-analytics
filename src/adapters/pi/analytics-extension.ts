import { loadReleasedSearch } from "../../infrastructure/search/released-values.ts";
import { withSalesResultCache } from "../../infrastructure/cache/sales-results.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import examples from "../../../config/sales-exemplars.json" with { type: "json" };
import { registerAnalyticsTools } from "./analytics-tools.ts";
import { installSalesTracing } from "./sales-tracing.ts";
import { createPiMcpClient } from "./mcp-client.ts";
import type { Degradation, RecordRuntimeEvent } from "../../application/runtime-events.ts";
import type { AnalyticsIdentity } from "../../application/access-scope.ts";
import { createAnalytics, type ErrorResult } from "../../application/analytics.ts";
import { canAccess, mentionedMetrics, metricCandidate } from "../../application/catalog-search.ts";
import { fewShotMode, retrieveExamples, type Example, type VectorExampleLookup } from "../../application/few-shot.ts";
import { createVectorExampleLookup } from "../../infrastructure/search/few-shot-vectors.ts";
import { createCubeAnalytics } from "../../infrastructure/cube/analytics-data.ts";
import { catalogProfile } from "../../infrastructure/cube/catalog-profile.ts";
import { readVerifiedCatalog } from "../../infrastructure/cube/catalog.ts";
import { createLocalCubeClient } from "../../infrastructure/cube/client.ts";

const localDirectory = fileURLToPath(new URL("../../../.pi-local/", import.meta.url));
const cliRegionInstructions = "华东、华南、华北的区域 ID 是 east、south、north。‘只看华南’用 mode=followup，region=south，仅提交变化字段。区域排名用 groupBy=[region]。";
const salesInstructions = [
  "当前目录是销售演示，以下销售字段约定优先于通用示例。每次只调用一个工具。",
  "销售总额或销售额用 gross_revenue，净收入用 net_revenue；如果只说收入，先用 cube_ask(field=metric) 提交原题的完整草稿，不擅自选指标。",
  "商品、区域、下单时间分别用 product、region、order_date；按月趋势 groupBy=[order_date]，granularity=month，按 order_date 正序。",
  "用户提供商品名称时在草稿的 product 字段保留原词，口径确认后由程序检索和处理同名候选。用户直接提供商品 ID 时用 productId。追问改查全部商品时传 productId=null。",
  "按区域 ID 排序用 sort={field:region,direction:asc 或 desc}。口径澄清时必须把原问题的排序和行数限制也写进草稿。",
  cliRegionInstructions,
  "上个月使用 time={month:last}，上个季度用 time={quarter:last}。指定年份用 time={year:YYYY}，用户明确自然年或财年时分别加 basis=calendar 或 basis=fiscal。日期区间的 endExclusive 不包含当天。按销售额排名使用对应指标倒序和用户给的 limit。",
  "销售查询必须提供日期，追问可沿用已确认的日期。缺少日期时提交当前草稿，让程序要求用户补充 YYYY-MM。",
  "用户先从全部区域找销售最低区域，再找该区域商品排名时，只调用一次 cube_query，参数为 {plan:{kind:lowest_region_products,metric,time,limit}}。程序用上一步的结果决定区域。明确列出要比较的区域时也使用该计划，程序校验原问题的区域范围。",
  "用户确认指标后调用 cube_query 恢复原草稿。利润、毛利润、净利润属于单独指标，当前目录未开放。用户问利润时先用 cube_search 搜索利润，不用销售额或净收入代替。其他未知指标也先按原词搜索。",
].join("\n");

type ExtensionOptions = {
  profile?: string;
  identity?: AnalyticsIdentity;
  tracePath?: string;
  lookupExamples?: VectorExampleLookup;
  onDegraded?: (event: Degradation) => void;
  onLimit?: (outcome: ErrorResult) => void;
  onDeadline?: () => void;
};

export async function registerAnalyticsExtension(pi: ExtensionAPI, options: ExtensionOptions = {}) {
  const { name, config, snapshotPath } = catalogProfile(options.profile ?? process.env.ANALYTICS_PROFILE);
  const sales = name === "sales";
  const fixedNow = sales && process.env.ANALYTICS_FIXED_NOW ? new Date(process.env.ANALYTICS_FIXED_NOW) : undefined;
  if (fixedNow && !Number.isFinite(fixedNow.getTime())) throw new Error("销售验收日期无效。");
  const client = createLocalCubeClient();
  let tracing: ReturnType<typeof installSalesTracing> | undefined;
  const onRuntimeEvent: RecordRuntimeEvent = event => {
    tracing?.recordRuntimeEvent(event);
    if (event.kind === "degraded") options.onDegraded?.(event);
  };
  let search = sales ? await loadReleasedSearch(client.meta, onRuntimeEvent) : {};
  const snapshot = search.catalog ?? await readVerifiedCatalog(snapshotPath, config, await client.meta());
  const execute = options.identity ? createLocalCubeClient(options.identity).load : client.load;
  const createData = (catalog: typeof snapshot) => createCubeAnalytics(catalog, sales
    ? (query, request) => withSalesResultCache(execute, options.identity, search.releaseDigest ?? catalog.version)(query, { ...request, onRuntimeEvent })
    : execute);
  let data = createData(snapshot);
  const accessTags = options.identity?.accessTags ?? ["sales"];
  const tracePath = resolve(options.tracePath ?? process.env.ANALYTICS_TRACE_PATH ?? resolve(localDirectory, "sales/traces.jsonl"));
  const traceRelativePath = relative(localDirectory, tracePath);
  if (sales && (!traceRelativePath || traceRelativePath.startsWith("..") || isAbsolute(traceRelativePath))) {
    throw new Error("销售追踪文件必须位于项目的 .pi-local 目录内。");
  }
  tracing = sales ? installSalesTracing(pi, () => data.catalog.version, tracePath) : undefined;
  const now = () => fixedNow ?? new Date();
  const mcp = sales ? createPiMcpClient(() => createAnalytics({
    catalog: data.catalog, data, accessTags, identity: options.identity, now, ...search,
  })) : undefined;
  if (mcp) pi.on("session_shutdown", () => mcp.close());
  const createTurnAnalytics = () => createAnalytics({
    catalog: data.catalog, data: mcp ? { ...data, execute: mcp.execute } : data,
    accessTags, identity: options.identity, now, lookupCatalog: mcp?.search, hasProduct: id => search.hasProduct?.(id) ?? true, onQuery: tracing?.recordQuery,
  });
  let activeAnalytics = createTurnAnalytics();
  if (sales && search.catalog) pi.on("message_start", async ({ message }) => {
    if (message.role !== "user") return;
    const next = await loadReleasedSearch(client.meta, onRuntimeEvent);
    search = next;
    if (next.catalog && next.catalog.version !== data.catalog.version) {
      const previousState = activeAnalytics.getState();
      data = createData(next.catalog);
      activeAnalytics = createTurnAnalytics();
      activeAnalytics.restore(previousState);
    }
  });
  const analytics = new Proxy(activeAnalytics, {
    get: (_target, key: keyof typeof activeAnalytics) => activeAnalytics[key],
  });
  let selectExamples: Parameters<typeof registerAnalyticsTools>[3];
  const salesTracing = tracing;
  if (salesTracing) {
    const authorized = () => data.catalog.metrics.filter((metric) => canAccess(metric, accessTags));
    const scope = options.identity?.regions;
    const regionLabels = data.catalog.dimensions.find(({ id }) => id === "region")?.values
      ?.filter(({ id }) => scope?.includes(id)).map(({ id, label }) => label + "=" + id) ?? [];
    const instructions = scope ? salesInstructions.replace(cliRegionInstructions,
      "区域授权由程序校验。已授权区域 " + (regionLabels.join("、") || "无")
      + "。区域筛选使用用户提到的名称或授权 ID。追问用 mode=followup，仅提交变化字段。区域排名用 groupBy=[region]。")
      : salesInstructions;
    const allowedExamples = (examples as Example[]).filter(({ turns }) =>
      turns.every(({ query }) => (!query.metric || authorized().some(({ id }) => id === query.metric))
        && (!scope || !query.region || scope.includes(query.region))));
    const mode = fewShotMode(process.env.ANALYTICS_FEW_SHOT);
    const lookup = options.lookupExamples ?? (mode === "vector" ? createVectorExampleLookup() : undefined);
    let chosen: Example[] = [];
    pi.on("before_agent_start", (event) => {
      chosen = [];
      if (event.messageType !== "user") return;
      const { pending, repair } = analytics.getState();
      const originalQuestion = pending?.originalQuestion ?? repair?.originalQuestion ?? event.prompt;
      salesTracing.setContext({
        originalQuestion,
        authorizedCandidates: mentionedMetrics(originalQuestion, authorized()).map(metricCandidate),
        fewShotMode: mode,
      });
      event.systemPromptOptions.appendSystemPrompt = (event.systemPromptOptions.appendSystemPrompt ?? "")
        + "\n" + instructions;
    });
    selectExamples = async ({ metric }, question) => {
      const eligible = allowedExamples.filter(({ turns }) =>
        turns.every(({ query }) => !query.metric || query.metric === metric));
      const selection = await retrieveExamples(mode, question, eligible, lookup, onRuntimeEvent);
      chosen = selection.chosen;
      salesTracing.setContext({ fewShotRecalledIds: selection.recalled, fewShotSource: selection.source });
      return chosen.length > 0;
    };
    pi.on("context_with_system", ({ messages }) => {
      const system = messages[0];
      if (system?.role !== "system" || !chosen.length) return;
      const examplesText = "\n业务查询示例（只参考字段）\n" + JSON.stringify(chosen.map(({ turns }) =>
        turns.map(({ question, query }) => ({ question, query }))));
      salesTracing.setContext({ fewShotIds: chosen.map(({ id }) => id) });
      chosen = [];
      return { messages: [{ ...system, sections: { ...system.sections, analyticsExamples: examplesText } }, ...messages.slice(1)] };
    });
  }
  registerAnalyticsTools(pi, analytics, sales, selectExamples, undefined, outcome => {
    analytics.retainValidated();
    tracing?.recordRuntimeEvent({
      kind: "failure", code: "TURN_LIMIT", stage: outcome.stage, cause: outcome.cause, retryable: false,
    });
    options.onLimit?.(outcome);
  }, () => {
    tracing?.recordRuntimeEvent({ kind: "failure", code: "TIME_LIMIT", stage: "session", cause: "turn_timeout", retryable: true });
    options.onDeadline?.();
  });
}
