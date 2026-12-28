// AG-UI envelope metadata and official wire conformance: seq/timestamp/node
// annotation is opt-in and non-mutating, the fold refuses a seq that goes
// backwards, and the interop validator reports official-schema gaps
// (including threadId and the Operon-only RUN_INTERRUPTED type) without
// guessing.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  toEvents, foldAgUiEvents, annotateAguiEvents, validateAguiEvents,
  AguiError, AGUI_ERRORS, AGUI_METADATA_LIMITS, AGUI_OFFICIAL_EVENT_TYPES,
} from '../../dist/agent/index.js';

const errorCode = (code: string) => (error: unknown): boolean => error instanceof AguiError && error.code === code;
const field = <T = unknown>(value: unknown, key: string): T => (value as Record<string, unknown>)[key] as T;

test('annotateAguiEvents validates its options and event list', () => {
  const bad = (error: unknown): boolean => errorCode(AGUI_ERRORS.BAD_METADATA)(error);
  const unknown = (error: unknown): boolean => errorCode(AGUI_ERRORS.UNKNOWN_EVENT)(error);
  const events = [{ type: 'RUN_STARTED', runId: 'r', threadId: 't' }];

  assert.throws(() => annotateAguiEvents('nope'), unknown);
  assert.throws(() => annotateAguiEvents(null), unknown);
  for (const options of [null, [], 'x', 7]) {
    assert.throws(() => annotateAguiEvents(events, options as never), bad);
  }
  assert.throws(() => annotateAguiEvents(events, { extra: 1 } as never), bad);
  for (const startSeq of [-1, 1.5, '0', NaN]) {
    assert.throws(() => annotateAguiEvents(events, { startSeq } as never), bad);
  }
  for (const node of ['', '   ', 'n'.repeat(AGUI_METADATA_LIMITS.maxNodeChars + 1), 7]) {
    assert.throws(() => annotateAguiEvents(events, { node } as never), bad);
  }
  for (const timestamp of [-1, 1.5, 'now', null]) {
    assert.throws(() => annotateAguiEvents(events, { timestamp } as never), bad);
  }
  for (const badEvent of [null, 7, [], { type: 'NOPE' }]) {
    assert.throws(() => annotateAguiEvents([badEvent]), unknown);
  }
  assert.throws(() => annotateAguiEvents(events, { timestamp: () => -5 }), bad);
  assert.throws(() => annotateAguiEvents(events, { timestamp: () => 1.2 }), bad);
  assert.throws(() => annotateAguiEvents(events, { node: () => '' }), bad);
  assert.throws(() => annotateAguiEvents(events, { node: () => 4 as unknown as string }), bad);
});

test('annotateAguiEvents stamps dense seq, monotonic timestamp and node routing labels', () => {
  assert.deepEqual(AGUI_OFFICIAL_EVENT_TYPES.length, 6);
  assert.deepEqual(AGUI_METADATA_LIMITS, { maxNodeChars: 128 });
  const source = [
    { type: 'RUN_STARTED', runId: 'r', threadId: 't' },
    { type: 'STATE_SNAPSHOT', runId: 'r', namespace: ['outer', 'leaf-a'], snapshot: {} },
    { type: 'TEXT_MESSAGE_CONTENT', runId: 'r', namespace: ['outer', 'leaf-b'], messageId: 'm', delta: 'hi' },
  ];
  const snapshot = JSON.parse(JSON.stringify(source));

  const fixed = annotateAguiEvents(source, { startSeq: 10, timestamp: 1000, node: 'worker-7' });
  assert.deepEqual(fixed.map((event) => [event.seq, event.timestamp, event.node]), [
    [10, 1000, 'worker-7'], [11, 1000, 'worker-7'], [12, 1000, 'worker-7'],
  ]);
  assert.equal(Object.isFrozen(fixed), true);
  assert.equal(fixed.every((event) => Object.isFrozen(event)), true);
  assert.deepEqual(source, snapshot);
  assert.equal('seq' in source[0]!, false);

  // Default node derives from the last namespace segment, root otherwise;
  // a clock that runs backwards is clamped so timestamps never decrease.
  const derived = annotateAguiEvents(source, { timestamp: 500 });
  assert.deepEqual(derived.map((event) => event.node), ['root', 'leaf-a', 'leaf-b']);
  assert.deepEqual(derived.map((event) => event.seq), [0, 1, 2]);
  const clockValues = [900, 800, 950];
  let index = 0;
  const monotonic = annotateAguiEvents(source, { timestamp: () => clockValues[index++]! });
  assert.deepEqual(monotonic.map((event) => event.timestamp), [900, 900, 950]);

  // A node function sees the seq-free source event and a per-event timestamp.
  const fn = annotateAguiEvents(source, {
    startSeq: 3,
    node: (event) => (Array.isArray(event.namespace) ? `branch:${String(event.namespace[event.namespace.length - 1])}` : 'root'),
    timestamp: () => 1234,
  });
  assert.deepEqual(fn.map((event) => [event.seq, event.timestamp, event.node]), [
    [3, 1234, 'root'], [4, 1234, 'branch:leaf-a'], [5, 1234, 'branch:leaf-b'],
  ]);

  // Default clock: Date.now() is an integer.
  const wall = annotateAguiEvents([source[0]!]);
  assert.equal(Number.isInteger(field<number>(wall[0], 'timestamp')), true);
  assert.equal(wall[0]!.node, 'root');
  // Empty stream stays empty and frozen.
  const empty = annotateAguiEvents([]);
  assert.deepEqual(empty, []);
  assert.equal(Object.isFrozen(empty), true);
});

