import test from "node:test";
import assert from "node:assert/strict";
import { buildValuesIndex, searchValues } from "../src/infrastructure/search/elasticsearch.ts";

test("region scope is applied in Elasticsearch before ranking, and hits are checked against snapshot", async () => {
  const values = ["east", "south"].map(id => ({ dimensionId: "region", id, label: id, aliases: [] }));
  let body;
  const client = async (_path, options) => {
    body = options.body;
    return { hits: { hits: values.map(v => ({ _source: v })) } };
  };
  const found = await searchValues(client, "values_ab", values, "region", "east", ["east"]);
  assert.deepEqual(found.map(v => v.id), ["east"]);
  assert.ok(body.query.bool.filter.some(term => term.terms?.id?.includes("east")));
  assert.deepEqual(await searchValues(client, "values_ab", values, "region", "east", []), []);
});

test("a failed bulk item cannot generate a publishable index receipt", async () => {
  const client = async path => path.includes("_bulk") ? { errors: true } : {};
  await assert.rejects(buildValuesIndex(client, [{ dimensionId: "product", id: "p01", label: "键盘", aliases: [] }],
    "catalog-one", "attempt-one"), /bulk/i);
});
