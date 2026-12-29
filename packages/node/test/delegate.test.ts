import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createNodeStorage, createNodeAgentDelegate, nodeDelegateRequestInvalid, NODE_DELEGATE_KIND, NODE_ERRORS,
} from '../dist/index.js';
import type { NodeAgentDelegateRequest, NodeAgentDelegateResult } from '../dist/index.js';

const tmpJournal = (): string => join(mkdtempSync(join(tmpdir(), 'operon-delegate-')), 'journal.json');

const OP = 'a'.repeat(64);
const request = (overrides: Record<string, unknown> = {}): NodeAgentDelegateRequest => ({
  opId: OP,
  runId: 'run-1',
  pc: 1,
  step: { pc: 1, id: 's1', kind: 'call', tool: 'add' },
  effect: { type: 'tool', tool: 'add', args: { a: 1, b: 2 } },
  ...overrides,
}) as NodeAgentDelegateRequest;

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null | undefined)?.code;

test('createNodeAgentDelegate validates its options', () => {
  const storage = createNodeStorage({ file: tmpJournal() });
  const execute = () => ({ ok: true, value: null });
  for (const bad of [null, 'x', 7, []]) {
    assert.throws(() => createNodeAgentDelegate(bad as never), (error) => codeOf(error) === NODE_ERRORS.CONFIG);
  }
  assert.throws(() => createNodeAgentDelegate({ execute } as never), (error) => codeOf(error) === NODE_ERRORS.CONFIG);
  assert.throws(() => createNodeAgentDelegate({ storage: {}, execute } as never), (error) => codeOf(error) === NODE_ERRORS.CONFIG);
  assert.throws(() => createNodeAgentDelegate({ storage, execute: 'no' } as never), (error) => codeOf(error) === NODE_ERRORS.CONFIG);
  for (const epoch of [-1, 1.5, '1', null]) {
    assert.throws(() => createNodeAgentDelegate({ storage, execute, epoch } as never), (error) => codeOf(error) === NODE_ERRORS.CONFIG);
  }
  for (const maxCached of [-1, 1.5, '1', null]) {
    assert.throws(() => createNodeAgentDelegate({ storage, execute, maxCached } as never), (error) => codeOf(error) === NODE_ERRORS.CONFIG);
  }
  assert.equal(typeof createNodeAgentDelegate({ storage, execute, epoch: 1 }).delegate, 'function');
});

test('the delegate envelope validator reports every closed-field violation', () => {
  assert.equal(nodeDelegateRequestInvalid(request()), null);
  const cases: Array<[unknown, string]> = [
    [null, 'an object'],
    ['x', 'an object'],
    [[], 'an object'],
    [{ ...request(), extra: true }, 'exactly'],
    [{ ...request(), opId: 'short' }, 'opId'],
    [{ ...request(), opId: 'A'.repeat(64) }, 'opId'],
    [{ ...request(), opId: `a${'a'.repeat(63)}z` }, 'opId'],
    [{ ...request(), runId: '' }, 'runId'],
    [{ ...request(), runId: '  ' }, 'runId'],
    [{ ...request(), pc: -1 }, 'pc'],
    [{ ...request(), pc: 1.5 }, 'pc'],
    [{ ...request(), pc: '1' }, 'pc'],
    [{ ...request(), step: [] }, 'step'],
    [{ ...request(), effect: null }, 'effect'],
    [{ ...request(), effect: { tool: 'add' } }, 'effect type'],
    [{ ...request(), effect: { type: 'set' } }, 'effect type'],
  ];
  for (const [value, fragment] of cases) {
    const reason = nodeDelegateRequestInvalid(value);
    assert.ok(reason !== null && reason.includes(fragment), `${JSON.stringify(value)} -> ${String(reason)}`);
  }
});

test('the delegate refuses malformed envelopes and sessions before executing anything', async () => {
  const storage = createNodeStorage({ file: tmpJournal() });
  let calls = 0;
  const delegate = createNodeAgentDelegate({
    storage,
    execute: () => { calls += 1; return { ok: true, value: 1 }; },
  });
  assert.deepEqual(await delegate.delegate({} as never, 's1'), {
    ok: false, code: NODE_ERRORS.DELEGATE_INPUT,
  });
  assert.deepEqual(await delegate.delegate(request(), ''), {
    ok: false, code: NODE_ERRORS.DELEGATE_INPUT,
  });
  assert.deepEqual(await delegate.delegate(request(), '   '), {
    ok: false, code: NODE_ERRORS.DELEGATE_INPUT,
  });
  assert.equal(calls, 0);
  assert.equal((await storage.position()).position, 0);
});

