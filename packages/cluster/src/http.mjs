// Minimal node:http adapter around the pure cluster handle().
//
// The cluster pipeline returns { status, headers, body } and never touches a
// socket. This adapter reads bounded JSON request bodies (1 MiB by default;
// an oversize body is refused with E_CLUSTER_REQUEST_INVALID before any route
// runs), writes problem documents for malformed JSON and unexpected failures,
// and passes SSE strings through as-is.
// When `tls` material is supplied it listens over node:https; a `ca` in that
// material turns the listener into mutual TLS (client certificates required and
// verified against the CA).

import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { CLUSTER_ERRORS, ClusterError, PROBLEM_CONTENT_TYPE, problemOf } from './errors.mjs';

export const CLUSTER_HTTP_DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 0,
  maxBodyBytes: 1048576,
});

const isPem = (value) => typeof value === 'string' && value.trim().length > 0;

function tlsMaterial(tls) {
  if (tls === null) return null;
  if (typeof tls !== 'object' || Array.isArray(tls)) {
    throw new ClusterError(CLUSTER_ERRORS.CONFIG, 'tls must be an object with key and cert');
  }
  if (!isPem(tls.key) || !isPem(tls.cert)) {
    throw new ClusterError(CLUSTER_ERRORS.CONFIG, 'tls key and cert must be non-empty PEM strings');
  }
  if (tls.ca !== undefined && tls.ca !== null && !isPem(tls.ca)) {
    throw new ClusterError(CLUSTER_ERRORS.CONFIG, 'tls ca must be a non-empty PEM string or null');
  }
  return Object.freeze({ key: tls.key, cert: tls.cert, ca: tls.ca ?? null });
}

async function readBody(req, maxBodyBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      throw new ClusterError(CLUSTER_ERRORS.REQUEST_INVALID, 'request body exceeds the byte limit', { maxBodyBytes });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function writeProblem(res, code) {
  const problem = problemOf({ code });
  res.writeHead(problem.status, { 'content-type': PROBLEM_CONTENT_TYPE });
  res.end(JSON.stringify(problem));
}

export function createClusterServer({
  cluster,
  host = CLUSTER_HTTP_DEFAULTS.host,
  port = CLUSTER_HTTP_DEFAULTS.port,
  tls = null,
  maxBodyBytes = CLUSTER_HTTP_DEFAULTS.maxBodyBytes,
} = {}) {
  if (!cluster || typeof cluster.handle !== 'function') {
    throw new TypeError('cluster server requires a cluster with handle()');
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new ClusterError(CLUSTER_ERRORS.CONFIG, 'maxBodyBytes must be a positive integer');
  }
  const secure = tlsMaterial(tls);
  const listener = async (req, res) => {
    try {
      let body = null;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const raw = await readBody(req, maxBodyBytes);
        if (raw.length > 0) {
          try {
            body = JSON.parse(raw);
          } catch {
            writeProblem(res, CLUSTER_ERRORS.BODY_INVALID);
            return;
          }
        }
      }
      const result = await cluster.handle({
        method: req.method,
        path: req.url,
        headers: req.headers,
        body,
      });
      res.writeHead(result.status, result.headers);
      res.end(typeof result.body === 'string' ? result.body : JSON.stringify(result.body));
    } catch (error) {
      writeProblem(res, error instanceof ClusterError ? error.code : CLUSTER_ERRORS.INTERNAL);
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
