import type { QueryScope } from '../types/contracts';

export const STAGE_LABELS: Record<string, string> = {
  plan: '规划',
  retrieve: '检索',
  compile: '编译',
  execute: '执行',
  format: '整理',
  session: '会话',
};

export const CLARIFICATION_FIELD_LABELS: Record<string, string> = {
  metric: '指标澄清',
  customer: '客户澄清',
  region: '区域澄清',
  product: '商品澄清',
  time: '时间澄清',
  granularity: '粒度澄清',
  query: '执行确认',
  catalog: '目录候选',
};

export const STEP_ID_LABELS: Record<string, string> = {
  lowest_region: '最低区域定位',
  top_region: '最高区域定位',
  product_ranking: '商品排名',
};

export function formatTime(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function getStageLabel(stage: unknown): string {
  if (typeof stage !== 'string' || !stage.trim()) return '';
  const trimmed = stage.trim();
  return STAGE_LABELS[trimmed] || trimmed;
}

export function getClarificationFieldLabel(field: unknown): string {
  if (typeof field !== 'string' || !field.trim()) return '';
  const trimmed = field.trim();
  return CLARIFICATION_FIELD_LABELS[trimmed] || trimmed;
}

export function getStepIdLabel(stepId: unknown): string {
  if (typeof stepId !== 'string' || !stepId.trim()) return '';
  const trimmed = stepId.trim();
  return STEP_ID_LABELS[trimmed] || '';
}

export function isNumericDisplayValue(val: unknown): boolean {
  if (typeof val === 'number') return Number.isFinite(val);
  if (typeof val !== 'string') return false;
  return /^-?\d[\d,]*(?:\.\d+)?%?$/.test(val.trim());
}

/**
 * Formats a table cell while strictly preserving backend numeric string literals verbatim
 * (no rounding, no dropping trailing zeroes, no unit conversion).
 */
export function formatCellValue(val: unknown): {
  text: string;
  isNull: boolean;
  isNum: boolean;
} {
  if (val === null || val === undefined) {
    return { text: '—', isNull: true, isNum: false };
  }
  if (typeof val === 'string') {
    return { text: val, isNull: false, isNum: isNumericDisplayValue(val) };
  }
  if (typeof val === 'number') {
    return { text: String(val), isNull: false, isNum: Number.isFinite(val) };
  }
  if (typeof val === 'boolean') {
    return { text: String(val), isNull: false, isNum: false };
  }
  return { text: JSON.stringify(val), isNull: false, isNum: false };
}

/**
 * Appends unit to raw backend string verbatim without reformatting numeric precision.
 */
export function formatRawValueWithUnit(raw: unknown, unit?: string): string {
  if (raw === null || raw === undefined) return '—';
  const rawStr = typeof raw === 'string' ? raw : String(raw);
  if (!rawStr.trim()) return '—';
  const u = typeof unit === 'string' ? unit.trim() : '';
  if (!u) return rawStr;
  if (u === '%') return rawStr.endsWith('%') ? rawStr : `${rawStr}%`;
  if (rawStr.endsWith(u)) return rawStr;
  return `${rawStr} ${u}`;
}

export const MONTHLY_ISO_RE =
  /^(\d{4}-\d{2})-01(?:T00:00:00(?:\.000)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

const DAY_ISO_RE = /^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.000)?(?:Z|[+-]\d{2}:?\d{2})?$/;

export function formatTimeAxisLabel(
  raw: unknown,
  options: { collapseMonthly?: boolean } = {}
): string {
  if (raw === null || raw === undefined) return '—';
  const s = String(raw).trim();
  if (!s) return '—';
  if (options.collapseMonthly) {
    const monthIso = MONTHLY_ISO_RE.exec(s);
    if (monthIso) return monthIso[1];
  }
  const dayIso = DAY_ISO_RE.exec(s);
  if (dayIso) return dayIso[1];
  return s;
}

export function truncateAxisLabel(text: string, maxUnits: number): string {
  let units = 0;
  let out = '';
  for (const ch of text) {
    const w = ch.charCodeAt(0) <= 0x7f ? 1 : 2;
    if (units + w > maxUnits) {
      return out.length > 0 ? `${out}…` : `${ch}…`;
    }
    units += w;
    out += ch;
  }
  return text;
}

export function formatScopeChips(scope?: QueryScope): string[] {
  if (!scope || typeof scope !== 'object') return [];
  const parts: string[] = [];
  if (scope.metric && scope.metric.trim()) {
    parts.push(`指标 ${scope.metric.trim()}`);
  }
  if (scope.time && (scope.time.start || scope.time.endExclusive)) {
    parts.push(`时间 [${scope.time.start || '—'}, ${scope.time.endExclusive || '—'})`);
  }
  if (Array.isArray(scope.groupBy) && scope.groupBy.length > 0) {
    parts.push(`维度 ${scope.groupBy.join(', ')}`);
  }
  if (scope.customer) parts.push(`客户 ${scope.customer}`);
  if (scope.region) parts.push(`区域 ${scope.region}`);
  if (scope.brand) parts.push("品牌 "+scope.brand);
  if (scope.category) parts.push("品类 "+scope.category);
  if (scope.productId) parts.push(`商品 ${scope.productId}`);
  if (scope.granularity) parts.push(`粒度 ${scope.granularity}`);
  if (scope.sort && (scope.sort.field || scope.sort.direction)) {
    parts.push(`排序 ${scope.sort.field || '—'} (${scope.sort.direction || '—'})`);
  }
  if (typeof scope.limit === 'number') parts.push(`上限 ${scope.limit}`);
  return parts;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
