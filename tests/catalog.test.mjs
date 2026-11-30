import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import config from "../config/catalog.zh-CN.json" with { type: "json" };
import { buildCatalog, readVerifiedCatalog, writeCatalogSnapshot } from "../src/infrastructure/cube/catalog.ts";

const metadata = {
  cubes: [
    {
      name: "orders",
      measures: [
        { name: "orders.gross_revenue", type: "number", title: "销售总额", description: "未扣折扣" },
        { name: "orders.net_revenue", type: "number", title: "净收入", description: "扣除折扣" },
        { name: "orders.private_metric", type: "number" },
      ],
      dimensions: [{ name: "orders.order_date", type: "time" }],
    },
    {
      name: "customers",
      measures: [],
      dimensions: [
        { name: "customers.customer_id", type: "number" },
        { name: "customers.customer_name", type: "string" },
      ],
    },
  ],
};

test("catalog exposes approved metrics, shared aliases and a version tied to their definition", () => {
  const catalog = buildCatalog(config, metadata);
  assert.deepEqual(catalog.metrics.map(({ id }) => id), ["gross_revenue", "net_revenue"]);
  assert.deepEqual(catalog.metrics.filter(({ aliases }) => aliases.includes("收入")).map(({ id }) => id),
    ["gross_revenue", "net_revenue"]);
  assert.deepEqual(catalog.dimensions.find(({ id }) => id === "customer")?.groupMembers,
    ["customers.customer_id", "customers.customer_name"]);
  assert.equal(buildCatalog(config, metadata).version, catalog.version);
  const updated = structuredClone(metadata);
  updated.cubes[0].measures[0].description = "销售总额口径更新";
  assert.notEqual(buildCatalog(config, updated).version, catalog.version);
});

test("a missing or incorrectly typed Cube member leaves the previous snapshot intact", async () => {
  const file = join(tmpdir(), 'pi-catalog-' + randomUUID() + '.json');
  await writeCatalogSnapshot(file, config, metadata);
  try {
    const saved = await readFile(file, "utf8");
    const invalid = structuredClone(metadata);
    invalid.cubes[1].dimensions.pop();
    await assert.rejects(writeCatalogSnapshot(file, config, invalid), /customers\.customer_name/);
    invalid.cubes[1].dimensions.push({ name: "customers.customer_name", type: "number" });
    await assert.rejects(writeCatalogSnapshot(file, config, invalid), /customers\.customer_name/);
    assert.equal(await readFile(file, "utf8"), saved);
  } finally {
    await unlink(file);
  }
});

test("invalid business configuration leaves the previous snapshot intact", async () => {
  const file = join(tmpdir(), "pi-catalog-" + randomUUID() + ".json");
  await writeCatalogSnapshot(file, config, metadata);
  try {
    const saved = await readFile(file, "utf8");
    const cases = [
      ["timezone", (invalid) => { invalid.timezone = "Invalid/Timezone"; }],
      ["timezone", (invalid) => { invalid.timezone = "+08:00"; }],
      ["granularities", (invalid) => { invalid.dimensions[1].granularities = ["fiscal_bad_unit"]; }],
      ["granularities", (invalid) => { invalid.dimensions[0].granularities = ["month"]; }],
      ["groupMembers", (invalid) => { invalid.dimensions[0].groupMembers = []; }],
      ["groupMembers", (invalid) => { invalid.dimensions[0].groupMembers.push("customers.customer_id"); }],
      ["aliases", (invalid) => { delete invalid.metrics[0].aliases; }],
      ["accessTags", (invalid) => { invalid.metrics[0].accessTags = [" "]; }],
    ];
    for (const [field, change] of cases) {
      const invalid = structuredClone(config);
      change(invalid);
      await assert.rejects(writeCatalogSnapshot(file, invalid, metadata), new RegExp(field));
      assert.equal(await readFile(file, "utf8"), saved, field);
    }
  } finally {
    await unlink(file);
  }
});

test("verification reads the saved Catalog and rejects missing, invalid, stale and edited snapshots", async () => {
  const file = join(tmpdir(), "pi-catalog-" + randomUUID() + ".json");
  const verify = () => readVerifiedCatalog(file, config, metadata);
  await assert.rejects(verify(), /快照不存在/);
  const saved = await writeCatalogSnapshot(file, config, metadata);
  try {
    assert.deepEqual(await verify(), saved);

    const changedMeta = structuredClone(metadata);
    changedMeta.cubes[0].measures[0].description = "口径已更新";
    await assert.rejects(readVerifiedCatalog(file, config, changedMeta), /快照版本/);

    saved.metrics[0].member = "orders.net_revenue";
    await writeFile(file, JSON.stringify(saved));
    await assert.rejects(verify(), /快照内容/);
    await writeFile(file, "{");
    await assert.rejects(verify(), /快照.*JSON/);
  } finally {
    await unlink(file);
  }
});
