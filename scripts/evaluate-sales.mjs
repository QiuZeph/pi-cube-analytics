import { demoStopReason } from "./evaluation/turn-audit.mjs";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isDeepStrictEqual } from "node:util";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createAnalyticsSession } from "../src/adapters/pi/sdk-session.ts";
import { catalogProfile } from "../src/infrastructure/cube/catalog-profile.ts";
import { readVerifiedCatalog } from "../src/infrastructure/cube/catalog.ts";
import { createLocalCubeClient } from "../src/infrastructure/cube/client.ts";
import { businessReader } from "./verification/mysql.ts";
import { caseDigest, loadDemoCases, loadSalesCases, referenceLowestRegionSql, referenceSql, scoreTurn, selectCases, summarize } from "./evaluation/sales.mjs";

const validSuites = new Set(["benchmark", "regression", "holdout", "demo"]);
const agentDirectory = fileURLToPath(new URL("../.pi-local", import.meta.url));

const validStages = new Set([
  "args", "load_cases", "reference_mysql", "manifest", "preflight",
  "variant_setup", "create_session", "ask", "read_trace", "score",
  "verify_baseline", "verify_catalog", "live_run", "archive", "unknown",
]);

const fixedReasonMessages = {
  invalid_suite: "不支持的评测套件。",
  invalid_strict_flag: "--strict 需要配合 --live 使用。",
  invalid_arguments: "评测命令行参数无效。",
  empty_suite: "当前评测套件没有可用题目。",
  case_load_failed: "加载评测题目失败。",
  mysql_reference_failed: "读取 MySQL 标准答案基线失败。",
  manifest_failed: "构造评测清单失败。",
  missing_credentials: "请配置 DeepSeek 凭据。",
  conflicting_model_env: "真实评测使用 DEEPSEEK_MODEL 选择模型，禁止覆盖 ANALYTICS_MODEL_PROVIDER/ANALYTICS_MODEL_ID。",
  invalid_model: "请配置有效的 DEEPSEEK_MODEL。",
  invalid_token_budget: "ANALYTICS_TURN_TOKEN_BUDGET 必须为正整数。",
  missing_milvus_url: "真实三组对照需要配置 MILVUS_URL，预检未通过，已阻止发起在线调用。",
  model_unavailable: "预检失败：Pi 模型目录中不存在目标模型，禁止自动换模型。",
  cube_catalog_unavailable: "预检失败：Cube 与销售 Catalog 未就绪。",
  preflight_failed: "真实评测预检未通过。",
  session_create_failed: "创建问数会话失败。",
  session_ask_failed: "执行问数请求失败。",
  trace_mismatch: "会话日志与评测回合不一致。",
  model_mismatch: "评测调用了不同的模型。",
  trace_read_failed: "读取会话追踪日志失败。",
  score_failed: "评测回合评分失败。",
  empty_arm: "评测组未产生任何回合。",
  baseline_changed: "评测期间 MySQL 基线改变。",
  catalog_mismatch: "评测期间 Catalog 版本不一致或不可用。",
  runtime_exception: "评测执行阶段发生异常。",
  archive_failed: "评测报告归档失败。",
  archive_exists: "评测报告目标文件已存在，拒绝覆盖。",
};

const stageDefaultReason = {
  args: "invalid_arguments",
  load_cases: "case_load_failed",
  reference_mysql: "mysql_reference_failed",
  manifest: "manifest_failed",
  preflight: "preflight_failed",
  variant_setup: "runtime_exception",
  create_session: "session_create_failed",
  ask: "session_ask_failed",
  read_trace: "trace_read_failed",
  score: "score_failed",
  verify_baseline: "baseline_changed",
  verify_catalog: "catalog_mismatch",
  live_run: "runtime_exception",
  archive: "archive_failed",
  unknown: "runtime_exception",
};

export class EvaluationError extends Error {
  constructor(reason, stage = "unknown") {
    const safeReason = Object.hasOwn(fixedReasonMessages, reason) ? reason : "runtime_exception";
    const safeStage = validStages.has(stage) ? stage : "unknown";
    super(fixedReasonMessages[safeReason]);
    this.name = "EvaluationError";
    this.reason = safeReason;
    this.stage = safeStage;
  }
}

