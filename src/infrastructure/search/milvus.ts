import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import type { CatalogRelease, IndexBuilder, ReleaseSnapshot } from "../release/snapshot.ts";

const hash = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
const modelFiles = {
  "config.json": "d4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f",
  "tokenizer_config.json": "e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a",
  "tokenizer.json": "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26",
  "onnx/model_quantized.onnx": "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc",
};

export const catalogEmbedding = {
  model: "Xenova/bge-small-zh-v1.5",
  revision: hash(JSON.stringify(modelFiles)),
  dimensions: 512,
} as const;

export function createCatalogEmbedder(modelPath = fileURLToPath(new URL("../../../.pi-local/models/bge-small-zh-v1.5/", import.meta.url))) {
  let model: Promise<Awaited<ReturnType<typeof loadModel>>> | undefined;
  async function loadModel() {
    await Promise.all(Object.entries(modelFiles).map(async ([file, expected]) => {
      if (hash(await readFile(resolve(modelPath, file))) !== expected) throw new Error("Catalog 向量模型文件校验失败 " + file);
    }));
    const { pipeline } = await import("@huggingface/transformers");
    return pipeline("feature-extraction", resolve(modelPath), {
      device: "cpu", dtype: "q8", local_files_only: true,
      session_options: { intraOpNumThreads: 2, interOpNumThreads: 1 },
    });
  }
  return {
    async embed(text: string, isQuery = false): Promise<number[]> {
      const infer = await (model ??= loadModel().catch(error => {
        model = undefined;
        throw error;
      }));
      const input = isQuery ? "为这个句子生成表示以用于检索相关文章：" + text : text;
      const result = await infer(input, { pooling: "cls", normalize: true });
      const vector = Array.from(result.data as Float32Array);
      if (vector.length !== catalogEmbedding.dimensions || vector.some(value => !Number.isFinite(value))) {
        throw new Error("Catalog 向量维数或数值无效");
      }
      return vector;
    },
  };
}

type MemberKind = "metric" | "dimension";
type MilvusConnection = { url: string; token?: string };
type MemberQuery = { text: string; kind: MemberKind; allowedIds: readonly string[]; limit?: number; signal?: AbortSignal };
type SearchHit = { memberId: string; distance: number };

export function projectCatalogMembers({ catalog }: ReleaseSnapshot) {
  type Context = { definition?: string; aiContext?: string; ai_context?: string };
  const text = (member: Context & { title: string; aliases: string[] }) =>
    [...new Set([member.title, ...member.aliases, member.definition, member.aiContext ?? member.ai_context].filter(Boolean))].join("。");
  return [
    ...catalog.metrics.map(metric => ({
      id: metric.id, kind: "metric" as const, text: text(metric), accessTags: [...new Set(metric.accessTags)].sort(),
    })),
    ...catalog.dimensions.map(dimension => ({
      id: dimension.id, kind: "dimension" as const, text: text(dimension),
      accessTags: [...new Set(catalog.metrics.filter(metric =>
        metric.allowedFilters.includes(dimension.id) || metric.allowedGroupBy.includes(dimension.id),
      ).flatMap(metric => metric.accessTags))].sort(),
    })),
  ];
}

export function connectMilvus({ url, token }: MilvusConnection) {
  const origin = new URL(url);
  return async <Data>(operation: string, body: object, signal?: AbortSignal): Promise<Data> => {
    const timeout = AbortSignal.timeout(operation.startsWith("collections/") ? 60000 : 10000);
    const response = await fetch(new URL("/v2/vectordb/" + operation, origin), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
      body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Milvus " + operation + " HTTP " + response.status);
    }
    const result = await response.json() as { code: number; data?: Data; message?: string };
    if (result.code !== 0) throw new Error("Milvus " + operation + " (" + result.code + ") " + result.message);
    return result.data as Data;
  };
}

