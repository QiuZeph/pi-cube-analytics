import { loadReleasedSearch } from "../../infrastructure/search/released-values.ts";
import { withSalesResultCache } from "../../infrastructure/cache/sales-results.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import examples from "../../../config/sales-exemplars.json" with { type: "json" };
import { registerAnalyticsTools } from "./analytics-tools.ts";
import { loadSalesSkillInstructions } from "./sales-skill.ts";
import { installSalesTracing } from "./sales-tracing.ts";
import { createPiMcpClient } from "./mcp-client.ts";
import type { Degradation, RecordRuntimeEvent } from "../../application/runtime-events.ts";
import type { AnalyticsIdentity } from "../../application/access-scope.ts";
import { createAnalytics, mentionsRegion, type ErrorResult } from "../../application/analytics.ts";
import { canAccess, mentionedMetrics, metricCandidate } from "../../application/catalog-search.ts";
import { exampleStrategy, fewShotMode, filterExamplesForScope, retrieveExamples, type Example, type VectorExampleLookup } from "../../application/few-shot.ts";
import { createVectorExampleLookup } from "../../infrastructure/search/few-shot-vectors.ts";
import { createCubeAnalytics } from "../../infrastructure/cube/analytics-data.ts";
import { catalogProfile } from "../../infrastructure/cube/catalog-profile.ts";
import { readVerifiedCatalog } from "../../infrastructure/cube/catalog.ts";
import { createLocalCubeClient } from "../../infrastructure/cube/client.ts";

import { normalize } from "../../domain/query-state.ts";

const localDirectory = fileURLToPath(new URL("../../../.pi-local/", import.meta.url));
const cliRegionInstructions = "华东、华南、华北的区域 ID 是 east、south、north。‘只看华南’用 mode=followup，region=south，仅提交变化字段。区域排名用 groupBy=[region]。";
const productNameInstructions = "用户提供商品名称时在草稿的 product 字段保留原词，口径确认后由程序检索和处理同名候选。用户直接提供商品 ID 时用 productId。追问改查全部商品时传 productId=null。";
const salesInstructions = [
  "当前目录是销售演示，以下销售字段约定优先于通用示例。每次只调用一个工具。",
  "销售总额或销售额用 gross_revenue，净收入用 net_revenue；如果只说收入，先用 cube_ask(field=metric) 提交原题的完整草稿，不擅自选指标。",
  "折扣率或优惠率用 discount_rate（单位 %）。",
  "商品、区域、下单时间分别用 product、region、order_date；按月趋势 groupBy=[order_date]，granularity=month，按 order_date 正序。",
  productNameInstructions,
  "按区域 ID 排序用 sort={field:region,direction:asc 或 desc}。口径澄清时必须把原问题的排序和行数限制也写进草稿。",
  cliRegionInstructions,
  "上个月使用 time={month:last}，上个季度用 time={quarter:last}。指定年份用 time={year:YYYY}，用户明确自然年或财年时分别加 basis=calendar 或 basis=fiscal。自然日期明确包含结束日时使用 time={start:YYYY-MM-DD,endInclusive:YYYY-MM-DD}（如“10 月 1 日至 11 月 1 日”传 endInclusive=2026-11-01）；明确不含结束日时使用 time={start:YYYY-MM-DD,endExclusive:YYYY-MM-DD}（如“11 月 1 日之前”传 endExclusive=2026-11-01）；两字段互斥。若截止时间是否包含当天含义不明确，先用 cube_ask(field=time) 澄清。按销售额排名使用对应指标倒序和用户给的 limit。",
  "销售查询必须提供日期，追问可沿用已确认的日期。缺少日期时提交当前草稿，让程序要求用户补充 YYYY-MM。",
  "用户先从全部区域找销售最低区域，再找该区域商品排名时，只调用一次 cube_query，参数为 {plan:{kind:lowest_region_products,metric,time,limit}}。程序用上一步的结果决定区域。明确列出要比较的区域时也使用该计划，程序校验原问题的区域范围。",
  "品牌和品类分别使用 brand 和 category。先用 cube_search 获取标准取值，普通查询可用作分组和筛选。",
  "跨指标或商品到趋势等依赖查询用一次 cube_query。示例：上月销售总额最高区域的折扣率，传 {plan:{kind:'subquestions',time:{month:'last'},steps:[{id:'a',metric:'gross_revenue',groupBy:'region',direction:'desc'},{id:'b',dependsOn:'a',metric:'discount_rate',groupBy:'total'}]}}。每步引用紧邻前一步，2至3步，中间步骤按不同的 region 或 product 排名取唯一首位，末步可用 order_date 加 granularity。只用用户已明确的指标，有歧义先澄清。",
  "选最高区域或按升序排列商品时，用 {plan:{kind:region_products,metric,time,limit,selectRegion:{direction:desc},rankProducts:{regionFrom:selectRegion.id,direction:asc}}}。方向分别按问题选择，最高用 desc，最低用 asc。两步使用相同指标，不能用销售额代替销量。",
  "上轮两步查询后，用户明确保持选定区域只换时间时，用 followup 只改时间。用户要求按新时间重新选区域再排名时，重新提交完整计划，不沿用旧区域。",
  "用户确认指标后调用 cube_query 恢复原草稿。利润、毛利润、净利润属于单独指标，当前目录未开放。用户问利润时先用 cube_search 搜索利润，不用销售额或净收入代替。其他未知指标也先按原词搜索。",
].join("\n");

