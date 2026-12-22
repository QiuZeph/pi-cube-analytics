import type { RecordRuntimeEvent } from "../../application/runtime-events.ts";
import { normalize } from "../../domain/query-state.ts";
import { isDeepStrictEqual } from "node:util";
import { buildCatalog } from "../cube/catalog.ts";
import { openReleaseStore } from "../release/mysql.ts";
import { connectElasticsearch, searchValues } from "./elasticsearch.ts";
import { createMilvusCatalogSearch } from "./milvus.ts";

export async function loadReleasedSearch(readMetadata: () => Promise<unknown>, onRuntimeEvent?: RecordRuntimeEvent) {
  const url = process.env.CATALOG_ELASTICSEARCH_URL;
  const milvus = process.env.MILVUS_URL;
  if (!url && !milvus) return {};
  const mysql = process.env.CATALOG_MYSQL_URL;
  if (!mysql) throw new Error("启用目录检索需要设置 CATALOG_MYSQL_URL");
  const store = openReleaseStore(mysql);
  const preview = process.env.CATALOG_SEARCH_PREVIEW_RELEASE;
  const release = await (preview ? store.load(preview) : store.active()).finally(() => store.close());
  if (!release) throw new Error("当前目录没有生效的检索发布");
  const catalog = release.snapshot.catalog;
  const { generatedAt: _oldTime, version: _oldVersion, ...published } = catalog;
  const { generatedAt: _newTime, version: _newVersion, ...verified } = buildCatalog(catalog, await readMetadata());
  if (!isDeepStrictEqual(published, verified)) throw new Error("发布目录与当前 Cube 模型不兼容");
  const artifact = release.indexes.elasticsearch.receipt?.artifact;
  if (url && !artifact) throw new Error("当前目录没有可用的 Elasticsearch 索引");
  if (milvus && !release.indexes.milvus.receipt) throw new Error("当前目录没有可用的 Milvus 索引");
  const client = url ? connectElasticsearch(url, process.env.CATALOG_ELASTICSEARCH_API_KEY) : undefined;
  const lookupValues = client && artifact ? async (kind: "product" | "region" | "brand" | "category", term: string, allowed: readonly string[] | undefined, signal: AbortSignal) => {
    try {
      return await searchValues(client, artifact, release.snapshot.values, kind, term, allowed, signal);
    } catch {
      signal.throwIfAborted();
      onRuntimeEvent?.({ kind: "value_search_fallback" });
      onRuntimeEvent?.({ kind: "degraded", stage: "retrieve", cause: "es_snapshot_fallback" });
      const text = normalize(term);
      if (!text) return [];
      return release.snapshot.values.filter(value => value.dimensionId === kind
        && (!allowed || allowed.includes(value.id))
        && [value.id, value.label, ...value.aliases].some(name => normalize(name) === text)).slice(0, 8);
    }
  } : undefined;
  const semantic = milvus ? createMilvusCatalogSearch({
    url: milvus, token: process.env.MILVUS_TOKEN, modelPath: process.env.CATALOG_EMBEDDING_MODEL_PATH,
  }) : undefined;
  const lookupSemantic = semantic ? (kind: "metric" | "dimension", term: string, allowedIds: readonly string[], signal: AbortSignal) =>
    semantic.search(release, { text: term, kind, allowedIds, signal }) : undefined;
  const hasProduct = (id: string) => release.snapshot.values.some(value => value.dimensionId === "product" && value.id === id);
  return { catalog, releaseDigest: release.digest, lookupValues, lookupSemantic, hasProduct };
}
