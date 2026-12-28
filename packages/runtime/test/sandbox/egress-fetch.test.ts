import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import {
  createEgressPolicy, createMemoryWhitelistStore, createEgressGuard, createEgressFetch,
  EGRESS_FETCH_DEFAULTS,
  SandboxError, SANDBOX_ERRORS,
} from '../../dist/sandbox/index.js';
import type {
  EgressFetcher, EgressHop, EgressHopRequest, EgressHopResponse, EgressGuardDecision,
} from '../../dist/sandbox/index.js';

const isCode = (code: string) => (err: unknown): boolean => err instanceof SandboxError && err.code === code;
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const publicIp = { address: '93.184.216.34', family: 4 };

function decision(via = 'whitelist'): EgressGuardDecision {
  return { allowed: true, via, host: 'h', port: 443, method: 'GET', pinned: [publicIp] };
}

function stubGuard(log: Array<Record<string, unknown>> = []): { authorize: (args?: Record<string, unknown>) => Promise<EgressGuardDecision> } {
  return {
    authorize: async (args = {}) => {
      log.push(args);
      return decision();
    },
  };
}

function sequentialHop(responses: EgressHopResponse[]): { hop: EgressHop; requests: EgressHopRequest[] } {
  const requests: EgressHopRequest[] = [];
  let index = 0;
  return {
    requests,
    hop: async (request) => {
      requests.push(request);
      const next = responses[index];
      index += 1;
      if (next === undefined) throw new Error('unexpected hop');
      return next;
    },
  };
}

test('egress fetch validates its options and defaults', () => {
  assert.equal(EGRESS_FETCH_DEFAULTS.maxRedirects, 10);
  assert.equal(EGRESS_FETCH_DEFAULTS.maxBytes, 65536);
  assert.throws(() => createEgressFetch(undefined as never), /requires an egress guard/);
  assert.throws(() => createEgressFetch({ guard: {} as never, hop: async () => ({ status: 200 }) }),
    /requires an egress guard/);
  assert.throws(() => createEgressFetch({ guard: stubGuard() as never, hop: null as never }),
    /requires a hop function/);
  for (const maxRedirects of [-1, 1.5, '1' as never]) {
    assert.throws(() => createEgressFetch({ guard: stubGuard() as never, hop: async () => ({ status: 200 }), maxRedirects }),
      /maxRedirects must be a non-negative integer/);
  }
  for (const maxBytes of [0, -2, 1.2, 'x' as never]) {
    assert.throws(() => createEgressFetch({ guard: stubGuard() as never, hop: async () => ({ status: 200 }), maxBytes }),
      /maxBytes must be a positive integer/);
  }
  const zeroRedirects = createEgressFetch({
    guard: stubGuard() as never, hop: async () => ({ status: 200 }), maxRedirects: 0, maxBytes: 1,
  });
  assert.equal(typeof zeroRedirects.fetch, 'function');
});

