import type {
  ChartModel,
  ChartPoint,
  ResultColumn,
  ResultEvent,
  SingleValueSpotlight,
} from '../types/contracts';
import {
  formatRawValueWithUnit,
  formatTimeAxisLabel,
  isNumericDisplayValue,
  MONTHLY_ISO_RE,
} from './formatting';

/**
 * Parses a numeric value strictly for SVG geometry coordinates.
 * Displayed labels, tooltips, KPIs, and table cells ALWAYS preserve the raw backend string.
 */
export function parseNumericForChartCoord(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const direct = Number(trimmed);
    if (Number.isFinite(direct)) return direct;
    const cleaned = trimmed.replace(/,/g, '').replace(/%$/, '');
    if (/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
      const parsed = Number(cleaned);
      return Number.isFinite(parsed) ? parsed : null;
    }
  }
  return null;
}

export function niceStep(roughStep: number): number {
  if (!Number.isFinite(roughStep) || roughStep <= 0) return 1;
  const exp = Math.floor(Math.log10(roughStep));
  const base = 10 ** exp;
  const frac = roughStep / base;
  let niceFrac = 1;
  if (frac <= 1) niceFrac = 1;
  else if (frac <= 2) niceFrac = 2;
  else if (frac <= 2.5) niceFrac = 2.5;
  else if (frac <= 5) niceFrac = 5;
  else niceFrac = 10;
  return niceFrac * base;
}

export interface AxisScale {
  min: number;
  max: number;
  ticks: number[];
}

export function computeNiceAxisScale(
  values: number[],
  options: { includeZero?: boolean } = {}
): AxisScale {
  const includeZero = options.includeZero ?? true;
  let minVal = Math.min(...values);
  let maxVal = Math.max(...values);

  if (includeZero) {
    if (minVal > 0) minVal = 0;
    if (maxVal < 0) maxVal = 0;
  }

  if (minVal === maxVal) {
    if (maxVal === 0) {
      return { min: 0, max: 4, ticks: [0, 1, 2, 3, 4] };
    }
    const pad = Math.abs(maxVal) * 0.2;
    minVal = includeZero && maxVal > 0 ? 0 : minVal - pad;
    maxVal = includeZero && maxVal < 0 ? 0 : maxVal + pad;
  }

  const rawSpan = maxVal - minVal;
  const paddedMax = maxVal > 0 ? maxVal + rawSpan * 0.08 : maxVal;
  const paddedMin = minVal < 0 ? minVal - rawSpan * 0.08 : minVal;

  const step = niceStep((paddedMax - paddedMin) / 4);
  const niceMin = Math.floor(paddedMin / step) * step;
  const niceMax = Math.ceil(paddedMax / step) * step;

  const ticks: number[] = [];
  const count = Math.min(8, Math.round((niceMax - niceMin) / step));
  for (let i = 0; i <= count; i += 1) {
    const tick = Number((niceMin + i * step).toPrecision(10));
    ticks.push(Object.is(tick, -0) ? 0 : tick);
  }

  return {
    min: niceMin,
    max: niceMax > niceMin ? niceMax : niceMin + 1,
    ticks,
  };
}

export function formatAxisTick(val: number): string {
  const clean = (n: number) => String(Number(n.toFixed(4)));
  const abs = Math.abs(val);
  if (abs >= 1e8) return `${clean(val / 1e8)}亿`;
  if (abs >= 1e4) return `${clean(val / 1e4)}万`;
  return clean(val);
}

export function buildBarPath(
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
  roundTop: boolean
): string {
  const r = Math.min(radius, w / 2, h);
  if (r <= 0.2) {
    return `M ${x},${y} H ${x + w} V ${y + h} H ${x} Z`;
  }
  if (roundTop) {
    return [
      `M ${x},${y + h}`,
      `L ${x},${y + r}`,
      `Q ${x},${y} ${x + r},${y}`,
      `L ${x + w - r},${y}`,
      `Q ${x + w},${y} ${x + w},${y + r}`,
      `L ${x + w},${y + h}`,
      'Z',
    ].join(' ');
  }
  return [
    `M ${x},${y}`,
    `L ${x + w},${y}`,
    `L ${x + w},${y + h - r}`,
    `Q ${x + w},${y + h} ${x + w - r},${y + h}`,
    `L ${x + r},${y + h}`,
    `Q ${x},${y + h} ${x},${y + h - r}`,
    'Z',
  ].join(' ');
}

