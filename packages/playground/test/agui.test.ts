import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAYGROUND_ERRORS,
  PATCH_OPS,
  applyPatch,
  createAguiModel,
  applyAguiEvent,
  openInterrupts,
  createAnswer,
  canonical,
  digest,
  MESSAGE_ROLES_CLIENT_ONLY,
} from '../dist/index.js';
import type { AguiModel, AguiEvent, AnswerInput } from '../dist/index.js';

const code = (expected: unknown) => (error: unknown): boolean => {
  const err = error as { code?: unknown; message?: unknown } | null | undefined;
  assert.equal(err?.code, expected, `expected ${String(expected)}, got ${String(err?.code)}: ${String(err?.message)}`);
  return true;
};
const p = (e: () => unknown) => assert.throws(e, code(PLAYGROUND_ERRORS.PATCH));
const applyEvent = (model: AguiModel, event: unknown) => applyAguiEvent(model, event as AguiEvent);
const answerOf = (model: AguiModel, input: unknown) => createAnswer(model, input as AnswerInput);

test('canonical and digest are deterministic and order independent', () => {
  assert.equal(canonical({ b: 1, a: [true, null, { y: 2, x: 'v' }], z: undefined }), '{"a":[true,null,{"x":"v","y":2}],"b":1}');
  assert.equal(canonical([undefined, 1]), '[null,1]');
  assert.equal(canonical('x'), '"x"');
  assert.equal(canonical(null), 'null');
  assert.equal(canonical(3), '3');
  assert.equal(digest({ a: 1, b: 2 }), digest({ b: 2, a: 1 }));
  assert.match(digest({ a: 1 }), /^[0-9a-f]{8}$/);
  assert.throws(() => canonical(Number.NaN), TypeError);
  assert.throws(() => canonical(() => 0), TypeError);
});

test('applyPatch applies the six operations atomically on fresh documents', () => {
  assert.deepEqual(PATCH_OPS, ['add', 'remove', 'replace', 'move', 'copy', 'test']);
  const base = { a: { b: [1, 2] }, 'm/n': 1, 't~x': 2, keep: true };
  const out = applyPatch(base, [
    { op: 'add', path: '/a/c', value: 3 },
    { op: 'add', path: '/a/b/-', value: 3 },
    { op: 'add', path: '/a/b/0', value: 0 },
    { op: 'replace', path: '/a/c', value: 4 },
    { op: 'replace', path: '/a/b/1', value: 9 },
    { op: 'copy', from: '/a/c', path: '/copied' },
    { op: 'move', from: '/copied', path: '/a/moved' },
    { op: 'test', path: '/m~1n', value: 1 },
    { op: 'test', path: '/t~0x', value: 2 },
    { op: 'test', path: '/a/b', value: [0, 9, 2, 3] },
    { op: 'remove', path: '/keep' },
    { op: 'remove', path: '/a/b/0' },
  ]);
  assert.deepEqual(out, { a: { b: [9, 2, 3], c: 4, moved: 4 }, 'm/n': 1, 't~x': 2 });
  assert.equal(base.keep, true);
  assert.deepEqual(base.a.b, [1, 2]);

  assert.deepEqual(applyPatch({ a: 1 }, [{ op: 'replace', path: '', value: { root: true } }]), { root: true });
  assert.deepEqual(applyPatch({ a: 1 }, [{ op: 'add', path: '', value: [1] }]), [1]);
  assert.deepEqual(applyPatch({ a: 1 }, [{ op: 'test', path: '', value: { a: 1 } }]), { a: 1 });
  assert.deepEqual(applyPatch([1, 2], [{ op: 'move', from: '/1', path: '/0' }]), [2, 1]);
  assert.deepEqual(applyPatch({ a: [1] }, [{ op: 'copy', from: '/a', path: '/b' }]), { a: [1], b: [1] });
  assert.deepEqual(applyPatch({ a: [{ b: 1 }] }, [
    { op: 'replace', path: '/a/0/b', value: 2 },
    { op: 'test', path: '/a/0', value: { b: 2 } },
    { op: 'copy', from: '/a/0', path: '/c' },
  ]), { a: [{ b: 2 }], c: { b: 2 } });
});

