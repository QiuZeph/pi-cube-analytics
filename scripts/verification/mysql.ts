import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";

const cwd = fileURLToPath(new URL("../../", import.meta.url));
const compose = ["compose", "--env-file", ".env", "-f", "deploy/compose.yaml", "exec", "-T", "mysql"];

function mysqlConnection(user: string, password: string | undefined) {
  return {
    host: "127.0.0.1", port: Number(process.env.MYSQL_PORT ?? 33317), user, password,
    dateStrings: true, connectTimeout: 5000,
    serverPublicKey: execFileSync("docker", [...compose, "cat", "/var/lib/mysql/public_key.pem"], { cwd }),
  };
}

export function businessReader() {
  return mysql.createPool({ ...mysqlConnection("analytics_reader", process.env.MYSQL_READER_PASSWORD), database: "sales" });
}

export function runMysql(sql: string, asReader = false) {
  const credentials = asReader
    ? 'MYSQL_PWD="$MYSQL_PASSWORD" exec mysql -h 127.0.0.1 -uanalytics_reader'
    : 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot';
  return execFileSync("docker", [...compose, "sh", "-c",
    credentials + " --default-character-set=utf8mb4 --batch --raw --skip-column-names"], {
    cwd, input: sql, encoding: "utf8", stdio: "pipe", windowsHide: true, timeout: 5000,
  }).trim();
}

type Profile = "baseline" | "sales";
const lockTargets = {
  baseline: { schema: "public", table: "orders" },
  sales: { schema: "sales", table: "order_items" },
} as const;

export async function withOrdersLock<T>(run: (pid: number) => Promise<T>, profile: Profile = "baseline") {
  const connection = await mysql.createConnection(mysqlConnection("root", process.env.MYSQL_ADMIN_PASSWORD));
  const { schema, table } = lockTargets[profile];
  try {
    await connection.query("SET SESSION lock_wait_timeout = 2, SESSION wait_timeout = 25");
    // A WRITE lock makes the Cube SELECT wait for a metadata lock without changing any data.
    await connection.query("LOCK TABLES " + schema + "." + table + " WRITE");
    return await run(connection.threadId);
  } finally {
    connection.destroy();
  }
}

function grantedLock(lockPid: number, profile: Profile) {
  const { schema, table } = lockTargets[profile];
  return "SELECT held.OBJECT_SCHEMA, held.OBJECT_NAME FROM performance_schema.metadata_locks held "
    + "JOIN performance_schema.threads owner ON owner.THREAD_ID = held.OWNER_THREAD_ID "
    + "WHERE owner.PROCESSLIST_ID = " + lockPid + " AND held.OBJECT_TYPE = 'TABLE' "
    + "AND held.OBJECT_SCHEMA = '" + schema + "' AND held.OBJECT_NAME = '" + table + "' "
    + "AND held.LOCK_TYPE = 'SHARED_NO_READ_WRITE' AND held.LOCK_STATUS = 'GRANTED'";
}

function blockedQueries(lockPid: number, profile: Profile) {
  return "SELECT DISTINCT reader.PROCESSLIST_ID FROM performance_schema.metadata_locks pending "
    + "JOIN (" + grantedLock(lockPid, profile) + ") held USING (OBJECT_SCHEMA, OBJECT_NAME) "
    + "JOIN performance_schema.threads reader ON reader.THREAD_ID = pending.OWNER_THREAD_ID "
    + "WHERE pending.OBJECT_TYPE = 'TABLE' AND pending.LOCK_STATUS = 'PENDING' "
    + "AND reader.PROCESSLIST_USER = 'analytics_reader' AND reader.PROCESSLIST_COMMAND = 'Query'";
}

export function queryStillBlocked(pid: number, lockPid: number, profile: Profile = "baseline") {
  return runMysql("SELECT EXISTS (" + blockedQueries(lockPid, profile) + " AND reader.PROCESSLIST_ID = " + pid + ");") === "1";
}

export async function waitForBlockedQuery(lockPid: number, profile: Profile = "baseline") {
  const deadline = performance.now() + 5000;
  do {
    const active = runMysql(blockedQueries(lockPid, profile) + ";");
    if (/^\d+$/.test(active)) return Number(active);
    await delay(100);
  } while (performance.now() < deadline);
  throw new Error("MySQL 未观测到被验收锁阻塞的 Cube 查询");
}

export async function verifyStatementEnded(pid: number, lockPid: number, profile: Profile = "baseline") {
  const deadline = performance.now() + 12000;
  while (queryStillBlocked(pid, lockPid, profile) && performance.now() < deadline) {
    await delay(200);
  }
  assert.equal(runMysql("SELECT EXISTS (SELECT 1 FROM performance_schema.threads WHERE PROCESSLIST_ID = " + pid
    + " AND PROCESSLIST_COMMAND = 'Query' AND PROCESSLIST_INFO LIKE '%SELECT%');"), "0", "原查询仍在 MySQL 中执行");
  assert.equal(runMysql("SELECT EXISTS (" + grantedLock(lockPid, profile) + ");"), "1", "验收表锁应保持到 Cube 查询退出后");
}