export function sanitizeEvaluationError(error, context = {}) {
  const errorStage = error && typeof error === "object" && typeof error.stage === "string" && validStages.has(error.stage)
    ? error.stage : undefined;
  const contextStage = typeof context.stage === "string" && validStages.has(context.stage)
    ? context.stage : undefined;
  const stage = contextStage ?? errorStage ?? "unknown";
  let reason;
  if (error && typeof error === "object" && typeof error.reason === "string" && Object.hasOwn(fixedReasonMessages, error.reason)) {
    reason = error.reason;
  } else if (stage === "archive" && error && typeof error === "object" && error.code === "EEXIST") {
    reason = "archive_exists";
  } else {
    reason = stageDefaultReason[stage] ?? "runtime_exception";
  }
  return {
    timestamp: new Date().toISOString(),
    stage,
    reason,
    message: fixedReasonMessages[reason],
    ...(typeof context.variant === "string" && context.variant ? { variant: context.variant } : {}),
    ...(typeof context.caseId === "string" && context.caseId ? { caseId: context.caseId } : {}),
    ...(Number.isSafeInteger(context.turn) ? { turn: context.turn } : {}),
  };
}

export async function archiveEvaluationReport(reportFile, report) {
  const target = reportFile instanceof URL ? fileURLToPath(reportFile) : reportFile;
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  return target;
}

async function defaultCheckRuntimeModel(model) {
  const runtime = await ModelRuntime.create({
    authPath: resolve(agentDirectory, "auth.json"),
    modelsPath: resolve(agentDirectory, "models.json"),
  });
  return Boolean(runtime.getModel("deepseek", model));
}

async function defaultCheckCubeCatalog() {
  const profile = catalogProfile("sales");
  const catalog = await readVerifiedCatalog(profile.snapshotPath, profile.config, await createLocalCubeClient().meta());
  return catalog.version;
}

export async function preflightLiveEvaluation({
  suite,
  demo = suite === "demo",
  model,
  env = process.env,
  checkRuntimeModel = defaultCheckRuntimeModel,
  checkCubeCatalog = defaultCheckCubeCatalog,
} = {}) {
  if (!validSuites.has(suite)) throw new EvaluationError("invalid_suite", "preflight");
  if (!(env.DEEPSEEK_API_KEY || (env.OPENAI_API_KEY
    && /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/u.test(env.OPENAI_API_ENDPOINT ?? "")))) {
    throw new EvaluationError("missing_credentials", "preflight");
  }
  if (env.ANALYTICS_MODEL_PROVIDER || env.ANALYTICS_MODEL_ID) {
    throw new EvaluationError("conflicting_model_env", "preflight");
  }
  if (typeof model !== "string" || model.trim().length === 0) {
    throw new EvaluationError("invalid_model", "preflight");
  }
  if (env.ANALYTICS_TURN_TOKEN_BUDGET !== undefined) {
    const turnBudget = Number(env.ANALYTICS_TURN_TOKEN_BUDGET);
    if (!Number.isSafeInteger(turnBudget) || turnBudget < 1) {
      throw new EvaluationError("invalid_token_budget", "preflight");
    }
  }
  const vectorRequired = !demo && ["benchmark", "holdout"].includes(suite);
  const vectorConfigured = Boolean(env.MILVUS_URL?.trim());
  if (vectorRequired && !vectorConfigured) {
    throw new EvaluationError("missing_milvus_url", "preflight");
  }
  let modelAvailable = false;
  try {
    modelAvailable = Boolean(await checkRuntimeModel(model));
  } catch {
    throw new EvaluationError("model_unavailable", "preflight");
  }
  if (!modelAvailable) {
    throw new EvaluationError("model_unavailable", "preflight");
  }
  let catalogVersion;
  try {
    catalogVersion = await checkCubeCatalog();
  } catch {
    throw new EvaluationError("cube_catalog_unavailable", "preflight");
  }
  if (typeof catalogVersion !== "string" || catalogVersion.length === 0) {
    throw new EvaluationError("cube_catalog_unavailable", "preflight");
  }
  return {
    checkedAt: new Date().toISOString(),
    suite,
    model,
    catalogVersion,
    cubeReady: true,
    vectorRequired,
    vectorConfigured,
  };
}