test('applyPatch refuses malformed ops, paths, indexes and mismatches', () => {
  p(() => applyPatch({ a: 1 }, null));
  p(() => applyPatch({ a: 1 }, [null]));
  p(() => applyPatch({ a: 1 }, [{ op: 'splice', path: '/a' }]));
  p(() => applyPatch({ a: 1 }, [{ op: 'add' }]));
  p(() => applyPatch({ a: 1 }, [{ op: 'add', path: '/a' }]));
  p(() => applyPatch({ a: 1 }, [{ op: 'replace', path: '/a' }]));
  p(() => applyPatch({ a: 1 }, [{ op: 'add', path: 3, value: 1 }]));
  p(() => applyPatch({ a: 1 }, [{ op: 'add', path: 'a', value: 1 }]));
  p(() => applyPatch({ a: {} }, [{ op: 'add', path: '/a/x/y', value: 1 }]));
  p(() => applyPatch({ a: 1 }, [{ op: 'add', path: '/a/x', value: 1 }]));
  p(() => applyPatch([1], [{ op: 'add', path: '/x', value: 1 }]));
  p(() => applyPatch([1], [{ op: 'add', path: '/01', value: 1 }]));
  p(() => applyPatch([1], [{ op: 'add', path: '/5', value: 1 }]));
  p(() => applyPatch([1], [{ op: 'replace', path: '/-', value: 1 }]));
  p(() => applyPatch([1], [{ op: 'remove', path: '/1' }]));
  p(() => applyPatch({ a: 1 }, [{ op: 'remove', path: '' }]));
  p(() => applyPatch({ a: 1 }, [{ op: 'remove', path: '/b' }]));
  p(() => applyPatch({ a: 1 }, [{ op: 'replace', path: '/b', value: 1 }]));
  p(() => applyPatch({ a: 1 }, [{ op: 'copy', path: '/b' }]));
  p(() => applyPatch({ a: 1 }, [{ op: 'copy', from: '/z', path: '/b' }]));
  p(() => applyPatch({ a: 1 }, [{ op: 'move', path: '/b' }]));
  p(() => applyPatch({ a: { b: 1 } }, [{ op: 'move', from: '/a', path: '/a' }]));
  p(() => applyPatch({ a: { b: 1 } }, [{ op: 'move', from: '/a', path: '/a/b' }]));
  p(() => applyPatch({ a: 1 }, [{ op: 'test', path: '/a' }]));
  p(() => applyPatch({ a: 1 }, [{ op: 'test', path: '/a', value: 2 }]));
  p(() => applyPatch({ a: [1] }, [{ op: 'test', path: '/a', value: [1, 2] }]));
  p(() => applyPatch({ a: { b: 1 } }, [{ op: 'test', path: '/a', value: { b: 1, c: 2 } }]));
  p(() => applyPatch({ a: 1 }, [{ op: 'test', path: '/a', value: '1' }]));
  p(() => applyPatch({ a: 1 }, [{ op: 'add', path: '/b', value: 2 }, { op: 'remove', path: '/missing' }]));
  const doc = { a: 1 };
  try { applyPatch(doc, [{ op: 'replace', path: '/a', value: 2 }, { op: 'remove', path: '/nope' }]); } catch { /* atomic */ }
  assert.deepEqual(doc, { a: 1 });
});

test('applyPatch refuses prototype member paths and never pollutes Object.prototype', () => {
  for (const bad of ['/__proto__', '/a/__proto__', '/constructor/prototype/x', '/a/prototype']) {
    p(() => applyPatch({ a: {} }, [{ op: 'add', path: bad, value: { polluted: true } }]));
  }
  p(() => applyPatch({ a: {} }, [{ op: 'replace', path: '/__proto__/x', value: 1 }]));
  p(() => applyPatch({ a: {} }, [{ op: 'remove', path: '/__proto__' }]));
  p(() => applyPatch({ a: {} }, [{ op: 'copy', from: '/__proto__', path: '/b' }]));
  p(() => applyPatch({ a: {} }, [{ op: 'move', from: '/a', path: '/__proto__/x' }]));
  p(() => applyPatch({ a: {} }, [{ op: 'test', path: '/constructor', value: {} }]));
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal((Object.prototype as Record<string, unknown>).polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call({}, '__proto__'), false);
});

test('applyPatch compares nested test values and copies objects deeply', () => {
  const doc = { a: { x: 1, y: 2 }, list: [{ k: 1 }] };
  const out = applyPatch(doc, [
    { op: 'test', path: '/a', value: { y: 2, x: 1 } },
    { op: 'test', path: '/list', value: [{ k: 1 }] },
    { op: 'copy', from: '/a', path: '/b' },
    { op: 'replace', path: '/b/x', value: 9 },
  ]) as { a: unknown; b: unknown };
  assert.deepEqual(out.a, { x: 1, y: 2 });
  assert.deepEqual(out.b, { x: 9, y: 2 });
});