test('toEvents carries threadId on lifecycle events and refuses a malformed one', () => {
  const bad = (error: unknown): boolean => errorCode(AGUI_ERRORS.BAD_METADATA)(error);
  for (const threadId of ['', '   ', 7, 't'.repeat(AGUI_METADATA_LIMITS.maxNodeChars + 1)]) {
    assert.throws(() => toEvents({ runId: 'r', threadId }), bad);
  }
  const flat = toEvents({ runId: 'r', threadId: 'thread-1', state: {}, finished: true });
  assert.equal(flat[0]!.threadId, 'thread-1');
  assert.equal(flat[flat.length - 1]!.threadId, 'thread-1');
  const nested = toEvents({
    runId: 'r',
    threadId: 'thread-2',
    forks: [{ namespace: ['outer'], view: { state: { b: 1 }, finished: true } }],
  });
  const childStarted = nested.find((event) => event.type === 'RUN_STARTED' && Array.isArray(event.namespace));
  const childFinished = nested.find((event) => event.type === 'RUN_FINISHED' && Array.isArray(event.namespace));
  assert.equal(childStarted!.threadId, 'thread-2');
  assert.equal(childFinished!.threadId, 'thread-2');

  const clean = validateAguiEvents(flat);
  assert.deepEqual(clean, { ok: true, events: 3, problems: [] });
  assert.equal(Object.isFrozen(clean), true);
  assert.equal(Object.isFrozen(clean.problems), true);
});

test('foldAgUiEvents refuses a malformed, repeated or backwards seq and a bad timestamp', () => {
  const badSeq = (error: unknown): boolean => errorCode(AGUI_ERRORS.BAD_SEQ)(error);
  const badMeta = (error: unknown): boolean => errorCode(AGUI_ERRORS.BAD_METADATA)(error);
  const events = annotateAguiEvents(toEvents({
    runId: 'r', threadId: 't', state: { a: 1 }, patches: [[{ op: 'add', path: '/b', value: 2 }]], finished: true,
  }), { startSeq: 5, timestamp: 100 });
  const folded = foldAgUiEvents(events);
  assert.deepEqual(folded.snapshot, { a: 1, b: 2 });
  assert.equal(folded.finished, true);

  const base = [{ type: 'RUN_STARTED', runId: 'r' }];
  for (const seq of ['1', -1, 1.5, null]) {
    assert.throws(() => foldAgUiEvents([{ ...base[0], seq }]), badSeq);
  }
  assert.throws(() => foldAgUiEvents([{ ...base[0], seq: 2 }, { ...base[0], seq: 2 }]), badSeq);
  assert.throws(() => foldAgUiEvents([{ ...base[0], seq: 2 }, { ...base[0], seq: 1 }]), badSeq);
  for (const timestamp of ['now', -1, 1.5, null]) {
    assert.throws(() => foldAgUiEvents([{ ...base[0], timestamp }]), badMeta);
  }
});

