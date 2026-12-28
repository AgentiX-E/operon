// Direct HTTP/HTTPS transport for the Staff Proxy transport contract.
//
// The Staff Proxy authorizes egress and owns retries; this module carries one
// already-authorized request to its target. It is the direct-egress
// counterpart of the corporate CONNECT transport: every request has a hard
// timeout, response bodies are bounded in bytes, redirects are never followed,
// URL credentials are refused, and error messages never echo the URL, headers
// or body. Metrics are frozen snapshots for local reconciliation with server
// hit counts.

import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage, RequestOptions as HttpRequestOptions } from 'node:http';
import type { RequestOptions as HttpsRequestOptions } from 'node:https';
import type { SecureContextOptions } from 'node:tls';
import type {
  HttpTransport, HttpTransportMetrics, HttpTransportResponse,
} from '../types.js';
import { inputError, deepFreeze, isObject } from './internal.js';

export const HTTP_TRANSPORT_DEFAULTS = Object.freeze({
  timeoutMs: 15000,
  maxResponseBytes: 65536,
  rejectUnauthorized: true,
});
export const HTTP_TRANSPORT_METRICS_SCHEMA = 'operon.apiskill.http-transport.metrics/v1';

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

// Header names are caller data. Defining an own property keeps reserved names
// such as `__proto__` as ordinary headers instead of hitting a prototype setter.
function setOwnHeader(target: Record<string, unknown>, name: string, value: unknown): Record<string, unknown> {
  Object.defineProperty(target, name, { value, enumerable: true, writable: true, configurable: true });
  return target;
}

function responseHeadersOf(res: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(res.headers)) setOwnHeader(headers, key, value);
  // Node drops `__proto__` from the parsed headers bag but keeps it in rawHeaders.
  for (let index = 0; index < res.rawHeaders.length; index += 2) {
    const key = res.rawHeaders[index]!.toLowerCase();
    if (!Object.hasOwn(headers, key)) setOwnHeader(headers, key, res.rawHeaders[index + 1]);
  }
  return headers;
}

function positiveInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw inputError(`${label} must be a positive integer`);
  }
  return value;
}

function timeoutError(): Error {
  const err: Error & { code?: string } = new Error('http transport request timed out');
  err.code = 'ETIMEDOUT';
  return err;
}

function transportError(): Error {
  return new Error('http transport request failed');
}

function normalizeHeaders(headers: unknown): Record<string, string> {
  if (headers === undefined) return {};
  if (!isObject(headers)) throw inputError('http transport headers must be an object');
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME.test(name)) throw inputError('http transport header name is invalid');
    if (typeof value !== 'string' || /[\r\n]/.test(value)) {
      throw inputError('http transport header value must be a single-line string');
    }
    setOwnHeader(out, name, value);
  }
  return out;
}

function normalizeBody(body: unknown): { body: Buffer | null; contentType: string | null } {
  if (body === undefined || body === null) return { body: null, contentType: null };
  if (Buffer.isBuffer(body)) return { body, contentType: null };
  if (typeof body === 'string') return { body: Buffer.from(body, 'utf8'), contentType: null };
  if (isObject(body) || Array.isArray(body)) {
    return {
      body: Buffer.from(JSON.stringify(body) as string, 'utf8'),
      contentType: 'application/json',
    };
  }
  throw inputError('http transport body must be a string, Buffer, object or null');
}

