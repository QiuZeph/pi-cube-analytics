import { computed, ref } from 'vue';
import type {
  ErrorEvent,
  GlobalNotice,
  HostEvent,
  NoticeAction,
  ProgressEvent,
  ServiceMode,
  SessionStatusKind,
  TurnRecord,
  TurnStatus,
} from '../types/contracts';
import {
  CANCEL_RETRY_DELAY_MS,
  CANCEL_RETRY_LIMIT,
  createSseParser,
  validateQuestion,
} from '../lib/sse';
import { formatTime, getStageLabel } from '../lib/formatting';

export interface AnalyticsSessionOptions {
  fetchImpl?: typeof fetch;
  cancelRetryDelayMs?: number;
  onRequireAuth?: () => void;
  onScrollFeed?: (force: boolean) => void;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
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

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const data = (await response.json()) as { error?: unknown };
    if (data && typeof data.error === 'string' && data.error.trim()) {
      return data.error.trim();
    }
  } catch {
    // Ignore non-JSON error bodies
  }
  return fallback;
}

export function useAnalyticsSession(options: AnalyticsSessionOptions = {}) {
  const fetchFn = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const retryDelayMs = options.cancelRetryDelayMs ?? CANCEL_RETRY_DELAY_MS;

  // Strictly in-memory reactive state (never written to browser storage)
  const sessionId = ref<string | null>(null);
  const bearerToken = ref('');
  const isMock = ref(false);
  const serviceMode = ref<ServiceMode>('unknown');
  const statusKind = ref<SessionStatusKind>('init');
  const statusText = ref('连接中…');
  const streaming = ref(false);
  const turns = ref<TurnRecord[]>([]);
  const activeTurnId = ref<number | null>(null);
  const notice = ref<GlobalNotice | null>(null);
  const inputError = ref('');

  let abortController: AbortController | null = null;
  let lastTurnWasUserCancelled = false;
  let turnSeq = 0;
  let timelineStepSeq = 0;

  const isEmpty = computed(() => turns.value.length === 0);
  const sessionIdDisplay = computed(() => {
    if (sessionId.value) return sessionId.value;
    return statusKind.value === 'auth' ? '需要登录认证' : '未建连';
  });
  const serviceModeLabel = computed(() => {
    if (serviceMode.value === 'mock') return '演示模式 · 预置数据';
    if (serviceMode.value === 'live') return '实时分析服务';
    return '检测中…';
  });

  function buildAuthHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (bearerToken.value) {
      headers.Authorization = `Bearer ${bearerToken.value}`;
    }
    return headers;
  }

  function inspectMockHeader(response: Response | null | undefined) {
    if (!response || !response.headers) return;
    if (response.headers.get('X-Mock') === '1') {
      if (!isMock.value) {
        isMock.value = true;
        serviceMode.value = 'mock';
      }
      return;
    }
    if (!isMock.value && (response.ok || response.status === 401 || response.status === 403)) {
      serviceMode.value = 'live';
    }
  }

  function setSessionStatus(kind: SessionStatusKind, text: string) {
    statusKind.value = kind;
    statusText.value = text;
  }

  function showNotice(
    text: string,
    tone: GlobalNotice['tone'] = 'info',
    actions: NoticeAction[] = []
  ) {
    notice.value = { text, tone, actions };
  }

  function clearNotice() {
    notice.value = null;
  }

  function clearInputError() {
    inputError.value = '';
  }

  function handleUnauthorized(serverMsg?: string) {
    sessionId.value = null;
    setSessionStatus('auth', '需要登录');
    options.onRequireAuth?.();
    showNotice(
      serverMsg || '当前未登录或凭据已失效，请在设置中前往登录或填写临时凭据。',
      'error',
      [{ label: '打开设置', onClick: () => options.onRequireAuth?.() }]
    );
  }

  async function probeHealth(): Promise<void> {
    try {
      const res = await fetchFn('/health', { method: 'GET' });
      inspectMockHeader(res);
    } catch {
      // Best-effort probe for early Mock detection
    }
  }

  let connecting: Promise<boolean> | undefined;

  function createSession(options: { silentNotice?: boolean } = {}): Promise<boolean> {
    connecting ??= openSession(options).finally(() => { connecting = undefined; });
    return connecting;
  }

  async function openSession({ silentNotice = false } = {}): Promise<boolean> {
    setSessionStatus('init', '连接中…');
    try {
      const res = await fetchFn('/api/sessions', {
        method: 'POST',
        headers: buildAuthHeaders(),
      });
      inspectMockHeader(res);

      if (res.status === 201) {
        const data = (await res.json()) as { sessionId?: unknown };
        if (!data || typeof data.sessionId !== 'string') {
          throw new Error('服务端未返回有效 sessionId');
        }
        sessionId.value = data.sessionId;
        lastTurnWasUserCancelled = false;
        setSessionStatus('ready', isMock.value ? '演示已就绪' : '已连接');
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
        setSessionStatus('error', '来源受限');
        showNotice('请通过同源地址访问本页面。', 'error');
        return false;
      }
      if (res.status === 429) {
        setSessionStatus('error', '会话已满');
        showNotice(msg || '当前账号会话数已达上限。', 'warn', [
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
        setSessionStatus('error', '服务繁忙');
        showNotice(msg || '服务当前繁忙，请稍后重试。', 'warn', [
          { label: '重试', onClick: () => createSession() },
        ]);
        return false;
      }

      setSessionStatus('error', '连接失败');
      showNotice(msg, 'error', [{ label: '重试', onClick: () => createSession() }]);
      return false;
    } catch {
      setSessionStatus('error', '未连接');
      showNotice('无法连接到问数服务，请确认服务已启动且同源访问。', 'error', [
        { label: '重试', onClick: () => createSession() },
      ]);
      return false;
    }
  }

  async function closeCurrentSession(): Promise<void> {
    const id = sessionId.value;
    sessionId.value = null;
    if (!id) return;
    try {
      const res = await fetchFn(`/api/sessions/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: buildAuthHeaders(),
      });
      inspectMockHeader(res);
    } catch {
      // Best-effort cleanup
    }
  }

  async function applyBearerToken(token: string): Promise<{ ok: boolean; message: string }> {
    const trimmed = token.trim();
    if (!trimmed) {
      return { ok: false, message: '请输入非空凭据。' };
    }
    bearerToken.value = trimmed;
    const ok = await createSession();
    if (ok) {
      return { ok: true, message: '凭据已生效（仅存当前页面内存）。' };
    }
    return { ok: false, message: '凭据验证未通过，请核对后重试。' };
  }

  function clearBearerToken(): string {
    bearerToken.value = '';
    return '已清除内存凭据。';
  }

  async function logoutOidc(): Promise<{ ok: boolean; message: string }> {
    await closeCurrentSession();
    try {
      const res = await fetchFn('/auth/logout', {
        method: 'POST',
        headers: buildAuthHeaders(),
      });
      inspectMockHeader(res);
      if (res.ok) {
        bearerToken.value = '';
        setSessionStatus('auth', '已退出登录');
        showNotice('已退出登录并释放当前问数会话。', 'info');
        return { ok: true, message: '已退出登录。' };
      }
      if (res.status === 404) {
        return { ok: false, message: '当前服务未启用 OIDC 退出接口。' };
      }
      const msg = await readErrorMessage(res, `退出登录失败（HTTP ${res.status}）`);
      return { ok: false, message: msg };
    } catch {
      return { ok: false, message: '无法连接退出登录接口。' };
    }
  }

  function appendTimelineStep(turn: TurnRecord, evt: ProgressEvent) {
    turn.progressHidden = false;
    timelineStepSeq += 1;
    const isDegraded = evt.degraded === true;
    if (isDegraded) {
      turn.degraded = true;
    }

    const msgText = typeof evt.message === 'string' && evt.message.trim() ? evt.message.trim() : '';
    const stageLabel = getStageLabel(evt.stage);

    turn.steps.push({
      id: timelineStepSeq,
      timestamp: formatTime(),
      stageLabel,
      degraded: isDegraded,
      message: msgText,
    });

    turn.progressLabel = msgText
      ? `${stageLabel ? `${stageLabel}：` : ''}${msgText}`
      : `正在分析…（第 ${turn.steps.length} 步）`;

    options.onScrollFeed?.(false);
  }

  function finalizeTurnProgress(turn: TurnRecord, statusKey: TurnStatus, summaryLabel: string) {
    turn.status = statusKey;
    const stepSuffix = turn.steps.length > 0 ? ` · ${turn.steps.length} 步` : '';
    const degSuffix = turn.degraded ? '（含降级）' : '';
    turn.progressLabel = `${summaryLabel}${stepSuffix}${degSuffix}`;
    if (turn.steps.length === 0) {
      turn.progressHidden = statusKey === 'done';
    }
    turn.progressOpen = false;
  }

  function setTurnNotice(
    turn: TurnRecord,
    params: {
      tone: 'error' | 'warn' | 'neutral';
      statusKey: TurnStatus;
      statusLabel: string;
      message: string;
      allowManualRetry?: boolean;
    }
  ) {
    finalizeTurnProgress(turn, params.statusKey, params.statusLabel);
    turn.notice = {
      tone: params.tone,
      message: params.message,
      allowManualRetry: Boolean(params.allowManualRetry),
    };
    options.onScrollFeed?.(false);
  }

  function applyErrorEvent(turn: TurnRecord, evt: ErrorEvent) {
    const code = typeof evt.code === 'string' ? evt.code : 'UNKNOWN_ERROR';
    const isCancelled = code === 'CANCELLED';
    if (evt.degraded === true) {
      turn.degraded = true;
    }
    finalizeTurnProgress(
      turn,
      isCancelled ? 'cancelled' : 'error',
      isCancelled ? '已取消' : evt.incomplete ? '未完整结束' : '查询异常'
    );
    turn.error = evt;
    options.onScrollFeed?.(false);
  }

  async function fetchAskWithCancelRetry(
    body: string,
    signal: AbortSignal,
    turn: TurnRecord
  ): Promise<Response> {
    const allowCancelRetry = lastTurnWasUserCancelled;
    lastTurnWasUserCancelled = false;

    const maxAttempts = allowCancelRetry ? CANCEL_RETRY_LIMIT + 1 : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const currentSessionId = sessionId.value;
      if (!currentSessionId) {
        throw new Error('Missing sessionId');
      }
      const res = await fetchFn(`/api/sessions/${encodeURIComponent(currentSessionId)}/ask`, {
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
          type: 'progress',
          stage: 'session',
          message: `正在释放上一轮取消请求，${retryDelayMs}ms 后重试（${attempt}/${CANCEL_RETRY_LIMIT}）。`,
        });
        await sleep(retryDelayMs, signal);
        continue;
      }

      return res;
    }

    throw new Error('Unexpected retry loop exit');
  }

  async function consumeSseStream(response: Response, turn: TurnRecord): Promise<void> {
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (contentType && !contentType.includes('text/event-stream')) {
      setTurnNotice(turn, {
        tone: 'warn',
        statusKey: 'error',
        statusLabel: '响应异常',
        message: '服务返回了非流式内容，可能已被网关拦截或需要重新登录。',
        allowManualRetry: true,
      });
      return;
    }

    const tracker = {
      receivedDone: false,
      hasOutcome: false,
      outcomeType: null as null | 'result' | 'clarification' | 'error',
    };

    const handleEvent = (payload: HostEvent) => {
      switch (payload.type) {
        case 'progress':
          appendTimelineStep(turn, payload);
          break;
        case 'result':
          tracker.hasOutcome = true;
          tracker.outcomeType = 'result';
          turn.result = payload;
          options.onScrollFeed?.(false);
          break;
        case 'clarification':
          tracker.hasOutcome = true;
          tracker.outcomeType = 'clarification';
          finalizeTurnProgress(turn, 'clarification', '待确认');
          turn.clarification = payload;
          options.onScrollFeed?.(false);
          break;
        case 'error':
          tracker.hasOutcome = true;
          tracker.outcomeType = 'error';
          applyErrorEvent(turn, payload);
          break;
        case 'done':
          tracker.receivedDone = true;
          break;
      }
    };

    const parser = createSseParser(handleEvent);

    if (!response.body) {
      setTurnNotice(turn, {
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

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.push(decoder.decode(value, { stream: true }));
    }

    parser.push(decoder.decode());
    parser.flush();

    if (!tracker.receivedDone) {
      setTurnNotice(turn, {
        tone: 'warn',
        statusKey: 'disconnected',
        statusLabel: '连接中断',
        message: '连接中断：未收到结束信号，输入已解锁且不会自动重发。',
        allowManualRetry: true,
      });
      return;
    }

    if (tracker.outcomeType === 'result' || !tracker.hasOutcome) {
      finalizeTurnProgress(turn, 'done', '已完成');
    }
  }

  async function handlePreStreamHttpError(res: Response, turn: TurnRecord): Promise<void> {
    const msg = await readErrorMessage(res, `请求失败（HTTP ${res.status}）`);

    if (res.status === 400) {
      setTurnNotice(turn, {
        tone: 'error',
        statusKey: 'error',
        statusLabel: '输入有误',
        message: msg,
      });
      return;
    }

    if (res.status === 401) {
      handleUnauthorized(msg);
      setTurnNotice(turn, {
        tone: 'error',
        statusKey: 'error',
        statusLabel: '未登录',
        message: msg || '登录凭据无效或已过期，请先完成认证。',
      });
      return;
    }

    if (res.status === 403) {
      showNotice('请通过同源地址访问本页面。', 'error');
      setTurnNotice(turn, {
        tone: 'error',
        statusKey: 'error',
        statusLabel: '来源受限',
        message: '请通过同源地址访问（HTTP 403）。',
      });
      return;
    }

    if (res.status === 404) {
      sessionId.value = null;
      const recreated = await createSession({ silentNotice: true });
      if (recreated) {
        showNotice('会话已重置，上下文已清空。', 'warn');
      }
      setTurnNotice(turn, {
        tone: 'warn',
        statusKey: 'error',
        statusLabel: '会话已重置',
        message: '原会话已失效并自动重建，上下文已清空；如需继续请点击重试。',
        allowManualRetry: true,
      });
      return;
    }

    if (res.status === 409) {
      setTurnNotice(turn, {
        tone: 'warn',
        statusKey: 'error',
        statusLabel: '会话繁忙',
        message: '上一轮尚未结束，请稍候再试。',
        allowManualRetry: true,
      });
      return;
    }

    if (res.status === 413) {
      setTurnNotice(turn, {
        tone: 'error',
        statusKey: 'error',
        statusLabel: '内容过长',
        message: msg || '问题内容超出 8192 字节上限，请精简后重试。',
      });
      return;
    }

    if (res.status === 405 || res.status === 415) {
      setTurnNotice(turn, {
        tone: 'error',
        statusKey: 'error',
        statusLabel: '请求异常',
        message: `请求格式与接口约定不匹配（HTTP ${res.status}）。`,
      });
      return;
    }

    if (res.status === 429) {
      showNotice(msg || '当前账号会话数已达上限。', 'warn', [
        {
          label: '关闭旧会话',
          onClick: async () => {
            await closeCurrentSession();
            await createSession();
          },
        },
      ]);
      setTurnNotice(turn, {
        tone: 'warn',
        statusKey: 'error',
        statusLabel: '配额已满',
        message: msg || '当前账号会话数已达上限，请先关闭旧会话。',
      });
      return;
    }

    if (res.status === 503 || res.status >= 500) {
      setTurnNotice(turn, {
        tone: 'error',
        statusKey: 'error',
        statusLabel: '服务异常',
        message: msg || '服务暂时不可用，请稍后重试。',
        allowManualRetry: true,
      });
      return;
    }

    setTurnNotice(turn, {
      tone: 'error',
      statusKey: 'error',
      statusLabel: `HTTP ${res.status}`,
      message: msg,
      allowManualRetry: true,
    });
  }

  function createTurn(question: string): TurnRecord {
    turnSeq += 1;
    const record: TurnRecord = {
      id: turnSeq,
      question,
      status: 'streaming',
      progressOpen: true,
      progressHidden: false,
      progressLabel: '正在分析…',
      degraded: false,
      steps: [],
      result: null,
      clarification: null,
      pickedClarificationKey: null,
      error: null,
      notice: null,
      flashing: false,
    };
    turns.value.push(record);
    // Access the reactive proxy stored inside turns.value
    const reactiveTurn = turns.value[turns.value.length - 1];
    activeTurnId.value = reactiveTurn.id;
    options.onScrollFeed?.(true);
    return reactiveTurn;
  }

  async function submitQuestion(rawText: string): Promise<boolean> {
    if (streaming.value) return false;

    const validation = validateQuestion(rawText);
    if (!validation.ok) {
      inputError.value = validation.error;
      return false;
    }

    inputError.value = '';

    if (!sessionId.value) {
      streaming.value = true;
      const created = await createSession({ silentNotice: true });
      if (!created) {
        streaming.value = false;
        return false;
      }
    }

    const turn = createTurn(validation.question);
    const controller = new AbortController();
    abortController = controller;
    streaming.value = true;
    setSessionStatus('busy', '分析中…');

    try {
      const response = await fetchAskWithCancelRetry(validation.body, controller.signal, turn);
      if (!response.ok) {
        await handlePreStreamHttpError(response, turn);
        return true;
      }
      await consumeSseStream(response, turn);
      return true;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        lastTurnWasUserCancelled = true;
        setTurnNotice(turn, {
          tone: 'neutral',
          statusKey: 'cancelled',
          statusLabel: '已取消',
          message: '已取消本轮查询。',
        });
      } else if (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError') {
        lastTurnWasUserCancelled = true;
        setTurnNotice(turn, {
          tone: 'neutral',
          statusKey: 'cancelled',
          statusLabel: '已取消',
          message: '已取消本轮查询。',
        });
      } else {
        setTurnNotice(turn, {
          tone: 'warn',
          statusKey: 'disconnected',
          statusLabel: '连接中断',
          message: '连接中断：网络或服务异常终止了流式响应，未自动重发。',
          allowManualRetry: true,
        });
      }
      return true;
    } finally {
      abortController = null;
      streaming.value = false;
      if (sessionId.value) {
        setSessionStatus('ready', isMock.value ? '演示已就绪' : '已连接');
      }
    }
  }

  function cancelActiveTurn() {
    if (streaming.value && abortController) {
      abortController.abort();
    }
  }

  async function pickClarificationOption(
    turnId: number,
    optionKey: string,
    replyText: string
  ): Promise<void> {
    if (streaming.value) return;
    const target = turns.value.find((t) => t.id === turnId);
    if (!target || target !== turns.value.at(-1) || target.pickedClarificationKey) return;
    target.pickedClarificationKey = optionKey;
    if (!(await submitQuestion(replyText))) target.pickedClarificationKey = null;
  }

  function flashTurn(turnId: number) {
    activeTurnId.value = turnId;
    const target = turns.value.find((t) => t.id === turnId);
    if (!target) return;
    target.flashing = true;
    setTimeout(() => {
      target.flashing = false;
    }, 900);
  }

  async function resetConversation(): Promise<void> {
    if (streaming.value && abortController) {
      abortController.abort();
    }
    await closeCurrentSession();
    turns.value = [];
    activeTurnId.value = null;
    turnSeq = 0;
    lastTurnWasUserCancelled = false;
    inputError.value = '';
    clearNotice();
    await createSession({ silentNotice: true });
  }

  async function bootstrap(): Promise<void> {
    await Promise.all([probeHealth(), createSession()]);
  }

  return {
    sessionId,
    sessionIdDisplay,
    bearerToken,
    isMock,
    serviceMode,
    serviceModeLabel,
    statusKind,
    statusText,
    streaming,
    turns,
    activeTurnId,
    isEmpty,
    notice,
    inputError,
    bootstrap,
    createSession,
    closeCurrentSession,
    applyBearerToken,
    clearBearerToken,
    logoutOidc,
    submitQuestion,
    cancelActiveTurn,
    pickClarificationOption,
    flashTurn,
    resetConversation,
    showNotice,
    clearNotice,
    clearInputError,
  };
}