type ExtensionOptions = {
  profile?: string;
  snapshotPath?: string;
  skillPath?: string;
  identity?: AnalyticsIdentity;
  tracePath?: string;
  loadSearch?: typeof loadReleasedSearch;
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
  const loadSearch = options.loadSearch ?? loadReleasedSearch;
  let search = sales ? await loadSearch(client.meta, onRuntimeEvent) : {};
  const snapshot = search.catalog ?? await readVerifiedCatalog(options.snapshotPath ?? snapshotPath, config, await client.meta());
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
    const next = await loadSearch(client.meta, onRuntimeEvent);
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
  const salesTracing = tracing;
  if (salesTracing) {
    const authorized = () => data.catalog.metrics.filter((metric) => canAccess(metric, accessTags));
    const scope = options.identity?.regions;
    const maskProductNames = Boolean(options.identity?.maskProductNames);
    const regions = () => data.catalog.dimensions.find(({ id }) => id === "region")?.values ?? [];
    const regionLabels = regions().filter(({ id }) => scope?.includes(id)).map(({ id, label }) => label + "=" + id);
    const baseInstructions = scope ? salesInstructions.replace(cliRegionInstructions,
      "区域授权由程序校验。已授权区域 " + (regionLabels.join("、") || "无")
      + "。区域筛选使用用户提到的名称或授权 ID。追问用 mode=followup，仅提交变化字段。区域排名用 groupBy=[region]。")
      : salesInstructions;
    const maskedInstructions = maskProductNames
      ? baseInstructions.replace(
        productNameInstructions,
        "当前身份禁止访问商品名称，严禁检索、筛选或输出商品名称；仅可使用商品 ID（productId），追问改查全部商品时传 productId=null。",
      )
      : baseInstructions;
    const loadedSkill = await loadSalesSkillInstructions(options.skillPath);
    const instructions = [
      maskedInstructions,
      ...(loadedSkill.loaded ? [loadedSkill.instructions] : []),
      ...(maskProductNames ? ["再次强调：商品名称受限，仅允许使用商品 ID（productId），不得通过检索或结果输出商品名称。"] : []),
    ].join("\n");
    const mode = fewShotMode(process.env.ANALYTICS_FEW_SHOT);
    const strategy = exampleStrategy(process.env.ANALYTICS_FEW_SHOT_STRATEGY);
    const maxExamples = Number(process.env.ANALYTICS_FEW_SHOT_K ?? 3);
    if (!Number.isSafeInteger(maxExamples) || maxExamples < 1 || maxExamples > 3) {
      throw new Error("ANALYTICS_FEW_SHOT_K 必须是 1 至 3 的整数。");
    }
    const lookup = options.lookupExamples ?? (mode === "vector" ? createVectorExampleLookup() : undefined);
    let chosen: Example[] = [];
    const version = () => data.catalog.version + "/" + (search.releaseDigest ?? "");
    let selectedVersion = "";
    pi.on("before_agent_start", async (event) => {
      chosen = [];
      if (event.messageType !== "user") return;
      const { last, pending, repair } = analytics.getState();
      const originalQuestion = pending?.originalQuestion ?? repair?.originalQuestion ?? event.prompt;
      const permitted = authorized();
      const allowedIds = new Set(permitted.map(({ id }) => id));
      const allowedExamples = filterExamplesForScope(examples as Example[], {
        allowedMetricIds: allowedIds,
        allowedRegions: scope,
        maskProductNames,
      });
      const candidates = mentionedMetrics(originalQuestion, permitted);
      const currentText = normalize(event.prompt);
      const regionChange = /^(?:请)?(?:把(?:地区|区域)换到|换到|换成|改成|改看|只改成|只看|仅看|只查)\s*(.+?)\s*(?:[。！!？?])?$/u.exec(currentText)?.[1];
      // Inherit only for a recognized scope-only edit. Free-form metric names can be absent from the catalog.
      const followsRegion = regionChange !== undefined && regions().some(({ id, label, aliases }) =>
        [id, label, ...aliases].some(name => normalize(name) === regionChange));
      const scopeOnlyFollowup = followsRegion
        || /^(?:请)?(?:再查一次|按月(?:看|汇总)|看(?:一下)?月度走势|(?:改看|改成|换成)(?:上个月|上个季度|全国|全部区域|\d{4}-\d{2}))\s*[。！!？?]?$/u.test(currentText);
      const metric = candidates.length === 1 ? candidates[0].id
        : candidates.length === 0 && last && !pending && !repair && scopeOnlyFollowup && allowedIds.has(last.metric)
          ? last.metric : undefined;
      const queryText = normalize(originalQuestion);
      const blockedMetric = [originalQuestion, event.prompt].some((question) =>
        mentionedMetrics(question, data.catalog.metrics).some(({ id }) => !allowedIds.has(id)));
      const blockedRegion = scope && (!scope.length || regions().some(region =>
        !scope.includes(region.id) && (mentionsRegion(queryText, region) || mentionsRegion(currentText, region))));
      // The SDK has not processed the new user message yet, so a saved draft might be stale.
      const currentCandidates = originalQuestion === event.prompt ? candidates : mentionedMetrics(event.prompt, permitted);
      const matchesCurrent = originalQuestion === event.prompt || (currentCandidates.length === 1 && currentCandidates[0].id === metric);
      const eligible = metric && matchesCurrent && !blockedMetric && !blockedRegion
        && !/利润|\bprofit\b/iu.test(queryText + "\n" + currentText)
        ? allowedExamples.filter(({ turns }) => turns.every(({ query }) => !query.metric || query.metric === metric))
        : [];
      selectedVersion = version();
      const selection = await retrieveExamples(mode, originalQuestion, eligible, lookup, onRuntimeEvent, strategy);
      chosen = selection.chosen.slice(0, maxExamples);
      salesTracing.setContext({
        originalQuestion,
        authorizedCandidates: candidates.map(metricCandidate),
        fewShotMode: mode,
        fewShotRecalledIds: selection.recalled,
        fewShotSource: selection.source,
        fewShotStrategy: strategy, fewShotK: maxExamples,
        fewShotSelectedIds: chosen.map(({ id }) => id),
        fewShotDecision: mode === "off" ? "off" : !eligible.length ? "ineligible" : !selection.recalled.length
          ? "no_match" : !chosen.length ? "incompatible" : "not_injected",
      });
      event.systemPromptOptions.appendSystemPrompt = (event.systemPromptOptions.appendSystemPrompt ?? "")
        + "\n" + instructions;
    });
    pi.on("context_with_system", ({ messages }) => {
      const system = messages[0];
      if (system?.role !== "system" || !chosen.length) return;
      if (version() !== selectedVersion) {
        chosen = [];
        salesTracing.setContext({ fewShotDecision: "catalog_changed" });
        return;
      }
      const examplesText = "\n业务查询示例仅用于参考 JSON 字段结构与参数类型。严禁照抄示例中的区域、时间、商品、排序方向或 limit，必须以当前用户问题及授权范围为准。遇到未开放指标或越权范围，严禁套用示例强行查询。\n" + JSON.stringify(chosen.map(({ turns }) =>
        turns.map(({ question, query }) => ({ question, query }))));
      salesTracing.setContext({ fewShotIds: chosen.map(e => e.id), fewShotDecision: "injected" });
      chosen = [];
      return { messages: [{ ...system, sections: { ...system.sections, analyticsExamples: examplesText } }, ...messages.slice(1)] };
    });
  }
  registerAnalyticsTools(pi, analytics, sales, undefined, undefined, outcome => {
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