test('a delegated effect is executed once, journaled with its value and reported with its authority', async () => {
  const storage = createNodeStorage({ file: tmpJournal() });
  const sessions: string[] = [];
  let calls = 0;
  const delegate = createNodeAgentDelegate({
    storage,
    execute: (req, session) => {
      calls += 1;
      sessions.push(session);
      return { ok: true, value: { tool: req.effect.tool, calls } };
    },
  });
  const first = await delegate.delegate(request(), 'sess-1');
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.deepEqual(first.value, { tool: 'add', calls: 1 });
  assert.equal(first.authority.position, 1);
  assert.match(first.authority.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(sessions, ['sess-1']);

  const record = (await storage.read({ after: 0 as never, limit: 10 })).records[0];
  assert.equal(record?.position, 1);
  assert.deepEqual(record?.body, {
    kind: NODE_DELEGATE_KIND,
    opId: OP,
    runId: 'run-1',
    pc: 1,
    effectType: 'tool',
    value: { tool: 'add', calls: 1 },
  });

  // A second call with the same operation key replays the committed value
  // without touching the executor and keeps the original authority.
  const replay = await delegate.delegate(request(), 'sess-1');
  assert.deepEqual(replay, first);
  assert.equal(calls, 1);
  assert.equal((await storage.position()).position, 1);
});

test('a delegated run effect is accepted and an omitted value is journaled as null', async () => {
  const storage = createNodeStorage({ file: tmpJournal() });
  const delegate = createNodeAgentDelegate({
    storage,
    execute: () => ({ ok: true }),
  });
  const result = await delegate.delegate(request({ effect: { type: 'run', program: 'p' } }), 's');
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value, null);
  assert.equal(result.authority.position, 1);
});

test('concurrent calls for one operation key share one execution', async () => {
  const storage = createNodeStorage({ file: tmpJournal() });
  let calls = 0;
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const delegate = createNodeAgentDelegate({
    storage,
    execute: async () => {
      calls += 1;
      await gate;
      return { ok: true, value: calls };
    },
  });
  const first = delegate.delegate(request(), 's');
  const second = delegate.delegate(request(), 's');
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.deepEqual(a, b);
  assert.equal(a.ok, true);
  if (a.ok) assert.equal(a.value, 1);
});

test('a replay after a restart recovers the committed value from the journal', async () => {
  const file = tmpJournal();
  const firstStore = createNodeStorage({ file });
  let calls = 0;
  const first = createNodeAgentDelegate({
    storage: firstStore,
    execute: () => { calls += 1; return { ok: true, value: { score: 7 } }; },
  });
  const original = await first.delegate(request(), 's');
  assert.equal(calls, 1);

  const secondStore = createNodeStorage({ file });
  const second = createNodeAgentDelegate({
    storage: secondStore,
    execute: () => { calls += 1; return { ok: true, value: { score: 99 } }; },
  });
  const replay = await second.delegate(request(), 's');
  assert.equal(calls, 1, 'a restarted process replays the committed receipt without re-executing');
  assert.deepEqual(replay, original, 'the committed value and authority are returned');
  assert.equal((await secondStore.position()).position, 1);
});

test('the durable index skips foreign, malformed and duplicate journal records', async () => {
  const storage = createNodeStorage({ file: tmpJournal() });
  const seed = async (body: unknown): Promise<void> => {
    await storage.append({ epoch: 0, expectedPosition: null, body: body as never });
  };
  await seed('not-an-object');
  await seed({ kind: 'something.else', opId: OP, value: 1 });
  await seed({ kind: NODE_DELEGATE_KIND, value: 2 });
  await seed({ kind: NODE_DELEGATE_KIND, opId: OP });
  await seed({ kind: NODE_DELEGATE_KIND, opId: OP, value: { first: true } });
  await seed({ kind: NODE_DELEGATE_KIND, opId: OP, value: { second: true } });
  let calls = 0;
  const delegate = createNodeAgentDelegate({
    storage,
    execute: () => { calls += 1; return { ok: true, value: { executed: true } }; },
  });
  const replay = await delegate.delegate(request(), 's');
  assert.equal(calls, 0, 'the earliest valid committed record answers the replay');
  assert.equal(replay.ok, true);
  if (replay.ok) {
    assert.deepEqual(replay.value, { first: true });
    assert.equal(replay.authority.position, 5);
  }
  assert.equal((await storage.position()).position, 6);
});

test('a journal read failure while indexing refuses the delegate without executing', async () => {
  let calls = 0;
  const failing = {
    append: async () => { throw new Error('unused'); },
    read: async () => { throw new Error('disk unavailable'); },
  };
  const delegate = createNodeAgentDelegate({
    storage: failing as never,
    execute: () => { calls += 1; return { ok: true, value: 1 }; },
  });
  assert.deepEqual(await delegate.delegate(request(), 's'), {
    ok: false, code: NODE_ERRORS.DELEGATE_STORAGE,
  });
  assert.equal(calls, 0);
});

