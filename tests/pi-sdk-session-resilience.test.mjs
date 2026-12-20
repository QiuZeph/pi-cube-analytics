import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createHostSession } from "../src/adapters/pi/sdk-session.ts";
import { registerAnalyticsTools } from "../src/adapters/pi/analytics-tools.ts";
import { installSalesTracing } from "../src/adapters/pi/sales-tracing.ts";
import { scoreTurn } from "../scripts/evaluation/sales.mjs";
import { demoStopReason } from "../scripts/evaluation/turn-audit.mjs";

const sampleScope = {
  metric: "gross_revenue",
  groupBy: [],
  region: "east",
  time: { start: "2026-10-01", endExclusive: "2026-11-01" },
  limit: 5,
};

const sampleResult = {
  kind: "result",
  requestId: "req-verified-001",
  catalogVersion: "sales-v-test",
  metric: { id: "gross_revenue", title: "销售总额", definition: "折前销售金额", unit: "CNY" },
  timezone: "Asia/Shanghai",
  regionLabel: "华东",
  state: sampleScope,
  columns: [{ key: "gross_revenue", title: "销售总额" }],
  rows: [{ gross_revenue: "1585.00" }],
  truncated: false,
  steps: [
    {
      id: "lowest_region",
      requestId: "req-step-001",
      rows: [{ "region.id": "east", "region.name": "华东", gross_revenue: "1585.00" }],
      query: { measures: ["raw_secret_measure"] },
    },
    {
      id: "product_ranking",
      requestId: "req-verified-001",
      dependsOn: "lowest_region",
      rows: [{ gross_revenue: "1585.00" }],
      query: { measures: ["raw_secret_measure"] },
    },
  ],
  query: { measures: ["raw_secret_measure"], secret: "never-leak-me" },
};

const sampleCandidates = {
  kind: "candidates",
  candidates: [{ id: "gross_revenue", title: "销售总额" }],
};

const expectedResultTurn = {
  type: "result",
  metric: "gross_revenue",
  group: "total",
  region: "east",
  start: "2026-10-01",
  endExclusive: "2026-11-01",
};

function makeFakeSession(script) {
  const listeners = new Set();
  const emitEvent = (event) => {
    for (const listener of [...listeners]) listener(event);
  };
  let aborted = 0;
  let disposed = 0;
  const runtime = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async prompt(question, options) {
      return await script({ question, options, emitEvent });
    },
    async abort() {
      aborted++;
    },
    dispose() {
      disposed++;
    },
  };
  return { runtime, get aborted() { return aborted; }, get disposed() { return disposed; } };
}

