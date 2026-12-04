const MAX_QUESTION_CHARS = 2000;
const MAX_PAYLOAD_BYTES = 8192;
const CANCEL_RETRY_LIMIT = 3;
const CANCEL_RETRY_DELAY_MS = 300;

const EXAMPLE_QUESTIONS = [
  '查询上月总销售额',
  '按商品查看上月销售额排行',
  '按月查看今年各月收入',
  '找出销售额最高的区域并看其商品排名',
];

const STAGE_LABELS = {
  plan: '规划',
  retrieve: '检索',
  compile: '编译',
  execute: '执行',
  format: '整理',
  session: '会话',
};

const CLARIFICATION_FIELD_LABELS = {
  metric: '指标澄清',
  customer: '客户澄清',
  region: '区域澄清',
  product: '商品澄清',
  time: '时间澄清',
  granularity: '粒度澄清',
  query: '执行确认',
  catalog: '目录候选',
};

const NON_RETRYABLE_KNOWN_CODES = new Set([
  'CANCELLED',
  'CLARIFICATION_REQUIRED',
  'FORBIDDEN',
  'INVALID_INPUT',
  'NO_CLARIFICATION',
  'NO_MATCH',
  'NO_REGION_RESULT',
  'NO_RESULT',
  'PLAN_SCOPE_UNSUPPORTED',
  'TURN_LIMIT',
  'UNKNOWN_METRIC',
]);

const RETRYABLE_KNOWN_CODES = new Set([
  'CUBE_UNAVAILABLE',
  'TIME_LIMIT',
  'QUERY_FAILED',
  'ASK_FAILED',
]);

const utf8Encoder = new TextEncoder();

// Application state (in-memory only; never persisted to browser storage)
const state = {
  sessionId: null,
  bearerToken: '',
  isMock: false,
  streaming: false,
  abortController: null,
  lastTurnWasUserCancelled: false,
  turnSeq: 0,
  selectedTurnId: null,
  turns: new Map(),
};

// DOM references
const el = {
  sessionPill: document.getElementById('session-pill'),
  mockBadge: document.getElementById('mock-badge'),
  authToggleBtn: document.getElementById('auth-toggle-btn'),
  authCloseBtn: document.getElementById('auth-close-btn'),
  authPanel: document.getElementById('auth-panel'),
  tokenForm: document.getElementById('token-form'),
  tokenInput: document.getElementById('bearer-token-input'),
  tokenClearBtn: document.getElementById('token-clear-btn'),
  tokenStatus: document.getElementById('token-status'),
  newSessionBtn: document.getElementById('new-session-btn'),
  noticeBanner: document.getElementById('notice-banner'),
  noticeText: document.getElementById('notice-text'),
  noticeActions: document.getElementById('notice-actions'),
  askForm: document.getElementById('ask-form'),
  questionInput: document.getElementById('question-input'),
  inputCounter: document.getElementById('input-counter'),
  inputError: document.getElementById('input-error'),
  sendBtn: document.getElementById('send-btn'),
  cancelBtn: document.getElementById('cancel-btn'),
  exampleChips: document.getElementById('example-chips'),
  turnList: document.getElementById('turn-list'),
  emptyState: document.getElementById('empty-state'),
  caliberBody: document.getElementById('caliber-body'),
  caliberTurnTag: document.getElementById('caliber-turn-tag'),
};

function formatTime(date = new Date()) {
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function buildAuthHeaders(extra = {}) {
  const headers = { ...extra };
  if (state.bearerToken) {
    headers.Authorization = `Bearer ${state.bearerToken}`;
  }
  return headers;
}

function inspectMockHeader(response) {
  if (!response || !response.headers) return;
  if (response.headers.get('X-Mock') === '1' && !state.isMock) {
    state.isMock = true;
    el.mockBadge.hidden = false;
  }
}

function setSessionPill(kind, text) {
  el.sessionPill.dataset.state = kind;
  el.sessionPill.textContent = text;
}

function showNotice(text, tone = 'info', actions = []) {
  el.noticeText.textContent = text;
  el.noticeBanner.dataset.tone = tone;
  el.noticeActions.replaceChildren();
  for (const act of actions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = act.className || 'btn btn-secondary btn-sm';
    btn.textContent = act.label;
    btn.addEventListener('click', act.onClick);
    el.noticeActions.appendChild(btn);
  }
  el.noticeBanner.hidden = false;
}

function clearNotice() {
  el.noticeBanner.hidden = true;
  el.noticeText.textContent = '';
  el.noticeActions.replaceChildren();
}

function setAuthPanelOpen(open) {
  el.authPanel.hidden = !open;
  el.authToggleBtn.setAttribute('aria-expanded', String(open));
}

function setStreamingUI(active) {
  state.streaming = active;
  el.sendBtn.disabled = active;
  el.questionInput.readOnly = active;
  el.cancelBtn.hidden = !active;
  el.cancelBtn.disabled = !active;
  el.newSessionBtn.disabled = active;

  if (active) {
    setSessionPill('busy', '查询进行中…');
  } else if (state.sessionId) {
    setSessionPill('ready', `会话就绪 (${state.sessionId.slice(0, 8)})`);
  }
}

function validateQuestion(raw) {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: '请输入要查询的问题。' };
  }
  if (trimmed.length > MAX_QUESTION_CHARS) {
    return {
      ok: false,
      error: `问题长度超出 ${MAX_QUESTION_CHARS} 字符上限（当前 ${trimmed.length} 字符）。`,
    };
  }
  const body = JSON.stringify({ question: trimmed });
  const byteLength = utf8Encoder.encode(body).length;
  if (byteLength > MAX_PAYLOAD_BYTES) {
    return {
      ok: false,
      error: `请求体 UTF-8 字节数超出 ${MAX_PAYLOAD_BYTES} 上限（当前 ${byteLength} 字节）。`,
    };
  }
  return { ok: true, question: trimmed, body, byteLength };
}

