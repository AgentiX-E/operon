// A minimal node:http adapter around the pure gateway router.
//
// The gateway itself returns `{ status, body, headers? }` and never touches a
// socket, so the routing table, the refusals and the digests are testable
// without a listener. This adapter exists for the process entry: it parses the
// path, reads a bounded JSON body (1 MiB by default; an oversize body is
// refused with E_GATEWAY_ACTION_INPUT before any route runs), encodes the
// stream as SSE frames whose `id` is the event sequence, and writes the response. When `tls` material is supplied it
// listens over node:https; a `ca` in that material turns the listener into
// mutual TLS (client certificates required and verified against the CA).

import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Server as HttpsServer } from 'node:https';
import {
  OBSERVABILITY_STREAM_HEARTBEAT_MS, OBSERVABILITY_STREAM_RETRY_MS, OBSERVABILITY_STREAM_SCHEMA,
  corsDecision, normalizeCorsPolicy,
} from '@agentix-e/operon-specs';
import type { CorsPolicy } from '@agentix-e/operon-specs';
import { ACTION_ERRORS } from './actions.js';
import { STREAM_ERRORS } from './stream.js';
import type { GatewayLiveStream, GatewayRequest, GatewayResponse, StreamSnapshot } from './stream.js';
import type { ObservabilityStreamUpdate } from './observability.js';
import type { BusEvent } from './bus.js';

export const GATEWAY_HTTP_DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 0,
  maxBodyBytes: 1048576,
  streamHeartbeatMs: OBSERVABILITY_STREAM_HEARTBEAT_MS,
  maxStreamBacklogBytes: 1048576,
});

export interface BoundAddress {
  host: string;
  port: number;
  url: string;
}

export interface FrameInput {
  id?: number | string | undefined;
  event: string;
  data: unknown;
  retry?: number | undefined;
}

export interface EncodableStream {
  mode: 'snapshot' | 'resume';
  sessionId?: string;
  reason?: string;
  snapshot?: StreamSnapshot;
  events: BusEvent[];
  asOfLsn?: number;
}

export interface GatewayLike {
  handle(input?: GatewayRequest): GatewayResponse;
  /** Async dispatch for routes that await a host port (the agent delegate route). */
  handleAsync?(input?: GatewayRequest): Promise<GatewayResponse>;
  /** Optional host commit barrier awaited before a POST is answered. */
  settle?(): Promise<void> | void;
}

export interface GatewayServerOptions {
  gateway?: unknown;
  host?: string;
  port?: number;
  tls?: unknown;
  maxBodyBytes?: unknown;
  streamHeartbeatMs?: unknown;
  maxStreamBacklogBytes?: unknown;
  /** Opt-in cross-origin read policy; absent means no CORS header at all. */
  cors?: unknown;
}

export interface GatewayServer {
  server: HttpServer | HttpsServer;
  listen(): Promise<BoundAddress>;
  close(): Promise<void>;
  closeNow(): Promise<void>;
}

export interface LoadedTls {
  key: string;
  cert: string;
  ca: string | null;
}

const failConfig = (message: string): Error & { code: string } => Object.assign(new Error(message), { code: STREAM_ERRORS.CONFIG });
const isPem = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const MAX_STREAM_HEARTBEAT_MS = 3600000;
const MAX_STREAM_BACKLOG_BYTES = 1073741824;

function boundedInteger(value: unknown, name: string, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw failConfig(`${name} must be an integer in [1, ${max}]`);
  }
  return value;
}

function tlsMaterial(tls: unknown): LoadedTls | null {
  if (tls === null) return null;
  if (typeof tls !== 'object' || Array.isArray(tls)) {
    throw failConfig('tls must be an object with key and cert');
  }
  const candidate = tls as { key?: unknown; cert?: unknown; ca?: unknown };
  const key = candidate.key;
  const cert = candidate.cert;
  if (!isPem(key) || !isPem(cert)) {
    throw failConfig('tls key and cert must be non-empty PEM strings');
  }
  const ca = candidate.ca;
  if (ca !== undefined && ca !== null && !isPem(ca)) {
    throw failConfig('tls ca must be a non-empty PEM string or null');
  }
  return Object.freeze({ key, cert, ca: ca ?? null });
}

/** Encode one SSE frame. `id` is present only when the frame belongs to the log. */
export function encodeFrame({ id, event, data, retry }: FrameInput): string {
  const lines: string[] = [];
  if (retry !== undefined) lines.push(`retry: ${retry}`);
  if (id !== undefined) lines.push(`id: ${id}`);
  lines.push(`event: ${event}`);
  lines.push(`data: ${JSON.stringify(data)}`);
  return `${lines.join('\n')}\n\n`;
}

