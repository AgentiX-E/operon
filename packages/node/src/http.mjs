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
import { createServer as createHttpsServer } from 'node:https';
import { STORAGE_ERRORS } from '@agentix-e/operon-specs';
import { NODE_ERRORS, NodeError } from './errors.mjs';

export const NODE_HTTP_DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 0,
  maxBodyBytes: 1048576,
});

export const NODE_HTTP_ROUTES = Object.freeze(['GET /node/position', 'POST /node/append']);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPem = (value) => typeof value === 'string' && value.trim().length > 0;
const configError = (message) => new NodeError(NODE_ERRORS.CONFIG, message);

const STATUS = Object.freeze({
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

function tlsMaterial(tls) {
  if (tls === null) return null;
  if (!isObject(tls)) throw configError('tls must be an object with key and cert');
  if (!isPem(tls.key) || !isPem(tls.cert)) {
    throw configError('tls key and cert must be non-empty PEM strings');
  }
  if (tls.ca !== undefined && tls.ca !== null && !isPem(tls.ca)) {
    throw configError('tls ca must be a non-empty PEM string or null');
  }
  return Object.freeze({ key: tls.key, cert: tls.cert, ca: tls.ca ?? null });
}

async function readBody(req, maxBodyBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      throw new NodeError(NODE_ERRORS.REQUEST_INVALID, 'request body exceeds the byte limit', { maxBodyBytes });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function send(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function refuse(res, status, code, message) {
  send(res, status, { ok: false, code, message });
}

export function createNodeServer({
  storage, host = NODE_HTTP_DEFAULTS.host, port = NODE_HTTP_DEFAULTS.port, tls = null,
  maxBodyBytes = NODE_HTTP_DEFAULTS.maxBodyBytes,
} = {}) {
  if (!isObject(storage) || typeof storage.position !== 'function' || typeof storage.append !== 'function') {
    throw new TypeError('node server requires a storage with position() and append()');
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw configError('maxBodyBytes must be a positive integer');
  }
  const secure = tlsMaterial(tls);
  const listener = async (req, res) => {
    try {
      const path = req.url.split('?')[0];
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
        let body;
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
        const request = {
          epoch: body.epoch ?? 0,
          expectedPosition: body.expectedPosition === undefined ? null : body.expectedPosition,
          body: body.body,
        };
        if (body.idempotency !== undefined) request.idempotency = body.idempotency;
        send(res, 200, { ok: true, receipt: await storage.append(request) });
        return;
      }
      refuse(res, 404, NODE_ERRORS.ROUTE_UNKNOWN, `unknown route ${req.method} ${path}`);
    } catch (err) {
      const code = typeof err?.code === 'string' ? err.code : NODE_ERRORS.INTERNAL;
      refuse(res, STATUS[code] ?? 500, code, typeof err?.message === 'string' ? err.message : 'internal error');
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
        const address = server.address();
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
