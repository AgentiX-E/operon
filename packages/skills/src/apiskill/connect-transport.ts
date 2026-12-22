// Corporate forward-proxy transport over HTTP CONNECT.
//
// The staff proxy decides whether a call is allowed; this module only carries
// an already-authorized request through a forward proxy. It opens a CONNECT
// tunnel to the target `host:port`, wraps the tunnel in TLS for https targets,
// then sends one HTTP/1.1 request and returns a bounded response. Proxy
// credentials live only in the CONNECT request and never appear in errors.

import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import type { ConnectionOptions, TLSSocket } from 'node:tls';
import type {
  ConnectTransport, ConnectTransportMetrics, ConnectTransportResponse,
} from '../types.js';
import { API_SKILL_ERRORS, ProxyError, inputError, deepFreeze, isObject } from './internal.js';

export const CONNECT_TRANSPORT_DEFAULTS = Object.freeze({
  connectTimeoutMs: 10000,
  requestTimeoutMs: 15000,
  maxHeaderBytes: 16384,
  maxResponseBytes: 65536,
  maxProxies: 8,
});
export const CONNECT_TRANSPORT_METRICS_SCHEMA = 'operon.apiskill.connect-transport.metrics/v1';

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

interface ProxyConfig {
  host: string;
  port: number;
  username?: string;
  password?: string;
}

interface TlsSettings {
  ca: ConnectionOptions['ca'];
  rejectUnauthorized: boolean;
}

interface OpenTunnelInput {
  proxy: ProxyConfig;
  proxyAuthorization: string | null;
  host: string;
  port: number;
  https: boolean;
  connectTimeoutMs: number;
  maxHeaderBytes: number;
  tlsOptions: TlsSettings;
}

interface SendRequestInput {
  socket: Socket;
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: Buffer | null;
  timeoutMs: number;
  maxBytes: number;
}

function setOwnHeader(target: Record<string, unknown>, name: string, value: unknown): Record<string, unknown> {
  Object.defineProperty(target, name, { value, enumerable: true, writable: true, configurable: true });
  return target;
}

function responseHeadersOf(res: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(res.headers)) setOwnHeader(headers, key, value);
  for (let index = 0; index < res.rawHeaders.length; index += 2) {
    const key = res.rawHeaders[index]!.toLowerCase();
    if (!Object.hasOwn(headers, key)) setOwnHeader(headers, key, res.rawHeaders[index + 1]);
  }
  return headers;
}

function timeoutError(): Error {
  const err: Error & { code?: string } = new Error('connect transport timed out');
  err.code = 'ETIMEDOUT';
  return err;
}

function normalizeProxy(raw: unknown): ProxyConfig {
  let source: unknown = raw;
  if (typeof raw === 'string') {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw inputError('proxy URL is invalid');
    }
    if (url.protocol !== 'http:') throw inputError('proxy URL must use http');
    if (url.pathname !== '/' && url.pathname !== '') throw inputError('proxy URL must not carry a path');
    if (url.search !== '' || url.hash !== '') throw inputError('proxy URL must not carry a query or fragment');
    source = {
      host: url.hostname,
      port: url.port === '' ? 80 : Number(url.port),
      username: url.username === '' ? undefined : decodeURIComponent(url.username),
      password: url.password === '' ? undefined : decodeURIComponent(url.password),
    };
  }
  if (!isObject(source)) throw inputError('connect transport needs a proxy object or URL');
  const host = source.host;
  if (typeof host !== 'string' || host.trim() === '') {
    throw inputError('proxy host must be a non-empty string');
  }
  const port = source.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw inputError('proxy port must be 1..65535');
  }
  const rawUsername = source.username;
  const rawPassword = source.password;
  if (rawUsername !== undefined && (typeof rawUsername !== 'string' || rawUsername === '')) {
    throw inputError('proxy username must be a non-empty string');
  }
  if (rawPassword !== undefined && typeof rawPassword !== 'string') {
    throw inputError('proxy password must be a string');
  }
  if (rawPassword !== undefined && rawUsername === undefined) {
    throw inputError('proxy password needs a username');
  }
  const proxy: ProxyConfig = { host: host.trim(), port };
  if (typeof rawUsername === 'string') proxy.username = rawUsername;
  if (typeof rawPassword === 'string') proxy.password = rawPassword;
  return proxy;
}

