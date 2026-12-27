// Staff Proxy RPC: a JSON-line TCP boundary around the Staff Proxy.
//
// The runner process must not share an event loop or an HTTP client with the
// authority that owns credentials, the egress policy and the audit trail. This
// module puts the Staff Proxy behind a newline-delimited JSON protocol on a
// real TCP socket: the server wraps one Staff Proxy instance, the client
// exposes the same operations as promises, and proxy errors keep their typed
// code and details across the wire. The server binds loopback by default and
// refuses a non-loopback host unless the caller passes `allowNonLoopback: true`.
// A malformed request or response frame fails closed by closing the connection.

import { createConnection, createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import {
  API_SKILL_ERRORS, ApiSkillError, ProxyError, deepFreeze, inputError, isObject,
} from './internal.js';
import type {
  StaffProxy, StaffProxyMetrics, StaffProxyRpcClient, StaffProxyRpcServer,
} from '../types.js';

export const STAFF_PROXY_RPC_SCHEMA = 'operon.apiskill.staff-proxy.rpc/v1';
export const STAFF_PROXY_RPC_DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 0,
  maxLineBytes: 1048576,
  maxResponseBytes: 1048576,
  maxConnections: 64,
  connectTimeoutMs: 5000,
  requestTimeoutMs: 120000,
});

const PROXY_METHODS = [
  'open', 'submitCredential', 'call', 'audit', 'auditJsonl', 'credentialAudit', 'metrics',
] as const;
const RPC_METHODS = new Set<string>(PROXY_METHODS);
const REQUEST_KEYS = new Set(['schema', 'id', 'method', 'params']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const PROXY_ERROR_CODE = /^E_(?:PROXY_|CREDENTIAL_|EGRESS_)/;

type RpcId = number;
type ConnectImpl = (target: { host: string; port: number }) => Socket;

interface RpcServerConfig {
  proxy: StaffProxy;
  host: string;
  port: number;
  maxLineBytes: number;
  maxConnections: number;
}

interface SocketState {
  buffer: string;
  pending: number;
  closed: boolean;
  closing: boolean;
}

interface PendingRequest {
  timer: NodeJS.Timeout;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

interface RpcErrorPayload {
  code: string;
  message: string;
  details: Record<string, unknown>;
}

function positiveInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw inputError(`${label} must be a positive integer`);
  }
  return value;
}

function portOption(value: unknown, label: string, allowZero: boolean): number {
  const minimum = allowZero ? 0 : 1;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > 65535) {
    throw inputError(`${label} must be an integer in [${minimum}, 65535]`);
  }
  return value;
}

function hostOption(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw inputError(`${label} must be a non-empty string`);
  }
  return value;
}

function hasProxySurface(value: unknown): value is StaffProxy {
  if (!isObject(value)) return false;
  return PROXY_METHODS.every((method) => typeof value[method] === 'function');
}

