import { QueryError } from "../../domain/query-state.ts";
import { openReleaseStore } from "../release/mysql.ts";
import { connectElasticsearch, searchValues } from "./elasticsearch.ts";

export async function loadValueLookup(catalogVersion: string) {
  const url = process.env.CATALOG_ELASTICSEARCH_URL;
  if (!url) return undefined;
  const mysql = process.env.CATALOG_MYSQL_URL;
  if (!mysql) throw new Error("启用目录检索需要设置 CATALOG_MYSQL_URL");
  const store = openReleaseStore(mysql);
  const preview = process.env.CATALOG_SEARCH_PREVIEW_RELEASE;
  const release = await (preview ? store.load(preview) : store.active()).finally(() => store.close());
  const artifact = release?.indexes.elasticsearch.receipt?.artifact;
  if (!release || !artifact || release.snapshot.catalog.version !== catalogVersion) {
    throw new Error("当前目录没有可用且版本一致的 Elasticsearch 索引");
  }
  const client = connectElasticsearch(url, process.env.CATALOG_ELASTICSEARCH_API_KEY);
  return async (kind: "product" | "region", term: string, allowed: readonly string[] | undefined, signal: AbortSignal) => {
    try {
      return await searchValues(client, artifact, release.snapshot.values, kind, term, allowed, signal);
    } catch {
      signal.throwIfAborted();
      throw new QueryError("CUBE_UNAVAILABLE", "维度值检索暂不可用，请稍后重试");
    }
  };
}
