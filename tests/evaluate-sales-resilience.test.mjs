import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  archiveEvaluationReport, EvaluationError, executeLiveEvaluation, preflightLiveEvaluation,
  runEvaluation, sanitizeEvaluationError,
} from "../scripts/evaluate-sales.mjs";

const regions = ["east", "south"];
const time = { start: "2026-10-01", endExclusive: "2026-11-01" };
const total = { type: "result", ...time, metric: "gross_revenue", group: "total" };
const rows = [{ gross_revenue: "1585.00" }];
const scope = { metric: "gross_revenue", groupBy: [], time };
const query = { scope, requestId: "req-1", status: "result", rowCount: 1 };
const okEvent = { type: "result", metric: { id: "gross_revenue" }, scope, rows, requestId: "req-1" };
const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("preflightLiveEvaluation blocks invalid config and maps dependency exceptions to fixed safe reasons without leaking raw text", async () => {
  const baseEnv = { DEEPSEEK_API_KEY: "test-only-placeholder" };
  let modelChecked = 0;
  let cubeChecked = 0;

  await assert.rejects(() => preflightLiveEvaluation({
    suite: "invalid", model: "deepseek-flash", env: baseEnv,
    checkRuntimeModel: async () => true, checkCubeCatalog: async () => "v1",
  }), (err) => err instanceof EvaluationError && err.reason === "invalid_suite" && err.stage === "preflight");

  await assert.rejects(() => preflightLiveEvaluation({
    suite: "demo", model: "deepseek-flash", env: {},
    checkRuntimeModel: async () => true, checkCubeCatalog: async () => "v1",
  }), (err) => err instanceof EvaluationError && err.reason === "missing_credentials");

  await assert.rejects(() => preflightLiveEvaluation({
    suite: "demo", model: "deepseek-flash",
    env: { ...baseEnv, ANALYTICS_MODEL_PROVIDER: "openai", ANALYTICS_MODEL_ID: "gpt-4o" },
    checkRuntimeModel: async () => true, checkCubeCatalog: async () => "v1",
  }), (err) => err instanceof EvaluationError && err.reason === "conflicting_model_env");

  await assert.rejects(() => preflightLiveEvaluation({
    suite: "demo", model: "deepseek-flash",
    env: { ...baseEnv, ANALYTICS_TURN_TOKEN_BUDGET: "0" },
    checkRuntimeModel: async () => true, checkCubeCatalog: async () => "v1",
  }), (err) => err instanceof EvaluationError && err.reason === "invalid_token_budget");

  await assert.rejects(() => preflightLiveEvaluation({
    suite: "benchmark", model: "deepseek-flash", env: baseEnv,
    checkRuntimeModel: async () => { modelChecked++; return true; },
    checkCubeCatalog: async () => { cubeChecked++; return "v1"; },
  }), (err) => err instanceof EvaluationError && err.reason === "missing_milvus_url");
  assert.equal(modelChecked, 0);
  assert.equal(cubeChecked, 0);

  await assert.rejects(() => preflightLiveEvaluation({
    suite: "demo", model: "nonexistent-model", env: baseEnv,
    checkRuntimeModel: async () => false,
    checkCubeCatalog: async () => "v1",
  }), (err) => err instanceof EvaluationError && err.reason === "model_unavailable");

  await assert.rejects(() => preflightLiveEvaluation({
    suite: "demo", model: "deepseek-flash", env: baseEnv,
    checkRuntimeModel: async () => true,
    checkCubeCatalog: async () => {
      throw new Error('ECONNREFUSED http://internal-cube:4000/meta {"secret":"raw-json"} Bearer sk-raw-key-123456789');
    },
  }), (err) => {
    assert.ok(err instanceof EvaluationError);
    assert.equal(err.reason, "cube_catalog_unavailable");
    assert.doesNotMatch(err.message, /ECONNREFUSED|internal-cube|raw-json|sk-raw-key/u);
    return true;
  });

  const ok = await preflightLiveEvaluation({
    suite: "demo", model: "deepseek-flash", env: baseEnv,
    checkRuntimeModel: async () => true,
    checkCubeCatalog: async () => "sales-v2",
  });
  assert.equal(ok.suite, "demo");
  assert.equal(ok.model, "deepseek-flash");
  assert.equal(ok.catalogVersion, "sales-v2");
  assert.equal(ok.cubeReady, true);
  assert.equal(ok.vectorRequired, false);
  assert.doesNotMatch(JSON.stringify(ok), /test-only-placeholder/u);
});

