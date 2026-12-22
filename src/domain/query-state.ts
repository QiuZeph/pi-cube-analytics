export type DateRange = { start: string; endExclusive: string };
export type ExclusiveDateRange = { start: string; endExclusive: string; endInclusive?: never };
export type InclusiveDateRange = { start: string; endInclusive: string; endExclusive?: never };
export type YearCalendar = "calendar" | "fiscal";
export type TimeInput = ExclusiveDateRange | InclusiveDateRange | { month: string } | { quarter: "last" }
  | { year: string; basis?: YearCalendar };
export type Sort = { field: string; direction: "asc" | "desc" };
export type QueryPatch = {
  mode: "new" | "followup";
  metric?: string;
  groupBy?: string[];
  customer?: string | null;
  region?: string | null;
  productId?: string | null;
  brand?: string | null;
  category?: string | null;
  product?: string;
  time?: TimeInput | null;
  granularity?: string | null;
  sort?: Sort | null;
  limit?: number;
};
export type QueryState = {
  metric: string;
  groupBy: string[];
  customer?: string;
  region?: string;
  regionIds?: string[];
  productId?: string;
  brand?: string;
  category?: string;
  time?: DateRange;
  granularity?: string;
  sort?: Sort;
  limit: number;
};

export const maxRows = 100;
export const maxSalesDays = 366;
export const salesTurnTimeoutMs = 30000;

export type SubQuestion = {
  id: string;
  metric: string;
  groupBy: "region" | "product" | "order_date" | "total";
  granularity?: string;
  direction?: Sort["direction"];
  limit?: number;
  dependsOn?: string;
};
export type DynamicPlan = { kind: "subquestions"; time: TimeInput; steps: SubQuestion[] };
export type SalesPlan = DynamicPlan | ({
  metric: string;
  time: TimeInput;
  limit: number;
} & ({ kind: "lowest_region_products" } | {
  kind: "region_products";
  selectRegion: { direction: Sort["direction"] };
  rankProducts: { regionFrom: "selectRegion.id"; direction: Sort["direction"] };
}));

type QueryErrorCode = "INVALID_INPUT" | "FORBIDDEN" | "UNKNOWN_METRIC" | "CUBE_UNAVAILABLE"
  | "TIME_LIMIT" | "QUERY_TIMEOUT" | "CLARIFICATION_REQUIRED" | "NO_REGION_RESULT" | "PLAN_SCOPE_UNSUPPORTED";
export type RepairField = Exclude<keyof QueryPatch, "mode" | "metric">;
export type ServerCancellation = "acknowledged" | "not_found" | "unconfirmed";

export class QueryAborted extends Error {
  readonly requestId: string;
  readonly serverCancellation: ServerCancellation;
  constructor(requestId: string, serverCancellation: ServerCancellation) {
    super("查询已取消");
    this.name = "AbortError";
    this.requestId = requestId;
    this.serverCancellation = serverCancellation;
  }
}

export class QueryError extends Error {
  readonly code: QueryErrorCode;
  readonly field?: RepairField;
  readonly timeoutCause?: "lock_wait" | "cube_timeout";
  constructor(code: QueryErrorCode, message: string, field?: RepairField, timeoutCause?: QueryError["timeoutCause"]) {
    super(message);
    this.code = code;
    this.field = field;
    if (timeoutCause) this.timeoutCause = timeoutCause;
  }
}

export function normalize(text: string) {
  return text.normalize("NFKC").trim().replace(/[。.!！?？]+$/u, "").toLowerCase();
}

function isDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function addCalendarDay(value: string): string | undefined {
  if (!isDate(value)) return undefined;
  const date = new Date(value + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() + 1);
  const next = date.toISOString().slice(0, 10);
  return isDate(next) ? next : undefined;
}

export function resolveRange(time: TimeInput, now: Date, timezone: string, fiscalYearStartMonth?: number): DateRange {
  if (!time || typeof time !== "object") {
    throw new QueryError("INVALID_INPUT", "日期需为有效的 YYYY-MM-DD，并提供 endInclusive 或 endExclusive", "time");
  }
  if ("year" in time) {
    if (!/^\d{4}$/u.test(time.year) || time.year >= "9999") throw new QueryError("INVALID_INPUT", "年份请使用 YYYY", "time");
    const month = time.basis === "fiscal" ? fiscalYearStartMonth : 1;
    if (!month) throw new QueryError("INVALID_INPUT", "此指标未配置财年，请提供具体起止日期。", "time");
    const start = time.year + "-" + String(month).padStart(2, "0") + "-01";
    const date = new Date(start + "T00:00:00Z");
    date.setUTCFullYear(date.getUTCFullYear() + 1);
    return { start, endExclusive: date.toISOString().slice(0, 10) };
  }
  if ("quarter" in time) {
    const current = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, year: "numeric", month: "2-digit" }).format(now);
    const date = new Date(current + "-01T00:00:00Z");
    date.setUTCMonth(Math.floor(date.getUTCMonth() / 3) * 3);
    const endExclusive = date.toISOString().slice(0, 10);
    date.setUTCMonth(date.getUTCMonth() - 3);
    return { start: date.toISOString().slice(0, 10), endExclusive };
  }
  if ("month" in time) {
    const current = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, year: "numeric", month: "2-digit" }).format(now);
    const month = time.month === "last" ? current : time.month;
    if (!isDate(month + "-01")) throw new QueryError("INVALID_INPUT", "月份请使用 YYYY-MM 或 last", "time");
    const date = new Date(month + "-01T00:00:00Z");
    if (time.month === "last") date.setUTCMonth(date.getUTCMonth() - 1);
    const start = date.toISOString().slice(0, 10);
    date.setUTCMonth(date.getUTCMonth() + 1);
    return { start, endExclusive: date.toISOString().slice(0, 10) };
  }
  const raw = time as Record<string, unknown>;
  const hasInclusive = raw.endInclusive !== undefined;
  const hasExclusive = raw.endExclusive !== undefined;
  if (hasInclusive && hasExclusive) {
    throw new QueryError("INVALID_INPUT", "endInclusive 与 endExclusive 互斥，请仅提供其中一个", "time");
  }
  if (hasInclusive) {
    if (typeof raw.start !== "string" || typeof raw.endInclusive !== "string"
      || !isDate(raw.start) || !isDate(raw.endInclusive) || raw.start > raw.endInclusive) {
      throw new QueryError("INVALID_INPUT", "日期需为有效的 YYYY-MM-DD，结束日期不能早于开始日期", "time");
    }
    const endExclusive = addCalendarDay(raw.endInclusive);
    if (!endExclusive) {
      throw new QueryError("INVALID_INPUT", "日期需为有效的 YYYY-MM-DD，结束日期超出可表示范围", "time");
    }
    return { start: raw.start, endExclusive };
  }
  if (hasExclusive) {
    if (typeof raw.start !== "string" || typeof raw.endExclusive !== "string"
      || !isDate(raw.start) || !isDate(raw.endExclusive) || raw.start >= raw.endExclusive) {
      throw new QueryError("INVALID_INPUT", "日期需为有效的 YYYY-MM-DD，结束日期要晚于开始日期", "time");
    }
    return { start: raw.start, endExclusive: raw.endExclusive };
  }
  throw new QueryError("INVALID_INPUT", "日期需为有效的 YYYY-MM-DD，并提供 endInclusive 或 endExclusive", "time");
}
