// The browser's HTTP edge: one fetch wrapper that carries a session handle and
// never a credential.
//
// Three rules live here rather than in each entry:
//
//   1. a browser attaches a session handle (`x-operon-session`), never an
//      Authorization header and never a token-shaped session value;
//   2. a browser never supplies a decision, an effect or a policy to the server;
//   3. a refusal is a problem document with a code, and the code survives as
//      `error.code` so the caller does not parse prose.
//
// The wrapper is injectable (`fetchImpl`) so the tests can drive it over real
// sockets against a local node:http server.

import { PLAYGROUND_ERRORS, PlaygroundError, fail } from './errors.js';
import { isArray, isPlainObject } from './guards.js';
import type {
  HttpMethod, OwnedEnvelope, StreamRequest, Transport, TransportOptions, TransportRequest,
} from './types.js';

export const ENVELOPE_KEYS = Object.freeze(['results', 'applied', 'degraded', 'checks', 'explain'] as const);
export const FORBIDDEN_BODY_KEYS = Object.freeze(['decision', 'effect', 'policy', 'policies', 'obligations'] as const);
export const HTTP_METHODS = Object.freeze(['GET', 'POST', 'PUT', 'DELETE'] as const);
export const SESSION_HEADER = 'x-operon-session';

const TOKEN_SHAPED = /^(bearer\s|basic\s|github_pat_|ghp_|gho_|sk-|xox[bap]-|ey[A-Za-z0-9_-]{10,}\.)/i;
const DEFAULT_MAX_RESPONSE_BYTES = 1048576;

type ReadResult = { text: string; exceeded: boolean };

async function readBoundedText(response: Response, maxBytes: number): Promise<ReadResult> {
  try {
    const body: ReadableStream<Uint8Array> | null | undefined = response.body;
    if (body === null || body === undefined || typeof body.getReader !== 'function') {
      const text = await response.text();
      return { text, exceeded: new TextEncoder().encode(text).byteLength > maxBytes };
    }
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    let exceeded = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (bytes + value.byteLength > maxBytes) {
        chunks.push(value.subarray(0, maxBytes - bytes));
        exceeded = true;
        await reader.cancel();
        break;
      }
      chunks.push(value);
      bytes += value.byteLength;
    }
    let text = '';
    for (const chunk of chunks) text += decoder.decode(chunk, { stream: true });
    text += decoder.decode();
    return { text, exceeded };
  } catch (cause) {
    return fail(PLAYGROUND_ERRORS.NETWORK, 'response body could not be read', { cause: String(cause) });
  }
}

/** Validate and normalise the base URL once, at construction. */
export function normaliseBaseUrl(baseUrl: string): string {
  if (typeof baseUrl !== 'string' || baseUrl.length === 0) {
    fail(PLAYGROUND_ERRORS.CONFIG, 'transport needs a base URL');
  }
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    fail(PLAYGROUND_ERRORS.CONFIG, 'base URL is not a URL', { baseUrl });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    fail(PLAYGROUND_ERRORS.CONFIG, 'base URL must be http or https', { protocol: url.protocol });
  }
  if (url.username !== '' || url.password !== '') {
    fail(PLAYGROUND_ERRORS.CONFIG, 'base URL must not embed credentials');
  }
  if (url.search || url.hash) fail(PLAYGROUND_ERRORS.CONFIG, 'base URL must not carry a query or fragment');
  const href = url.href;
  let end = href.length;
  while (end > 0 && href.charAt(end - 1) === '/') end -= 1;
  return href.slice(0, end);
}

/** A session handle or a credential-shaped value? A credential is refused. */
export function assertSessionHandle(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    fail(PLAYGROUND_ERRORS.SESSION, 'the browser carries a session handle', { session: value ?? null });
  }
  if (TOKEN_SHAPED.test(value)) {
    fail(PLAYGROUND_ERRORS.TOKEN, 'a token in the browser is refused; use a session handle', {});
  }
  return value;
}

/** The five-key envelope, exactly five keys, validated on arrival. */
export function validateEnvelope(value: unknown): OwnedEnvelope {
  if (!isPlainObject(value)) fail(PLAYGROUND_ERRORS.ENVELOPE, 'a response envelope must be an object');
  const keys = Object.keys(value);
  const missing = ENVELOPE_KEYS.filter((k) => !keys.includes(k));
  const extra = keys.filter((k) => !(ENVELOPE_KEYS as readonly string[]).includes(k));
  if (missing.length > 0 || extra.length > 0) {
    fail(PLAYGROUND_ERRORS.ENVELOPE, 'an envelope carries exactly five keys', { missing, extra });
  }
  const results = value.results;
  if (!isArray(results)) fail(PLAYGROUND_ERRORS.ENVELOPE, 'envelope.results must be an array');
  const applied = value.applied;
  if (typeof applied !== 'number' || !Number.isInteger(applied) || applied < -1) {
    fail(PLAYGROUND_ERRORS.ENVELOPE, 'envelope.applied must be an integer >= -1');
  }
  const degraded = value.degraded;
  if (typeof degraded !== 'boolean') fail(PLAYGROUND_ERRORS.ENVELOPE, 'envelope.degraded must be a boolean');
  const checks = value.checks;
  if (!isPlainObject(checks)) fail(PLAYGROUND_ERRORS.ENVELOPE, 'envelope.checks must be an object');
  const explain = value.explain;
  if (!isPlainObject(explain)) fail(PLAYGROUND_ERRORS.ENVELOPE, 'envelope.explain must be an object');
  return Object.freeze({
    results: Object.freeze([...results]),
    applied,
    degraded,
    checks: Object.freeze({ ...checks }),
    explain: Object.freeze({ ...explain }),
  });
}

