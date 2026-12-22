// A real HTTP peer for client tests: node:http on 127.0.0.1, ephemeral port.
// The handler returns { status, body, raw, headers } and every request that
// crossed the socket is recorded.

import { createServer } from 'node:http';

export async function startServer(handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url, 'http://127.0.0.1');
    const record = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      raw,
      body: raw.length > 0 ? JSON.parse(raw) : null,
    };
    requests.push(record);
    const reply = await handler(record);
    const headers = { ...(reply.headers ?? {}) };
    if (reply.raw !== undefined) {
      res.writeHead(reply.status ?? 200, headers);
      res.end(reply.raw);
      return;
    }
    headers['content-type'] = headers['content-type'] ?? 'application/json';
    res.writeHead(reply.status ?? 200, headers);
    res.end(JSON.stringify(reply.body ?? null));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** The five-key envelope a host returns for one result object. */
export function envelope(result, { applied = 1 } = {}) {
  return {
    results: [result],
    applied,
    degraded: false,
    checks: { ok: true },
    explain: {},
  };
}

/** A host whose handler can be swapped between assertions. */
export async function startHost() {
  let current = () => ({ status: 404, body: { code: 'E_CLUSTER_ROUTE_UNKNOWN' } });
  const server = await startServer((req) => current(req));
  return {
    ...server,
    serve(handler) {
      current = handler;
    },
  };
}

export const ok = (result, opts) => ({ status: 200, body: envelope(result, opts) });
export const problem = (code, status = 403) => ({ status, body: { code, retryable: status === 409 } });
