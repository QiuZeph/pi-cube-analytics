import config from "../config/catalog.zh-CN.json" with { type: "json" };
import { catalogSnapshotPath, writeCatalogSnapshot } from "../src/infrastructure/cube/catalog.ts";
import { createLocalCubeClient } from "../src/infrastructure/cube/client.ts";

try {
  const metadata = await createLocalCubeClient().meta();
  const catalog = await writeCatalogSnapshot(catalogSnapshotPath, config, metadata);
  console.log("Catalog 已生成，" + catalog.metrics.length + " 个指标，版本 " + catalog.version.slice(0, 12));
} catch (error) {
  console.error("Catalog 生成失败：" + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
}
