// Reference host egress wiring: real HTTP through the guarded fetcher.
//
// The host supplies an egress guard and a hop transport; the composition wraps
// them into one fetcher and hands it to the sandbox toolkit. The test drives an
// `api_call` through the toolkit against a real loopback server, so the guard
// decision, the hop dial and the toolkit boundary are all exercised together.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHostEgressFetch, createHostSandboxToolkit } from '../dist/index.js';

test('the host sandbox toolkit dials api_call through the guarded egress fetcher', async () => {
  const served: string[] = [];
  const server = http.createServer((request, response) => {
    served.push(request.url ?? '');
    response.writeHead(200, { 'content-type': 'text/plain' }).end('pong');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  try {
    const authorized: string[] = [];
    const guard = {
      async authorize(args: { url: string }) {
        authorized.push(args.url);
        return { decision: 'allow', pinned: [{ address: '127.0.0.1', family: 4 }] };
      },
    };
    const hop = (request: {
      url: string; method: string; headers: Readonly<Record<string, string>>; body: Uint8Array | null;
    }): Promise<{ status: number; headers: Record<string, string>; body: Uint8Array; wireBytes: number; truncated: boolean }> =>
      new Promise((resolve, reject) => {
        const outgoing = http.request(new URL(request.url), {
          method: request.method,
          headers: request.headers,
        }, (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk) => chunks.push(chunk as Buffer));
          response.on('end', () => {
            const body = Buffer.concat(chunks);
            resolve({
              status: response.statusCode ?? 0,
              headers: Object.fromEntries(
                Object.entries(response.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : String(value)]),
              ),
              body: new Uint8Array(body),
              wireBytes: body.byteLength,
              truncated: false,
            });
          });
        });
        outgoing.on('error', reject);
        if (request.body !== null) outgoing.write(Buffer.from(request.body));
        outgoing.end();
      });

    const fetcher = createHostEgressFetch({ guard, hop, maxBytes: 1024 });
    const direct = await fetcher.fetch({ runId: 'run-egress', url: `http://127.0.0.1:${port}/direct`, method: 'GET' });
    assert.equal(direct.status, 200);
    assert.equal(new TextDecoder().decode(direct.body), 'pong');
    assert.equal(authorized[0], `http://127.0.0.1:${port}/direct`);

    const toolkit = createHostSandboxToolkit({
      egress: { guard, hop, maxBytes: 1024 },
      webSearch: false,
      apiClient: { baseUrl: `http://127.0.0.1:${port}`, retry: false },
    });
    assert.deepEqual(toolkit.list(), ['api_call']);
    const result = await toolkit.execute('api_call', { path: 'ping' }, { runId: 'run-egress' });
    assert.equal(result.ok, true);
    assert.equal(result.output?.body, 'pong');
    assert.ok(authorized.some((url) => url.endsWith('/ping')));
    assert.deepEqual(served, ['/direct', '/ping']);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('the host egress composition refuses malformed options', () => {
  assert.throws(() => createHostEgressFetch(null as never), TypeError);
  assert.throws(() => createHostEgressFetch('guard' as never), TypeError);
  assert.throws(() => createHostEgressFetch([] as never), TypeError);
  assert.throws(() => createHostSandboxToolkit(null as never), TypeError);
  assert.throws(() => createHostSandboxToolkit('toolkit' as never), TypeError);
  assert.throws(() => createHostSandboxToolkit([] as never), TypeError);
  assert.throws(() => createHostEgressFetch({ guard: null, hop: null }), TypeError);
});

test('the host egress composition forwards optional bounds and services', () => {
  const guard = { async authorize() { return { decision: 'allow', pinned: [] }; } };
  const hop = async () => ({ status: 204, headers: {}, body: new Uint8Array(), wireBytes: 0, truncated: false });

  const defaults = createHostEgressFetch({ guard, hop });
  assert.equal(typeof defaults.fetch, 'function');

  const bounded = createHostEgressFetch({ guard, hop, maxRedirects: 0, maxBytes: 64 });
  assert.equal(typeof bounded.fetch, 'function');
  assert.throws(() => createHostEgressFetch({ guard, hop, maxRedirects: -1 }), TypeError);
  assert.throws(() => createHostEgressFetch({ guard, hop, maxBytes: 0 }), TypeError);

  const all = createHostSandboxToolkit({
    egress: { guard, hop, maxRedirects: 2 },
    webSearch: { enabled: true },
    services: { now: () => 42 },
  });
  assert.deepEqual(all.list(), ['api_call', 'web_search']);

  const bare = createHostSandboxToolkit({ egress: { guard, hop } });
  assert.deepEqual(bare.list(), ['api_call', 'web_search']);
});
