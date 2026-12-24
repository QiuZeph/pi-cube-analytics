import type { ResultEvent, ServiceMode } from '../types/contracts';

export const GUESS_BATCH_SIZE = 3;

/**
 * Aligned with real live sales catalog (config/catalog.sales.zh-CN.json):
 * - Metrics: gross_revenue (销售总额), net_revenue (净收入), discount_rate (折扣率)
 * - Required filter: order_date
 * - Two-step template: lowest_region_products
 */
export const LIVE_SUGGESTED_QUESTIONS: readonly string[] = [
  '查询上月销售总额',
  '按月查看今年销售总额趋势',
  '按商品查看上月销售总额排行',
  '按区域查看 2026 年 10 月折扣率',
  '找出上月销售总额最低的区域并看其商品排名',
  '查询 2026 年 10 月各区域收入',
];

/**
 * Aligned with local Mock fixture routes in examples/sse-demo/mock/mock-server.mjs.
 */
export const MOCK_SUGGESTED_QUESTIONS: readonly string[] = [
  '查询上月总销售额',
  '按月查看销售额趋势',
  '按商品查看上月销售额排行',
  '按区域查看 2026 年 10 月折扣率',
  '找出销售额最高的区域并看其商品排名',
  '按月查看近三个月收入',
  '各区域销售额对比',
  '上月品类销售排行',
  '上月品牌销售排行',
  '近三个月毛利额趋势',
  '查看上月净收入',
  '找出上月销售额最低的区域并看其商品排名',
];

export interface MockDebugScenario {
  label: string;
  code: string;
  question: string;
}

// Shown strictly inside Settings when response header X-Mock: 1 is detected
export const MOCK_DEBUG_SCENARIOS: readonly MockDebugScenario[] = [
  { label: '降级回退', code: 'degraded', question: '测试降级回退' },
  { label: '查询超时', code: 'timeout', question: '测试查询超时' },
  { label: '中断审计', code: 'incomplete', question: '模拟中断' },
  { label: '旧版兼容', code: 'v1.0', question: '旧版兼容测试' },
  { label: '恢复确认', code: 'confirm', question: '恢复查询确认' },
  { label: '慢查询取消', code: 'cancel/409', question: '慢查询取消测试' },
  { label: '连接中断', code: 'disconnect', question: '模拟断流' },
  { label: '未登录 401', code: '401', question: '模拟401' },
  { label: '会话失效 404', code: '404', question: '模拟404' },
];

export function getSuggestedQuestions(serviceMode: ServiceMode): readonly string[] {
  return serviceMode === 'mock' ? MOCK_SUGGESTED_QUESTIONS : LIVE_SUGGESTED_QUESTIONS;
}

export function getScopeCaption(serviceMode: ServiceMode): string {
  return serviceMode === 'mock'
    ? '电商销售数据 · 销售额 / 净收入 / 折扣率（商品、区域、时间）'
    : '电商销售数据 · 销售总额 / 净收入 / 折扣率（商品、区域、下单时间）';
}

export function pickFollowupSuggestions(
  question: string,
  evt: ResultEvent,
  serviceMode: ServiceMode
): string[] {
  const pool = getSuggestedQuestions(serviceMode);
  const current = (question || '').trim();
  const metricId = evt.metric?.id ? String(evt.metric.id) : '';
  const prioritized: string[] = [];

  if (serviceMode === 'mock') {
    // Rotate through the full catalogue instead of bouncing between the first two prompts.
    const pickedMetric = /^[123]$/.test(current) || current === evt.metric?.title;
    const start = (pickedMetric ? pool.indexOf('按月查看近三个月收入') : pool.indexOf(current)) + 1;
    prioritized.push(...pool.slice(start), ...pool.slice(0, start));
  } else if (metricId === 'discount_rate') {
    prioritized.push(pool[1], pool[2], pool[0]);
  } else if (metricId === 'net_revenue') {
    prioritized.push(pool[2], pool[3], pool[4]);
  } else {
    prioritized.push(...pool);
  }

  const out: string[] = [];
  for (const item of [...prioritized, ...pool]) {
    if (item && item !== current && !out.includes(item)) {
      out.push(item);
    }
    if (out.length >= 3) break;
  }
  return out;
}