test('egress fetch validates request fields before touching the gate', async () => {
  let calls = 0;
  const fetcher = createEgressFetch({
    guard: { authorize: async () => { calls += 1; return decision(); } } as never,
    hop: async () => { throw new Error('hop must not run'); },
  });
  const bad = (request: never) => assert.rejects(fetcher.fetch(request), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  await assert.rejects(fetcher.fetch(null as never), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  await assert.rejects(fetcher.fetch([] as never), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  await bad({ url: 'https://api.example/' } as never);
  await bad({ runId: 5, url: 'https://api.example/' } as never);
  await bad({ runId: '', url: 'https://api.example/' } as never);
  await bad({ runId: 'r', url: '' } as never);
  await bad({ runId: 'r', url: 7 } as never);
  await bad({ runId: 'r', url: 'not a url' } as never);
  await bad({ runId: 'r', url: 'https://api.example/', method: 7 } as never);
  await bad({ runId: 'r', url: 'https://api.example/', method: 'GE T' } as never);
  await bad({ runId: 'r', url: 'https://api.example/', headers: [] } as never);
  await bad({ runId: 'r', url: 'https://api.example/', headers: { 'x y': '1' } } as never);
  await bad({ runId: 'r', url: 'https://api.example/', headers: { x: 1 } } as never);
  await bad({ runId: 'r', url: 'https://api.example/', headers: { x: 'a\nb' } } as never);
  await bad({ runId: 'r', url: 'https://api.example/', body: 5 } as never);
  await bad({ runId: 'r', url: 'https://api.example/', tenant: '  ' } as never);
  await bad({ runId: 'r', url: 'https://api.example/', tenant: 5 } as never);
  await assert.rejects(fetcher.fetch({ runId: 'r', url: 'ftp://api.example/' }),
    isCode(SANDBOX_ERRORS.EGRESS_BAD_SCHEME));
  assert.equal(calls, 0);
});

test('egress fetch returns one frozen result for a direct response', async () => {
  const log: Array<Record<string, unknown>> = [];
  const { hop, requests } = sequentialHop([{ status: 200, headers: { 'Content-Type': 'text/plain' }, body: bytes('hello') }]);
  const fetcher = createEgressFetch({ guard: stubGuard(log) as never, hop });
  const result = await fetcher.fetch({
    runId: 'run-1',
    url: 'https://api.example/v1/pets',
    headers: { Host: 'evil.example', 'X-Trace': 'a', ['__proto__']: 'own' },
    tenant: ' team-a ',
  });
  assert.equal(result.status, 200);
  assert.equal(result.url, 'https://api.example/v1/pets');
  assert.equal(result.method, 'GET');
  assert.deepEqual({ ...result.headers }, { 'content-type': 'text/plain' });
  assert.equal(new TextDecoder().decode(result.body), 'hello');
  assert.equal(result.bytes, 5);
  assert.equal(result.retained, 5);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.hops, [{
    hop: 1, url: 'https://api.example/v1/pets', method: 'GET', via: 'whitelist', status: 200,
  }]);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.hops), true);
  assert.equal(Object.isFrozen(result.hops[0]), true);
  assert.equal(Object.isFrozen(result.headers), true);
  assert.deepEqual(log[0], { runId: 'run-1', url: 'https://api.example/v1/pets', method: 'GET', tenant: 'team-a' });
  assert.equal(requests[0]!.url, 'https://api.example/v1/pets');
  assert.equal(requests[0]!.headers.host, undefined);
  assert.equal(Object.getOwnPropertyDescriptor(requests[0]!.headers, '__proto__')?.value, 'own');
  assert.equal(requests[0]!.body, null);
  assert.equal(requests[0]!.maxBytes, 65536);
  assert.deepEqual(requests[0]!.pinned, [publicIp]);
  assert.equal(Object.isFrozen(requests[0]!.headers), true);

  const absent: Array<Record<string, unknown>> = [];
  const second = createEgressFetch({
    guard: stubGuard(absent) as never,
    hop: async () => ({ status: 204 }),
  });
  const empty = await second.fetch({ runId: 'r', url: 'https://api.example/' });
  assert.equal(empty.method, 'GET');
  assert.equal(empty.bytes, 0);
  assert.equal(empty.retained, 0);
  assert.deepEqual(log[0], { runId: 'run-1', url: 'https://api.example/v1/pets', method: 'GET', tenant: 'team-a' });
  assert.equal('tenant' in absent[0]!, false);
  assert.deepEqual({ ...empty.headers }, {});
});