function parseBody(text: string, headers: Record<string, string>): unknown {
  const rawContentType = headers['content-type'];
  const contentType = typeof rawContentType === 'string' ? rawContentType.toLowerCase() : '';
  if (!contentType.includes('application/json')) return text;
  if (text === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Build a direct HTTP/HTTPS transport with the Staff Proxy transport contract
 * (`{ request({ url, method, headers, body, timeoutMs?, maxBytes? }) }`).
 * Options: `timeoutMs?`, `maxResponseBytes?`, `rejectUnauthorized?` (default
 * true), `ca?`, `cert?`, `key?`. `metrics()` returns a frozen count snapshot.
 */
export function createHttpTransport(options: unknown = {}): HttpTransport {
  if (!isObject(options)) throw inputError('createHttpTransport needs an options object');
  const timeoutMs = options.timeoutMs === undefined
    ? HTTP_TRANSPORT_DEFAULTS.timeoutMs : positiveInt(options.timeoutMs, 'timeoutMs');
  const maxResponseBytes = options.maxResponseBytes === undefined
    ? HTTP_TRANSPORT_DEFAULTS.maxResponseBytes : positiveInt(options.maxResponseBytes, 'maxResponseBytes');
  const rejectUnauthorized = options.rejectUnauthorized === undefined ? true : options.rejectUnauthorized;
  if (typeof rejectUnauthorized !== 'boolean') throw inputError('rejectUnauthorized must be a boolean');
  const tlsOptions: {
    rejectUnauthorized: boolean;
    ca?: SecureContextOptions['ca'] | undefined;
    cert?: SecureContextOptions['cert'] | undefined;
    key?: SecureContextOptions['key'] | undefined;
  } = { rejectUnauthorized };
  if (options.ca !== undefined) tlsOptions.ca = options.ca as SecureContextOptions['ca'];
  if (options.cert !== undefined) tlsOptions.cert = options.cert as SecureContextOptions['cert'];
  if (options.key !== undefined) tlsOptions.key = options.key as SecureContextOptions['key'];
  const stats = {
    calls: 0,
    attempts: 0,
    responses: 0,
    timeouts: 0,
    transportErrors: 0,
    bytesRead: 0,
    truncated: 0,
  };

  return Object.freeze({
    request: async (request: unknown = {}): Promise<HttpTransportResponse> => {
      if (!isObject(request)) throw inputError('http transport request must be an object');
      const rawUrl = request.url;
      if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
        throw inputError('http transport request needs a url');
      }
      let url: URL;
      try {
        url = new URL(rawUrl);
      } catch {
        throw inputError('http transport url is invalid');
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw inputError('http transport url must use http or https');
      }
      if (url.username !== '' || url.password !== '') {
        throw inputError('http transport url must not carry credentials');
      }
      const verb = request.method === undefined ? 'GET' : request.method;
      if (typeof verb !== 'string' || !/^[A-Za-z]+$/.test(verb)) {
        throw inputError('http transport method must be a name');
      }
      const method = verb.toUpperCase();
      const headers = normalizeHeaders(request.headers);
      const normalizedBody = normalizeBody(request.body);
      if (normalizedBody.contentType !== null && headers['content-type'] === undefined
        && headers['Content-Type'] === undefined) {
        headers['content-type'] = normalizedBody.contentType;
      }
      const requestBody = normalizedBody.body;
      if (requestBody !== null) headers['content-length'] = String(requestBody.length);
      const callTimeoutMs = request.timeoutMs === undefined
        ? timeoutMs : positiveInt(request.timeoutMs, 'timeoutMs');
      const callMaxBytes = request.maxBytes === undefined
        ? maxResponseBytes : positiveInt(request.maxBytes, 'maxBytes');
      const secure = url.protocol === 'https:';
      const requestOptions: HttpsRequestOptions = secure
        ? { method, headers, agent: false, ...tlsOptions }
        : { method, headers, agent: false };
      stats.calls += 1;
      stats.attempts += 1;
      return new Promise<HttpTransportResponse>((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const finishResolve = (value: HttpTransportResponse): void => {
          settled = true;
          if (timer !== null) clearTimeout(timer);
          resolve(value);
        };
        const finishReject = (error: Error): void => {
          settled = true;
          if (timer !== null) clearTimeout(timer);
          reject(error);
        };
        const onResponse = (res: IncomingMessage): void => {
          const chunks: Buffer[] = [];
          let held = 0;
          let bytes = 0;
          let truncated = false;
          const complete = (): void => {
            if (settled) return;
            const responseHeaders = responseHeadersOf(res);
            const text = Buffer.concat(chunks).toString('utf8');
            stats.responses += 1;
            stats.bytesRead += bytes;
            if (truncated) stats.truncated += 1;
            const response: HttpTransportResponse = {
              status: res.statusCode!,
              headers: responseHeaders,
              body: parseBody(text, responseHeaders),
              bytes,
              truncated,
            };
            finishResolve(deepFreeze(response));
          };
          res.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            const room = callMaxBytes - held;
            if (chunk.length > room) {
              chunks.push(chunk.subarray(0, room));
              held += room;
              truncated = true;
              res.destroy();
              complete();
              return;
            }
            chunks.push(chunk);
            held += chunk.length;
          });
          res.on('end', complete);
          res.on('error', () => {
            stats.transportErrors += 1;
            finishReject(transportError());
          });
        };
        const req = secure
          ? https.request(url, requestOptions, onResponse)
          : http.request(url, requestOptions as HttpRequestOptions, onResponse);
        timer = setTimeout(() => {
          stats.timeouts += 1;
          req.destroy();
          finishReject(timeoutError());
        }, callTimeoutMs);
        req.on('error', () => {
          if (settled) return;
          stats.transportErrors += 1;
          finishReject(transportError());
        });
        if (requestBody !== null) req.write(requestBody);
        req.end();
      });
    },
    metrics: (): HttpTransportMetrics => deepFreeze({
      schema: HTTP_TRANSPORT_METRICS_SCHEMA,
      calls: stats.calls,
      attempts: stats.attempts,
      responses: stats.responses,
      timeouts: stats.timeouts,
      transportErrors: stats.transportErrors,
      bytesRead: stats.bytesRead,
      truncated: stats.truncated,
    }),
  });
}
