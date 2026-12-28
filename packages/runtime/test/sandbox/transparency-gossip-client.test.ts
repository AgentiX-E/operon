import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  SANDBOX_ERRORS,
  SandboxError,
  TRANSPARENCY_GOSSIP_DEFAULTS,
  TRANSPARENCY_GOSSIP_ERRORS,
  TRANSPARENCY_GOSSIP_MAX_NOTE_BYTES,
  createEgressFetch,
  createTransparencyCosigner,
  createTransparencyGossipClient,
  createTransparencyNoteSigner,
  createTransparencyWitness,
  startTransparencyWitnessServer,
  transparencyOriginHash,
} from '../../dist/sandbox/index.js';
import type {
  EgressAuthorizeArgs, EgressFetcher, EgressGuard, EgressHop,
  TransparencyGossipPollResult, TransparencyGossipProofRequest,
  TransparencyGossipSourceResult, TransparencyWitness, TransparencyWitnessServer,
} from '../../dist/sandbox/index.js';

const MALFORMED = TRANSPARENCY_GOSSIP_ERRORS.MALFORMED;
const INVALID = TRANSPARENCY_GOSSIP_ERRORS.INVALID;
const TOO_LARGE = TRANSPARENCY_GOSSIP_ERRORS.TOO_LARGE;
const HTTP = TRANSPARENCY_GOSSIP_ERRORS.HTTP;
const FETCH = TRANSPARENCY_GOSSIP_ERRORS.FETCH;
const PROOF = TRANSPARENCY_GOSSIP_ERRORS.PROOF;

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;
const isCode = (code: string) => (error: unknown): boolean => codeOf(error) === code;

interface KeyPair {
  readonly privatePem: string;
  readonly publicPem: string;
}

