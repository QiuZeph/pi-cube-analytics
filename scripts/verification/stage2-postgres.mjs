import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { runPostgres } from "./postgres.ts";

const measures = {
  gross_revenue: "sum(o.quantity * o.unit_price)",
  net_revenue: "sum(o.quantity * o.unit_price - o.discount_amount)",
};

export function reconcileQuery(result, { metric, customer, time, groupBy = [], granularity }) {
  assert.equal(result.state.metric, metric);
  assert.equal(result.state.customer, customer);
  assert.deepEqual(result.state.time, time);
  assert.deepEqual(result.state.groupBy, groupBy);
  assert.equal(result.state.granularity, granularity);
  assert.equal(result.timezone, "Asia/Shanghai");
  assert.ok(Object.hasOwn(measures, metric));

  const group = [];
  const filters = [];
  const columns = [measures[metric] + '::text AS "' + metric + '"'];
  if (groupBy.includes("customer")) {
    group.push("c.customer_id", "c.customer_name");
    columns.push('c.customer_id::text AS "customer.id"', 'c.customer_name AS "customer.name"');
  }
  if (granularity) {
    assert.equal(granularity, "month");
    const month = "date_trunc('month', o.order_date AT TIME ZONE 'Asia/Shanghai')";
    group.push(month);
    columns.push("to_char(" + month + ", 'YYYY-MM-DD\"T\"HH24:MI:SS.MS') AS order_date");
  }
  if (customer) {
    assert.match(customer, /^\d+$/);
    filters.push("c.customer_id = " + customer);
  }
  if (time) {
    assert.match(time.start, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(time.endExclusive, /^\d{4}-\d{2}-\d{2}$/);
    filters.push(
      "o.order_date >= (DATE '" + time.start + "'::timestamp AT TIME ZONE 'Asia/Shanghai')",
      "o.order_date < (DATE '" + time.endExclusive + "'::timestamp AT TIME ZONE 'Asia/Shanghai')",
    );
  }
  const sql = "SELECT coalesce(json_agg(r), '[]'::json) FROM (SELECT " + columns.join(", ")
    + " FROM public.orders o JOIN public.customers c USING (customer_id)"
    + (filters.length ? " WHERE " + filters.join(" AND ") : "")
    + (group.length ? " GROUP BY " + group.join(", ") : "") + ") r;";
  const rows = JSON.parse(runPostgres(sql, true));
  const normalize = (entries) => entries.map((row) => JSON.stringify(Object.entries(row).sort(([a], [b]) => a.localeCompare(b)))).sort();
  assert.deepEqual(normalize(result.rows), normalize(rows), "Pi 工具结果与独立 PostgreSQL 查询不一致");
  return { sql, rows };
}

export async function withSameNameCustomers(run) {
  const first = randomInt(2_000_000, 3_000_000);
  const ids = [first, first + 1];
  const name = "同名验收客户" + first;
  runPostgres("BEGIN; INSERT INTO public.customers VALUES "
    + "(" + ids[0] + ", '" + name + "'), (" + ids[1] + ", '" + name + "'); "
    + "INSERT INTO public.orders VALUES "
    + "(" + ids[0] + ", " + ids[0] + ", '2026-11-01 00:00:00+08', 1, 80, 10), "
    + "(" + ids[1] + ", " + ids[1] + ", '2026-10-31 23:59:59.999500+08', 1, 8, 1); COMMIT;");
  try {
    return await run(name, ids.map(String));
  } finally {
    const exactIds = ids.join(", ");
    runPostgres("BEGIN; DELETE FROM public.orders WHERE order_id IN (" + exactIds + "); "
      + "DELETE FROM public.customers WHERE customer_id IN (" + exactIds + "); COMMIT;");
  }
}

export async function waitForBlockedQuery(lockPid) {
  const deadline = performance.now() + 5000;
  do {
    const active = runPostgres("SELECT pid FROM pg_stat_activity WHERE usename = 'analytics_reader' AND state = 'active' "
      + "AND " + lockPid + " = ANY(pg_blocking_pids(pid)) AND query LIKE '%orders__net_revenue%';");
    if (/^\d+$/.test(active)) return Number(active);
    await delay(100);
  } while (performance.now() < deadline);
  throw new Error("PostgreSQL 未观测到被验收锁阻塞的 Cube 查询");
}

export function queryStillBlocked(pid, lockPid) {
  return runPostgres("SELECT EXISTS (SELECT FROM pg_stat_activity WHERE pid = " + pid
    + " AND state = 'active' AND " + lockPid + " = ANY(pg_blocking_pids(pid)));") === "t";
}

export async function verifyStatementEnded(pid, lockPid) {
  const deadline = performance.now() + 12000;
  while (queryStillBlocked(pid, lockPid) && performance.now() < deadline) {
    await delay(200);
  }
  assert.equal(runPostgres("SELECT EXISTS (SELECT FROM pg_stat_activity WHERE pid = " + pid
    + " AND state = 'active' AND query LIKE '%orders__net_revenue%');"), "f", "原查询仍在 PostgreSQL 中执行");
  assert.equal(runPostgres("SELECT EXISTS (SELECT FROM pg_locks WHERE pid = " + lockPid
    + " AND relation = 'public.orders'::regclass AND mode = 'AccessExclusiveLock' AND granted);"), "t");
}