test('redirect rewriting follows RFC 9110 method, body and header rules', async () => {
  // 302 on POST becomes GET and drops the body and its headers.
  {
    const { hop, requests } = sequentialHop([
      { status: 302, headers: { Location: '/next' } },
      { status: 200, body: bytes('ok') },
    ]);
    const fetcher = createEgressFetch({ guard: stubGuard() as never, hop });
    const result = await fetcher.fetch({
      runId: 'r', url: 'https://api.example/start', method: 'post', body: 'payload',
      headers: { 'Content-Type': 'application/json', 'Content-Length': '7', 'X-Keep': 'yes' },
    });
    assert.equal(result.url, 'https://api.example/next');
    assert.equal(result.method, 'GET');
    assert.deepEqual(requests.map((r) => r.method), ['POST', 'GET']);
    assert.equal(new TextDecoder().decode(requests[0]!.body!), 'payload');
    assert.equal(requests[1]!.body, null);
    assert.deepEqual({ ...requests[1]!.headers }, { 'x-keep': 'yes' });
    assert.equal(new TextDecoder().decode(result.body), 'ok');
  }
  // 307 keeps POST, body and content headers.
  {
    const { hop, requests } = sequentialHop([
      { status: 307, headers: { location: 'https://api.example/next' } },
      { status: 201, body: bytes('created') },
    ]);
    const fetcher = createEgressFetch({ guard: stubGuard() as never, hop });
    const result = await fetcher.fetch({
      runId: 'r', url: 'https://api.example/start', method: 'POST', body: bytes('payload'),
      headers: { 'content-type': 'text/plain', 'content-length': '7', authorization: 'Bearer t' },
    });
    assert.equal(result.status, 201);
    assert.equal(result.method, 'POST');
    assert.equal(new TextDecoder().decode(requests[1]!.body!), 'payload');
    assert.deepEqual({ ...requests[1]!.headers }, {
      'content-type': 'text/plain', 'content-length': '7', authorization: 'Bearer t',
    });
  }
  // 308 also preserves method; 303 turns POST into GET and HEAD stays HEAD.
  {
    const { hop, requests } = sequentialHop([
      { status: 308, headers: { location: '/two' } },
      { status: 303, headers: { location: '/three' } },
      { status: 200 },
    ]);
    const fetcher = createEgressFetch({ guard: stubGuard() as never, hop });
    const result = await fetcher.fetch({
      runId: 'r', url: 'https://api.example/one', method: 'POST', body: 'b',
      headers: { 'content-type': 'text/plain' },
    });
    assert.deepEqual(requests.map((r) => r.method), ['POST', 'POST', 'GET']);
    assert.equal(result.method, 'GET');
    assert.equal(result.url, 'https://api.example/three');
    assert.equal(result.hops.length, 3);
  }
  {
    const { hop, requests } = sequentialHop([
      { status: 303, headers: { location: '/head-done' } },
      { status: 200 },
    ]);
    const fetcher = createEgressFetch({ guard: stubGuard() as never, hop });
    const result = await fetcher.fetch({
      runId: 'r', url: 'https://api.example/head', method: 'HEAD', body: 'ignored',
      headers: { 'content-type': 'text/plain' },
    });
    assert.equal(result.method, 'HEAD');
    assert.deepEqual(requests.map((r) => r.method), ['HEAD', 'HEAD']);
    assert.equal(requests[1]!.body, null);
    assert.deepEqual({ ...requests[1]!.headers }, {});
  }
  // 301 on a non-POST keeps the method and body.
  {
    const { hop, requests } = sequentialHop([
      { status: 301, headers: { location: '/moved' } },
      { status: 200 },
    ]);
    const fetcher = createEgressFetch({ guard: stubGuard() as never, hop });
    const result = await fetcher.fetch({
      runId: 'r', url: 'https://api.example/put', method: 'PUT', body: 'payload',
    });
    assert.equal(result.method, 'PUT');
    assert.equal(new TextDecoder().decode(requests[1]!.body!), 'payload');
  }
});

test('cross-origin redirects drop credential headers and keep same-origin ones', async () => {
  const credential = {
    authorization: 'Bearer t', 'proxy-authorization': 'Basic p', cookie: 'sid=1', accept: 'application/json',
  };
  {
    const { hop, requests } = sequentialHop([
      { status: 302, headers: { location: 'https://other.example/next' } },
      { status: 200 },
    ]);
    const fetcher = createEgressFetch({ guard: stubGuard() as never, hop });
    await fetcher.fetch({ runId: 'r', url: 'https://api.example/start', headers: credential });
    assert.deepEqual({ ...requests[1]!.headers }, { accept: 'application/json' });
  }
  {
    const { hop, requests } = sequentialHop([
      { status: 302, headers: { location: '/same' } },
      { status: 200 },
    ]);
    const fetcher = createEgressFetch({ guard: stubGuard() as never, hop });
    await fetcher.fetch({ runId: 'r', url: 'https://api.example/start', headers: credential });
    assert.deepEqual({ ...requests[1]!.headers }, credential);
  }
});

