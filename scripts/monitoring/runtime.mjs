const eventKinds = [
  "cube_retry", "cube_continue_wait", "cache_hit", "cache_miss", "cache_bypass",
  "cache_read_error", "cache_write_error", "value_search_fallback", "few_shot_fallback",
];

export function parseTraces(contents) {
  const traces = [];
  let invalidLines = 0;
  for (const line of contents.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    try {
      const trace = JSON.parse(line);
      if (typeof trace?.traceId !== "string" || !trace.traceId
          || typeof trace.timestamp !== "string" || !Number.isFinite(Date.parse(trace.timestamp))
          || !Number.isFinite(trace.durationMs) || trace.durationMs < 0) throw new Error("Invalid trace");
      traces.push(trace);
    } catch {
      invalidLines++;
    }
  }
  return { traces, invalidLines };
}

function outcome(trace) {
  if (trace.aborted || trace.outcome === "cancelled") return "cancelled";
  if (["result", "clarification", "error"].includes(trace.outcome)) return trace.outcome;
  const terminal = Array.isArray(trace.tools)
    ? trace.tools.filter(tool => ["result", "clarification", "error", "cancelled"].includes(tool?.status)).at(-1) : undefined;
  if (terminal) return terminal.status;
  if (Array.isArray(trace.modelTurns) && ["error", "aborted"].includes(trace.modelTurns.at(-1)?.stopReason)) return "error";
  if (Array.isArray(trace.queries) && trace.queries.some(query => query?.status === "error")) return "error";
  return "unclassified";
}

export function buildRuntimeReport(traces, { since, until, maxP95Ms, minSuccessRate, maxCorrectionAttempts = Infinity }) {
  const start = Date.parse(since);
  const end = Date.parse(until);
  if (!(maxCorrectionAttempts === Infinity || (Number.isSafeInteger(maxCorrectionAttempts) && maxCorrectionAttempts >= 0))) throw new Error("无效的修正次数阈值");
  if (!(start < end) || !Number.isFinite(maxP95Ms) || maxP95Ms <= 0
      || !Number.isFinite(minSuccessRate) || minSuccessRate < 0 || minSuccessRate > 1) {
    throw new Error("监控窗口或告警阈值无效。");
  }
  const selected = [...new Map(traces.filter(trace => {
    const time = Date.parse(trace.timestamp);
    return time >= start && time < end;
  }).map(trace => [trace.traceId, trace])).values()];
  const outcomes = { result: 0, clarification: 0, error: 0, cancelled: 0, unclassified: 0 };
  const events = Object.fromEntries(eventKinds.map(kind => [kind, 0]));
  const unsuccessful = [], retried = new Set();
  let correctedTurns = 0, correctionAttempts = 0;
  for (const trace of selected) {
    let retryPending = false, corrected = false;
    for (const tool of Array.isArray(trace.tools) ? trace.tools : []) {
      if (tool?.toolName !== "cube_query") continue;
      if (retryPending) {
        retried.add(trace.traceId);
        correctionAttempts++;
        if (tool.status === "result") corrected = true;
      }
      retryPending = tool.status === "error" && tool.errorCode === "INVALID_INPUT";
    }
    if (corrected) correctedTurns++;
    const status = outcome(trace);
    outcomes[status]++;
    if (status !== "result" && status !== "clarification") unsuccessful.push(trace.traceId);
    if (trace.fewShotSource === "keyword_fallback") events.few_shot_fallback++;
    for (const event of Array.isArray(trace.runtimeEvents) ? trace.runtimeEvents : []) {
      if (eventKinds.includes(event?.kind)) events[event.kind]++;
    }
  }
  const durations = selected.map(trace => trace.durationMs).sort((a, b) => a - b);
  const p95Ms = durations.at(Math.ceil(durations.length * 0.95) - 1) ?? null;
  const successRate = selected.length ? (outcomes.result + outcomes.clarification) / selected.length : null;
  const alerts = [];
  if (correctionAttempts > maxCorrectionAttempts) {
    alerts.push({code:"PARAMETER_RETRY_LIMIT",actual:correctionAttempts,threshold:maxCorrectionAttempts,traceIds:[...retried]});
  }
  if (p95Ms !== null && p95Ms > maxP95Ms) {
    alerts.push({ code: "P95_EXCEEDED", actual: p95Ms, threshold: maxP95Ms,
      traceIds: selected.filter(trace => trace.durationMs > maxP95Ms).map(trace => trace.traceId) });
  }
  if (successRate !== null && successRate < minSuccessRate) {
    alerts.push({ code: "SUCCESS_RATE_BELOW_TARGET", actual: successRate, threshold: minSuccessRate, traceIds: unsuccessful });
  }
  return { correctionAttempts, correctedTurns, since, until, total: selected.length, p95Ms, successRate, outcomes, events, alerts };
}