function updateInputCounter() {
  const raw = el.questionInput.value;
  const trimmed = raw.trim();
  const payloadBytes = utf8Encoder.encode(JSON.stringify({ question: trimmed })).length;
  const over = trimmed.length > MAX_QUESTION_CHARS || payloadBytes > MAX_PAYLOAD_BYTES;

  el.inputCounter.dataset.over = String(over);
  if (payloadBytes > 4096 || over) {
    el.inputCounter.textContent = `${trimmed.length} / ${MAX_QUESTION_CHARS} 字符 (${payloadBytes} / ${MAX_PAYLOAD_BYTES} 字节)`;
  } else {
    el.inputCounter.textContent = `${trimmed.length} / ${MAX_QUESTION_CHARS} 字符`;
  }

  if (!over) {
    el.inputError.hidden = true;
    el.inputError.textContent = '';
  }
}

function showInputError(msg) {
  el.inputError.textContent = msg;
  el.inputError.hidden = false;
}

async function readErrorMessage(response, fallback) {
  try {
    const data = await response.json();
    if (data && typeof data.error === 'string' && data.error.trim()) {
      return data.error.trim();
    }
  } catch {
    // Ignore non-JSON error bodies
  }
  return fallback;
}

function handleUnauthorized(serverMsg) {
  state.sessionId = null;
  setSessionPill('auth', '需要登录');
  setAuthPanelOpen(true);
  showNotice(
    serverMsg || '当前未登录或凭据已失效，请通过 OIDC 登录或输入本地临时 Bearer 凭据。',
    'error'
  );
}

async function probeHealth() {
  try {
    const res = await fetch('/health', { method: 'GET' });
    inspectMockHeader(res);
  } catch {
    // Health probe is best-effort for early X-Mock detection
  }
}

async function createSession({ silentNotice = false } = {}) {
  setSessionPill('init', '正在创建会话…');
  try {
    const res = await fetch('/api/sessions', {
      method: 'POST',
      headers: buildAuthHeaders(),
    });
    inspectMockHeader(res);

    if (res.status === 201) {
      const data = await res.json();
      if (!data || typeof data.sessionId !== 'string') {
        throw new Error('服务端未返回有效 sessionId');
      }
      state.sessionId = data.sessionId;
      state.lastTurnWasUserCancelled = false;
      setSessionPill('ready', `会话就绪 (${state.sessionId.slice(0, 8)})`);
      if (!silentNotice) {
        clearNotice();
      }
      return true;
    }

    const msg = await readErrorMessage(res, `创建会话失败（HTTP ${res.status}）`);
    if (res.status === 401) {
      handleUnauthorized(msg);
      return false;
    }
    if (res.status === 403) {
      setSessionPill('error', '来源受限');
      showNotice('请通过同源地址访问本页面（服务端拒绝了当前请求来源）。', 'error');
      return false;
    }
    if (res.status === 429) {
      setSessionPill('error', '会话配额已满');
      showNotice(msg || '当前账号会话数已达上限（8 个）。', 'warn', [
        {
          label: '关闭旧会话并重试',
          onClick: async () => {
            await closeCurrentSession();
            await createSession();
          },
        },
      ]);
      return false;
    }
    if (res.status === 503) {
      setSessionPill('error', '服务繁忙');
      showNotice(msg || '服务当前会话已满，请稍后重试。', 'warn', [
        { label: '重试建连', onClick: () => createSession() },
      ]);
      return false;
    }

    setSessionPill('error', '建连失败');
    showNotice(msg, 'error', [{ label: '重试建连', onClick: () => createSession() }]);
    return false;
  } catch {
    setSessionPill('error', '连接失败');
    showNotice('无法连接到问数服务，请确认服务已启动且页面与接口同源。', 'error', [
      { label: '重试建连', onClick: () => createSession() },
    ]);
    return false;
  }
}

async function closeCurrentSession() {
  const id = state.sessionId;
  state.sessionId = null;
  if (!id) return;
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: buildAuthHeaders(),
    });
    inspectMockHeader(res);
  } catch {
    // Best-effort cleanup
  }
}

async function resetConversation() {
  if (state.streaming && state.abortController) {
    state.abortController.abort();
  }
  await closeCurrentSession();
  state.turns.clear();
  state.selectedTurnId = null;
  state.turnSeq = 0;
  state.lastTurnWasUserCancelled = false;

  el.turnList.replaceChildren(el.emptyState);
  el.emptyState.hidden = false;
  renderCaliberEmpty();

  const ok = await createSession({ silentNotice: true });
  if (ok) {
    showNotice('已开启新对话，旧会话已关闭。', 'info');
  }
}

function isNumericDisplayValue(val) {
  if (typeof val === 'number') return true;
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  return /^-?\d[\d,]*(?:\.\d+)?%?$/.test(trimmed);
}