function normalizeProxies(options: Record<string, unknown>): ProxyConfig[] {
  const hasProxy = options.proxy !== undefined;
  const hasProxies = options.proxies !== undefined;
  if (hasProxy === hasProxies) {
    throw inputError('connect transport needs exactly one of proxy or proxies');
  }
  if (!hasProxies) return [normalizeProxy(options.proxy)];
  const proxies = options.proxies;
  if (!Array.isArray(proxies) || proxies.length === 0) {
    throw inputError('proxies must be a non-empty array');
  }
  if (proxies.length > CONNECT_TRANSPORT_DEFAULTS.maxProxies) {
    throw inputError(`proxies supports at most ${CONNECT_TRANSPORT_DEFAULTS.maxProxies} endpoints`);
  }
  const entries: unknown[] = proxies;
  return entries.map((entry) => normalizeProxy(entry));
}

function positiveInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw inputError(`${label} must be a positive integer`);
  }
  return value;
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
  throw inputError('connect transport body must be a string, Buffer, object or null');
}

function normalizeHeaders(headers: unknown): Record<string, string> {
  if (headers === undefined) return {};
  if (!isObject(headers)) throw inputError('connect transport headers must be an object');
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME.test(name)) throw inputError('connect transport header name is invalid');
    if (typeof value !== 'string' || /[\r\n]/.test(value)) {
      throw inputError('connect transport header value must be a single-line string');
    }
    setOwnHeader(out, name, value);
  }
  return out;
}

function proxyError(code: string, message: string, details?: Record<string, unknown>): ProxyError {
  return new ProxyError(code, message, details ?? {});
}

function readConnectHeaders(socket: Socket, maxHeaderBytes: number, timeoutMs: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = (): void => {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      if (timer !== null) clearTimeout(timer);
    };
    const finishResolve = (value: string): void => {
      cleanup();
      resolve(value);
    };
    const finishReject = (error: Error): void => {
      cleanup();
      socket.destroy();
      reject(error);
    };
    function onData(chunk: Buffer): void {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) {
        if (buffer.length > maxHeaderBytes) {
          finishReject(proxyError(API_SKILL_ERRORS.PROXY_RESPONSE, 'CONNECT response headers are too large'));
        }
        return;
      }
      const remainder = buffer.subarray(end + 4);
      if (remainder.length > 0) {
        finishReject(proxyError(API_SKILL_ERRORS.PROXY_RESPONSE, 'CONNECT response carried unexpected bytes'));
        return;
      }
      finishResolve(buffer.subarray(0, end).toString('latin1'));
    }
    function onError(): void {
      finishReject(proxyError(API_SKILL_ERRORS.PROXY_CONNECT, 'proxy connection failed'));
    }
    function onClose(): void {
      finishReject(proxyError(API_SKILL_ERRORS.PROXY_CONNECT, 'proxy closed before answering CONNECT'));
    }
    timer = setTimeout(() => {
      finishReject(proxyError(API_SKILL_ERRORS.PROXY_CONNECT, 'proxy CONNECT timed out'));
    }, timeoutMs);
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

function parseConnectStatus(headerText: string): number {
  const line = headerText.split('\r\n')[0]!;
  const match = /^HTTP\/\d\.\d\s+(\d{3})(?:\s|$)/.exec(line);
  if (!match) throw proxyError(API_SKILL_ERRORS.PROXY_RESPONSE, 'CONNECT response status line is malformed');
  return Number(match[1]);
}

function upgradeTls(
  socket: Socket,
  host: string,
  tlsOptions: TlsSettings,
  timeoutMs: number,
): Promise<TLSSocket> {
  return new Promise<TLSSocket>((resolve, reject) => {
    const secure = tls.connect({
      socket,
      servername: net.isIP(host) === 0 ? host : undefined,
      ca: tlsOptions.ca,
      rejectUnauthorized: tlsOptions.rejectUnauthorized,
    });
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finishResolve = (value: TLSSocket): void => {
      if (timer !== null) clearTimeout(timer);
      secure.removeListener('secureConnect', onConnect);
      secure.removeListener('error', onError);
      resolve(value);
    };
    const finishReject = (error: Error): void => {
      if (timer !== null) clearTimeout(timer);
      secure.removeListener('secureConnect', onConnect);
      secure.removeListener('error', onError);
      secure.destroy();
      reject(error);
    };
    function onConnect(): void {
      finishResolve(secure);
    }
    function onError(): void {
      finishReject(proxyError(API_SKILL_ERRORS.PROXY_CONNECT, 'target TLS handshake failed'));
    }
    timer = setTimeout(() => {
      finishReject(proxyError(API_SKILL_ERRORS.PROXY_CONNECT, 'target TLS handshake timed out'));
    }, timeoutMs);
    secure.once('secureConnect', onConnect);
    secure.once('error', onError);
  });
}

