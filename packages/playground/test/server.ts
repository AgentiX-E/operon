// A real HTTP peer for client tests: node:http on 127.0.0.1, ephemeral port.
// The handler returns { status, body, raw, headers } and every request that
// crossed the socket is recorded.

import { createServer } from 'node:http';
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedRequest {
  method: string | undefined;
  path: string;
  query: Record<string, string>;
  headers: IncomingHttpHeaders;
  raw: string;
  body: unknown;
}

export interface Reply {
  status?: number;
  body?: unknown;
  raw?: string;
  headers?: Record<string, string>;
}

export type Handler = (req: RecordedRequest) => Reply | Promise<Reply>;

export interface TestServer {
  url: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

export async function startServer(handler: Handler): Promise<TestServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const record: RecordedRequest = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      raw,
      body: raw.length > 0 ? (JSON.parse(raw) as unknown) : null,
    };
    requests.push(record);
    const reply = await handler(record);
    const headers: OutgoingHttpHeaders = { ...(reply.headers ?? {}) };
    if (reply.raw !== undefined) {
      res.writeHead(reply.status ?? 200, headers);
      res.end(reply.raw);
      return;
    }
    headers['content-type'] = headers['content-type'] ?? 'application/json';
    res.writeHead(reply.status ?? 200, headers);
    res.end(JSON.stringify(reply.body ?? null));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** The five-key envelope a host returns for one result object. */
export function envelope(result: unknown, options: { applied?: number } = {}): Record<string, unknown> {
  const { applied = 1 } = options;
  return {
    results: [result],
    applied,
    degraded: false,
    checks: { ok: true },
    explain: {},
  };
}

/** A host whose handler can be swapped between assertions. */
export async function startHost(): Promise<TestServer & { serve(handler: Handler): void }> {
  let current: Handler = () => ({ status: 404, body: { code: 'E_CLUSTER_ROUTE_UNKNOWN' } });
  const server = await startServer((req) => current(req));
  return {
    ...server,
    serve(handler: Handler) {
      current = handler;
    },
  };
}

export const ok = (result: unknown, options?: { applied?: number }): Reply => ({
  status: 200, body: envelope(result, options),
});

export const problem = (code: string, status = 403): Reply => ({
  status, body: { code, retryable: status === 409 },
});
