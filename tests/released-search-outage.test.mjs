import assert from "node:assert/strict";
import test from "node:test";
import { createAnalytics } from "../src/application/analytics.ts";
import { createCubeAnalytics } from "../src/infrastructure/cube/analytics-data.ts";
import { createLocalCubeClient } from "../src/infrastructure/cube/client.ts";
import { loadReleasedSearch } from "../src/infrastructure/search/released-values.ts";

test("a released catalog preserves exact matches when search services are unreachable", {
  skip: process.env.VERIFY_SEARCH_OUTAGE !== "1",
}, async t => {
  for (const name of ["CATALOG_ELASTICSEARCH_URL", "MILVUS_URL"]) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = "http://127.0.0.1:1";
  }
  const cube = createLocalCubeClient();
  const search = await loadReleasedSearch(cube.meta);
  assert.ok(search.catalog && search.lookupValues);
  const signal = new AbortController().signal;
  assert.deepEqual((await search.lookupValues("region", "华东", ["east"], signal)).map(value => value.id), ["east"]);
  assert.deepEqual(await search.lookupValues("region", "华南", ["east"], signal), []);
  assert.deepEqual((await search.lookupValues("product", "键盘", undefined, signal)).map(value => value.id), ["p01"]);
  const data = createCubeAnalytics(search.catalog, cube.load);
  const app = createAnalytics({ ...search, data, catalog: data.catalog, accessTags: ["sales"], now: () => new Date() });
  assert.equal((await app.search("净收入", "metric")).candidates[0].id, "net_revenue");
  assert.equal((await app.search("扣完折扣收了多少钱", "metric")).code, "CUBE_UNAVAILABLE");
});
