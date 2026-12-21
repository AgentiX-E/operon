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
import { createServer as createHttpsServer } from 'node:https';
import { ACTION_ERRORS } from './actions.mjs';
import { STREAM_ERRORS } from './stream.mjs';

export const GATEWAY_HTTP_DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 0,
  maxBodyBytes: 1048576,
});

const failConfig = (message) => Object.assign(new Error(message), { code: STREAM_ERRORS.CONFIG });
const isPem = (value) => typeof value === 'string' && value.trim().length > 0;

function tlsMaterial(tls) {
  if (tls === null) return null;
  if (typeof tls !== 'object' || Array.isArray(tls)) {
    throw failConfig('tls must be an object with key and cert');
  }
  if (!isPem(tls.key) || !isPem(tls.cert)) {
    throw failConfig('tls key and cert must be non-empty PEM strings');
  }
  if (tls.ca !== undefined && tls.ca !== null && !isPem(tls.ca)) {
    throw failConfig('tls ca must be a non-empty PEM string or null');
  }
  return Object.freeze({ key: tls.key, cert: tls.cert, ca: tls.ca ?? null });
}

/** Encode one SSE frame. `id` is present only when the frame belongs to the log. */
export function encodeFrame({ id, event, data, retry }) {
  const lines = [];
  if (retry !== undefined) lines.push(`retry: ${retry}`);
  if (id !== undefined) lines.push(`id: ${id}`);
  lines.push(`event: ${event}`);
  lines.push(`data: ${JSON.stringify(data)}`);
  return `${lines.join('\n')}\n\n`;
}

/** Encode a resolved stream body as a finite SSE payload. */
export function encodeStream(stream) {
  if (stream.mode === 'snapshot') {
    const { snapshot } = stream;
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
  const asOfLsn = Number.isInteger(stream.asOfLsn)
    ? stream.asOfLsn
    : (stream.events.length ? stream.events[stream.events.length - 1].seq : 0);
  const end = encodeFrame({ event: 'end', data: { asOfLsn } });
  return `${frames.join('')}${end}`;
}

async function readBody(req, maxBodyBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBodyBytes) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createGatewayServer({
  gateway,
  host = GATEWAY_HTTP_DEFAULTS.host,
  port = GATEWAY_HTTP_DEFAULTS.port,
  tls = null,
  maxBodyBytes = GATEWAY_HTTP_DEFAULTS.maxBodyBytes,
} = {}) {
  if (!gateway || typeof gateway.handle !== 'function') {
    throw new TypeError('gateway server requires a gateway with handle()');
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw failConfig('maxBodyBytes must be a positive integer');
  }
  const secure = tlsMaterial(tls);
  const listener = async (req, res) => {
    try {
      const path = new URL(req.url, 'http://localhost').pathname;
      let body = null;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const raw = await readBody(req, maxBodyBytes);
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
      const result = gateway.handle({ method: req.method, path, headers: req.headers, body });
      if (result.headers && result.headers['content-type'] === 'text/event-stream') {
        res.writeHead(result.status, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.end(encodeStream(result.body));
        return;
      }
      res.writeHead(result.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result.body));
    } catch {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: STREAM_ERRORS.INTERNAL }));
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
