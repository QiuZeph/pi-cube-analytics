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

export function chooseExamples(question: string, examples: readonly Example[], limit = 3): Example[] {
  if (!Number.isInteger(limit) || limit < 1) return [];

  const text = normalize(question);
  const scored = examples.map((example) => {
    const keywords = new Set(example.keywords.map(normalize).filter(Boolean));
    const score = [...keywords].filter((keyword) => text.includes(keyword)).length;
    return { example, score };
  }).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score);

  const selected = new Map<Example["pattern"], Example>();
  for (const { example } of scored) {
    if (!selected.has(example.pattern)) selected.set(example.pattern, example);
    if (selected.size === limit) break;
  }
  return [...selected.values()];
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
  onRuntimeEvent?: RecordRuntimeEvent,
) {
  if (mode === "off" || !examples.length) return { chosen: [], recalled: [], source: mode };
  if (mode === "vector") {
    try {
      if (!vectorLookup) throw new Error("Few-shot 向量检索未配置");
      const byId = new Map(examples.map(example => [example.id, example]));
      const recalled = [...new Set(await vectorLookup(question, [...byId.keys()]))].filter(id => byId.has(id));
      const patterns = new Set<Example["pattern"]>();
      const chosen: Example[] = [];
      for (const id of recalled) {
        const example = byId.get(id)!;
        if (patterns.has(example.pattern)) continue;
        chosen.push(example);
        patterns.add(example.pattern);
        if (chosen.length === 3) break;
      }
      return { chosen, recalled, source: mode };
    } catch {
      onRuntimeEvent?.({ kind: "degraded", stage: "retrieve", cause: "milvus_keyword_fallback" });
      const chosen = chooseExamples(question, examples);
      return { chosen, recalled: chosen.map(({ id }) => id), source: "keyword_fallback" };
    }
  }
  const chosen = chooseExamples(question, examples);
  return { chosen, recalled: chosen.map(({ id }) => id), source: mode };
}
