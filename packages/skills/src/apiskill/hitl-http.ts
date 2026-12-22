// HTTP/SSE client for the standard human-in-the-loop task protocol.
//
// A HITL hub exposes REST routes for tasks and answers plus an SSE event
// stream that replays from `Last-Event-ID`. This client talks to that
// contract and nothing else, so a release or ask task can be observed and
// answered from a process that shares no memory with the hub. Every failure
// is typed: transport and HTTP refusals are `E_APISKILL_HITL_HTTP`, malformed
// payloads or event frames are `E_APISKILL_HITL_RESPONSE`.

import {
  API_SKILL_ERRORS, HitlHttpError, inputError, isObject, deepFreeze, readBoundedText,
  cancelResponseBody,
} from './internal.js';
import type { ResponseLike } from './internal.js';
import type { HitlHttpClient, HitlHttpEvent } from '../types.js';

export const HITL_HTTP_DEFAULTS = Object.freeze({
  timeoutMs: 30000,
  maxEventBytes: 1048576,
  maxResponseBytes: 1048576,
});

type FetchLike = (url: string, init?: RequestInit) => Promise<ResponseLike>;

interface StreamReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<unknown>;
  releaseLock(): void;
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

function validateBaseUrl(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw inputError('HITL client needs a baseUrl');
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw inputError('HITL baseUrl must be an absolute URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw inputError('HITL baseUrl must use http or https');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw inputError('HITL baseUrl must not carry credentials');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw inputError('HITL baseUrl must not carry a query or fragment');
  }
  let trimmed = value.trim();
  while (trimmed.endsWith('/')) trimmed = trimmed.slice(0, -1);
  return trimmed;
}

function positiveInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw inputError(`${label} must be a positive integer`);
  }
  return value;
}

function responseError(status: number | undefined, text: string): HitlHttpError {
  let remoteCode: string | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (isObject(parsed) && typeof parsed.code === 'string') remoteCode = parsed.code;
  } catch {
    remoteCode = null;
  }
  return new HitlHttpError(API_SKILL_ERRORS.HITL_HTTP, `HITL request failed with HTTP ${status}`, {
    status,
    code: remoteCode,
  });
}

/**
 * Create a client for the HITL HTTP/SSE protocol. Options:
 * `baseUrl`, `fetchImpl?` (defaults to global fetch), `timeoutMs?`,
 * `maxEventBytes?`.
 */
