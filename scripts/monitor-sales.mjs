import { readdir, readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { buildRuntimeReport, parseTraces } from "./monitoring/runtime.mjs";

const { values } = parseArgs({ options: {
  traces: { type: "string", multiple: true },
  source: { type: "string" },
  "max-corrections": {type:"string"},
  since: { type: "string" }, until: { type: "string" },
  "max-p95-ms": { type: "string", default: "10000" },
  "min-success-rate": { type: "string", default: "0.95" },
} });
const end = values.until ?? new Date().toISOString();
const start = values.since ?? new Date(Date.parse(end) - 86_400_000).toISOString();
const root = fileURLToPath(new URL("../.pi-local/", import.meta.url));
if (values.source && !["pi", "mcp"].includes(values.source)) throw new Error("--source 必须为 pi 或 mcp");

async function scan(path) {
  const entries = await readdir(path, { recursive: true, withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return entries.filter(entry => entry.isFile() && entry.name === "trace.jsonl")
    .map(entry => join(entry.parentPath, entry.name));
}

const sources = values.traces ?? [
  ...await scan(join(root, "host")),
  join(root, "sales", "traces.jsonl"),
  process.env.ANALYTICS_MCP_TRACE_PATH ?? join(root, "mcp", "traces.jsonl"),
];
const traces = [];
let invalidLines = 0;
let filesRead = 0;
for (const path of sources) {
  if (extname(path) !== ".jsonl") throw new Error("追踪路径必须是 .jsonl 文件。");
  const contents = await readFile(path, "utf8").catch(error => {
    if (!values.traces && error.code === "ENOENT") return null;
    throw error;
  });
  if (contents === null) continue;
  filesRead++;
  const parsed = parseTraces(contents);
  traces.push(...parsed.traces);
  invalidLines += parsed.invalidLines;
}
const selected = values.source ? traces.filter(trace => (trace.source ?? "pi") === values.source) : traces;
const report = buildRuntimeReport(selected, {
  since: start, until: end,
  maxCorrectionAttempts: values["max-corrections"] === undefined ? undefined : Number(values["max-corrections"]),
  maxP95Ms: Number(values["max-p95-ms"]), minSuccessRate: Number(values["min-success-rate"]),
});
console.log(JSON.stringify({ ...report, source: values.source ?? "all", filesRead, invalidLines }, null, 2));
if (report.alerts.length) process.exitCode = 1;
