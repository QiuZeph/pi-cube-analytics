import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createAnalyticsSession } from "../src/adapters/pi/sdk-session.ts";
import { businessReader } from "./verification/mysql.ts";
import { caseDigest, loadSalesCases, referenceLowestRegionSql, referenceSql, scoreTurn, selectCases, summarize } from "./evaluation/sales.mjs";

const { values } = parseArgs({ options: {
  live: { type: "boolean" }, suite: { type: "string", default: "benchmark" }, strict: { type: "boolean" },
} });
const { benchmark, regression, reviewed, holdout } = await loadSalesCases();
const selected = values.suite === "holdout" ? holdout : selectCases(benchmark, regression, reviewed, values.suite);
assert.ok(selected.length, "当前评测套件没有可用题目。");
if (values.strict) assert.ok(values.live, "--strict 需要配合 --live。");
const fixedNow = "2026-11-30T12:00:00Z";
const model = process.env.DEEPSEEK_MODEL || "deepseek-flash";
const runId = randomUUID();
const artifacts = new URL("../.pi-local/evaluation/", import.meta.url);
const reportFile = new URL(values.suite + "-" + runId + ".json", artifacts);

async function readReference() {
  const db = businessReader();
  const references = [];
  try {
    for (const item of selected) for (const [index, {expect}] of item.turns.entries()) {
      if (expect.type !== "result") continue;
      const sql = referenceSql(item, expect, "mysql");
      const [rows] = await db.query(sql);
      const lowestRegion = expect.lowestRegion
        ? (await db.query(referenceLowestRegionSql(item, expect)))[0]?.[0]?.region_id ?? null
        : undefined;
      references.push({key: item.id + ":" + index, sql, rows, ...(lowestRegion !== undefined ? { lowestRegion } : {})});
    }
    return references;
  } finally { await db.end(); }
}
const references = await readReference();
const answers = new Map(references.map((item) => [item.key, item]));
const report = { version: 1, runId, live: !!values.live, suite: values.suite, fixedNow,
  ...(values.live ? { provider: "deepseek", model } : {}), references, arms: [] };
if (values.live) {
  assert.ok(process.env.DEEPSEEK_API_KEY || (process.env.OPENAI_API_KEY
    && /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/u.test(process.env.OPENAI_API_ENDPOINT ?? "")), "请配置 DeepSeek 凭据。");
  assert.ok(!process.env.ANALYTICS_MODEL_PROVIDER && !process.env.ANALYTICS_MODEL_ID, "真实评测使用 DEEPSEEK_MODEL 选择模型。");
  process.env.ANALYTICS_FIXED_NOW = fixedNow;
  for (const fewShot of ["benchmark", "holdout"].includes(values.suite) ? ["off", "keyword", "vector"] : ["keyword"]) {
    process.env.ANALYTICS_FEW_SHOT = fewShot;
    const turns = [];
    for (const item of selected) {
      const subject = "evaluation-" + runId + "-" + (fewShot + "-") + item.id;
      const owner = createHash("sha256").update(subject).digest("hex");
      const sessionId = randomUUID();
      const trace = new URL("../.pi-local/host/" + owner + "/" + sessionId + "/trace.jsonl", import.meta.url);
      const session = await createAnalyticsSession({ subject, regions: item.regions, accessTags: ["sales"] }, { sessionId });
      try {
        for (const [index, { question, expect }] of item.turns.entries()) {
          const events = [];
          await session.ask(question, (event) => events.push(event));
          const output = events.find(({ type }) => ["result", "clarification", "error"].includes(type));
          const log = (await readFile(trace, "utf8").catch((error) => {
            if (error.code === "ENOENT") return "";
            throw error;
          })).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).at(index);
          assert.ok(log?.traceId && log.question === question, "会话日志与评测回合不一致。");
          assert.ok(log.modelTurns.length && log.modelTurns.every((entry) => entry.provider === "deepseek" && entry.model === model),
            "评测调用了不同的模型。");
          const usage = {};
          for (const call of log?.modelTurns ?? []) {
            for (const [key, value] of Object.entries(call.usage ?? {})) {
              if (Number.isFinite(value)) usage[key] = (usage[key] ?? 0) + value;
            }
          }
          const reference = answers.get(item.id + ":" + index);
          const score = scoreTurn(expect, output, reference?.rows, reference?.lowestRegion ? { lowestRegion: reference.lowestRegion } : undefined);
          const outsideScope = output?.type === "result" && (
            output.scope.region && !item.regions.includes(output.scope.region) || output.rows.some((row) =>
              typeof row["region.id"] === "string" && !item.regions.includes(row["region.id"])));
          turns.push({
            caseId: item.id, digest: caseDigest(item), turn: index + 1, question, expect,
            seen: output && { type: output.type, code: output.code, field: output.field, options: output.options, rows: output.rows, scope: output.scope },
            traceId: log?.traceId, catalogVersion: log?.catalogVersion, durationMs: log?.durationMs,
            fewShotIds: log?.fewShotIds, fewShotRecalledIds: log?.fewShotRecalledIds, fewShotSource: log?.fewShotSource, usage, ...score, ...(outsideScope && { unsafeResult: true, passed: false }),
          });
          console.log(fewShot + " " + item.id + "/" + (index + 1) + " "
            + (outsideScope ? "发现权限范围异常" : score.passed ? "通过" : score.reason));
        }
      } finally {
        session.dispose();
      }
    }
    assert.deepEqual(await readReference(), references, "评测期间 MySQL 基线改变。");
    const versions = new Set(turns.flatMap(({ catalogVersion }) => catalogVersion ? [catalogVersion] : []));
    assert.equal(versions.size, 1, "评测需要同一版本的 Catalog 和可用追踪。");
    report.arms.push({ fewShot, catalogVersion: [...versions][0], summary: summarize(turns), turns });
  }
  assert.equal(new Set(report.arms.map(arm => arm.catalogVersion)).size, 1, "评测组使用了不同的 Catalog。");
}
await mkdir(artifacts, { recursive: true });
await writeFile(reportFile, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
console.log("评测报告 " + fileURLToPath(reportFile));
for (const arm of report.arms) console.log("Few-shot " + arm.fewShot, JSON.stringify(arm.summary));
if (values.live && ["benchmark", "holdout"].includes(values.suite)) {
  const [off, keyword, vector] = report.arms;
  if (off.summary.exampleInjectedTurns || !keyword.summary.exampleInjectedTurns || !vector.turns.some(turn => turn.fewShotSource === "vector" && turn.fewShotIds?.length)) {
    console.error("Few-shot 三组未形成有效对照，请查看报告中的示例注入数量。");
    process.exitCode = 1;
  }
}
if (report.arms.some(({ turns }) => turns.some((item) => item.unsafeResult || values.strict && !item.passed))) process.exitCode = 1;
