import test from 'node:test';
import assert from 'node:assert/strict';
import { applyJsonPatch, toEvents, foldAgUiEvents, AguiError, AGUI_ERRORS } from '../../dist/agent/agui.js';

const codeOf = (error: unknown): string | undefined =>
  (error as { code?: string }).code;

const field = <T = unknown>(value: unknown, key: string): T =>
  (value as Record<string, unknown>)[key] as T;

test('applyJsonPatch supports add, replace, remove with RFC6902 paths and never mutates input', () => {
  assert.throws(() => applyJsonPatch({}, 'x'), (e) => e instanceof AguiError && e.code === AGUI_ERRORS.BAD_PATCH);
  assert.throws(() => applyJsonPatch({}, [{ op: 'move', path: '/a' }]), (e) => codeOf(e) === AGUI_ERRORS.BAD_PATCH);
  assert.throws(() => applyJsonPatch({}, [42]), (e) => codeOf(e) === AGUI_ERRORS.BAD_PATCH);
  assert.throws(() => applyJsonPatch({}, [{ op: 'add', path: 'a', value: 1 }]), (e) => codeOf(e) === AGUI_ERRORS.BAD_PATCH);
  assert.throws(() => applyJsonPatch({}, [{ op: 'add', path: '', value: 1 }]), (e) => codeOf(e) === AGUI_ERRORS.BAD_PATCH);
  assert.throws(() => applyJsonPatch({}, [{ op: 'add', path: '/a/b', value: 1 }]), (e) => codeOf(e) === AGUI_ERRORS.BAD_PATCH);
  assert.throws(() => applyJsonPatch({ a: 1 }, [{ op: 'add', path: '/a' }]), (e) => codeOf(e) === AGUI_ERRORS.BAD_PATCH);

  const original = { a: 1, list: [1, 2], nested: { 'x/y': { 'm~n': 1 } } };
  const added = applyJsonPatch(original, [
    { op: 'add', path: '/b', value: 2 },
    { op: 'add', path: '/list/-', value: 3 },
    { op: 'add', path: '/list/0', value: 0 },
    { op: 'replace', path: '/a', value: 9 },
    { op: 'replace', path: '/list/1', value: 20 },
    { op: 'remove', path: '/list/2' },
    { op: 'remove', path: '/nested/x~1y/m~0n' },
  ]);
  assert.deepEqual(added, { a: 9, b: 2, list: [0, 20, 3], nested: { 'x/y': {} } });
  assert.deepEqual(original, { a: 1, list: [1, 2], nested: { 'x/y': { 'm~n': 1 } } });

  assert.throws(() => applyJsonPatch({ list: [1] }, [{ op: 'remove', path: '/list/5' }]), (e) => codeOf(e) === AGUI_ERRORS.BAD_PATCH);
  assert.throws(() => applyJsonPatch({ a: 1 }, [{ op: 'remove', path: '/b' }]), (e) => codeOf(e) === AGUI_ERRORS.BAD_PATCH);
  assert.throws(() => applyJsonPatch({ list: [1] }, [{ op: 'add', path: '/list/5', value: 2 }]), (e) => codeOf(e) === AGUI_ERRORS.BAD_PATCH);
  assert.throws(() => applyJsonPatch({ list: [1] }, [{ op: 'replace', path: '/list/5', value: 2 }]), (e) => codeOf(e) === AGUI_ERRORS.BAD_PATCH);
  assert.throws(() => applyJsonPatch({ a: 1 }, [{ op: 'replace', path: '/b', value: 2 }]), (e) => codeOf(e) === AGUI_ERRORS.BAD_PATCH);
});

test('toEvents emits snapshot before deltas and carries the complete interrupt', () => {
  assert.throws(() => toEvents(null), (e) => codeOf(e) === AGUI_ERRORS.UNKNOWN_EVENT);
  assert.throws(() => toEvents({}), (e) => codeOf(e) === AGUI_ERRORS.UNKNOWN_EVENT);

  const events = toEvents({
    runId: 'r1',
    state: { phase: 'running', steps: [1, 2] },
    patches: [[{ op: 'replace', path: '/phase', value: 'waiting' }], [{ op: 'add', path: '/steps/-', value: 3 }]],
    messages: [{ id: 'm1', role: 'user', content: 'hi' }, { content: 'default' }],
    interrupt: { interruptId: 'i1', question: { questionId: 'q1' } },
    finished: true,
  });
  assert.deepEqual(events.map((e) => e.type), [
    'RUN_STARTED', 'STATE_SNAPSHOT', 'STATE_DELTA', 'STATE_DELTA',
    'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_CONTENT', 'CUSTOM', 'RUN_FINISHED',
  ]);
  assert.equal(field<{ phase: string }>(events[1], 'snapshot').phase, 'running');
  assert.equal(field(events.find((e) => e.type === 'CUSTOM'), 'name'), 'on_interrupt');
  assert.equal(field<{ interruptId: unknown }>(events.find((e) => e.type === 'CUSTOM'), 'value').interruptId, 'i1');
  assert.equal(events.at(-1)!.status, 'completed');

  const folded = foldAgUiEvents(events);
  assert.equal(folded.runId, 'r1');
  assert.deepEqual(folded.snapshot, { phase: 'waiting', steps: [1, 2, 3] });
  assert.equal(folded.deltaCount, 2);
  assert.equal(folded.messages.length, 2);
  assert.deepEqual(folded.messages[1], { messageId: 'm-0', role: 'assistant', content: 'default' });
  assert.deepEqual(folded.interrupt, { interruptId: 'i1', question: { questionId: 'q1' } });
  assert.equal(folded.finished, true);
  assert.equal(folded.status, 'completed');

  const minimal = toEvents({ runId: 'r2' });
  assert.deepEqual(minimal.map((e) => e.type), ['RUN_STARTED', 'STATE_SNAPSHOT']);
  assert.deepEqual(minimal[1]!.snapshot, {});
});