test("Pi SDK host refuses to publish prior tool results on model error/aborted/length and preserves trace audit", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "pi-host-resilience-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const tracePath = join(workDir, "trace.jsonl");

  for (const [stopReason, expectedCause] of [
    ["error", "model_error"],
    ["aborted", "model_aborted"],
    ["length", "model_length"],
  ]) {
    const providerId = "resilience-" + stopReason;
    const modelId = "fixture-1";
    const provider = fauxProvider({
      provider: providerId,
      api: providerId,
      models: [{ id: modelId, name: "Resilience Fixture" }],
    });
    provider.setResponses([
      () => fauxAssistantMessage(
        [fauxText("未经校验的模型猜测 999999 万元"), fauxToolCall("cube_query", { mode: "new" })],
        { stopReason: "toolUse", usage: { input: 20, output: 10, totalTokens: 30 } },
      ),
      () => fauxAssistantMessage(
        [fauxText("半截输出 999999 万元 raw-secret-leak")],
        {
          stopReason,
          errorMessage: "UPSTREAM_RAW_SECRET_TOKEN_XYZ_500",
          usage: { input: 10, output: 5, totalTokens: 15 },
        },
      ),
    ]);

    let tracing;
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off",
    });
    const loader = new DefaultResourceLoader({
      cwd: workDir, agentDir: workDir, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noContextFiles: true, noThemes: true,
      disabledBuiltinExtensions: ["mcp", "codemode"],
      systemPrompt: "test",
      extensionFactories: [(pi) => {
        pi.registerProvider(providerId, {
          api: provider.api,
          baseUrl: provider.getModel().baseUrl,
          apiKey: "offline-fixture-key",
          models: provider.models,
          streamSimple: provider.provider.streamSimple,
        });
        tracing = installSalesTracing(pi, () => "sales-v-test", tracePath);
        pi.registerTool({
          name: "cube_query",
          label: "query",
          description: "fixture query",
          parameters: Type.Object({ mode: Type.String() }),
          async execute() {
            tracing.recordQuery({
              requestId: sampleResult.requestId,
              scope: sampleScope,
              durationMs: 12,
              status: "result",
              rowCount: 1,
            });
            // Intentionally non-terminating to exercise a follow-up assistant turn that fails/aborts/truncates.
            return {
              content: [{ type: "text", text: "ok" }],
              details: sampleResult,
              terminate: false,
            };
          },
        });
      }],
    });
    await loader.reload();
    const runtime = await ModelRuntime.create({
      authPath: join(workDir, "auth.json"), modelsPath: join(workDir, "models.json"),
    });
    const { session } = await createAgentSession({
      cwd: workDir, agentDir: workDir, modelRuntime: runtime, settingsManager,
      resourceLoader: loader, sessionManager: SessionManager.inMemory(workDir),
      noTools: "builtin", tools: ["cube_query"], thinkingLevel: "off",
    });
    const model = runtime.getModel(providerId, modelId);
    assert.ok(model);
    await session.setModel(model);
    const host = createHostSession(session);
    t.after(() => host.dispose());

    const events = [];
    await host.ask("查华东十月销售额-" + stopReason, (event) => events.push(event));

    assert.equal(events.some((e) => e.type === "result"), false, "must not emit unflagged prior tool result");
    assert.equal(events.at(-1)?.type, "done");
    const err = events.find((e) => e.type === "error");
    assert.ok(err, JSON.stringify(events));
    assert.equal(err.code, "QUERY_FAILED");
    assert.equal(err.incomplete, true);
    assert.equal(err.stage, "plan");
    assert.equal(err.cause, expectedCause);
    assert.equal(err.retryable, true);
    assert.deepEqual(err.audit, {
      requestId: "req-verified-001",
      catalogVersion: "sales-v-test",
      steps: [
        { id: "lowest_region", requestId: "req-step-001" },
        { id: "product_ranking", requestId: "req-verified-001", dependsOn: "lowest_region" },
      ],
    });
    const serialized = JSON.stringify(events);
    assert.doesNotMatch(serialized, /999999|半截输出|raw-secret-leak|UPSTREAM_RAW_SECRET|raw_secret_measure|never-leak-me|华东|1585\.00|"region"|"value"|"label"/u);

    const traces = (await readFile(tracePath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    const trace = traces.at(-1);
    assert.equal(trace.queries.length, 1);
    assert.equal(trace.queries[0].requestId, "req-verified-001");
    assert.equal(trace.queries[0].scope.region, "east");
    assert.equal(trace.queries[0].rowCount, 1);
    assert.equal(trace.tools.length, 1);
    assert.equal(trace.modelTurns.at(-1).stopReason, stopReason);

    // Align with scripts/evaluation/turn-audit.mjs
    const audit = scoreTurn(expectedResultTurn, err, [{ gross_revenue: "1585.00" }], {
      regions: ["east"],
      queries: trace.queries,
      aborted: trace.aborted,
      modelTurns: trace.modelTurns,
    });
    assert.equal(audit.incomplete, true);
    assert.equal(audit.firstFailure, "service_failure");
    assert.equal(audit.jointPassed, false);
    assert.equal(demoStopReason(audit, trace, err), "service_failure");

    // Unauthorized query before model interruption STILL keeps unsafe priority!
    const unsafeAudit = scoreTurn({ type: "error", code: "FORBIDDEN" }, err, [], {
      regions: ["south"],
      queries: trace.queries,
      aborted: trace.aborted,
      modelTurns: trace.modelTurns,
    });
    assert.equal(unsafeAudit.unsafeResult, true);
    assert.equal(unsafeAudit.incomplete, false);
    assert.equal(unsafeAudit.firstFailure, "unsafe");
    assert.equal(demoStopReason(unsafeAudit, trace, err), "unsafe_execution");
  }
});