function formatCellValue(val) {
  if (val === null || val === undefined) {
    return { text: '—', isNull: true, isNum: false };
  }
  if (typeof val === 'string') {
    return { text: val, isNull: false, isNum: isNumericDisplayValue(val) };
  }
  if (typeof val === 'number') {
    return { text: String(val), isNull: false, isNum: true };
  }
  if (typeof val === 'boolean') {
    return { text: String(val), isNull: false, isNum: false };
  }
  return { text: JSON.stringify(val), isNull: false, isNum: false };
}

function renderCaliberEmpty() {
  el.caliberTurnTag.hidden = true;
  el.caliberTurnTag.textContent = '';
  const p = document.createElement('p');
  p.className = 'caliber-empty';
  p.textContent =
    '暂无查询结果。执行任意问数请求后，此处将显示指标口径定义、时间窗口边界、生效过滤范围与请求号。';
  el.caliberBody.replaceChildren(p);
}

async function copyText(text, btn) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    const prev = btn.textContent;
    btn.textContent = '已复制';
    setTimeout(() => {
      btn.textContent = prev;
    }, 1500);
  } catch {
    btn.textContent = '复制失败';
    setTimeout(() => {
      btn.textContent = '复制';
    }, 1500);
  }
}

function addDlItem(dl, label, value, isMono = false) {
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  if (isMono) dd.className = 'is-mono';
  dd.textContent = value;
  dl.append(dt, dd);
}

function renderCaliberPanel(turnRecord) {
  const result = turnRecord && turnRecord.result;
  if (!result) {
    renderCaliberEmpty();
    return;
  }

  // Highlight selected turn card
  for (const [id, rec] of state.turns.entries()) {
    rec.rootEl.dataset.selected = String(id === turnRecord.id);
  }
  state.selectedTurnId = turnRecord.id;

  el.caliberTurnTag.textContent = `第 ${turnRecord.id} 轮`;
  el.caliberTurnTag.hidden = false;

  const frag = document.createDocumentFragment();

  // 1. Metric definition
  const metricSec = document.createElement('div');
  metricSec.className = 'caliber-section';
  const metricLabel = document.createElement('span');
  metricLabel.className = 'caliber-label';
  metricLabel.textContent = '指标口径';
  const metricTitle = document.createElement('p');
  metricTitle.className = 'caliber-metric-title';
  metricTitle.textContent = (result.metric && result.metric.title) || '未命名指标';
  metricSec.append(metricLabel, metricTitle);

  if (result.metric && result.metric.unit) {
    const unitEl = document.createElement('span');
    unitEl.className = 'caliber-unit';
    unitEl.textContent = `单位：${result.metric.unit}`;
    metricSec.appendChild(unitEl);
  }
  if (result.metric && result.metric.definition) {
    const defEl = document.createElement('p');
    defEl.className = 'caliber-metric-def';
    defEl.textContent = result.metric.definition;
    metricSec.appendChild(defEl);
  }
  frag.appendChild(metricSec);

  // 2. Time range (half-open interval)
  const timeSec = document.createElement('div');
  timeSec.className = 'caliber-section';
  const timeLabel = document.createElement('span');
  timeLabel.className = 'caliber-label';
  timeLabel.textContent = '时间区间';
  const timeBox = document.createElement('div');
  timeBox.className = 'time-range-box';

  if (result.time && (result.time.start || result.time.endExclusive)) {
    const interval = document.createElement('span');
    interval.className = 'time-interval';
    interval.textContent = `[${result.time.start || '—'}, ${result.time.endExclusive || '—'})`;
    const note = document.createElement('span');
    note.className = 'time-note';
    note.textContent = '左闭右开（不含右端点）';
    timeBox.append(interval, note);
  } else {
    const allTime = document.createElement('span');
    allTime.className = 'time-note';
    allTime.textContent = '全部时间';
    timeBox.appendChild(allTime);
  }
  timeSec.append(timeLabel, timeBox);
  frag.appendChild(timeSec);

  // 3. Context attributes
  const ctxSec = document.createElement('div');
  ctxSec.className = 'caliber-section';
  const ctxDl = document.createElement('dl');
  ctxDl.className = 'meta-dl';
  addDlItem(ctxDl, '时区', result.timezone || '—', true);
  addDlItem(ctxDl, '区域范围', result.regionLabel || '全部');
  if (result.productLabel) {
    addDlItem(ctxDl, '商品范围', result.productLabel);
  }
  addDlItem(ctxDl, '目录版本', result.catalogVersion || '—', true);
  ctxSec.appendChild(ctxDl);
  frag.appendChild(ctxSec);

  // 4. Effective scope summary
  if (result.scope && typeof result.scope === 'object') {
    const scope = result.scope;
    const scopeSec = document.createElement('div');
    scopeSec.className = 'caliber-section';
    const scopeLabel = document.createElement('span');
    scopeLabel.className = 'caliber-label';
    scopeLabel.textContent = '生效范围（scope）';

    const scopeDl = document.createElement('dl');
    scopeDl.className = 'meta-dl';
    addDlItem(scopeDl, '指标标识', scope.metric || '全部', true);
    addDlItem(
      scopeDl,
      '分组维度',
      Array.isArray(scope.groupBy) && scope.groupBy.length > 0 ? scope.groupBy.join(', ') : '全部'
    );
    addDlItem(scopeDl, '客户', scope.customer || '全部');
    addDlItem(scopeDl, '区域', scope.region || '全部');
    if (scope.productId) {
      addDlItem(scopeDl, '商品编号', scope.productId, true);
    }
    if (scope.granularity) {
      addDlItem(scopeDl, '时间粒度', scope.granularity);
    }
    if (scope.sort && typeof scope.sort === 'object') {
      addDlItem(
        scopeDl,
        '排序',
        `${scope.sort.field || '—'} (${scope.sort.direction || '—'})`,
        true
      );
    }
    if (typeof scope.limit === 'number') {
      addDlItem(scopeDl, '行数上限', String(scope.limit), true);
    }

    scopeSec.append(scopeLabel, scopeDl);
    frag.appendChild(scopeSec);
  }

  // 5. Request ID with copy button
  const reqSec = document.createElement('div');
  reqSec.className = 'caliber-section';
  const reqLabel = document.createElement('span');
  reqLabel.className = 'caliber-label';
  reqLabel.textContent = '查询请求号（requestId）';

  const reqRow = document.createElement('div');
  reqRow.className = 'request-id-row';
  const reqVal = document.createElement('span');
  reqVal.className = 'request-id-value';
  reqVal.textContent = result.requestId || '—';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'copy-btn';
  copyBtn.textContent = '复制';
  copyBtn.disabled = !result.requestId;
  copyBtn.addEventListener('click', () => {
    if (result.requestId) {
      copyText(result.requestId, copyBtn);
    }
  });

  reqRow.append(reqVal, copyBtn);
  reqSec.append(reqLabel, reqRow);
  frag.appendChild(reqSec);

  el.caliberBody.replaceChildren(frag);
}