function keyPair(): KeyPair {
  const pair = generateKeyPairSync('ed25519');
  return {
    privatePem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

const LOG = 'operon.test.gossip-log';
const LOG2 = 'operon.test.gossip-log-two';
const W1_NAME = 'witness.example/w1';
const W2_NAME = 'witness.example/w2';
const W3_NAME = 'witness.example/w3';
const NOW_MS = 1_700_000_000_000;

const LOG_KEY = keyPair();
const LOG2_KEY = keyPair();
const W1_KEY = keyPair();
const W2_KEY = keyPair();
const W3_KEY = keyPair();
const LOG_SIGNER = createTransparencyNoteSigner({ origin: LOG, privateKey: LOG_KEY.privatePem });
const LOG2_SIGNER = createTransparencyNoteSigner({ origin: LOG2, privateKey: LOG2_KEY.privatePem });

const LEAVES = Array.from({ length: 12 }, (_, index) =>
  Buffer.from(`operon.gossip.entry/${index}`, 'utf8'));

function sha256(parts: readonly Buffer[]): Buffer {
  const digest = createHash('sha256');
  for (const part of parts) digest.update(part);
  return digest.digest();
}

const LEAF_HASHES = LEAVES.map((data) => sha256([Buffer.from([0x00]), data]));

function nodeHash(left: Buffer, right: Buffer): Buffer {
  return sha256([Buffer.from([0x01]), left, right]);
}

function largestPowerOfTwoBelow(value: number): number {
  let power = 1;
  while (power * 2 < value) power *= 2;
  return power;
}

function mthRange(leaves: readonly Buffer[], start: number, end: number): Buffer {
  const count = end - start;
  if (count === 1) return leaves[start]!;
  const split = largestPowerOfTwoBelow(count);
  return nodeHash(
    mthRange(leaves, start, start + split),
    mthRange(leaves, start + split, end),
  );
}

const ROOTS = new Map<number, Buffer>();

function rootBuffer(size: number): Buffer {
  const cached = ROOTS.get(size);
  if (cached !== undefined) return cached;
  const root = size === 0 ? sha256([]) : mthRange(LEAF_HASHES.slice(0, size), 0, size);
  ROOTS.set(size, root);
  return root;
}

const rootHex = (size: number): string => rootBuffer(size).toString('hex');

function consistencyPath(first: number, second: number): Buffer[] {
  if (first === 0) return [];
  const leaves = LEAF_HASHES.slice(0, second);
  const subproof = (m: number, start: number, count: number, complete: boolean): Buffer[] => {
    if (m === count) return complete ? [] : [mthRange(leaves, start, start + count)];
    const k = largestPowerOfTwoBelow(count);
    if (m <= k) {
      return [...subproof(m, start, k, complete), mthRange(leaves, start + k, start + count)];
    }
    return [...subproof(m - k, start + k, count - k, false), mthRange(leaves, start, start + k)];
  };
  return subproof(first, 0, second, true);
}

function addBody(oldSize: number, proof: readonly string[], note: string): string {
  return [`old ${oldSize}`, ...proof, '', note].join('\n');
}

interface StartedWitness {
  readonly server: TransparencyWitnessServer;
  readonly witness: TransparencyWitness;
}

async function startWitness(options: {
  readonly name: string;
  readonly key: KeyPair;
  readonly size: number | null;
  readonly origin?: string;
  readonly rootHash?: string;
}): Promise<StartedWitness> {
  const store = new Map<string, unknown>();
  const state = {
    async read<T>(key: string): Promise<T | undefined> {
      return store.get(key) as T | undefined;
    },
    async compareAndSet<T>(key: string, expect: T | undefined, next: T) {
      if (store.get(key) !== expect) {
        return { applied: false, value: undefined, attempts: 1 };
      }
      store.set(key, next);
      return { applied: true, value: next, attempts: 1 };
    },
  };
  const origin = options.origin ?? LOG;
  const logPublicPem = origin === LOG ? LOG_KEY.publicPem : LOG2_KEY.publicPem;
  const witness = createTransparencyWitness({
    state,
    logs: { [origin]: logPublicPem },
    cosigner: createTransparencyCosigner({
      name: options.name, privateKey: options.key.privatePem, now: () => NOW_MS,
    }),
  });
  if (options.size !== null) {
    const signer = origin === LOG ? LOG_SIGNER : LOG2_SIGNER;
    const note = signer.signCheckpoint({
      treeSize: options.size,
      rootHash: options.rootHash ?? rootHex(options.size),
    });
    const response = await witness.handle({
      method: 'POST', path: '/add-checkpoint', body: addBody(0, [], note),
    });
    assert.equal(response.status, 200);
  }
  const server = await startTransparencyWitnessServer({ witness });
  return { server, witness };
}

function realHop(): EgressHop {
  return (request) => new Promise((resolve, reject) => {
    const target = new URL(request.url);
    const address = request.pinned[0]?.address ?? target.hostname;
    const req = httpRequest({
      host: address,
      port: Number(target.port || (target.protocol === 'https:' ? 443 : 80)),
      path: `${target.pathname}${target.search}`,
      method: request.method,
      headers: { ...request.headers, host: target.host },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (request.body !== null) req.write(Buffer.from(request.body));
    req.end();
  });
}

function recordingGuard(
  calls: EgressAuthorizeArgs[], denyHost: string | null = null,
): EgressGuard {
  return {
    async authorize(args = {}) {
      calls.push(args);
      const target = new URL(String(args.url));
      if (denyHost !== null && target.hostname === denyHost) {
        throw new SandboxError(SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED, 'denied by test guard');
      }
      return {
        allowed: true,
        via: 'whitelist',
        host: target.hostname,
        port: Number(target.port || 80),
        method: String(args.method),
        pinned: Object.freeze([Object.freeze({ address: '127.0.0.1', family: 4 })]),
      };
    },
  };
}

function observationOf(
  poll: TransparencyGossipPollResult, source: string,
): TransparencyGossipSourceResult {
  const found = poll.observations.find((entry) => entry.source === source);
  assert.ok(found, `missing observation for ${source}`);
  return found;
}

function validOptions(): Record<string, unknown> {
  return {
    logs: { [LOG]: LOG_KEY.publicPem },
    sources: [{ id: 'w1', baseUrl: 'https://witness.example/w1', origins: [LOG] }],
    fetch: {
      fetch: async () => ({ status: 404, body: new Uint8Array(0), truncated: false }),
    },
    runId: 'gossip-config',
  };
}

test('gossip client polls real witness servers through the egress fetcher', async () => {
  const w1 = await startWitness({ name: W1_NAME, key: W1_KEY, size: 4 });
  const w2 = await startWitness({ name: W2_NAME, key: W2_KEY, size: 8 });
  const calls: EgressAuthorizeArgs[] = [];
  const fetcher = createEgressFetch({ guard: recordingGuard(calls), hop: realHop() });
  const client = createTransparencyGossipClient({
    logs: { [LOG]: LOG_KEY.publicPem },
    sources: [
      { id: 'w1', baseUrl: w1.server.url, origins: [LOG] },
      { id: 'w2', baseUrl: `${w2.server.url}/`, origins: [LOG] },
    ],
    fetch: fetcher,
    runId: 'gossip-run-1',
  });
  try {
    const first = await client.poll();
    assert.equal(first.observations.length, 2);
    assert.deepEqual(first.evidence, []);

    const one = observationOf(first, 'w1');
    assert.equal(one.origin, LOG);
    assert.equal(one.url, `${w1.server.url}/${transparencyOriginHash(LOG)}/checkpoint`);
    assert.equal(one.status, 'observed');
    assert.equal(one.httpStatus, 200);
    assert.equal(one.code, null);
    assert.equal(one.result?.status, 'accepted');
    assert.deepEqual(one.result?.checkpoint, { origin: LOG, treeSize: 4, rootHash: rootHex(4) });

    const two = observationOf(first, 'w2');
    assert.equal(two.url, `${w2.server.url}/${transparencyOriginHash(LOG)}/checkpoint`);
    assert.equal(two.status, 'observed');
    assert.equal(two.httpStatus, 200);
    assert.equal(two.code, null);
    assert.equal(two.result?.status, 'unproven');
    assert.deepEqual(client.head(LOG), { origin: LOG, treeSize: 4, rootHash: rootHex(4) });
    assert.deepEqual(client.evidence(), []);

    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0]!.runId, 'gossip-run-1');
    assert.equal(calls[0]!.method, 'GET');
    assert.equal(calls[0]!.url, one.url);
    assert.equal(calls[0]!.tenant, undefined);
    assert.equal(calls[1]!.url, two.url);
    assert.equal(calls[1]!.tenant, undefined);

    const second = await client.poll();
    assert.equal(observationOf(second, 'w1').result?.status, 'consistent');
    assert.equal(observationOf(second, 'w2').result?.status, 'unproven');
    assert.equal(client.head(LOG)?.treeSize, 4);
  } finally {
    await w1.server.close();
    await w2.server.close();
  }
});

test('gossip client rejects malformed options, sources, and bounds', () => {
  assert.deepEqual({ ...TRANSPARENCY_GOSSIP_DEFAULTS }, {
    maxNoteBytes: 65_536, maxSources: 64, maxOrigins: 256,
  });
  assert.equal(TRANSPARENCY_GOSSIP_MAX_NOTE_BYTES, 1_048_576);

  const withChange = (changes: Record<string, unknown>): unknown => ({
    ...validOptions(), ...changes,
  });
  const source = (overrides: Record<string, unknown>): unknown =>
    withChange({
      sources: [{
        id: 'w1', baseUrl: 'https://witness.example/w1', origins: [LOG], ...overrides,
      }],
    });

  const cases: Array<[string, unknown]> = [
    ['null options', null],
    ['string options', 'options'],
    ['array options', []],
    ['unknown option', withChange({ extra: 1 })],
    ['null logs', withChange({ logs: null })],
    ['empty logs', withChange({ logs: {} })],
    ['non-string log key', withChange({ logs: { [LOG]: 42 } })],
    ['empty log key array', withChange({ logs: { [LOG]: [] } })],
    ['missing sources', (() => {
      const copy = validOptions();
      delete copy.sources;
      return copy;
    })()],
    ['non-array sources', withChange({ sources: 'sources' })],
    ['empty sources', withChange({ sources: [] })],
    ['too many sources', withChange({
      sources: Array.from({ length: 65 }, (_, index) => ({
        id: `s${index}`, baseUrl: 'https://witness.example', origins: [LOG],
      })),
    })],
    ['null source entry', withChange({ sources: [null] })],
    ['source without required keys', withChange({ sources: [{}] })],
    ['source with unknown key', withChange({
      sources: [{
        id: 'w1', baseUrl: 'https://witness.example/w1', origins: [LOG], extra: 1,
      }],
    })],
    ['non-string source id', source({ id: 42 })],
    ['empty source id', source({ id: '' })],
    ['oversized source id', source({ id: 'a'.repeat(257) })],
    ['control source id', source({ id: 'a\u0000b' })],
    ['duplicate source ids', withChange({
      sources: [
        { id: 'dup', baseUrl: 'https://witness.example/a', origins: [LOG] },
        { id: 'dup', baseUrl: 'https://witness.example/b', origins: [LOG] },
      ],
    })],
    ['non-string baseUrl', source({ baseUrl: 42 })],
    ['empty baseUrl', source({ baseUrl: '' })],
    ['relative baseUrl', source({ baseUrl: '/relative' })],
    ['non-http baseUrl', source({ baseUrl: 'ftp://witness.example' })],
    ['username baseUrl', source({ baseUrl: 'https://user@witness.example' })],
    ['password baseUrl', source({ baseUrl: 'https://:secret@witness.example' })],
    ['query baseUrl', source({ baseUrl: 'https://witness.example/?a=1' })],
    ['fragment baseUrl', source({ baseUrl: 'https://witness.example/#frag' })],
    ['non-array origins', source({ origins: 'origins' })],
    ['empty origins', source({ origins: [] })],
    ['too many origins', source({
      origins: Array.from({ length: 257 }, (_, index) => `log.${index}`),
    })],
    ['non-string origin', source({ origins: [42] })],
    ['unknown origin', source({ origins: ['unknown.log'] })],
    ['duplicate origin', source({ origins: [LOG, LOG] })],
    ['null fetch', withChange({ fetch: null })],
    ['fetch without method', withChange({ fetch: {} })],
    ['fetch method not callable', withChange({ fetch: { fetch: 42 } })],
    ['non-string runId', withChange({ runId: 42 })],
    ['empty runId', withChange({ runId: '' })],
    ['blank runId', withChange({ runId: '   ' })],
    ['non-string tenant', withChange({ tenant: 42 })],
    ['empty tenant', withChange({ tenant: '' })],
    ['blank tenant', withChange({ tenant: '   ' })],
    ['low maxNoteBytes', withChange({ maxNoteBytes: 255 })],
    ['high maxNoteBytes', withChange({ maxNoteBytes: TRANSPARENCY_GOSSIP_MAX_NOTE_BYTES + 1 })],
    ['fractional maxNoteBytes', withChange({ maxNoteBytes: 1.5 })],
    ['string maxNoteBytes', withChange({ maxNoteBytes: '512' })],
    ['non-function now', withChange({ now: 42 })],
    ['non-function proof', withChange({ proof: 42 })],
  ];
  for (const [label, value] of cases) {
    assert.throws(
      () => createTransparencyGossipClient(value as never), isCode(MALFORMED), label,
    );
  }

  const accepted = createTransparencyGossipClient({
    ...validOptions(), tenant: null, maxNoteBytes: 256, now: () => NOW_MS, proof: () => null,
  } as never);
  assert.equal(typeof accepted.poll, 'function');
  const upper = createTransparencyGossipClient({
    ...validOptions(), maxNoteBytes: TRANSPARENCY_GOSSIP_MAX_NOTE_BYTES,
  } as never);
  assert.equal(typeof upper.poll, 'function');

  const manyLogs: Record<string, string> = {};
  for (let index = 0; index < TRANSPARENCY_GOSSIP_DEFAULTS.maxOrigins; index += 1) {
    manyLogs[`log.${index}.example`] = LOG_KEY.publicPem;
  }
  const manyOrigins = Object.keys(manyLogs);
  const broad = createTransparencyGossipClient({
    ...validOptions(),
    logs: manyLogs,
    sources: [
      { id: 'all', baseUrl: 'https://witness.example', origins: manyOrigins },
      ...Array.from({ length: TRANSPARENCY_GOSSIP_DEFAULTS.maxSources - 1 }, (_, index) => ({
        id: `s${index}`,
        baseUrl: `https://witness-${index}.example`,
        origins: [manyOrigins[index]!],
      })),
    ],
  } as never);
  assert.equal(typeof broad.poll, 'function');
});

test('gossip client isolates HTTP, network, and encoding failures per source', async () => {
  const good = await startWitness({ name: W1_NAME, key: W1_KEY, size: 4 });
  const empty = await startWitness({ name: W2_NAME, key: W2_KEY, size: null });
  const probe = createHttpServer();
  const probePort = await new Promise<number>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => resolve((probe.address() as AddressInfo).port));
  });
  await new Promise<void>((resolve) => { probe.close(() => resolve()); });
  const refusedUrl = `http://127.0.0.1:${probePort}`;

  const peer = createHttpServer((req, res) => {
    const path = req.url ?? '';
    if (path.startsWith('/err500/')) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('internal error\n');
    } else if (path.startsWith('/bad-utf8/')) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(Buffer.from([0xFF, 0xFE, 0xFD]));
    } else if (path.startsWith('/bad-note/')) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('not a signed note\n');
    } else if (path.startsWith('/oversized/')) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('a'.repeat(70_000));
    } else {
      res.writeHead(418, { 'content-type': 'text/plain' });
      res.end('teapot\n');
    }
  });
  await new Promise<void>((resolve) => peer.listen(0, '127.0.0.1', () => resolve()));
  const peerUrl = `http://127.0.0.1:${(peer.address() as AddressInfo).port}`;

  const calls: EgressAuthorizeArgs[] = [];
  const fetcher = createEgressFetch({
    guard: recordingGuard(calls, 'denied.example'), hop: realHop(), maxBytes: 100_000,
  });
  try {
    const client = createTransparencyGossipClient({
      logs: { [LOG]: LOG_KEY.publicPem },
      sources: [
        { id: 'good', baseUrl: good.server.url, origins: [LOG] },
        { id: 'missing', baseUrl: empty.server.url, origins: [LOG] },
        { id: 'err500', baseUrl: `${peerUrl}/err500`, origins: [LOG] },
        { id: 'bad-utf8', baseUrl: `${peerUrl}/bad-utf8`, origins: [LOG] },
        { id: 'bad-note', baseUrl: `${peerUrl}/bad-note`, origins: [LOG] },
        { id: 'oversized', baseUrl: `${peerUrl}/oversized`, origins: [LOG] },
        { id: 'refused', baseUrl: refusedUrl, origins: [LOG] },
        { id: 'denied', baseUrl: 'https://denied.example/w1', origins: [LOG] },
      ],
      fetch: fetcher,
      runId: 'gossip-failures',
    });
    const poll = await client.poll();
    assert.equal(poll.observations.length, 8);

    const goodResult = observationOf(poll, 'good');
    assert.equal(goodResult.status, 'observed');
    assert.equal(goodResult.result?.status, 'accepted');
    assert.deepEqual(client.head(LOG), { origin: LOG, treeSize: 4, rootHash: rootHex(4) });

    const missing = observationOf(poll, 'missing');
    assert.deepEqual([missing.status, missing.httpStatus, missing.code, missing.result],
      ['unavailable', 404, HTTP, null]);

    const serverError = observationOf(poll, 'err500');
    assert.deepEqual([serverError.status, serverError.httpStatus, serverError.code],
      ['unavailable', 500, HTTP]);

    const badUtf8 = observationOf(poll, 'bad-utf8');
    assert.deepEqual([badUtf8.status, badUtf8.httpStatus, badUtf8.code, badUtf8.result],
      ['invalid', 200, INVALID, null]);

    const badNote = observationOf(poll, 'bad-note');
    assert.deepEqual([badNote.status, badNote.httpStatus, badNote.code, badNote.result],
      ['invalid', 200, MALFORMED, null]);

    const oversized = observationOf(poll, 'oversized');
    assert.deepEqual([oversized.status, oversized.httpStatus, oversized.code],
      ['unavailable', 200, TOO_LARGE]);

    const refused = observationOf(poll, 'refused');
    assert.deepEqual([refused.status, refused.httpStatus, refused.code],
      ['unavailable', null, FETCH]);

    const denied = observationOf(poll, 'denied');
    assert.deepEqual([denied.status, denied.httpStatus, denied.code],
      ['unavailable', null, SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED]);

    assert.deepEqual(poll.evidence, []);

    const truncatedClient = createTransparencyGossipClient({
      logs: { [LOG]: LOG_KEY.publicPem },
      sources: [{ id: 'w1', baseUrl: good.server.url, origins: [LOG] }],
      fetch: createEgressFetch({ guard: recordingGuard([]), hop: realHop(), maxBytes: 64 }),
      runId: 'gossip-truncated',
    });
    const truncated = await truncatedClient.poll();
    const truncatedResult = observationOf(truncated, 'w1');
    assert.deepEqual([truncatedResult.status, truncatedResult.httpStatus, truncatedResult.code],
      ['unavailable', 200, TOO_LARGE]);
  } finally {
    await good.server.close();
    await empty.server.close();
    await new Promise<void>((resolve) => {
      peer.close(() => resolve());
      peer.closeAllConnections();
    });
  }
});

