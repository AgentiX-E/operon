// A minimal node:http adapter around the pure gateway router.
//
// The gateway itself returns `{ status, body, headers? }` and never touches a
// socket, so the routing table, the refusals and the digests are testable
// without a listener. This adapter exists for the process entry: it parses the
// path, reads a JSON body, encodes the stream as SSE frames whose `id` is the
// event sequence, and writes the response.

import { createServer } from 'node:http';
import { ACTION_ERRORS } from './actions.mjs';
import { STREAM_ERRORS } from './stream.mjs';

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

const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});

export function createGatewayServer({ gateway, host = '127.0.0.1', port = 0 } = {}) {
  if (!gateway || typeof gateway.handle !== 'function') {
    throw new TypeError('gateway server requires a gateway with handle()');
  }

  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://localhost').pathname;
      let body = null;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const raw = await readBody(req);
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
  });

  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const address = server.address();
        resolve({ host, port: address.port, url: `http://${host}:${address.port}` });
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