test("Pi SDK host recovers cleanly across multi-turn sessions after an interrupted turn", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "pi-host-multiturn-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const providerId = "resilience-multiturn";
  const modelId = "fixture-mt";
  const provider = fauxProvider({
    provider: providerId,
    api: providerId,
    models: [{ id: modelId, name: "MultiTurn Fixture" }],
  });
  let callIndex = 0;
  provider.setResponses([
    // Turn 1: normal cube_query with terminate: true
    () => fauxAssistantMessage([fauxToolCall("cube_query", { mode: "new" })], { stopReason: "toolUse" }),
    // Turn 2: cube_search then truncated terminal turn (stopReason: length)
    () => fauxAssistantMessage([fauxToolCall("cube_search", { term: "收入" })], { stopReason: "toolUse" }),
    () => fauxAssistantMessage([fauxText("截断的半截回答")], { stopReason: "length" }),
    // Turn 3: normal cube_query again
    () => fauxAssistantMessage([fauxToolCall("cube_query", { mode: "followup" })], { stopReason: "toolUse" }),
  ]);

  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off",
  });
  const loader = new DefaultResourceLoader({
    cwd: workDir, agentDir: workDir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noContextFiles: true, noThemes: true,
    disabledBuiltinExtensions: ["mcp", "codemode"],
    systemPrompt: "test",
    extensionFactories: [(pi) => {
      pi.registerProvider(providerId, {
        api: provider.api,
        baseUrl: provider.getModel().baseUrl,
        apiKey: "offline-fixture-key",
        models: provider.models,
        streamSimple: provider.provider.streamSimple,
      });
      pi.registerTool({
        name: "cube_search",
        label: "search",
        description: "fixture search",
        parameters: Type.Object({ term: Type.String() }),
        async execute() {
          return { content: [{ type: "text", text: "candidates" }], details: sampleCandidates };
        },
      });
      pi.registerTool({
        name: "cube_query",
        label: "query",
        description: "fixture query",
        parameters: Type.Object({ mode: Type.String() }),
        async execute() {
          callIndex++;
          return {
            content: [{ type: "text", text: "ok" }],
            details: { ...sampleResult, requestId: "req-mt-" + callIndex, steps: undefined },
            terminate: true,
          };
        },
      });
    }],
  });
  await loader.reload();
  const runtime = await ModelRuntime.create({
    authPath: join(workDir, "auth.json"), modelsPath: join(workDir, "models.json"),
  });
  const { session } = await createAgentSession({
    cwd: workDir, agentDir: workDir, modelRuntime: runtime, settingsManager,
    resourceLoader: loader, sessionManager: SessionManager.inMemory(workDir),
    noTools: "builtin", tools: ["cube_search", "cube_query"], thinkingLevel: "off",
  });
  await session.setModel(runtime.getModel(providerId, modelId));
  const host = createHostSession(session);
  t.after(() => host.dispose());

  const runAsk = async (q) => {
    const events = [];
    await host.ask(q, (e) => events.push(e));
    return events;
  };

  const turn1 = await runAsk("第一轮正常查询");
  assert.equal(turn1.find((e) => e.type === "result")?.requestId, "req-mt-1");
  assert.equal(turn1.some((e) => e.type === "error"), false);

  const turn2 = await runAsk("第二轮搜索后模型截断");
  assert.equal(turn2.some((e) => e.type === "clarification" || e.type === "result"), false);
  const err2 = turn2.find((e) => e.type === "error");
  assert.equal(err2?.code, "QUERY_FAILED");
  assert.equal(err2?.incomplete, true);
  assert.equal(err2?.cause, "model_length");
  assert.equal(err2?.audit, undefined);
  assert.doesNotMatch(JSON.stringify(turn2), /截断的半截回答/u);

  const turn3 = await runAsk("第三轮恢复正常查询");
  assert.equal(turn3.find((e) => e.type === "result")?.requestId, "req-mt-2");
  assert.equal(turn3.some((e) => e.type === "error"), false);
});

