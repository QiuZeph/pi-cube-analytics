import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import config from "../config/catalog.zh-CN.json" with { type: "json" };
import { catalogSnapshotPath, readVerifiedCatalog } from "../src/infrastructure/cube/catalog.ts";
import { createLocalCubeClient, type CubeQuery } from "../src/infrastructure/cube/client.ts";

const project = fileURLToPath(new URL("../", import.meta.url));
const client = createLocalCubeClient();
const catalog = await readVerifiedCatalog(catalogSnapshotPath, config, await client.meta());
console.log("Catalog 快照校验通过，版本 " + catalog.version.slice(0, 12));

const grossMember = catalog.metrics.find(({ id }) => id === "gross_revenue")?.member;
const netMember = catalog.metrics.find(({ id }) => id === "net_revenue")?.member;
const customer = catalog.dimensions.find(({ id }) => id === "customer");
const orderDate = catalog.dimensions.find(({ id }) => id === "order_date");
assert.ok(grossMember && netMember && customer && orderDate, "Catalog 快照缺少第一阶段对账的指标或维度");
const customerIdMember = customer.filterMember;
const customerNameMember = customer.groupMembers.find((member) => member !== customerIdMember);
assert.ok(customerNameMember, "Catalog 快照缺少客户名称分组成员");
const measures = [grossMember, netMember];
const dimensions = customer.groupMembers;
const timezone = catalog.timezone;
const checks: object[] = [];

function runPostgres(sql: string, asReader = false) {
  const args = ["compose", "--env-file", ".env", "-f", "deploy/compose.yaml", "exec", "-T", "postgres"];
  if (asReader) {
    args.push("sh", "-c",
      'PGPASSWORD="$PG_READER_PASSWORD" exec psql -h 127.0.0.1 -U analytics_reader -d analytics -XqAt -v ON_ERROR_STOP=1');
  } else {
    args.push("psql", "-U", "analytics_admin", "-d", "analytics", "-XqAt", "-v", "ON_ERROR_STOP=1");
  }
  return execFileSync("docker", args, {
    cwd: project, input: sql, encoding: "utf8", stdio: "pipe", windowsHide: true,
  }).trim();
}

const normalizeCubeRows = (rows: Record<string, unknown>[], grouped: boolean) => {
  return rows.map((row) => ({
    ...(grouped ? { id: Number(row[customerIdMember]), name: row[customerNameMember] } : {}),
    gross: Number(row[grossMember]),
    net: Number(row[netMember]),
  })).sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
};

async function compare(label: string, sql: string, query: CubeQuery, expected: object[]) {
  const postgres = JSON.parse(runPostgres(sql, true));
  const cubeRows = await client.load(query);
  assert.deepEqual(postgres, expected, label + "：PostgreSQL 与样本值不一致");
  assert.deepEqual(normalizeCubeRows(cubeRows, Boolean(query.dimensions?.length)), postgres,
    label + "：Cube 与 PostgreSQL 不一致");
  checks.push({ label, sql, query, postgres, cube: cubeRows });
  console.log(label + "：" + JSON.stringify(postgres));
}

const aggregate = "sum(o.quantity * o.unit_price) AS gross, sum(o.quantity * o.unit_price - o.discount_amount) AS net";
const byCustomer = "FROM public.orders o JOIN public.customers c USING (customer_id)";
const october = "o.order_date >= '2026-10-01 00:00:00+08' AND o.order_date < '2026-11-01 00:00:00+08'";
// A half-open interval preserves PostgreSQL timestamps finer than a millisecond.
const octoberFilters = [
  { member: orderDate.filterMember, operator: "afterOrOnDate", values: ["2026-10-01T00:00:00.000"] },
  { member: orderDate.filterMember, operator: "beforeDate", values: ["2026-11-01T00:00:00.000"] },
] satisfies NonNullable<CubeQuery["filters"]>;
const rollup = (groupedSql: string) => "SELECT json_agg(r" + (groupedSql.includes("GROUP BY") ? " ORDER BY id" : "")
  + ") FROM (" + groupedSql + ") r;";

await compare("全期汇总", rollup("SELECT " + aggregate + " FROM public.orders o"),
  { measures, timezone }, [{ gross: 240, net: 225 }]);
await compare("按客户", rollup("SELECT c.customer_id AS id, c.customer_name AS name, "
  + aggregate + " " + byCustomer + " GROUP BY c.customer_id, c.customer_name"),
{ measures, dimensions, timezone },
[{ id: 101, name: "张三", gross: 180, net: 170 }, { id: 102, name: "李四", gross: 60, net: 55 }]);
await compare("十月汇总", rollup("SELECT " + aggregate + " FROM public.orders o WHERE " + october),
  { measures, filters: octoberFilters, timezone }, [{ gross: 160, net: 145 }]);
await compare("张三的十月", rollup("SELECT " + aggregate + " FROM public.orders o WHERE o.customer_id = 101 AND " + october),
  { measures, filters: [...octoberFilters, { member: customerIdMember, operator: "equals", values: ["101"] }], timezone },
  [{ gross: 100, net: 90 }]);

// The reserved random ID keeps this temporary fixture independent of the three baseline orders.
const fixtureId = randomInt(1_000_000, 2_000_000);
runPostgres("BEGIN; INSERT INTO public.customers VALUES (" + fixtureId + ", '张三'); "
  + "INSERT INTO public.orders VALUES (" + fixtureId + ", " + fixtureId + ", '2026-10-31 23:59:59.999500+08', 1, 8, 1); COMMIT;");
try {
  await compare("十月同名客户分别分组，保留月末微秒订单", rollup("SELECT c.customer_id AS id, c.customer_name AS name, " + aggregate + " "
    + byCustomer + " WHERE c.customer_id IN (101, " + fixtureId + ") AND " + october + " GROUP BY c.customer_id, c.customer_name"),
  { measures, dimensions, filters: [...octoberFilters, { member: customerIdMember, operator: "equals", values: ["101", String(fixtureId)] }], timezone },
  [{ id: 101, name: "张三", gross: 100, net: 90 }, { id: fixtureId, name: "张三", gross: 8, net: 7 }]);
} finally {
  runPostgres("BEGIN; DELETE FROM public.orders WHERE order_id = " + fixtureId
    + "; DELETE FROM public.customers WHERE customer_id = " + fixtureId + "; COMMIT;");
}

assert.throws(
  () => runPostgres("BEGIN; UPDATE public.orders SET quantity = quantity WHERE false; ROLLBACK;", true),
  (error: unknown) => /permission denied for table orders/.test(String((error as { stderr?: string }).stderr)),
  "查询角色必须拒绝写入 orders",
);
assert.equal(runPostgres("SELECT count(*) FROM public.orders;", true), "3");
const unauthenticated = await fetch("http://127.0.0.1:" + (process.env.CUBE_PORT ?? 4000) + "/cubejs-api/v1/meta");
assert.ok(unauthenticated.status === 401 || unauthenticated.status === 403, "Cube 应拒绝未鉴权请求");

const report = new URL("../.pi-local/stage1-verification.json", import.meta.url);
await mkdir(new URL("../.pi-local/", import.meta.url), { recursive: true });
await writeFile(report, JSON.stringify({
  catalogVersion: catalog.version,
  catalogGeneratedAt: catalog.generatedAt,
  databaseWriteDenied: true,
  unauthenticatedCubeStatus: unauthenticated.status,
  checks,
}, null, 2) + "\n");
console.log("只读权限、无凭据访问和基线行数验证通过。记录已保存至 .pi-local/stage1-verification.json");