test('redirect targets are resolved, bounded and checked', async () => {
  // Relative locations resolve against the current URL.
  {
    const { hop, requests } = sequentialHop([
      { status: 302, headers: { location: '../b?q=1' } },
      { status: 200 },
    ]);
    const fetcher = createEgressFetch({ guard: stubGuard() as never, hop });
    const result = await fetcher.fetch({ runId: 'r', url: 'https://api.example/v1/a', method: 'GET' });
    assert.equal(requests[1]!.url, 'https://api.example/b?q=1');
    assert.equal(result.url, 'https://api.example/b?q=1');
  }
  // A redirect status without a location is a final response.
  {
    const { hop } = sequentialHop([{ status: 304 }]);
    const fetcher = createEgressFetch({ guard: stubGuard() as never, hop });
    const result = await fetcher.fetch({ runId: 'r', url: 'https://api.example/x' });
    assert.equal(result.status, 304);
    assert.equal(result.hops.length, 1);
  }
  {
    const { hop } = sequentialHop([{ status: 302 }]);
    const fetcher = createEgressFetch({ guard: stubGuard() as never, hop });
    const result = await fetcher.fetch({ runId: 'r', url: 'https://api.example/x' });
    assert.equal(result.status, 302);
  }
  // Malformed locations and non-http schemes are refused.
  for (const location of ['http://[bad', 'ftp://other.example/x']) {
    const { hop } = sequentialHop([{ status: 302, headers: { location } }]);
    const fetcher = createEgressFetch({ guard: stubGuard() as never, hop });
    await assert.rejects(fetcher.fetch({ runId: 'r', url: 'https://api.example/x' }),
      isCode(SANDBOX_ERRORS.EGRESS_BAD_REDIRECT));
  }
  // The redirect budget is enforced before the next request.
  {
    const { hop, requests } = sequentialHop([{ status: 302, headers: { location: '/again' } }]);
    const fetcher = createEgressFetch({ guard: stubGuard() as never, hop, maxRedirects: 0 });
    await assert.rejects(fetcher.fetch({ runId: 'r', url: 'https://api.example/x' }),
      isCode(SANDBOX_ERRORS.EGRESS_TOO_MANY_REDIRECTS));
    assert.equal(requests.length, 1);
  }
  // A redirect back to a visited method+URL is a loop, not a fresh grant.
  {
    const { hop, requests } = sequentialHop([{ status: 302, headers: { location: '/x' } }]);
    const fetcher = createEgressFetch({ guard: stubGuard() as never, hop });
    await assert.rejects(fetcher.fetch({ runId: 'r', url: 'https://api.example/x' }),
      isCode(SANDBOX_ERRORS.EGRESS_REDIRECT_LOOP));
    assert.equal(requests.length, 1);
  }
});

