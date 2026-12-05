import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import examples from "../../../config/sales-exemplars.json" with { type: "json" };
import type { VectorExampleLookup } from "../../application/few-shot.ts";

type MilvusModule = {
  catalogEmbedding: { dimensions: number; revision: string };
  connectMilvus(options: { url: string; token?: string }): <T>(operation: string, body: object) => Promise<T>;
  createCatalogEmbedder(path?: string): { embed(text: string, isQuery?: boolean): Promise<number[]> };
};

async function connect() {
  const url = process.env.MILVUS_URL;
  if (!url) throw new Error("Few-shot 向量检索需要设置 MILVUS_URL。");
  const modulePath = "./milvus.ts";
  const { catalogEmbedding, connectMilvus, createCatalogEmbedder } = await import(modulePath) as MilvusModule;
  const digest = createHash("sha256").update(JSON.stringify([examples, catalogEmbedding.revision])).digest("hex");
  return {
    collectionName: "sales_examples_" + digest.slice(0, 32),
    dimensions: catalogEmbedding.dimensions,
    request: connectMilvus({ url, token: process.env.MILVUS_TOKEN }),
    embedder: createCatalogEmbedder(process.env.CATALOG_EMBEDDING_MODEL_PATH),
  };
}

const defaultMinSimilarity = 0.55;

function configuredMinSimilarity() {
  const value = process.env.FEW_SHOT_MIN_SIMILARITY;
  return value === undefined ? defaultMinSimilarity : value.trim() ? Number(value) : NaN;
}

type LookupIndex = Pick<Awaited<ReturnType<typeof connect>>, "request" | "collectionName" | "embedder">;

async function searchExamples(
  { request, collectionName }: LookupIndex, vector: number[], allowedIds: readonly string[], minSimilarity: number,
) {
  const hits = await request<{ exampleId: string; distance: number }[]>("entities/search", {
    collectionName, data: [vector], annsField: "vector", limit: allowedIds.length,
    outputFields: ["exampleId"], filter: "exampleId in " + JSON.stringify(allowedIds),
  });
  if (!Array.isArray(hits)) throw new Error("Few-shot 向量检索响应无效。");
  return hits.filter(({ exampleId, distance }) =>
    allowedIds.includes(exampleId) && Number.isFinite(distance) && distance >= minSimilarity).map(({ exampleId }) => exampleId);
}

export function createVectorExampleLookup(
  minSimilarity = configuredMinSimilarity(), openIndex: () => Promise<LookupIndex> = connect,
): VectorExampleLookup {
  if (!Number.isFinite(minSimilarity) || minSimilarity < 0 || minSimilarity > 1) {
    throw new Error("FEW_SHOT_MIN_SIMILARITY 必须为 [0, 1] 内的有限数值。");
  }
  let connection: Promise<LookupIndex> | undefined;
  return async (question, allowedIds) => {
    if (!allowedIds.length) return [];
    const index = await (connection ??= openIndex().catch(error => {
      connection = undefined;
      throw error;
    }));
    return searchExamples(index, await index.embedder.embed(question.slice(0, 512), true), allowedIds, minSimilarity);
  };
}

export async function buildExampleIndex(openIndex = connect) {
  const index = await openIndex();
  const { request, collectionName, dimensions, embedder } = index;
  const { has } = await request<{ has: boolean }>("collections/has", { collectionName });
  if (!has) await request("collections/create", {
    collectionName, consistencyLevel: "Strong",
    schema: { autoId: false, enableDynamicField: false, fields: [
      { fieldName: "exampleId", dataType: "VarChar", isPrimary: true, elementTypeParams: { max_length: "128" } },
      { fieldName: "vector", dataType: "FloatVector", elementTypeParams: { dim: String(dimensions) } },
    ] },
    indexParams: [{ fieldName: "vector", indexName: "example_cosine", metricType: "COSINE", params: { index_type: "FLAT" } }],
  });
  const data = [];
  for (const example of examples) {
    const text = [...example.turns.map(({ question }) => question), ...example.keywords].join("。");
    data.push({ exampleId: example.id, vector: await embedder.embed(text) });
  }
  const { upsertCount } = await request<{ upsertCount: number }>("entities/upsert", { collectionName, data });
  if (upsertCount !== data.length) throw new Error("Few-shot 向量索引写入条数不一致。");
  await request("collections/load", { collectionName });
  // Read back the exact stored vector so this check is independent of query prompting and operator thresholds.
  const { exampleId, vector } = data[0];
  // Milvus may acknowledge the load before the upsert is visible to vector search.
  for (let attempt = 0; attempt < 12; attempt++) {
    const recalled = await searchExamples(index, vector, [exampleId], defaultMinSimilarity);
    if (recalled[0] === exampleId) return { collectionName, count: data.length };
    if (attempt < 11) await delay(250);
  }
  throw new Error("Few-shot 向量索引回读失败。");
}