async function openTunnel(params: OpenTunnelInput): Promise<Socket> {
  const { proxy, proxyAuthorization, host, port, https, connectTimeoutMs, maxHeaderBytes, tlsOptions } = params;
  const socket = net.connect({ host: proxy.host, port: proxy.port });
  const authority = net.isIP(host) !== 0 && host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
  let connectRequest = `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Connection: keep-alive\r\n`;
  if (proxyAuthorization !== null) connectRequest += `Proxy-Authorization: Basic ${proxyAuthorization}\r\n`;
  connectRequest += '\r\n';
  socket.write(connectRequest);
  const headerText = await readConnectHeaders(socket, maxHeaderBytes, connectTimeoutMs).catch((err: unknown) => {
    socket.destroy();
    throw err;
  });
  const status = parseConnectStatus(headerText);
  if (status === 407) {
    socket.destroy();
    throw proxyError(API_SKILL_ERRORS.PROXY_AUTH, 'forward proxy rejected the credentials', { status });
  }
  if (status !== 200) {
    socket.destroy();
    throw proxyError(API_SKILL_ERRORS.PROXY_CONNECT, 'forward proxy refused the tunnel', { status });
  }
  if (!https) return socket;
  return upgradeTls(socket, host, tlsOptions, connectTimeoutMs).catch((err: unknown) => {
    socket.destroy();
    throw err;
  });
}

function buildResponse(
  res: IncomingMessage,
  chunks: Buffer[],
  bytes: number,
  truncated: boolean,
): ConnectTransportResponse {
  const headers = responseHeadersOf(res);
  const text = Buffer.concat(chunks).toString('utf8');
  let body: unknown = text;
  const rawContentType = headers['content-type'];
  const contentType = typeof rawContentType === 'string' ? rawContentType.toLowerCase() : '';
  if (contentType.includes('application/json')) {
    try {
      body = text === '' ? null : JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: res.statusCode!, headers, body, bytes, truncated };
}

function sendRequest(params: SendRequestInput): Promise<ConnectTransportResponse> {
  const { socket, method, url, headers, body, timeoutMs, maxBytes } = params;
  return new Promise<ConnectTransportResponse>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finishResolve = (value: ConnectTransportResponse): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const finishReject = (error: Error): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    const req = http.request({
      method,
      path: `${url.pathname}${url.search}`,
      headers,
      createConnection: () => socket,
    });
    timer = setTimeout(() => finishReject(timeoutError()), timeoutMs);
    req.on('response', (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      let held = 0;
      let bytes = 0;
      let truncated = false;
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        const room = maxBytes - held;
        if (chunk.length > room) {
          chunks.push(chunk.subarray(0, room));
          held += room;
          truncated = true;
          finishResolve(buildResponse(res, chunks, bytes, truncated));
          return;
        }
        chunks.push(chunk);
        held += chunk.length;
      });
      res.on('end', () => finishResolve(buildResponse(res, chunks, bytes, truncated)));
      res.on('error', () => finishReject(proxyError(API_SKILL_ERRORS.PROXY_RESPONSE, 'target response failed')));
    });
    req.on('error', () => finishReject(proxyError(API_SKILL_ERRORS.PROXY_CONNECT, 'tunnel request failed')));
    if (body !== null) req.write(body);
    req.end();
  });
}

function proxyAuthorizationOf(proxy: ProxyConfig): string | null {
  return proxy.username === undefined
    ? null : Buffer.from(`${proxy.username}:${proxy.password ?? ''}`, 'utf8').toString('base64');
}

/**
 * Build a forward-proxy transport with the staff-proxy transport contract
 * (`{ request({ url, method, headers, body, timeoutMs?, maxBytes? }) }`).
 * Options: `proxy` (object `{ host, port, username?, password? }` or
 * `http://` URL) or `proxies` (ordered list of 1..8 such endpoints, mutually
 * exclusive with `proxy`), `connectTimeoutMs?`, `requestTimeoutMs?`,
 * `maxHeaderBytes?`, `maxResponseBytes?`, `ca?`, `rejectUnauthorized?`
 * (default true). Failover walks the endpoint list only while opening the
 * CONNECT tunnel, before any request bytes are written; once a tunnel is
 * open, upstream failures propagate and are never replayed. `metrics()`
 * returns a frozen count snapshot.
 */