export function resolveChartModel(
  evt: ResultEvent,
  columns: ResultColumn[],
  rows: Record<string, unknown>[]
): ChartModel | null {
  const hint = evt.chartHint;
  if (!hint || typeof hint !== 'object') return null;
  if (hint.type !== 'bar' && hint.type !== 'line') return null;
  if (!Array.isArray(rows) || rows.length < 2) return null;

  const xKey = typeof hint.xKey === 'string' && hint.xKey.trim() ? hint.xKey.trim() : null;
  const yKey = typeof hint.yKey === 'string' && hint.yKey.trim() ? hint.yKey.trim() : null;
  if (!xKey || !yKey) return null;

  const unit = evt.metric && typeof evt.metric.unit === 'string' ? evt.metric.unit.trim() : '';
  const yCol = columns.find((c) => c && c.key === yKey);
  const seriesLabel =
    (typeof hint.seriesLabel === 'string' && hint.seriesLabel.trim()) ||
    (evt.metric && typeof evt.metric.title === 'string' && evt.metric.title.trim()) ||
    (yCol && yCol.title) ||
    yKey;

  const rawXStrings = rows
    .map((row) => {
      const val = row && typeof row === 'object' ? row[xKey] : null;
      return val === null || val === undefined ? '' : String(val).trim();
    })
    .filter(Boolean);

  const granularity = evt.scope?.granularity;
  const allFirstOfMonth =
    rawXStrings.length > 0 && rawXStrings.every((s) => MONTHLY_ISO_RE.test(s));
  const collapseMonthly =
    granularity === 'month' || (!granularity && allFirstOfMonth);

  const points: ChartPoint[] = rows.map((row, index) => {
    const safeRow = row && typeof row === 'object' ? row : {};
    const rawX = safeRow[xKey];
    const rawY = safeRow[yKey];
    const numY = parseNumericForChartCoord(rawY);
    const fullX =
      rawX === null || rawX === undefined || String(rawX).trim() === '' ? '—' : String(rawX);
    const axisX = formatTimeAxisLabel(fullX, { collapseMonthly });
    const isTimeLike = /^\d{4}-\d{2}/.test(axisX);
    const displayY = numY === null ? '—' : formatRawValueWithUnit(rawY, unit);
    return { index, rawX, fullX, axisX, isTimeLike, rawY, numY, displayY };
  });

  const validValues = points
    .filter((p): p is ChartPoint & { numY: number } => p.numY !== null)
    .map((p) => p.numY);
  if (validValues.length < 2) return null;

  return {
    recommendedType: hint.type,
    xKey,
    yKey,
    seriesLabel,
    unit,
    points,
    validValues,
  };
}

export function resolveSingleValueSpotlight(
  evt: ResultEvent,
  columns: ResultColumn[],
  rows: Record<string, unknown>[]
): SingleValueSpotlight | null {
  if (!Array.isArray(rows) || rows.length !== 1 || !Array.isArray(columns) || columns.length === 0) {
    return null;
  }
  const row = rows[0];
  if (!row || typeof row !== 'object') return null;

  let targetCol: ResultColumn | undefined;
  let isNullValue = false;

  if (columns.length === 1) {
    const onlyCol = columns[0];
    const raw = row[onlyCol.key];
    if (raw === null || raw === undefined) {
      if (evt.metric?.id && onlyCol.key === evt.metric.id) {
        targetCol = onlyCol;
        isNullValue = true;
      } else {
        return null;
      }
    } else if (isNumericDisplayValue(raw)) {
      targetCol = onlyCol;
    } else {
      return null;
    }
  } else {
    const numericCols = columns.filter((c) => {
      const v = row[c.key];
      return v !== null && v !== undefined && isNumericDisplayValue(v);
    });
    if (numericCols.length === 1) {
      targetCol = numericCols[0];
    } else if (
      numericCols.length === 0 &&
      evt.metric?.id &&
      columns.some((c) => c.key === evt.metric?.id)
    ) {
      targetCol = columns.find((c) => c.key === evt.metric?.id);
      isNullValue = true;
    } else {
      return null;
    }
  }

  if (!targetCol) return null;

  const rawVal = row[targetCol.key];
  const rawStr = isNullValue
    ? '—'
    : typeof rawVal === 'string'
      ? rawVal
      : String(rawVal);

  const unitRaw = evt.metric && typeof evt.metric.unit === 'string' ? evt.metric.unit.trim() : '';
  const unit = !isNullValue && unitRaw && !rawStr.endsWith(unitRaw) ? unitRaw : '';

  const chips: string[] = [];
  if (evt.time && (evt.time.start || evt.time.endExclusive)) {
    chips.push(`[${evt.time.start || '—'}, ${evt.time.endExclusive || '—'})`);
  }
  if (evt.regionLabel) chips.push(evt.regionLabel);
  if (evt.productLabel) chips.push(evt.productLabel);

  return {
    label: (evt.metric && evt.metric.title) || targetCol.title || targetCol.key,
    valueText: rawStr,
    isNull: isNullValue,
    unit,
    chips,
  };
}