function isRpcId(value: unknown): value is RpcId {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function resolveServerConfig(options: unknown): RpcServerConfig {
  if (!isObject(options)) throw inputError('createStaffProxyRpcServer needs an options object');
  if (!hasProxySurface(options.proxy)) {
    throw inputError('staff proxy RPC server needs a complete staff proxy');
  }
  const host = options.host === undefined
    ? STAFF_PROXY_RPC_DEFAULTS.host : hostOption(options.host, 'host');
  const allowNonLoopback = options.allowNonLoopback === undefined ? false : options.allowNonLoopback;
  if (typeof allowNonLoopback !== 'boolean') {
    throw inputError('allowNonLoopback must be a boolean');
  }
  if (!LOOPBACK_HOSTS.has(host) && !allowNonLoopback) {
    throw inputError('staff proxy RPC must bind a loopback host unless allowNonLoopback is true');
  }
  const port = options.port === undefined
    ? STAFF_PROXY_RPC_DEFAULTS.port : portOption(options.port, 'port', true);
  const maxLineBytes = options.maxLineBytes === undefined
    ? STAFF_PROXY_RPC_DEFAULTS.maxLineBytes : positiveInteger(options.maxLineBytes, 'maxLineBytes');
  const maxConnections = options.maxConnections === undefined
    ? STAFF_PROXY_RPC_DEFAULTS.maxConnections : positiveInteger(options.maxConnections, 'maxConnections');
  return { proxy: options.proxy, host, port, maxLineBytes, maxConnections };
}

interface RpcClientConfig {
  host: string;
  port: number;
  connectTimeoutMs: number;
  requestTimeoutMs: number;
  maxResponseBytes: number;
  connect: ConnectImpl;
}

function resolveClientConfig(options: unknown): RpcClientConfig {
  if (!isObject(options)) throw inputError('createStaffProxyRpcClient needs an options object');
  const host = options.host === undefined
    ? STAFF_PROXY_RPC_DEFAULTS.host : hostOption(options.host, 'host');
  const port = portOption(options.port, 'port', false);
  const connectTimeoutMs = options.connectTimeoutMs === undefined
    ? STAFF_PROXY_RPC_DEFAULTS.connectTimeoutMs
    : positiveInteger(options.connectTimeoutMs, 'connectTimeoutMs');
  const requestTimeoutMs = options.requestTimeoutMs === undefined
    ? STAFF_PROXY_RPC_DEFAULTS.requestTimeoutMs
    : positiveInteger(options.requestTimeoutMs, 'requestTimeoutMs');
  const maxResponseBytes = options.maxResponseBytes === undefined
    ? STAFF_PROXY_RPC_DEFAULTS.maxResponseBytes
    : positiveInteger(options.maxResponseBytes, 'maxResponseBytes');
  const rawConnect = options.connect;
  let connect: ConnectImpl;
  if (rawConnect === undefined) {
    connect = (target) => createConnection({ host: target.host, port: target.port });
  } else if (typeof rawConnect === 'function') {
    connect = rawConnect as ConnectImpl;
  } else {
    throw inputError('connect must be a function');
  }
  return { host, port, connectTimeoutMs, requestTimeoutMs, maxResponseBytes, connect };
}

function protocolLine(id: RpcId | null, reason: string, message: string): string {
  return `${JSON.stringify({
    schema: STAFF_PROXY_RPC_SCHEMA,
    id,
    ok: false,
    error: {
      code: API_SKILL_ERRORS.RPC_PROTOCOL,
      message,
      details: { reason },
    },
  })}\n`;
}

function internalLine(id: RpcId | null, message: string): string {
  return `${JSON.stringify({
    schema: STAFF_PROXY_RPC_SCHEMA,
    id,
    ok: false,
    error: { code: API_SKILL_ERRORS.RPC_INTERNAL, message, details: {} },
  })}\n`;
}

function successLine(id: RpcId, result: unknown): string {
  try {
    return `${JSON.stringify({ schema: STAFF_PROXY_RPC_SCHEMA, id, ok: true, result })}\n`;
  } catch {
    return internalLine(id, 'staff proxy RPC result is not JSON-serializable');
  }
}

function errorPayload(err: unknown): RpcErrorPayload {
  if (isObject(err) && typeof err.code === 'string' && err.code !== '') {
    const message = typeof err.message === 'string' ? err.message : '';
    const details = isObject(err.details) ? { ...err.details } : {};
    return { code: err.code, message, details };
  }
  return { code: API_SKILL_ERRORS.RPC_INTERNAL, message: 'staff proxy RPC handler failed', details: {} };
}

function dispatchMethod(proxy: StaffProxy, method: string, params: unknown): unknown {
  switch (method) {
    case 'open':
      return proxy.open(params as never);
    case 'submitCredential':
      return proxy.submitCredential(params as never);
    case 'call':
      return proxy.call(params as never);
    case 'audit':
      return proxy.audit();
    case 'auditJsonl':
      return proxy.auditJsonl();
    case 'credentialAudit':
      return proxy.credentialAudit();
    default:
      return proxy.metrics();
  }
}

function transportFailure(message: string, details: Record<string, unknown> = {}): ApiSkillError {
  return new ApiSkillError(API_SKILL_ERRORS.RPC_TRANSPORT, message, details);
}

function protocolFailure(reason: string, message: string): ApiSkillError {
  return new ApiSkillError(API_SKILL_ERRORS.RPC_PROTOCOL, message, { reason });
}

function remoteError(raw: unknown): ApiSkillError | null {
  if (!isObject(raw)) return null;
  const { code, message, details } = raw;
  if (typeof code !== 'string' || code === '' || typeof message !== 'string') return null;
  const resolved = isObject(details) ? details : {};
  return PROXY_ERROR_CODE.test(code)
    ? new ProxyError(code, message, resolved)
    : new ApiSkillError(code, message, resolved);
}

/**
 * Wrap one Staff Proxy in a JSON-line TCP server. Options: `proxy` (required),
 * `host?` (loopback by default), `port?` (0 by default), `maxLineBytes?`,
 * `maxConnections?`, `allowNonLoopback?`.
 */
export function createStaffProxyRpcServer(options: unknown = {}): StaffProxyRpcServer {
  const config = resolveServerConfig(options);
  const sockets = new Map<Socket, SocketState>();
  let bound: { host: string; port: number } | null = null;
  let listenStarted = false;
  let listenFailure: ((err: Error) => void) | null = null;

  function failFrame(socket: Socket, state: SocketState, id: RpcId | null, reason: string, message: string): void {
    state.closed = true;
    state.buffer = '';
    if (!socket.destroyed && !socket.writableEnded) {
      socket.end(protocolLine(id, reason, message));
    }
  }

  function handleRequestLine(socket: Socket, state: SocketState, rawLine: string): void {
    const text = rawLine.trim();
    if (text === '') {
      failFrame(socket, state, null, 'empty-line', 'staff proxy RPC request line is empty');
      return;
    }
    if (Buffer.byteLength(text, 'utf8') > config.maxLineBytes) {
      failFrame(socket, state, null, 'line-too-large',
        `staff proxy RPC request exceeds ${config.maxLineBytes} bytes`);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      failFrame(socket, state, null, 'invalid-json', 'staff proxy RPC request is not JSON');
      return;
    }
    if (!isObject(parsed)) {
      failFrame(socket, state, null, 'invalid-request', 'staff proxy RPC request must be a JSON object');
      return;
    }
    const id = parsed.id;
    if (!isRpcId(id)) {
      failFrame(socket, state, null, 'invalid-id', 'staff proxy RPC request id must be a non-negative integer');
      return;
    }
    for (const key of Object.keys(parsed)) {
      if (!REQUEST_KEYS.has(key)) {
        failFrame(socket, state, id, 'unexpected-field', `staff proxy RPC request has unexpected field ${key}`);
        return;
      }
    }
    if (parsed.schema !== STAFF_PROXY_RPC_SCHEMA) {
      failFrame(socket, state, id, 'schema-mismatch', 'staff proxy RPC request schema mismatch');
      return;
    }
    if (typeof parsed.method !== 'string' || !RPC_METHODS.has(parsed.method)) {
      failFrame(socket, state, id, 'unknown-method', 'staff proxy RPC request method is not supported');
      return;
    }
    const method = parsed.method;
    const params = parsed.params;
    state.pending += 1;
    void Promise.resolve()
      .then(() => dispatchMethod(config.proxy, method, params))
      .then((result) => {
        state.pending -= 1;
        if (!socket.destroyed && !socket.writableEnded) socket.write(successLine(id, result));
        if (state.closing && state.pending === 0) socket.end();
      }, (err: unknown) => {
        state.pending -= 1;
        if (!socket.destroyed && !socket.writableEnded) {
          const payload: RpcErrorPayload = errorPayload(err);
          socket.write(`${JSON.stringify({
            schema: STAFF_PROXY_RPC_SCHEMA, id, ok: false, error: payload,
          })}\n`);
        }
        if (state.closing && state.pending === 0) socket.end();
      });
  }

  function attachConnection(socket: Socket): void {
    const state: SocketState = { buffer: '', pending: 0, closed: false, closing: false };
    sockets.set(socket, state);
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      if (state.closed) return;
      state.buffer += chunk;
      for (;;) {
        const newline = state.buffer.indexOf('\n');
        if (newline === -1) {
          if (Buffer.byteLength(state.buffer, 'utf8') > config.maxLineBytes) {
            failFrame(socket, state, null, 'line-too-large',
              `staff proxy RPC request exceeds ${config.maxLineBytes} bytes`);
          }
          return;
        }
        const rawLine = state.buffer.slice(0, newline);
        state.buffer = state.buffer.slice(newline + 1);
        handleRequestLine(socket, state, rawLine);
        if (state.closed) return;
      }
    });
    socket.on('error', () => { socket.destroy(); });
    socket.on('close', () => { sockets.delete(socket); });
  }

  const server = createServer((socket) => {
    if (sockets.size >= config.maxConnections) {
      socket.destroy();
      return;
    }
    attachConnection(socket);
  });
  server.on('error', (err: Error) => {
    if (listenFailure !== null) {
      const reject = listenFailure;
      listenFailure = null;
      reject(err);
    }
  });

  function listen(): Promise<{ host: string; port: number }> {
    if (listenStarted) {
      return Promise.reject(inputError('staff proxy RPC server is already listening'));
    }
    listenStarted = true;
    return new Promise<{ host: string; port: number }>((resolve, reject) => {
      listenFailure = (err: Error) => {
        reject(transportFailure('staff proxy RPC server failed to listen', {
          host: config.host, port: config.port, cause: err.message,
        }));
      };
      server.once('listening', () => {
        listenFailure = null;
        const address = server.address() as AddressInfo;
        bound = { host: config.host, port: address.port };
        resolve({ host: config.host, port: address.port });
      });
      server.listen(config.port, config.host);
    });
  }

  function close(): Promise<void> {
    if (!server.listening) return Promise.resolve();
    for (const [socket, state] of sockets) {
      state.closing = true;
      if (state.pending === 0) socket.end();
    }
    return new Promise<void>((resolve) => {
      server.close(() => {
        bound = null;
        resolve();
      });
    });
  }

  function closeNow(): Promise<void> {
    for (const socket of sockets.keys()) socket.destroy();
    if (!server.listening) return Promise.resolve();
    return new Promise<void>((resolve) => {
      server.close(() => {
        bound = null;
        resolve();
      });
    });
  }

  return deepFreeze({
    schema: STAFF_PROXY_RPC_SCHEMA as 'operon.apiskill.staff-proxy.rpc/v1',
    listen,
    address: (): { host: string; port: number } | null => (bound === null ? null : { ...bound }),
    connections: (): number => sockets.size,
    close,
    closeNow,
  });
}