/** Encode a resolved stream body as a finite SSE payload. */
export function encodeStream(stream: EncodableStream): string {
  if (stream.mode === 'snapshot') {
    const snapshot = stream.snapshot as StreamSnapshot;
    const snapshotFrame = encodeFrame({
      id: snapshot.lsn > 0 ? snapshot.lsn : undefined,
      event: 'state_snapshot',
      data: snapshot,
    });
    const end = encodeFrame({ event: 'end', data: { asOfLsn: snapshot.lsn } });
    return `${snapshotFrame}${end}`;
  }
  const frames = stream.events.map((event) => encodeFrame({
    id: event.seq,
    event: event.type === 'ViewUpdated' ? 'state_delta' : event.type,
    data: event,
  }));
  const lastEvent = stream.events[stream.events.length - 1];
  const declared = stream.asOfLsn;
  const asOfLsn = Number.isInteger(declared)
    ? declared as number
    : (lastEvent ? lastEvent.seq : 0);
  const end = encodeFrame({ event: 'end', data: { asOfLsn } });
  return `${frames.join('')}${end}`;
}

/** Encode one audit-stream update as an SSE frame. */
export function encodeStreamUpdate(update: ObservabilityStreamUpdate): string {
  return encodeFrame({
    ...(update.id === undefined ? {} : { id: update.id }),
    event: update.event,
    data: update.data,
  });
}

const STREAM_END_FRAME = encodeFrame({ event: 'end', data: { schema: OBSERVABILITY_STREAM_SCHEMA } });

/**
 * Collect the URL query into a plain record: one string per key, or an array
 * for a repeated key (which the closed query normaliser then refuses). Built
 * through a Map and `Object.fromEntries` so a reserved name such as
 * `__proto__` becomes an own data property instead of touching a prototype.
 */
function queryOf(params: URLSearchParams): Record<string, string | string[]> | undefined {
  if (params.size === 0) return undefined;
  const merged = new Map<string, string | string[]>();
  for (const [key, value] of params) {
    const previous = merged.get(key);
    if (previous === undefined) merged.set(key, value);
    else if (Array.isArray(previous)) previous.push(value);
    else merged.set(key, [previous, value]);
  }
  return Object.fromEntries(merged);
}

async function readBody(req: AsyncIterable<Buffer>, maxBodyBytes: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBodyBytes) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const headerString = (value: string | string[] | undefined): string | undefined => (
  typeof value === 'string' ? value : Array.isArray(value) ? value.join(', ') : undefined
);