const snapshot = (state: unknown) => ({ type: 'STATE_SNAPSHOT' as const, snapshot: state });

test('AG-UI state: snapshot replaces wholesale, deltas patch, failures ask for a resync', () => {
  let model = createAguiModel();
  assert.equal(model.hasSnapshot, false);
  assert.deepEqual(openInterrupts(model), []);
  assert.throws(() => applyEvent(model, null), code(PLAYGROUND_ERRORS.EVENT));
  assert.throws(() => applyEvent(model, { type: 'NOPE' }), code(PLAYGROUND_ERRORS.EVENT));
  assert.throws(() => applyEvent(model, { type: 'STATE_SNAPSHOT' }), code(PLAYGROUND_ERRORS.EVENT));
  assert.throws(() => applyEvent(model, { type: 'STATE_SNAPSHOT', snapshot: undefined }), code(PLAYGROUND_ERRORS.EVENT));

  const early = applyEvent(model, { type: 'STATE_DELTA', delta: [] });
  assert.equal(early.status, 'resync');
  assert.equal(early.reason, PLAYGROUND_ERRORS.NO_SNAPSHOT);
  assert.equal(early.model.hasSnapshot, false);

  const snap = applyEvent(model, snapshot({ plan: { step: 1 }, list: [1] }));
  assert.equal(snap.status, 'applied');
  model = snap.model;
  assert.equal(model.hasSnapshot, true);
  assert.equal(model.needsSnapshot, null);

  const patched = applyEvent(model, { type: 'STATE_DELTA', delta: [{ op: 'replace', path: '/plan/step', value: 2 }] });
  assert.equal(patched.status, 'applied');
  model = patched.model;
  assert.deepEqual(model.state, { plan: { step: 2 }, list: [1] });
  assert.throws(() => applyEvent(model, { type: 'STATE_DELTA', delta: 'no' }), code(PLAYGROUND_ERRORS.EVENT));

  const broken = applyEvent(model, { type: 'STATE_DELTA', delta: [{ op: 'remove', path: '/missing' }] });
  assert.equal(broken.status, 'resync');
  assert.equal(broken.reason, PLAYGROUND_ERRORS.PATCH);
  assert.equal(broken.model.needsSnapshot, PLAYGROUND_ERRORS.PATCH);
  assert.deepEqual(broken.model.state, model.state);

  const resnapped = applyEvent(broken.model, snapshot({ fresh: true }));
  assert.equal(resnapped.model.needsSnapshot, null);
  assert.deepEqual(resnapped.model.state, { fresh: true });
});

