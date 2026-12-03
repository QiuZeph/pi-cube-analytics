import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { runMysql } from "./mysql.ts";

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
  const fields = ["'" + metric + "'", "amount"];
  const columns = ["CAST(" + measures[metric] + " AS CHAR) AS amount"];
  if (groupBy.includes("customer")) {
    group.push("c.customer_id", "c.customer_name");
    fields.push("'customer.id'", "customer_id", "'customer.name'", "customer_name");
    columns.push("CAST(c.customer_id AS CHAR) AS customer_id", "c.customer_name");
  }
  if (granularity) {
    assert.equal(granularity, "month");
    const month = "DATE_FORMAT(CONVERT_TZ(o.order_date, '+00:00', '+08:00'), '%Y-%m-01T00:00:00.000')";
    group.push(month);
    fields.push("'order_date'", "order_month");
    columns.push(month + " AS order_month");
  }
  if (customer) {
    assert.match(customer, /^\d+$/);
    filters.push("c.customer_id = " + customer);
  }
  if (time) {
    assert.match(time.start, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(time.endExclusive, /^\d{4}-\d{2}-\d{2}$/);
    filters.push(
      "o.order_date >= CONVERT_TZ('" + time.start + "', '+08:00', '+00:00')",
      "o.order_date < CONVERT_TZ('" + time.endExclusive + "', '+08:00', '+00:00')",
    );
  }
  const sql = "SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(" + fields.join(", ") + ")), JSON_ARRAY()) FROM (SELECT " + columns.join(", ")
    + " FROM public.orders o JOIN public.customers c USING (customer_id)"
    + (filters.length ? " WHERE " + filters.join(" AND ") : "")
    + (group.length ? " GROUP BY " + group.join(", ") : "") + ") r;";
  const rows = JSON.parse(runMysql(sql, true));
  const normalize = (entries) => entries.map((row) => JSON.stringify(Object.entries(row).sort(([a], [b]) => a.localeCompare(b)))).sort();
  assert.deepEqual(normalize(result.rows), normalize(rows), "Pi 工具结果与独立 MySQL 查询不一致");
  return { sql, rows };
}

export async function withSameNameCustomers(run) {
  const first = randomInt(2_000_000, 3_000_000);
  const ids = [first, first + 1];
  const name = "同名验收客户" + first;
  runMysql("BEGIN; INSERT INTO public.customers VALUES "
    + "(" + ids[0] + ", '" + name + "'), (" + ids[1] + ", '" + name + "'); "
    + "INSERT INTO public.orders VALUES "
    + "(" + ids[0] + ", " + ids[0] + ", CONVERT_TZ('2026-11-01 00:00:00', '+08:00', '+00:00'), 1, 80, 10), "
    + "(" + ids[1] + ", " + ids[1] + ", CONVERT_TZ('2026-10-31 23:59:59.999500', '+08:00', '+00:00'), 1, 8, 1); COMMIT;");
  try {
    return await run(name, ids.map(String));
  } finally {
    const exactIds = ids.join(", ");
    runMysql("BEGIN; DELETE FROM public.orders WHERE order_id IN (" + exactIds + "); "
      + "DELETE FROM public.customers WHERE customer_id IN (" + exactIds + "); COMMIT;");
  }
}
