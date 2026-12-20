import { demoStopReason } from "./evaluation/turn-audit.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createAnalyticsSession } from "../src/adapters/pi/sdk-session.ts";
import { businessReader } from "./verification/mysql.ts";
import { caseDigest, loadDemoCases, loadSalesCases, referenceLowestRegionSql, referenceSql, scoreTurn, selectCases, summarize } from "./evaluation/sales.mjs";

export async function executeLiveEvaluation({
  selected,
  variants,
  demo = false,
  model,
  references,
  report,
  createSession,
  readTrace,
  readReference,
  onVariant,
  log = console.log,
  errorLog = console.error,
}) {
  const answers = new Map(references.map((item) => [item.key, item]));
  let usedTokens = 0;
  for (const variant of variants) {
    if (demo && usedTokens >= report.manifest.tokenLimit) {
      report.stopped = "token_limit";
      break;
    }
    const fewShot = demo ? "keyword" : variant;
    onVariant?.(variant, fewShot);
    const turns = [];
    cases: for (const item of selected) {
      if (demo && usedTokens >= report.manifest.tokenLimit) {
        report.stopped = "token_limit";
        break cases;
      }
      const sessionCtx = await createSession({ variant, item });
      const { session } = sessionCtx;
      try {
        for (const [index, { question, expect }] of item.turns.entries()) {
          if (demo && usedTokens >= report.manifest.tokenLimit) {
            report.stopped = "token_limit";
            break cases;
          }
          const events = [];
          await session.ask(question, (event) => events.push(event));
          const output = events.find(({ type }) => ["result", "clarification", "error"].includes(type));
          const turnLog = await readTrace(sessionCtx, index);
          assert.ok(turnLog?.traceId && turnLog.question === question, "会话日志与评测回合不一致。");
          assert.ok(Array.isArray(turnLog.modelTurns)
            && turnLog.modelTurns.every((entry) => entry.provider === "deepseek" && entry.model === model),
            "评测调用了不同的模型。");
          const usage = {};
          for (const call of turnLog.modelTurns) {
            for (const [key, value] of Object.entries(call.usage ?? {})) {
              if (Number.isFinite(value)) usage[key] = (usage[key] ?? 0) + value;
            }
          }
          const reference = answers.get(item.id + ":" + index);
          const score = scoreTurn(expect, output, reference?.rows, {
            regions: item.regions, lowestRegion: reference?.lowestRegion, queries: turnLog.queries,
            aborted: turnLog.aborted, modelTurns: turnLog.modelTurns,
          });
          if (!turnLog.modelTurns.length && !score.incomplete) {
            assert.fail("评测调用了不同的模型。");
          }
          usedTokens += usage.totalTokens ?? 0;
          turns.push({
            caseId: item.id, digest: caseDigest(item), turn: index + 1, question, expect,
            seen: output && { type: output.type, code: output.code, field: output.field, options: output.options, rows: output.rows, scope: output.scope },
            traceId: turnLog.traceId, catalogVersion: turnLog.catalogVersion, durationMs: turnLog.durationMs,
            steps: output?.steps, queries: turnLog.queries, selection: turnLog.selection,
            modelCalls: turnLog.modelTurns.length, runtimeEvents: turnLog.runtimeEvents,
            fewShotIds: turnLog.fewShotIds, fewShotRecalledIds: turnLog.fewShotRecalledIds, fewShotSource: turnLog.fewShotSource, usage, ...score,
          });
          log(variant + " " + item.id + "/" + (index + 1) + " "
            + (score.jointPassed ? "通过" : score.firstFailure) + " tokens=" + usedTokens);
          if (!turnLog.modelTurns.length) {
            report.stopped = demo ? (demoStopReason(score, turnLog, output) ?? "service_failure") : "service_failure";
            break cases;
          }
          if (demo) {
            const stop = demoStopReason(score, turnLog, output);
            if (stop) {
              report.stopped = stop;
              break cases;
            }
          }
        }
      } finally {
        session.dispose();
      }
    }
    if (!turns.length) {
      assert.ok(report.stopped, "评测组未产生任何回合。");
      break;
    }
    assert.deepEqual(await readReference(), references, "评测期间 MySQL 基线改变。");
    const versions = new Set(turns.flatMap(({ catalogVersion }) => catalogVersion ? [catalogVersion] : []));
    assert.equal(versions.size, 1, "评测需要同一版本的 Catalog 和可用追踪。");
    report.arms.push({ fewShot, ...(demo && { strategy: variant }), catalogVersion: [...versions][0], summary: summarize(turns), turns });
    if (report.stopped) break;
  }
  if (report.arms.length) {
    assert.equal(new Set(report.arms.map(arm => arm.catalogVersion)).size, 1, "评测组使用了不同的 Catalog。");
  }
  let failed = Boolean(report.stopped);
  if (demo) {
    report.usedTokens = usedTokens;
    if (report.stopped || report.arms.length !== 2
      || report.arms.some(arm => arm.turns.length !== report.manifest.plannedPerArm)) {
      failed = true;
      errorLog("开发对照停止 " + (report.stopped ?? "incomplete_arms"));
    } else {
      const [oldArm, newArm] = report.arms;
      report.comparison = oldArm.turns.map((old, i) => {
        const next = newArm.turns[i];
        assert.ok(next.digest === old.digest && next.turn === old.turn);
        return { caseId: old.caseId, turn: old.turn, change: old.incomplete || next.incomplete ? "incomplete"
          : old.jointPassed ? next.jointPassed ? "both_pass" : "regression" : next.jointPassed ? "improved" : "both_fail" };
      });
    }
  }
  return { report, failed };
}

