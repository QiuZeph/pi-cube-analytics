import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import * as milvus from "../src/infrastructure/search/milvus.ts";

test("catalog projection carries lexical and semantic metadata with deterministic access tags", () => {
  assert.equal(typeof milvus.projectCatalogMembers, "function");
  const docs = milvus.projectCatalogMembers({
    catalog: {
      metrics: [{ id: "net", title: "销售净收入", aliases: ["实收"], definition: "销售金额减去折扣",
        aiContext: "分析净额", accessTags: ["sales"], allowedGroupBy: ["region"], allowedFilters: [] }],
      dimensions: [{ id: "region", title: "区域", aliases: ["大区"] }],
    },
  });
  assert.deepEqual(docs.map(({ id, kind, accessTags }) => ({ id, kind, accessTags })), [
    { id: "net", kind: "metric", accessTags: ["sales"] },
    { id: "region", kind: "dimension", accessTags: ["sales"] },
  ]);
  assert.match(docs[0].text, /销售净收入.*实收.*销售金额减去折扣.*分析净额/s);
});

test("real Milvus searches colloquial Chinese inside an authorized release", {
  skip: !process.env.CATALOG_MILVUS_TEST_URL,
}, async t => {
  const { buildCatalog } = await import("../src/infrastructure/cube/catalog.ts");
  const { catalogProfile } = await import("../src/infrastructure/cube/catalog-profile.ts");
  const { createLocalCubeClient } = await import("../src/infrastructure/cube/client.ts");
  const { makeReleaseSnapshot } = await import("../src/infrastructure/release/snapshot.ts");
  const { config } = catalogProfile("sales");
  const catalog = buildCatalog(config, await createLocalCubeClient().meta());
  const snapshot = makeReleaseSnapshot(catalog, "milvus-test", []);
  const adapter = milvus.createMilvusCatalogSearch({ url: process.env.CATALOG_MILVUS_TEST_URL });
  const id = "milvus-test-" + randomUUID();
  const receipt = await adapter.buildIndex(snapshot, id, randomUUID());
  assert.equal(receipt.count, catalog.metrics.length + catalog.dimensions.length);
  const release = { id, snapshot, indexes: { milvus: { status: "ready", receipt } } };
  const allowedIds = catalog.metrics.map(metric => metric.id);
  const text = "扣完折扣收了多少钱";
  assert.ok(catalog.metrics.every(metric => ![metric.title, ...metric.aliases].some(alias => text.includes(alias))));
  const ranked = await adapter.search(release, { text, kind: "metric", allowedIds });
  assert.ok(ranked.some(hit => hit.id === "net_revenue" && hit.score >= 0.35), JSON.stringify(ranked));
  const base = allowedIds.filter(metric => metric !== "net_revenue");
  assert.ok((await adapter.search(release, { text, kind: "metric", allowedIds: base })).every(hit => base.includes(hit.id)));
  const dimensions = await adapter.search(release, {
    text: "地理位置和省市区域", kind: "dimension", allowedIds: catalog.dimensions.map(dimension => dimension.id),
  });
  assert.ok(dimensions.some(hit => hit.id === "region"), JSON.stringify(dimensions));
  t.diagnostic(JSON.stringify({ text, receipt, ranked, dimensions }));
});
