import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSessionLedger, SessionError, SESSION_ERRORS,
} from '../../dist/agent/session.js';
import { createMemoryRuntime } from '../../dist/agent/memory.js';
import { hash } from '../../dist/agent/hash.js';
import type { MemoryProvider } from '../../dist/agent/memory.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
const expectSessionError = (fn: () => unknown, code: string): void => {
  assert.throws(fn, (error) => error instanceof SessionError && codeOf(error) === code);
};
const expectSessionReject = async (fn: () => Promise<unknown>, code: string): Promise<void> => {
  await assert.rejects(fn, (error) => error instanceof SessionError && codeOf(error) === code);
};

test('session ledger options are closed and validated', () => {
  for (const bad of [null, 'x', 7, [], true]) expectSessionError(() => createSessionLedger(bad), SESSION_ERRORS.CONFIG);
  for (const bad of [
    { extra: true },
    { now: 7 },
    { hash: 'x' },
    { maxTurnsPerSession: 0 },
    { maxTurnsPerSession: 10001 },
    { maxTurnsPerSession: 1.5 },
    { writeBehind: 'yes' },
  ]) expectSessionError(() => createSessionLedger(bad), SESSION_ERRORS.CONFIG);
  const ledger = createSessionLedger({ now: () => 42, writeBehind: false, maxTurnsPerSession: 2, hash });
  const turn = ledger.append({ sessionId: 's1', role: 'user', text: 'hello' });
  assert.equal(turn.at, 42);
  assert.equal(ledger.pending().length, 0);
  const wallClock = createSessionLedger({});
  const stamped = wallClock.append({ sessionId: 's1', role: 'user', text: 'stamped' });
  assert.ok(Number.isInteger(stamped.at) && stamped.at >= 0);
});

test('append assigns strictly increasing ordinals and freezes digest-chained turns', () => {
  let clock = 100;
  const ledger = createSessionLedger({ now: () => { clock += 10; return clock; } });
  const first = ledger.append({ sessionId: 's1', role: 'user', text: 'first', origin: 'browser', meta: { agentId: 'a1' } });
  const second = ledger.append({ sessionId: 's1', role: 'assistant', text: 'second' });
  const other = ledger.append({ sessionId: 's2', role: 'user', text: 'other', ordinal: 5, at: 0, skillRef: { skillId: 'k', op: 'act' } });
  assert.equal(first.ordinal, 0);
  assert.equal(second.ordinal, 1);
  assert.equal(other.ordinal, 5);
  assert.equal(other.at, 0);
  assert.equal(first.at, 110);
  assert.equal(second.at, 120);
  assert.match(first.digest, /^[0-9a-f]{64}$/);
  assert.notEqual(first.digest, second.digest);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(ledger.nextOrdinal('s1'), 2);
  assert.equal(ledger.nextOrdinal('s2'), 6);
  assert.equal(ledger.nextOrdinal('new'), 0);
  assert.deepEqual(ledger.turns('s1').map((turn) => turn.text), ['first', 'second']);
  assert.equal(ledger.turns('missing').length, 0);
  assert.equal(ledger.pending('s1').length, 2);
  assert.equal(ledger.pending('s2').length, 1);
  assert.equal(ledger.pending().length, 3);
  ledger.append({ sessionId: 's1', role: 'tool', text: 'jump', ordinal: 10 });
  assert.equal(ledger.append({ sessionId: 's1', role: 'tool', text: 'next' }).ordinal, 11);
});

test('append rejects malformed input and ordinals that do not increase', () => {
  const ledger = createSessionLedger({ now: () => 10 });
  ledger.append({ sessionId: 's1', role: 'user', text: 'first' });
  for (const bad of [
    null,
    'x',
    [],
    { sessionId: 's1', role: 'user', text: 'x', extra: 1 },
    { sessionId: 'bad id', role: 'user', text: 'x' },
    { sessionId: 's1', role: 'robot', text: 'x' },
    { sessionId: 's1', role: 'user', text: '' },
    { sessionId: 's1', role: 'user', text: 'x', ordinal: 0 },
    { sessionId: 's1', role: 'user', text: 'x', ordinal: 1.5 },
    { sessionId: 's1', role: 'user', text: 'x', ordinal: '1' },
    { sessionId: 's1', role: 'user', text: 'x', at: -1 },
    { sessionId: 's1', role: 'user', text: 'x', at: 1.5 },
    { sessionId: 's1', role: 'user', text: 'x', at: '10' },
  ]) expectSessionError(() => ledger.append(bad), SESSION_ERRORS.INVALID_INPUT);
  const hostile = { sessionId: 's1', role: 'user', get text(): string { throw 'boom'; } };
  expectSessionError(() => ledger.append(hostile), SESSION_ERRORS.INVALID_INPUT);
  assert.equal(ledger.turns('s1').length, 1);
});

test('a capped ledger drops the oldest turns and their pending entries', () => {
  const ledger = createSessionLedger({ now: () => 1, maxTurnsPerSession: 2, writeBehind: true });
  ledger.append({ sessionId: 's', role: 'user', text: 'one' });
  ledger.append({ sessionId: 's', role: 'assistant', text: 'two' });
  ledger.append({ sessionId: 's', role: 'user', text: 'three' });
  assert.deepEqual(ledger.turns('s').map((turn) => turn.text), ['two', 'three']);
  assert.deepEqual(ledger.pending('s').map((turn) => turn.text), ['two', 'three']);
  assert.equal(ledger.summary('s').turns, 2);
});