test('gossip client upgrades unproven heads with a proof provider and detects split views', async () => {
  const w1 = await startWitness({ name: W1_NAME, key: W1_KEY, size: 4 });
  const w2 = await startWitness({ name: W2_NAME, key: W2_KEY, size: 8 });
  const w3 = await startWitness({
    name: W3_NAME, key: W3_KEY, size: 8, rootHash: 'cd'.repeat(32),
  });
  const fetcher = createEgressFetch({ guard: recordingGuard([]), hop: realHop() });
  try {
    const requests: TransparencyGossipProofRequest[] = [];
    const client = createTransparencyGossipClient({
      logs: { [LOG]: LOG_KEY.publicPem },
      sources: [
        { id: 'w1', baseUrl: w1.server.url, origins: [LOG] },
        { id: 'w2', baseUrl: w2.server.url, origins: [LOG] },
      ],
      fetch: fetcher,
      runId: 'gossip-proof',
      now: () => NOW_MS,
      proof: (request) => {
        requests.push(request);
        return {
          first: request.from.treeSize,
          second: request.to.treeSize,
          path: consistencyPath(request.from.treeSize, request.to.treeSize)
            .map((node) => node.toString('base64')),
        };
      },
    });
    const first = await client.poll();
    assert.equal(observationOf(first, 'w1').result?.status, 'accepted');
    assert.equal(observationOf(first, 'w2').result?.status, 'consistent');
    assert.deepEqual(requests.map((entry) => [entry.from.treeSize, entry.to.treeSize]), [[4, 8]]);
    assert.deepEqual(requests[0]!.from, { origin: LOG, treeSize: 4, rootHash: rootHex(4) });
    assert.deepEqual(requests[0]!.to, { origin: LOG, treeSize: 8, rootHash: rootHex(8) });
    assert.deepEqual(client.head(LOG), { origin: LOG, treeSize: 8, rootHash: rootHex(8) });

    const second = await client.poll();
    assert.equal(observationOf(second, 'w1').result?.status, 'stale');
    assert.equal(observationOf(second, 'w2').result?.status, 'consistent');
    assert.deepEqual(requests.map((entry) => [entry.from.treeSize, entry.to.treeSize]),
      [[4, 8], [4, 8]]);
    assert.equal(requests[1]!.from.rootHash, rootHex(4));
    assert.equal(requests[1]!.to.rootHash, rootHex(8));
    assert.equal(client.head(LOG)?.treeSize, 8);

    const sources = [
      { id: 'w1', baseUrl: w1.server.url, origins: [LOG] },
      { id: 'w2', baseUrl: w2.server.url, origins: [LOG] },
    ];
    const base = {
      logs: { [LOG]: LOG_KEY.publicPem },
      sources,
      fetch: fetcher,
      runId: 'gossip-proof-variants',
      now: () => NOW_MS,
    };
    for (const value of [null, undefined]) {
      let called = 0;
      const variant = createTransparencyGossipClient({
        ...base,
        proof: () => {
          called += 1;
          return value;
        },
      });
      const poll = await variant.poll();
      assert.equal(observationOf(poll, 'w1').result?.status, 'accepted');
      assert.equal(observationOf(poll, 'w2').result?.status, 'unproven');
      assert.equal(called, 1);
      assert.equal(variant.head(LOG)?.treeSize, 4);
    }

    const throwing = createTransparencyGossipClient({
      ...base, proof: () => { throw new Error('proof backend unavailable'); },
    });
    const thrown = await throwing.poll();
    const thrownResult = observationOf(thrown, 'w2');
    assert.deepEqual([thrownResult.status, thrownResult.httpStatus, thrownResult.code],
      ['invalid', 200, PROOF]);
    assert.equal(thrownResult.result, null);
    assert.equal(throwing.head(LOG)?.treeSize, 4);

    const badRange = createTransparencyGossipClient({
      ...base, proof: () => ({ first: 3, second: 8, path: [] }),
    });
    const rangePoll = await badRange.poll();
    assert.deepEqual(
      [observationOf(rangePoll, 'w2').status, observationOf(rangePoll, 'w2').code],
      ['invalid', MALFORMED],
    );

    const badShape = createTransparencyGossipClient({
      ...base, proof: () => 42 as never,
    });
    const shapePoll = await badShape.poll();
    assert.deepEqual(
      [observationOf(shapePoll, 'w2').status, observationOf(shapePoll, 'w2').code],
      ['invalid', MALFORMED],
    );

    const wrongPath = createTransparencyGossipClient({
      ...base, proof: () => ({ first: 4, second: 8, path: [] }),
    });
    const pathPoll = await wrongPath.poll();
    assert.equal(observationOf(pathPoll, 'w2').result?.status, 'equivocation');
    assert.equal(pathPoll.evidence.length, 1);
    assert.equal(pathPoll.evidence[0]!.reason, 'inconsistent-consistency-proof');
    assert.equal(wrongPath.head(LOG)?.treeSize, 4);

    const hostile = new Proxy({}, {
      ownKeys() { throw new Error('proof getter exploded'); },
    });
    const hostileProvider = createTransparencyGossipClient({
      ...base, proof: () => hostile as never,
    });
    const hostilePoll = await hostileProvider.poll();
    assert.deepEqual(
      [observationOf(hostilePoll, 'w2').status, observationOf(hostilePoll, 'w2').code],
      ['invalid', INVALID],
    );

    const split = createTransparencyGossipClient({
      logs: { [LOG]: LOG_KEY.publicPem },
      sources: [
        { id: 'w2', baseUrl: w2.server.url, origins: [LOG] },
        { id: 'w3', baseUrl: w3.server.url, origins: [LOG] },
      ],
      fetch: fetcher,
      runId: 'gossip-split',
      now: () => NOW_MS,
    });
    const splitPoll = await split.poll();
    assert.equal(observationOf(splitPoll, 'w2').result?.status, 'accepted');
    const splitResult = observationOf(splitPoll, 'w3');
    assert.equal(splitResult.result?.status, 'equivocation');
    assert.equal(splitResult.result?.evidence?.reason, 'root-mismatch');
    assert.equal(splitResult.result?.evidence?.first.source, 'w2');
    assert.equal(splitResult.result?.evidence?.second.source, 'w3');
    assert.equal(splitResult.result?.evidence?.detectedAt, new Date(NOW_MS).toISOString());
    assert.equal(split.evidence().length, 1);
    assert.equal(split.evidence()[0]!.origin, LOG);
    assert.equal(split.head(LOG)?.treeSize, 8);
  } finally {
    await w1.server.close();
    await w2.server.close();
    await w3.server.close();
  }
});