test('AG-UI messages: snapshot merges by id, drops absent roles, keeps client-only roles', () => {
  let model = createAguiModel();
  model = applyEvent(model, snapshot({})).model;
  const seeded = applyEvent(model, {
    type: 'MESSAGES_SNAPSHOT',
    messages: [
      { id: 'm1', role: 'user', content: 'hi' },
      { id: 'm2', role: 'assistant', content: 'hello' },
      { id: 'a1', role: 'activity', content: 'thinking' },
      { id: 'r1', role: 'reasoning', content: 'because' },
    ],
  });
  assert.equal(seeded.status, 'applied');
  model = seeded.model;
  assert.equal(model.messages.length, 4);
  assert.deepEqual(MESSAGE_ROLES_CLIENT_ONLY, ['activity', 'reasoning']);

  const merged = applyEvent(model, {
    type: 'MESSAGES_SNAPSHOT',
    messages: [
      { id: 'm2', role: 'assistant', content: 'edited' },
      { id: 'm3', role: 'user', content: 'next' },
    ],
  });
  // m1 is a producer-tracked role absent from the snapshot, so it is dropped;
  // the client-only activity and reasoning messages survive because the
  // snapshot declares neither role.
  assert.deepEqual(merged.model.messages.map((m) => [m.id, m.content]), [
    ['m2', 'edited'], ['a1', 'thinking'], ['r1', 'because'], ['m3', 'next'],
  ]);

  const declared = applyAguiEvent(merged.model, {
    type: 'MESSAGES_SNAPSHOT',
    messages: [
      { id: 'm1', role: 'user', content: 'hi' },
      { id: 'm2', role: 'assistant', content: 'edited' },
      { id: 'a2', role: 'activity', content: 'new activity' },
    ],
  });
  // Existing messages keep their position; unseen snapshot messages append in
  // snapshot order; activity is declared so the unseen a1 is dropped, while
  // reasoning is not declared so r1 stays.
  assert.deepEqual(declared.model.messages.map((m) => m.id), ['m2', 'r1', 'm1', 'a2']);

  const delta = applyEvent(declared.model, { type: 'MESSAGES_DELTA', message: { id: 'm2', role: 'assistant', content: 'final' } });
  assert.equal(delta.model.messages.find((m) => m.id === 'm2')!.content, 'final');
  const appended = applyEvent(delta.model, { type: 'MESSAGES_DELTA', message: { id: 'm4', role: 'assistant', content: 'more' } });
  assert.equal(appended.model.messages.at(-1)!.id, 'm4');

  assert.throws(() => applyEvent(model, { type: 'MESSAGES_SNAPSHOT', messages: [{ id: '', role: 'user' }] }), code(PLAYGROUND_ERRORS.EVENT));
  assert.throws(() => applyEvent(model, { type: 'MESSAGES_SNAPSHOT', messages: 'x' }), code(PLAYGROUND_ERRORS.EVENT));
  assert.throws(() => applyEvent(model, { type: 'MESSAGES_DELTA', message: { id: 'x' } }), code(PLAYGROUND_ERRORS.EVENT));
  assert.throws(() => applyEvent(model, { type: 'MESSAGES_DELTA', message: null }), code(PLAYGROUND_ERRORS.EVENT));
});

test('AG-UI interrupts and answers fold by answerId and refuse conflicts', () => {
  let model = createAguiModel();
  model = applyEvent(model, snapshot({})).model;
  assert.throws(() => applyEvent(model, { type: 'CUSTOM' }), code(PLAYGROUND_ERRORS.EVENT));
  assert.equal(applyEvent(model, { type: 'CUSTOM', name: 'on_something' }).status, 'ignored');
  assert.throws(() => applyEvent(model, { type: 'CUSTOM', name: 'on_interrupt', value: 'x' }), code(PLAYGROUND_ERRORS.EVENT));
  assert.throws(() => applyEvent(model, { type: 'CUSTOM', name: 'on_interrupt', value: {} }), code(PLAYGROUND_ERRORS.EVENT));
  assert.throws(() => applyEvent(model, {
    type: 'CUSTOM', name: 'on_interrupt', value: { questionId: 'q1', interruptId: '' },
  }), code(PLAYGROUND_ERRORS.EVENT));

  const question = {
    questionId: 'q1',
    questionHash: 'h1',
    generation: 2,
    options: [null, { label: 'Yes', value: 'yes' }, { label: 'No', value: 'no' }],
  };
  const asked = applyEvent(model, { type: 'CUSTOM', name: 'on_interrupt', value: question });
  assert.equal(asked.status, 'applied');
  model = asked.model;
  assert.deepEqual(openInterrupts(model).map((i) => i.interruptId), ['q1']);

  assert.throws(() => answerOf(model, {}), code(PLAYGROUND_ERRORS.ANSWER));
  assert.throws(() => answerOf(model, { interruptId: 'q1' }), code(PLAYGROUND_ERRORS.ANSWER));
  assert.throws(() => answerOf(model, { interruptId: 'nope', value: 1 }), code(PLAYGROUND_ERRORS.ANSWER));
  assert.throws(() => answerOf(model, { interruptId: 'q1', optionValue: 'maybe' }), code(PLAYGROUND_ERRORS.ANSWER));

  const answer = answerOf(model, { interruptId: 'q1', optionValue: 'yes' });
  assert.equal(answer.folded, false);
  assert.match(answer.answerId, /^ans-[0-9a-f]{8}$/);
  assert.deepEqual(answer.body, {
    answerId: answer.answerId, questionId: 'q1', questionHash: 'h1', generation: 2, optionValue: 'yes',
  });
  const answerEvent = answer.event;
  assert.equal(answerEvent?.type, 'CUSTOM');
  assert.equal(answerEvent?.name, 'on_answer');
  const answerValue = answerEvent?.value as { interruptId?: unknown; answerId?: unknown } | undefined;
  assert.equal(answerValue?.interruptId, 'q1');
  assert.equal(answerValue?.answerId, answer.answerId);

  const answered = applyEvent(model, answer.event);
  assert.equal(answered.status, 'applied');
  model = answered.model;
  assert.deepEqual(openInterrupts(model), []);
  assert.equal(model.answered.q1, answer.answerId);
  assert.deepEqual(answerOf(model, { interruptId: 'q1', optionValue: 'yes' }), {
    folded: true, answerId: answer.answerId, body: null, event: null,
  });
  assert.throws(() => answerOf(model, { interruptId: 'q1', optionValue: 'no' }), code(PLAYGROUND_ERRORS.ANSWER));

  assert.equal(applyEvent(model, answer.event).status, 'ignored');
  assert.throws(() => applyEvent(model, {
    type: 'CUSTOM', name: 'on_answer', value: { interruptId: 'q1', answerId: 'other' },
  }), code(PLAYGROUND_ERRORS.ANSWER));
  assert.throws(() => applyEvent(model, { type: 'CUSTOM', name: 'on_answer', value: { interruptId: 'q1' } }), code(PLAYGROUND_ERRORS.EVENT));
  assert.equal(applyEvent(model, { type: 'CUSTOM', name: 'on_interrupt', value: question }).status, 'ignored');
});

