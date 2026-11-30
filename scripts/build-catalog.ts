import { catalogProfile } from "../src/infrastructure/cube/catalog-profile.ts";
import { writeCatalogSnapshot } from "../src/infrastructure/cube/catalog.ts";
import { createLocalCubeClient } from "../src/infrastructure/cube/client.ts";

try {
  const { name, config, snapshotPath } = catalogProfile(process.argv.includes("--sales") ? "sales" : "baseline");
  const metadata = await createLocalCubeClient().meta();
  const catalog = await writeCatalogSnapshot(snapshotPath, config, metadata);
  console.log(name + " Catalog 已生成，" + catalog.metrics.length + " 个指标，版本 " + catalog.version.slice(0, 12));
} catch (error) {
  console.error("Catalog 生成失败：" + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
}