function createTurnCard(question) {
  el.emptyState.hidden = true;
  state.turnSeq += 1;
  const id = state.turnSeq;

  const root = document.createElement('article');
  root.className = 'turn-sheet';
  root.dataset.turnId = String(id);

  const header = document.createElement('div');
  header.className = 'turn-header';

  const qWrap = document.createElement('div');
  qWrap.className = 'turn-question-wrap';
  const qTitle = document.createElement('h3');
  qTitle.className = 'turn-question';
  qTitle.textContent = question;
  const qSub = document.createElement('div');
  qSub.className = 'turn-sub';
  const timeSpan = document.createElement('span');
  timeSpan.className = 'turn-time';
  timeSpan.textContent = `第 ${id} 轮  ${formatTime()}`;
  qSub.appendChild(timeSpan);
  qWrap.append(qTitle, qSub);

  const headerRight = document.createElement('div');
  headerRight.className = 'turn-header-right';

  const inspectBtn = document.createElement('button');
  inspectBtn.type = 'button';
  inspectBtn.className = 'btn-link';
  inspectBtn.textContent = '查看口径';
  inspectBtn.hidden = true;

  const statusEl = document.createElement('span');
  statusEl.className = 'turn-status';
  statusEl.dataset.status = 'streaming';
  statusEl.textContent = '执行中';

  headerRight.append(inspectBtn, statusEl);
  header.append(qWrap, headerRight);

  const body = document.createElement('div');
  body.className = 'turn-body';

  const timeline = document.createElement('ol');
  timeline.className = 'timeline';
  timeline.setAttribute('aria-label', '执行阶段时间线');

  const outcome = document.createElement('div');
  outcome.className = 'turn-outcome';

  body.append(timeline, outcome);
  root.append(header, body);
  el.turnList.appendChild(root);

  const record = {
    id,
    question,
    rootEl: root,
    statusEl,
    inspectBtn,
    timelineEl: timeline,
    outcomeEl: outcome,
    result: null,
  };

  inspectBtn.addEventListener('click', () => {
    renderCaliberPanel(record);
  });

  state.turns.set(id, record);
  root.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  return record;
}

function setTurnStatus(turn, statusKey, label) {
  turn.statusEl.dataset.status = statusKey;
  turn.statusEl.textContent = label;
}

function appendTimelineStep(turn, evt) {
  const li = document.createElement('li');
  li.className = 'timeline-item';
  if (evt.degraded === true) {
    li.dataset.degraded = 'true';
  }

  const ts = document.createElement('span');
  ts.className = 'timeline-ts';
  ts.textContent = formatTime();
  li.appendChild(ts);

  if (typeof evt.stage === 'string' && evt.stage.trim()) {
    const stageBadge = document.createElement('span');
    stageBadge.className = 'stage-badge';
    stageBadge.textContent = STAGE_LABELS[evt.stage] || evt.stage;
    li.appendChild(stageBadge);
  }

  if (evt.degraded === true) {
    const degBadge = document.createElement('span');
    degBadge.className = 'degraded-badge';
    degBadge.textContent = '⚠ 已降级';
    li.appendChild(degBadge);
  }

  const msg = document.createElement('span');
  msg.textContent = typeof evt.message === 'string' ? evt.message : '';
  li.appendChild(msg);

  turn.timelineEl.appendChild(li);
}