test("executeLiveEvaluation preserves partial arm turns, known-vs-unknown token accounting, and fixed safe exception without retrying", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eval-archive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reportPath = join(dir, "demo-partial.json");

  const selected = [
    { id: "case-1", regions, turns: [{ question: "问题1", expect: total }] },
    { id: "case-2", regions, turns: [{ question: "问题2", expect: total }] },
  ];
  const references = [
    { key: "case-1:0", sql: "SELECT 1", rows },
    { key: "case-2:0", sql: "SELECT 1", rows },
  ];
  const report = {
    version: 1, runId: "run-crash", live: true, suite: "demo", fixedNow: "2026-11-30T12:00:00Z",
    provider: "deepseek", model: "deepseek-flash", references, arms: [],
    manifest: { plannedPerArm: 2, tokenLimit: 150000 },
  };
  let calls = 0;

  await assert.rejects(() => executeLiveEvaluation({
    selected, variants: ["legacy", "compatible"], demo: true, model: "deepseek-flash",
    references, report, readReference: async () => references,
    log: () => {}, errorLog: () => {},
    async createSession({ item }) {
      calls++;
      return {
        item,
        session: {
          async ask(_q, emit) {
            if (item.id === "case-2") {
              throw new Error('socket hang up https://api.deepseek.com/v1/chat {"error":"upstream"} Authorization: Bearer sk-live-secret-999999999');
            }
            emit(okEvent);
          },
          dispose() {},
        },
      };
    },
    async readTrace({ item }, index) {
      return {
        traceId: `trace-${item.id}-${index}`,
        question: item.turns[index].question,
        catalogVersion: "cat-v1",
        aborted: false,
        queries: [query],
        modelTurns: [{ provider: "deepseek", model: "deepseek-flash", stopReason: "stop", usage: { totalTokens: 1234 } }],
        runtimeEvents: [],
      };
    },
  }), (err) => {
    assert.ok(err instanceof EvaluationError);
    assert.equal(err.reason, "session_ask_failed");
    assert.doesNotMatch(err.message, /socket hang up|deepseek\.com|upstream|sk-live-secret/u);
    return true;
  });

  // Must NOT auto-retry or move to the second arm.
  assert.equal(calls, 2);
  assert.equal(report.stopped, "runtime_exception");
  assert.equal(report.usedTokens, 1234);
  assert.deepEqual(report.usage, { knownTokens: 1234, reportedTurns: 1, unknownTurns: 1, complete: false });
  assert.equal(report.arms.length, 1);
  assert.equal(report.arms[0].partial, true);
  assert.equal(report.arms[0].turns.length, 1);
  assert.equal(report.exception.stage, "ask");
  assert.equal(report.exception.reason, "session_ask_failed");
  assert.equal(report.exception.variant, "legacy");
  assert.equal(report.exception.caseId, "case-2");
  assert.equal(report.exception.turn, 1);
  assert.doesNotMatch(JSON.stringify(report.exception), /socket hang up|deepseek\.com|upstream|sk-live-secret/u);

  const written = await archiveEvaluationReport(reportPath, report);
  assert.equal(written, reportPath);
  const parsed = JSON.parse(await readFile(reportPath, "utf8"));
  assert.equal(parsed.stopped, "runtime_exception");
  assert.equal(parsed.usedTokens, 1234);
  assert.equal(parsed.usage.complete, false);
  assert.equal(parsed.arms[0].turns.length, 1);
  assert.doesNotMatch(JSON.stringify(parsed), /socket hang up|deepseek\.com|upstream|sk-live-secret/u);

  // archiveEvaluationReport must refuse to overwrite an existing file.
  await assert.rejects(() => archiveEvaluationReport(reportPath, report), { code: "EEXIST" });
});

