import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { catalogProfile } from "../src/infrastructure/cube/catalog-profile.ts";
import { buildCatalog, writeCatalogSnapshot } from "../src/infrastructure/cube/catalog.ts";
import { createLocalCubeClient } from "../src/infrastructure/cube/client.ts";
import { openReleaseStore } from "../src/infrastructure/release/mysql.ts";
import { makeReleaseSnapshot } from "../src/infrastructure/release/snapshot.ts";
import { buildValuesIndex, connectElasticsearch } from "../src/infrastructure/search/elasticsearch.ts";
import { createMilvusCatalogSearch } from "../src/infrastructure/search/milvus.ts";

function requireEnv(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error("请设置 " + name);
  return value;
}

function salesProducts(): { id: string; label: string }[] {
  const rows = execFileSync("docker", [
    "compose", "--env-file", ".env", "-f", "deploy/compose.yaml", "exec", "-T", "postgres", "sh", "-c",
    'PGPASSWORD="$PG_READER_PASSWORD" exec psql -h 127.0.0.1 -U analytics_reader -d analytics -XqAt -v ON_ERROR_STOP=1',
  ], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    input: "SELECT coalesce(json_agg(json_build_object('id', product_id, 'label', product_name) ORDER BY product_id), '[]') FROM sales.products;\n",
    encoding: "utf8", windowsHide: true, timeout: 10000,
  });
  return JSON.parse(rows);
}

async function manageRelease(args: string[]) {
  const [action, id, ...extra] = args;
  if (extra.length || (action === "active" ? id : !["stage", "status", "index-values", "index-semantic", "publish", "rollback"].includes(action) || !id)) {
    throw new Error("用法：catalog:sales -- --release stage|status|index-values|index-semantic|publish|rollback <ID>，或 --release active");
  }
  const store = openReleaseStore(requireEnv("CATALOG_MYSQL_URL"));
  try {
    await store.migrate();
    switch (action) {
      case "stage": {
        const { config } = catalogProfile("sales");
        const catalog = buildCatalog(config, await createLocalCubeClient().meta());
        const snapshot = makeReleaseSnapshot(catalog, requireEnv("CUBE_MODEL_VERSION"), salesProducts());
        await store.stage(id, snapshot);
        break;
      }
      case "index-values": {
        const client = connectElasticsearch(requireEnv("CATALOG_ELASTICSEARCH_URL"), process.env.CATALOG_ELASTICSEARCH_API_KEY);
        await store.buildIndex(id, "elasticsearch", (snapshot, releaseId, attempt) =>
          buildValuesIndex(client, snapshot.values, releaseId, attempt));
        break;
      }
      case "index-semantic": {
        const adapter = createMilvusCatalogSearch({
          url: requireEnv("MILVUS_URL"), token: process.env.MILVUS_TOKEN,
          modelPath: process.env.CATALOG_EMBEDDING_MODEL_PATH,
        });
        await store.buildIndex(id, "milvus", adapter.buildIndex);
        break;
      }
      case "publish":
        await store.publish(id);
        break;
      case "rollback": {
        const expected = await store.head();
        await store.rollback(id, expected, async snapshot => {
          if (snapshot.sourceVersion !== requireEnv("CUBE_MODEL_VERSION")) {
            throw new Error("Cube 模型版本与目标 Catalog 发布不一致");
          }
          const { version: _currentVersion, generatedAt: _currentTime, ...current } = buildCatalog(
            snapshot.catalog, await createLocalCubeClient().meta(),
          );
          const { version: _targetVersion, generatedAt: _targetTime, ...target } = snapshot.catalog;
          if (!isDeepStrictEqual(current, target)) throw new Error("Cube 元数据与目标 Catalog 发布不兼容");
        });
        break;
      }
    }
    const release = await (action === "active" ? store.active() : store.load(id));
    console.log(JSON.stringify(release, null, 2));
  } finally {
    await store.close();
  }
}

try {
  const args = process.argv.slice(2);
  const releaseFlag = args.indexOf("--release");
  if (releaseFlag !== -1) {
    if (releaseFlag !== 1 || args[0] !== "--sales") throw new Error("Catalog 发布仅支持 --sales");
    await manageRelease(args.slice(releaseFlag + 1));
  } else {
    const { name, config, snapshotPath } = catalogProfile(args.includes("--sales") ? "sales" : "baseline");
    const metadata = await createLocalCubeClient().meta();
    const catalog = await writeCatalogSnapshot(snapshotPath, config, metadata);
    console.log(name + " Catalog 已生成，" + catalog.metrics.length + " 个指标，版本 " + catalog.version.slice(0, 12));
  }
} catch (error) {
  console.error("Catalog 生成失败：" + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
}