export function createHitlHttpClient(options: unknown = {}): HitlHttpClient {
  if (!isObject(options)) throw inputError('createHitlHttpClient needs an options object');
  const baseUrl = validateBaseUrl(options.baseUrl);
  const rawFetch = options.fetchImpl === undefined ? globalThis.fetch : options.fetchImpl;
  if (typeof rawFetch !== 'function') throw inputError('fetchImpl must be a function');
  const fetchImpl = rawFetch as FetchLike;
  const timeoutMs = options.timeoutMs === undefined
    ? HITL_HTTP_DEFAULTS.timeoutMs : positiveInt(options.timeoutMs, 'timeoutMs');
  const maxEventBytes = options.maxEventBytes === undefined
    ? HITL_HTTP_DEFAULTS.maxEventBytes : positiveInt(options.maxEventBytes, 'maxEventBytes');
  const maxResponseBytes = options.maxResponseBytes === undefined
    ? HITL_HTTP_DEFAULTS.maxResponseBytes : positiveInt(options.maxResponseBytes, 'maxResponseBytes');

  async function requestJson(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: ResponseLike;
    try {
      const init = {
        method,
        headers: {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      } as RequestInit;
      response = await fetchImpl(`${baseUrl}${path}`, init);
    } catch (err) {
      clearTimeout(timer);
      const aborted = controller.signal.aborted || (isObject(err) && err.name === 'AbortError');
      throw new HitlHttpError(API_SKILL_ERRORS.HITL_HTTP,
        aborted ? 'HITL request timed out' : 'HITL request failed', { cause: aborted ? 'timeout' : 'transport' });
    }
    let parsed: Record<string, unknown>;
    try {
      const bounded = await readBoundedText(response, maxResponseBytes);
      const text = bounded.text;
      if (!response.ok) throw responseError(response.status, text);
      if (bounded.exceeded) {
        throw new HitlHttpError(API_SKILL_ERRORS.HITL_RESPONSE,
          `HITL response exceeds ${maxResponseBytes} bytes`, { status: response.status });
      }
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        throw new HitlHttpError(API_SKILL_ERRORS.HITL_RESPONSE, 'HITL response is not JSON',
          { status: response.status });
      }
      if (!isObject(value)) {
        throw new HitlHttpError(API_SKILL_ERRORS.HITL_RESPONSE, 'HITL response must be a JSON object',
          { status: response.status });
      }
      parsed = value;
    } catch (error) {
      clearTimeout(timer);
      if (error instanceof HitlHttpError) throw error;
      await cancelResponseBody(response);
      const aborted = controller.signal.aborted || (isObject(error) && error.name === 'AbortError');
      throw new HitlHttpError(API_SKILL_ERRORS.HITL_HTTP,
        aborted ? 'HITL request timed out' : 'HITL response body could not be read',
        { cause: aborted ? 'timeout' : 'transport' });
    }
    clearTimeout(timer);
    return parsed;
  }

  function taskPath(taskId: unknown): string {
    if (!isNonEmptyString(taskId)) throw inputError('taskId must be a non-empty string');
    return `/hitl/tasks/${encodeURIComponent(taskId)}`;
  }

  return Object.freeze({
    baseUrl,

    async list(query: unknown = {}): Promise<Array<Record<string, unknown>>> {
      if (!isObject(query)) throw inputError('HITL list query must be an object');
      const params = new URLSearchParams();
      for (const key of ['status', 'kind']) {
        const value = query[key];
        if (value === undefined) continue;
        if (!isNonEmptyString(value)) throw inputError(`HITL list ${key} must be a non-empty string`);
        params.set(key, value);
      }
      const search = params.toString();
      const parsed = await requestJson('GET', `/hitl/tasks${search === '' ? '' : `?${search}`}`);
      const tasks = parsed.tasks;
      if (!Array.isArray(tasks)) {
        throw new HitlHttpError(API_SKILL_ERRORS.HITL_RESPONSE, 'HITL list response needs a tasks array');
      }
      const entries: unknown[] = tasks;
      return deepFreeze(entries as Array<Record<string, unknown>>);
    },

    async get(taskId: unknown): Promise<Record<string, unknown>> {
      const parsed = await requestJson('GET', taskPath(taskId));
      const task = parsed.task;
      if (!isObject(task)) {
        throw new HitlHttpError(API_SKILL_ERRORS.HITL_RESPONSE, 'HITL get response needs a task object');
      }
      return deepFreeze(task);
    },

    async answer(taskId: unknown, answer: unknown): Promise<Record<string, unknown>> {
      if (!isObject(answer)) throw inputError('HITL answer must be an object');
      const parsed = await requestJson('POST', `${taskPath(taskId)}/answers`, answer);
      return deepFreeze(parsed);
    },

    async cancel(taskId: unknown, body: unknown = {}): Promise<Record<string, unknown>> {
      if (!isObject(body)) throw inputError('HITL cancel body must be an object');
      const parsed = await requestJson('POST', `${taskPath(taskId)}/cancel`, body);
      return deepFreeze(parsed);
    },

    /**
     * Read the task's SSE stream starting after `afterId`. Each dispatched
     * frame is passed to `onEvent` as `{ id, event, data }`; the promise
     * resolves with the number of frames read when the stream closes.
     */
    async events(taskId: unknown, handlers: unknown = {}): Promise<{ frames: number }> {
      if (!isObject(handlers)) throw inputError('HITL event handlers must be an object');
      const rawOnEvent = handlers.onEvent;
      if (typeof rawOnEvent !== 'function') throw inputError('HITL events needs an onEvent function');
      const emitEvent = rawOnEvent as (event: HitlHttpEvent) => void;
      const rawAfterId = handlers.afterId === undefined ? 0 : handlers.afterId;
      if (typeof rawAfterId !== 'number' || !Number.isInteger(rawAfterId) || rawAfterId < 0) {
        throw inputError('afterId must be a non-negative integer');
      }
      const afterId = rawAfterId;
      const rawSignal = handlers.signal === undefined ? undefined : handlers.signal;
      if (rawSignal !== undefined
        && (rawSignal === null || typeof rawSignal !== 'object'
          || typeof (rawSignal as { aborted?: unknown }).aborted !== 'boolean')) {
        throw inputError('signal must be an AbortSignal');
      }
      const signal = rawSignal as AbortSignal | undefined;
      let response: ResponseLike;
      try {
        const init = {
          method: 'GET',
          headers: {
            accept: 'text/event-stream',
            ...(afterId > 0 ? { 'last-event-id': String(afterId) } : {}),
          },
          signal,
        } as RequestInit;
        response = await fetchImpl(`${baseUrl}${taskPath(taskId)}/events`, init);
      } catch (err) {
        throw new HitlHttpError(API_SKILL_ERRORS.HITL_HTTP, 'HITL event stream failed', {
          cause: isObject(err) && typeof err.name === 'string' ? err.name : 'transport',
        });
      }
      if (!response.ok) {
        let text = '';
        try {
          const bounded = await readBoundedText(response, maxResponseBytes);
          text = bounded.text;
        } catch {
          text = '';
        }
        throw responseError(response.status, text);
      }
      const headerBag: ResponseLike['headers'] | null = response.headers;
      const contentType = headerBag !== undefined && headerBag !== null
        && typeof headerBag.get === 'function'
        ? headerBag.get('content-type') : null;
      const rawBody: ResponseLike['body'] | null = response.body;
      if (typeof contentType !== 'string' || !contentType.startsWith('text/event-stream')) {
        if (rawBody !== undefined && rawBody !== null && typeof rawBody.cancel === 'function') {
          await rawBody.cancel().catch(() => {});
        }
        throw new HitlHttpError(API_SKILL_ERRORS.HITL_RESPONSE, 'HITL events response is not an event stream');
      }
      const getReader = rawBody?.getReader;
      if (rawBody === null || rawBody === undefined || typeof getReader !== 'function') {
        throw new HitlHttpError(API_SKILL_ERRORS.HITL_RESPONSE, 'HITL events response has no readable body');
      }
      const reader = getReader.call(rawBody) as StreamReader;
      const decoder = new TextDecoder();
      let buffer = '';
      let bufferedBytes = 0;
      let frameId: string | null = null;
      let frameEvent: string | null = null;
      let dataLines: string[] = [];
      let frames = 0;

      const dispatch = (): void => {
        const id = frameId;
        const event = frameEvent;
        const lines = dataLines;
        frameId = null;
        frameEvent = null;
        dataLines = [];
        if (lines.length === 0) return;
        let data: unknown;
        try {
          data = JSON.parse(lines.join('\n'));
        } catch {
          throw new HitlHttpError(API_SKILL_ERRORS.HITL_RESPONSE, 'HITL event data is not JSON');
        }
        frames += 1;
        emitEvent({ id, event: event ?? 'message', data });
      };

      const processLine = (line: string): void => {
        if (line === '') {
          dispatch();
          return;
        }
        if (line.startsWith(':')) return;
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'id') frameId = value === '' ? null : value;
        else if (field === 'event') frameEvent = value;
        else if (field === 'data') dataLines.push(value);
        bufferedBytes += Buffer.byteLength(line, 'utf8') + 1;
        if (bufferedBytes > maxEventBytes) {
          throw new HitlHttpError(API_SKILL_ERRORS.HITL_RESPONSE, 'HITL event frame exceeds maxEventBytes');
        }
      };

      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          let newline = buffer.indexOf('\n');
          while (newline !== -1) {
            let line = buffer.slice(0, newline);
            if (line.endsWith('\r')) line = line.slice(0, -1);
            buffer = buffer.slice(newline + 1);
            processLine(line);
            newline = buffer.indexOf('\n');
          }
        }
        buffer += decoder.decode();
        if (buffer !== '') {
          for (const line of buffer.split('\n')) processLine(line.endsWith('\r') ? line.slice(0, -1) : line);
        }
        reader.releaseLock();
        return deepFreeze({ frames });
      } catch (err) {
        if (typeof reader.cancel === 'function') await reader.cancel().catch(() => {});
        reader.releaseLock();
        if (err instanceof HitlHttpError) throw err;
        throw new HitlHttpError(API_SKILL_ERRORS.HITL_HTTP, 'HITL event stream failed', {
          cause: isObject(err) && err.name === 'AbortError' ? 'AbortError' : 'transport',
        });
      }
    },
  });
}
