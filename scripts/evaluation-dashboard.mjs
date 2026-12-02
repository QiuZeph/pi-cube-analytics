import { readFile, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { renderEvaluationDashboard } from "./evaluation/dashboard.mjs";

const { positionals, values } = parseArgs({ allowPositionals: true, options: { output: { type: "string" } } });
if (positionals.length !== 1 || extname(positionals[0]) !== ".json") {
  throw new Error("用法 node scripts/evaluation-dashboard.mjs <评估报告.json> [--output <看板.html>]");
}
const input = resolve(positionals[0]);
const output = resolve(values.output ?? input.slice(0, -5) + ".html");
if (extname(output) !== ".html") throw new Error("看板路径必须以 .html 结尾。");
const html = renderEvaluationDashboard(JSON.parse(await readFile(input, "utf8")));
await writeFile(output, html, { mode: 0o600, flag: "wx" });
console.log(output);
