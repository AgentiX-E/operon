// Minimal node:http adapter around the node storage port.
//
// The storage port is async and transport-free. This adapter exposes the
// journal over JSON request bodies: `GET /node/position` reports the position
// report and `POST /node/append` appends through the nine-method port with the
// same defaults as the job driver (epoch 0, no expected position). Request
// bodies are bounded; malformed JSON, oversize bodies and unknown routes are
// named refusals. When `tls` material is supplied it listens over node:https;
// a `ca` in that material turns the listener into mutual TLS (client
// certificates required and verified against the CA).

import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { STORAGE_ERRORS } from '@agentix-e/operon-specs';
import type { Position, StorageIdempotency, StoragePort, StorageRequest } from '@agentix-e/operon-specs';
import { NODE_ERRORS, NodeError } from './errors.js';
import type { NodeHttpServer, NodeTlsMaterial } from './types.js';

export const NODE_HTTP_DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 0,
  maxBodyBytes: 1048576,
});

export const NODE_HTTP_ROUTES = Object.freeze(['GET /node/position', 'POST /node/append']);

type ServerStorage = Pick<StoragePort, 'position' | 'append'>;

interface TlsInput {
  readonly key?: unknown;
  readonly cert?: unknown;
  readonly ca?: unknown;
}

interface NodeServerOptions {
  readonly storage?: ServerStorage;
  readonly host?: string;
  readonly port?: number;
  readonly tls?: TlsInput | null;
  readonly maxBodyBytes?: number;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isPem = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;
const isStorage = (value: unknown): value is ServerStorage =>
  isObject(value) && typeof value.position === 'function' && typeof value.append === 'function';
const configError = (message: string): NodeError => new NodeError(NODE_ERRORS.CONFIG, message);

const STATUS: Readonly<Record<string, number>> = Object.freeze({
  [NODE_ERRORS.REQUEST_INVALID]: 400,
  [NODE_ERRORS.JOB_INVALID]: 400,
  [STORAGE_ERRORS.SCHEMA]: 400,
  [STORAGE_ERRORS.NOT_FOUND]: 404,
  [STORAGE_ERRORS.POSITION_CONFLICT]: 409,
  [STORAGE_ERRORS.IDEMPOTENCY_CONFLICT]: 409,
  [STORAGE_ERRORS.EPOCH_FENCED]: 409,
  [STORAGE_ERRORS.READ_ONLY]: 409,
  [STORAGE_ERRORS.UNSUPPORTED]: 409,
});

function tlsMaterial(tls: unknown): NodeTlsMaterial | null {
  if (tls === null) return null;
  if (!isObject(tls)) throw configError('tls must be an object with key and cert');
  const { key, cert, ca } = tls;
  if (!isPem(key) || !isPem(cert)) {
    throw configError('tls key and cert must be non-empty PEM strings');
  }
  if (ca !== undefined && ca !== null && !isPem(ca)) {
    throw configError('tls ca must be a non-empty PEM string or null');
  }
  return Object.freeze({ key, cert, ca: ca ?? null });
}

async function readBody(req: IncomingMessage, maxBodyBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > maxBodyBytes) {
      throw new NodeError(NODE_ERRORS.REQUEST_INVALID, 'request body exceeds the byte limit', { maxBodyBytes });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function refuse(res: ServerResponse, status: number, code: string, message: string): void {
  send(res, status, { ok: false, code, message });
}

export function createNodeServer({
  storage, host = NODE_HTTP_DEFAULTS.host, port = NODE_HTTP_DEFAULTS.port, tls = null,
  maxBodyBytes = NODE_HTTP_DEFAULTS.maxBodyBytes,
}: NodeServerOptions = {}): NodeHttpServer {
  if (!isStorage(storage)) {
    throw new TypeError('node server requires a storage with position() and append()');
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw configError('maxBodyBytes must be a positive integer');
  }
  const secure = tlsMaterial(tls);
  const listener = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const path = req.url!.split('?')[0];
      if (path === '/node/position') {
        if (req.method !== 'GET') {
          refuse(res, 405, NODE_ERRORS.METHOD_NOT_ALLOWED, 'position only accepts GET');
          return;
        }
        send(res, 200, { ok: true, storage: await storage.position() });
        return;
      }
      if (path === '/node/append') {
        if (req.method !== 'POST') {
          refuse(res, 405, NODE_ERRORS.METHOD_NOT_ALLOWED, 'append only accepts POST');
          return;
        }
        const raw = await readBody(req, maxBodyBytes);
        if (raw.length === 0) {
          refuse(res, 400, NODE_ERRORS.REQUEST_INVALID, 'append needs a JSON object body');
          return;
        }
        let body: unknown;
        try {
          body = JSON.parse(raw);
        } catch {
          refuse(res, 400, NODE_ERRORS.REQUEST_INVALID, 'append body is not valid JSON');
          return;
        }
        if (!isObject(body)) {
          refuse(res, 400, NODE_ERRORS.REQUEST_INVALID, 'append body must be a JSON object');
          return;
        }
        const request: StorageRequest<unknown> = {
          epoch: (body.epoch ?? 0) as number,
          expectedPosition: (body.expectedPosition === undefined ? null : body.expectedPosition) as Position | null,
          body: body.body,
        };
        if (body.idempotency !== undefined) request.idempotency = body.idempotency as StorageIdempotency;
        send(res, 200, { ok: true, receipt: await storage.append(request) });
        return;
      }
      refuse(res, 404, NODE_ERRORS.ROUTE_UNKNOWN, `unknown route ${req.method} ${path}`);
    } catch (err) {
      const details = err as { code?: unknown; message?: unknown } | null | undefined;
      const code = typeof details?.code === 'string' ? details.code : NODE_ERRORS.INTERNAL;
      const message = typeof details?.message === 'string' ? details.message : 'internal error';
      refuse(res, STATUS[code] ?? 500, code, message);
    }
  };

  const server = secure === null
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
        const address = server.address() as AddressInfo;
        resolve({ host, port: address.port, url: `${protocol}://${host}:${address.port}` });
      });
    }),
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
    }),
    closeNow: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
