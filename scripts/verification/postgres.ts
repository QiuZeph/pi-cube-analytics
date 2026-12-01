import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../../", import.meta.url));
const compose = ["compose", "--env-file", ".env", "-f", "deploy/compose.yaml", "exec", "-T", "postgres"];
const admin = ["psql", "-U", "analytics_admin", "-d", "analytics", "-XqAt", "-v", "ON_ERROR_STOP=1"];
const reader = ["sh", "-c",
  'PGPASSWORD="$PG_READER_PASSWORD" exec psql -h 127.0.0.1 -U analytics_reader -d analytics -XqAt -v ON_ERROR_STOP=1'];

export function runPostgres(sql: string, asReader = false) {
  return execFileSync("docker", [...compose, ...(asReader ? reader : admin)], {
    cwd, input: sql, encoding: "utf8", stdio: "pipe", windowsHide: true, timeout: 5000,
  }).trim();
}

export async function withOrdersLock<T>(run: (pid: number) => Promise<T>, profile: "baseline" | "sales" = "baseline") {
  // The lock makes an actual Cube SELECT wait without changing any data.
  const process = spawn("docker", [...compose, ...admin], { cwd, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const closed = once(process, "close");
  const lines = createInterface({ input: process.stdout, crlfDelay: Infinity });
  const ready = once(lines, "line");
  const table = profile === "sales" ? "sales.order_items" : "public.orders";
  try {
    process.stdin.write(
      "BEGIN; SET LOCAL lock_timeout = '2s'; SET LOCAL idle_in_transaction_session_timeout = '25s'; "
      + "LOCK TABLE " + table + " IN ACCESS EXCLUSIVE MODE; SELECT pg_backend_pid();\n",
    );
    const first = await Promise.race([ready, closed, delay(5000, [], { ref: false })]);
    const pid = Number(first[0]);
    if (!/^[1-9]\d*$/.test(String(first[0])) || typeof first[0] !== "string") {
      throw new Error("未能建立验收用的 PostgreSQL 表锁");
    }
    return await run(pid);
  } finally {
    if (!process.stdin.destroyed) process.stdin.end("ROLLBACK;\n");
    await closed;
    lines.close();
  }
}