test('byte accounting reports wire bytes, retained bytes and truncation', async () => {
  // Wire bytes can be larger than the retained body (socket buffering).
  {
    const { hop } = sequentialHop([{ status: 200, body: bytes('0123456789'), wireBytes: 500 }]);
    const fetcher = createEgressFetch({ guard: stubGuard() as never, hop });
    const result = await fetcher.fetch({ runId: 'r', url: 'https://api.example/big' });
    assert.equal(result.bytes, 500);
    assert.equal(result.retained, 10);
    assert.equal(result.truncated, false);
  }
  // The retained body is capped even when a hop ignored maxBytes.
  {
    const { hop } = sequentialHop([{ status: 200, body: bytes('0123456789') }]);
    const fetcher = createEgressFetch({ guard: stubGuard() as never, hop, maxBytes: 4 });
    const result = await fetcher.fetch({ runId: 'r', url: 'https://api.example/big' });
    assert.equal(new TextDecoder().decode(result.body), '0123');
    assert.equal(result.bytes, 10);
    assert.equal(result.retained, 4);
    assert.equal(result.truncated, true);
  }
  // A hop that marks its own truncation is propagated.
  {
    const { hop } = sequentialHop([{ status: 200, body: bytes('01'), wireBytes: 900, truncated: true }]);
    const fetcher = createEgressFetch({ guard: stubGuard() as never, hop });
    const result = await fetcher.fetch({ runId: 'r', url: 'https://api.example/big' });
    assert.equal(result.truncated, true);
    assert.equal(result.bytes, 900);
    assert.equal(result.retained, 2);
  }
  // Bytes from redirect hops accumulate, final hop included.
  {
    const { hop } = sequentialHop([
      { status: 302, headers: { location: '/b' }, wireBytes: 120 },
      { status: 200, body: bytes('done'), wireBytes: 60 },
    ]);
    const fetcher = createEgressFetch({ guard: stubGuard() as never, hop });
    const result = await fetcher.fetch({ runId: 'r', url: 'https://api.example/a' });
    assert.equal(result.bytes, 180);
    assert.equal(result.retained, 4);
  }
});

test('malformed hop responses fail closed with EGRESS_BAD_RESPONSE', async () => {
  const cases: unknown[] = [
    null, [], { status: 99 }, { status: 600 }, { status: '200' }, { status: 200.5 },
    { status: 200, body: 'text' }, { status: 200, headers: [] }, { status: 200, headers: { x: 1 } },
    { status: 200, body: bytes('12345'), wireBytes: 2 }, { status: 200, body: bytes('12345'), wireBytes: 1.5 },
    { status: 200, body: bytes('12345'), wireBytes: '9' }, { status: 200, truncated: 'yes' },
  ];
  for (const response of cases) {
    const fetcher = createEgressFetch({
      guard: stubGuard() as never,
      hop: async () => response as EgressHopResponse,
    });
    await assert.rejects(fetcher.fetch({ runId: 'r', url: 'https://api.example/x' }),
      isCode(SANDBOX_ERRORS.EGRESS_BAD_RESPONSE));
  }
});

test('redirect chains share one human decision through the real policy and guard', async () => {
  const store = createMemoryWhitelistStore();
  const prompts: Array<Record<string, unknown>> = [];
  const policy = createEgressPolicy({
    store,
    ask: (request) => { prompts.push(request); return { decision: 'allow-once' }; },
  });
  const guard = createEgressGuard({
    policy,
    resolve: async (host: string) => (host === 'api.example' ? [publicIp] : [{ address: '127.0.0.1', family: 4 }]),
  });
  const { hop, requests } = sequentialHop([
    { status: 302, headers: { location: '/two' } },
    { status: 302, headers: { location: '/three' } },
    { status: 200, body: bytes('ok') },
  ]);
  const fetcher = createEgressFetch({ guard: guard as never, hop });
  const result = await fetcher.fetch({ runId: 'run-7', url: 'https://api.example/one' });
  assert.equal(result.status, 200);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]!.host, 'api.example');
  assert.deepEqual(result.hops.map((entry) => entry.via), ['ask', 'allow-once', 'allow-once']);
  assert.equal(requests.length, 3);
  assert.equal(store.read().entries.length, 0);
});

test('a redirect to a denied host and a redirect to a private address stop before dialling', async () => {
  {
    const store = createMemoryWhitelistStore();
    const decisions = [{ decision: 'allow-once' }, { decision: 'deny' }];
    let asked = 0;
    const policy = createEgressPolicy({
      store,
      ask: () => decisions[asked++] as Record<string, unknown>,
    });
    const guard = createEgressGuard({ policy, resolve: async () => [publicIp] });
    const { hop, requests } = sequentialHop([{ status: 302, headers: { location: 'https://other.example/next' } }]);
    const fetcher = createEgressFetch({ guard: guard as never, hop });
    await assert.rejects(fetcher.fetch({ runId: 'run-8', url: 'https://api.example/start' }),
      isCode(SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED));
    assert.equal(asked, 2);
    assert.equal(requests.length, 1);
  }
  {
    const store = createMemoryWhitelistStore();
    const policy = createEgressPolicy({
      store,
      ask: () => ({ decision: 'allow-once' }),
    });
    const guard = createEgressGuard({
      policy,
      resolve: async (host: string) => (host === 'internal.example' ? [{ address: '10.1.2.3', family: 4 }] : [publicIp]),
    });
    const { hop, requests } = sequentialHop([{ status: 302, headers: { location: 'https://internal.example/' } }]);
    const fetcher = createEgressFetch({ guard: guard as never, hop });
    await assert.rejects(fetcher.fetch({ runId: 'run-9', url: 'https://api.example/start' }),
      isCode(SANDBOX_ERRORS.EGRESS_PRIVATE_ADDRESS));
    assert.equal(requests.length, 1);
  }
});

