// node:http adapter around a HITL task hub.
//
// Five routes, one task object: list, read, answer, cancel and the event
// stream. Every refusal is a JSON body `{ code, message }` whose status follows
// the protocol table (404 unknown task or route, 409 revision conflict, replay
// conflict or closed task, 410 expired, 400 malformed answer, 413 oversized
// body). The SSE stream frames each event as `id`, `event`, `data`, replays
// strictly after the cursor in `Last-Event-ID` (WHATWG HTML §9.2.4) or the
// `lastEventId` query parameter, and ends once the task leaves `open`.

import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { HitlEvent, HitlTask } from '../types.js';
import { API_SKILL_ERRORS, ApiSkillError, inputError, isObject } from './internal.js';

export const HITL_SERVER_DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 0,
  maxBodyBytes: 65536,
  streamHighWaterMark: 16384,
  maxStreamPendingEvents: 64,
  maxStreamPendingBytes: 1048576,
});

const STATUS_FOR_CODE: Readonly<Record<string, number>> = Object.freeze({
  [API_SKILL_ERRORS.HITL_TASK_UNKNOWN]: 404,
  [API_SKILL_ERRORS.HITL_ROUTE_NOT_FOUND]: 404,
  [API_SKILL_ERRORS.HITL_ANSWER_INVALID]: 400,
  [API_SKILL_ERRORS.HITL_CLOSED]: 409,
  [API_SKILL_ERRORS.HITL_REVISION_CONFLICT]: 409,
  [API_SKILL_ERRORS.HITL_ANSWER_CONFLICT]: 409,
  [API_SKILL_ERRORS.HITL_EXPIRED]: 410,
});

type HubRefusal = { ok: false; code: string; message: string; details?: Record<string, unknown> };

type HubAnswerResult = HubRefusal | { ok: true; duplicate: boolean; task: HitlTask };

type HubCancelResult = HubRefusal | { ok: true; task: HitlTask };

type HubEventsResult = HubRefusal | { ok: true; task: HitlTask; events: HitlEvent[] };

interface HitlHubSurface {
  open(task: unknown): HitlTask;
  get(taskId: string): HitlTask | null;
  list(query: { status?: string; kind?: string }): HitlTask[];
  answer(taskId: string, answer: unknown): HubAnswerResult;
  cancel(taskId: string, body: unknown): HubCancelResult;
  events(taskId: string, options: { after: number }): HubEventsResult;
  subscribe(taskId: string, listener: (event: HitlEvent) => void): () => void;
}

interface PendingFrame {
  text: string;
  bytes: number;
}

interface StreamState {
  res: ServerResponse;
  pending: PendingFrame[];
  pendingBytes: number;
  draining: boolean;
  ending: boolean;
  closed: boolean;
  unsubscribe: (() => void) | null;
}

/** Encode one stored event as an SSE frame (`id`, `event`, `data`). */
export function encodeHitlEvent(event: { id: number; type: string }): string {
  return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function positiveInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw inputError(`${label} must be a positive integer`);
  }
  return value;
}