/** Turn a non-2xx response body into a named refusal. */
export function problemFrom(status: number, text: string): PlaygroundError {
  let parsed: unknown = null;
  try {
    parsed = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  const record = isPlainObject(parsed) ? parsed : null;
  const code = record !== null && typeof record.code === 'string' && record.code.length > 0
    ? record.code
    : PLAYGROUND_ERRORS.PROBLEM;
  return new PlaygroundError(code, `request failed with status ${status}`, {
    status,
    retryable: record !== null && record.retryable === true,
    problem: record,
  });
}

interface HeaderInput {
  session: string | null | undefined;
  idempotencyKey: string | null;
  accept: string;
  hasBody: boolean;
}

export function createTransport(options: TransportOptions): Transport {
  const {
    baseUrl, fetchImpl = globalThis.fetch, session = null, headers: extraHeaders = {},
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  } = options;
  if (typeof fetchImpl !== 'function') fail(PLAYGROUND_ERRORS.CONFIG, 'transport needs a fetch implementation');
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    fail(PLAYGROUND_ERRORS.CONFIG, 'transport maxResponseBytes must be a positive integer',
      { maxResponseBytes });
  }
  const base = normaliseBaseUrl(baseUrl);
  if (session !== null) assertSessionHandle(session);
  if (!isPlainObject(extraHeaders)) {
    fail(PLAYGROUND_ERRORS.CONFIG, 'transport headers must be a plain object');
  }
  for (const name of Object.keys(extraHeaders)) {
    if (/^authorization$/i.test(name)) fail(PLAYGROUND_ERRORS.TOKEN, 'transport headers must not carry authorization');
  }

  const urlFor = (path: unknown): string => {
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('://')) {
      fail(PLAYGROUND_ERRORS.CONFIG, 'a request path is a rooted path, never an absolute URL', { path: path ?? null });
    }
    return `${base}${path}`;
  };

  const buildHeaders = ({ session: callSession, idempotencyKey, accept, hasBody }: HeaderInput): Record<string, string> => {
    const headers: Record<string, string> = { accept, ...extraHeaders };
    if (hasBody) headers['content-type'] = 'application/json';
    if (callSession !== null) headers[SESSION_HEADER] = assertSessionHandle(callSession);
    if (idempotencyKey !== null) {
      if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0) {
        fail(PLAYGROUND_ERRORS.CONFIG, 'idempotency key must be a non-empty string');
      }
      headers['idempotency-key'] = idempotencyKey;
    }
    return headers;
  };

  const send = async (url: string, init: RequestInit): Promise<Response> => {
    try {
      return await fetchImpl(url, init);
    } catch (cause) {
      return fail(PLAYGROUND_ERRORS.NETWORK, 'network request failed', { cause: String(cause) });
    }
  };

  async function request(req: TransportRequest = { path: '' }): Promise<unknown> {
    const { method = 'GET', path, body = null, session: callSession = session, idempotencyKey = null } = req;
    if (!HTTP_METHODS.includes(method as HttpMethod)) fail(PLAYGROUND_ERRORS.CONFIG, `unsupported method ${method}`, { method });
    if (body !== null) {
      if (!isPlainObject(body)) fail(PLAYGROUND_ERRORS.CONFIG, 'a request body is a plain object');
      const smuggled = FORBIDDEN_BODY_KEYS.filter((key) => key in body);
      if (smuggled.length > 0) {
        fail(PLAYGROUND_ERRORS.NOT_AUTHORITY, `the browser may not supply ${smuggled.join(', ')}`, { keys: smuggled });
      }
    }
    const headers = buildHeaders({ session: callSession, idempotencyKey, accept: 'application/json', hasBody: body !== null });
    const init: RequestInit = { method, headers };
    if (body !== null) init.body = JSON.stringify(body);
    const response = await send(urlFor(path), init);
    const bounded = await readBoundedText(response, maxResponseBytes);
    const text = bounded.text;
    if (response.status < 200 || response.status >= 300) throw problemFrom(response.status, text);
    if (bounded.exceeded) {
      fail(PLAYGROUND_ERRORS.RESPONSE, `response exceeds ${maxResponseBytes} bytes`,
        { status: response.status });
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return fail(PLAYGROUND_ERRORS.RESPONSE, 'a 2xx response was not JSON', { status: response.status });
    }
  }

  async function requestEnvelope(req?: TransportRequest): Promise<OwnedEnvelope> {
    return validateEnvelope(await request(req));
  }

  async function stream(req: StreamRequest): Promise<Response> {
    const { path, session: callSession = session, lastEventId = null } = req;
    const headers = buildHeaders({ session: callSession, idempotencyKey: null, accept: 'text/event-stream', hasBody: false });
    if (lastEventId !== null) {
      if (typeof lastEventId !== 'string' || lastEventId.length === 0) {
        fail(PLAYGROUND_ERRORS.CURSOR, 'Last-Event-ID is a non-empty string', { lastEventId });
      }
      headers['last-event-id'] = lastEventId;
    }
    const response = await send(urlFor(path), { method: 'GET', headers });
    if (response.status < 200 || response.status >= 300) {
      const bounded = await readBoundedText(response, maxResponseBytes);
      throw problemFrom(response.status, bounded.text);
    }
    if (!response.body) fail(PLAYGROUND_ERRORS.RESPONSE, 'the stream response has no body');
    return response;
  }

  return { baseUrl: base, request, requestEnvelope, stream };
}