test('the guard carries the tenant so tenant-scoped grants are usable', async () => {
  const store = createMemoryWhitelistStore({
    schemaVersion: 1,
    entries: [{
      host: 'api.example', port: 443, tenant: 'team-a', methods: ['GET'],
      expiresAt: null, grantedBy: 'ops', note: null,
    }],
  });
  const policy = createEgressPolicy({ store, ask: null });
  const guard = createEgressGuard({ policy, resolve: async () => [publicIp] });
  const scoped = await guard.authorize({ runId: 'r', url: 'https://api.example/x', method: 'GET', tenant: 'team-a' });
  assert.equal(scoped.via, 'whitelist');
  await assert.rejects(
    guard.authorize({ runId: 'r', url: 'https://api.example/x', method: 'GET', tenant: 'team-b' }),
    isCode(SANDBOX_ERRORS.EGRESS_ASK_UNAVAILABLE),
  );
});

test('a real socket redirect chain traverses the configured hop', async () => {
  const seen: Array<{ path: string; method: string; body: string }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({ path: req.url ?? '', method: req.method ?? '', body: Buffer.concat(chunks).toString('utf8') });
      if (req.url === '/start') {
        res.writeHead(302, { location: '/form' });
        res.end();
      } else if (req.url === '/form') {
        res.writeHead(303, { location: '/echo' });
        res.end();
      } else if (req.url === '/echo') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('echo:ok');
      } else if (req.url === '/big') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('x'.repeat(4096));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const loopback = { address: '127.0.0.1', family: 4 };
  const guard = {
    authorize: async () => ({
      allowed: true, via: 'whitelist', host: 'egress.test', port, method: 'GET', pinned: [loopback],
    }),
  };
  const hop: EgressHop = (request) => new Promise((resolve, reject) => {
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
        const text = Object.fromEntries(
          Object.entries(res.headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
        );
        resolve({
          status: res.statusCode ?? 0,
          headers: text,
          body: new Uint8Array(Buffer.concat(kept)),
          wireBytes: received,
          truncated: received > retained,
        });
      });
    });
    req.on('error', reject);
    if (request.body !== null) req.write(Buffer.from(request.body));
    req.end();
  });
  const fetcher: EgressFetcher = createEgressFetch({ guard: guard as never, hop, maxBytes: 32 });
  try {
    const result = await fetcher.fetch({
      runId: 'run-10', url: `http://egress.test:${port}/start`, method: 'POST', body: 'payload',
    });
    assert.equal(result.status, 200);
    assert.equal(new TextDecoder().decode(result.body), 'echo:ok');
    assert.equal(result.url, `http://egress.test:${port}/echo`);
    assert.equal(result.hops.length, 3);
    assert.deepEqual(seen.map((entry) => `${entry.method} ${entry.path}`), [
      'POST /start', 'GET /form', 'GET /echo',
    ]);
    assert.equal(seen[0]!.body, 'payload');
    assert.equal(seen[1]!.body, '');

    const big = await fetcher.fetch({ runId: 'run-10', url: `http://egress.test:${port}/big` });
    assert.equal(big.retained, 32);
    assert.equal(big.body.byteLength, 32);
    assert.equal(big.truncated, true);
    assert.equal(big.bytes, 4096);
  } finally {
    server.close();
    await once(server, 'close');
  }
});
