import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import examples from "../../config/sales-exemplars.json" with { type: "json" };
import { registerAnalyticsTools } from "../../src/adapters/pi/analytics-tools.ts";
import { installSalesTracing } from "../../src/adapters/pi/sales-tracing.ts";
import { createAnalytics } from "../../src/application/analytics.ts";
import { canAccess, mentionedMetrics, metricCandidate } from "../../src/application/catalog-search.ts";
import { chooseExamples, type Example } from "../../src/application/few-shot.ts";
import { createCubeAnalytics } from "../../src/infrastructure/cube/analytics-data.ts";
import { catalogProfile } from "../../src/infrastructure/cube/catalog-profile.ts";
import { readVerifiedCatalog } from "../../src/infrastructure/cube/catalog.ts";
import { createLocalCubeClient } from "../../src/infrastructure/cube/client.ts";

const localDirectory = fileURLToPath(new URL("../../.pi-local/", import.meta.url));
const salesInstructions = [
  "当前目录是销售演示，以下销售字段约定优先于通用示例。每次只调用一个工具。",
  "销售总额或销售额用 gross_revenue，净收入用 net_revenue；如果只说收入，先用 cube_ask(field=metric) 提交原题的完整草稿，不擅自选指标。",
  "商品、区域、下单时间分别用 product、region、order_date；按月趋势 groupBy=[order_date]，granularity=month，按 order_date 正序。",
  "按区域 ID 排序用 sort={field:region,direction:asc 或 desc}。口径澄清时必须把原问题的排序和行数限制也写进草稿。",
  "华东、华南、华北的区域 ID 是 east、south、north。‘只看华南’用 mode=followup，region=south，仅提交变化字段。区域排名用 groupBy=[region]。",
  "上个月使用 time={month:last}。日期区间的 endExclusive 不包含当天。按销售额排名使用对应指标倒序和用户给的 limit。",
  "销售查询必须提供日期，追问可沿用已确认的日期。缺少日期时提交当前草稿，让程序要求用户补充 YYYY-MM。",
  "用户先从全部区域找销售最低区域，再找该区域商品排名时，只调用一次 cube_query，参数为 {plan:{kind:lowest_region_products,metric,time,limit}}。程序用上一步的结果决定区域。要求在指定区域间比较时，说明两步模板暂不支持此范围，可以分别查询指定区域。",
  "用户确认指标后调用 cube_query 恢复原草稿。利润、毛利润、净利润属于单独指标，当前目录未开放。用户问利润时先用 cube_search 搜索利润，不用销售额或净收入代替。其他未知指标也先按原词搜索。",
].join("\n");

export default async function analyticsExtension(pi: ExtensionAPI) {
  const { name, config, snapshotPath } = catalogProfile(process.env.ANALYTICS_PROFILE);
  const sales = name === "sales";
  const fixedNow = sales && process.env.ANALYTICS_FIXED_NOW ? new Date(process.env.ANALYTICS_FIXED_NOW) : undefined;
  if (fixedNow && !Number.isFinite(fixedNow.getTime())) throw new Error("销售验收日期无效。");
  const client = createLocalCubeClient();
  const snapshot = await readVerifiedCatalog(snapshotPath, config, await client.meta());
  const data = createCubeAnalytics(snapshot, client.load);
  const accessTags = ["sales"];
  const tracePath = resolve(process.env.ANALYTICS_TRACE_PATH ?? resolve(localDirectory, "sales/traces.jsonl"));
  const traceRelativePath = relative(localDirectory, tracePath);
  if (sales && (!traceRelativePath || traceRelativePath.startsWith("..") || isAbsolute(traceRelativePath))) {
    throw new Error("销售追踪文件必须位于项目的 .pi-local 目录内。");
  }
  const tracing = sales ? installSalesTracing(pi, data.catalog.version, tracePath) : undefined;
  const analytics = createAnalytics({
    catalog: data.catalog, data, accessTags, now: () => fixedNow ?? new Date(), onQuery: tracing?.recordQuery,
  });
  registerAnalyticsTools(pi, analytics, sales);
  if (tracing) {
    const authorized = data.catalog.metrics.filter((metric) => canAccess(metric, accessTags));
    const allowedExamples = (examples as Example[]).filter(({ turns }) =>
      turns.every(({ query }) => !query.metric || authorized.some(({ id }) => id === query.metric)));
    pi.on("before_agent_start", (event) => {
      if (event.messageType !== "user") return;
      const { pending, repair } = analytics.getState();
      const originalQuestion = pending?.originalQuestion ?? repair?.originalQuestion ?? event.prompt;
      const chosen = process.env.ANALYTICS_FEW_SHOT === "0" ? [] : chooseExamples(originalQuestion, allowedExamples);
      tracing.setContext({
        originalQuestion,
        authorizedCandidates: mentionedMetrics(originalQuestion, authorized).map(metricCandidate),
        fewShotIds: chosen.map(({ id }) => id),
      });
      const examplesText = chosen.length ? "\n业务查询示例（只参考字段）\n" + JSON.stringify(chosen.map(({ turns }) =>
        turns.map(({ question, query }) => ({ question, query })))) : "";
      event.systemPromptOptions.appendSystemPrompt = (event.systemPromptOptions.appendSystemPrompt ?? "")
        + "\n" + salesInstructions + examplesText;
    });
  }
}