test('createAnswer uses the explicit interruptId and answers with a free value', () => {
  let model = createAguiModel();
  model = applyEvent(model, snapshot({})).model;
  const question = { questionId: 'q9', interruptId: 'edit-3' };
  model = applyEvent(model, { type: 'CUSTOM', name: 'on_interrupt', value: question }).model;
  assert.deepEqual(openInterrupts(model).map((i) => i.interruptId), ['edit-3']);
  const answer = answerOf(model, { interruptId: 'edit-3', value: { ok: false } });
  assert.deepEqual(answer.body, {
    answerId: answer.answerId, questionId: 'q9', questionHash: null, generation: 0, value: { ok: false },
  });
  const again = answerOf(model, { interruptId: 'edit-3', value: { ok: false } });
  assert.equal(again.answerId, answer.answerId);
  assert.equal(again.folded, false, 'nothing is folded until the answer event has been applied');
});

test('createAnswer carries a stand-alone freeText answer and derives its answerId from it', () => {
  let model = createAguiModel();
  model = applyEvent(model, snapshot({})).model;
  const question = {
    questionId: 'q-ft',
    questionHash: 'h-ft',
    generation: 3,
    options: [{ label: 'Yes', value: 'yes' }, { label: 'No', value: 'no' }],
  };
  model = applyEvent(model, { type: 'CUSTOM', name: 'on_interrupt', value: question }).model;
  assert.throws(() => answerOf(model, { interruptId: 'q-ft', freeText: 'yes', optionValue: 'yes' }),
    code(PLAYGROUND_ERRORS.ANSWER));
  assert.throws(() => answerOf(model, { interruptId: 'q-ft', freeText: 'yes', value: { x: 1 } }),
    code(PLAYGROUND_ERRORS.ANSWER));
  assert.throws(() => answerOf(model, { interruptId: 'q-ft', freeText: 7 }), code(PLAYGROUND_ERRORS.ANSWER));
  assert.throws(() => answerOf(model, { interruptId: 'q-ft', freeText: '   ' }), code(PLAYGROUND_ERRORS.ANSWER));

  const answer = answerOf(model, { interruptId: 'q-ft', freeText: 'settle in EUR' });
  assert.equal(answer.folded, false);
  assert.deepEqual(answer.body, {
    answerId: answer.answerId,
    questionId: 'q-ft',
    questionHash: 'h-ft',
    generation: 3,
    freeText: 'settle in EUR',
  });
  const retry = answerOf(model, { interruptId: 'q-ft', freeText: 'settle in EUR' });
  assert.equal(retry.answerId, answer.answerId);
  const changed = answerOf(model, { interruptId: 'q-ft', freeText: 'settle in USD' });
  assert.notEqual(changed.answerId, answer.answerId, 'freeText is part of the content-derived id');

  const applied = applyEvent(model, answer.event);
  assert.equal(applied.status, 'applied');
  assert.equal(applied.model.answered['q-ft'], answer.answerId);
  assert.throws(() => answerOf(applied.model, { interruptId: 'q-ft', freeText: 'settle in USD' }),
    code(PLAYGROUND_ERRORS.ANSWER));
});