test('a success receipt carries no journaled value when the executor returns a non-JSON value', async () => {
  const storage = createNodeStorage({ file: tmpJournal() });
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  for (const value of [cyclic, 10n, () => 1, Symbol('x')]) {
    const delegate = createNodeAgentDelegate({ storage, execute: () => ({ ok: true, value }) });
    assert.deepEqual(await delegate.delegate(request(), 's'), {
      ok: false, code: NODE_ERRORS.DELEGATE_RESULT,
    });
  }
  assert.equal((await storage.position()).position, 0);
});

test('executor refusals, throws and malformed outcomes are refused without journaling', async () => {
  const storage = createNodeStorage({ file: tmpJournal() });
  const make = (execute: () => unknown) => createNodeAgentDelegate({ storage, execute: execute as never });

  assert.deepEqual(
    await make(() => ({ ok: false, code: 'E_TOOL_DENIED' })).delegate(request(), 's'),
    { ok: false, code: 'E_TOOL_DENIED' },
  );
  assert.deepEqual(
    await make(() => ({ ok: false })).delegate(request(), 's'),
    { ok: false, code: NODE_ERRORS.DELEGATE_FAILED },
  );
  assert.deepEqual(
    await make(() => ({ ok: false, code: '  ' })).delegate(request(), 's'),
    { ok: false, code: NODE_ERRORS.DELEGATE_FAILED },
  );
  assert.deepEqual(
    await make(() => { throw Object.assign(new Error('denied'), { code: 'E_POLICY' }); }).delegate(request(), 's'),
    { ok: false, code: 'E_POLICY' },
  );
  assert.deepEqual(
    await make(() => { throw new Error('boom'); }).delegate(request(), 's'),
    { ok: false, code: NODE_ERRORS.DELEGATE_FAILED },
  );
  assert.deepEqual(
    await make(() => { throw Object.assign(new Error('blank'), { code: '' }); }).delegate(request(), 's'),
    { ok: false, code: NODE_ERRORS.DELEGATE_FAILED },
  );
  for (const outcome of ['nope', null, 7, [], { ok: 'yes' }]) {
    assert.deepEqual(
      await make(() => outcome).delegate(request(), 's'),
      { ok: false, code: NODE_ERRORS.DELEGATE_RESULT },
    );
  }
  assert.equal((await storage.position()).position, 0);
});

test('a read-only journal refuses the append as a storage failure', async () => {
  const file = tmpJournal();
  const seed = createNodeStorage({ file });
  await seed.append({ epoch: 0, expectedPosition: null, body: { seed: true } });
  const readOnly = createNodeStorage({ file, readOnly: true });
  const delegate = createNodeAgentDelegate({
    storage: readOnly,
    execute: () => ({ ok: true, value: { ok: true } }),
  });
  assert.deepEqual(await delegate.delegate(request(), 's'), {
    ok: false, code: NODE_ERRORS.DELEGATE_STORAGE,
  });
});

test('an intent replay whose committed record is not an agent effect fails closed', async () => {
  const storage = createNodeStorage({ file: tmpJournal() });
  const seed = await storage.append({
    epoch: 0,
    expectedPosition: null,
    idempotency: { key: `${NODE_DELEGATE_KIND}:${OP}`, scope: 'intent' },
    body: { kind: 'something.else' },
  });
  let calls = 0;
  const delegate = createNodeAgentDelegate({
    storage,
    execute: () => { calls += 1; return { ok: true, value: 1 }; },
  });
  const result: NodeAgentDelegateResult = await delegate.delegate(request(), 's');
  assert.deepEqual(result, { ok: false, code: NODE_ERRORS.DELEGATE_RECORD });
  assert.equal(calls, 1, 'the executor runs before the replay is detected');
  assert.equal(seed.position, 1);
});

test('the resolved receipt cache is bounded and can be disabled', async () => {
  const storage = createNodeStorage({ file: tmpJournal() });
  let calls = 0;
  const bounded = createNodeAgentDelegate({
    storage,
    maxCached: 1,
    execute: () => { calls += 1; return { ok: true, value: calls }; },
  });
  const first = await bounded.delegate(request({ opId: 'a'.repeat(64) }), 's');
  const second = await bounded.delegate(request({ opId: 'b'.repeat(64) }), 's');
  assert.equal(first.ok && first.value, 1);
  assert.equal(second.ok && second.value, 2);
  // The oldest in-memory receipt was evicted, so the replay falls back to the
  // durable journal index without re-executing.
  const replay = await bounded.delegate(request({ opId: 'a'.repeat(64) }), 's');
  assert.equal(calls, 2);
  assert.equal(replay.ok && replay.value, 1);
  assert.equal((await storage.position()).position, 2);

  let uncachedCalls = 0;
  const uncached = createNodeAgentDelegate({
    storage,
    maxCached: 0,
    execute: () => { uncachedCalls += 1; return { ok: true, value: uncachedCalls }; },
  });
  const a = await uncached.delegate(request({ opId: 'c'.repeat(64) }), 's');
  const b = await uncached.delegate(request({ opId: 'c'.repeat(64) }), 's');
  assert.equal(uncachedCalls, 1);
  assert.deepEqual(a, b);
});
