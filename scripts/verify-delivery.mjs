import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";

const mysql = new URL(process.env.CATALOG_MYSQL_URL ?? "");
assert.match(mysql.pathname, /_test$/u, "整体验收需要隔离 Catalog 测试库");
assert.ok(!process.env.CATALOG_SEARCH_PREVIEW_RELEASE, "整体验收必须使用发布指针");
for (const name of ["CATALOG_ELASTICSEARCH_URL", "MILVUS_URL"]) assert.ok(process.env[name], "缺少 " + name);
const log = [];
function run(label, args, env = {}) {
  const start = Date.now();
  const result = spawnSync(process.execPath, ["--env-file=.env", ...args], {
    env: { ...process.env, ANALYTICS_FEW_SHOT: "off", ...env },
    timeout: 90000, windowsHide: true, stdio: "inherit",
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, label);
  log.push({ label, elapsedMs: Date.now() - start });
}

run("双索引构建、发布、在途查询和回滚", ["--test", "tests/catalog-cutover.test.mjs"], { VERIFY_CATALOG_CUTOVER: "1" });
run("Pi 和 MCP 商品排名、区域隔离和独立 SQL 对账", ["scripts/verify-mcp.mjs"]);
run("Redis 真实数据变更、撤权和断线回源", ["--test", "tests/redis-release-regression.test.mjs"], {
  VERIFY_REDIS_RELEASE: "1", CUBE_URL: "http://127.0.0.1:4402", ANALYTICS_REDIS_URL: "redis://127.0.0.1:16390",
});
run("检索服务故障及同版本精确检索", ["--test", "tests/released-search-outage.test.mjs"], { VERIFY_SEARCH_OUTAGE: "1" });
const output = new URL("../.pi-local/", import.meta.url);
await mkdir(output, { recursive: true });
const report = JSON.parse(await readFile(new URL("mcp-verification.json", output), "utf8"));
const file = new URL("delivery-" + randomUUID() + ".json", output);
await writeFile(file, JSON.stringify({ generatedAt: new Date().toISOString(), checks: log, queries: report.checks }, null, 2) + "\n");
console.log(decodeURI(file.pathname));