test('gossip client serializes concurrent polls and rejects malformed fetcher results', async () => {
  const w1 = await startWitness({ name: W1_NAME, key: W1_KEY, size: 4 });
  try {
    const client = createTransparencyGossipClient({
      logs: { [LOG]: LOG_KEY.publicPem },
      sources: [{ id: 'w1', baseUrl: w1.server.url, origins: [LOG] }],
      fetch: createEgressFetch({ guard: recordingGuard([]), hop: realHop() }),
      runId: 'gossip-concurrent',
    });
    const [a, b] = await Promise.all([client.poll(), client.poll()]);
    assert.equal(observationOf(a, 'w1').result?.status, 'accepted');
    assert.equal(observationOf(b, 'w1').result?.status, 'consistent');
    assert.equal(client.head(LOG)?.treeSize, 4);
  } finally {
    await w1.server.close();
  }

  const malformed: unknown[] = [
    null,
    42,
    {},
    { status: 200.5, body: new Uint8Array(0), truncated: false },
    { status: 99, body: new Uint8Array(0), truncated: false },
    { status: 600, body: new Uint8Array(0), truncated: false },
    { status: 200, body: 'text', truncated: false },
    { status: 200, body: new Uint8Array(0), truncated: 'no' },
  ];
  for (const [index, response] of malformed.entries()) {
    const client = createTransparencyGossipClient({
      logs: { [LOG]: LOG_KEY.publicPem },
      sources: [{ id: 'w1', baseUrl: 'https://witness.example/w1', origins: [LOG] }],
      fetch: { fetch: async () => response } as unknown as EgressFetcher,
      runId: 'gossip-malformed',
    });
    const poll = await client.poll();
    const only = observationOf(poll, 'w1');
    assert.equal(only.status, 'invalid', `case ${index}`);
    assert.equal(only.httpStatus, null, `case ${index}`);
    assert.equal(only.code, INVALID, `case ${index}`);
    assert.equal(only.result, null, `case ${index}`);
    assert.equal(client.head(LOG), null, `case ${index}`);
  }

  const emptyNote = createTransparencyGossipClient({
    logs: { [LOG]: LOG_KEY.publicPem },
    sources: [{ id: 'w1', baseUrl: 'https://witness.example/w1', origins: [LOG] }],
    fetch: {
      fetch: async () => ({ status: 200, body: new Uint8Array(0), truncated: false }),
    } as unknown as EgressFetcher,
    runId: 'gossip-empty-note',
  });
  const emptyPoll = await emptyNote.poll();
  assert.deepEqual(
    [observationOf(emptyPoll, 'w1').status, observationOf(emptyPoll, 'w1').httpStatus,
      observationOf(emptyPoll, 'w1').code],
    ['invalid', 200, MALFORMED],
  );
});

