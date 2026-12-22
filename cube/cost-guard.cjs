const { createHash } = require("node:crypto");

const PLAN_PREFIX_RE = /^plan-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-.+/i;
const DEFAULT_PLAN_TTL_MS = 300_000;
const DEFAULT_PLAN_MAX_ENTRIES = 4096;

// MySQL's rows_examined_per_scan is per invocation, not per statement.
function estimate(plan) {
  let scanned = 0, fullScans = 0;
  function visit(node, calls = 1) {
    if (!node || typeof node !== "object") return;
    if (node.table) {
      const table = node.table;
      const rows = Number(table.rows_examined_per_scan);
      if (!Number.isFinite(rows) || rows < 0 || table.rows_examined_per_scan == null) throw Error("SCAN_ESTIMATE_UNAVAILABLE");
      scanned += rows * calls;
      if (table.access_type === "ALL") fullScans++;
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === "nested_loop") {
        let count = calls;
        for (const part of child) {
          visit(part, count);
          const produced = Number(part.table?.rows_produced_per_join);
          count = Number.isFinite(produced) ? calls * Math.max(1, produced)
            : count * Math.max(1, Number(part.table?.rows_examined_per_scan ?? 1));
        }
      } else visit(child, calls);
    }
  }
  if (!plan?.query_block) throw Error("SCAN_ESTIMATE_UNAVAILABLE");
  visit(plan.query_block);
  return { estimatedRows: Math.ceil(scanned), fullScans };
}

function extractPlanId(requestId) {
  if (typeof requestId !== "string" || !/^plan-/i.test(requestId)) {
    return { planId: undefined, invalid: false };
  }
  const match = PLAN_PREFIX_RE.exec(requestId);
  if (!match) return { planId: undefined, invalid: true };
  return { planId: match[1].toLowerCase(), invalid: false };
}

function createPlanBudget({
  maxPlanRows,
  ttlMs = DEFAULT_PLAN_TTL_MS,
  maxEntries = DEFAULT_PLAN_MAX_ENTRIES,
  now = Date.now,
} = {}) {
  if (!Number.isSafeInteger(maxPlanRows) || maxPlanRows <= 0) throw Error("Invalid SALES_PLAN_SCAN_BUDGET");
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw Error("Invalid plan budget TTL");
  if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) throw Error("Invalid plan budget maxEntries");

  const entries = new Map();

  function prune(timestamp) {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= timestamp) entries.delete(key);
    }
  }

  return {
    maxPlanRows,
    maxEntries,
    charge(key, estimatedRows) {
      if (typeof key !== "string" || !key) throw Error("INVALID_PLAN_KEY");
      if (!Number.isFinite(estimatedRows) || estimatedRows < 0) throw Error("INVALID_ESTIMATED_ROWS");
      const timestamp = now();
      prune(timestamp);
      const existing = entries.get(key);
      const usedBefore = existing ? existing.used : 0;
      const planEstimatedRows = usedBefore + estimatedRows;
      if (!existing && entries.size >= maxEntries) {
        return {
          allowed: false,
          reason: "capacity_exceeded",
          usedBefore,
          planEstimatedRows,
          maxPlanRows,
          activePlans: entries.size,
          maxEntries,
        };
      }
      if (planEstimatedRows > maxPlanRows) {
        return { allowed: false, reason: "budget_exceeded", usedBefore, planEstimatedRows, maxPlanRows };
      }
      entries.set(key, {
        used: planEstimatedRows,
        expiresAt: existing ? existing.expiresAt : timestamp + ttlMs,
      });
      return { allowed: true, usedBefore, planEstimatedRows, maxPlanRows };
    },
    get(key) {
      const timestamp = now();
      prune(timestamp);
      const entry = entries.get(key);
      return entry ? { used: entry.used, expiresAt: entry.expiresAt } : undefined;
    },
    size() {
      prune(now());
      return entries.size;
    },
  };
}

function guardedDriver(MySqlDriver, maxRows, logOrOptions = console.info) {
  if (!Number.isSafeInteger(maxRows) || maxRows <= 0) throw Error("Invalid SALES_SCAN_BUDGET");
  const config = typeof logOrOptions === "function" ? { log: logOrOptions } : (logOrOptions ?? {});
  const log = config.log ?? console.info;
  const scopeKey = typeof config.scopeKey === "string" ? config.scopeKey : "";
  const requireRequestId = config.requireRequestId === true;
  const tracker = config.planBudget
    ?? (config.maxPlanRows !== undefined ? createPlanBudget({
      maxPlanRows: config.maxPlanRows,
      ...(config.ttlMs !== undefined ? { ttlMs: config.ttlMs } : {}),
      ...(config.maxEntries !== undefined ? { maxEntries: config.maxEntries } : {}),
      ...(config.now !== undefined ? { now: config.now } : {}),
    }) : undefined);

  return class extends MySqlDriver {
    query(sql, values, options) {
      // Leave non-SELECT driver metadata commands alone.
      if (!/^\s*(select|with)\b/i.test(sql)) return super.query(sql, values, options);
      return this.withConnection(async conn => {
        await this.setTimeZone(conn);
        const fingerprint = createHash("sha256").update(sql).digest("hex").slice(0, 20);
        const started = Date.now();
        const requestId = options && typeof options === "object" && typeof options.requestId === "string"
          ? options.requestId : undefined;
        const primaryQuery = !(options && typeof options === "object" && options.primaryQuery === false);
        let stats, planStats, status = "explain_error";
        try {
          if (requireRequestId && primaryQuery && (!requestId || !requestId.trim())) {
            status = "missing_request_id";
            throw Error("PLAN_REQUEST_ID_MISSING");
          }
          const { planId, invalid } = extractPlanId(requestId);
          if (invalid) {
            status = "invalid_plan_id";
            throw Error("INVALID_PLAN_REQUEST_ID");
          }
          const rows = await conn.execute("EXPLAIN FORMAT=JSON " + sql, values);
          stats = estimate(JSON.parse(rows[0].EXPLAIN));
          if (stats.estimatedRows > maxRows) {
            status = "rejected";
            throw Error("SALES_SCAN_BUDGET_EXCEEDED");
          }
          if (planId) {
            if (!tracker) {
              status = "plan_budget_unconfigured";
              throw Error("SALES_PLAN_BUDGET_UNCONFIGURED");
            }
            const charge = tracker.charge((scopeKey || "default") + ":" + planId, stats.estimatedRows);
            planStats = {
              planId,
              planEstimatedRows: charge.planEstimatedRows,
              maxPlanRows: charge.maxPlanRows,
              ...(charge.activePlans !== undefined ? { activePlans: charge.activePlans, maxEntries: charge.maxEntries } : {}),
            };
            if (!charge.allowed) {
              if (charge.reason === "capacity_exceeded") {
                status = "plan_capacity_rejected";
                throw Error("SALES_PLAN_BUDGET_CAPACITY_EXCEEDED");
              }
              status = "plan_rejected";
              throw Error("SALES_PLAN_BUDGET_EXCEEDED");
            }
          }
          status = "query_error";
          const result = await conn.execute(sql, values);
          status = "ok";
          return result;
        } finally {
          log(JSON.stringify({
            event: "sales_sql",
            fingerprint,
            ...stats,
            maxRows,
            ...planStats,
            status,
            durationMs: Date.now() - started,
          }));
        }
      });
    }
  };
}

module.exports = { estimate, extractPlanId, createPlanBudget, guardedDriver };