test('recallContext uses beforeTurn and scope; proposeContext names the ordinal', () => {
  const ledger = createSessionLedger({ now: () => 5 });
  assert.deepEqual(ledger.recallContext({ sessionId: 'fresh' }), { sessionId: 'fresh', scope: 'all', beforeTurn: 0 });
  const turn = ledger.append({ sessionId: 'fresh', role: 'user', text: 'hello' });
  assert.deepEqual(ledger.recallContext({ sessionId: 'fresh', scope: 'session' }), {
    sessionId: 'fresh', scope: 'session', beforeTurn: 1,
  });
  assert.deepEqual(ledger.proposeContext(turn), { sessionId: 'fresh', scope: 'all', turn: 0 });
  for (const bad of [null, {}, { sessionId: 's', extra: 1 }, { sessionId: 'bad id' }, { sessionId: 's', scope: 'global' }]) {
    expectSessionError(() => ledger.recallContext(bad), SESSION_ERRORS.INVALID_INPUT);
  }
  for (const bad of [null, {}, { sessionId: 's' }, { sessionId: 'bad id', ordinal: 0 }, { sessionId: 's', ordinal: 1.5 }]) {
    expectSessionError(() => ledger.proposeContext(bad as never), SESSION_ERRORS.INVALID_INPUT);
  }
  for (const bad of ['', 'bad id', 7]) {
    expectSessionError(() => ledger.turns(bad as never), SESSION_ERRORS.INVALID_INPUT);
    expectSessionError(() => ledger.pending(bad as never), SESSION_ERRORS.INVALID_INPUT);
    expectSessionError(() => ledger.summary(bad as never), SESSION_ERRORS.INVALID_INPUT);
    expectSessionError(() => ledger.nextOrdinal(bad as never), SESSION_ERRORS.INVALID_INPUT);
  }
});

test('summary reports counts, pending turns, next ordinal and the latest digest', () => {
  const ledger = createSessionLedger({ now: () => 7 });
  assert.deepEqual(ledger.summary('s'), {
    sessionId: 's', turns: 0, pending: 0, nextOrdinal: 0, lastDigest: null, lastAt: null,
  });
  const first = ledger.append({ sessionId: 's', role: 'user', text: 'one' });
  const second = ledger.append({ sessionId: 's', role: 'assistant', text: 'two' });
  assert.deepEqual(ledger.summary('s'), {
    sessionId: 's', turns: 2, pending: 2, nextOrdinal: 2, lastDigest: second.digest, lastAt: 7,
  });
  assert.notEqual(first.digest, second.digest);
});

test('flush writes pending turns in order with session context and clears the queue', async () => {
  const seen: unknown[] = [];
  const ledger = createSessionLedger({ now: () => 3 });
  assert.deepEqual(await ledger.flush(async () => undefined), { flushed: 0, failed: 0 });
  await expectSessionReject(() => ledger.flush('no' as never), SESSION_ERRORS.INVALID_INPUT);
  assert.deepEqual(await ledger.flush(), { flushed: 0, failed: 0 });
  ledger.append({ sessionId: 's', role: 'user', text: 'first' });
  ledger.append({ sessionId: 's', role: 'assistant', text: 'second' });
  await expectSessionReject(() => ledger.flush(), SESSION_ERRORS.FLUSH_REQUIRED);
  const result = await ledger.flush(async (entry) => {
    seen.push(entry);
    return { ok: true };
  });
  assert.deepEqual(result, { flushed: 2, failed: 0 });
  assert.deepEqual(seen, [
    { text: 'first', context: { sessionId: 's', scope: 'all', turn: 0 } },
    { text: 'second', context: { sessionId: 's', scope: 'all', turn: 1 } },
  ]);
  assert.equal(ledger.pending('s').length, 0);
  assert.equal(ledger.summary('s').pending, 0);
});

test('flush stops on a throwing or degraded proposal and leaves the rest pending', async () => {
  const ledger = createSessionLedger({ now: () => 1 });
  ledger.append({ sessionId: 's', role: 'user', text: 'one' });
  ledger.append({ sessionId: 's', role: 'assistant', text: 'two' });
  const thrown = await ledger.flush(async () => { throw new Error('down'); });
  assert.deepEqual(thrown, { flushed: 0, failed: 1 });
  assert.deepEqual(ledger.pending('s').map((turn) => turn.text), ['one', 'two']);
  const degraded = await ledger.flush(async () => ({ ok: false }));
  assert.deepEqual(degraded, { flushed: 0, failed: 1 });
  const first = await ledger.flush(async (entry) => ({ ok: entry.text !== 'one' }));
  assert.deepEqual(first, { flushed: 0, failed: 1 });
  const partial = await ledger.flush(async () => ({ ok: true }));
  assert.deepEqual(partial, { flushed: 2, failed: 0 });
  assert.equal(ledger.pending().length, 0);
});

test('flush integrates with a real memory runtime and orders multiple sessions deterministically', async () => {
  const stored: unknown[] = [];
  const provider: MemoryProvider = {
    name: 'store',
    recall: () => ({ items: [] }),
    propose: (request) => {
      stored.push(request);
      return { admitted: true, id: 'r1', reason: 'stored' };
    },
  };
  const memory = createMemoryRuntime({ provider });
  const ledger = createSessionLedger({ now: () => 9 });
  ledger.append({ sessionId: 'b', role: 'user', text: 'beta' });
  ledger.append({ sessionId: 'a', role: 'user', text: 'alpha' });
  const result = await ledger.flush((entry) => memory.propose(entry));
  assert.deepEqual(result, { flushed: 2, failed: 0 });
  assert.deepEqual(stored.map((request) => (request as { context: { sessionId: string } }).context.sessionId), ['a', 'b']);
  assert.deepEqual(stored.map((request) => (request as { entry: { text: string } }).entry.text), ['alpha', 'beta']);
});