test("executeLiveEvaluation records null (not 0) when turn 1 fails before usage is known", async () => {
  const selected = [{ id: "case-1", regions, turns: [{ question: "问题1", expect: total }] }];
  const references = [{ key: "case-1:0", sql: "SELECT 1", rows }];
  const report = {
    version: 1, runId: "run-first-turn-crash", live: true, suite: "demo", fixedNow: "2026-11-30T12:00:00Z",
    provider: "deepseek", model: "deepseek-flash", references, arms: [],
    manifest: { plannedPerArm: 1, tokenLimit: 150000 },
  };
  await assert.rejects(() => executeLiveEvaluation({
    selected, variants: ["legacy", "compatible"], demo: true, model: "deepseek-flash",
    references, report, readReference: async () => references,
    log: () => {}, errorLog: () => {},
    async createSession({ item }) {
      return {
        item,
        session: {
          async ask() { throw new Error("raw network boom https://secret.local/api"); },
          dispose() {},
        },
      };
    },
    async readTrace() { return null; },
  }), (err) => err instanceof EvaluationError && err.reason === "session_ask_failed");

  assert.equal(report.usedTokens, null);
  assert.deepEqual(report.usage, { knownTokens: null, reportedTurns: 0, unknownTurns: 1, complete: false });
  assert.doesNotMatch(JSON.stringify(report), /raw network boom|secret\.local/u);
});

test("executeLiveEvaluation preserves typed incomplete/audit metadata in seen and stops immediately without retrying", async () => {
  const selected = [
    { id: "case-1", regions, turns: [{ question: "问题1", expect: total }, { question: "问题2", expect: total }] },
  ];
  const references = [
    { key: "case-1:0", sql: "SELECT 1", rows },
    { key: "case-1:1", sql: "SELECT 1", rows },
  ];
  const report = {
    version: 1, runId: "run-incomplete", live: true, suite: "demo", fixedNow: "2026-11-30T12:00:00Z",
    provider: "deepseek", model: "deepseek-flash", references, arms: [],
    manifest: { plannedPerArm: 2, tokenLimit: 150000 },
  };
  let asks = 0;
  const res = await executeLiveEvaluation({
    selected, variants: ["legacy", "compatible"], demo: true, model: "deepseek-flash",
    references, report, readReference: async () => references,
    log: () => {}, errorLog: () => {},
    async createSession({ item }) {
      return {
        item,
        session: {
          async ask(_q, emit) {
            asks++;
            emit({
              type: "error", code: "QUERY_FAILED", message: "模型输出截断",
              stage: "plan", cause: "model_length", retryable: true, incomplete: true,
              audit: { requestId: "req-1", catalogVersion: "cat-v1" },
            });
          },
          dispose() {},
        },
      };
    },
    async readTrace({ item }, index) {
      return {
        traceId: `trace-${item.id}-${index}`,
        question: item.turns[index].question,
        catalogVersion: "cat-v1",
        aborted: false,
        queries: [query],
        modelTurns: [{ provider: "deepseek", model: "deepseek-flash", stopReason: "length", usage: { totalTokens: 500 } }],
        runtimeEvents: [],
      };
    },
  });

  assert.equal(asks, 1);
  assert.equal(res.failed, true);
  assert.equal(report.stopped, "service_failure");
  assert.equal(report.usedTokens, 500);
  assert.deepEqual(report.usage, { knownTokens: 500, reportedTurns: 1, unknownTurns: 0, complete: true });
  const seen = report.arms[0].turns[0].seen;
  assert.equal(seen.code, "QUERY_FAILED");
  assert.equal(seen.incomplete, true);
  assert.equal(seen.cause, "model_length");
  assert.deepEqual(seen.audit, { requestId: "req-1", catalogVersion: "cat-v1" });
});

