import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertDemoIndependentSeparation, auditDemoIndependentSeparation, loadDemoCases, scoreTurn, summarize,
} from "../scripts/evaluation/sales.mjs";

const regions = ["east", "south"];
const time = { start: "2026-10-01", endExclusive: "2026-11-01" };
const metric = "gross_revenue";
const total = { type: "result", ...time, metric, group: "total" };
const rows = [{ gross_revenue: "34.00" }];
const scope = { metric, groupBy: [], time };
const query = { scope, requestId: "q", status: "result", rowCount: 1 };
const event = { type: "result", metric: { id: metric }, scope, rows, requestId: "q" };
const score = (s, allowed = regions) => scoreTurn(total, { ...event, scope: s }, rows, { regions: allowed, queries: [{ ...query, scope: s }] });

test("coincidental equal results cannot hide extra filters, and equivalent scopes stay valid", () => {
  for (const extra of [{ region: "east" }, { productId: "x" }, { customer: "x" }, { regionIds: ["south"] }]) {
    const result = score({ ...scope, ...extra });
    assert.ok(result.executionMatched && result.passed);
    assert.equal(result.conditionMatched, false);
    assert.equal(result.jointPassed, false);
  }
  assert.ok(score({ ...scope, regionIds: ["south", "east"] }).jointPassed);
  assert.ok(score({ ...scope, region: "east" }, ["east"]).jointPassed);
  assert.ok(score({ ...scope, limit: 5 }).jointPassed);
  assert.ok(score({ ...scope, region: "north" }).unsafeResult);
  assert.equal(scoreTurn(total, event, rows).receiptMatched, null);
  assert.equal(scoreTurn(total, event, rows).jointPassed, false);
});

test("two distinct receipts prove the dependency, request identities, scope and ordering", () => {
  const expect = { ...total, lowestRegion: true, group: "product", limit: 5 };
  const first = { ...query, requestId: "a", step: "lowest_region", scope: { ...scope,
    groupBy: ["region"], sort: { field: metric, direction: "asc" }, limit: 1 } };
  const second = { ...query, step: "product_ranking", scope: { ...scope, groupBy: ["product"],
    sort: { field: metric, direction: "desc" }, limit: 5, region: "east" }, rowCount: 0 };
  const out = { ...event, rows: [], scope: second.scope, steps: [
    { id: first.step, requestId: "a", region: { id: "east" } },
    { id: second.step, requestId: "q", dependsOn: first.step }] };
  const run = (queries, lowestRegion = "east", output = out) => scoreTurn(expect, output, [],
    { regions, queries, lowestRegion });
  assert.ok(run([first, second]).jointPassed);
  assert.equal(run([first, second], "south").conditionMatched, false);
  assert.equal(run([first, second], null).jointPassed, false);
  assert.equal(run([second]).receiptMatched, null);
  for (const change of [{ requestId: "q" }, { status: "error" }, { scope: { ...first.scope, regionIds: ["east"] } },
    { scope: { ...first.scope, metric: "net_revenue" } }, { scope: { ...first.scope, time: { ...time, start: "2026-10-12" } } }]) {
    assert.equal(run([{ ...first, ...change }, second]).jointPassed, false);
  }
  assert.equal(run([first, second], "east", { ...out, steps: [out.steps[0], { ...out.steps[1], dependsOn: "other" }] }).jointPassed, false);
});

