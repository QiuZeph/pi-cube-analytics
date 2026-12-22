import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import App from '../App.vue';

function sseResponse(
  frames: Array<Record<string, unknown>>,
  options: { isMock?: boolean; delayMs?: number; dropWithoutDone?: boolean } = {}
): Response {
  const encoder = new TextEncoder();
  const isMock = options.isMock ?? false;
  const headers = new Headers({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-store',
  });
  if (isMock) headers.set('X-Mock', '1');

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const frame of frames) {
        if (options.delayMs) {
          await new Promise((r) => setTimeout(r, options.delayMs));
        }
        const chunk = `event: ${String(frame.type)}\ndata: ${JSON.stringify(frame)}\n\n`;
        controller.enqueue(encoder.encode(chunk));
      }
      if (!options.dropWithoutDone && !frames.some((f) => f.type === 'done')) {
        controller.enqueue(encoder.encode('event: done\ndata: {"type":"done"}\n\n'));
      }
      controller.close();
    },
  });

  return new Response(body, { status: 200, headers });
}

function jsonResponse(
  status: number,
  payload: unknown,
  options: { isMock?: boolean } = {}
): Response {
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8' });
  if (options.isMock) headers.set('X-Mock', '1');
  return new Response(JSON.stringify(payload), { status, headers });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Vue 3 Intelligent Analytics App', () => {
  it('preserves empty centered composer, single guess group refresh, and docks composer after first query', async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/health') return jsonResponse(200, { status: 'ready' });
      if (url === '/api/sessions') return jsonResponse(201, { sessionId: '11111111-1111-1111-1111-111111111111' });
      if (url.endsWith('/ask')) {
        return sseResponse([
          { type: 'progress', stage: 'plan', message: '正在处理问数请求。' },
          {
            type: 'result',
            message: '销售总额为 1536.00 CNY。',
            columns: [{ key: 'gross_revenue', title: '销售总额' }],
            rows: [{ gross_revenue: '1536.00' }],
            metric: { id: 'gross_revenue', title: '销售总额', definition: '折前金额', unit: 'CNY' },
            time: { start: '2026-10-01', endExclusive: '2026-11-01' },
            scope: { metric: 'gross_revenue', groupBy: [], time: { start: '2026-10-01', endExclusive: '2026-11-01' }, limit: 100 },
            requestId: 'req-live-001',
            catalogVersion: 'sales-v1',
            timezone: 'Asia/Shanghai',
            regionLabel: '华东',
            truncated: false,
            cubeQuery: { measures: ['sales_gross.gross_revenue'] },
          },
          { type: 'done' },
        ]);
      }
      return jsonResponse(404, { error: 'not found' });
    });

    const wrapper = mount(App, {
      props: { fetchImpl: mockFetch as unknown as typeof fetch, cancelRetryDelayMs: 5 },
    });
    await flushPromises();

    // Live mode hides Mock badges and uses live catalog suggestions
    expect(wrapper.find('#main-stage').attributes('data-empty')).toBe('true');
    expect(wrapper.find('#sidebar-mock-badge').exists()).toBe(false);
    expect(wrapper.findAll('.guess-item')).toHaveLength(3);

    const batch1Text = wrapper.findAll('.guess-item').map((b) => b.text());
    await wrapper.find('#guess-refresh-btn').trigger('click');
    const batch2Text = wrapper.findAll('.guess-item').map((b) => b.text());
    expect(batch2Text).not.toEqual(batch1Text);
    expect(batch2Text.some((t) => t.includes('最低的区域'))).toBe(true);

    // Same composer element remains mounted before and after first query
    const textareaBefore = wrapper.find('#question-input').element;
    await wrapper.find('#question-input').setValue('查询上月销售总额');
    await wrapper.find('#ask-form').trigger('submit');
    await flushPromises();

    expect(wrapper.find('#main-stage').attributes('data-empty')).toBe('false');
    expect(wrapper.find('#guess-section').exists()).toBe(false);
    expect(wrapper.find('#question-input').element).toBe(textareaBefore);
    expect(wrapper.find('.kpi-value').text()).toBe('1536.00');
    expect(wrapper.find('.kpi-unit').text()).toBe('CNY');
    expect(wrapper.find('#turn-count-badge').text()).toBe('1');
    expect(wrapper.text()).toContain('口径与溯源');
    expect(wrapper.text()).toContain('查询定义（JSON）');
    wrapper.unmount();
  });

  it('switches bar/line/table views, preserves raw numeric tooltip values, and hides legacy optional blocks', async () => {
    let callCount = 0;
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/health') return jsonResponse(200, { status: 'ready' }, { isMock: true });
      if (url === '/api/sessions') return jsonResponse(201, { sessionId: '22222222-2222-2222-2222-222222222222' }, { isMock: true });
      if (url.endsWith('/ask')) {
        callCount += 1;
        if (callCount === 1) {
          return sseResponse(
            [
              { type: 'progress', stage: 'execute', message: '正在查询折扣率' },
              {
                type: 'result',
                message: '按区域折扣率',
                columns: [
                  { key: 'region.name', title: '区域' },
                  { key: 'discount_rate', title: '折扣率（%）' },
                ],
                rows: [
                  { 'region.name': '华东区', discount_rate: '4.92' },
                  { 'region.name': '华北区', discount_rate: '6.15' },
                  { 'region.name': '西南区', discount_rate: null },
                ],
                metric: { id: 'discount_rate', title: '折扣率', unit: '%' },
                requestId: 'req-disc-1',
                chartHint: { type: 'bar', xKey: 'region.name', yKey: 'discount_rate', seriesLabel: '折扣率' },
              },
              { type: 'done' },
            ],
            { isMock: true }
          );
        }
        // Legacy v1.0 response: strictly no chartHint and no cubeQuery
        return sseResponse(
          [
            { type: 'progress', message: '正在查数' },
            {
              type: 'result',
              message: '旧版汇总结果',
              columns: [
                { key: 'region_name', title: '区域' },
                { key: 'sales_amount', title: '销售额' },
              ],
              rows: [
                { region_name: '华东区', sales_amount: '642890.40' },
                { region_name: '华北区', sales_amount: '358120.10' },
              ],
              metric: { id: 'sales_amount', title: '销售额', unit: '元' },
              requestId: 'req-legacy-1',
            },
            { type: 'done' },
          ],
          { isMock: true }
        );
      }
      return jsonResponse(404, { error: 'not found' });
    });

    const wrapper = mount(App, {
      props: { fetchImpl: mockFetch as unknown as typeof fetch, cancelRetryDelayMs: 5 },
    });
    await flushPromises();

    // Mock mode shows Mock badges and Mock debug entries in Settings
    expect(wrapper.find('#sidebar-mock-badge').exists()).toBe(true);
    await wrapper.find('#settings-btn').trigger('click');
    expect(wrapper.find('#mock-debug-section').exists()).toBe(true);
    await wrapper.find('#settings-close-btn').trigger('click');

    // Query 1: Bar chart with null handling & view switching
    await wrapper.find('#question-input').setValue('按区域查看 2026 年 10 月折扣率');
    await wrapper.find('#ask-form').trigger('submit');
    await flushPromises();

    expect(wrapper.find('svg[aria-label="折扣率 柱状图"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('4.92%');
    expect(wrapper.text()).toContain('6.15%');

    // Hover/focus first bar shows raw tooltip
    await wrapper.find('.svg-bar-group').trigger('focus');
    expect(wrapper.find('.chart-tooltip').text()).toContain('华东区');
    expect(wrapper.find('.chart-tooltip').text()).toContain('4.92%');

    // Switch to line chart
    await wrapper.find('button[data-view="line"]').trigger('click');
    expect(wrapper.find('svg[aria-label="折扣率 折线图"]').exists()).toBe(true);

    // Switch to table view
    await wrapper.find('button[data-view="table"]').trigger('click');
    expect(wrapper.find('table.data-table').exists()).toBe(true);
    expect(wrapper.find('td.cell-null').text()).toBe('—');

    // Query 2: Legacy v1.0 response hides switcher and cubeQuery
    await wrapper.find('#question-input').setValue('旧版兼容测试');
    await wrapper.find('#ask-form').trigger('submit');
    await flushPromises();

    const turns = wrapper.findAll('article.chat-turn');
    expect(turns).toHaveLength(2);
    expect(turns[1].find('.view-switcher').exists()).toBe(false);
    expect(turns[1].text()).not.toContain('查询定义（JSON）');
    expect(turns[1].text()).toContain('642890.40');
    wrapper.unmount();
  });

  it('handles clarification options, empty time clarification hint, and two-step receipts', async () => {
    let askStep = 0;
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/health') return jsonResponse(200, { status: 'ready' });
      if (url === '/api/sessions') return jsonResponse(201, { sessionId: '33333333-3333-3333-3333-333333333333' });
      if (url.endsWith('/ask')) {
        askStep += 1;
        const body = JSON.parse(String(init?.body || '{}')) as { question?: string };
        if (askStep === 1) {
          return sseResponse([
            {
              type: 'clarification',
              field: 'metric',
              message: '请选择指标口径',
              options: [
                { id: 'gross_revenue', label: '销售总额' },
                { id: 'net_revenue', label: '净收入' },
              ],
              scope: { metric: '', groupBy: ['region'], customer: '张三', limit: 10 },
            },
            { type: 'done' },
          ]);
        }
        if (askStep === 2) {
          expect(body.question).toBe('净收入');
          return sseResponse([
            {
              type: 'clarification',
              field: 'time',
              message: '请补充时间范围，月份可用 YYYY-MM。',
              options: [],
              scope: { metric: 'net_revenue', groupBy: ['region'] },
            },
            { type: 'done' },
          ]);
        }
        return sseResponse([
          {
            type: 'result',
            message: '两步执行完成',
            columns: [
              { key: 'product.name', title: '商品' },
              { key: 'net_revenue', title: '净收入' },
            ],
            rows: [
              { 'product.name': '显示器', net_revenue: '520.00' },
              { 'product.name': '键盘', net_revenue: '300.00' },
            ],
            metric: { id: 'net_revenue', title: '净收入', unit: 'CNY' },
            requestId: 'req-2step-2',
            steps: [
              { id: 'lowest_region', requestId: 'req-2step-1', region: { id: 'north', label: '华北' }, value: '305.00' },
              { id: 'product_ranking', requestId: 'req-2step-2', dependsOn: 'lowest_region' },
            ],
          },
          { type: 'done' },
        ]);
      }
      return jsonResponse(404, { error: 'not found' });
    });

    const wrapper = mount(App, {
      props: { fetchImpl: mockFetch as unknown as typeof fetch, cancelRetryDelayMs: 5 },
    });
    await flushPromises();

    // Round 1: Metric clarification with options + scope chips
    await wrapper.find('#question-input').setValue('查收入');
    await wrapper.find('#ask-form').trigger('submit');
    await flushPromises();

    expect(wrapper.text()).toContain('指标澄清');
    expect(wrapper.text()).toContain('客户 张三');
    const optionBtns = wrapper.findAll('.option-btn');
    expect(optionBtns).toHaveLength(2);

    // Click second option -> triggers Round 2 (empty-option time clarification)
    await optionBtns[1].trigger('click');
    await flushPromises();

    expect(optionBtns[1].attributes('data-picked')).toBe('true');
    expect(wrapper.text()).toContain('时间澄清');
    expect(wrapper.find('.clarification-input-hint').exists()).toBe(true);

    // Round 3: Two-step receipt
    await wrapper.find('#question-input').setValue('2026-10');
    await wrapper.find('#ask-form').trigger('submit');
    await flushPromises();

    expect(wrapper.text()).toContain('多步执行明细（2 步）');
    expect(wrapper.text()).toContain('最低区域定位');
    expect(wrapper.text()).toContain('305.00 CNY');
    wrapper.unmount();
  });

  it('renders 695f291 incomplete error + audit receipt, non-retryable error, cancel+409 retry, disconnect, 401/404, and reset', async () => {
    let askMode: 'interrupted' | 'forbidden' | 'slow-cancel' | 'retry-409' | 'disconnect' | '404' = 'interrupted';
    let retry409Attempt = 0;
    let sessionSeq = 0;
    let deletedSessions: string[] = [];
    let receivedAuthHeader: string | null = null;

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || 'GET';
      const headers = new Headers(init?.headers);
      if (headers.get('Authorization')) {
        receivedAuthHeader = headers.get('Authorization');
      }

      if (url === '/health') return jsonResponse(200, { status: 'ready' });
      if (url === '/api/sessions' && method === 'POST') {
        sessionSeq += 1;
        if (sessionSeq === 1) {
          return jsonResponse(401, { error: '请先提供有效的登录凭据。' });
        }
        return jsonResponse(201, {
          sessionId: `44444444-4444-4444-4444-44444444440${sessionSeq}`,
        });
      }
      if (url.startsWith('/api/sessions/') && method === 'DELETE') {
        deletedSessions.push(url);
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/ask') && method === 'POST') {
        if (askMode === 'interrupted') {
          return sseResponse([
            { type: 'progress', stage: 'retrieve', degraded: true, message: '已降级为关键词检索' },
            {
              type: 'error',
              code: 'QUERY_FAILED',
              message: '本轮模型输出达到长度上限被截断，未能正常完成，请重试。',
              stage: 'plan',
              cause: 'model_length',
              retryable: true,
              degraded: true,
              incomplete: true,
              audit: {
                requestId: 'req-audit-999',
                catalogVersion: 'sales-v2',
                steps: [{ id: 'lowest_region', requestId: 'req-step-a' }],
              },
            },
            { type: 'done' },
          ]);
        }
        if (askMode === 'forbidden') {
          return sseResponse([
            {
              type: 'error',
              code: 'FORBIDDEN',
              message: '当前身份无权执行此查询。',
              retryable: false,
            },
            { type: 'done' },
          ]);
        }
        if (askMode === 'slow-cancel') {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'));
            });
          });
        }
        if (askMode === 'retry-409') {
          retry409Attempt += 1;
          if (retry409Attempt === 1) {
            return jsonResponse(409, { error: '该会话正在执行查询。' });
          }
          return sseResponse([
            {
              type: 'result',
              message: '取消后重试成功',
              columns: [{ key: 'gross_revenue', title: '销售总额' }],
              rows: [{ gross_revenue: '888.00' }],
              metric: { id: 'gross_revenue', title: '销售总额', unit: 'CNY' },
              requestId: 'req-recovered',
            },
            { type: 'done' },
          ]);
        }
        if (askMode === 'disconnect') {
          return sseResponse(
            [{ type: 'progress', stage: 'plan', message: '准备中' }],
            { dropWithoutDone: true }
          );
        }
        if (askMode === '404') {
          return jsonResponse(404, { error: '未找到该会话。' });
        }
      }
      return jsonResponse(404, { error: 'not found' });
    });

    const wrapper = mount(App, {
      props: { fetchImpl: mockFetch as unknown as typeof fetch, cancelRetryDelayMs: 5 },
    });
    await flushPromises();

    // 1. Initial 401 opens Settings modal automatically
    expect(wrapper.find('#settings-modal').exists()).toBe(true);
    await wrapper.find('#bearer-token-input').setValue('memory-only-token');
    await wrapper.find('#token-form').trigger('submit');
    await flushPromises();

    expect(receivedAuthHeader).toBe('Bearer memory-only-token');
    expect(wrapper.find('#settings-modal').exists()).toBe(false);

    // 2. Interrupted turn with incomplete=true, degraded=true & audit receipt
    askMode = 'interrupted';
    await wrapper.find('#question-input').setValue('查华东');
    await wrapper.find('#ask-form').trigger('submit');
    await flushPromises();

    const turn1 = wrapper.findAll('article.chat-turn')[0];
    expect(turn1.text()).toContain('incomplete=true');
    expect(turn1.text()).toContain('degraded=true');
    expect(turn1.text()).toContain('已执行查询审计回执');
    expect(turn1.text()).toContain('req-audit-999');
    expect(turn1.text()).toContain('sales-v2');
    expect(turn1.find('button').exists()).toBe(true);

    // 3. Non-retryable FORBIDDEN hides Retry button
    askMode = 'forbidden';
    await wrapper.find('#question-input').setValue('越权查华南');
    await wrapper.find('#ask-form').trigger('submit');
    await flushPromises();

    const turn2 = wrapper.findAll('article.chat-turn')[1];
    expect(turn2.text()).toContain('FORBIDDEN');
    expect(turn2.findAll('button').some((b) => b.text() === '重试')).toBe(false);

    // 4. User cancel -> immediate re-ask hits 409 -> automatic retry succeeds
    askMode = 'slow-cancel';
    await wrapper.find('#question-input').setValue('慢查询');
    const submitPromise = wrapper.find('#ask-form').trigger('submit');
    await flushPromises();
    expect(wrapper.find('#cancel-btn').exists()).toBe(true);
    await wrapper.find('#cancel-btn').trigger('click');
    await submitPromise;
    await flushPromises();

    const turn3 = wrapper.findAll('article.chat-turn')[2];
    expect(turn3.text()).toContain('已取消本轮查询');

    askMode = 'retry-409';
    await wrapper.find('#question-input').setValue('取消后立即问');
    await wrapper.find('#ask-form').trigger('submit');
    await new Promise((r) => setTimeout(r, 30));
    await flushPromises();

    expect(retry409Attempt).toBe(2);
    expect(wrapper.text()).toContain('888.00');

    // 5. Disconnect without done unlocks input and shows manual retry notice
    askMode = 'disconnect';
    await wrapper.find('#question-input').setValue('断流测试');
    await wrapper.find('#ask-form').trigger('submit');
    await flushPromises();

    expect(wrapper.text()).toContain('连接中断');

    // 6. 404 recreates session automatically
    askMode = '404';
    await wrapper.find('#question-input').setValue('过期会话');
    await wrapper.find('#ask-form').trigger('submit');
    await flushPromises();

    expect(wrapper.find('#notice-banner').text()).toContain('会话已重置，上下文已清空');

    // 7. New session reset deletes active session and clears turns
    await wrapper.find('#new-session-btn').trigger('click');
    await flushPromises();

    expect(deletedSessions.length).toBeGreaterThanOrEqual(1);
    expect(wrapper.find('#main-stage').attributes('data-empty')).toBe('true');
    expect(wrapper.findAll('article.chat-turn')).toHaveLength(0);

    wrapper.unmount();
  });

  it('supports narrow screen drawer toggle and Escape close', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 600, configurable: true });
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/health') return jsonResponse(200, { status: 'ready' });
      if (url === '/api/sessions') return jsonResponse(201, { sessionId: '55555555-5555-5555-5555-555555555555' });
      return jsonResponse(404, { error: 'not found' });
    });

    const wrapper = mount(App, {
      props: { fetchImpl: mockFetch as unknown as typeof fetch },
    });
    await flushPromises();

    expect(wrapper.find('#app-shell').attributes('data-sidebar-open')).toBe('false');
    await wrapper.find('#sidebar-expand-btn').trigger('click');
    expect(wrapper.find('#app-shell').attributes('data-sidebar-open')).toBe('true');
    expect(wrapper.find('#sidebar-backdrop').exists()).toBe(true);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await flushPromises();
    expect(wrapper.find('#app-shell').attributes('data-sidebar-open')).toBe('false');

    wrapper.unmount();
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
  });
});
