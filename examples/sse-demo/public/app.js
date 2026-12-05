const MAX_QUESTION_CHARS = 2000;
const MAX_PAYLOAD_BYTES = 8192;
const CANCEL_RETRY_LIMIT = 3;
const CANCEL_RETRY_DELAY_MS = 300;

const EXAMPLE_QUESTIONS = [
  '查询上月总销售额',
  '按商品查看上月销售额排行',
  '按月查看销售额趋势',
  '按区域查看 2026 年 10 月折扣率',
  '按月查看今年各月收入',
  '找出销售额最高的区域并看其商品排名',
];

const SVG_NS = 'http://www.w3.org/2000/svg';
let chartUidSeq = 0;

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

function createSvgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) {
      node.setAttribute(k, String(v));
    }
  }
  return node;
}

function appendSvgTitle(parent, text) {
  const title = createSvgEl('title');
  title.textContent = text;
  parent.appendChild(title);
  return title;
}

// Strictly used ONLY for SVG geometry coordinates; never for displayed numeric text
function parseNumericForChartCoord(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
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

// Preserve backend raw string verbatim; append metric.unit without reformatting digits
function formatRawValueWithUnit(raw, unit) {
  if (raw === null || raw === undefined) return '—';
  const rawStr = typeof raw === 'string' ? raw : String(raw);
  if (!rawStr.trim()) return '—';
  const u = typeof unit === 'string' ? unit.trim() : '';
  if (!u) return rawStr;
  if (u === '%') {
    return rawStr.endsWith('%') ? rawStr : `${rawStr}%`;
  }
  if (rawStr.endsWith(u)) return rawStr;
  return `${rawStr} ${u}`;
}

function formatTimeAxisLabel(raw) {
  if (raw === null || raw === undefined) return '—';
  const s = String(raw).trim();
  if (!s) return '—';
  const monthIso = /^(\d{4}-\d{2})-01(?:T00:00:00(?:\.000)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(s);
  if (monthIso) return monthIso[1];
  const dayIso = /^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.000)?(?:Z|[+-]\d{2}:?\d{2})?$/.exec(s);
  if (dayIso) return dayIso[1];
  return s;
}

function truncateAxisLabel(text, maxUnits) {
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

function niceStep(roughStep) {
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

function computeNiceAxisScale(values, { includeZero = true } = {}) {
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

  const targetIntervals = 4;
  const step = niceStep((paddedMax - paddedMin) / targetIntervals);
  const niceMin = Math.floor(paddedMin / step) * step;
  const niceMax = Math.ceil(paddedMax / step) * step;

  const ticks = [];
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

function formatAxisTick(val) {
  const clean = (n) => String(Number(n.toFixed(4)));
  const abs = Math.abs(val);
  if (abs >= 1e8) return `${clean(val / 1e8)}亿`;
  if (abs >= 1e4) return `${clean(val / 1e4)}万`;
  return clean(val);
}

function buildBarPath(x, y, w, h, radius, roundTop) {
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

function resolveChartModel(evt, columns, rows) {
  const hint = evt && evt.chartHint;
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

  const points = rows.map((row, index) => {
    const safeRow = row && typeof row === 'object' ? row : {};
    const rawX = safeRow[xKey];
    const rawY = safeRow[yKey];
    const numY = parseNumericForChartCoord(rawY);
    const fullX =
      rawX === null || rawX === undefined || String(rawX).trim() === '' ? '—' : String(rawX);
    const displayY = numY === null ? '—' : formatRawValueWithUnit(rawY, unit);
    return { index, rawX, fullX, rawY, numY, displayY };
  });

  const validValues = points.filter((p) => p.numY !== null).map((p) => p.numY);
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

function showChartTooltip(cardEl, tooltipEl, clientX, clientY, xText, seriesLabel, valueText) {
  tooltipEl.replaceChildren();

  const xDiv = document.createElement('div');
  xDiv.className = 'chart-tooltip-x';
  xDiv.textContent = xText;

  const yDiv = document.createElement('div');
  yDiv.className = 'chart-tooltip-y';
  const labelSpan = document.createElement('span');
  labelSpan.textContent = `${seriesLabel}：`;
  const valStrong = document.createElement('strong');
  valStrong.className = 'chart-tooltip-val';
  valStrong.textContent = valueText;
  yDiv.append(labelSpan, valStrong);

  tooltipEl.append(xDiv, yDiv);
  tooltipEl.hidden = false;

  const cardRect = cardEl.getBoundingClientRect();
  const tipRect = tooltipEl.getBoundingClientRect();
  let left = clientX - cardRect.left + 12;
  let top = clientY - cardRect.top - tipRect.height - 10;

  if (left + tipRect.width > cardRect.width - 8) {
    left = Math.max(8, clientX - cardRect.left - tipRect.width - 12);
  }
  if (left < 8) left = 8;
  if (top < 8) {
    top = Math.min(cardRect.height - tipRect.height - 8, clientY - cardRect.top + 14);
  }
  if (top < 8) top = 8;

  tooltipEl.style.left = `${Math.round(left)}px`;
  tooltipEl.style.top = `${Math.round(top)}px`;
}

function hideChartTooltip(tooltipEl) {
  tooltipEl.hidden = true;
}

function bindTooltipHandlers(targetEl, cardEl, tooltipEl, point, seriesLabel, onActiveChange) {
  const showFromEvent = (evt) => {
    if (onActiveChange) onActiveChange(true);
    let cx = evt.clientX;
    let cy = evt.clientY;
    if (typeof cx !== 'number' || typeof cy !== 'number' || (cx === 0 && cy === 0)) {
      const r = targetEl.getBoundingClientRect();
      cx = r.left + r.width / 2;
      cy = r.top + r.height / 2;
    }
    showChartTooltip(cardEl, tooltipEl, cx, cy, point.fullX, seriesLabel, point.displayY);
  };

  const hide = () => {
    if (onActiveChange) onActiveChange(false);
    hideChartTooltip(tooltipEl);
  };

  targetEl.addEventListener('mouseenter', showFromEvent);
  targetEl.addEventListener('mousemove', showFromEvent);
  targetEl.addEventListener('mouseleave', hide);
  targetEl.addEventListener('focus', showFromEvent);
  targetEl.addEventListener('blur', hide);
}

function buildBarChartCard(model) {
  chartUidSeq += 1;
  const uid = `bar-${chartUidSeq}`;
  const card = document.createElement('div');
  card.className = 'chart-card';

  const frame = document.createElement('div');
  frame.className = 'chart-frame';

  const tooltip = document.createElement('div');
  tooltip.className = 'chart-tooltip';
  tooltip.setAttribute('role', 'tooltip');
  tooltip.hidden = true;

  const n = model.points.length;
  const svgWidth = Math.max(640, n * 102 + 96);
  const svgHeight = 286;
  const pad = { top: 34, right: 24, bottom: 50, left: 62 };
  const plotW = svgWidth - pad.left - pad.right;
  const plotH = svgHeight - pad.top - pad.bottom;

  const scale = computeNiceAxisScale(model.validValues, { includeZero: true });
  const yToPx = (val) =>
    pad.top + plotH - ((val - scale.min) / (scale.max - scale.min)) * plotH;
  const zeroY = Math.max(pad.top, Math.min(pad.top + plotH, yToPx(0)));

  const svg = createSvgEl('svg', {
    class: 'chart-svg',
    viewBox: `0 0 ${svgWidth} ${svgHeight}`,
    role: 'img',
    'aria-label': `${model.seriesLabel} 柱状图`,
  });
  if (n > 7) {
    svg.style.minWidth = `${svgWidth}px`;
  }

  // Bar gradient definition
  const defs = createSvgEl('defs');
  const grad = createSvgEl('linearGradient', {
    id: `${uid}-fill`,
    x1: '0',
    y1: '0',
    x2: '0',
    y2: '1',
  });
  grad.append(
    createSvgEl('stop', { offset: '0%', 'stop-color': '#2563eb' }),
    createSvgEl('stop', { offset: '100%', 'stop-color': '#1d4ed8' })
  );
  defs.appendChild(grad);
  svg.appendChild(defs);

  // Horizontal grid lines and Y-axis ticks
  const gridLayer = createSvgEl('g');
  for (const tick of scale.ticks) {
    const y = yToPx(tick);
    const isZero = tick === 0;
    gridLayer.appendChild(
      createSvgEl('line', {
        x1: pad.left,
        y1: y,
        x2: svgWidth - pad.right,
        y2: y,
        class: isZero ? 'svg-baseline' : 'svg-grid-line',
      })
    );
    const tickLabel = createSvgEl('text', {
      x: pad.left - 10,
      y,
      'text-anchor': 'end',
      'dominant-baseline': 'middle',
      class: 'svg-y-tick',
    });
    tickLabel.textContent = formatAxisTick(tick);
    gridLayer.appendChild(tickLabel);
  }
  // Ensure bottom axis border is visible even when min < 0
  if (scale.min < 0) {
    gridLayer.appendChild(
      createSvgEl('line', {
        x1: pad.left,
        y1: pad.top + plotH,
        x2: svgWidth - pad.right,
        y2: pad.top + plotH,
        class: 'svg-baseline',
      })
    );
  }
  svg.appendChild(gridLayer);

  // Bars & X-axis labels
  const slotW = plotW / n;
  const barW = Math.min(44, Math.max(18, slotW * 0.44));
  const maxLabelUnits = Math.max(6, Math.floor((slotW - 10) / 6.2));
  const barsLayer = createSvgEl('g');

  model.points.forEach((pt, idx) => {
    const slotX = pad.left + idx * slotW;
    const cx = slotX + slotW / 2;

    const group = createSvgEl('g', {
      class: 'svg-bar-group',
      tabindex: '0',
      role: 'graphics-symbol',
      'aria-label': `${pt.fullX}，${model.seriesLabel}：${pt.displayY}`,
    });
    appendSvgTitle(group, `${pt.fullX}：${pt.displayY}`);

    // Subtle hover backdrop per column
    group.appendChild(
      createSvgEl('rect', {
        x: slotX + 3,
        y: pad.top,
        width: Math.max(0, slotW - 6),
        height: plotH,
        rx: 3,
        class: 'svg-slot-bg',
      })
    );

    if (pt.numY !== null) {
      const valY = yToPx(pt.numY);
      const isPositive = pt.numY >= 0;
      const rawH = Math.abs(zeroY - valY);
      const barH = pt.numY === 0 ? 1.5 : Math.max(2, rawH);
      const barTop = isPositive ? zeroY - barH : zeroY;
      const barX = cx - barW / 2;

      group.appendChild(
        createSvgEl('path', {
          d: buildBarPath(barX, barTop, barW, barH, 3.5, isPositive),
          fill: `url(#${uid}-fill)`,
          class: 'svg-bar-rect',
        })
      );

      const valText = createSvgEl('text', {
        x: cx,
        y: isPositive ? Math.max(14, barTop - 7) : Math.min(pad.top + plotH + 12, barTop + barH + 13),
        'text-anchor': 'middle',
        class: 'svg-value-label',
      });
      valText.textContent = pt.displayY;
      group.appendChild(valText);
    } else {
      const nullText = createSvgEl('text', {
        x: cx,
        y: zeroY - 8,
        'text-anchor': 'middle',
        class: 'svg-null-label',
      });
      nullText.textContent = '—';
      group.appendChild(nullText);
    }

    const xLabel = createSvgEl('text', {
      x: cx,
      y: pad.top + plotH + 22,
      'text-anchor': 'middle',
      class: 'svg-axis-label',
    });
    xLabel.textContent = truncateAxisLabel(pt.fullX, maxLabelUnits);
    appendSvgTitle(xLabel, pt.fullX);
    group.appendChild(xLabel);

    bindTooltipHandlers(group, card, tooltip, pt, model.seriesLabel);
    barsLayer.appendChild(group);
  });

  svg.appendChild(barsLayer);
  frame.appendChild(svg);
  card.append(frame, tooltip);
  return card;
}

function buildLineChartCard(model) {
  chartUidSeq += 1;
  const uid = `line-${chartUidSeq}`;
  const card = document.createElement('div');
  card.className = 'chart-card';

  const frame = document.createElement('div');
  frame.className = 'chart-frame';

  const tooltip = document.createElement('div');
  tooltip.className = 'chart-tooltip';
  tooltip.setAttribute('role', 'tooltip');
  tooltip.hidden = true;

  const n = model.points.length;
  const svgWidth = Math.max(640, n * 102 + 96);
  const svgHeight = 286;
  const pad = { top: 36, right: 44, bottom: 48, left: 62 };
  const plotW = svgWidth - pad.left - pad.right;
  const plotH = svgHeight - pad.top - pad.bottom;

  const includeZero = model.validValues.every((v) => v >= 0);
  const scale = computeNiceAxisScale(model.validValues, { includeZero });
  const yToPx = (val) =>
    pad.top + plotH - ((val - scale.min) / (scale.max - scale.min)) * plotH;
  const baselineY = pad.top + plotH;

  const xInset = Math.min(34, plotW / (n * 2));
  const usableW = Math.max(1, plotW - xInset * 2);
  const xAt = (idx) => (n === 1 ? pad.left + plotW / 2 : pad.left + xInset + (idx / (n - 1)) * usableW);

  const svg = createSvgEl('svg', {
    class: 'chart-svg',
    viewBox: `0 0 ${svgWidth} ${svgHeight}`,
    role: 'img',
    'aria-label': `${model.seriesLabel} 折线图`,
  });
  if (n > 7) {
    svg.style.minWidth = `${svgWidth}px`;
  }

  // Soft area gradient
  const defs = createSvgEl('defs');
  const areaGrad = createSvgEl('linearGradient', {
    id: `${uid}-area`,
    x1: '0',
    y1: '0',
    x2: '0',
    y2: '1',
  });
  areaGrad.append(
    createSvgEl('stop', { offset: '0%', 'stop-color': '#1d4ed8', 'stop-opacity': '0.20' }),
    createSvgEl('stop', { offset: '100%', 'stop-color': '#1d4ed8', 'stop-opacity': '0.01' })
  );
  defs.appendChild(areaGrad);
  svg.appendChild(defs);

  // Horizontal grid lines and Y-axis ticks
  const gridLayer = createSvgEl('g');
  for (const tick of scale.ticks) {
    const y = yToPx(tick);
    const isBottom = tick === scale.min;
    gridLayer.appendChild(
      createSvgEl('line', {
        x1: pad.left,
        y1: y,
        x2: svgWidth - pad.right,
        y2: y,
        class: isBottom ? 'svg-baseline' : 'svg-grid-line',
      })
    );
    const tickLabel = createSvgEl('text', {
      x: pad.left - 10,
      y,
      'text-anchor': 'end',
      'dominant-baseline': 'middle',
      class: 'svg-y-tick',
    });
    tickLabel.textContent = formatAxisTick(tick);
    gridLayer.appendChild(tickLabel);
  }
  svg.appendChild(gridLayer);

  // Contiguous non-null segments for area + polyline (safely breaks across null values)
  const segments = [];
  let currentSeg = [];
  model.points.forEach((pt, idx) => {
    if (pt.numY !== null) {
      currentSeg.push({ x: xAt(idx), y: yToPx(pt.numY), pt });
    } else if (currentSeg.length > 0) {
      segments.push(currentSeg);
      currentSeg = [];
    }
  });
  if (currentSeg.length > 0) segments.push(currentSeg);

  const seriesLayer = createSvgEl('g');
  for (const seg of segments) {
    if (seg.length < 2) continue;
    const lineD = seg.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ');
    const areaD = `${lineD} L ${seg[seg.length - 1].x.toFixed(2)},${baselineY.toFixed(2)} L ${seg[0].x.toFixed(2)},${baselineY.toFixed(2)} Z`;

    seriesLayer.appendChild(
      createSvgEl('path', {
        d: areaD,
        fill: `url(#${uid}-area)`,
      })
    );
    seriesLayer.appendChild(
      createSvgEl('path', {
        d: lineD,
        class: 'svg-line-path',
      })
    );
  }
  svg.appendChild(seriesLayer);

  // Interactive hover crosshair
  const crosshair = createSvgEl('line', {
    x1: pad.left,
    y1: pad.top,
    x2: pad.left,
    y2: baselineY,
    class: 'svg-crosshair',
    visibility: 'hidden',
  });
  svg.appendChild(crosshair);

  // Points & time X-axis labels
  const stepX = n > 1 ? usableW / (n - 1) : plotW;
  const maxLabelUnits = Math.max(7, Math.floor((stepX - 6) / 6.2));
  const pointsLayer = createSvgEl('g');

  model.points.forEach((pt, idx) => {
    const cx = xAt(idx);
    const formattedX = formatTimeAxisLabel(pt.fullX);
    const isTimeLike = /^\d{4}-\d{2}/.test(formattedX);

    const xLabel = createSvgEl('text', {
      x: cx,
      y: baselineY + 22,
      'text-anchor': 'middle',
      class: isTimeLike ? 'svg-axis-label is-time' : 'svg-axis-label',
    });
    xLabel.textContent = truncateAxisLabel(formattedX, maxLabelUnits);
    appendSvgTitle(xLabel, pt.fullX);
    pointsLayer.appendChild(xLabel);

    const group = createSvgEl('g', {
      class: 'svg-point-group',
      tabindex: '0',
      role: 'graphics-symbol',
      'aria-label': `${pt.fullX}，${model.seriesLabel}：${pt.displayY}`,
    });
    appendSvgTitle(group, `${pt.fullX}：${pt.displayY}`);

    if (pt.numY !== null) {
      const cy = yToPx(pt.numY);

      // Generous invisible hit circle for easy hover
      group.appendChild(
        createSvgEl('circle', {
          cx,
          cy,
          r: 14,
          fill: 'transparent',
        })
      );

      const dot = createSvgEl('circle', {
        cx,
        cy,
        r: 4.5,
        class: 'svg-point-dot',
      });
      group.appendChild(dot);

      const valText = createSvgEl('text', {
        x: cx,
        y: Math.max(15, cy - 11),
        'text-anchor': 'middle',
        class: 'svg-value-label svg-value-halo',
      });
      valText.textContent = pt.displayY;
      group.appendChild(valText);

      bindTooltipHandlers(group, card, tooltip, pt, model.seriesLabel, (active) => {
        dot.setAttribute('r', active ? '6' : '4.5');
        crosshair.setAttribute('x1', String(cx));
        crosshair.setAttribute('x2', String(cx));
        crosshair.setAttribute('visibility', active ? 'visible' : 'hidden');
      });
    } else {
      const cy = baselineY - 10;
      group.appendChild(
        createSvgEl('circle', {
          cx,
          cy,
          r: 4,
          class: 'svg-point-null',
        })
      );
      const nullText = createSvgEl('text', {
        x: cx,
        y: cy - 9,
        'text-anchor': 'middle',
        class: 'svg-null-label',
      });
      nullText.textContent = '—';
      group.appendChild(nullText);

      bindTooltipHandlers(group, card, tooltip, pt, model.seriesLabel, (active) => {
        crosshair.setAttribute('x1', String(cx));
        crosshair.setAttribute('x2', String(cx));
        crosshair.setAttribute('visibility', active ? 'visible' : 'hidden');
      });
    }

    pointsLayer.appendChild(group);
  });

  svg.appendChild(pointsLayer);
  frame.appendChild(svg);
  card.append(frame, tooltip);
  return card;
}

function buildResultVisualization(evt, columns, rows, tableWrap) {
  const model = resolveChartModel(evt, columns, rows);
  if (!model) {
    return null;
  }

  const wrap = document.createElement('div');
  wrap.style.display = 'flex';
  wrap.style.flexDirection = 'column';
  wrap.style.gap = '10px';

  const toolbar = document.createElement('div');
  toolbar.className = 'result-toolbar';

  const meta = document.createElement('div');
  meta.className = 'result-chart-meta';
  const seriesSpan = document.createElement('span');
  seriesSpan.className = 'result-chart-series';
  seriesSpan.textContent = model.seriesLabel;
  meta.appendChild(seriesSpan);
  if (model.unit) {
    const unitSpan = document.createElement('span');
    unitSpan.className = 'result-chart-unit';
    unitSpan.textContent = `单位：${model.unit}`;
    meta.appendChild(unitSpan);
  }

  const switcher = document.createElement('div');
  switcher.className = 'view-switcher';
  switcher.setAttribute('role', 'tablist');
  switcher.setAttribute('aria-label', '结果视图切换');

  const stage = document.createElement('div');
  stage.className = 'chart-stage';

  const cachedCards = { bar: null, line: null };
  const modes = [
    { key: 'bar', label: '柱状图' },
    { key: 'line', label: '折线图' },
    { key: 'table', label: '表格' },
  ];
  const buttons = new Map();

  function setMode(nextMode) {
    for (const [key, btn] of buttons.entries()) {
      const active = key === nextMode;
      btn.dataset.active = String(active);
      btn.setAttribute('aria-selected', String(active));
    }

    if (nextMode === 'table') {
      stage.hidden = true;
      tableWrap.hidden = false;
      return;
    }

    tableWrap.hidden = true;
    stage.hidden = false;
    if (!cachedCards[nextMode]) {
      cachedCards[nextMode] =
        nextMode === 'bar' ? buildBarChartCard(model) : buildLineChartCard(model);
    }
    stage.replaceChildren(cachedCards[nextMode]);
  }

  modes.forEach((m, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'view-tab';
    btn.setAttribute('role', 'tab');
    btn.dataset.view = m.key;

    const labelSpan = document.createElement('span');
    labelSpan.textContent = m.label;
    btn.appendChild(labelSpan);

    if (m.key === model.recommendedType) {
      const rec = document.createElement('span');
      rec.className = 'rec-tag';
      rec.textContent = '推荐';
      btn.appendChild(rec);
    }

    btn.addEventListener('click', () => setMode(m.key));
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const delta = e.key === 'ArrowRight' ? 1 : -1;
        const target = modes[(idx + delta + modes.length) % modes.length];
        setMode(target.key);
        buttons.get(target.key)?.focus();
      }
    });

    buttons.set(m.key, btn);
    switcher.appendChild(btn);
  });

  toolbar.append(meta, switcher);
  wrap.append(toolbar, stage, tableWrap);

  setMode(model.recommendedType);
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

    const vizWrap = buildResultVisualization(evt, columns, rows, tableWrap);
    if (vizWrap) {
      container.appendChild(vizWrap);
    } else {
      container.appendChild(tableWrap);
    }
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