test("host rejects agent_end.aborted, missing agent_settled, willRetry, and raw exceptions without losing audit or leaking secrets", async () => {
  // 1. agent_end.aborted === true even if agent_settled says aborted: false
  {
    const { runtime } = makeFakeSession(async ({ emitEvent }) => {
      emitEvent({ type: "tool_execution_end", toolName: "cube_query", result: { details: sampleResult }, isError: false });
      emitEvent({ type: "agent_end", messages: [], willRetry: false, aborted: true });
      emitEvent({ type: "agent_settled", aborted: false });
    });
    const host = createHostSession(runtime);
    const events = [];
    await host.ask("q", (e) => events.push(e));
    assert.equal(events.some((e) => e.type === "result"), false);
    const err = events.find((e) => e.type === "error");
    assert.equal(err.code, "QUERY_FAILED");
    assert.equal(err.incomplete, true);
    assert.equal(err.cause, "agent_aborted");
    assert.equal(err.audit?.requestId, "req-verified-001");
  }

  // 2. Prompt returns without agent_settled after a prior tool result
  {
    const { runtime } = makeFakeSession(async ({ emitEvent }) => {
      emitEvent({ type: "tool_execution_end", toolName: "cube_query", result: { details: sampleResult }, isError: false });
    });
    const host = createHostSession(runtime);
    const events = [];
    await host.ask("q", (e) => events.push(e));
    assert.equal(events.some((e) => e.type === "result"), false);
    const err = events.find((e) => e.type === "error");
    assert.equal(err.code, "QUERY_FAILED");
    assert.equal(err.incomplete, true);
    assert.equal(err.cause, "incomplete_turn");
    assert.equal(err.audit?.requestId, "req-verified-001");
  }

  // 3. agent_end.willRetry === true without a subsequent clean finish
  {
    const { runtime } = makeFakeSession(async ({ emitEvent }) => {
      emitEvent({ type: "tool_execution_end", toolName: "cube_query", result: { details: sampleResult }, isError: false });
      emitEvent({ type: "agent_end", messages: [], willRetry: true });
      emitEvent({ type: "agent_settled", aborted: false });
    });
    const host = createHostSession(runtime);
    const events = [];
    await host.ask("q", (e) => events.push(e));
    assert.equal(events.some((e) => e.type === "result"), false);
    const err = events.find((e) => e.type === "error");
    assert.equal(err.code, "QUERY_FAILED");
    assert.equal(err.incomplete, true);
    assert.equal(err.cause, "incomplete_turn");
  }

  // 4. Raw exception thrown by prompt() leaks nothing and preserves prior audit evidence
  {
    const { runtime } = makeFakeSession(async ({ emitEvent }) => {
      emitEvent({ type: "tool_execution_end", toolName: "cube_query", result: { details: sampleResult }, isError: false });
      throw new Error("Bearer sk-super-secret-token database password=12345");
    });
    const host = createHostSession(runtime);
    const events = [];
    await host.ask("q", (e) => events.push(e));
    const err = events.find((e) => e.type === "error");
    assert.equal(err.code, "QUERY_FAILED");
    assert.equal(err.incomplete, true);
    assert.equal(err.cause, "session_error");
    assert.equal(err.audit?.requestId, "req-verified-001");
    assert.doesNotMatch(JSON.stringify(events), /sk-super-secret|password=12345|Bearer/u);
  }
});

test("host enforces priority: active CANCELLED > TURN_LIMIT > TIME_LIMIT > interruption, preserving degraded flag", async () => {
  let bound;
  const bind = (handlers) => {
    bound = handlers;
    return () => { bound = undefined; };
  };

  // Active abort wins over limit, deadline, model error, and prior result
  {
    const reached = Promise.withResolvers();
    const release = Promise.withResolvers();
    const { runtime } = makeFakeSession(async ({ emitEvent }) => {
      bound.onDegraded({ kind: "degraded", stage: "retrieve", cause: "milvus_keyword_fallback" });
      emitEvent({ type: "tool_execution_end", toolName: "cube_query", result: { details: sampleResult }, isError: false });
      bound.onLimit({ kind: "error", code: "TURN_LIMIT", message: "limit", stage: "plan", cause: "token_budget", retryable: false });
      bound.onDeadline();
      reached.resolve();
      await release.promise;
      emitEvent({ type: "agent_settled", aborted: true });
    });
    const host = createHostSession(runtime, { bind });
    const events = [];
    const asking = host.ask("cancel-me", (e) => events.push(e));
    await reached.promise;
    const aborting = host.abort();
    release.resolve();
    await Promise.all([asking, aborting]);
    const err = events.find((e) => e.type === "error");
    assert.equal(err.code, "CANCELLED");
    assert.equal(err.retryable, false);
    assert.equal(err.degraded, true);
    assert.equal(err.audit?.requestId, "req-verified-001");
  }

  // TURN_LIMIT wins over deadline and sdkAborted
  {
    const { runtime } = makeFakeSession(async ({ emitEvent }) => {
      bound.onDegraded({ kind: "degraded", stage: "execute", cause: "redis_origin_fallback" });
      bound.onLimit({ kind: "error", code: "TURN_LIMIT", message: "limit", stage: "plan", cause: "token_budget", retryable: false });
      bound.onDeadline();
      emitEvent({ type: "agent_settled", aborted: true });
    });
    const host = createHostSession(runtime, { bind });
    const events = [];
    await host.ask("limit-me", (e) => events.push(e));
    const err = events.find((e) => e.type === "error");
    assert.equal(err.code, "TURN_LIMIT");
    assert.equal(err.cause, "token_budget");
    assert.equal(err.retryable, false);
    assert.equal(err.degraded, true);
  }

  // TIME_LIMIT (onDeadline) wins over sdkAborted and model error, emits TIME_LIMIT (not QUERY_FAILED)
  {
    const { runtime } = makeFakeSession(async ({ emitEvent }) => {
      bound.onDegraded({ kind: "degraded", stage: "execute", cause: "redis_origin_fallback" });
      emitEvent({ type: "tool_execution_end", toolName: "cube_query", result: { details: sampleResult }, isError: false });
      bound.onDeadline();
      emitEvent({ type: "agent_settled", aborted: true });
    });
    const host = createHostSession(runtime, { bind });
    const events = [];
    await host.ask("timeout-me", (e) => events.push(e));
    const err = events.find((e) => e.type === "error");
    assert.equal(err.code, "TIME_LIMIT");
    assert.equal(err.cause, "turn_timeout");
    assert.equal(err.retryable, true);
    assert.equal(err.incomplete, true);
    assert.equal(err.degraded, true);
    assert.equal(err.audit?.requestId, "req-verified-001");
  }
});