export function createMilvusCatalogSearch(options: MilvusConnection & { modelPath?: string }) {
  const request = connectMilvus(options);
  const embedder = createCatalogEmbedder(options.modelPath);

  async function search(collectionName: string, vector: number[], kind: MemberKind, ids: readonly string[], limit: number, signal?: AbortSignal) {
    const data = await request<SearchHit[]>("entities/search", {
      collectionName, data: [vector], annsField: "vector", limit, outputFields: ["memberId"],
      filter: "kind == " + JSON.stringify(kind) + " and memberId in " + JSON.stringify(ids),
    }, signal);
    if (!Array.isArray(data)) throw new Error("Milvus 检索响应无效");
    return data.filter(hit => ids.includes(hit.memberId) && Number.isFinite(hit.distance))
      .map(hit => ({ id: hit.memberId, score: hit.distance }));
  }

  const buildIndex: IndexBuilder = async (snapshot, releaseId, attemptId) => {
    const collectionName = "catalog_" + hash(JSON.stringify([releaseId, attemptId])).slice(0, 32);
    const documents = projectCatalogMembers(snapshot);
    const varchar = (fieldName: string, maxLength: number, isPrimary = false) => ({
      fieldName, dataType: "VarChar", isPrimary, elementTypeParams: { max_length: String(maxLength) },
    });
    await request("collections/create", {
      collectionName, consistencyLevel: "Strong",
      schema: { autoId: false, enableDynamicField: false, fields: [
        varchar("pk", 64, true), varchar("memberId", 1024), varchar("kind", 16), { fieldName: "metadata", dataType: "JSON" },
        { fieldName: "vector", dataType: "FloatVector", elementTypeParams: { dim: String(catalogEmbedding.dimensions) } },
      ] },
      indexParams: [{ fieldName: "vector", indexName: "catalog_cosine", metricType: "COSINE", params: { index_type: "FLAT" } }],
    });
    for (let offset = 0; offset < documents.length; offset += 16) {
      const data = [];
      for (const document of documents.slice(offset, offset + 16)) {
        data.push({
          pk: hash(JSON.stringify([document.kind, document.id])), memberId: document.id, kind: document.kind,
          metadata: { releaseId, accessTags: document.accessTags, ...catalogEmbedding },
          vector: await embedder.embed(document.text),
        });
      }
      const { insertCount } = await request<{ insertCount: number }>("entities/insert", { collectionName, data });
      if (insertCount !== data.length) throw new Error("Milvus 索引写入条数不一致");
    }
    await request("collections/load", { collectionName });
    let visibleCount: number | undefined;
    for (let retry = 0; retry < 12; retry++) {
      const rows = await request<{ "count(*)": number }[]>("entities/query", {
        collectionName, outputFields: ["count(*)"], consistencyLevel: "Strong",
      });
      visibleCount = rows[0]?.["count(*)"];
      if (visibleCount === documents.length) break;
      await delay(250);
    }
    if (visibleCount !== documents.length) throw new Error("Milvus 索引条数不一致");
    const representative = documents[0];
    const verified = await search(collectionName, await embedder.embed(representative.text), representative.kind, [representative.id], 1);
    if (verified[0]?.id !== representative.id || verified[0].score < 0.99) throw new Error("Milvus 索引样本回读失败");
    return {
      artifact: collectionName, count: documents.length, embedding: catalogEmbedding,
      digest: hash(JSON.stringify({ documents, embedding: catalogEmbedding })),
    };
  };

  return {
    buildIndex,
    async search(release: CatalogRelease, input: MemberQuery) {
      const text = input.text.trim();
      const members = input.kind === "metric" ? release.snapshot.catalog.metrics : release.snapshot.catalog.dimensions;
      const ids = members.map(member => member.id).filter(id => input.allowedIds.includes(id));
      if (!text || !ids.length) return [];
      const state = release.indexes.milvus;
      if (state.status !== "ready" || !state.receipt || !/^catalog_[a-f0-9]{32}$/.test(state.receipt.artifact)) {
        throw new Error("当前 Catalog 发布未配置就绪的 Milvus 索引");
      }
      const { artifact, embedding } = state.receipt;
      if (embedding?.model !== catalogEmbedding.model || embedding.revision !== catalogEmbedding.revision ||
          embedding.dimensions !== catalogEmbedding.dimensions) {
        throw new Error("当前 Catalog 发布的向量模型不匹配");
      }
      input.signal?.throwIfAborted();
      const vector = await embedder.embed(text.slice(0, 512), true);
      const limit = Math.max(1, Math.min(20, Math.trunc(input.limit ?? 5)));
      return search(artifact, vector, input.kind, ids, limit, input.signal);
    },
  };
}
