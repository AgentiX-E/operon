// Real loopback HTTP test transport for API-skill transport tests.
//
// Tests bind an actual node:http server on 127.0.0.1 and route every request
// through the sandbox's createEgressFetch with a pinned loopback hop, so the
// skill transport exercises the real toolkit, egress fetcher and socket path.

import http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createEgressFetch } = __sandbox;
type EgressFetcher = __sandbox.EgressFetcher;
type EgressHop = __sandbox.EgressHop;
type EgressHopResponse = __sandbox.EgressHopResponse;

export interface LocalServer {
  readonly port: number;
  readonly origin: string;
  close(): Promise<void>;
}

export async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
): Promise<LocalServer> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    },
  };
}

const loopbackHop: EgressHop = (request) => new Promise((resolve, reject) => {
  const target = new URL(request.url);
  const pinned = request.pinned[0]!;
  const headers: Record<string, string> = { ...request.headers, host: target.host };
  if (request.body !== null) headers['content-length'] = String(request.body.byteLength);
  const req = http.request({
    host: pinned.address,
    port: Number(target.port),
    path: `${target.pathname}${target.search}`,
    method: request.method,
    headers,
    agent: false,
  }, (res) => {
    let received = 0;
    let retained = 0;
    const kept: Buffer[] = [];
    res.on('data', (chunk: Buffer) => {
      received += chunk.length;
      const room = request.maxBytes - retained;
      if (room > 0) {
        const part = chunk.subarray(0, room);
        kept.push(part);
        retained += part.length;
      }
    });
    res.on('end', () => {
      const flat: Record<string, string> = {};
      for (const [name, value] of Object.entries(res.headers)) {
        if (typeof value === 'string') flat[name] = value;
        else if (Array.isArray(value)) flat[name] = value.join(', ');
      }
      const response: EgressHopResponse = {
        status: res.statusCode ?? 0,
        headers: flat,
        body: new Uint8Array(Buffer.concat(kept)),
        wireBytes: received,
        truncated: received > retained,
      };
      resolve(response);
    });
  });
  req.on('error', reject);
  if (request.body !== null) req.write(Buffer.from(request.body));
  req.end();
});

export function loopbackFetcher(): EgressFetcher {
  const guard = {
    async authorize(args: Record<string, unknown> = {}) {
      const target = new URL(String(args.url));
      return {
        allowed: true,
        via: 'whitelist',
        host: target.hostname,
        port: Number(target.port || 80),
        method: String(args.method ?? 'GET'),
        pinned: [{ address: '127.0.0.1', family: 4 }],
      };
    },
  };
  return createEgressFetch({ guard: guard as never, hop: loopbackHop, maxBytes: 65536 });
}
