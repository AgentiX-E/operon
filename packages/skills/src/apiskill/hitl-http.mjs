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
} from './internal.mjs';

export const HITL_HTTP_DEFAULTS = Object.freeze({
  timeoutMs: 30000,
  maxEventBytes: 1048576,
  maxResponseBytes: 1048576,
});

const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';

function validateBaseUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw inputError('HITL client needs a baseUrl');
  }
  let parsed;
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

function responseError(status, text) {
  let remoteCode = null;
  try {
    const parsed = JSON.parse(text);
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
export function createHitlHttpClient(options = {}) {
  if (!isObject(options)) throw inputError('createHitlHttpClient needs an options object');
  const baseUrl = validateBaseUrl(options.baseUrl);
  const fetchImpl = options.fetchImpl === undefined ? globalThis.fetch : options.fetchImpl;
  if (typeof fetchImpl !== 'function') throw inputError('fetchImpl must be a function');
  const timeoutMs = options.timeoutMs === undefined ? HITL_HTTP_DEFAULTS.timeoutMs : options.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw inputError('timeoutMs must be a positive integer');
  const maxEventBytes = options.maxEventBytes === undefined
    ? HITL_HTTP_DEFAULTS.maxEventBytes : options.maxEventBytes;
  if (!Number.isInteger(maxEventBytes) || maxEventBytes < 1) {
    throw inputError('maxEventBytes must be a positive integer');
  }
  const maxResponseBytes = options.maxResponseBytes === undefined
    ? HITL_HTTP_DEFAULTS.maxResponseBytes : options.maxResponseBytes;
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 1) {
    throw inputError('maxResponseBytes must be a positive integer');
  }

  async function requestJson(method, path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const aborted = controller.signal.aborted || (isObject(err) && err.name === 'AbortError');
      throw new HitlHttpError(API_SKILL_ERRORS.HITL_HTTP,
        aborted ? 'HITL request timed out' : 'HITL request failed', { cause: aborted ? 'timeout' : 'transport' });
    }
    let parsed;
    try {
      const bounded = await readBoundedText(response, maxResponseBytes);
      const text = bounded.text;
      if (!response.ok) throw responseError(response.status, text);
      if (bounded.exceeded) {
        throw new HitlHttpError(API_SKILL_ERRORS.HITL_RESPONSE,
          `HITL response exceeds ${maxResponseBytes} bytes`, { status: response.status });
      }
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new HitlHttpError(API_SKILL_ERRORS.HITL_RESPONSE, 'HITL response is not JSON',
          { status: response.status });
      }
      if (!isObject(parsed)) {
        throw new HitlHttpError(API_SKILL_ERRORS.HITL_RESPONSE, 'HITL response must be a JSON object',
          { status: response.status });
      }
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

  function taskPath(taskId) {
    if (!isNonEmptyString(taskId)) throw inputError('taskId must be a non-empty string');
    return `/hitl/tasks/${encodeURIComponent(taskId)}`;
  }

  return Object.freeze({
    baseUrl,

    async list(query = {}) {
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
      if (!Array.isArray(parsed.tasks)) {
        throw new HitlHttpError(API_SKILL_ERRORS.HITL_RESPONSE, 'HITL list response needs a tasks array');
      }
      return deepFreeze(parsed.tasks);
    },

    async get(taskId) {
      const parsed = await requestJson('GET', taskPath(taskId));
      if (!isObject(parsed.task)) {
        throw new HitlHttpError(API_SKILL_ERRORS.HITL_RESPONSE, 'HITL get response needs a task object');
      }
      return deepFreeze(parsed.task);
    },

    async answer(taskId, answer) {
      if (!isObject(answer)) throw inputError('HITL answer must be an object');
      const parsed = await requestJson('POST', `${taskPath(taskId)}/answers`, answer);
      return deepFreeze(parsed);
    },

    async cancel(taskId, body = {}) {
      if (!isObject(body)) throw inputError('HITL cancel body must be an object');
      const parsed = await requestJson('POST', `${taskPath(taskId)}/cancel`, body);
      return deepFreeze(parsed);
    },

    /**
     * Read the task's SSE stream starting after `afterId`. Each dispatched
     * frame is passed to `onEvent` as `{ id, event, data }`; the promise
     * resolves with the number of frames read when the stream closes.
     */
    async events(taskId, handlers = {}) {
      if (!isObject(handlers)) throw inputError('HITL event handlers must be an object');
      const onEvent = handlers.onEvent;
      if (typeof onEvent !== 'function') throw inputError('HITL events needs an onEvent function');
      const afterId = handlers.afterId === undefined ? 0 : handlers.afterId;
      if (!Number.isInteger(afterId) || afterId < 0) throw inputError('afterId must be a non-negative integer');
      const signal = handlers.signal === undefined ? undefined : handlers.signal;
      if (signal !== undefined && (signal === null || typeof signal !== 'object'
        || typeof signal.aborted !== 'boolean')) {
        throw inputError('signal must be an AbortSignal');
      }
      let response;
      try {
        response = await fetchImpl(`${baseUrl}${taskPath(taskId)}/events`, {
          method: 'GET',
          headers: {
            accept: 'text/event-stream',
            ...(afterId > 0 ? { 'last-event-id': String(afterId) } : {}),
          },
          signal,
        });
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
      const contentType = typeof response.headers?.get === 'function'
        ? response.headers.get('content-type') : null;
      if (typeof contentType !== 'string' || !contentType.startsWith('text/event-stream')) {
        if (typeof response.body?.cancel === 'function') await response.body.cancel().catch(() => {});
        throw new HitlHttpError(API_SKILL_ERRORS.HITL_RESPONSE, 'HITL events response is not an event stream');
      }
      if (response.body === null || typeof response.body?.getReader !== 'function') {
        throw new HitlHttpError(API_SKILL_ERRORS.HITL_RESPONSE, 'HITL events response has no readable body');
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let bufferedBytes = 0;
      let frameId = null;
      let frameEvent = null;
      let dataLines = [];
      let frames = 0;

      const dispatch = () => {
        const id = frameId;
        const event = frameEvent;
        const lines = dataLines;
        frameId = null;
        frameEvent = null;
        dataLines = [];
        if (lines.length === 0) return;
        let data;
        try {
          data = JSON.parse(lines.join('\n'));
        } catch {
          throw new HitlHttpError(API_SKILL_ERRORS.HITL_RESPONSE, 'HITL event data is not JSON');
        }
        frames += 1;
        onEvent({ id, event: event ?? 'message', data });
      };

      const processLine = (line) => {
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
