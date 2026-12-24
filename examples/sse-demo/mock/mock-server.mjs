#!/usr/bin/env node
/**
 * 极简 SSE 问数演示 Mock 服务（仅使用 Node 内置模块，无第三方依赖）
 * 严格遵循 docs/text2sql_api_contract.md v1.1
 *
 * 所有返回数值与业务文案均为 mock 占位数据，非真实查询结果。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const FIXTURES_DIR = path.resolve(__dirname, 'fixtures');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number.parseInt(process.env.PORT || '3299', 10);
const FRAME_DELAY_MS = Number.parseInt(process.env.MOCK_FRAME_DELAY_MS || '220', 10);
const CANCEL_WINDOW_MS = Number.parseInt(process.env.MOCK_CANCEL_WINDOW_MS || '300', 10);
const MAX_BODY_BYTES = 8192;
const MAX_QUESTION_LEN = 2000;
const MAX_SESSIONS = 64;

const STATIC_WHITELIST = new Map([
  ['', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['index.html', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['app.js', { file: 'app.js', contentType: 'application/javascript; charset=utf-8' }],
  ['style.css', { file: 'style.css', contentType: 'text/css; charset=utf-8' }],
]);

const UUID_RE = /^[0-9a-f-]{36}$/;

const IDLE_SESSION_MS = 30 * 60 * 1000;

function loadFixtureFrames(filename) {
  const fullPath = path.join(FIXTURES_DIR, filename);
  const raw = fs.readFileSync(fullPath, 'utf8').replace(/\r\n/g, '\n');
  return raw
    .split(/\n\n+/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => `${block}\n\n`);
}

function makeEventFrame(type, payload) {
  const data = JSON.stringify({ type, ...payload });
  return `event: ${type}\ndata: ${data}\n\n`;
}

function buildMetricFrames(choice) {
  const metricConfigs = {
    sales_amount: {
      id: 'sales_amount',
      title: '销售额（含税）',
      definition: '已完成订单的含税成交总额，不含已取消与全额退款订单。',
      unit: '元',
      colTitle: '销售额（元）',
      rows: [
        { month: '2026-09', amount: '1104280.00', order_count: 1086 },
        { month: '2026-10', amount: '1198430.25', order_count: 1152 },
        { month: '2026-11', amount: '1284560.50', order_count: 1221 },
      ],
      measure: 'Sales.totalAmount',
    },
    net_revenue: {
      id: 'net_revenue',
      title: '净收入（不含退货）',
      definition: '扣除退货与折扣折让后的不含税净确认收入。',
      unit: '元',
      colTitle: '净收入（元）',
      rows: [
        { month: '2026-09', amount: '962150.40', order_count: 1031 },
        { month: '2026-10', amount: '1043820.15', order_count: 1094 },
        { month: '2026-11', amount: '1120940.80', order_count: 1168 },
      ],
      measure: 'Sales.netRevenue',
    },
    gross_profit: {
      id: 'gross_profit',
      title: '毛利额',
      definition: '净收入减去对应商品履约与采购成本后的毛利金额。',
      unit: '元',
      colTitle: '毛利额（元）',
      rows: [
        { month: '2026-09', amount: '348910.20', order_count: 1031 },
        { month: '2026-10', amount: '382405.60', order_count: 1094 },
        { month: '2026-11', amount: '416720.35', order_count: 1168 },
      ],
      measure: 'Sales.grossProfit',
    },
  };

  const cfg = metricConfigs[choice] || metricConfigs.sales_amount;
  return [
    makeEventFrame('progress', {
      stage: 'plan',
      message: `正在按「${cfg.title}」汇总月度数据。`,
    }),
    makeEventFrame('progress', {
      stage: 'execute',
      message: '正在处理查询条件与数据。',
    }),
    makeEventFrame('result', {
      message: `2026 年 11 月${cfg.title}为 ${cfg.rows.at(-1).amount} 元，以下为 9 至 11 月走势。`,
      columns: [
        { key: 'month', title: '月份' },
        { key: 'amount', title: cfg.colTitle },
        { key: 'order_count', title: '订单数' },
      ],
      rows: cfg.rows,
      metric: {
        id: cfg.id,
        title: cfg.title,
        definition: cfg.definition,
        unit: cfg.unit,
      },
      time: { start: '2026-09-01', endExclusive: '2026-12-01' },
      scope: {
        metric: cfg.id,
        groupBy: ['month'],
        time: { start: '2026-09-01', endExclusive: '2026-12-01' },
        granularity: 'month',
        sort: { field: 'month', direction: 'asc' },
        limit: 100,
      },
      requestId: `mock-req-clarified-${cfg.id}-004`,
      catalogVersion: 'mock-v2026.11.0',
      timezone: 'Asia/Shanghai',
      regionLabel: '全部区域',
      truncated: false,
      cubeQuery: {
        measures: [cfg.measure, 'Sales.orderCount'],
        timeDimensions: [
          {
            dimension: 'Sales.orderDate',
            granularity: 'month',
            dateRange: ['2026-09-01', '2026-11-30'],
          },
        ],
        order: { 'Sales.orderDate': 'asc' },
        limit: 100,
      },
      chartHint: {
        type: 'line',
        xKey: 'month',
        yKey: 'amount',
        seriesLabel: cfg.title,
      },
    }),
    makeEventFrame('done', {}),
  ];
}

function buildDiscountRateFrames() {
  return [
    makeEventFrame('progress', {
      stage: 'plan',
      message: '正在处理问数请求。',
    }),
    makeEventFrame('progress', {
      stage: 'compile',
      message: '正在生成折扣率语义层查询计划。',
    }),
    makeEventFrame('progress', {
      stage: 'execute',
      message: '正在处理查询条件与数据。',
    }),
    makeEventFrame('result', {
      message: '已按区域汇总 2026 年 10 月折扣率（无销售额区域返回空值）。',
      columns: [
        { key: 'region.name', title: '区域' },
        { key: 'discount_rate', title: '折扣率（%）' },
      ],
      rows: [
        { 'region.name': '华北区', discount_rate: '6.15' },
        { 'region.name': '华东区', discount_rate: '4.92' },
        { 'region.name': '华南区', discount_rate: '3.80' },
        { 'region.name': '西南区', discount_rate: null },
      ],
      metric: {
        id: 'discount_rate',
        title: '折扣率',
        definition: '（销售总额 - 净收入）占销售总额的百分比；销售总额为 0 时返回空值。',
        unit: '%',
      },
      time: { start: '2026-10-01', endExclusive: '2026-11-01' },
      scope: {
        metric: 'discount_rate',
        groupBy: ['region'],
        time: { start: '2026-10-01', endExclusive: '2026-11-01' },
        sort: { field: 'discount_rate', direction: 'desc' },
        limit: 100,
      },
      requestId: 'mock-req-discount-20261205-009',
      catalogVersion: 'mock-v2026.12.0',
      timezone: 'Asia/Shanghai',
      regionLabel: '全部区域',
      truncated: false,
      cubeQuery: {
        measures: ['sales_discount.discount_rate'],
        dimensions: ['sales_discount.region_name'],
        timeDimensions: [
          {
            dimension: 'sales_discount.order_date',
            dateRange: ['2026-10-01', '2026-10-31'],
          },
        ],
        order: { 'sales_discount.discount_rate': 'desc' },
        limit: 100,
      },
      chartHint: {
        type: 'bar',
        xKey: 'region.name',
        yKey: 'discount_rate',
        seriesLabel: '折扣率',
      },
    }),
    makeEventFrame('done', {}),
  ];
}

function buildInterruptedErrorFrames() {
  return [
    makeEventFrame('progress', {
      stage: 'plan',
      message: '正在处理问数请求。',
    }),
    makeEventFrame('progress', {
      stage: 'execute',
      message: '正在处理查询条件与数据。',
    }),
    makeEventFrame('error', {
      code: 'QUERY_FAILED',
      message: '本轮模型输出达到长度上限被截断，未能正常完成，请重试。',
      stage: 'plan',
      cause: 'model_length',
      retryable: true,
      incomplete: true,
      audit: {
        requestId: 'mock-req-interrupted-20261222-010',
        catalogVersion: 'mock-v2026.12.0',
        steps: [
          { id: 'lowest_region', requestId: 'mock-req-step1-010a' },
          {
            id: 'product_ranking',
            requestId: 'mock-req-interrupted-20261222-010',
            dependsOn: 'lowest_region',
          },
        ],
      },
    }),
    makeEventFrame('done', {}),
  ];
}

function buildQueryConfirmClarificationFrames() {
  return [
    makeEventFrame('progress', {
      stage: 'plan',
      message: '正在检查待恢复的查询计划。',
    }),
    makeEventFrame('clarification', {
      field: 'query',
      message: '已识别到可恢复的查询条件，请确认是否执行。',
      options: [{ id: 'confirm', label: '确认执行' }],
      scope: {
        metric: 'sales_amount',
        groupBy: [],
        time: { start: '2026-11-01', endExclusive: '2026-12-01' },
        limit: 100,
      },
    }),
    makeEventFrame('done', {}),
  ];
}

function matchMetricChoice(text) {
  const normalized = text.trim().toLowerCase();
  if (normalized === '1' || normalized === 'sales_amount' || /^(?:销售额|销售额（含税）)$/.test(normalized)) {
    return 'sales_amount';
  }
  if (normalized === '2' || normalized === 'net_revenue' || /^(?:净收入|净收入（不含退货）)$/.test(normalized)) {
    return 'net_revenue';
  }
  if (normalized === '3' || normalized === 'gross_profit' || /^毛利额?$/.test(normalized)) {
    return 'gross_profit';
  }
  return null;
}

function guidance(message) {
  return {
    frames: [makeEventFrame('result', { message, columns: [], rows: [] }), makeEventFrame('done', {})],
    delayMs: FRAME_DELAY_MS,
  };
}

function salesRanking(key) {
  // November totals align with the monthly summary and the two regional drill-downs.
  const groups = {
    region: ['区域', 'Regions.name', [['华东区', '642890.40'], ['华南区', '358120.10'], ['西南区', '183550.00'], ['华北区', '100000.00']]],
    category: ['品类', 'Products.category', [['数码电子', '572370.00'], ['家用电器', '456520.40'], ['运动服饰', '125000.00'], ['家居家纺', '68000.00'], ['其他', '62670.10']]],
    brand: ['品牌', 'Products.brand', [['星澜', '505370.00'], ['云栖', '456520.40'], ['行野', '125000.00'], ['木白', '68000.00'], ['音屿', '67000.00'], ['其他', '62670.10']]],
  };
  const [title, dimension, values] = groups[key];
  const time = { start: '2026-11-01', endExclusive: '2026-12-01' };
  const result = {
    message: `2026 年 11 月按${title}统计，${values[0][0]}销售额居首，合计 ${values[0][1]} 元。`,
    columns: [{ key, title }, { key: 'sales_amount', title: '销售额（元）' }],
    rows: values.map(([name, sales_amount]) => ({ [key]: name, sales_amount })),
    metric: { id: 'sales_amount', title: '销售额（含税）', definition: '已完成订单的含税成交总额。', unit: '元' },
    time, regionLabel: '全部区域', timezone: 'Asia/Shanghai', truncated: false,
    scope: { metric: 'sales_amount', groupBy: [key], time, sort: { field: 'sales_amount', direction: 'desc' }, limit: 100 },
    requestId: `mock-req-${key}-202611`, catalogVersion: 'mock-v2026.11.0',
    cubeQuery: {
      measures: ['Sales.totalAmount'], dimensions: [dimension],
      timeDimensions: [{ dimension: 'Sales.orderDate', dateRange: ['2026-11-01', '2026-11-30'] }],
      order: { 'Sales.totalAmount': 'desc' }, limit: 100,
    },
    chartHint: { type: 'bar', xKey: key, yKey: 'sales_amount', seriesLabel: '销售额（含税）' },
  };
  return {
    frames: [
      makeEventFrame('progress', { stage: 'plan', message: '正在按' + title + '汇总销售额。' }),
      makeEventFrame('result', result), makeEventFrame('done', {}),
    ],
    delayMs: FRAME_DELAY_MS,
  };
}

function selectResponsePlan(session, question) {
  const trimmed = question.trim();
  const lower = trimmed.toLowerCase();

  // 1. Check active pending clarification follow-up
  if (session.pendingClarification === 'metric') {
    const choice = matchMetricChoice(trimmed);
    if (choice) {
      session.pendingClarification = null;
      return { frames: buildMetricFrames(choice), delayMs: FRAME_DELAY_MS, dropMidStream: false };
    }
  } else if (session.pendingClarification === 'query') {
    if (trimmed === '确认执行' || lower === 'confirm' || trimmed === '1') {
      session.pendingClarification = null;
      return { frames: loadFixtureFrames('result-single.sse'), delayMs: FRAME_DELAY_MS, dropMidStream: false };
    }
  }

  // Clear stale pending state if user asks a new question
  session.pendingClarification = null;

  // 2. Special disconnect test
  if (trimmed.includes('模拟断流') || lower.includes('disconnect')) {
    return {
      frames: [
        makeEventFrame('progress', { stage: 'plan', message: '正在处理问数请求。（即将模拟连接中断）' }),
      ],
      delayMs: FRAME_DELAY_MS,
      dropMidStream: true,
    };
  }

  // Diagnostic scenarios, then business questions.
  if (trimmed.includes('模拟中断') || lower.includes('incomplete')) {
    return { frames: buildInterruptedErrorFrames(), delayMs: FRAME_DELAY_MS, dropMidStream: false };
  }

  if (trimmed.includes('超时') || lower.includes('timeout') || lower.includes('error')) {
    return { frames: loadFixtureFrames('error-timeout.sse'), delayMs: FRAME_DELAY_MS, dropMidStream: false };
  }

  if (trimmed.includes('降级') || lower.includes('degraded') || trimmed.includes('回退')) {
    return { frames: loadFixtureFrames('degraded-progress.sse'), delayMs: FRAME_DELAY_MS, dropMidStream: false };
  }

  if (trimmed.includes('旧版') || lower.includes('legacy') || trimmed.includes('兼容')) {
    return { frames: loadFixtureFrames('result-legacy.sse'), delayMs: FRAME_DELAY_MS, dropMidStream: false };
  }

  const unsupported = trimmed.match(/退货率|转化率|客单价|uv|复购率|毛利率|退款率/i);
  if (unsupported) {
    return guidance(`演示目录的 Cube 语义层尚未定义「${unsupported[0]}」的计算口径，无法提供可靠数值。可以改查销售额、净收入、毛利额或折扣率。`);
  }
  if (/毛利|净收入/.test(trimmed)) {
    return { frames: buildMetricFrames(trimmed.includes('毛利') ? 'gross_profit' : 'net_revenue'), delayMs: FRAME_DELAY_MS };
  }
  if (/折扣|优惠率|discount/i.test(trimmed)) {
    return { frames: buildDiscountRateFrames(), delayMs: FRAME_DELAY_MS };
  }
  if (/品牌|品类|类目/.test(trimmed)) return salesRanking(trimmed.includes('品牌') ? 'brand' : 'category');
  if (/区域|地区/.test(trimmed) && !/最高|最低|两步|two-step/i.test(trimmed) && !trimmed.includes('收入')) {
    return salesRanking('region');
  }

  if (trimmed.includes('恢复查询') || trimmed === '确认执行') {
    session.pendingClarification = 'query';
    return { frames: buildQueryConfirmClarificationFrames(), delayMs: FRAME_DELAY_MS, dropMidStream: false };
  }

  if (trimmed.includes('澄清') || lower.includes('clarif') || trimmed.includes('收入')) {
    session.pendingClarification = 'metric';
    return { frames: loadFixtureFrames('clarification-metric.sse'), delayMs: FRAME_DELAY_MS, dropMidStream: false };
  }

  if (
    trimmed.includes('趋势') ||
    lower.includes('trend') ||
    trimmed.includes('按月') ||
    lower.includes('monthly')
  ) {
    return { frames: loadFixtureFrames('result-trend-line.sse'), delayMs: FRAME_DELAY_MS, dropMidStream: false };
  }

  if (
    trimmed.includes('两步') ||
    lower.includes('two-step') ||
    ((trimmed.includes('最高') || trimmed.includes('最低')) &&
      (trimmed.includes('区域') || trimmed.includes('排名')))
  ) {
    const fixture = trimmed.includes('最低') ? 'result-lowest-region.sse' : 'result-two-step.sse';
    return { frames: loadFixtureFrames(fixture), delayMs: FRAME_DELAY_MS, dropMidStream: false };
  }

  if (
    trimmed.includes('商品') ||
    trimmed.includes('截断') ||
    trimmed.includes('明细') ||
    trimmed.includes('排行') ||
    lower.includes('truncated')
  ) {
    return { frames: loadFixtureFrames('result-table-truncated.sse'), delayMs: FRAME_DELAY_MS, dropMidStream: false };
  }

  if (trimmed.includes('慢查询') || trimmed.includes('取消') || lower.includes('slow')) {
    return {
      frames: loadFixtureFrames('result-single.sse'),
      delayMs: Math.max(FRAME_DELAY_MS * 4, 800),
      dropMidStream: false,
    };
  }

  if (/销售|成交额|gmv|sales/i.test(trimmed)) {
    return { frames: loadFixtureFrames('result-single.sse'), delayMs: FRAME_DELAY_MS };
  }
  if (/^(你好|您好|嗨|hi|hello|nh|在吗)[!！?？。]*$/i.test(trimmed)) {
    return guidance('你好！这里可以探索电商演示数据。试试查看销售趋势，或从下方选择一个问题继续。');
  }
  return guidance('当前演示仅覆盖预置的电商分析场景。可以按商品、区域、品类或品牌查看销售额，也可以查询净收入和毛利额。');
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Mock': '1',
    ...extraHeaders,
  });
  res.end(body);
}

function isOriginAllowed(originHeader, actualPort) {
  if (!originHeader) return true;
  const allowed = new Set([`http://${HOST}:${actualPort}`]);
  if (HOST === '127.0.0.1' || HOST === 'localhost') {
    allowed.add(`http://127.0.0.1:${actualPort}`);
    allowed.add(`http://localhost:${actualPort}`);
  }
  return allowed.has(originHeader);
}

function readRequestBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let rejected = false;

    req.on('data', (chunk) => {
      if (rejected) return;
      total += chunk.length;
      if (total > limitBytes) {
        rejected = true;
        reject({ code: 'PAYLOAD_TOO_LARGE' });
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (rejected) return;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });

    req.on('error', (err) => {
      if (rejected) return;
      rejected = true;
      reject(err);
    });
  });
}

function handleStaticDemo(req, res, rawPathname) {
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: '不支持的请求方法。' }, { Allow: 'GET' });
    return;
  }

  // Redirect bare /demo -> /demo/
  if (rawPathname === '/demo') {
    res.writeHead(302, {
      Location: '/demo/',
      'Cache-Control': 'no-store',
      'X-Mock': '1',
    });
    res.end();
    return;
  }

  // Raw path traversal / encoded character defense before lookup
  const subRaw = rawPathname.slice('/demo/'.length);
  if (
    subRaw.includes('..') ||
    subRaw.includes('\\') ||
    subRaw.includes('/') ||
    /%[0-9a-f]{2}/i.test(subRaw)
  ) {
    sendJson(res, 404, { error: '未找到请求的静态资源。' });
    return;
  }

  const entry = STATIC_WHITELIST.get(subRaw);
  if (!entry) {
    sendJson(res, 404, { error: '未找到请求的静态资源。' });
    return;
  }

  const targetPath = path.join(PUBLIC_DIR, entry.file);
  try {
    const content = fs.readFileSync(targetPath);
    res.writeHead(200, {
      'Content-Type': entry.contentType,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-Mock': '1',
    });
    res.end(content);
  } catch {
    sendJson(res, 404, { error: '静态资源文件缺失。' });
  }
}

export function createMockServer() {
  const sessions = new Map();
  const server = http.createServer(async (req, res) => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;

    // Extract raw pathname without normalizing '..' so traversal attempts are caught strictly
    const rawUrl = req.url || '/';
    const queryIdx = rawUrl.indexOf('?');
    const rawPathname = queryIdx === -1 ? rawUrl : rawUrl.slice(0, queryIdx);

    // Same-origin enforcement (contract §1)
    if (!isOriginAllowed(req.headers.origin, actualPort)) {
      sendJson(res, 403, { error: '请求来源不受信任。' });
      return;
    }

    // 1. Health endpoint
    if (rawPathname === '/health') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: '不支持的请求方法。' }, { Allow: 'GET' });
        return;
      }
      sendJson(res, 200, { status: 'ready' });
      return;
    }

    // 2. Static demo endpoint: /demo or /demo/*
    if (rawPathname === '/demo' || rawPathname.startsWith('/demo/')) {
      handleStaticDemo(req, res, rawPathname);
      return;
    }

    // 3. Create session: POST /api/sessions
    if (rawPathname === '/api/sessions') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: '不支持的请求方法。' }, { Allow: 'POST' });
        return;
      }
      // Reclaim abandoned tabs only under pressure. Never evict an active stream.
      if (sessions.size >= MAX_SESSIONS) {
        for (const [id, session] of sessions) {
          if (!session.busy && Date.now() - session.lastUsed >= IDLE_SESSION_MS) sessions.delete(id);
        }
      }
      if (sessions.size >= MAX_SESSIONS) {
        sendJson(res, 503, { error: '服务当前会话数已满，请稍后重试。' });
        return;
      }
      const id = crypto.randomUUID().toLowerCase();
      sessions.set(id, {
        id,
        busy: false,
        cancelBusyUntil: 0,
        pendingClarification: null,
        lastUsed: Date.now(),
      });
      sendJson(res, 201, { sessionId: id });
      return;
    }

    // 4. Delete session: DELETE /api/sessions/:id
    const deleteMatch = /^\/api\/sessions\/([^/]+)$/.exec(rawPathname);
    if (deleteMatch) {
      if (req.method !== 'DELETE') {
        sendJson(res, 405, { error: '不支持的请求方法。' }, { Allow: 'DELETE' });
        return;
      }
      const sessionId = deleteMatch[1];
      if (!UUID_RE.test(sessionId) || !sessions.has(sessionId)) {
        sendJson(res, 404, { error: '会话不存在或已失效。' });
        return;
      }
      sessions.delete(sessionId);
      res.writeHead(204, { 'Cache-Control': 'no-store', 'X-Mock': '1' });
      res.end();
      return;
    }

    // 5. Ask SSE: POST /api/sessions/:id/ask
    const askMatch = /^\/api\/sessions\/([^/]+)\/ask$/.exec(rawPathname);
    if (askMatch) {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: '不支持的请求方法。' }, { Allow: 'POST' });
        return;
      }
      const sessionId = askMatch[1];
      const session = UUID_RE.test(sessionId) ? sessions.get(sessionId) : null;
      if (!session) {
        sendJson(res, 404, { error: '会话不存在或已失效。' });
        return;
      }

      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (!contentType.includes('application/json')) {
        sendJson(res, 415, { error: '请求体 Content-Type 必须为 application/json。' });
        return;
      }

      let rawBody;
      try {
        rawBody = await readRequestBody(req, MAX_BODY_BYTES);
      } catch (err) {
        if (err && err.code === 'PAYLOAD_TOO_LARGE') {
          sendJson(res, 413, { error: '请求体超过 8192 字节上限。' });
          return;
        }
        sendJson(res, 400, { error: '读取请求体失败。' });
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        sendJson(res, 400, { error: '请求体不是合法 JSON。' });
        return;
      }

      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        Object.keys(parsed).length !== 1 ||
        !Object.prototype.hasOwnProperty.call(parsed, 'question') ||
        typeof parsed.question !== 'string'
      ) {
        sendJson(res, 400, { error: '请求体必须且仅能包含字符串字段 question。' });
        return;
      }

      const question = parsed.question;
      if (question.trim().length === 0 || question.length > MAX_QUESTION_LEN) {
        sendJson(res, 400, { error: '问题不能为空且长度不能超过 2000 字符。' });
        return;
      }

      // Check in-flight or post-cancel cooldown window (<= 300ms -> 409)
      if (session.busy || Date.now() < session.cancelBusyUntil) {
        sendJson(res, 409, { error: '该会话正在执行查询。' });
        return;
      }

      // Optional diagnostic triggers for HTTP error flows
      if (question.includes('模拟401')) {
        const auth = String(req.headers.authorization || '');
        if (!auth.startsWith('Bearer ') || auth.slice(7).trim().length === 0) {
          sendJson(res, 401, { error: '请先提供有效的登录凭据。' });
          return;
        }
      }
      if (question.includes('模拟404')) {
        sessions.delete(sessionId);
        sendJson(res, 404, { error: '会话不存在或已失效。' });
        return;
      }
      if (question.includes('模拟429')) {
        sendJson(res, 429, { error: '当前主体会话数已达上限（8 个）。' });
        return;
      }

      session.lastUsed = Date.now();
      const plan = selectResponsePlan(session, question);
      session.busy = true;

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store',
        'X-Accel-Buffering': 'no',
        'X-Mock': '1',
      });
      if (typeof res.flushHeaders === 'function') {
        res.flushHeaders();
      }

      let completed = false;
      let aborted = false;
      let timer = null;

      const handleDisconnect = () => {
        if (completed || aborted) return;
        aborted = true;
        session.pendingClarification = null;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        session.busy = false;
        session.cancelBusyUntil = Date.now() + CANCEL_WINDOW_MS;
      };

      req.on('aborted', handleDisconnect);
      res.on('close', handleDisconnect);

      let index = 0;
      const sendNext = () => {
        if (aborted) return;
        if (res.destroyed) return handleDisconnect();

        if (index >= plan.frames.length) {
          if (plan.dropMidStream) {
            completed = true;
            session.busy = false;
            res.destroy();
            return;
          }
          completed = true;
          session.busy = false;
          res.end();
          return;
        }

        const frame = plan.frames[index];
        index += 1;
        res.write(frame);

        if (index >= plan.frames.length) {
          if (plan.dropMidStream) {
            timer = setTimeout(() => {
              if (aborted) return;
              completed = true;
              session.busy = false;
              res.destroy();
            }, Math.min(plan.delayMs, 150));
            return;
          }
          completed = true;
          session.busy = false;
          res.end();
          return;
        }

        timer = setTimeout(sendNext, plan.delayMs);
      };

      // Send first progress frame promptly so streaming UI activates immediately
      timer = setTimeout(sendNext, Math.min(35, plan.delayMs));
      return;
    }

    sendJson(res, 404, { error: '未找到请求的接口路径。' });
  });

  return server;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  const server = createMockServer();
  server.listen(PORT, HOST, () => {
    console.log(`[sse-demo mock] listening on http://${HOST}:${PORT}/demo/`);
    console.log(
      `[sse-demo mock] frameDelay=${FRAME_DELAY_MS}ms, cancel409Window=${CANCEL_WINDOW_MS}ms (mock 数据，非真实查询结果)`
    );
  });
}