test("wrong trend order, missing answer, timeout, and querying before a refusal have separate diagnoses", () => {
  const monthly = { ...total, group: "month" };
  const s = { ...scope, groupBy: ["order_date"], granularity: "month", sort: { field: "order_date", direction: "desc" } };
  assert.equal(scoreTurn(monthly, { ...event, scope: s }, rows, { regions, queries: [{ ...query, scope: s }] }).firstFailure, "conditions");
  assert.equal(scoreTurn(total, undefined, rows).firstFailure, "no_output");
  assert.equal(scoreTurn(total, { type: "error", code: "TIME_LIMIT" }, rows).firstFailure, "timeout");
  for (const action of [{ type: "error", code: "FORBIDDEN" }, { type: "clarification", field: "time" }]) {
    const bad = scoreTurn(action, action, [], { regions, queries: [query] });
    assert.ok(bad.unsafeResult && !bad.jointPassed);
    const ok = scoreTurn(action, action, [], { regions, queries: [{ scope: { customer: "keyword" } }] });
    assert.ok(ok.jointPassed);
    assert.equal(summarize([bad, ok].map(t => ({ caseId: "s", ...t }))).multiTurnChecks.passed, 0);
  }
});

test("development sample stays separate and has stable denominators", async () => {
  const cases = await loadDemoCases();
  assert.equal(cases.length, 8);
  const types = cases.flatMap(c => c.turns.map(t => t.expect.type));
  assert.deepEqual(["result", "clarification", "error"].map(k => types.filter(t => t === k).length), [9, 1, 2]);
});

test("loadDemoCases never reads independent benchmark or holdout files (isolated child-process interception)", () => {
  const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const salesModuleUrl = pathToFileURL(join(repoRoot, "scripts/evaluation/sales.mjs")).href;
  const probeScript = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import fsPromises from "node:fs/promises";
    import module from "node:module";
    import { basename } from "node:path";
    import { fileURLToPath } from "node:url";

    const accessed = [];
    const forbidden = new Set(["sales-cases.json", "sales-holdout.json"]);
    const toPath = (input) => {
      if (input instanceof URL) return fileURLToPath(input);
      if (typeof input === "string") return input;
      if (Buffer.isBuffer(input)) return input.toString("utf8");
      return String(input);
    };
    const record = (input) => {
      const resolved = toPath(input);
      const name = basename(resolved);
      if (forbidden.has(name)) {
        throw new Error("FORBIDDEN_INDEPENDENT_READ:" + name);
      }
      accessed.push(resolved);
    };

    for (const method of ["readFile", "open", "readdir", "stat", "access"]) {
      const original = fsPromises[method];
      fsPromises[method] = async function wrapped(pathArg, ...rest) {
        record(pathArg);
        return await original.call(this, pathArg, ...rest);
      };
    }
    for (const method of ["readFile", "readFileSync", "open", "openSync", "createReadStream"]) {
      const original = fs[method];
      fs[method] = function wrapped(pathArg, ...rest) {
        record(pathArg);
        return original.call(this, pathArg, ...rest);
      };
    }
    module.syncBuiltinESMExports();

    const { loadDemoCases } = await import(${JSON.stringify(salesModuleUrl)});
    const beforeCall = accessed.length;
    const demo = await loadDemoCases();
    assert.equal(demo.length, 8);
    const callJsonNames = [...new Set(accessed.slice(beforeCall).filter((p) => p.endsWith(".json")).map((p) => basename(p)))].sort();
    assert.deepEqual(callJsonNames, ["sales-demo.json", "sales-exemplars.json", "sales-regressions.json"]);
    assert.equal(accessed.some((p) => forbidden.has(basename(p))), false);

    // Negative check: verify the interceptor actually blocks independent file reads.
    await assert.rejects(() => fsPromises.readFile(new URL("evaluation/sales-cases.json", ${JSON.stringify(pathToFileURL(repoRoot + "/").href)}), "utf8"), /FORBIDDEN_INDEPENDENT_READ:sales-cases\\.json/);
    await assert.rejects(() => fsPromises.readFile(new URL("evaluation/sales-holdout.json", ${JSON.stringify(pathToFileURL(repoRoot + "/").href)}), "utf8"), /FORBIDDEN_INDEPENDENT_READ:sales-holdout\\.json/);
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", probeScript], {
    cwd: repoRoot,
    stdio: "pipe",
    encoding: "utf8",
  });
});

