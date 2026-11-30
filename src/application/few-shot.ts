import { normalize } from "../domain/query-state.ts";

type ExampleQuery = {
  mode: "new" | "followup";
  metric?: "gross_revenue" | "net_revenue";
  groupBy?: readonly ("product" | "region" | "order_date")[];
  region?: "east" | "south" | "north";
  time?: { month: string } | { start: string; endExclusive: string };
  granularity?: "month";
  sort?: { field: "gross_revenue" | "net_revenue" | "order_date"; direction: "asc" | "desc" };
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