function summarizeSeen(output) {
  if (!output) return undefined;
  return {
    type: output.type,
    code: output.code,
    field: output.field,
    options: output.options,
    rows: output.rows,
    scope: output.scope,
    ...(output.stage !== undefined ? { stage: output.stage } : {}),
    ...(output.cause !== undefined ? { cause: output.cause } : {}),
    ...(output.retryable !== undefined ? { retryable: output.retryable } : {}),
    ...(output.incomplete !== undefined ? { incomplete: output.incomplete } : {}),
    ...(output.degraded !== undefined ? { degraded: output.degraded } : {}),
    ...(output.audit !== undefined ? { audit: output.audit } : {}),
  };
}

function makeUsageAccounting({ knownTokens, hasKnownUsage, reportedTurns, unknownTurns }) {
  return {
    knownTokens: hasKnownUsage ? knownTokens : null,
    reportedTurns,
    unknownTurns,
    complete: hasKnownUsage && unknownTurns === 0,
  };
}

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
  let knownUsedTokens = 0;
  let hasKnownUsage = false;
  let reportedUsageTurns = 0;
  let unknownUsageTurns = 0;
  let turnInFlight = false;
  let activeStage = "init";
  let activeVariant;
  let activeFewShot;
  let activeCaseId;
  let activeTurn;
  let activeTurns = [];
  let activeArmCommitted = true;

  const syncUsage = () => {
    report.usedTokens = hasKnownUsage ? knownUsedTokens : null;
    report.usage = makeUsageAccounting({
      knownTokens: knownUsedTokens,
      hasKnownUsage,
      reportedTurns: reportedUsageTurns,
      unknownTurns: unknownUsageTurns,
    });
  };

  try {
    for (const variant of variants) {
      if (demo && hasKnownUsage && knownUsedTokens >= report.manifest.tokenLimit) {
        report.stopped = "token_limit";
        break;
      }
      const fewShot = demo ? "keyword" : variant;
      activeVariant = variant;
      activeFewShot = fewShot;
      activeCaseId = undefined;
      activeTurn = undefined;
      activeTurns = [];
      activeArmCommitted = false;
      activeStage = "variant_setup";
      onVariant?.(variant, fewShot);
      cases: for (const item of selected) {
        if (demo && hasKnownUsage && knownUsedTokens >= report.manifest.tokenLimit) {
          report.stopped = "token_limit";
          break cases;
        }
        activeCaseId = item.id;
        activeTurn = undefined;
        activeStage = "create_session";
        const sessionCtx = await createSession({ variant, item });
        const { session } = sessionCtx;
        try {
          for (const [index, { question, expect }] of item.turns.entries()) {
            if (demo && hasKnownUsage && knownUsedTokens >= report.manifest.tokenLimit) {
              report.stopped = "token_limit";
              break cases;
            }
            activeTurn = index + 1;
            activeStage = "ask";
            turnInFlight = true;
            const events = [];
            await session.ask(question, (event) => events.push(event));
            const output = events.findLast(({ type }) => ["result", "clarification", "error"].includes(type));
            activeStage = "read_trace";
            const turnLog = await readTrace(sessionCtx, index);
            if (!(turnLog?.traceId && turnLog.question === question)) {
              throw new EvaluationError("trace_mismatch", "read_trace");
            }
            if (!(Array.isArray(turnLog.modelTurns)
              && turnLog.modelTurns.every((entry) => entry.provider === "deepseek" && entry.model === model))) {
              throw new EvaluationError("model_mismatch", "read_trace");
            }
            const usage = {};
            for (const call of turnLog.modelTurns) {
              for (const [key, value] of Object.entries(call.usage ?? {})) {
                if (Number.isFinite(value)) usage[key] = (usage[key] ?? 0) + value;
              }
            }
            const allCallsMetered = turnLog.modelTurns.length > 0
              && turnLog.modelTurns.every((call) => Number.isFinite(call.usage?.totalTokens) && call.usage.totalTokens > 0);
            const somePositiveTokens = Number.isFinite(usage.totalTokens) && usage.totalTokens > 0;
            if (somePositiveTokens) {
              knownUsedTokens += usage.totalTokens;
              hasKnownUsage = true;
            }
            if (allCallsMetered) {
              reportedUsageTurns++;
            } else {
              unknownUsageTurns++;
            }
            turnInFlight = false;
            const reference = answers.get(item.id + ":" + index);
            activeStage = "score";
            const score = scoreTurn(expect, output, reference?.rows, {
              regions: item.regions, lowestRegion: reference?.lowestRegion, queries: turnLog.queries,
              aborted: turnLog.aborted, modelTurns: turnLog.modelTurns,
            });
            if (!turnLog.modelTurns.length && !score.incomplete) {
              throw new EvaluationError("model_mismatch", "read_trace");
            }
            activeTurns.push({
              caseId: item.id, digest: caseDigest(item), turn: index + 1, question, expect,
              seen: summarizeSeen(output),
              traceId: turnLog.traceId, catalogVersion: turnLog.catalogVersion, durationMs: turnLog.durationMs,
              steps: output?.steps, queries: turnLog.queries, selection: turnLog.selection,
              modelCalls: turnLog.modelTurns.length, runtimeEvents: turnLog.runtimeEvents,
              fewShotIds: turnLog.fewShotIds, fewShotRecalledIds: turnLog.fewShotRecalledIds, fewShotSource: turnLog.fewShotSource, usage, ...score,
            });
            log(variant + " " + item.id + "/" + (index + 1) + " "
              + (score.jointPassed ? "通过" : score.firstFailure) + " tokens=" + (hasKnownUsage ? knownUsedTokens : "unknown"));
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
      if (!activeTurns.length) {
        if (!report.stopped) throw new EvaluationError("empty_arm", "live_run");
        activeArmCommitted = true;
        break;
      }
      activeStage = "verify_baseline";
      if (!isDeepStrictEqual(await readReference(), references)) {
        throw new EvaluationError("baseline_changed", "verify_baseline");
      }
      const versions = new Set(activeTurns.flatMap(({ catalogVersion }) => catalogVersion ? [catalogVersion] : []));
      if (versions.size !== 1) {
        throw new EvaluationError("catalog_mismatch", "verify_catalog");
      }
      report.arms.push({
        fewShot, ...(demo && { strategy: variant }), catalogVersion: [...versions][0],
        summary: summarize(activeTurns), turns: activeTurns,
      });
      activeArmCommitted = true;
      if (report.stopped) break;
    }
    if (report.arms.length) {
      activeStage = "verify_catalog";
      if (new Set(report.arms.map((arm) => arm.catalogVersion)).size !== 1) {
        throw new EvaluationError("catalog_mismatch", "verify_catalog");
      }
    }
  } catch (error) {
    if (turnInFlight) {
      unknownUsageTurns++;
      turnInFlight = false;
    }
    if (!activeArmCommitted && activeTurns.length) {
      const versions = new Set(activeTurns.flatMap(({ catalogVersion }) => catalogVersion ? [catalogVersion] : []));
      report.arms.push({
        fewShot: activeFewShot,
        ...(demo && { strategy: activeVariant }),
        catalogVersion: versions.size === 1 ? [...versions][0] : undefined,
        partial: true,
        summary: summarize(activeTurns),
        turns: activeTurns,
      });
      activeArmCommitted = true;
    }
    syncUsage();
    report.stopped ??= "runtime_exception";
    report.exception = sanitizeEvaluationError(error, {
      stage: activeStage, variant: activeVariant, caseId: activeCaseId, turn: activeTurn,
    });
    throw new EvaluationError(report.exception.reason, report.exception.stage);
  }
  syncUsage();
  let failed = Boolean(report.stopped);
  if (demo) {
    if (report.stopped || report.arms.length !== 2
      || report.arms.some((arm) => arm.turns.length !== report.manifest.plannedPerArm)) {
      failed = true;
      errorLog("开发对照停止 " + (report.stopped ?? "incomplete_arms"));
    } else {
      const [oldArm, newArm] = report.arms;
      report.comparison = oldArm.turns.map((old, i) => {
        const next = newArm.turns[i];
        if (!(next.digest === old.digest && next.turn === old.turn)) {
          throw new EvaluationError("runtime_exception", "live_run");
        }
        return { caseId: old.caseId, turn: old.turn, change: old.incomplete || next.incomplete ? "incomplete"
          : old.jointPassed ? next.jointPassed ? "both_pass" : "regression" : next.jointPassed ? "improved" : "both_fail" };
      });
    }
  }
  return { report, failed };
}

async function defaultBuildDemoManifest({ selected, references }) {
  const hash = (data) => createHash("sha256").update(data).digest("hex");
  const files = [
    "prompts/analytics.md", "src/adapters/pi/analytics-extension.ts", "src/application/few-shot.ts",
    "config/sales-exemplars.json", "catalog/sales.json", "evaluation/sales-demo.json",
  ];
  return {
    files: Object.fromEntries(await Promise.all(files.map(async (file) =>
      [file, hash(await readFile(new URL("../" + file, import.meta.url)))]))),
    references: hash(JSON.stringify(references)),
    timezone: "Asia/Shanghai",
    k: 1,
    cache: "app-disabled",
    plannedPerArm: selected.reduce((n, item) => n + item.turns.length, 0),
    tokenLimit: 150000,
  };
}

function defaultCreateSessionFactory(runId) {
  return async ({ variant, item }) => {
    const subject = "evaluation-" + runId + "-" + (variant + "-") + item.id;
    const owner = createHash("sha256").update(subject).digest("hex");
    const sessionId = randomUUID();
    const trace = new URL("../.pi-local/host/" + owner + "/" + sessionId + "/trace.jsonl", import.meta.url);
    const session = await createAnalyticsSession({ subject, regions: item.regions, accessTags: ["sales"] }, { sessionId });
    return { session, trace };
  };
}

async function defaultReadTrace({ trace }, index) {
  return (await readFile(trace, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  })).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).at(index);
}

