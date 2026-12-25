import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FEDERATION_DELEGATE_KIND, FEDERATION_ERRORS, createFederationAgentDelegate, createSite,
  federationDelegateRequestInvalid,
} from '../dist/index.js';
import type { FederationAgentDelegateRequest, FederationSite } from '../dist/index.js';

const asValue = <T>(value: unknown): T => value as unknown as T;
const hex = (char: string): string => char.repeat(64);
const isCode = (code: string) => (error: unknown): boolean => {
  assert.equal((error as { code?: unknown }).code, code);
  return true;
};
const config = isCode(FEDERATION_ERRORS.CONFIG);

const request = (overrides: Record<string, unknown> = {}): FederationAgentDelegateRequest => asValue<FederationAgentDelegateRequest>({
  opId: hex('a'),
  runId: 'run-1',
  pc: 0,
  step: { pc: 0, id: 's0', kind: 'call' },
  effect: { type: 'tool', tool: 'add', args: { a: 1, b: 2 } },
  ...overrides,
});

test('federation delegate rejects malformed options with a configuration code', () => {
  const site = createSite();
  const execute = () => ({ ok: true, value: 1 });
  assert.throws(() => createFederationAgentDelegate(undefined as never), config);
  assert.throws(() => createFederationAgentDelegate({ site, execute: undefined } as never), config);
  assert.throws(() => createFederationAgentDelegate({ site: null, execute } as never), config);
  assert.throws(() => createFederationAgentDelegate({ site: {}, execute } as never), config);
  for (const maxCached of [-1, 1.5, '2']) {
    assert.throws(() => createFederationAgentDelegate({ site, execute, maxCached } as never), config);
  }
  const port = createFederationAgentDelegate({ site, execute });
  assert.equal(typeof port.delegate, 'function');
});

test('federation delegate validates the closed envelope and the session before touching the site', async () => {
  const site = createSite();
  let calls = 0;
  const port = createFederationAgentDelegate({ site, execute: () => { calls += 1; return { ok: true, value: 1 }; } });
  const wrongKey = { ...request() } as Record<string, unknown>;
  const effect = wrongKey.effect;
  delete wrongKey.effect;
  wrongKey.effects = effect;
  const invalid = [
    null,
    [],
    request({ extra: true }),
    wrongKey,
    request({ opId: 'A'.repeat(64) }),
    request({ opId: 'abc' }),
    request({ runId: ' ' }),
    request({ pc: -1 }),
    request({ pc: 1.5 }),
    request({ step: null }),
    request({ step: [] }),
    request({ effect: null }),
    request({ effect: { type: 'http' } }),
    request({ effect: {} }),
  ];
  for (const input of invalid) {
    assert.match(federationDelegateRequestInvalid(input) ?? '', /./);
    assert.deepEqual(await port.delegate(asValue(input), 'sess-1'), {
      ok: false, code: FEDERATION_ERRORS.DELEGATE_INPUT,
    });
  }
  assert.equal(federationDelegateRequestInvalid(request()), null);
  assert.deepEqual(await port.delegate(request(), ' '), { ok: false, code: FEDERATION_ERRORS.DELEGATE_INPUT });
  assert.deepEqual(await port.delegate(request(), ''), { ok: false, code: FEDERATION_ERRORS.DELEGATE_INPUT });
  assert.equal(calls, 0);
  assert.equal(site.entries().length, 0);
});