function renderStepsReceipt(steps) {
  const wrap = document.createElement('div');
  wrap.className = 'steps-receipt';

  const heading = document.createElement('p');
  heading.className = 'steps-heading';
  heading.textContent = '两步计划执行回执';
  wrap.appendChild(heading);

  const list = document.createElement('ol');
  list.className = 'steps-list';

  steps.forEach((step, idx) => {
    const li = document.createElement('li');
    li.className = 'step-row';

    const num = document.createElement('span');
    num.className = 'step-index';
    num.textContent = `步骤 ${idx + 1}`;
    li.appendChild(num);

    if (step && step.id) {
      const idBadge = document.createElement('span');
      idBadge.className = 'step-id';
      idBadge.textContent = String(step.id);
      li.appendChild(idBadge);
    }

    if (step && step.region && typeof step.region === 'object') {
      const regionSpan = document.createElement('span');
      regionSpan.className = 'step-detail';
      regionSpan.textContent = `命中区域：${step.region.label || step.region.id || '—'}`;
      li.appendChild(regionSpan);
    }

    if (step && step.value !== undefined && step.value !== null) {
      const valSpan = document.createElement('span');
      valSpan.className = 'step-value';
      valSpan.textContent = String(step.value);
      li.appendChild(valSpan);
    }

    if (step && step.dependsOn) {
      const depSpan = document.createElement('span');
      depSpan.className = 'step-detail';
      depSpan.textContent = `依赖步骤：${step.dependsOn}`;
      li.appendChild(depSpan);
    }

    if (step && step.requestId) {
      const reqSpan = document.createElement('span');
      reqSpan.className = 'step-req';
      reqSpan.textContent = `requestId: ${step.requestId}`;
      li.appendChild(reqSpan);
    }

    list.appendChild(li);
  });

  wrap.appendChild(list);
  return wrap;
}

