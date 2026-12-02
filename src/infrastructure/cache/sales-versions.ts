import type { CubeQuery } from "../cube/client.ts";

export type SalesVersions = { revision: string; global: string; months: Record<string, string> };
export function resultVersion(raw: string, query: CubeQuery) {
  if (!raw.startsWith("{")) return raw;
  const value: SalesVersions = JSON.parse(raw);
  if (!value.global || !value.revision || !value.months || typeof value.months !== "object") throw Error("非法销售版本");
  const bounds = query.filters ?? [];
  const start = bounds.find(f => f.operator === "afterOrOnDate" && f.member.endsWith(".order_date"));
  const end = bounds.find(f => f.operator === "beforeDate" && f.member === start?.member);
  if (!start || !end) return raw;
  const first = Date.parse(start.values[0] + "Z");
  const last = Date.parse(end.values[0] + "Z") - 1;
  if (!Number.isFinite(first) || !Number.isFinite(last) || first > last || last - first > 367 * 86400000) return raw;
  const month = new Date(first);
  month.setUTCDate(1);
  month.setUTCHours(0, 0, 0, 0);
  const versions = [value.global];
  while (month.getTime() <= last) {
    versions.push(value.months[month.toISOString().slice(0, 7)] ?? value.global);
    month.setUTCMonth(month.getUTCMonth() + 1);
  }
  return versions;
}