test('gossip client keeps source base paths and forwards tenant and accept headers', async () => {
  const seen: Array<{ url: string; method: string; accept: string | undefined }> = [];
  const peer = createHttpServer((req, res) => {
    seen.push({
      url: req.url ?? '', method: req.method ?? '', accept: req.headers.accept,
    });
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found\n');
  });
  await new Promise<void>((resolve) => peer.listen(0, '127.0.0.1', () => resolve()));
  const port = (peer.address() as AddressInfo).port;
  const calls: EgressAuthorizeArgs[] = [];
  try {
    const client = createTransparencyGossipClient({
      logs: { [LOG]: LOG_KEY.publicPem, [LOG2]: LOG2_KEY.publicPem },
      sources: [{
        id: 'mirror', baseUrl: `http://127.0.0.1:${port}/base/`, origins: [LOG, LOG2],
      }],
      fetch: createEgressFetch({ guard: recordingGuard(calls), hop: realHop() }),
      runId: 'gossip-tenant',
      tenant: 'tenant-a',
      maxNoteBytes: 256,
      now: () => NOW_MS,
      proof: () => null,
    });
    const poll = await client.poll();
    assert.equal(poll.observations.length, 2);
    const first = poll.observations[0]!;
    const second = poll.observations[1]!;
    assert.equal(first.origin, LOG);
    assert.equal(first.url,
      `http://127.0.0.1:${port}/base/${transparencyOriginHash(LOG)}/checkpoint`);
    assert.equal(second.origin, LOG2);
    assert.equal(second.url,
      `http://127.0.0.1:${port}/base/${transparencyOriginHash(LOG2)}/checkpoint`);
    assert.deepEqual([first.status, first.httpStatus, first.code, first.result],
      ['unavailable', 404, HTTP, null]);
    assert.deepEqual([second.status, second.httpStatus, second.code, second.result],
      ['unavailable', 404, HTTP, null]);
    assert.deepEqual(
      seen.map((entry) => entry.url).sort(),
      [
        `/base/${transparencyOriginHash(LOG)}/checkpoint`,
        `/base/${transparencyOriginHash(LOG2)}/checkpoint`,
      ].sort(),
    );
    assert.equal(seen[0]!.method, 'GET');
    assert.equal(seen[0]!.accept, 'text/plain');
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.tenant, 'tenant-a');
    assert.equal(calls[0]!.runId, 'gossip-tenant');
    assert.equal(calls[0]!.method, 'GET');
    assert.equal(client.head(LOG), null);
  } finally {
    await new Promise<void>((resolve) => {
      peer.close(() => resolve());
      peer.closeAllConnections();
    });
  }
});