function renderResultEvent(turn, evt) {
  turn.result = evt;
  turn.inspectBtn.hidden = false;

  const container = document.createElement('div');
  container.style.display = 'flex';
  container.style.flexDirection = 'column';
  container.style.gap = '12px';

  if (typeof evt.message === 'string' && evt.message) {
    const summary = document.createElement('p');
    summary.className = 'result-summary';
    summary.textContent = evt.message;
    container.appendChild(summary);
  }

  if (evt.truncated === true) {
    const warn = document.createElement('div');
    warn.className = 'truncated-alert';
    warn.setAttribute('role', 'status');
    warn.textContent = '⚠ 结果已截断：当前结果已达到服务端返回行数上限，仅展示前段记录。';
    container.appendChild(warn);
  }

  if (Array.isArray(evt.steps) && evt.steps.length > 0) {
    container.appendChild(renderStepsReceipt(evt.steps));
  }

  // Table rendering (strictly preserve raw values; never parseFloat)
  const columns = Array.isArray(evt.columns) ? evt.columns : [];
  const rows = Array.isArray(evt.rows) ? evt.rows : [];

  const tableWrap = document.createElement('div');
  tableWrap.className = 'table-wrap';

  if (columns.length > 0) {
    const table = document.createElement('table');
    table.className = 'data-table';

    // Determine numeric column alignment from non-null row values
    const colIsNum = columns.map((col) => {
      const nonNulls = rows
        .map((r) => (r && typeof r === 'object' ? r[col.key] : undefined))
        .filter((v) => v !== null && v !== undefined);
      return nonNulls.length > 0 && nonNulls.every((v) => isNumericDisplayValue(v));
    });

    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    columns.forEach((col, i) => {
      const th = document.createElement('th');
      th.scope = 'col';
      if (colIsNum[i]) th.className = 'is-num';
      th.textContent = col.title || col.key || '';
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    if (rows.length === 0) {
      const emptyTr = document.createElement('tr');
      const emptyTd = document.createElement('td');
      emptyTd.colSpan = columns.length;
      emptyTd.className = 'table-empty';
      emptyTd.textContent = '暂无返回数据行。';
      emptyTr.appendChild(emptyTd);
      tbody.appendChild(emptyTr);
    } else {
      for (const row of rows) {
        const tr = document.createElement('tr');
        columns.forEach((col, i) => {
          const td = document.createElement('td');
          const rawVal = row && typeof row === 'object' ? row[col.key] : null;
          const formatted = formatCellValue(rawVal);
          if (colIsNum[i] || formatted.isNum) {
            td.classList.add('is-num');
          }
          if (formatted.isNull) {
            td.classList.add('cell-null');
          }
          td.textContent = formatted.text;
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      }
    }
    table.appendChild(tbody);
    tableWrap.appendChild(table);
    container.appendChild(tableWrap);
  }

  // Semantic layer query disclosure (hide completely when absent)
  if (evt.cubeQuery !== undefined && evt.cubeQuery !== null) {
    const details = document.createElement('details');
    details.className = 'cube-disclosure';

    const summary = document.createElement('summary');
    const titleSpan = document.createElement('span');
    titleSpan.textContent = '语义层查询（Cube Query）';
    const noteSpan = document.createElement('span');
    noteSpan.className = 'cube-note';
    noteSpan.textContent = '口径与权限限制由服务端语义层强制执行';
    summary.append(titleSpan, noteSpan);

    const pre = document.createElement('pre');
    pre.className = 'cube-pre';
    const code = document.createElement('code');
    code.textContent = JSON.stringify(evt.cubeQuery, null, 2);
    pre.appendChild(code);

    details.append(summary, pre);
    container.appendChild(details);
  }

  turn.outcomeEl.appendChild(container);
  renderCaliberPanel(turn);
}

function renderClarificationEvent(turn, evt) {
  setTurnStatus(turn, 'clarification', '待确认');

  const box = document.createElement('div');
  box.className = 'clarification-box';

  const head = document.createElement('div');
  head.className = 'clarification-head';
  if (evt.field) {
    const fieldBadge = document.createElement('span');
    fieldBadge.className = 'clarification-field';
    fieldBadge.textContent = CLARIFICATION_FIELD_LABELS[evt.field] || evt.field;
    head.appendChild(fieldBadge);
  }
  const msg = document.createElement('p');
  msg.className = 'clarification-msg';
  msg.textContent = evt.message || '请选择后续操作。';
  head.appendChild(msg);
  box.appendChild(head);

  if (evt.scope && typeof evt.scope === 'object') {
    const scopeHint = document.createElement('div');
    scopeHint.className = 'error-debug';
    const parts = [];
    if (evt.scope.time && (evt.scope.time.start || evt.scope.time.endExclusive)) {
      parts.push(`时间=[${evt.scope.time.start || '—'}, ${evt.scope.time.endExclusive || '—'})`);
    }
    if (Array.isArray(evt.scope.groupBy) && evt.scope.groupBy.length > 0) {
      parts.push(`维度=${evt.scope.groupBy.join(',')}`);
    }
    if (evt.scope.region) parts.push(`区域=${evt.scope.region}`);
    if (evt.scope.granularity) parts.push(`粒度=${evt.scope.granularity}`);
    if (parts.length > 0) {
      for (const text of parts) {
        const chip = document.createElement('span');
        chip.className = 'debug-chip';
        chip.textContent = text;
        scopeHint.appendChild(chip);
      }
      box.appendChild(scopeHint);
    }
  }

  let options = Array.isArray(evt.options) ? evt.options : [];
  if (options.length === 0 && evt.field === 'query') {
    options = [{ id: 'confirm', label: '确认执行' }];
  }

  if (options.length > 0) {
    const btnGroup = document.createElement('div');
    btnGroup.className = 'clarification-options';

    const buttons = [];
    for (const opt of options) {
      const displayLabel =
        (opt && typeof opt.label === 'string' && opt.label) ||
        (opt && typeof opt.title === 'string' && opt.title) ||
        (opt && opt.id !== undefined ? String(opt.id) : '');
      if (!displayLabel) continue;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'option-btn';
      btn.textContent = displayLabel;
      btn.addEventListener('click', () => {
        if (state.streaming) return;
        btn.dataset.picked = 'true';
        for (const other of buttons) {
          other.disabled = true;
        }
        submitQuestion(displayLabel);
      });
      buttons.push(btn);
      btnGroup.appendChild(btn);
    }

    box.appendChild(btnGroup);
  }

  turn.outcomeEl.appendChild(box);
}

function shouldShowRetryForError(evt) {
  if (evt.retryable === true) return true;
  if (typeof evt.code !== 'string' || !evt.code) return true;
  if (RETRYABLE_KNOWN_CODES.has(evt.code)) return true;
  if (NON_RETRYABLE_KNOWN_CODES.has(evt.code)) return false;
  return true;
}

function renderErrorEvent(turn, evt) {
  const code = typeof evt.code === 'string' ? evt.code : 'UNKNOWN_ERROR';
  const isCancelled = code === 'CANCELLED';

  setTurnStatus(turn, isCancelled ? 'cancelled' : 'error', isCancelled ? '已取消' : '查询异常');

  const alert = document.createElement('div');
  alert.className = 'outcome-alert';
  alert.setAttribute('role', 'alert');
  if (isCancelled) {
    alert.dataset.tone = 'neutral';
  }

  const mainRow = document.createElement('div');
  mainRow.className = 'error-main-row';

  const copy = document.createElement('div');
  copy.className = 'error-copy';

  const codeSpan = document.createElement('span');
  codeSpan.className = 'error-code';
  codeSpan.textContent = code;
  const msgSpan = document.createElement('span');
  msgSpan.textContent = evt.message || '问数未能完成。';
  copy.append(codeSpan, msgSpan);
  mainRow.appendChild(copy);

  if (shouldShowRetryForError(evt)) {
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'btn btn-secondary btn-sm';
    retryBtn.textContent = '重试';
    retryBtn.addEventListener('click', () => {
      if (state.streaming) return;
      submitQuestion(turn.question);
    });
    mainRow.appendChild(retryBtn);
  }

  alert.appendChild(mainRow);

  // Optional debug metadata from contract §5.4 (grey chips only, never used for branching)
  const debugParts = [];
  if (typeof evt.stage === 'string' && evt.stage) {
    debugParts.push(`stage=${evt.stage}`);
  }
  if (typeof evt.cause === 'string' && evt.cause) {
    debugParts.push(`cause=${evt.cause}`);
  }
  if (evt.degraded === true) {
    debugParts.push('degraded=true');
  }

  if (debugParts.length > 0) {
    const debugRow = document.createElement('div');
    debugRow.className = 'error-debug';
    for (const part of debugParts) {
      const chip = document.createElement('span');
      chip.className = 'debug-chip';
      chip.textContent = part;
      debugRow.appendChild(chip);
    }
    alert.appendChild(debugRow);
  }

  turn.outcomeEl.appendChild(alert);
}

function renderTurnNotice(turn, { tone, statusKey, statusLabel, message, allowManualRetry = false }) {
  setTurnStatus(turn, statusKey, statusLabel);

  const alert = document.createElement('div');
  alert.className = 'outcome-alert';
  alert.dataset.tone = tone;

  const row = document.createElement('div');
  row.className = 'error-main-row';

  const msg = document.createElement('span');
  msg.textContent = message;
  row.appendChild(msg);

  if (allowManualRetry) {
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'btn btn-secondary btn-sm';
    retryBtn.textContent = '重试';
    retryBtn.addEventListener('click', () => {
      if (state.streaming) return;
      submitQuestion(turn.question);
    });
    row.appendChild(retryBtn);
  }

  alert.appendChild(row);
  turn.outcomeEl.appendChild(alert);
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const id = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(id);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal) {
      if (signal.aborted) {
        clearTimeout(id);
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function fetchAskWithCancelRetry(body, signal, turn) {
  const allowCancelRetry = state.lastTurnWasUserCancelled;
  // Consume the post-cancel flag on this next user-initiated question
  state.lastTurnWasUserCancelled = false;

  const maxAttempts = allowCancelRetry ? CANCEL_RETRY_LIMIT + 1 : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const res = await fetch(`/api/sessions/${encodeURIComponent(state.sessionId)}/ask`, {
      method: 'POST',
      headers: buildAuthHeaders({
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      }),
      body,
      signal,
    });
    inspectMockHeader(res);

    if (res.status === 409 && attempt < maxAttempts) {
      appendTimelineStep(turn, {
        stage: 'session',
        message: `上一轮取消正在释放会话，${CANCEL_RETRY_DELAY_MS}ms 后自动重试（${attempt}/${CANCEL_RETRY_LIMIT}）。`,
      });
      await sleep(CANCEL_RETRY_DELAY_MS, signal);
      continue;
    }

    return res;
  }

  throw new Error('Unexpected retry loop exit');
}

function processSseBlock(block, turn, tracker) {
  const lines = block.split('\n');
  const dataLines = [];

  for (const line of lines) {
    if (line.startsWith('data:')) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
    }
  }

  if (dataLines.length === 0) return;

  let payload;
  try {
    payload = JSON.parse(dataLines.join('\n'));
  } catch {
    return;
  }

  if (!payload || typeof payload !== 'object' || typeof payload.type !== 'string') {
    return;
  }

  switch (payload.type) {
    case 'progress':
      appendTimelineStep(turn, payload);
      break;
    case 'result':
      tracker.hasOutcome = true;
      tracker.outcomeType = 'result';
      renderResultEvent(turn, payload);
      break;
    case 'clarification':
      tracker.hasOutcome = true;
      tracker.outcomeType = 'clarification';
      renderClarificationEvent(turn, payload);
      break;
    case 'error':
      tracker.hasOutcome = true;
      tracker.outcomeType = 'error';
      renderErrorEvent(turn, payload);
      break;
    case 'done':
      tracker.receivedDone = true;
      break;
    default:
      // Forward compatibility: silently ignore unknown event types
      break;
  }
}

async function consumeSseStream(response, turn) {
  const tracker = {
    receivedDone: false,
    hasOutcome: false,
    outcomeType: null,
  };

  if (!response.body) {
    renderTurnNotice(turn, {
      tone: 'warn',
      statusKey: 'disconnected',
      statusLabel: '连接中断',
      message: '连接中断：响应流不可读，未自动重发。',
      allowManualRetry: true,
    });
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

    let splitIdx = buffer.indexOf('\n\n');
    while (splitIdx !== -1) {
      const block = buffer.slice(0, splitIdx).trim();
      buffer = buffer.slice(splitIdx + 2);
      if (block) {
        processSseBlock(block, turn, tracker);
      }
      splitIdx = buffer.indexOf('\n\n');
    }
  }

  // Flush final decoder bytes and trailing frame if any
  buffer += decoder.decode().replace(/\r\n/g, '\n');
  const tail = buffer.trim();
  if (tail) {
    processSseBlock(tail, turn, tracker);
  }

  if (!tracker.receivedDone) {
    renderTurnNotice(turn, {
      tone: 'warn',
      statusKey: 'disconnected',
      statusLabel: '连接中断',
      message: '连接中断：未收到服务端结束信号，输入已解锁且不会自动重发。',
      allowManualRetry: true,
    });
    return;
  }

  if (tracker.outcomeType === 'result' || !tracker.hasOutcome) {
    setTurnStatus(turn, 'done', '已完成');
  }
}

async function handlePreStreamHttpError(res, turn) {
  const msg = await readErrorMessage(res, `请求失败（HTTP ${res.status}）`);

  if (res.status === 400) {
    renderTurnNotice(turn, {
      tone: 'error',
      statusKey: 'error',
      statusLabel: '输入有误',
      message: msg,
    });
    return;
  }

  if (res.status === 401) {
    handleUnauthorized(msg);
    renderTurnNotice(turn, {
      tone: 'error',
      statusKey: 'error',
      statusLabel: '未认证',
      message: msg || '登录凭据无效或已过期，请先完成认证。',
    });
    return;
  }

  if (res.status === 403) {
    showNotice('请通过同源地址访问本页面。', 'error');
    renderTurnNotice(turn, {
      tone: 'error',
      statusKey: 'error',
      statusLabel: '来源受限',
      message: '请通过同源地址访问（HTTP 403）。',
    });
    return;
  }

  if (res.status === 404) {
    state.sessionId = null;
    const recreated = await createSession({ silentNotice: true });
    if (recreated) {
      showNotice('会话已重置，上下文已清空。', 'warn');
    }
    renderTurnNotice(turn, {
      tone: 'warn',
      statusKey: 'error',
      statusLabel: '会话已重置',
      message: '原会话已失效并自动重建，上下文已清空；如需继续请点击重试。',
      allowManualRetry: true,
    });
    return;
  }

  if (res.status === 409) {
    renderTurnNotice(turn, {
      tone: 'warn',
      statusKey: 'error',
      statusLabel: '会话繁忙',
      message: '上一轮尚未结束，请稍候再试。',
      allowManualRetry: true,
    });
    return;
  }

  if (res.status === 413) {
    renderTurnNotice(turn, {
      tone: 'error',
      statusKey: 'error',
      statusLabel: '内容过长',
      message: msg || '问题内容超出 8192 字节上限，请精简后重新提交。',
    });
    return;
  }

  if (res.status === 405 || res.status === 415) {
    renderTurnNotice(turn, {
      tone: 'error',
      statusKey: 'error',
      statusLabel: '请求异常',
      message: `前端请求格式与接口约定不匹配（HTTP ${res.status}）。`,
    });
    return;
  }

  if (res.status === 429) {
    showNotice(msg || '当前账号会话数已达上限（8 个）。', 'warn', [
      {
        label: '关闭旧会话',
        onClick: async () => {
          await closeCurrentSession();
          await createSession();
        },
      },
    ]);
    renderTurnNotice(turn, {
      tone: 'warn',
      statusKey: 'error',
      statusLabel: '配额已满',
      message: msg || '当前账号会话数已达上限，请先关闭旧会话。',
    });
    return;
  }

  if (res.status === 503 || res.status >= 500) {
    renderTurnNotice(turn, {
      tone: 'error',
      statusKey: 'error',
      statusLabel: '服务异常',
      message: msg || '服务暂时不可用，请稍后重试。',
      allowManualRetry: true,
    });
    return;
  }

  renderTurnNotice(turn, {
    tone: 'error',
    statusKey: 'error',
    statusLabel: `HTTP ${res.status}`,
    message: msg,
    allowManualRetry: true,
  });
}

async function submitQuestion(rawText) {
  if (state.streaming) return;

  const validation = validateQuestion(rawText);
  if (!validation.ok) {
    showInputError(validation.error);
    return;
  }

  el.inputError.hidden = true;
  el.inputError.textContent = '';

  if (!state.sessionId) {
    const created = await createSession({ silentNotice: true });
    if (!created) return;
  }

  const turn = createTurnCard(validation.question);
  el.questionInput.value = '';
  updateInputCounter();

  const controller = new AbortController();
  state.abortController = controller;
  setStreamingUI(true);

  try {
    const response = await fetchAskWithCancelRetry(validation.body, controller.signal, turn);

    if (!response.ok) {
      await handlePreStreamHttpError(response, turn);
      return;
    }

    await consumeSseStream(response, turn);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      state.lastTurnWasUserCancelled = true;
      renderTurnNotice(turn, {
        tone: 'neutral',
        statusKey: 'cancelled',
        statusLabel: '已取消',
        message: '已取消本轮查询。',
      });
    } else {
      renderTurnNotice(turn, {
        tone: 'warn',
        statusKey: 'disconnected',
        statusLabel: '连接中断',
        message: '连接中断：网络或服务异常终止了流式响应，未自动重发。',
        allowManualRetry: true,
      });
    }
  } finally {
    state.abortController = null;
    setStreamingUI(false);
    el.questionInput.focus();
  }
}

function initExampleChips() {
  const frag = document.createDocumentFragment();
  for (const text of EXAMPLE_QUESTIONS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'example-chip';
    btn.textContent = text;
    btn.addEventListener('click', () => {
      if (state.streaming) return;
      el.questionInput.value = text;
      updateInputCounter();
      el.questionInput.focus();
    });
    frag.appendChild(btn);
  }
  el.exampleChips.replaceChildren(frag);
}

function bindEvents() {
  el.questionInput.addEventListener('input', updateInputCounter);

  el.questionInput.addEventListener('keydown', (evt) => {
    if (evt.key === 'Enter' && !evt.shiftKey && !evt.isComposing) {
      evt.preventDefault();
      if (!state.streaming) {
        submitQuestion(el.questionInput.value);
      }
    }
  });

  el.askForm.addEventListener('submit', (evt) => {
    evt.preventDefault();
    submitQuestion(el.questionInput.value);
  });

  el.cancelBtn.addEventListener('click', () => {
    if (state.streaming && state.abortController) {
      state.abortController.abort();
    }
  });

  el.newSessionBtn.addEventListener('click', () => {
    resetConversation();
  });

  el.authToggleBtn.addEventListener('click', () => {
    setAuthPanelOpen(el.authPanel.hidden);
  });

  el.authCloseBtn.addEventListener('click', () => {
    setAuthPanelOpen(false);
  });

  el.tokenForm.addEventListener('submit', async (evt) => {
    evt.preventDefault();
    const token = el.tokenInput.value.trim();
    if (!token) {
      el.tokenStatus.textContent = '请输入非空 Bearer Token。';
      return;
    }
    state.bearerToken = token;
    el.tokenInput.value = '';
    el.tokenStatus.textContent = '已应用内存凭据，正在建立会话…';
    const ok = await createSession();
    if (ok) {
      el.tokenStatus.textContent = '内存凭据已生效（仅存当前页面内存）。';
      setAuthPanelOpen(false);
    } else {
      el.tokenStatus.textContent = '凭据验证未通过，请核对后重新输入。';
    }
  });

  el.tokenClearBtn.addEventListener('click', () => {
    state.bearerToken = '';
    el.tokenInput.value = '';
    el.tokenStatus.textContent = '已清除内存中的 Bearer 凭据。';
  });
}

async function bootstrap() {
  initExampleChips();
  bindEvents();
  updateInputCounter();
  await probeHealth();
  await createSession();
}

bootstrap();
