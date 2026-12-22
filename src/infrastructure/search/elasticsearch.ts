import { createHash } from "node:crypto";

type Value = { dimensionId: string; id: string; label: string; aliases: string[] };
type Request = (path: string, options?: {
  method?: string; body?: unknown; signal?: AbortSignal;
}) => Promise<any>;

export function connectElasticsearch(url: string, apiKey?: string): Request {
  const origin = new URL(url);
  return async (path, options = {}) => {
    const bulk = path.endsWith("/_bulk");
    const timeout = AbortSignal.timeout(8000);
    const res = await fetch(new URL(path, origin), {
      method: options.method ?? "GET",
      headers: {
        "Content-Type": bulk ? "application/x-ndjson" : "application/json",
        ...(apiKey ? { Authorization: "ApiKey " + apiKey } : {}),
      },
      body: bulk ? String(options.body) : JSON.stringify(options.body),
      signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error("Elasticsearch 请求失败，HTTP " + res.status);
    }
    return res.json();
  };
}

export async function buildValuesIndex(client: Request, values: Value[], release: string, attempt: string) {
  const hash = (input: string) => createHash("sha256").update(input).digest("hex");
  const artifact = "values_" + hash(JSON.stringify([release, attempt])).slice(0, 32);
  const docs = values.filter(({ dimensionId }) => ["product","region","brand","category"].includes(dimensionId));
  const keyword = { type: "keyword" };
  const text = { type: "text", analyzer: "value_parts" };
  await client("/" + artifact, { method: "PUT", body: {
    settings: { number_of_replicas: 0, analysis: { analyzer: { value_parts: {
      type: "custom", tokenizer: "value_parts", filter: ["lowercase"],
    } }, tokenizer: { value_parts: { type: "ngram", min_gram: 1, max_gram: 2, token_chars: ["letter", "digit"] } } } },
    mappings: { dynamic: "strict", properties: { id: keyword, dimensionId: keyword, label: text, aliases: text } },
  } });
  for (let offset = 0; offset < docs.length; offset += 500) {
    const batch = docs.slice(offset, offset + 500);
    const body = batch.flatMap(doc => [
      JSON.stringify({ create: { _id: hash(JSON.stringify([doc.dimensionId, doc.id])) } }),
      JSON.stringify(doc),
    ]).join("\n") + "\n";
    const result = await client("/" + artifact + "/_bulk", { method: "POST", body });
    if (result.errors !== false || result.items?.length !== batch.length) throw new Error("Elasticsearch bulk 写入失败");
  }
  await client("/" + artifact + "/_refresh", { method: "POST" });
  const { count } = await client("/" + artifact + "/_count");
  if (count !== docs.length) throw new Error("Elasticsearch 索引条数不一致");
  return { artifact, count, digest: hash(JSON.stringify(docs)) };
}

export async function searchValues(
  client: Request, index: string, values: readonly Value[], dimensionId: "product" | "region" | "brand" | "category",
  term: string, allowedIds?: readonly string[], signal?: AbortSignal,
) {
  if (!/^values_[a-z0-9_]+$/.test(index)) throw new Error("无效的 Elasticsearch 索引");
  const candidates = new Map(values.filter(value => value.dimensionId === dimensionId
    && (!allowedIds || allowedIds.includes(value.id))).map(value => [value.id, value]));
  const query = term.trim();
  if (!query || candidates.size === 0) return [];
  const response = await client("/" + index + "/_search", { method: "POST", signal, body: {
    size: 8,
    query: { bool: {
      filter: [{ term: { dimensionId } }, ...(allowedIds ? [{ terms: { id: allowedIds } }] : [])],
      should: [{ term: { id: query } }, { multi_match: {
        query, fields: ["label^2", "aliases"], type: "cross_fields", operator: "and",
      } }],
      minimum_should_match: 1,
    } },
    sort: ["_score", { id: "asc" }],
  } });
  return (response.hits.hits as { _source: { id: string } }[]).flatMap(hit => {
    const value = candidates.get(hit._source.id);
    return value ? [value] : [];
  });
}
