#!/usr/bin/env node
/**
 * 自动化自测脚本：验证 examples/sse-demo 静态白名单、6+1 SSE 夹具、
 * 澄清二轮续问、取消后 409 恢复窗口、以及前端禁用词纪律。
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMockServer } from './mock-server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

function rawHttpRequest(port, method, rawPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: rawPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function parseSseText(text) {
  const events = [];
  const blocks = text
    .replace(/\r\n/g, '\n')
    .split(/\n\n+/)
    .map((b) => b.trim())
    .filter(Boolean);

  for (const block of blocks) {
    const lines = block.split('\n');
    let eventName = null;
    const dataLines = [];
    for (const line of lines) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        const v = line.slice(5);
        dataLines.push(v.startsWith(' ') ? v.slice(1) : v);
      }
    }
    assert.ok(eventName, `SSE block missing event: line -> ${block}`);
    assert.ok(dataLines.length > 0, `SSE block missing data: line -> ${block}`);
    const parsed = JSON.parse(dataLines.join('\n'));
    assert.equal(parsed.type, eventName, `event name (${eventName}) must match JSON type (${parsed.type})`);
    events.push(parsed);
  }
  return events;
}

async function askAndParse(baseUrl, sessionId, question) {
  const res = await fetch(`${baseUrl}/api/sessions/${sessionId}/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question }),
  });
  assert.equal(res.status, 200, `Expected 200 for "${question}", got ${res.status}`);
  assert.equal(res.headers.get('x-mock'), '1');
  assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'));
  const text = await res.text();
  return parseSseText(text);
}

async function run() {
  // Fast frame delay for test speed while keeping realistic cancel window
  process.env.MOCK_FRAME_DELAY_MS = '30';
  process.env.MOCK_CANCEL_WINDOW_MS = '300';

  const server = createMockServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const results = [];

  try {
    // 1. Static whitelist, path traversal (404), non-GET (405)
    for (const p of ['/demo/', '/demo/index.html', '/demo/app.js', '/demo/style.css']) {
      const r = await rawHttpRequest(port, 'GET', p);
      assert.equal(r.status, 200, `GET ${p} should be 200`);
      assert.equal(r.headers['x-mock'], '1', `GET ${p} should have X-Mock: 1`);
    }
    for (const bad of [
      '/demo/../mock/mock-server.mjs',
      '/demo/%2e%2e/README.md',
      '/demo/not-in-whitelist.js',
      '/demo/sub/index.html',
    ]) {
      const r = await rawHttpRequest(port, 'GET', bad);
      assert.equal(r.status, 404, `GET ${bad} should be 404, got ${r.status}`);
    }
    for (const method of ['POST', 'DELETE', 'PUT']) {
      const r = await rawHttpRequest(port, method, '/demo/');
      assert.equal(r.status, 405, `${method} /demo/ should be 405, got ${r.status}`);
    }
    const healthRes = await rawHttpRequest(port, 'GET', '/health');
    assert.equal(healthRes.status, 200);
    assert.equal(JSON.parse(healthRes.body).status, 'ready');
    assert.equal(healthRes.headers['x-mock'], '1');
    results.push('PASS: Static whitelist (200), path traversal (404), non-GET (405), /health (200 + X-Mock: 1)');

    // 2. Session lifecycle & strict validation
    const createRes = await fetch(`${baseUrl}/api/sessions`, { method: 'POST' });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.headers.get('x-mock'), '1');
    const { sessionId } = await createRes.json();
    assert.match(sessionId, /^[0-9a-f-]{36}$/);

    // Invalid content-type -> 415
    const badCt = await fetch(`${baseUrl}/api/sessions/${sessionId}/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ question: 'hi' }),
    });
    assert.equal(badCt.status, 415);

    // Extra key -> 400
    const extraKey = await fetch(`${baseUrl}/api/sessions/${sessionId}/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'hi', extra: true }),
    });
    assert.equal(extraKey.status, 400);

    // Over 8192 bytes -> 413
    const tooLarge = await fetch(`${baseUrl}/api/sessions/${sessionId}/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'a'.repeat(9000) }),
    });
    assert.equal(tooLarge.status, 413);

    // Untrusted origin -> 403
    const badOrigin = await rawHttpRequest(
      port,
      'POST',
      '/api/sessions',
      { Origin: 'https://untrusted.example' }
    );
    assert.equal(badOrigin.status, 403);
    results.push('PASS: Session CRUD, 400/403/413/415 contract validation');

    // 3. Verify all 6+1 SSE fixtures
    // 3.1 result-single.sse
    const singleEvts = await askAndParse(baseUrl, sessionId, '查询上月总销售额');
    assert.equal(singleEvts.at(-1).type, 'done');
    const singleRes = singleEvts.find((e) => e.type === 'result');
    assert.ok(singleRes);
    assert.equal(singleRes.rows[0].total_sales, '1284560.50');
    assert.ok(singleRes.cubeQuery);
    assert.equal(singleRes.truncated, false);
    assert.ok(singleRes.time.start && singleRes.time.endExclusive);

    // 3.2 result-table-truncated.sse (bar chartHint)
    const tableEvts = await askAndParse(baseUrl, sessionId, '按商品查看上月销售额排行');
    assert.equal(tableEvts.at(-1).type, 'done');
    const tableRes = tableEvts.find((e) => e.type === 'result');
    assert.equal(tableRes.truncated, true);
    assert.equal(tableRes.rows.length, 10);
    assert.equal(tableRes.scope.limit, tableRes.rows.length);
    assert.equal(tableRes.cubeQuery.limit, tableRes.rows.length);
    assert.ok(tableRes.rows.some((r) => r.promo_tag === null));
    assert.ok(tableRes.productLabel);
    assert.deepEqual(tableRes.chartHint, {
      type: 'bar',
      xKey: 'product_name',
      yKey: 'sales_amount',
      seriesLabel: '销售额（含税）',
    });

    // 3.2b result-trend-line.sse (line chartHint + monthly ISO timestamps)
    const trendEvts = await askAndParse(baseUrl, sessionId, '按月查看销售额趋势');
    assert.equal(trendEvts.at(-1).type, 'done');
    const trendRes = trendEvts.find((e) => e.type === 'result');
    assert.ok(trendRes);
    assert.ok(Array.isArray(trendRes.rows) && trendRes.rows.length >= 2);
    assert.match(trendRes.rows[0].order_date, /^\d{4}-\d{2}-01T00:00:00\.000$/);
    assert.equal(typeof trendRes.rows[0].gross_revenue, 'string');
    assert.deepEqual(trendRes.chartHint, {
      type: 'line',
      xKey: 'order_date',
      yKey: 'gross_revenue',
      seriesLabel: '销售总额',
    });

    // 3.2c discount rate bar chart route (with % unit & null row safety)
    const discountEvts = await askAndParse(baseUrl, sessionId, '按区域查看 2026 年 10 月折扣率');
    assert.equal(discountEvts.at(-1).type, 'done');
    const discountRes = discountEvts.find((e) => e.type === 'result');
    assert.ok(discountRes);
    assert.equal(discountRes.metric.id, 'discount_rate');
    assert.equal(discountRes.metric.unit, '%');
    assert.ok(discountRes.rows.some((r) => r.discount_rate === null));
    assert.deepEqual(discountRes.chartHint, {
      type: 'bar',
      xKey: 'region.name',
      yKey: 'discount_rate',
      seriesLabel: '折扣率',
    });

    // 3.3 result-two-step.sse
    const twoStepEvts = await askAndParse(baseUrl, sessionId, '找出销售额最高的区域并看其商品排名');
    assert.equal(twoStepEvts.at(-1).type, 'done');
    const twoStepRes = twoStepEvts.find((e) => e.type === 'result');
    assert.ok(Array.isArray(twoStepRes.steps) && twoStepRes.steps.length === 2);
    assert.equal(twoStepRes.steps[1].id, 'product_ranking');
    assert.equal(twoStepRes.steps[1].dependsOn, 'top_region');

    const lowEvents = await askAndParse(baseUrl, sessionId, '找出上月销售总额最低的区域并看其商品排名');
    const low = lowEvents.find((e) => e.type === 'result');
    assert.equal(lowEvents.at(-1).type, 'done');
    assert.match(low.message, /最低/);
    assert.equal(low.steps[0].id, 'lowest_region');
    assert.equal(low.steps[1].dependsOn, low.steps[0].id);
    assert.equal(low.scope.region, low.steps[0].region.label);
    assert.deepEqual(low.cubeQuery.filters[0].values, [low.steps[0].region.id]);
    assert.ok(Number(low.steps[0].value) < Number(twoStepRes.steps[0].value));
    assert.notEqual(low.scope.region, twoStepRes.scope.region);

    // 3.4 clarification-metric.sse + round-2 follow-up
    const clarEvts = await askAndParse(baseUrl, sessionId, '按月查看今年各月收入');
    assert.equal(clarEvts.at(-1).type, 'done');
    const clar = clarEvts.find((e) => e.type === 'clarification');
    assert.equal(clar.field, 'metric');
    assert.ok(Array.isArray(clar.options) && clar.options.length >= 2);

    const followupEvts = await askAndParse(baseUrl, sessionId, clar.options[1].label);
    assert.equal(followupEvts.at(-1).type, 'done');
    const followupRes = followupEvts.find((e) => e.type === 'result');
    assert.ok(followupRes);
    assert.equal(followupRes.metric.id, 'net_revenue');

    // Non-standard inputs should not fall back to the scalar sales result.
    for (const [question, group] of [['各区域销售额对比', 'region'], ['类目销售排行', 'category'], ['品牌销售排行', 'brand']]) {
      const events = await askAndParse(baseUrl, sessionId, question);
      const result = events.find((e) => e.type === 'result');
      assert.deepEqual(result.scope.groupBy, [group]);
      assert.equal(result.rows.reduce((total, row) => total + Math.round(Number(row.sales_amount) * 100), 0), 128456050);
    }
    for (const metric of ['退货率', '转化率', '客单价', 'UV', '复购率']) {
      const events = await askAndParse(baseUrl, sessionId, '各区域' + metric + '排行');
      const refusal = events.find((e) => e.type === 'result');
      assert.match(refusal.message, /Cube 语义层尚未定义/);
      assert.deepEqual(refusal.rows, []);
      assert.equal(events.at(-1).type, 'done');
    }
    await askAndParse(baseUrl, sessionId, '查看收入');
    const switched = await askAndParse(baseUrl, sessionId, '各区域销售额对比');
    assert.deepEqual(switched.find((e) => e.type === 'result').scope.groupBy, ['region']);
    results.push('PASS: Sales group totals, unsupported metrics and switching away from clarification');

    // 3.4b field: "query" confirmation clarification
    const confirmEvts = await askAndParse(baseUrl, sessionId, '恢复查询确认');
    const confirmClar = confirmEvts.find((e) => e.type === 'clarification');
    assert.equal(confirmClar.field, 'query');
    assert.deepEqual(confirmClar.options, [{ id: 'confirm', label: '确认执行' }]);
    const confirmedEvts = await askAndParse(baseUrl, sessionId, '确认执行');
    assert.ok(confirmedEvts.some((e) => e.type === 'result'));

    // 3.5 error-timeout.sse
    const errEvts = await askAndParse(baseUrl, sessionId, '测试查询超时');
    assert.equal(errEvts.at(-1).type, 'done');
    const errEvt = errEvts.find((e) => e.type === 'error');
    assert.equal(errEvt.code, 'QUERY_TIMEOUT');
    assert.equal(errEvt.stage, 'execute');
    assert.equal(errEvt.cause, 'cube_timeout');
    assert.equal(errEvt.retryable, true);

    // 3.6 degraded-progress.sse
    const degEvts = await askAndParse(baseUrl, sessionId, '测试降级回退');
    assert.equal(degEvts.at(-1).type, 'done');
    assert.ok(degEvts.some((e) => e.type === 'progress' && e.degraded === true && e.stage === 'retrieve'));
    assert.ok(degEvts.some((e) => e.type === 'result'));

    // 3.7 result-legacy.sse (zero §5 optional fields, strictly no chartHint)
    const legacyEvts = await askAndParse(baseUrl, sessionId, '旧版兼容测试');
    assert.equal(legacyEvts.at(-1).type, 'done');
    for (const p of legacyEvts.filter((e) => e.type === 'progress')) {
      assert.equal('stage' in p, false);
      assert.equal('degraded' in p, false);
    }
    const legacyRes = legacyEvts.find((e) => e.type === 'result');
    assert.equal('cubeQuery' in legacyRes, false);
    assert.equal('steps' in legacyRes, false);
    assert.equal('productLabel' in legacyRes, false);
    assert.equal('chartHint' in legacyRes, false);
    results.push('PASS: All SSE fixtures (incl. bar/line chartHint, discount_rate & legacy without chartHint) verified');

    // 4. Cancel -> immediate re-ask returns 409 -> retry after 300ms succeeds
    const abortCtrl = new AbortController();
    const slowPromise = fetch(`${baseUrl}/api/sessions/${sessionId}/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '慢查询取消测试' }),
      signal: abortCtrl.signal,
    });
    const slowRes = await slowPromise;
    assert.equal(slowRes.status, 200);
    const reader = slowRes.body.getReader();
    await reader.read(); // Read first progress frame
    abortCtrl.abort();
    await reader.cancel().catch(() => {});

    // Give server a moment to observe close, then ask inside 300ms window
    await new Promise((r) => setTimeout(r, 40));
    const immediateRes = await fetch(`${baseUrl}/api/sessions/${sessionId}/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '查询上月总销售额' }),
    });
    assert.equal(immediateRes.status, 409, `Expected 409 right after cancel, got ${immediateRes.status}`);

    // Wait 320ms and retry -> should succeed with 200
    await new Promise((r) => setTimeout(r, 320));
    const recoveredEvts = await askAndParse(baseUrl, sessionId, '查询上月总销售额');
    assert.equal(recoveredEvts.at(-1).type, 'done');
    assert.ok(recoveredEvts.some((e) => e.type === 'result'));
    results.push('PASS: Cancel -> immediate 409 -> 300ms retry recovery verified');

    // Delete session
    const delRes = await fetch(`${baseUrl}/api/sessions/${sessionId}`, { method: 'DELETE' });
    assert.equal(delRes.status, 204);
    const delAgain = await fetch(`${baseUrl}/api/sessions/${sessionId}`, { method: 'DELETE' });
    assert.equal(delAgain.status, 404);
    results.push('PASS: DELETE /api/sessions/:id -> 204 and post-delete 404 verified');

    // 5. Verify frontend static directory files & forbidden strings
    const publicFiles = fs.readdirSync(PUBLIC_DIR).sort();
    assert.deepEqual(publicFiles, ['app.js', 'index.html', 'style.css']);

    const forbiddenPatterns = [
      { name: 'SQL', re: /sql/i },
      { name: '93%', re: /93%/ },
      { name: '已验证准确率', re: /已验证准确率/ },
      { name: 'localStorage', re: /localstorage/i },
      { name: 'External CDN script/link', re: /<(?:script|link)\b[^>]+https?:\/\//i },
    ];

    for (const file of publicFiles) {
      const content = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
      for (const { name, re } of forbiddenPatterns) {
        assert.equal(
          re.test(content),
          false,
          `Forbidden pattern "${name}" found in public/${file}`
        );
      }
    }

    const appJsContent = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
    assert.ok(
      appJsContent.includes("http://www.w3.org/2000/svg") && appJsContent.includes('createElementNS'),
      'public/app.js must render charts using native SVG DOM (createElementNS)'
    );
    results.push('PASS: Frontend public/ contains strictly 3 files, native SVG DOM, zero CDN & zero forbidden strings');

    for (const line of results) {
      console.log(line);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

run().catch((err) => {
  console.error('VERIFY FAILED:', err);
  process.exitCode = 1;
});