export function createGatewayServer(input: GatewayServerOptions = {}): GatewayServer {
  const {
    gateway,
    host = GATEWAY_HTTP_DEFAULTS.host,
    port = GATEWAY_HTTP_DEFAULTS.port,
    tls = null,
    maxBodyBytes = GATEWAY_HTTP_DEFAULTS.maxBodyBytes,
    streamHeartbeatMs = GATEWAY_HTTP_DEFAULTS.streamHeartbeatMs,
    maxStreamBacklogBytes = GATEWAY_HTTP_DEFAULTS.maxStreamBacklogBytes,
    cors,
  } = input;
  if (!gateway || typeof gateway !== 'object' || typeof (gateway as GatewayLike).handle !== 'function') {
    throw new TypeError('gateway server requires a gateway with handle()');
  }
  if (typeof maxBodyBytes !== 'number' || !Number.isInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw failConfig('maxBodyBytes must be a positive integer');
  }
  const corsPolicy: CorsPolicy | null = normalizeCorsPolicy(cors);
  const heartbeatMs = boundedInteger(streamHeartbeatMs, 'streamHeartbeatMs', MAX_STREAM_HEARTBEAT_MS);
  const maxBacklogBytes = boundedInteger(maxStreamBacklogBytes, 'maxStreamBacklogBytes', MAX_STREAM_BACKLOG_BYTES);
  const handleGateway = gateway as GatewayLike;
  const secure = tlsMaterial(tls);
  const activeStreams = new Set<{ shutdown(): void }>();

  const pumpStream = async (live: GatewayLiveStream, res: ServerResponse): Promise<void> => {
    let settlePromise!: (reason: 'shutdown' | 'closed') => void;
    const stopping = new Promise<'shutdown' | 'closed'>((resolve) => { settlePromise = resolve; });
    let closed = false;
    const active = { shutdown: () => settlePromise('shutdown') };
    const onClose = (): void => {
      closed = true;
      settlePromise('closed');
    };
    res.on('close', onClose);
    activeStreams.add(active);
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(`retry: ${OBSERVABILITY_STREAM_RETRY_MS}\n\n`);
    const heartbeat = setInterval(() => { res.write(': keepalive\n\n'); }, heartbeatMs);
    try {
      const frames = live.frames()[Symbol.asyncIterator]();
      for (;;) {
        const next = await Promise.race([
          frames.next().then((result) => ({ kind: 'next' as const, result })),
          stopping.then((reason) => ({ kind: reason })),
        ]);
        if (next.kind !== 'next') {
          if (next.kind === 'shutdown') res.write(STREAM_END_FRAME);
          break;
        }
        if (next.result.done === true) {
          res.write(STREAM_END_FRAME);
          break;
        }
        res.write(encodeStreamUpdate(next.result.value));
        if (res.writableLength > maxBacklogBytes) break;
      }
    } catch {
      // A port that breaks its contract ends the connection; the client
      // resumes from its cursor instead of receiving a fabricated frame.
    } finally {
      clearInterval(heartbeat);
      res.off('close', onClose);
      activeStreams.delete(active);
      try { live.close(); } catch { /* close is best-effort on a failing port */ }
      if (!closed) res.end();
    }
  };
  const listener = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      // The cross-origin decision comes before routing: a preflight is
      // answered without a body and without touching the router, and a
      // refused preflight never reaches a route.
      const cors = corsDecision(corsPolicy, {
        method: req.method ?? 'GET',
        origin: headerString(req.headers.origin),
        requestMethod: headerString(req.headers['access-control-request-method']),
        requestHeaders: headerString(req.headers['access-control-request-headers']),
      });
      if (cors.kind === 'refuse') {
        res.writeHead(cors.status, { 'content-type': 'application/json', ...cors.headers });
        res.end(JSON.stringify({ code: cors.code, detail: cors.message }));
        return;
      }
      if (cors.kind === 'preflight') {
        res.writeHead(cors.status, cors.headers);
        res.end();
        return;
      }
      if (cors.kind === 'cors') {
        for (const [name, value] of Object.entries(cors.headers)) res.setHeader(name, value);
      }
      const url = new URL(req.url as string, 'http://localhost');
      const path = url.pathname;
      const query = queryOf(url.searchParams);
      let body: unknown = null;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const raw = await readBody(req as AsyncIterable<Buffer>, maxBodyBytes);
        if (raw === null) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: ACTION_ERRORS.INPUT, detail: 'request body exceeds the byte limit' }));
          return;
        }
        if (raw.length > 0) {
          try { body = JSON.parse(raw); } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: ACTION_ERRORS.INPUT, detail: 'body is not valid JSON' }));
            return;
          }
        }
      }
      const request: GatewayRequest = {
        method: req.method, path, headers: req.headers as Record<string, string | undefined>, body,
      };
      if (query !== undefined) request.query = query;
      const result = typeof handleGateway.handleAsync === 'function'
        ? await handleGateway.handleAsync(request)
        : handleGateway.handle(request);
      // A POST may have queued an append on the host's storage port; the
      // response is written only after the host's commit barrier settles. A
      // failed commit throws and becomes the 500 below, never a silent 2xx.
      if (req.method === 'POST' && typeof handleGateway.settle === 'function') {
        await handleGateway.settle();
      }
      if (result.live !== undefined) {
        await pumpStream(result.live, res);
        return;
      }
      if (result.headers && result.headers['content-type'] === 'text/event-stream') {
        res.writeHead(result.status, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.end(encodeStream(result.body as unknown as EncodableStream));
        return;
      }
      res.writeHead(result.status, { ...result.headers, 'content-type': 'application/json' });
      res.end(JSON.stringify(result.body));
    } catch {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: STREAM_ERRORS.INTERNAL }));
    }
  };

  const server: HttpServer | HttpsServer = secure === null
    ? createHttpServer(listener)
    : createHttpsServer({
      key: secure.key,
      cert: secure.cert,
      ...(secure.ca === null ? {} : { ca: secure.ca, requestCert: true, rejectUnauthorized: true }),
    }, listener);
  const protocol = secure === null ? 'http' : 'https';

  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const address = server.address() as { port: number };
        resolve({ host, port: address.port, url: `${protocol}://${host}:${address.port}` });
      });
    }),
    close: () => new Promise((resolve) => {
      for (const stream of activeStreams) stream.shutdown();
      server.close(() => resolve());
    }),
    closeNow: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
