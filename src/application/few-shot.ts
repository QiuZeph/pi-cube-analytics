import type { RecordRuntimeEvent } from "./runtime-events.ts";
import { normalize } from "../domain/query-state.ts";

type ExampleMetric = "gross_revenue" | "net_revenue" | "discount_rate";

type ExampleQuery = {
  mode: "new" | "followup";
  metric?: ExampleMetric;
  groupBy?: readonly ("product" | "region" | "order_date")[];
  region?: "east" | "south" | "north";
  time?: { month: string } | { start: string; endExclusive: string } | { start: string; endInclusive: string };
  granularity?: "month";
  sort?: { field: ExampleMetric | "order_date"; direction: "asc" | "desc" };
  limit?: number;
};

export type Example = {
  id: string;
  pattern: "filter" | "trend" | "ranking" | "comparison";
  keywords: readonly string[];
  turns: readonly {
    question: string;
    query: ExampleQuery;
    evidence: { columns: readonly string[]; rows: readonly (readonly (string | null)[])[] };
  }[];
};

export type ExampleStrategy = "legacy" | "compatible";

export function exampleStrategy(value = "legacy"): ExampleStrategy {
  if (value === "legacy" || value === "compatible") return value;
  throw new Error("ANALYTICS_FEW_SHOT_STRATEGY 必须是 legacy 或 compatible。");
}

function referencesProduct(example: Example) {
  return example.turns.some(({ query, evidence }) => {
    const raw = query as Record<string, unknown>;
    return Boolean(raw.product || raw.productId
      || query.groupBy?.includes("product")
      || evidence?.columns?.includes("product.name"));
  });
}

export function filterExamplesForScope(
  examples: readonly Example[],
  { allowedMetricIds, allowedRegions, maskProductNames }: {
    allowedMetricIds: ReadonlySet<string>;
    allowedRegions?: readonly string[];
    maskProductNames?: boolean;
  },
): Example[] {
  return examples.filter((example) => {
    if (maskProductNames && referencesProduct(example)) return false;
    return example.turns.every(({ query }) => (!query.metric || allowedMetricIds.has(query.metric))
      && (!allowedRegions || !query.region || allowedRegions.includes(query.region)));
  });
}

function rankedKeywords(question: string, examples: readonly Example[]) {
  const text = normalize(question);
  const scored = examples.map((example) => {
    const keywords = new Set(example.keywords.map(normalize).filter(Boolean));
    const score = [...keywords].filter((keyword) => text.includes(keyword)).length;
    return { example, score };
  }).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score);

  return scored.map(row => row.example);
}

// A strong shape signal can veto examples, but never changes the user query.
function compatibleExamples(question: string, ranked: readonly Example[]) {
  const text = normalize(question);
  if (/最低|最高|最多|最少/u.test(text) && /地区|区域/u.test(text) && /商品|产品/u.test(text)) return [];
  const trend = /按月|逐月|每月|月度|月份趋势/u.test(text);
  const ranking = /商品|产品/u.test(text) && /排行|排名|前\s*[一二三四五六七八九十\d]|top\s*\d/iu.test(text);
  if (trend && ranking) return [];
  if (trend) return ranked.filter(e => e.turns[0]?.query.granularity === "month"
    && e.turns[0].query.groupBy?.includes("order_date"));
  if (ranking) return ranked.filter(e => {
    const q = e.turns[0]?.query;
    return q?.groupBy?.includes("product") && q.limit && q.sort?.field === q.metric && q.sort?.direction === "desc";
  });
  if (/^(?:请)?(?:把(?:地区|区域)换到|换到|改看|只改成|只看|仅看|只查)/u.test(text)) {
    return ranked.filter(e => e.turns.some(t => t.query.mode === "followup" && t.query.region));
  }
  if (/合计|汇总|总计|多少/u.test(text) && !/分组|分别|各区|按区域|按商品|按地区/u.test(text)) {
    return ranked.filter(e => e.turns.length === 1 && !e.turns[0].query.groupBy?.length);
  }
  return ranked;
}

function distinct(ranked: readonly Example[], limit: number) {
  if (!Number.isInteger(limit) || limit < 1) return [];
  const selected = new Map<Example["pattern"], Example>();
  for (const example of ranked) {
    if (!selected.has(example.pattern)) selected.set(example.pattern, example);
    if (selected.size === limit) break;
  }
  return [...selected.values()];
}

export function chooseExamples(question: string, examples: readonly Example[], limit = 3): Example[] {
  return distinct(rankedKeywords(question, examples), limit);
}

export type FewShotMode = "off" | "keyword" | "vector";
export type VectorExampleLookup = (question: string, allowedIds: readonly string[]) => Promise<readonly string[]>;

export function fewShotMode(value: string | undefined): FewShotMode {
  switch (value) {
    case "0":
    case "off": return "off";
    case "1":
    case "keyword":
    case undefined: return "keyword";
    case "vector": return "vector";
    default: throw new Error("ANALYTICS_FEW_SHOT 只能为 off、keyword 或 vector。");
  }
}

export async function retrieveExamples(
  mode: FewShotMode, question: string, examples: readonly Example[], vectorLookup?: VectorExampleLookup,
  onRuntimeEvent?: RecordRuntimeEvent, strategy: ExampleStrategy = "legacy",
) {
  if (mode === "off" || !examples.length) return { chosen: [], recalled: [], source: mode };
  let ranked: readonly Example[];
  let source: string = mode;
  if (mode === "vector") {
    try {
      if (!vectorLookup) throw new Error("Few-shot 向量检索未配置");
      const byId = new Map(examples.map(example => [example.id, example]));
      const ids = await vectorLookup(question, [...byId.keys()]);
      ranked = [...new Set(ids)].flatMap(id => byId.get(id) ?? []);
    } catch {
      onRuntimeEvent?.({ kind: "degraded", stage: "retrieve", cause: "milvus_keyword_fallback" });
      source = "keyword_fallback";
      ranked = rankedKeywords(question, examples);
    }
  } else {
    ranked = rankedKeywords(question, examples);
  }
  const candidates = strategy === "compatible" ? compatibleExamples(question, ranked) : ranked;
  return { chosen: distinct(candidates, 3), recalled: ranked.map(e => e.id), source };
}
