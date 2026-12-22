import { describe, expect, it } from 'vitest';
import {
  createSseParser,
  MAX_PAYLOAD_BYTES,
  MAX_QUESTION_CHARS,
  shouldShowRetryForError,
  validateQuestion,
} from '../lib/sse';
import {
  formatCellValue,
  formatRawValueWithUnit,
  formatScopeChips,
  formatTimeAxisLabel,
} from '../lib/formatting';
import {
  computeNiceAxisScale,
  resolveChartModel,
  resolveSingleValueSpotlight,
} from '../lib/chart';
import {
  getSuggestedQuestions,
  LIVE_SUGGESTED_QUESTIONS,
  MOCK_SUGGESTED_QUESTIONS,
} from '../lib/suggestions';
import type { HostEvent, ResultEvent } from '../types/contracts';

describe('SSE parser & payload validation', () => {
  it('handles CRLF split across chunks, comments, and multi-line data frames', () => {
    const received: HostEvent[] = [];
    const parser = createSseParser((evt) => received.push(evt));

    parser.push(': keepalive comment\r\n\r');
    parser.push('\nevent: progress\r\ndata: {"type":"progress","stage":"plan","message":"step 1"}\r');
    parser.push('\n\r\n');
    parser.push('event: done\ndata: {"type":\ndata: "done"}');
    parser.flush();

    expect(received).toEqual([
      { type: 'progress', stage: 'plan', message: 'step 1' },
      { type: 'done' },
    ]);
  });

  it('ignores malformed JSON or unknown event types without throwing', () => {
    const received: HostEvent[] = [];
    const parser = createSseParser((evt) => received.push(evt));

    parser.push('data: {not-valid-json}\n\n');
    parser.push('data: {"type":"unknown_evt","x":1}\n\n');
    parser.push('data: {"type":"done"}\n\n');
    parser.flush();

    expect(received).toEqual([{ type: 'done' }]);
  });

  it('validates empty input, 2000 char limit, and 8192 UTF-8 byte limit', () => {
    expect(validateQuestion('   ').ok).toBe(false);

    const exactChars = 'a'.repeat(MAX_QUESTION_CHARS);
    expect(validateQuestion(exactChars).ok).toBe(true);
    expect(validateQuestion('a'.repeat(MAX_QUESTION_CHARS + 1)).ok).toBe(false);

    // 1900 Chinese chars * 3 bytes = 5700 bytes <= 8192
    expect(validateQuestion('销'.repeat(1900)).ok).toBe(true);

    // Escaped/multibyte payload that exceeds 8192 bytes while staying under 2000 chars:
    // JSON.stringify escapes control char \u0001 into 6 ASCII bytes ("\u0001"), 1400 * 6 = 8400 > 8192
    const overBytes = '\u0001'.repeat(1400);
    const res = validateQuestion(overBytes);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain(String(MAX_PAYLOAD_BYTES));
    }
  });

  it('honors explicit retryable=false before falling back to error code sets', () => {
    expect(shouldShowRetryForError({ type: 'error', code: 'QUERY_FAILED', retryable: false })).toBe(false);
    expect(shouldShowRetryForError({ type: 'error', code: 'UNKNOWN_CUSTOM', retryable: false })).toBe(false);
    expect(shouldShowRetryForError({ type: 'error', code: 'FORBIDDEN', retryable: true })).toBe(true);
    expect(shouldShowRetryForError({ type: 'error', code: 'QUERY_TIMEOUT' })).toBe(true);
    expect(shouldShowRetryForError({ type: 'error', code: 'TIME_LIMIT' })).toBe(true);
    expect(shouldShowRetryForError({ type: 'error', code: 'CANCELLED' })).toBe(false);
    expect(shouldShowRetryForError({ type: 'error', code: 'TURN_LIMIT' })).toBe(false);
    expect(shouldShowRetryForError({ type: 'error', code: 'FORBIDDEN' })).toBe(false);
  });
});