/**
 * Create a Staff Proxy RPC client. Options: `host?`, `port` (required),
 * `connectTimeoutMs?`, `requestTimeoutMs?`, `maxResponseBytes?`, `connect?`
 * (a socket dialer seam, `net.createConnection` by default).
 */
export function createStaffProxyRpcClient(options: unknown = {}): StaffProxyRpcClient {
  const config = resolveClientConfig(options);
  let socket: Socket | null = null;
  let connecting: Promise<Socket> | null = null;
  let closed = false;
  let buffer = '';
  let nextId = 1;
  const pending = new Map<number, PendingRequest>();

  function rejectPending(error: ApiSkillError): void {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  }

  function abortConnection(error: ApiSkillError): void {
    const active = socket;
    socket = null;
    connecting = null;
    buffer = '';
    if (active !== null) active.destroy();
    rejectPending(error);
  }

  function settleReject(id: number, error: unknown): void {
    const entry = pending.get(id);
    if (entry === undefined) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    entry.reject(error);
  }

  function handleResponseLine(rawLine: string): void {
    const text = rawLine.trim();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      abortConnection(protocolFailure('invalid-json', 'staff proxy RPC response is not JSON'));
      return;
    }
    if (!isObject(parsed) || parsed.schema !== STAFF_PROXY_RPC_SCHEMA) {
      abortConnection(protocolFailure('response-schema', 'staff proxy RPC response schema mismatch'));
      return;
    }
    const id = parsed.id;
    const entry = typeof id === 'number' && Number.isInteger(id) ? pending.get(id) : undefined;
    if (entry === undefined) {
      abortConnection(protocolFailure('response-id', 'staff proxy RPC response id is unknown'));
      return;
    }
    if (parsed.ok === true) {
      pending.delete(id as number);
      clearTimeout(entry.timer);
      entry.resolve(parsed.result);
      return;
    }
    if (parsed.ok !== false) {
      abortConnection(protocolFailure('response-ok', 'staff proxy RPC response is malformed'));
      return;
    }
    const error = remoteError(parsed.error);
    if (error === null) {
      abortConnection(protocolFailure('response-error', 'staff proxy RPC error payload is malformed'));
      return;
    }
    pending.delete(id as number);
    clearTimeout(entry.timer);
    entry.reject(error);
  }

  function onData(chunk: string): void {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline === -1) {
        if (Buffer.byteLength(buffer, 'utf8') > config.maxResponseBytes) {
          abortConnection(protocolFailure('response-too-large',
            `staff proxy RPC response exceeds ${config.maxResponseBytes} bytes`));
        }
        return;
      }
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (Buffer.byteLength(line, 'utf8') > config.maxResponseBytes) {
        abortConnection(protocolFailure('response-too-large',
          `staff proxy RPC response exceeds ${config.maxResponseBytes} bytes`));
        return;
      }
      handleResponseLine(line);
      if (socket === null) return;
    }
  }

  function connectSocket(): Promise<Socket> {
    if (connecting !== null) return connecting;
    const attempt = new Promise<Socket>((resolve, reject) => {
      let sock: Socket;
      try {
        sock = config.connect({ host: config.host, port: config.port });
      } catch {
        reject(transportFailure('staff proxy RPC connection failed', {
          host: config.host, port: config.port, cause: 'dial-error',
        }));
        return;
      }
      let settled = false;
      const fail = (reason: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(transportFailure('staff proxy RPC connection failed', {
          host: config.host, port: config.port, cause: reason,
        }));
      };
      const timer = setTimeout(() => {
        fail('timeout');
        sock.destroy();
      }, config.connectTimeoutMs);
      sock.setEncoding('utf8');
      sock.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket = sock;
        resolve(sock);
      });
      sock.on('data', (chunk: string) => { onData(chunk); });
      sock.on('error', () => { fail('socket-error'); });
      sock.on('close', () => {
        fail('closed');
        if (socket === sock) {
          socket = null;
          connecting = null;
          buffer = '';
          rejectPending(transportFailure('staff proxy RPC connection closed'));
        }
      });
    });
    connecting = attempt;
    attempt.catch(() => {
      if (connecting === attempt) connecting = null;
    });
    return attempt;
  }

  async function sendRequest(id: number, method: string, params: unknown): Promise<void> {
    let line: string;
    try {
      line = `${JSON.stringify({ schema: STAFF_PROXY_RPC_SCHEMA, id, method, params })}\n`;
    } catch {
      settleReject(id, inputError('staff proxy RPC request is not JSON-serializable'));
      return;
    }
    let target: Socket;
    try {
      target = socket ?? await connectSocket();
    } catch (err) {
      settleReject(id, err);
      return;
    }
    target.write(line);
  }

  function request(method: string, params: unknown): Promise<unknown> {
    if (closed) return Promise.reject(transportFailure('staff proxy RPC client is closed'));
    return new Promise<unknown>((resolve, reject) => {
      const id = nextId;
      nextId += 1;
      const timer = setTimeout(() => {
        abortConnection(transportFailure('staff proxy RPC request timed out', {
          method, timeoutMs: config.requestTimeoutMs,
        }));
      }, config.requestTimeoutMs);
      pending.set(id, { timer, resolve, reject });
      void sendRequest(id, method, params);
    });
  }

  function close(): void {
    closed = true;
    const active = socket;
    socket = null;
    connecting = null;
    buffer = '';
    if (active !== null) active.destroy();
    rejectPending(transportFailure('staff proxy RPC client is closed'));
  }

  const client: StaffProxyRpcClient = {
    schema: STAFF_PROXY_RPC_SCHEMA as 'operon.apiskill.staff-proxy.rpc/v1',
    open: (input) => request('open', input) as Promise<Readonly<Record<string, unknown>>>,
    submitCredential: (input) => request('submitCredential', input) as Promise<Readonly<Record<string, unknown>>>,
    call: (input) => request('call', input) as Promise<Readonly<Record<string, unknown>>>,
    audit: () => request('audit', {}) as Promise<ReadonlyArray<Readonly<Record<string, unknown>>>>,
    auditJsonl: () => request('auditJsonl', {}) as Promise<string>,
    credentialAudit: () => request('credentialAudit', {}) as Promise<ReadonlyArray<Readonly<Record<string, unknown>>>>,
    metrics: () => request('metrics', {}) as Promise<StaffProxyMetrics>,
    close,
  };
  return deepFreeze(client);
}
