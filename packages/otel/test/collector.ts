import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface CollectedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: unknown;
  readonly raw: string;
}

export interface CollectorResponse {
  readonly status: number;
  readonly body?: string;
}

export interface LocalCollector {
  readonly url: string;
  readonly requests: CollectedRequest[];
  close(): Promise<void>;
}

export async function startCollector(
  handler: (request: CollectedRequest) => CollectorResponse = () => ({ status: 200, body: '{}' }),
): Promise<LocalCollector> {
  const requests: CollectedRequest[] = [];
  const server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    request.on('end', () => {
      let body: unknown = null;
      try {
        body = raw.length === 0 ? null : JSON.parse(raw);
      } catch {
        body = null;
      }
      const collected: CollectedRequest = {
        method: request.method ?? 'GET',
        url: request.url ?? '/',
        headers: request.headers,
        body,
        raw,
      };
      requests.push(collected);
      const reply = handler(collected);
      response.writeHead(reply.status, { 'content-type': 'application/json' });
      response.end(reply.body ?? '{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

export async function waitForRequests(collector: LocalCollector, count: number, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (collector.requests.length < count) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${count} requests, saw ${collector.requests.length}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}
