import { createHash } from "node:crypto";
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

export function createVectorExampleLookup(): VectorExampleLookup {
  let connection: ReturnType<typeof connect> | undefined;
  return async (question, allowedIds) => {
    if (!allowedIds.length) return [];
    const { request, collectionName, embedder } = await (connection ??= connect().catch(error => {
      connection = undefined;
      throw error;
    }));
    const hits = await request<{ exampleId: string; distance: number }[]>("entities/search", {
      collectionName, data: [await embedder.embed(question.slice(0, 512), true)], annsField: "vector",
      limit: allowedIds.length, outputFields: ["exampleId"],
      filter: "exampleId in " + JSON.stringify(allowedIds),
    });
    if (!Array.isArray(hits)) throw new Error("Few-shot 向量检索响应无效。");
    return hits.filter(({ distance }) => Number.isFinite(distance)).map(({ exampleId }) => exampleId);
  };
}

export async function buildExampleIndex() {
  const { request, collectionName, dimensions, embedder } = await connect();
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
  const recalled = await createVectorExampleLookup()(examples[0].turns[0].question, [examples[0].id]);
  if (recalled[0] !== examples[0].id) throw new Error("Few-shot 向量索引回读失败。");
  return { collectionName, count: data.length };
}