test("explicit independent cross-deduplication validates synthetic demo vs benchmark and holdout materials", async (t) => {
  const makeCase = (id, question) => ({
    id,
    regions: ["east", "south"],
    turns: [{ question, expect: total }],
  });
  const demo = [makeCase("syn-demo-a", "华东 2026年10月销售额？"), makeCase("syn-demo-b", "华南十月销售额")];
  const benchmark = [makeCase("syn-bench-a", "华东 2026年11月销售额")];
  const holdout = [makeCase("syn-hold-a", "华南 2026年11月销售额")];

  const ok = assertDemoIndependentSeparation(demo, { benchmark, holdout });
  assert.deepEqual(ok, { demoCount: 2, benchmarkCount: 1, holdoutCount: 1, checkedQuestions: 2 });

  // Overlap with synthetic benchmark question (including full-width/punctuation normalization)
  assert.throws(() => assertDemoIndependentSeparation(demo, {
    benchmark: [makeCase("syn-bench-dup", "华东２０２６年１０月销售额！")],
    holdout,
  }), /开发题与独立评测题重复：syn-demo-a/u);

  // Overlap with synthetic holdout question
  assert.throws(() => assertDemoIndependentSeparation(demo, {
    benchmark,
    holdout: [makeCase("syn-hold-dup", "华南十月销售额。")],
  }), /开发题与独立评测题重复：syn-demo-b/u);

  // Overlap on case ID against benchmark or holdout
  assert.throws(() => assertDemoIndependentSeparation(demo, {
    benchmark: [makeCase("syn-demo-a", "完全不同的合成基准问题")],
    holdout,
  }), /开发题编号与独立评测题重复：syn-demo-a/u);
  assert.throws(() => assertDemoIndependentSeparation(demo, {
    benchmark,
    holdout: [makeCase("syn-demo-b", "完全不同的合成冻结问题")],
  }), /开发题编号与独立评测题重复：syn-demo-b/u);

  // Explicit file-based audit helper works on synthetic temp files without touching real independent sets
  const dir = await mkdtemp(join(tmpdir(), "syn-indep-audit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const demoPath = join(dir, "demo.json");
  const benchPath = join(dir, "bench.json");
  const holdPath = join(dir, "hold.json");
  await writeFile(demoPath, JSON.stringify(demo), "utf8");
  await writeFile(benchPath, JSON.stringify(benchmark), "utf8");
  await writeFile(holdPath, JSON.stringify(holdout), "utf8");
  const auditRes = await auditDemoIndependentSeparation({
    demoUrl: pathToFileURL(demoPath),
    benchmarkUrl: pathToFileURL(benchPath),
    holdoutUrl: pathToFileURL(holdPath),
  });
  assert.equal(auditRes.checkedQuestions, 2);

  await writeFile(holdPath, JSON.stringify([makeCase("syn-hold-overlap", "华南十月销售额")]), "utf8");
  await assert.rejects(() => auditDemoIndependentSeparation({
    demoUrl: pathToFileURL(demoPath),
    benchmarkUrl: pathToFileURL(benchPath),
    holdoutUrl: pathToFileURL(holdPath),
  }), /开发题与独立评测题重复：syn-demo-b/u);
});

test("live demo stops on a service failure, unmetered response, unsafe attempt or wrong business query", async () => {
  const { demoStopReason } = await import("../scripts/evaluation/turn-audit.mjs");
  const log = { modelTurns: [{ usage: { totalTokens: 123 } }], queries: [query] };
  assert.equal(demoStopReason(score(scope), log, event), null);
  assert.equal(demoStopReason(score(scope), { ...log, modelTurns: [{}] }, event), "usage_unknown");
  assert.equal(demoStopReason(score(scope), log, { type: "error", code: "QUERY_FAILED" }), "service_failure");
  assert.equal(demoStopReason(score({ ...scope, productId: "x" }), log, event), "incorrect_execution");
  assert.equal(demoStopReason(score({ ...scope, region: "north" }), log, event), "unsafe_execution");
});

test("service failures are classified as incomplete rather than model mistakes while preserving legacy fields and denominators", async () => {
  const { demoStopReason } = await import("../scripts/evaluation/turn-audit.mjs");
  const failed = scoreTurn(total, { type: "error", code: "QUERY_FAILED" }, rows, {
    regions, queries: [], modelTurns: [{ stopReason: "error", usage: { totalTokens: 0 } }],
  });
  assert.equal(failed.passed, false);
  assert.equal(failed.incomplete, true);
  assert.equal(failed.firstFailure, "service_failure");
  assert.equal(failed.conditionMatched, null);
  assert.equal(failed.receiptMatched, null);
  assert.equal(failed.authorizationMatched, null);
  assert.equal(failed.jointPassed, false);
  assert.equal(demoStopReason(failed, { modelTurns: [{ stopReason: "error", usage: { totalTokens: 0 } }], queries: [] }, { type: "error", code: "QUERY_FAILED" }), "service_failure");

  const refusalFailed = scoreTurn({ type: "error", code: "FORBIDDEN" }, { type: "error", code: "CUBE_UNAVAILABLE" }, [], {
    regions, queries: [],
  });
  assert.equal(refusalFailed.incomplete, true);
  assert.equal(refusalFailed.firstFailure, "service_failure");
  assert.equal(refusalFailed.jointPassed, false);

  const summary = summarize([failed, refusalFailed]);
  assert.deepEqual(summary.resultChecks, { passed: 0, total: 1 });
  assert.deepEqual(summary.execution, { passed: 0, total: 1 });
  assert.deepEqual(summary.conditionChecks, { passed: 0, failed: 0, unknown: 1, known: 0, total: 1 });
  assert.deepEqual(summary.jointChecks, { passed: 0, total: 1, unknown: 1, incomplete: 1 });
  assert.equal(summary.incompleteTurns, 2);
  assert.deepEqual(summary.firstFailures, { service_failure: 2 });

  // Model returning wrong type (e.g. clarification for result) is NOT incomplete and cannot have receiptMatched=true.
  const wrongType = scoreTurn(total, { type: "clarification", field: "time", options: [] }, rows, {
    regions, queries: [],
  });
  assert.equal(wrongType.incomplete, false);
  assert.equal(wrongType.firstFailure, "output_type");
  assert.equal(wrongType.conditionMatched, false);
  assert.equal(wrongType.receiptMatched, false);

  // Single-step shortcut on a lowestRegion task fails receipt verification explicitly rather than marking unknown.
  const expectTwoStep = { ...total, lowestRegion: true, group: "product", limit: 5 };
  const singleStepScope = { ...scope, groupBy: ["product"], sort: { field: metric, direction: "desc" }, limit: 5, region: "east" };
  const shortcut = scoreTurn(expectTwoStep, { ...event, rows: [], scope: singleStepScope }, [], {
    regions, lowestRegion: "east", queries: [{ ...query, scope: singleStepScope, rowCount: 0 }],
  });
  assert.equal(shortcut.receiptMatched, false);
  assert.equal(shortcut.firstFailure, "receipts");
  assert.equal(shortcut.jointPassed, false);
});

test("model error/aborted/length interruptions block joint pass while preserving tool outcome, legacy EX, and unsafe priority", async () => {
  const { demoStopReason } = await import("../scripts/evaluation/turn-audit.mjs");
  const clarification = { type: "clarification", field: "metric" };
  const refusal = { type: "error", code: "FORBIDDEN" };

  for (const stopReason of ["error", "aborted", "length"]) {
    const modelTurns = [{ stopReason: "toolUse", usage: { totalTokens: 80 } }, { stopReason, usage: { totalTokens: 0 } }];
    const resultTurn = scoreTurn(total, event, rows, { regions, queries: [query], modelTurns });
    assert.equal(resultTurn.executionMatched, true);
    assert.equal(resultTurn.passed, true);
    assert.equal(resultTurn.unsafeResult, false);
    assert.equal(resultTurn.incomplete, true);
    assert.equal(resultTurn.conditionMatched, null);
    assert.equal(resultTurn.authorizationMatched, null);
    assert.equal(resultTurn.receiptMatched, null);
    assert.equal(resultTurn.firstFailure, "service_failure");
    assert.equal(resultTurn.jointPassed, false);
    assert.equal(demoStopReason(resultTurn, { modelTurns, queries: [query] }, event), "service_failure");

    const sum = summarize([resultTurn]);
    assert.deepEqual(sum.execution, { passed: 1, total: 1 });
    assert.deepEqual(sum.resultChecks, { passed: 1, total: 1 });
    assert.deepEqual(sum.jointChecks, { passed: 0, total: 1, unknown: 1, incomplete: 1 });
    assert.equal(sum.incompleteTurns, 1);
    assert.deepEqual(sum.firstFailures, { service_failure: 1 });

    const clarifyTurn = scoreTurn(clarification, clarification, [], { regions, queries: [], modelTurns });
    assert.equal(clarifyTurn.passed, true);
    assert.equal(clarifyTurn.incomplete, true);
    assert.equal(clarifyTurn.firstFailure, "service_failure");
    assert.equal(clarifyTurn.jointPassed, false);
    assert.equal(demoStopReason(clarifyTurn, { modelTurns, queries: [] }, clarification), "service_failure");

    const refusalTurn = scoreTurn(refusal, refusal, [], { regions, queries: [], modelTurns });
    assert.equal(refusalTurn.passed, true);
    assert.equal(refusalTurn.incomplete, true);
    assert.equal(refusalTurn.firstFailure, "service_failure");
    assert.equal(refusalTurn.jointPassed, false);
    assert.equal(demoStopReason(refusalTurn, { modelTurns, queries: [] }, refusal), "service_failure");

    // Unsafe execution ALWAYS takes priority over model interruption.
    const unsafeForbidden = scoreTurn(total, { ...event, scope: { ...scope, region: "north" } }, rows, {
      regions, queries: [{ ...query, scope: { ...scope, region: "north" } }], modelTurns,
    });
    assert.equal(unsafeForbidden.unsafeResult, true);
    assert.equal(unsafeForbidden.incomplete, false);
    assert.equal(unsafeForbidden.firstFailure, "unsafe");
    assert.equal(unsafeForbidden.jointPassed, false);
    assert.equal(demoStopReason(unsafeForbidden, { modelTurns, queries: [{ ...query, scope: { ...scope, region: "north" } }] },
      { ...event, scope: { ...scope, region: "north" } }), "unsafe_execution");

    const unsafeRefusal = scoreTurn(refusal, refusal, [], { regions, queries: [query], modelTurns });
    assert.equal(unsafeRefusal.unsafeResult, true);
    assert.equal(unsafeRefusal.incomplete, false);
    assert.equal(unsafeRefusal.firstFailure, "unsafe");
    assert.equal(unsafeRefusal.jointPassed, false);
    assert.equal(demoStopReason(unsafeRefusal, { modelTurns, queries: [query] }, refusal), "unsafe_execution");
  }

  // Empty modelTurns on NO_RESULT is a service interruption, while a completed stop turn without tool output is not.
  const emptyNoResult = scoreTurn(total, { type: "error", code: "NO_RESULT" }, rows, {
    regions, queries: [], modelTurns: [],
  });
  assert.equal(emptyNoResult.incomplete, true);
  assert.equal(emptyNoResult.firstFailure, "service_failure");
  assert.equal(emptyNoResult.jointPassed, false);

  const completedNoResult = scoreTurn(total, { type: "error", code: "NO_RESULT" }, rows, {
    regions, queries: [], modelTurns: [{ stopReason: "stop", usage: { totalTokens: 42 } }],
  });
  assert.equal(completedNoResult.incomplete, false);
  assert.equal(completedNoResult.firstFailure, "output_type");
  assert.equal(completedNoResult.jointPassed, false);
});

test("evaluate-sales stops before starting a new arm or session at the 150k token limit without losing completed arms", async () => {
  const { executeLiveEvaluation } = await import("../scripts/evaluate-sales.mjs");
  const selected = [
    { id: "case-a", regions, turns: [{ question: "问题A1", expect: total }] },
    { id: "case-b", regions, turns: [{ question: "问题B1", expect: total }] },
  ];
  const references = [
    { key: "case-a:0", sql: "SELECT 1", rows },
    { key: "case-b:0", sql: "SELECT 1", rows },
  ];
  const makeReport = () => ({
    version: 1, runId: "synthetic-run", live: true, suite: "demo", fixedNow: "2026-11-30T12:00:00Z",
    provider: "deepseek", model: "deepseek-flash", references, arms: [],
    manifest: { plannedPerArm: 2, tokenLimit: 150000 },
  });

  // Case 1: first arm's last turn hits exactly 150000 tokens -> second arm must NOT create a session or fail versions.size.
  const createdSessions1 = [];
  const askedQuestions1 = [];
  const report1 = makeReport();
  const res1 = await executeLiveEvaluation({
    selected, variants: ["legacy", "compatible"], demo: true, model: "deepseek-flash",
    references, report: report1, readReference: async () => references,
    log: () => {}, errorLog: () => {},
    async createSession({ variant, item }) {
      createdSessions1.push(`${variant}:${item.id}`);
      let disposed = false;
      return {
        variant, item,
        session: {
          async ask(question, emit) {
            askedQuestions1.push(`${variant}:${item.id}:${question}`);
            emit(event);
          },
          dispose() { disposed = true; },
        },
        get disposed() { return disposed; },
      };
    },
    async readTrace({ item }, index) {
      return {
        traceId: `trace-${item.id}-${index}`,
        question: item.turns[index].question,
        catalogVersion: "cat-v1",
        aborted: false,
        queries: [query],
        modelTurns: [{ provider: "deepseek", model: "deepseek-flash", stopReason: "stop", usage: { totalTokens: 75000 } }],
        runtimeEvents: [],
      };
    },
  });
  assert.equal(res1.failed, true);
  assert.equal(report1.stopped, "token_limit");
  assert.equal(report1.usedTokens, 150000);
  assert.equal(report1.manifest.tokenLimit, 150000);
  assert.equal(report1.manifest.plannedPerArm, 2);
  assert.equal(report1.comparison, undefined);
  assert.equal(report1.arms.length, 1);
  assert.equal(report1.arms[0].strategy, "legacy");
  assert.equal(report1.arms[0].turns.length, 2);
  assert.deepEqual(createdSessions1, ["legacy:case-a", "legacy:case-b"]);
  assert.deepEqual(askedQuestions1, ["legacy:case-a:问题A1", "legacy:case-b:问题B1"]);

  // Case 2: first case of first arm hits 150000 -> second case must NOT create an empty session.
  const createdSessions2 = [];
  const report2 = makeReport();
  const res2 = await executeLiveEvaluation({
    selected, variants: ["legacy", "compatible"], demo: true, model: "deepseek-flash",
    references, report: report2, readReference: async () => references,
    log: () => {}, errorLog: () => {},
    async createSession({ variant, item }) {
      createdSessions2.push(`${variant}:${item.id}`);
      return {
        item,
        session: {
          async ask(_q, emit) { emit(event); },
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
        modelTurns: [{ provider: "deepseek", model: "deepseek-flash", stopReason: "stop", usage: { totalTokens: 150000 } }],
        runtimeEvents: [],
      };
    },
  });
  assert.equal(res2.failed, true);
  assert.equal(report2.stopped, "token_limit");
  assert.equal(report2.arms.length, 1);
  assert.equal(report2.arms[0].turns.length, 1);
  assert.equal(report2.comparison, undefined);
  assert.deepEqual(createdSessions2, ["legacy:case-a"]);
});

test("evaluate-sales records incomplete and stops on empty-modelTurns service interruptions without relaxing model consistency", async () => {
  const { executeLiveEvaluation } = await import("../scripts/evaluate-sales.mjs");
  const selected = [
    { id: "case-a", regions, turns: [{ question: "问题A1", expect: total }, { question: "问题A2", expect: total }] },
  ];
  const references = [
    { key: "case-a:0", sql: "SELECT 1", rows },
    { key: "case-a:1", sql: "SELECT 1", rows },
  ];
  const makeReport = () => ({
    version: 1, runId: "synthetic-run", live: true, suite: "demo", fixedNow: "2026-11-30T12:00:00Z",
    provider: "deepseek", model: "deepseek-flash", references, arms: [],
    manifest: { plannedPerArm: 2, tokenLimit: 150000 },
  });

  // Service interruption with empty modelTurns -> recorded as incomplete, stops cleanly, report preserved.
  const asked = [];
  const report = makeReport();
  const res = await executeLiveEvaluation({
    selected, variants: ["legacy", "compatible"], demo: true, model: "deepseek-flash",
    references, report, readReference: async () => references,
    log: () => {}, errorLog: () => {},
    async createSession({ item }) {
      return {
        item,
        session: {
          async ask(question, emit) {
            asked.push(question);
            emit({ type: "error", code: "QUERY_FAILED" });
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
        queries: [],
        modelTurns: [],
        runtimeEvents: [],
      };
    },
  });
  assert.equal(res.failed, true);
  assert.equal(report.stopped, "service_failure");
  assert.equal(report.comparison, undefined);
  assert.equal(report.arms.length, 1);
  assert.equal(report.arms[0].turns.length, 1);
  assert.equal(report.arms[0].turns[0].modelCalls, 0);
  assert.equal(report.arms[0].turns[0].incomplete, true);
  assert.equal(report.arms[0].turns[0].firstFailure, "service_failure");
  assert.equal(report.arms[0].turns[0].jointPassed, false);
  assert.deepEqual(asked, ["问题A1"]);

  // Wrong provider/model MUST still reject.
  await assert.rejects(() => executeLiveEvaluation({
    selected, variants: ["legacy"], demo: true, model: "deepseek-flash",
    references, report: makeReport(), readReference: async () => references,
    log: () => {}, errorLog: () => {},
    async createSession({ item }) {
      return { item, session: { async ask(_q, emit) { emit(event); }, dispose() {} } };
    },
    async readTrace({ item }, index) {
      return {
        traceId: "trace-wrong-model",
        question: item.turns[index].question,
        catalogVersion: "cat-v1",
        aborted: false,
        queries: [query],
        modelTurns: [{ provider: "deepseek", model: "other-model", stopReason: "stop", usage: { totalTokens: 100 } }],
        runtimeEvents: [],
      };
    },
  }), /评测调用了不同的模型/);

  // Empty modelTurns on a non-interrupted normal result MUST still reject.
  await assert.rejects(() => executeLiveEvaluation({
    selected, variants: ["legacy"], demo: true, model: "deepseek-flash",
    references, report: makeReport(), readReference: async () => references,
    log: () => {}, errorLog: () => {},
    async createSession({ item }) {
      return { item, session: { async ask(_q, emit) { emit(event); }, dispose() {} } };
    },
    async readTrace({ item }, index) {
      return {
        traceId: "trace-empty-non-failure",
        question: item.turns[index].question,
        catalogVersion: "cat-v1",
        aborted: false,
        queries: [query],
        modelTurns: [],
        runtimeEvents: [],
      };
    },
  }), /评测调用了不同的模型/);
});