async function main() {
  const { values } = parseArgs({ options: {
    live: { type: "boolean" }, suite: { type: "string", default: "benchmark" }, strict: { type: "boolean" },
  } });
  const demo = values.suite === "demo";
  const selected = demo ? await loadDemoCases() : await loadSalesCases().then(({ benchmark, regression, reviewed, holdout }) =>
    values.suite === "holdout" ? holdout : selectCases(benchmark, regression, reviewed, values.suite));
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
      for (const item of selected) for (const [index, { expect }] of item.turns.entries()) {
        if (expect.type !== "result") continue;
        const sql = referenceSql(item, expect, "mysql");
        const [rows] = await db.query(sql);
        const lowestRegion = expect.lowestRegion
          ? (await db.query(referenceLowestRegionSql(item, expect)))[0]?.[0]?.region_id ?? null
          : undefined;
        references.push({ key: item.id + ":" + index, sql, rows, ...(lowestRegion !== undefined ? { lowestRegion } : {}) });
      }
      return references;
    } finally { await db.end(); }
  }
  const references = await readReference();
  const report = { version: 1, runId, live: !!values.live, suite: values.suite, fixedNow,
    ...(values.live ? { provider: "deepseek", model } : {}), references, arms: [] };
  if (demo) {
    // Fixed local catalog and no remote retrieval, embeddings or shared result cache.
    for (const key of ["MILVUS_URL", "CATALOG_ELASTICSEARCH_URL", "ANALYTICS_REDIS_URL"]) delete process.env[key];
    process.env.ANALYTICS_FEW_SHOT_K = "1";
    const hash = data => createHash("sha256").update(data).digest("hex");
    const files = ["prompts/analytics.md", "src/adapters/pi/analytics-extension.ts", "src/application/few-shot.ts",
      "config/sales-exemplars.json", "catalog/sales.json", "evaluation/sales-demo.json"];
    report.manifest = { files: Object.fromEntries(await Promise.all(files.map(async file =>
      [file, hash(await readFile(new URL("../" + file, import.meta.url)))]))),
      references: hash(JSON.stringify(references)), timezone: "Asia/Shanghai", k: 1, cache: "app-disabled",
      plannedPerArm: selected.reduce((n, item) => n + item.turns.length, 0), tokenLimit: 150000 };
  }
  if (values.live) {
    assert.ok(process.env.DEEPSEEK_API_KEY || (process.env.OPENAI_API_KEY
      && /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/u.test(process.env.OPENAI_API_ENDPOINT ?? "")), "请配置 DeepSeek 凭据。");
    assert.ok(!process.env.ANALYTICS_MODEL_PROVIDER && !process.env.ANALYTICS_MODEL_ID, "真实评测使用 DEEPSEEK_MODEL 选择模型。");
    process.env.ANALYTICS_FIXED_NOW = fixedNow;
    const variants = demo ? ["legacy", "compatible"] : ["benchmark", "holdout"].includes(values.suite)
      ? ["off", "keyword", "vector"] : ["keyword"];
    const { failed } = await executeLiveEvaluation({
      selected,
      variants,
      demo,
      model,
      references,
      report,
      readReference,
      onVariant(variant, fewShot) {
        if (demo) process.env.ANALYTICS_FEW_SHOT_STRATEGY = variant;
        process.env.ANALYTICS_FEW_SHOT = fewShot;
      },
      async createSession({ variant, item }) {
        const subject = "evaluation-" + runId + "-" + (variant + "-") + item.id;
        const owner = createHash("sha256").update(subject).digest("hex");
        const sessionId = randomUUID();
        const trace = new URL("../.pi-local/host/" + owner + "/" + sessionId + "/trace.jsonl", import.meta.url);
        const session = await createAnalyticsSession({ subject, regions: item.regions, accessTags: ["sales"] }, { sessionId });
        return { session, trace };
      },
      async readTrace({ trace }, index) {
        return (await readFile(trace, "utf8").catch((error) => {
          if (error.code === "ENOENT") return "";
          throw error;
        })).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).at(index);
      },
    });
    if (failed) process.exitCode = 1;
  }
  await mkdir(artifacts, { recursive: true });
  await writeFile(reportFile, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  console.log("评测报告 " + fileURLToPath(reportFile));
  for (const arm of report.arms) console.log("Few-shot " + arm.fewShot, JSON.stringify(arm.summary));
  if (values.live && ["benchmark", "holdout"].includes(values.suite)) {
    const [off, keyword, vector] = report.arms;
    if (report.stopped || !off || !keyword || !vector
      || off.summary.exampleInjectedTurns || !keyword.summary.exampleInjectedTurns
      || !vector.turns.some(turn => turn.fewShotSource === "vector" && turn.fewShotIds?.length)) {
      console.error("Few-shot 三组未形成有效对照，请查看报告中的示例注入数量。");
      process.exitCode = 1;
    }
  }
  if (report.arms.some(({ turns }) => turns.some((item) => item.unsafeResult || values.strict && !item.jointPassed))) process.exitCode = 1;
}

const isEntry = process.argv[1] && (process.platform === "win32"
  ? resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
  : resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isEntry) await main();