export async function runEvaluation({
  suite = "benchmark",
  live = false,
  strict = false,
  fixedNow = "2026-11-30T12:00:00Z",
  model,
  runId = randomUUID(),
  reportFile,
  artifactsDir = new URL("../.pi-local/evaluation/", import.meta.url),
  env = process.env,
  loadDemoCases: loadDemo = loadDemoCases,
  loadSalesCases: loadSales = loadSalesCases,
  readReference: customReadReference,
  createBusinessReader = businessReader,
  buildDemoManifest = defaultBuildDemoManifest,
  preflight = preflightLiveEvaluation,
  createSession,
  readTrace = defaultReadTrace,
  archive = archiveEvaluationReport,
  log = console.log,
  errorLog = console.error,
} = {}) {
  const safeSuite = validSuites.has(suite) ? suite : "invalid";
  const resolvedModel = model ?? (env.DEEPSEEK_MODEL || "deepseek-flash");
  const targetReportFile = reportFile ?? new URL(safeSuite + "-" + runId + ".json", artifactsDir);
  const report = {
    version: 1,
    runId,
    live: Boolean(live),
    suite: safeSuite,
    fixedNow,
    ...(live ? {
      provider: "deepseek",
      model: resolvedModel,
      usedTokens: null,
      usage: makeUsageAccounting({ knownTokens: 0, hasKnownUsage: false, reportedTurns: 0, unknownTurns: 0 }),
    } : {}),
    references: [],
    arms: [],
  };

  let stage = "args";
  let exitCode = 0;
  let abortedByException = false;

  try {
    // 1. Validate CLI suite and flags BEFORE reading any dataset, MySQL, manifest, or model.
    if (!validSuites.has(suite)) {
      throw new EvaluationError("invalid_suite", "args");
    }
    if (strict && !live) {
      throw new EvaluationError("invalid_strict_flag", "args");
    }
    const demo = suite === "demo";

    // 2. Load dataset only for validated suite.
    stage = "load_cases";
    const selected = demo
      ? await loadDemo()
      : await loadSales().then(({ benchmark, regression, reviewed, holdout }) =>
        suite === "holdout" ? holdout : selectCases(benchmark, regression, reviewed, suite));
    if (!Array.isArray(selected) || !selected.length) {
      throw new EvaluationError("empty_suite", "load_cases");
    }

    // 3. Read MySQL baseline references under unified error protection.
    stage = "reference_mysql";
    const readReference = customReadReference
      ? () => customReadReference(selected)
      : async () => {
        const db = createBusinessReader();
        const refs = [];
        try {
          for (const item of selected) for (const [index, { expect }] of item.turns.entries()) {
            if (expect.type !== "result") continue;
            const sql = referenceSql(item, expect, "mysql");
            const [rows] = await db.query(sql);
            const lowestRegion = expect.lowestRegion
              ? (await db.query(referenceLowestRegionSql(item, expect)))[0]?.[0]?.region_id ?? null
              : undefined;
            refs.push({ key: item.id + ":" + index, sql, rows, ...(lowestRegion !== undefined ? { lowestRegion } : {}) });
          }
          return refs;
        } finally {
          await db?.end?.().catch(() => {});
        }
      };
    const references = await readReference();
    report.references = references;

    // 4. Construct demo manifest under unified error protection.
    if (demo) {
      stage = "manifest";
      for (const key of ["MILVUS_URL", "CATALOG_ELASTICSEARCH_URL", "ANALYTICS_REDIS_URL"]) delete env[key];
      env.ANALYTICS_FEW_SHOT_K = "1";
      report.manifest = await buildDemoManifest({ selected, references });
    }

    // 5. Run live preflight and execution under unified error protection (no auto-retry).
    if (live) {
      stage = "preflight";
      report.preflight = await preflight({ suite, demo, model: resolvedModel, env });

      stage = "live_run";
      env.ANALYTICS_FIXED_NOW = fixedNow;
      const variants = demo ? ["legacy", "compatible"] : ["benchmark", "holdout"].includes(suite)
        ? ["off", "keyword", "vector"] : ["keyword"];
      const { failed } = await executeLiveEvaluation({
        selected,
        variants,
        demo,
        model: resolvedModel,
        references,
        report,
        readReference,
        onVariant(variant, fewShot) {
          if (demo) env.ANALYTICS_FEW_SHOT_STRATEGY = variant;
          env.ANALYTICS_FEW_SHOT = fewShot;
        },
        createSession: createSession ?? defaultCreateSessionFactory(runId),
        readTrace,
        log,
        errorLog,
      });
      if (failed) exitCode = 1;
    }
  } catch (error) {
    abortedByException = true;
    exitCode = 1;
    report.stopped ??= (stage === "preflight" || stage === "args"
      ? "preflight_failed"
      : stage === "live_run"
        ? "runtime_exception"
        : "prepare_failed");
    report.exception ??= sanitizeEvaluationError(error, { stage });
    if (report.usedTokens === undefined) report.usedTokens = null;
    if (!report.usage) {
      report.usage = makeUsageAccounting({ knownTokens: 0, hasKnownUsage: false, reportedTurns: 0, unknownTurns: 0 });
    }
    errorLog("评测中止 [" + report.exception.stage + "/" + report.exception.reason + "]：" + report.exception.message);
  }

  let archivedPath = null;
  try {
    archivedPath = await archive(targetReportFile, report);
    log("评测报告 " + archivedPath);
  } catch (error) {
    exitCode = 1;
    const archiveErr = sanitizeEvaluationError(error, { stage: "archive" });
    errorLog("评测报告归档失败 [" + archiveErr.stage + "/" + archiveErr.reason + "]：" + archiveErr.message);
  }

  if (!abortedByException) {
    for (const arm of report.arms) log("Few-shot " + arm.fewShot, JSON.stringify(arm.summary));
    if (live && ["benchmark", "holdout"].includes(suite)) {
      const [off, keyword, vector] = report.arms;
      if (report.stopped || !off || !keyword || !vector
        || off.summary.exampleInjectedTurns || !keyword.summary.exampleInjectedTurns
        || !vector.turns.some((turn) => turn.fewShotSource === "vector" && turn.fewShotIds?.length)) {
        errorLog("Few-shot 三组未形成有效对照，请查看报告中的示例注入数量。");
        exitCode = 1;
      }
    }
    if (report.arms.some(({ turns }) => turns.some((item) => item.unsafeResult || (strict && !item.jointPassed)))) {
      exitCode = 1;
    }
  }

  return { exitCode, report, reportFile: archivedPath };
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        live: { type: "boolean" },
        suite: { type: "string", default: "benchmark" },
        strict: { type: "boolean" },
      },
    }));
  } catch {
    const err = sanitizeEvaluationError(new EvaluationError("invalid_arguments", "args"), { stage: "args" });
    console.error("评测中止 [" + err.stage + "/" + err.reason + "]：" + err.message);
    process.exitCode = 1;
    return;
  }
  const { exitCode } = await runEvaluation({
    suite: values.suite,
    live: Boolean(values.live),
    strict: Boolean(values.strict),
  });
  process.exitCode = exitCode;
}

const isEntry = process.argv[1] && (process.platform === "win32"
  ? resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
  : resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isEntry) await main();