test('validateAguiEvents accepts the projected official stream and reports schema gaps', () => {
  const unknown = (error: unknown): boolean => errorCode(AGUI_ERRORS.UNKNOWN_EVENT)(error);
  assert.throws(() => validateAguiEvents('nope'), unknown);
  assert.throws(() => validateAguiEvents([null]), unknown);
  assert.throws(() => validateAguiEvents([{ type: 'BOGUS' }]), unknown);

  const clean = toEvents({
    runId: 'r', threadId: 't', state: { n: 1 }, patches: [[{ op: 'add', path: '/m', value: 2 }]],
    messages: [{ id: 'a', content: 'hello' }], finished: true,
    forks: [{ namespace: ['branch'], view: { state: { b: 1 }, finished: true } }],
  });
  assert.deepEqual(validateAguiEvents(clean), { ok: true, events: clean.length, problems: [] });

  const withoutThread = validateAguiEvents(toEvents({ runId: 'r', state: {}, finished: true }));
  assert.equal(withoutThread.ok, false);
  assert.equal(withoutThread.problems.includes('[0] RUN_STARTED: RUN_STARTED requires threadId'), true);
  assert.equal(withoutThread.problems.some((line) => line.endsWith('RUN_FINISHED requires threadId')), true);

  const interrupted = validateAguiEvents([
    { type: 'RUN_STARTED', runId: 'r', threadId: 't' },
    { type: 'RUN_INTERRUPTED', runId: 'r', value: { q: 1 } },
  ]);
  assert.equal(interrupted.ok, false);
  assert.deepEqual(interrupted.problems, ['[1] RUN_INTERRUPTED: not an official AG-UI EventType']);

  const nonOfficial = validateAguiEvents([
    { type: 'RUN_STARTED', runId: 'r', threadId: 't' },
    { type: 'RUN_INTERRUPTED', runId: 'r', threadId: 7, namespace: ['x'] },
  ]);
  assert.equal(nonOfficial.ok, false);
  assert.equal(nonOfficial.problems.some((line) => line.includes('[1] RUN_INTERRUPTED: not an official AG-UI EventType')), true);
  assert.equal(nonOfficial.problems.some((line) => line.includes('threadId must be a non-blank bounded string')), true);

  const weird = validateAguiEvents([
    { type: 'STATE_SNAPSHOT', runId: 7 },
    { type: 'STATE_DELTA', delta: [{ op: 'add', path: '/a' }] },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 5, delta: '' },
    { type: 'CUSTOM', name: '', value: 1 },
    { type: 'CUSTOM', name: 'present' },
    { type: 'RUN_INTERRUPTED' },
    { type: 'RUN_FINISHED', threadId: '', runId: '' },
    { type: 'RUN_STARTED', runId: '', threadId: 't' },
    { type: 'RUN_STARTED', runId: 'r', threadId: 't' },
    { type: 'RUN_STARTED', runId: 'r', threadId: 't' },
    { type: 'RUN_FINISHED', runId: 'r', threadId: 't' },
    { type: 'CUSTOM', name: 'after', value: 1 },
  ]);
  assert.equal(weird.ok, false);
  const problems = weird.problems.join('\n');
  for (const expected of [
    'STATE_SNAPSHOT requires snapshot',
    'snapshot before RUN_STARTED',
    'delta before STATE_SNAPSHOT',
    'TEXT_MESSAGE_CONTENT requires messageId',
    'TEXT_MESSAGE_CONTENT requires a non-empty delta',
    'CUSTOM requires name',
    'CUSTOM requires value',
    'interrupt before RUN_STARTED',
    'RUN_FINISHED before RUN_STARTED',
    'RUN_FINISHED requires threadId',
    'RUN_FINISHED requires runId',
    'RUN_STARTED requires runId',
    'duplicate RUN_STARTED',
    'event follows RUN_FINISHED',
  ]) {
    assert.equal(problems.includes(expected), true, expected);
  }

  const duplicateSnapshot = validateAguiEvents([
    { type: 'RUN_STARTED', runId: 'r', threadId: 't' },
    { type: 'STATE_SNAPSHOT', snapshot: null },
    { type: 'STATE_SNAPSHOT', snapshot: {} },
    { type: 'STATE_DELTA', delta: 'nope' },
    { type: 'STATE_DELTA', delta: [null] },
    { type: 'STATE_DELTA', delta: [[{ op: 'add', path: '/a' }]] },
    { type: 'STATE_DELTA', delta: [{ op: 'move', path: 4 }] },
  ]);
  assert.equal(duplicateSnapshot.ok, false);
  const dupText = duplicateSnapshot.problems.join('\n');
  assert.equal(dupText.includes('duplicate STATE_SNAPSHOT'), true);
  assert.equal(dupText.includes('STATE_DELTA requires a delta array'), true);
  assert.equal(dupText.includes('STATE_DELTA operations need op and path'), true);

  // Namespaces own independent lifecycle state: a child branch's own run
  // starts and finishes without tripping the root's finished flag.
  const namespaced = validateAguiEvents([
    { type: 'RUN_STARTED', runId: 'r', threadId: 't', namespace: ['a'] },
    { type: 'STATE_SNAPSHOT', namespace: ['a'], snapshot: {}, timestamp: 1 },
    { type: 'RUN_FINISHED', runId: 'r', threadId: 't', namespace: ['a'] },
    { type: 'TEXT_MESSAGE_CONTENT', namespace: ['b'], messageId: 'm', delta: 'x', runId: 'r', threadId: 't' },
  ]);
  assert.deepEqual(namespaced.problems, [
    '[3] TEXT_MESSAGE_CONTENT: message before RUN_STARTED',
  ]);
});