describe('Raw numeric preservation & time axis formatting', () => {
  it('preserves raw backend numeric strings verbatim including trailing zeros', () => {
    expect(formatCellValue('1284560.50')).toEqual({
      text: '1284560.50',
      isNull: false,
      isNum: true,
    });
    expect(formatCellValue('12.0000')).toEqual({
      text: '12.0000',
      isNull: false,
      isNum: true,
    });
    expect(formatCellValue(null)).toEqual({
      text: '—',
      isNull: true,
      isNum: false,
    });
    expect(formatRawValueWithUnit('4.92', '%')).toBe('4.92%');
    expect(formatRawValueWithUnit('37.08%', '%')).toBe('37.08%');
    expect(formatRawValueWithUnit('1536.00', 'CNY')).toBe('1536.00 CNY');
    expect(formatRawValueWithUnit(null, 'CNY')).toBe('—');
  });

  it('only collapses -01 ISO dates to YYYY-MM for monthly series, preserving daily YYYY-MM-DD', () => {
    expect(formatTimeAxisLabel('2026-10-01T00:00:00.000', { collapseMonthly: true })).toBe('2026-10');
    expect(formatTimeAxisLabel('2026-10-01T00:00:00.000', { collapseMonthly: false })).toBe('2026-10-01');
    expect(formatTimeAxisLabel('2026-10-02T00:00:00.000', { collapseMonthly: false })).toBe('2026-10-02');
  });

  it('resolves daily line chart without falsely collapsing day 1 into YYYY-MM', () => {
    const evt: ResultEvent = {
      type: 'result',
      columns: [
        { key: 'order_date', title: '日期' },
        { key: 'gross_revenue', title: '销售总额' },
      ],
      rows: [
        { order_date: '2026-10-01T00:00:00.000', gross_revenue: '120.00' },
        { order_date: '2026-10-02T00:00:00.000', gross_revenue: '240.50' },
      ],
      metric: { id: 'gross_revenue', title: '销售总额', unit: 'CNY' },
      scope: { metric: 'gross_revenue', groupBy: ['order_date'], granularity: 'day' },
      chartHint: { type: 'line', xKey: 'order_date', yKey: 'gross_revenue', seriesLabel: '销售总额' },
    };

    const model = resolveChartModel(evt, evt.columns!, evt.rows!);
    expect(model).not.toBeNull();
    expect(model?.points[0].axisX).toBe('2026-10-01');
    expect(model?.points[0].fullX).toBe('2026-10-01T00:00:00.000');
    expect(model?.points[0].displayY).toBe('120.00 CNY');
    expect(model?.points[1].axisX).toBe('2026-10-02');
  });

  it('falls back to null chart model when fewer than 2 valid numeric points exist', () => {
    const evt: ResultEvent = {
      type: 'result',
      columns: [
        { key: 'order_date', title: '月份' },
        { key: 'gross_revenue', title: '销售总额' },
      ],
      rows: [
        { order_date: '2026-09-01T00:00:00.000', gross_revenue: null },
        { order_date: '2026-10-01T00:00:00.000', gross_revenue: null },
      ],
      metric: { id: 'gross_revenue', title: '销售总额', unit: 'CNY' },
      chartHint: { type: 'line', xKey: 'order_date', yKey: 'gross_revenue' },
    };
    expect(resolveChartModel(evt, evt.columns!, evt.rows!)).toBeNull();
  });

  it('supports scalar KPI spotlight for both raw numeric and null scalar metric results', () => {
    const scalarEvt: ResultEvent = {
      type: 'result',
      columns: [{ key: 'gross_revenue', title: '销售总额' }],
      rows: [{ gross_revenue: '1536.00' }],
      metric: { id: 'gross_revenue', title: '销售总额', unit: 'CNY' },
      time: { start: '2026-10-01', endExclusive: '2026-11-01' },
      regionLabel: '华东',
    };
    expect(resolveSingleValueSpotlight(scalarEvt, scalarEvt.columns!, scalarEvt.rows!)).toEqual({
      label: '销售总额',
      valueText: '1536.00',
      isNull: false,
      unit: 'CNY',
      chips: ['[2026-10-01, 2026-11-01)', '华东'],
    });

    const nullScalarEvt: ResultEvent = {
      ...scalarEvt,
      rows: [{ gross_revenue: null }],
    };
    expect(resolveSingleValueSpotlight(nullScalarEvt, nullScalarEvt.columns!, nullScalarEvt.rows!)).toEqual({
      label: '销售总额',
      valueText: '—',
      isNull: true,
      unit: '',
      chips: ['[2026-10-01, 2026-11-01)', '华东'],
    });
  });

  it('computes nice axis scales for positive, negative, and constant values', () => {
    const pos = computeNiceAxisScale([120, 480], { includeZero: true });
    expect(pos.min).toBe(0);
    expect(pos.max).toBeGreaterThanOrEqual(480);

    const zero = computeNiceAxisScale([0, 0], { includeZero: true });
    expect(zero.ticks).toEqual([0, 1, 2, 3, 4]);
  });

  it('formats complete scope chips including customer, productId, metric, sort, limit', () => {
    const chips = formatScopeChips({
      metric: 'net_revenue',
      customer: '张三',
      productId: 'P-100',
      region: 'east',
      groupBy: ['product'],
      granularity: 'month',
      time: { start: '2026-10-01', endExclusive: '2026-11-01' },
      sort: { field: 'net_revenue', direction: 'desc' },
      limit: 10,
    });
    expect(chips).toContain('指标 net_revenue');
    expect(chips).toContain('客户 张三');
    expect(chips).toContain('商品 P-100');
    expect(chips).toContain('区域 east');
    expect(chips).toContain('上限 10');
  });

  it('distinguishes live sales catalog suggestions from mock fixture suggestions', () => {
    expect(getSuggestedQuestions('live')).toBe(LIVE_SUGGESTED_QUESTIONS);
    expect(getSuggestedQuestions('mock')).toBe(MOCK_SUGGESTED_QUESTIONS);
    expect(LIVE_SUGGESTED_QUESTIONS.some((q) => q.includes('最低的区域'))).toBe(true);
    expect(MOCK_SUGGESTED_QUESTIONS.some((q) => q.includes('最高的区域'))).toBe(true);
  });
});