export function createConnectTransport(options: unknown = {}): ConnectTransport {
  if (!isObject(options)) throw inputError('createConnectTransport needs an options object');
  const endpoints = normalizeProxies(options).map((proxy) => ({
    proxy,
    authorization: proxyAuthorizationOf(proxy),
  }));
  const connectTimeoutMs = options.connectTimeoutMs === undefined
    ? CONNECT_TRANSPORT_DEFAULTS.connectTimeoutMs : positiveInt(options.connectTimeoutMs, 'connectTimeoutMs');
  const requestTimeoutMs = options.requestTimeoutMs === undefined
    ? CONNECT_TRANSPORT_DEFAULTS.requestTimeoutMs : positiveInt(options.requestTimeoutMs, 'requestTimeoutMs');
  const maxHeaderBytes = options.maxHeaderBytes === undefined
    ? CONNECT_TRANSPORT_DEFAULTS.maxHeaderBytes : positiveInt(options.maxHeaderBytes, 'maxHeaderBytes');
  const maxResponseBytes = options.maxResponseBytes === undefined
    ? CONNECT_TRANSPORT_DEFAULTS.maxResponseBytes : positiveInt(options.maxResponseBytes, 'maxResponseBytes');
  const rejectUnauthorized = options.rejectUnauthorized === undefined ? true : options.rejectUnauthorized;
  if (typeof rejectUnauthorized !== 'boolean') throw inputError('rejectUnauthorized must be a boolean');
  const tlsOptions: TlsSettings = {
    ca: options.ca as ConnectionOptions['ca'],
    rejectUnauthorized,
  };
  const stats = {
    calls: 0,
    attempts: 0,
    tunnelFailures: 0,
    failovers: 0,
    upstreamFailures: 0,
    byEndpoint: endpoints.map(() => 0),
  };

  return Object.freeze({
    request: async (request: unknown = {}): Promise<ConnectTransportResponse> => {
      if (!isObject(request)) throw inputError('connect transport request must be an object');
      const rawUrl = request.url;
      if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
        throw inputError('connect transport request needs a url');
      }
      let url: URL;
      try {
        url = new URL(rawUrl);
      } catch {
        throw inputError('connect transport url is invalid');
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw inputError('connect transport url must use http or https');
      }
      if (url.username !== '' || url.password !== '') {
        throw inputError('connect transport url must not carry credentials');
      }
      const verb = request.method === undefined ? 'GET' : request.method;
      if (typeof verb !== 'string' || !/^[A-Za-z]+$/.test(verb)) {
        throw inputError('connect transport method must be a name');
      }
      const method = verb.toUpperCase();
      const headers = normalizeHeaders(request.headers);
      const normalizedBody = normalizeBody(request.body);
      const contentType = normalizedBody.contentType;
      if (contentType !== null && headers['content-type'] === undefined
        && headers['Content-Type'] === undefined) {
        headers['content-type'] = contentType;
      }
      const body = normalizedBody.body;
      const targetHost = url.hostname.startsWith('[') && url.hostname.endsWith(']')
        ? url.hostname.slice(1, -1) : url.hostname;
      const https = url.protocol === 'https:';
      const targetPort = url.port === '' ? (https ? 443 : 80) : Number(url.port);
      if (headers.host === undefined && headers.Host === undefined) headers.host = `${url.hostname}${url.port === '' ? '' : `:${url.port}`}`;
      if (headers.connection === undefined && headers.Connection === undefined) headers.connection = 'close';
      if (body !== null) headers['content-length'] = String(body.length);
      const timeoutMs = request.timeoutMs === undefined ? requestTimeoutMs : positiveInt(request.timeoutMs, 'timeoutMs');
      const maxBytes = request.maxBytes === undefined ? maxResponseBytes : positiveInt(request.maxBytes, 'maxBytes');
      stats.calls += 1;
      let socket: Socket | null = null;
      let lastError: unknown = null;
      for (const [index, endpoint] of endpoints.entries()) {
        stats.attempts += 1;
        stats.byEndpoint[index] = stats.byEndpoint[index]! + 1;
        try {
          socket = await openTunnel({
            proxy: endpoint.proxy,
            proxyAuthorization: endpoint.authorization,
            host: targetHost, port: targetPort, https,
            connectTimeoutMs, maxHeaderBytes, tlsOptions,
          });
          break;
        } catch (err) {
          stats.tunnelFailures += 1;
          lastError = err;
          if (index < endpoints.length - 1) stats.failovers += 1;
        }
      }
      if (socket === null) throw lastError;
      const openSocket = socket;
      try {
        return deepFreeze(await sendRequest({
          socket: openSocket, method, url, headers, body, timeoutMs, maxBytes,
        }));
      } catch (err) {
        stats.upstreamFailures += 1;
        throw err;
      }
    },
    metrics: (): ConnectTransportMetrics => deepFreeze({
      schema: CONNECT_TRANSPORT_METRICS_SCHEMA,
      calls: stats.calls,
      attempts: stats.attempts,
      tunnelFailures: stats.tunnelFailures,
      failovers: stats.failovers,
      upstreamFailures: stats.upstreamFailures,
      byEndpoint: [...stats.byEndpoint],
    }),
  });
}