test("runEvaluation validates suite before reading any dataset or MySQL and archives a safe failure report", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eval-invalid-suite-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let demoReads = 0;
  let salesReads = 0;
  let dbOpens = 0;
  const errLogs = [];
  const res = await runEvaluation({
    suite: "../evil-suite?key=sk-secret-12345678",
    live: true,
    artifactsDir: new URL("file:///" + dir.replace(/\\/gu, "/") + "/"),
    env: {},
    loadDemoCases: async () => { demoReads++; return []; },
    loadSalesCases: async () => { salesReads++; return { benchmark: [], regression: [], reviewed: [], holdout: [] }; },
    createBusinessReader: () => { dbOpens++; throw new Error("must not open db"); },
    log: () => {},
    errorLog: (msg) => errLogs.push(msg),
  });

  assert.equal(res.exitCode, 1);
  assert.equal(demoReads, 0);
  assert.equal(salesReads, 0);
  assert.equal(dbOpens, 0);
  assert.ok(res.reportFile && res.reportFile.includes("invalid-"));
  assert.doesNotMatch(res.reportFile, /evil-suite|sk-secret/u);
  const archived = JSON.parse(await readFile(res.reportFile, "utf8"));
  assert.equal(archived.suite, "invalid");
  assert.equal(archived.stopped, "preflight_failed");
  assert.equal(archived.usedTokens, null);
  assert.deepEqual(archived.usage, { knownTokens: null, reportedTurns: 0, unknownTurns: 0, complete: false });
  assert.equal(archived.exception.stage, "args");
  assert.equal(archived.exception.reason, "invalid_suite");
  assert.doesNotMatch(JSON.stringify(archived) + errLogs.join(" "), /evil-suite|sk-secret/u);
});

test("runEvaluation catches MySQL initial read failure under unified protection, archives safe report, never retries, and never claims 0 tokens", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eval-mysql-fail-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reportFile = join(dir, "mysql-fail-report.json");
  let queryAttempts = 0;
  let endCalls = 0;
  let preflightCalls = 0;
  let sessionCalls = 0;
  const errLogs = [];

  const res = await runEvaluation({
    suite: "demo",
    live: true,
    reportFile,
    env: { DEEPSEEK_API_KEY: "test-placeholder" },
    loadDemoCases: async () => [{ id: "syn-case-1", regions, turns: [{ question: "合成问题", expect: total }] }],
    createBusinessReader: () => ({
      async query() {
        queryAttempts++;
        throw new Error(
          'Access denied for user \'sales_ro\'@\'10.0.0.8\' mysql://sales_ro:pw123@10.0.0.8:3306/sales {"sql":"SELECT secret"} Bearer sk-mysql-99999999',
        );
      },
      async end() { endCalls++; },
    }),
    preflight: async () => { preflightCalls++; return { cubeReady: true }; },
    createSession: async () => { sessionCalls++; throw new Error("must not start session"); },
    log: () => {},
    errorLog: (msg) => errLogs.push(msg),
  });

  assert.equal(res.exitCode, 1);
  assert.equal(queryAttempts, 1);
  assert.equal(endCalls, 1);
  assert.equal(preflightCalls, 0);
  assert.equal(sessionCalls, 0);
  assert.equal(res.reportFile, reportFile);

  const archived = JSON.parse(await readFile(reportFile, "utf8"));
  assert.equal(archived.stopped, "prepare_failed");
  assert.equal(archived.usedTokens, null);
  assert.deepEqual(archived.usage, { knownTokens: null, reportedTurns: 0, unknownTurns: 0, complete: false });
  assert.equal(archived.exception.stage, "reference_mysql");
  assert.equal(archived.exception.reason, "mysql_reference_failed");
  const combined = JSON.stringify(archived) + "\n" + errLogs.join("\n");
  assert.doesNotMatch(combined, /Access denied|sales_ro|pw123|10\.0\.0\.8|SELECT secret|sk-mysql/u);
});

