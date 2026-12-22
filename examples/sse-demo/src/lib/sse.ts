import type { ErrorEvent, HostEvent } from '../types/contracts';

export const MAX_QUESTION_CHARS = 2000;
export const MAX_PAYLOAD_BYTES = 8192;
export const CANCEL_RETRY_LIMIT = 3;
export const CANCEL_RETRY_DELAY_MS = 300;

const utf8Encoder = new TextEncoder();

export const NON_RETRYABLE_KNOWN_CODES = new Set([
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

export const RETRYABLE_KNOWN_CODES = new Set([
  'CUBE_UNAVAILABLE',
  'QUERY_TIMEOUT',
  'TIME_LIMIT',
  'QUERY_FAILED',
  'ASK_FAILED',
]);

export type QuestionValidationResult =
  | { ok: true; question: string; body: string; byteLength: number }
  | { ok: false; error: string };

export function measureQuestionPayload(raw: string): {
  trimmed: string;
  body: string;
  byteLength: number;
  over: boolean;
} {
  const trimmed = raw.trim();
  const body = JSON.stringify({ question: trimmed });
  const byteLength = utf8Encoder.encode(body).length;
  const over = trimmed.length > MAX_QUESTION_CHARS || byteLength > MAX_PAYLOAD_BYTES;
  return { trimmed, body, byteLength, over };
}

export function validateQuestion(raw: string): QuestionValidationResult {
  const { trimmed, body, byteLength } = measureQuestionPayload(raw);
  if (trimmed.length === 0) {
    return { ok: false, error: '请输入要分析的问题。' };
  }
  if (trimmed.length > MAX_QUESTION_CHARS) {
    return {
      ok: false,
      error: `问题长度超出 ${MAX_QUESTION_CHARS} 字符上限（当前 ${trimmed.length} 字符）。`,
    };
  }
  if (byteLength > MAX_PAYLOAD_BYTES) {
    return {
      ok: false,
      error: `请求体 UTF-8 字节数超出 ${MAX_PAYLOAD_BYTES} 上限（当前 ${byteLength} 字节）。`,
    };
  }
  return { ok: true, question: trimmed, body, byteLength };
}

export function shouldShowRetryForError(evt: ErrorEvent): boolean {
  if (evt.retryable === false) return false;
  if (evt.retryable === true) return true;
  if (typeof evt.code !== 'string' || !evt.code) return true;
  if (RETRYABLE_KNOWN_CODES.has(evt.code)) return true;
  if (NON_RETRYABLE_KNOWN_CODES.has(evt.code)) return false;
  return true;
}

const VALID_EVENT_TYPES = new Set(['progress', 'result', 'clarification', 'error', 'done']);

export function parseSseBlock(block: string): HostEvent | null {
  const lines = block.split('\n');
  const dataLines: string[] = [];

  for (const line of lines) {
    if (line.startsWith(':')) continue;
    if (line.startsWith('data:')) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
    }
  }

  if (dataLines.length === 0) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(dataLines.join('\n'));
  } catch {
    return null;
  }

  if (
    !payload ||
    typeof payload !== 'object' ||
    !('type' in payload) ||
    typeof (payload as { type: unknown }).type !== 'string' ||
    !VALID_EVENT_TYPES.has((payload as { type: string }).type)
  ) {
    return null;
  }

  return payload as HostEvent;
}

export interface SseStreamParser {
  push: (chunk: string) => void;
  flush: () => void;
}

/**
 * Chunk-boundary-safe SSE parser:
 * preserves trailing \r across chunks so \r\n split across reads never corrupts frame boundaries.
 */
export function createSseParser(onEvent: (event: HostEvent) => void): SseStreamParser {
  let buffer = '';
  let pendingCr = false;

  function drainCompleteBlocks() {
    let splitIdx = buffer.indexOf('\n\n');
    while (splitIdx !== -1) {
      const block = buffer.slice(0, splitIdx).trim();
      buffer = buffer.slice(splitIdx + 2);
      if (block) {
        const parsed = parseSseBlock(block);
        if (parsed) onEvent(parsed);
      }
      splitIdx = buffer.indexOf('\n\n');
    }
  }

  return {
    push(chunk: string) {
      if (!chunk) return;
      let text = pendingCr ? `\r${chunk}` : chunk;
      pendingCr = text.endsWith('\r');
      if (pendingCr) {
        text = text.slice(0, -1);
      }
      buffer += text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      drainCompleteBlocks();
    },
    flush() {
      if (pendingCr) {
        buffer += '\n';
        pendingCr = false;
      }
      drainCompleteBlocks();
      const tail = buffer.trim();
      buffer = '';
      if (tail) {
        const parsed = parseSseBlock(tail);
        if (parsed) onEvent(parsed);
      }
    },
  };
}