test('a successful delegation appends one home entry and reports its lsn and digest as authority', async () => {
  const site = createSite({ epoch: 2 });
  const seen: Array<{ request: FederationAgentDelegateRequest; session: string }> = [];
  const port = createFederationAgentDelegate({
    site,
    execute: (input, session) => {
      seen.push({ request: input, session });
      return { ok: true, value: { tool: input.effect.tool, args: input.effect.args } };
    },
  });
  const first = await port.delegate(request(), 'sess-7');
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.deepEqual(first.value, { tool: 'add', args: { a: 1, b: 2 } });
  assert.deepEqual(seen, [{ request: request(), session: 'sess-7' }]);
  const entries = site.entries();
  assert.equal(entries.length, 1);
  assert.equal(first.authority.position, entries[0]!.reference.lsn);
  assert.equal(first.authority.digest, entries[0]!.reference.digest);
  assert.match(first.authority.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(entries[0]!.content, {
    kind: FEDERATION_DELEGATE_KIND,
    opId: hex('a'),
    runId: 'run-1',
    pc: 0,
    effectType: 'tool',
    idempotency: { key: `${FEDERATION_DELEGATE_KIND}:${hex('a')}`, scope: 'intent' },
    value: { tool: 'add', args: { a: 1, b: 2 } },
  });
  const replay = await port.delegate(request(), 'sess-other');
  assert.deepEqual(replay, first);
  assert.equal(seen.length, 1);
  assert.equal(site.entries().length, 1);
});

test('a replay with caching disabled still reads the committed entry instead of executing again', async () => {
  const site = createSite();
  let calls = 0;
  const port = createFederationAgentDelegate({
    site,
    maxCached: 0,
    execute: () => { calls += 1; return { ok: true, value: { calls } }; },
  });
  const first = await port.delegate(request(), 'sess-1');
  const second = await port.delegate(request(), 'sess-1');
  assert.deepEqual(second, first);
  assert.equal(calls, 1);
  assert.equal(site.entries().length, 1);

  // A full cache evicts the oldest receipt; the log still replays it.
  const boundedSite = createSite();
  let boundedCalls = 0;
  const bounded = createFederationAgentDelegate({
    site: boundedSite,
    maxCached: 1,
    execute: () => { boundedCalls += 1; return { ok: true, value: { boundedCalls } }; },
  });
  const one = await bounded.delegate(request({ opId: hex('1') }), 'sess-1');
  await bounded.delegate(request({ opId: hex('2') }), 'sess-1');
  const replayed = await bounded.delegate(request({ opId: hex('1') }), 'sess-1');
  assert.deepEqual(replayed, one);
  assert.equal(boundedCalls, 2);
  assert.equal(boundedSite.entries().length, 2);
});

test('concurrent delegations for one operation key share a single in-flight execution', async () => {
  const site = createSite();
  let calls = 0;
  let release!: (value: unknown) => void;
  const gate = new Promise((resolve) => { release = resolve; });
  const port = createFederationAgentDelegate({
    site,
    execute: async () => {
      calls += 1;
      await gate;
      return { ok: true, value: { nested: [1, null, 'x'] } };
    },
  });
  const first = port.delegate(request(), 'sess-1');
  const second = port.delegate(request(), 'sess-1');
  assert.equal(calls, 1);
  release(undefined);
  const [left, right] = await Promise.all([first, second]);
  assert.deepEqual(left, right);
  assert.equal(left.ok, true);
  assert.equal(calls, 1);
  assert.equal(site.entries().length, 1);
});

test('refusals, non-envelopes and executor throws map to closed codes without appending', async () => {
  const site = createSite();
  let calls = 0;
  const execute = (input: FederationAgentDelegateRequest): unknown => {
    calls += 1;
    if (input.opId === hex('1')) return { ok: false, code: 'E_TOOL_DENIED' };
    if (input.opId === hex('2')) return { ok: false, code: ' ' };
    if (input.opId === hex('3')) return { ok: false };
    if (input.opId === hex('4')) return null;
    return { ok: 'yes' };
  };
  const port = createFederationAgentDelegate({ site, execute });
  assert.deepEqual(await port.delegate(request({ opId: hex('1') }), 'sess-1'), { ok: false, code: 'E_TOOL_DENIED' });
  assert.deepEqual(await port.delegate(request({ opId: hex('1') }), 'sess-1'), { ok: false, code: 'E_TOOL_DENIED' });
  assert.equal(calls, 2, 'a refusal is not cached');
  assert.deepEqual(await port.delegate(request({ opId: hex('2') }), 'sess-1'), {
    ok: false, code: FEDERATION_ERRORS.DELEGATE_FAILED,
  });
  assert.deepEqual(await port.delegate(request({ opId: hex('3') }), 'sess-1'), {
    ok: false, code: FEDERATION_ERRORS.DELEGATE_FAILED,
  });
  assert.deepEqual(await port.delegate(request({ opId: hex('4') }), 'sess-1'), {
    ok: false, code: FEDERATION_ERRORS.DELEGATE_RESULT,
  });
  assert.deepEqual(await port.delegate(request({ opId: hex('5') }), 'sess-1'), {
    ok: false, code: FEDERATION_ERRORS.DELEGATE_RESULT,
  });

  const coded = createFederationAgentDelegate({
    site,
    execute: () => { throw new FederationErrorStub('E_CUSTOM_DENIED'); },
  });
  assert.deepEqual(await coded.delegate(request({ opId: hex('6') }), 'sess-1'), { ok: false, code: 'E_CUSTOM_DENIED' });
  const plain = createFederationAgentDelegate({
    site,
    execute: () => { throw new Error('boom'); },
  });
  assert.deepEqual(await plain.delegate(request({ opId: hex('7') }), 'sess-1'), {
    ok: false, code: FEDERATION_ERRORS.DELEGATE_FAILED,
  });
  assert.equal(site.entries().length, 0);
});

class FederationErrorStub extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

test('non-JSON executor values are refused and undefined is normalized to null', async () => {
  const site = createSite();
  const values: unknown[] = [undefined, 1n, () => undefined];
  const port = createFederationAgentDelegate({
    site,
    execute: () => ({ ok: true, value: values.shift() }),
  });
  const normalized = await port.delegate(request({ opId: hex('8') }), 'sess-1');
  assert.deepEqual(normalized, {
    ok: true,
    value: null,
    authority: (normalized as { authority: unknown }).authority,
  });
  assert.deepEqual(await port.delegate(request({ opId: hex('9') }), 'sess-1'), {
    ok: false, code: FEDERATION_ERRORS.DELEGATE_RESULT,
  });
  assert.deepEqual(await port.delegate(request({ opId: hex('b') }), 'sess-1'), {
    ok: false, code: FEDERATION_ERRORS.DELEGATE_RESULT,
  });
  assert.equal(site.entries().length, 1);
});

test('append failures preserve a federation code or fall back to the delegate failure code', async () => {
  const base = createSite();
  const coded: FederationSite = {
    ...base,
    append: () => { throw { code: FEDERATION_ERRORS.EPOCH_FENCED }; },
  };
  const portCoded = createFederationAgentDelegate({
    site: coded,
    execute: () => ({ ok: true, value: 1 }),
  });
  assert.deepEqual(await portCoded.delegate(request(), 'sess-1'), {
    ok: false, code: FEDERATION_ERRORS.EPOCH_FENCED,
  });
  const uncoded: FederationSite = {
    ...base,
    append: () => { throw new Error('disk full'); },
  };
  const portPlain = createFederationAgentDelegate({
    site: uncoded,
    execute: () => ({ ok: true, value: 1 }),
  });
  assert.deepEqual(await portPlain.delegate(request(), 'sess-1'), {
    ok: false, code: FEDERATION_ERRORS.DELEGATE_FAILED,
  });
});

test('a malformed committed record is reported instead of re-executing', async () => {
  const site = createSite();
  site.append(null);
  site.append({ kind: FEDERATION_DELEGATE_KIND, opId: hex('c'), value: 1 });
  site.append({ kind: FEDERATION_DELEGATE_KIND, opId: hex('a') });
  let calls = 0;
  const port = createFederationAgentDelegate({
    site,
    execute: () => { calls += 1; return { ok: true, value: 1 }; },
  });
  assert.deepEqual(await port.delegate(request(), 'sess-1'), {
    ok: false, code: FEDERATION_ERRORS.DELEGATE_RECORD,
  });
  assert.equal(calls, 0);
  assert.equal(site.entries().length, 3);
});

test('a mirror refuses delegation, including a demoted home with a cached receipt', async () => {
  const mirror = createSite({ role: 'mirror' });
  let mirrorCalls = 0;
  const mirrorPort = createFederationAgentDelegate({
    site: mirror,
    execute: () => { mirrorCalls += 1; return { ok: true, value: 1 }; },
  });
  assert.deepEqual(await mirrorPort.delegate(request(), 'sess-1'), {
    ok: false, code: FEDERATION_ERRORS.NOT_HOME,
  });
  assert.equal(mirrorCalls, 0);

  const home = createSite();
  let homeCalls = 0;
  const homePort = createFederationAgentDelegate({
    site: home,
    execute: () => { homeCalls += 1; return { ok: true, value: 1 }; },
  });
  assert.equal((await homePort.delegate(request(), 'sess-1')).ok, true);
  home.assumeMirror(2);
  assert.deepEqual(await homePort.delegate(request(), 'sess-1'), {
    ok: false, code: FEDERATION_ERRORS.NOT_HOME,
  });
  assert.equal(homeCalls, 1);
});

test('a promoted mirror replays the replicated receipt and then appends new effects as home', async () => {
  const home = createSite({ epoch: 1 });
  const mirror = createSite({ role: 'mirror', epoch: 1 });
  const homePort = createFederationAgentDelegate({
    site: home,
    execute: () => ({ ok: true, value: { origin: 'home', n: 1 } }),
  });
  const original = await homePort.delegate(request(), 'sess-1');
  assert.equal(original.ok, true);
  const entry = home.entries()[0]!;
  const applied = mirror.accept(entry.reference, entry.content);
  assert.equal(applied.applied, true);
  mirror.assumeHome(2);

  let mirrorCalls = 0;
  const mirrorPort = createFederationAgentDelegate({
    site: mirror,
    execute: () => { mirrorCalls += 1; return { ok: true, value: { origin: 'mirror', n: mirrorCalls } }; },
  });
  const replayed = await mirrorPort.delegate(request(), 'sess-1');
  assert.deepEqual(replayed, original);
  assert.equal(mirrorCalls, 0);

  const next = await mirrorPort.delegate(request({ opId: hex('d') }), 'sess-1');
  assert.equal(next.ok, true);
  if (!next.ok) return;
  assert.deepEqual(next.value, { origin: 'mirror', n: 1 });
  assert.equal(next.authority.position, 2);
  assert.equal(mirrorCalls, 1);
  assert.equal(mirror.entries().length, 2);
});