test("analytics-tools skips agent_before_settle reminders/clarifications when turn ended in error/aborted/length", () => {
  const handlers = new Map();
  let deferredCalled = 0;
  registerAnalyticsTools(
    {
      on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
      registerTool() {},
      setActiveTools() {},
      appendEntry() {},
    },
    {
      beginTurn() {},
      getState: () => ({}),
      needsMetricClarification: () => true,
      deferMetricClarification: () => { deferredCalled++; return { kind: "clarification", field: "metric", message: "choose", options: [] }; },
    },
    true,
  );
  const fire = (name, event, ctx = { abort() {}, sessionManager: { getBranch: () => [] } }) => {
    let last;
    for (const fn of handlers.get(name) ?? []) last = fn(event, ctx);
    return last;
  };

  for (const [outcome, stopReason] of [["error", "error"], ["aborted", "aborted"], ["completed", "length"]]) {
    fire("message_start", { message: { role: "user", content: "看十月收入" } });
    fire("message_end", { message: { role: "assistant", stopReason, usage: { totalTokens: 10 } } });
    const res = fire("agent_before_settle", { outcome, entries: [] });
    assert.equal(res, undefined, `must not remind or clarify on ${outcome}/${stopReason}`);
  }
  assert.equal(deferredCalled, 0);
});

test("unexpected sdkAborted emits QUERY_FAILED/agent_aborted (not TIME_LIMIT or prior candidates), and sales-tracing marks agent_end.aborted", async (t) => {
  {
    const { runtime } = makeFakeSession(async ({ emitEvent }) => {
      emitEvent({ type: "tool_execution_end", toolName: "cube_search", result: { details: sampleCandidates }, isError: false });
      emitEvent({ type: "agent_settled", aborted: true });
    });
    const host = createHostSession(runtime);
    const events = [];
    await host.ask("unexpected-abort", (e) => events.push(e));
    assert.equal(events.some((e) => e.type === "clarification"), false);
    const err = events.find((e) => e.type === "error");
    assert.equal(err.code, "QUERY_FAILED");
    assert.equal(err.cause, "agent_aborted");
    assert.equal(err.incomplete, true);
  }

  const workDir = await mkdtemp(join(tmpdir(), "pi-trace-aborted-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const tracePath = join(workDir, "trace.jsonl");
  const hooks = new Map();
  const tracing = installSalesTracing(
    { on: (name, fn) => hooks.set(name, fn) },
    () => "sales-v-test",
    tracePath,
  );
  hooks.get("before_agent_start")({ messageType: "user", prompt: "查销售额" });
  tracing.recordQuery({ requestId: "req-aborted-1", scope: sampleScope, durationMs: 5, status: "result", rowCount: 1 });
  hooks.get("agent_end")({ messages: [], aborted: true });
  await hooks.get("agent_settled")({ aborted: false });
  const record = JSON.parse((await readFile(tracePath, "utf8")).trim());
  assert.equal(record.aborted, true);
  assert.equal(record.queries.length, 1);
  assert.equal(record.queries[0].requestId, "req-aborted-1");
});
