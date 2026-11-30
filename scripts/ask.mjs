import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";

const path = (name) => fileURLToPath(new URL(name, import.meta.url));
const envFile = path("../.env");
if (existsSync(envFile)) loadEnvFile(envFile);

const env = { ...process.env };
const endpoint = env.OPENAI_API_ENDPOINT?.replace(/\/$/, "");
if (!env.DEEPSEEK_API_KEY && ["https://api.deepseek.com", "https://api.deepseek.com/v1"].includes(endpoint)) {
  env.DEEPSEEK_API_KEY = env.OPENAI_API_KEY;
}
const provider = env.DEEPSEEK_API_KEY
  ? ["--provider", "deepseek", "--model", env.DEEPSEEK_MODEL || "deepseek-flash", "--thinking", "off"]
  : [];
const args = process.argv.slice(2);
if (args[0] === "--sales") {
  args.shift();
  env.ANALYTICS_PROFILE = "sales";
}
const sales = env.ANALYTICS_PROFILE === "sales";
const rpc = args[0] === "--rpc";
const result = spawnSync(process.execPath, [
  path("./pi.mjs"),
  "--no-approve",
  "--extension", path("../.pi/extensions/analytics.ts"),
  "--tools", "cube_search,cube_ask,cube_query",
  ...provider,
  ...(rpc ? ["--mode", "rpc", "--no-session"]
    : [...(sales ? ["--session-dir", path("../.pi-local/sales/sessions/")] : []), "--", ...args]),
], { cwd: path("../"), env, stdio: "inherit" });
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