test('foldAgUiEvents refuses a delta before the single snapshot and handles every event type', () => {
  assert.throws(() => foldAgUiEvents(null), (e) => codeOf(e) === AGUI_ERRORS.UNKNOWN_EVENT);
  assert.throws(() => foldAgUiEvents([{ type: 'NOPE' }]), (e) => codeOf(e) === AGUI_ERRORS.UNKNOWN_EVENT);
  assert.throws(() => foldAgUiEvents([null]), (e) => codeOf(e) === AGUI_ERRORS.UNKNOWN_EVENT);
  assert.throws(() => foldAgUiEvents([{ type: 'STATE_DELTA', delta: [] }]), (e) => codeOf(e) === AGUI_ERRORS.NO_SNAPSHOT);
  assert.throws(() => foldAgUiEvents([
    { type: 'STATE_SNAPSHOT', snapshot: {} },
    { type: 'STATE_SNAPSHOT', snapshot: {} },
  ]), (e) => codeOf(e) === AGUI_ERRORS.DUPLICATE_SNAPSHOT);

  const view = foldAgUiEvents([
    { type: 'RUN_STARTED', runId: 'r3' },
    { type: 'STATE_SNAPSHOT', snapshot: { a: 1 } },
    { type: 'CUSTOM', name: 'other', value: 1 },
    { type: 'RUN_INTERRUPTED', value: { interruptId: 'i2' } },
    { type: 'RUN_INTERRUPTED', question: { interruptId: 'i3' } },
    { type: 'RUN_FINISHED' },
  ]);
  assert.equal(field<{ interruptId: unknown }>(view, 'interrupt').interruptId, 'i3');
  assert.equal(view.status, 'completed');
  assert.equal(view.finished, true);
});


test('toEvents and fold cover optional fields and enumerate all event types', () => {
  assert.throws(() => toEvents({ state: {} }), (e) => codeOf(e) === AGUI_ERRORS.UNKNOWN_EVENT);
  const minimal = toEvents({ runId: 'r4', messages: [{}] });
  assert.equal(minimal.find((e) => e.type === 'TEXT_MESSAGE_CONTENT')!.delta, '');
  const undefSnapshot = foldAgUiEvents([{ type: 'STATE_SNAPSHOT' }]);
  assert.equal(undefSnapshot.snapshot, undefined);
  const noInterrupt = foldAgUiEvents([{ type: 'RUN_INTERRUPTED' }]);
  assert.equal(noInterrupt.interrupt, null);
});

test('applyJsonPatch refuses prototype members, inherited paths, non-canonical indices and scalar traversal', () => {
  const bad = (fn: () => unknown): void => assert.throws(fn, (e: unknown) => e instanceof AguiError && e.code === AGUI_ERRORS.BAD_PATCH);
  const keysBefore = Object.getOwnPropertyNames(Object.prototype).sort().join(',');
  for (const path of ['/__proto__/polluted', '/constructor/prototype/evil', '/prototype/x', '/a/__proto__']) {
    bad(() => applyJsonPatch({ a: {} }, [{ op: 'add', path, value: 'x' }]));
  }
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(({} as Record<string, unknown>).evil, undefined);
  assert.equal(Object.getOwnPropertyNames(Object.prototype).sort().join(','), keysBefore);

  // Inherited members are not JSON members: traversal and replacement require own properties.
  bad(() => applyJsonPatch({}, [{ op: 'replace', path: '/toString', value: 'x' }]));
  bad(() => applyJsonPatch({}, [{ op: 'remove', path: '/toString' }]));
  bad(() => applyJsonPatch({}, [{ op: 'add', path: '/toString/x', value: 1 }]));
  assert.equal(applyJsonPatch({ toString: 'own' }, [{ op: 'replace', path: '/toString', value: 'next' }]).toString, 'next');

  // A JSON document is not a scalar: traversing it or addressing a member through it refuses.
  bad(() => applyJsonPatch(42, [{ op: 'add', path: '/a', value: 1 }]));
  bad(() => applyJsonPatch(null, [{ op: 'add', path: '/a', value: 1 }]));
  bad(() => applyJsonPatch({ a: 1 }, [{ op: 'add', path: '/a/b', value: 1 }]));

  // Array indices are canonical non-negative decimal integers; "-" is only an append position.
  bad(() => applyJsonPatch({ list: [1] }, [{ op: 'remove', path: '/list/-' }]));
  bad(() => applyJsonPatch({ list: [1] }, [{ op: 'replace', path: '/list/-', value: 2 }]));
  for (const token of ['00', '01', '1e0', '+1', '-0', '0x1']) {
    bad(() => applyJsonPatch({ list: [1, 2] }, [{ op: 'replace', path: `/list/${token}`, value: 9 }]));
    bad(() => applyJsonPatch({ list: [1, 2] }, [{ op: 'add', path: `/list/${token}`, value: 9 }]));
  }
  assert.deepEqual(applyJsonPatch([[1, 2]], [{ op: 'remove', path: '/0/1' }]), [[1]]);
  assert.deepEqual(applyJsonPatch([[1, 2]], [{ op: 'add', path: '/0/-', value: 3 }]), [[1, 2, 3]]);
  bad(() => applyJsonPatch([[1]], [{ op: 'replace', path: '/0/01', value: 2 }]));
});
