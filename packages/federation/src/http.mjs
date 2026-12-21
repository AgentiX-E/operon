// Minimal node:http adapter around the federation site state machine.
//
// A site already decides role, epoch fencing and replication order without a
// socket. This adapter exposes one site over JSON request bodies: reads of the
// site snapshot and entries, append on a home, accept on a mirror, promote and
// mirror transitions. Request bodies are bounded; malformed JSON, oversize
// bodies and unknown routes are named refusals. When `tls` material is
// supplied it listens over node:https; a `ca` in that material turns the
// listener into mutual TLS (client certificates required and verified).

import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { FederationError, FEDERATION_ERRORS } from './errors.mjs';
import { SITE_CONTRACT } from './site.mjs';

export const FEDERATION_HTTP_DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 0,
  maxBodyBytes: 1048576,
});

export const FEDERATION_HTTP_ROUTES = Object.freeze([
  'GET /federation/site',
  'GET /federation/entries',
  'POST /federation/append',
  'POST /federation/accept',
  'POST /federation/promote',
  'POST /federation/mirror',
]);

const METHODS = Object.freeze({
  '/federation/site': 'GET',
  '/federation/entries': 'GET',
  '/federation/append': 'POST',
  '/federation/accept': 'POST',
  '/federation/promote': 'POST',
  '/federation/mirror': 'POST',
});

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPem = (value) => typeof value === 'string' && value.trim().length > 0;
const configError = (message) => new FederationError(FEDERATION_ERRORS.CONFIG, message);

const STATUS = Object.freeze({
  [FEDERATION_ERRORS.SCHEMA]: 400,
  [FEDERATION_ERRORS.REFERENCE_INVALID]: 400,
  [FEDERATION_ERRORS.JOB_INVALID]: 400,
  [FEDERATION_ERRORS.REQUEST_INVALID]: 400,
  [FEDERATION_ERRORS.NOT_HOME]: 409,
  [FEDERATION_ERRORS.NOT_MIRROR]: 409,
  [FEDERATION_ERRORS.EPOCH_FENCED]: 409,
  [FEDERATION_ERRORS.PROMOTION]: 409,
  [FEDERATION_ERRORS.REPLICATION_CONFLICT]: 409,
  [FEDERATION_ERRORS.SEQUENCE]: 409,
  [FEDERATION_ERRORS.PARITY]: 409,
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

async function readJsonObject(req, maxBodyBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      throw new FederationError(FEDERATION_ERRORS.REQUEST_INVALID, 'request body exceeds the byte limit', { maxBodyBytes });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw.length === 0) {
    throw new FederationError(FEDERATION_ERRORS.REQUEST_INVALID, 'request needs a JSON object body');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new FederationError(FEDERATION_ERRORS.REQUEST_INVALID, 'request body is not valid JSON');
  }
  if (!isObject(parsed)) {
    throw new FederationError(FEDERATION_ERRORS.REQUEST_INVALID, 'request body must be a JSON object');
  }
  return parsed;
}

function send(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function refuse(res, status, code, message) {
  send(res, status, { ok: false, code, message });
}

export function createFederationServer({
  site, host = FEDERATION_HTTP_DEFAULTS.host, port = FEDERATION_HTTP_DEFAULTS.port, tls = null,
  maxBodyBytes = FEDERATION_HTTP_DEFAULTS.maxBodyBytes,
} = {}) {
  if (!isObject(site) || !SITE_CONTRACT.every((method) => typeof site[method] === 'function')) {
    throw new TypeError('federation server requires a site implementing the site contract');
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw configError('maxBodyBytes must be a positive integer');
  }
  const secure = tlsMaterial(tls);
  const listener = async (req, res) => {
    try {
      const path = req.url.split('?')[0];
      const method = METHODS[path];
      if (method === undefined) {
        refuse(res, 404, FEDERATION_ERRORS.ROUTE_UNKNOWN, `unknown route ${req.method} ${path}`);
        return;
      }
      if (req.method !== method) {
        refuse(res, 405, FEDERATION_ERRORS.METHOD_NOT_ALLOWED, `${path} only accepts ${method}`);
        return;
      }
      if (method === 'GET') {
        if (path === '/federation/site') send(res, 200, { ok: true, site: site.read() });
        else send(res, 200, { ok: true, entries: site.entries() });
        return;
      }
      const body = await readJsonObject(req, maxBodyBytes);
      let payload;
      if (path === '/federation/append') {
        payload = { ok: true, reference: site.append(body.content) };
      } else if (path === '/federation/accept') {
        payload = { ok: true, result: site.accept(body.reference, body.content) };
      } else if (path === '/federation/promote') {
        payload = { ok: true, result: site.assumeHome(body.epoch) };
      } else {
        payload = { ok: true, result: site.assumeMirror(body.maxEpoch) };
      }
      send(res, 200, payload);
    } catch (err) {
      const code = typeof err?.code === 'string' ? err.code : FEDERATION_ERRORS.INTERNAL;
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
