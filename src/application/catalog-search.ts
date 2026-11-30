import { normalize, QueryError } from "../domain/query-state.ts";
import type { Catalog } from "../infrastructure/cube/catalog.ts";

export type Metric = Catalog["metrics"][number];
export type Candidate = { id: string; label: string; aliases?: string[]; definition?: string };

export function names(metric: Metric) {
  return [metric.id, metric.title, ...metric.aliases].map(normalize).filter(Boolean);
}

export function canAccess(metric: Metric, accessTags: readonly string[]) {
  return metric.accessTags.every((tag) => accessTags.includes(tag));
}

export function metricCandidate(metric: Metric): Candidate {
  return { id: metric.id, label: metric.aliases[0], aliases: metric.aliases, definition: metric.definition };
}

export function mentionedMetrics(text: string, metrics: Metric[]) {
  const prompt = normalize(text);
  const matches = metrics.flatMap((metric) => names(metric).flatMap((name) => {
    const occurrences = [];
    for (let first = prompt.indexOf(name); first >= 0; first = prompt.indexOf(name, first + name.length)) {
      occurrences.push({ metric, first, end: first + name.length });
    }
    return occurrences;
  }));
  return metrics.filter((metric) => matches.some((match) => match.metric === metric &&
    !matches.some((other) => other.first <= match.first && other.end >= match.end
      && other.end - other.first > match.end - match.first)));
}

export function findMetric(catalog: Catalog, id: string, tags: readonly string[]) {
  const metric = catalog.metrics.find((item) => item.id === id);
  if (!metric) throw new QueryError("UNKNOWN_METRIC", "指标不存在，请先使用 cube_search");
  if (!canAccess(metric, tags)) throw new QueryError("FORBIDDEN", "当前身份无权查询此指标");
  return metric;
}