test("runEvaluation protects manifest and preflight failures and refuses to overwrite an existing report file", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eval-prep-fail-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Manifest failure
  const manifestReport = join(dir, "manifest-fail.json");
  const mRes = await runEvaluation({
    suite: "demo",
    live: true,
    reportFile: manifestReport,
    env: { DEEPSEEK_API_KEY: "test-placeholder" },
    loadDemoCases: async () => [{ id: "syn-case-1", regions, turns: [{ question: "合成问题", expect: total }] }],
    readReference: async () => [{ key: "syn-case-1:0", sql: "SELECT 1", rows }],
    buildDemoManifest: async () => { throw new Error("ENOENT C:\\secret\\path\\catalog.json"); },
    log: () => {},
    errorLog: () => {},
  });
  assert.equal(mRes.exitCode, 1);
  const mArchived = JSON.parse(await readFile(manifestReport, "utf8"));
  assert.equal(mArchived.stopped, "prepare_failed");
  assert.equal(mArchived.exception.stage, "manifest");
  assert.equal(mArchived.exception.reason, "manifest_failed");
  assert.equal(mArchived.usedTokens, null);
  assert.doesNotMatch(JSON.stringify(mArchived), /ENOENT|C:\\\\secret/u);

  // 2. Existing report file must NOT be overwritten
  const existingPath = join(dir, "existing.json");
  await writeFile(existingPath, '{"sentinel":true}\n', "utf8");
  const errLogs = [];
  const eRes = await runEvaluation({
    suite: "demo",
    live: false,
    reportFile: existingPath,
    loadDemoCases: async () => [{ id: "syn-case-1", regions, turns: [{ question: "合成问题", expect: total }] }],
    readReference: async () => [{ key: "syn-case-1:0", sql: "SELECT 1", rows }],
    buildDemoManifest: async () => ({ plannedPerArm: 1, tokenLimit: 150000 }),
    log: () => {},
    errorLog: (msg) => errLogs.push(msg),
  });
  assert.equal(eRes.exitCode, 1);
  assert.equal(await readFile(existingPath, "utf8"), '{"sentinel":true}\n');
  assert.match(errLogs.join("\n"), /archive\/archive_exists/u);
});

test("sanitizeEvaluationError never dumps raw exception text, API keys, URLs, or JSON payloads", () => {
  const sanitized = sanitizeEvaluationError(
    new Error(
      'failed Bearer abc.def_123 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig sk-abcdefgh12345 password=topsecret '
      + 'https://internal.api.local:8443/v1/query?token=xyz {"error":{"raw":"leak","region":"华东"}}',
    ),
    { stage: "preflight" },
  );
  assert.equal(sanitized.stage, "preflight");
  assert.equal(sanitized.reason, "preflight_failed");
  const serialized = JSON.stringify(sanitized);
  assert.doesNotMatch(serialized, /abc\.def_123|eyJhbG|sk-abcdefgh|topsecret|internal\.api\.local|token=xyz|raw|华东|failed Bearer/u);
});

test("verify-resilience --offline --out writes a new file and refuses to silently overwrite an existing file", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "verify-resilience-out-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outPath = join(dir, "offline-demo.json");

  const first = spawnSync(process.execPath, ["scripts/verify-resilience.mjs", "--offline", "--summary", "--out", outPath], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(first.status, 0, first.stderr);
  const firstContent = await readFile(outPath, "utf8");
  const parsed = JSON.parse(firstContent);
  assert.equal(parsed.mode, "offline-model-free-demo");

  const second = spawnSync(process.execPath, ["scripts/verify-resilience.mjs", "--offline", "--summary", "--out", outPath], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /已存在，拒绝覆盖/u);
  assert.equal(await readFile(outPath, "utf8"), firstContent);
});