function parseJsonBody(raw: string): { ok: true; body: unknown } | { ok: false } {
  if (raw.trim() === '') return { ok: true, body: {} };
  try {
    return { ok: true, body: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

// Reads a request body up to `maxBodyBytes`. An oversized body is drained
// rather than destroyed so the client still receives the 413 refusal; an
// aborted stream rejects with the transport error.
function readBody(req: IncomingMessage, maxBodyBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > maxBodyBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(inputError('request body exceeds maxBodyBytes', { httpStatus: 413 }));
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

/**
 * Serve a HITL hub over HTTP and SSE. Options: `hub` (required),
 * `host?`, `port?`, `maxBodyBytes?`, `streamHighWaterMark?`,
 * `maxStreamPendingEvents?`, `maxStreamPendingBytes?`. A slow SSE reader is
 * bounded to one socket write plus a pending queue; past the queue the stream
 * is dropped and the client resumes from its durable cursor.
 */
export function createHitlHttpServer(options: unknown = {}) {
  if (!isObject(options)) throw inputError('createHitlHttpServer needs an options object');
  const methods = ['open', 'get', 'list', 'answer', 'cancel', 'events', 'subscribe'];
  const isHub = (value: unknown): value is HitlHubSurface => {
    if (!isObject(value)) return false;
    return methods.every((name) => typeof value[name] === 'function');
  };
  const hubCandidate = options.hub;
  if (!isHub(hubCandidate)) {
    throw inputError('createHitlHttpServer needs a HITL hub');
  }
  const hub = hubCandidate;
  const rawHost = options.host === undefined ? HITL_SERVER_DEFAULTS.host : options.host;
  if (typeof rawHost !== 'string' || rawHost.trim() === '') throw inputError('host must be a non-empty string');
  const host = rawHost;
  const rawPort = options.port === undefined ? HITL_SERVER_DEFAULTS.port : options.port;
  if (typeof rawPort !== 'number' || !Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
    throw inputError('port must be an integer between 0 and 65535');
  }
  const port = rawPort;
  const maxBodyBytes = options.maxBodyBytes === undefined
    ? HITL_SERVER_DEFAULTS.maxBodyBytes : positiveInt(options.maxBodyBytes, 'maxBodyBytes');
  const streamHighWaterMark = options.streamHighWaterMark === undefined
    ? HITL_SERVER_DEFAULTS.streamHighWaterMark : positiveInt(options.streamHighWaterMark, 'streamHighWaterMark');
  const maxStreamPendingEvents = options.maxStreamPendingEvents === undefined
    ? HITL_SERVER_DEFAULTS.maxStreamPendingEvents
    : positiveInt(options.maxStreamPendingEvents, 'maxStreamPendingEvents');
  const maxStreamPendingBytes = options.maxStreamPendingBytes === undefined
    ? HITL_SERVER_DEFAULTS.maxStreamPendingBytes
    : positiveInt(options.maxStreamPendingBytes, 'maxStreamPendingBytes');

  const streams = new Set<StreamState>();

  const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const routeError = (req: IncomingMessage, pathname: string): { code: string; message: string } => ({
    code: API_SKILL_ERRORS.HITL_ROUTE_NOT_FOUND,
    message: `${req.method} ${pathname}`,
  });
  const sendRefusal = (res: ServerResponse, outcome: HubRefusal): void => {
    sendJson(res, STATUS_FOR_CODE[outcome.code]!, {
      code: outcome.code,
      message: outcome.message,
      ...(outcome.details === undefined ? {} : { details: outcome.details }),
    });
  };

  function streamEvents(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    taskId: string,
  ): void {
    const rawCursor = req.headers['last-event-id'] ?? url.searchParams.get('lastEventId');
    let after = 0;
    if (rawCursor !== null) {
      const cursorText = String(rawCursor);
      if (!/^\d+$/.test(cursorText)) {
        sendJson(res, 400, {
          code: API_SKILL_ERRORS.HITL_ANSWER_INVALID,
          message: 'event cursor must be a non-negative integer',
        });
        return;
      }
      after = Number(cursorText);
    }
    const replay = hub.events(taskId, { after });
    if (!replay.ok) {
      sendRefusal(res, replay);
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    const stream: StreamState = {
      res,
      pending: [],
      pendingBytes: 0,
      draining: false,
      ending: false,
      closed: false,
      unsubscribe: null,
    };
    const cleanup = (): void => {
      if (stream.closed) return;
      stream.closed = true;
      streams.delete(stream);
      stream.pending.length = 0;
      stream.pendingBytes = 0;
      if (stream.unsubscribe !== null) stream.unsubscribe();
    };
    const finish = (): void => {
      cleanup();
      res.end();
    };
    const stop = (): void => {
      cleanup();
      res.destroy();
    };
    const flush = (): void => {
      while (!stream.closed && !stream.draining && stream.pending.length > 0) {
        const frame = stream.pending.shift()!;
        stream.pendingBytes -= frame.bytes;
        if (!res.write(frame.text)) stream.draining = true;
      }
      if (!stream.closed && !stream.draining && stream.ending) finish();
    };
    const writeFrame = (event: HitlEvent): void => {
      if (stream.closed) return;
      const text = encodeHitlEvent(event);
      if (stream.draining || stream.pending.length > 0) {
        const bytes = Buffer.byteLength(text);
        if (stream.pending.length >= maxStreamPendingEvents
          || stream.pendingBytes + bytes > maxStreamPendingBytes) {
          stop();
          return;
        }
        stream.pending.push({ text, bytes });
        stream.pendingBytes += bytes;
        return;
      }
      if (!res.write(text)) stream.draining = true;
    };
    res.on('drain', () => {
      stream.draining = false;
      flush();
    });
    for (const event of replay.events) writeFrame(event);
    if (replay.task.status !== 'open') {
      stream.ending = true;
      flush();
      return;
    }
    if (stream.closed) return;
    stream.unsubscribe = hub.subscribe(taskId, (event: HitlEvent) => {
      writeFrame(event);
      if (event.type === 'RUN_FINISHED') {
        stream.ending = true;
        flush();
      }
    });
    streams.add(stream);
    req.on('close', () => {
      cleanup();
      res.end();
    });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(String(req.url), 'http://localhost');
      let parts: string[] | null = null;
      try {
        parts = url.pathname.split('/').filter((part) => part.length > 0).map((part) => decodeURIComponent(part));
      } catch {
        parts = null;
      }
      if (parts === null || parts[0] !== 'hitl' || parts[1] !== 'tasks') {
        sendJson(res, 404, routeError(req, url.pathname));
        return;
      }
      const method = req.method;
      const rest = parts.slice(2);

      if (rest.length === 0) {
        if (method !== 'GET') {
          sendJson(res, 404, routeError(req, url.pathname));
          return;
        }
        const query: { status?: string; kind?: string } = {};
        const status = url.searchParams.get('status');
        const kind = url.searchParams.get('kind');
        if (status !== null) query.status = status;
        if (kind !== null) query.kind = kind;
        sendJson(res, 200, { tasks: hub.list(query) });
        return;
      }

      const taskId = rest[0]!;
      if (rest.length === 1) {
        if (method !== 'GET') {
          sendJson(res, 404, routeError(req, url.pathname));
          return;
        }
        const task = hub.get(taskId);
        if (task === null) {
          sendJson(res, 404, {
            code: API_SKILL_ERRORS.HITL_TASK_UNKNOWN,
            message: `no HITL task ${taskId}`,
          });
          return;
        }
        sendJson(res, 200, { task });
        return;
      }

      if (rest.length === 2 && rest[1] === 'events' && method === 'GET') {
        streamEvents(req, res, url, taskId);
        return;
      }

      if (rest.length === 2 && rest[1] === 'answers' && method === 'POST') {
        const parsed = parseJsonBody(await readBody(req, maxBodyBytes));
        if (!parsed.ok) {
          sendJson(res, 400, {
            code: API_SKILL_ERRORS.HITL_ANSWER_INVALID,
            message: 'request body is not valid JSON',
          });
          return;
        }
        const outcome = hub.answer(taskId, parsed.body);
        if (!outcome.ok) {
          sendRefusal(res, outcome);
          return;
        }
        sendJson(res, outcome.duplicate ? 200 : 201, {
          accepted: true,
          duplicate: outcome.duplicate,
          task: outcome.task,
        });
        return;
      }

      if (rest.length === 2 && rest[1] === 'cancel' && method === 'POST') {
        const parsed = parseJsonBody(await readBody(req, maxBodyBytes));
        if (!parsed.ok) {
          sendJson(res, 400, {
            code: API_SKILL_ERRORS.HITL_ANSWER_INVALID,
            message: 'request body is not valid JSON',
          });
          return;
        }
        const outcome = hub.cancel(taskId, parsed.body);
        if (!outcome.ok) {
          sendRefusal(res, outcome);
          return;
        }
        sendJson(res, 200, { task: outcome.task });
        return;
      }

      sendJson(res, 404, routeError(req, url.pathname));
    } catch (err) {
      if (err instanceof ApiSkillError) {
        const httpStatus = err.details.httpStatus;
        sendJson(res, httpStatus === undefined ? 400 : httpStatus as number, {
          code: err.code,
          message: err.message,
        });
        return;
      }
      sendJson(res, 500, {
        code: API_SKILL_ERRORS.HITL_INTERNAL,
        message: 'HITL server internal error',
      });
    }
  }

  const server = createServer({ highWaterMark: streamHighWaterMark }, (req, res) => {
    handle(req, res);
  });

  return {
    server,
    listen: (): Promise<{ host: string; port: number; url: string }> => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const address = server.address() as AddressInfo;
        resolve({ host, port: address.port, url: `http://${host}:${address.port}` });
      });
    }),
    close: (): Promise<void> => new Promise((resolve) => {
      for (const stream of streams) {
        if (stream.unsubscribe !== null) stream.unsubscribe();
        stream.res.end();
      }
      streams.clear();
      server.closeIdleConnections();
      server.close(() => resolve());
    }),
    closeNow: (): Promise<void> => new Promise((resolve) => {
      for (const stream of streams) {
        if (stream.unsubscribe !== null) stream.unsubscribe();
      }
      streams.clear();
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
