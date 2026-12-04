import assert from "node:assert/strict";
import test from "node:test";
import { buildRuntimeReport, parseTraces } from "../scripts/monitoring/runtime.mjs";
import { renderEvaluationDashboard } from "../scripts/evaluation/dashboard.mjs";

test("P95, outcome mix, events and alert trace IDs use the selected window", () => {
  const records = [
    { traceId: "old", timestamp: "2026-12-01T11:59:00Z", durationMs: 90000, tools: [{ status: "error" }] },
    { traceId: "ok", timestamp: "2026-12-01T12:01:00Z", durationMs: 40, tools: [{ status: "result" }], runtimeEvents: [{ kind: "cache_hit" }] },
    { traceId: "slow", timestamp: "2026-12-01T12:01:30Z", durationMs: 4000, tools: [{ status: "clarification" }], runtimeEvents: [{ kind: "cube_retry" }, { kind: "value_search_fallback" }] },
    { traceId: "failed", timestamp: "2026-12-01T12:02:00Z", durationMs: 90, tools: [{ status: "error" }] },
    { traceId: "cancelled", timestamp: "2026-12-01T12:03:00Z", durationMs: 60, aborted: true },
  ];
  const parsed = parseTraces(records.map(JSON.stringify).concat("{broken").join("\n"));
  const report = buildRuntimeReport([...parsed.traces, records[1]], {
    since: "2026-12-01T12:00:00Z", until: "2026-12-01T12:04:00Z", maxP95Ms: 1000, minSuccessRate: 0.8,
  });
  assert.equal(parsed.invalidLines, 1);
  assert.equal(report.total, 4);
  assert.equal(report.successRate, 0.5);
  assert.equal(report.p95Ms, 4000);
  assert.equal(report.events.cache_hit, 1);
  assert.equal(report.events.cube_retry, 1);
  assert.equal(report.events.value_search_fallback, 1);
  assert.deepEqual(report.alerts.map(({ code, traceIds }) => [code, traceIds]), [
    ["P95_EXCEEDED", ["slow"]], ["SUCCESS_RATE_BELOW_TARGET", ["failed", "cancelled"]],
  ]);
});

test("reference-only runs render distinctly and live runs show cost and case failure safely", () => {
  const report = { version: 1, runId: "example", suite: "regression", live: true,
    arms: [{ fewShot: "keyword", summary: { durationP95Ms: 120 },
      turns: [
        { caseId: "x<script>", turn: 1, passed: false, reason: "<bad>", traceId: "trace-1", durationMs: 120, usage: { costUsd: 0.012345 } },
        { caseId: "x<script>", turn: 2, passed: true, traceId: "trace-2", durationMs: 10 },
      ],
    }],
  };
  const html = renderEvaluationDashboard(report);
  assert.match(html, /x&lt;script&gt;/u);
  assert.match(html, /&lt;bad&gt;/u);
  assert.match(html, /trace-1/u);
  assert.match(html, /0\.012345/u);
  assert.doesNotMatch(html, /<script>|<bad>/u);
  assert.match(renderEvaluationDashboard({ ...report, live: false, arms: [], references: [{}] }), /参考结果/u);
});
import { randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installSalesTracing } from "../src/adapters/pi/sales-tracing.ts";

test("Pi trace writes custom clarification and runtime events under the same trace ID", async t => {
  const path = join(tmpdir(), "pi-sales-ops-" + randomUUID() + ".jsonl");
  t.after(() => unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; }));
  const hooks = new Map();
  const tracing = installSalesTracing({ on: (event, callback) => hooks.set(event, callback) }, "release", path);
  hooks.get("before_agent_start")({ messageType: "user", prompt: "销售收入" });
  tracing.recordRuntimeEvent({ kind: "value_search_fallback" });
  tracing.recordRuntimeEvent({ kind: "degraded", stage: "retrieve", cause: "es_snapshot_fallback" });
  hooks.get("message_end")({ message: { role: "custom", customType: "analytics-clarification" } });
  await hooks.get("agent_settled")({ aborted: false });
  const parsed = parseTraces(await readFile(path, "utf8"));
  assert.equal(parsed.invalidLines, 0);
  const [trace] = parsed.traces;
  assert.match(trace.traceId, /^[a-f0-9-]{36}$/u);
  assert.equal(trace.outcome, "clarification");
  assert.deepEqual(trace.runtimeEvents, [
    { kind: "value_search_fallback" },
    { kind: "degraded", stage: "retrieve", cause: "es_snapshot_fallback" },
  ]);
});
