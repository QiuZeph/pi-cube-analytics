import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";

const project = "pi-cube-guards-" + randomBytes(6).toString("hex");
const env = {
  ...process.env, COMPOSE_PROJECT_NAME: project, MYSQL_PORT: "33318",
  CUBE_PORT: "4402", CUBE_POLICY_PORT: "4402", CUBE_URL: "http://127.0.0.1:4402",
  ANALYTICS_REDIS_PORT: "16390", ANALYTICS_REDIS_URL: "redis://127.0.0.1:16390",
  VERIFY_REDIS_RELEASE: "1", VERIFY_SCOPED_PLAN: "1", VERIFY_OIDC_CUBE: "1",
};
const run = (command, args) => execFileSync(command, args, { env, stdio: "inherit", timeout: 300000 });
const compose = (...args) => run("docker", ["compose", "-p", project, "--env-file", ".env",
  "-f", "deploy/compose.yaml", "-f", "deploy/compose.redis.yaml", ...args]);
try {
  compose("up", "-d", "--wait");
  run(process.execPath, ["--test", "--test-concurrency=1", "tests/stage4-oidc.test.mjs",
    "tests/sales-analytics.test.mjs", "tests/redis-release-regression.test.mjs"]);
  compose("-f", "deploy/compose.cube-policy-test.yaml", "up", "-d", "--wait", "cube");
  run(process.execPath, ["scripts/verify-cube-policy.mjs"]);
} finally {
  compose("down");
  run("docker", ["volume", "rm", project + "_mysql-data"]);
}
