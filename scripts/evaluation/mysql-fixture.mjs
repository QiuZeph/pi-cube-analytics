import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import mysql from "mysql2/promise";

export const image = "mysql:8.4";
const read = file => readFileSync(new URL(file, import.meta.url), "utf8");

export async function withSalesFixture(run, { primaryKeysOnly = false } = {}) {
  const container = "pi-sales-evaluation-" + randomUUID();
  const rootPassword = randomUUID();
  const readerPassword = randomUUID();
  const docker = (args, options = {}) => execFileSync("docker", args, {
    encoding: "utf8", windowsHide: true, stdio: ["pipe", "pipe", "pipe"], ...options,
  });
  const root = sql => docker(["exec", "-i", "-e", "MYSQL_PWD", container, "mysql", "-uroot",
    "--default-character-set=utf8mb4", "--batch"], {
    input: sql, env: { ...process.env, MYSQL_PWD: rootPassword },
  });
  docker(["run", "--detach", "--rm", "--name", container, "--publish", "127.0.0.1::3306",
    "--tmpfs", "/var/lib/mysql", "-e", "MYSQL_ROOT_PASSWORD", image],
  { env: { ...process.env, MYSQL_ROOT_PASSWORD: rootPassword } });
  let connection;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        docker(["exec", container, "mysqladmin", "-h", "127.0.0.1", "ping"]);
        break;
      } catch (error) {
        if (attempt === 59) throw error;
        await delay(1000);
      }
    }
    const schema = read("../../db/mysql/002-business.sql");
    const ddl = primaryKeysOnly ? schema
      .replace(/, FOREIGN KEY\(region_id\).*?INDEX\(region_id,order_date\)/u, "")
      .replace(/, FOREIGN KEY\(order_id\).*?REFERENCES sales\.products\(product_id\)/u, "") : schema;
    root("CREATE USER 'analytics_reader'@'%' IDENTIFIED BY '" + readerPassword + "';\n"
      + "GRANT SELECT ON sales.* TO 'analytics_reader'@'%';\n"
      + ddl + "\n" + read("../../db/mysql/003-demo.sql"));
    const port = Number(docker(["port", container, "3306/tcp"]).trim().split(":").at(-1));
    const key = docker(["exec", container, "cat", "/var/lib/mysql/public_key.pem"]);
    connection = await mysql.createConnection({
      host: "127.0.0.1", port, user: "analytics_reader", password: readerPassword,
      database: "sales", serverPublicKey: key, dateStrings: true, multipleStatements: false,
    });
    await connection.query("SET SESSION max_execution_time = 750");
    await connection.query("SET SESSION TRANSACTION READ ONLY");
    await run(connection, root);
  } finally {
    try {
      if (connection) await connection.end();
    } finally {
      docker(["stop", container]);
    }
  }
}

export async function explainAnalyze(db, sql) {
  const [[row]] = await db.query("EXPLAIN ANALYZE " + sql);
  const plan = row.EXPLAIN;
  const root = /^.*?\(actual time=[\d.]+\.\.([\d.]+) rows=/u.exec(plan);
  if (!root) throw new Error("MySQL EXPLAIN ANALYZE did not report a root execution time");
  return { plan, executionMs: Number(root[1]) };
}
