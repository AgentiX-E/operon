import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAskEnvelope, validateAskEnvelope, answerAsk, AskSession, AskError,
} from '../src/askuser.mjs';
import { ASK_FIELDS, ASK_ERRORS } from '@agentix-e/operon-specs';

const baseInput = () => ({
  questionId: 'q-1',
  slots: ['region'],
  options: [
    { label: 'US', value: 'us', description: 'United States' },
    { label: 'CN', value: 'cn', recommended: true, header: 'CN' },
  ],
  generation: 2,
  actorScope: ['session:owner'],
  source: 'operon://agent',
  timeoutTicks: 10,
});

const baseAnswer = () => ({ answerId: 'a-1', questionHash: 'filled-below', optionValue: 'us' });

test('createAskEnvelope builds exactly the twelve closed fields', () => {
  const input = baseInput();
  const env = createAskEnvelope(input);
  assert.deepEqual(Object.keys(env).sort(), [...ASK_FIELDS].sort());
  assert.equal(Object.keys(env).length, 12);
  assert.equal(env.blocking, false);
  assert.equal(env.questionId, 'q-1');
  assert.equal(env.generation, 2);
  assert.equal(env.defaultPolicy, 'safe-guess-with-assumption');
  assert.equal(env.options[0].value, 'cn', 'recommended option moves first');
  assert.equal(env.options[1].description, 'United States');
  assert.equal(env.source, 'operon://agent');
  assert.match(env.questionHash, /^[0-9a-f]{64}$/);
  assert.match(env.dedupeKey, /^q-1:[0-9a-f]{12}:2$/);
  assert.equal(Object.isFrozen(env), true);

  const derived = createAskEnvelope({
    slots: ['x'],
    options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }],
    irreversible: true,
  });
  assert.equal(derived.defaultPolicy, 'suspend-for-human');
  assert.match(derived.questionId, /^q-[0-9a-f]{12}$/);
  assert.deepEqual(derived.actorScope, ['session:owner']);

  const explicit = createAskEnvelope({ ...baseInput(), defaultPolicy: 'safe-guess-with-assumption', timeoutTicks: 3 });
  assert.equal(explicit.defaultPolicy, 'safe-guess-with-assumption');

  assert.throws(() => createAskEnvelope(null), (e) => e instanceof AskError && e.code === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), extra: 1 }), (e) => e.code === 'E_ASK_UNKNOWN_FIELD');
  assert.throws(() => createAskEnvelope({ ...baseInput(), slots: [] }), (e) => e.code === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), slots: ['a', 'b', 'c', 'd', 'e'] }), (e) => e.code === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), options: [{ label: 'A', value: 'a' }] }), (e) => e.code === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), options: [null, { label: 'B', value: 'b' }] }), (e) => e.code === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), options: [{ label: 'A', value: 'a', x: 1 }, { label: 'B', value: 'b' }] }), (e) => e.code === 'E_ASK_UNKNOWN_FIELD');
  assert.throws(() => createAskEnvelope({ ...baseInput(), options: [{ label: '', value: 'a' }, { label: 'B', value: 'b' }] }), (e) => e.code === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), options: [{ label: 'A', value: 'a', header: '1234567890123' }, { label: 'B', value: 'b' }] }), (e) => e.code === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), generation: -1 }), (e) => e.code === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), defaultPolicy: 'block' }), (e) => e.code === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), timeoutTicks: 0 }), (e) => e.code === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), actorScope: [''] }), (e) => e.code === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), questionId: '' }), (e) => e.code === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), source: 'not-a-uri' }), (e) => e.code === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), options: [{ label: 'A', value: '' }, { label: 'B', value: 'b' }] }), (e) => e.code === 'E_ASK_MISSING_REQUIRED');
});

test('validateAskEnvelope reports paths for every schema violation', () => {
  assert.equal(validateAskEnvelope(null).ok, false);
  const env = createAskEnvelope(baseInput());
  assert.equal(validateAskEnvelope(env).ok, true);

  const unknown = { ...env, extra: 1 };
  assert.equal(validateAskEnvelope(unknown).errors.some((e) => e.path === 'extra' && e.message.includes('unknown')), true);

  const missing = { ...env };
  delete missing.dedupeKey;
  assert.equal(validateAskEnvelope(missing).errors.some((e) => e.path === 'dedupeKey'), true);

  const drifted = { ...env, questionHash: 'bad' };
  assert.equal(validateAskEnvelope(drifted).errors.some((e) => e.path === 'questionHash'), true);

  const badPolicy = { ...env, defaultPolicy: 'nope' };
  assert.equal(validateAskEnvelope(badPolicy).errors.some((e) => e.path === 'defaultPolicy'), true);

  const blocking = { ...env, blocking: true };
  assert.equal(validateAskEnvelope(blocking).errors.some((e) => e.path === 'blocking'), true);

  assert.equal(validateAskEnvelope({ ...env, options: [] }).errors.some((e) => e.path === 'options'), true);
  assert.equal(validateAskEnvelope({ ...env, options: [{}, {}] }).errors.some((e) => e.path === 'options'), true);
  assert.equal(validateAskEnvelope({ ...env, slots: [] }).errors.some((e) => e.path === 'slots'), true);
});

test('the seven refusals run in the fixed order, fold before everything', () => {
  const env = createAskEnvelope(baseInput());
  const answer = baseAnswer();
  answer.questionHash = env.questionHash;
  const seen = new Map();

  // success first
  const ok = answerAsk(env, answer, { nowTick: 5, generation: 2, actor: 'session:owner', seen });
  assert.equal(ok.ok, true);
  assert.equal(ok.duplicate, false);
  assert.deepEqual(ok.values, { region: 'us' });
  assert.deepEqual(ok.releasedSlots, ['region']);

  // 1. duplicate fold: same id + same payload folds, even against a closed status
  const dup = answerAsk(env, answer, { nowTick: 99, generation: 9, actor: 'other', seen, status: 'resolved' });
  assert.equal(dup.ok, true);
  assert.equal(dup.duplicate, true);

  // 1b. same id + different payload is a duplicate conflict, also before closed
  const conflict = answerAsk(env, { ...answer, optionValue: 'cn' }, { seen, status: 'resolved', nowTick: 99 });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'E_ASK_DUPLICATE_ANSWER');

  // 2. closed beats generation, deadline, actor and fields
  for (const status of ['resolved', 'cancelled', 'timeout']) {
    const r = answerAsk(env, { answerId: 'new', questionHash: 'wrong', foo: 1 }, { status, nowTick: 99, generation: 0, actor: 'nobody' });
    assert.equal(r.code, 'E_ASK_CLOSED', `closed status ${status}`);
  }

  // 3. generation beats deadline, actor and fields
  const gen = answerAsk(env, { answerId: 'n2', foo: 1 }, { generation: 1, nowTick: 99, actor: 'nobody' });
  assert.equal(gen.code, 'E_ASK_GENERATION_MISMATCH');
  const genHash = answerAsk(env, { answerId: 'n2', questionHash: 'wrong' }, { nowTick: 99, actor: 'nobody' });
  assert.equal(genHash.code, 'E_ASK_GENERATION_MISMATCH');
  const genAnswer = answerAsk(env, { answerId: 'n2', generation: 0 }, { nowTick: 99, actor: 'nobody' });
  assert.equal(genAnswer.code, 'E_ASK_GENERATION_MISMATCH');

  // 4. deadline beats actor and fields
  const expired = answerAsk(env, { answerId: 'n3', foo: 1 }, { nowTick: 11, actor: 'nobody' });
  assert.equal(expired.code, 'E_ASK_EXPIRED');
  assert.equal(answerAsk(env, answer, { nowTick: 10, actor: 'session:owner' }).ok, true, 'deadline is inclusive');

  // 5. actor beats fields
  const actor = answerAsk(env, { answerId: 'n4', foo: 1 }, { nowTick: 1, actor: 'nobody' });
  assert.equal(actor.code, 'E_ASK_UNAUTHORIZED_ACTOR');
  const noScope = createAskEnvelope({ ...baseInput(), actorScope: [] });
  assert.equal(answerAsk(noScope, { answerId: 'a-x', questionHash: noScope.questionHash, optionValue: 'us' }, { actor: 'anyone' }).ok, true);

  // 6. unknown field beats missing required
  const unknown = answerAsk(env, { answerId: 'n5', foo: 1 }, { nowTick: 1, actor: 'session:owner' });
  assert.equal(unknown.code, 'E_ASK_UNKNOWN_FIELD');

  // 7. missing required
  assert.equal(answerAsk(env, null, { nowTick: 1, actor: 'session:owner' }).code, 'E_ASK_MISSING_REQUIRED');
  assert.equal(answerAsk(env, { answerId: 'n6' }, { nowTick: 1, actor: 'session:owner' }).code, 'E_ASK_MISSING_REQUIRED');
  assert.equal(answerAsk(env, { answerId: 'n7', optionValue: 'mars' }, { nowTick: 1, actor: 'session:owner' }).code, 'E_ASK_MISSING_REQUIRED');

  // value rather than optionValue is accepted
  const byValue = answerAsk(env, { answerId: 'n8', value: { region: 'eu' } }, { nowTick: 1, actor: 'session:owner' });
  assert.deepEqual(byValue.values, { region: 'eu' });

  // invalid envelope path mapping
  assert.equal(answerAsk(null, answer).code, 'E_ASK_MISSING_REQUIRED');
  assert.equal(answerAsk({ ...env, extra: 1 }, answer).code, 'E_ASK_UNKNOWN_FIELD');
  assert.equal(answerAsk({ ...env, questionHash: 'bad' }, answer).code, 'E_ASK_UNKNOWN_FIELD');

  assert.equal(new Set(ASK_ERRORS).size, 7);
});

test('AskSession releases slots while suspended and handles timeout and cancel', () => {
  const env = createAskEnvelope(baseInput());
  assert.throws(() => new AskSession({}), AskError);
  const session = new AskSession(env);
  assert.equal(session.status, 'idle');
  assert.equal(session.executionSlotsUsed, 1);
  assert.equal(session.start().executionSlotsUsed, 0);
  assert.equal(session.status, 'suspended');
  assert.equal(session.start().code, 'E_ASK_CLOSED');
  assert.equal(session.view().status, 'suspended');
  assert.equal(Object.isFrozen(session.view()), true);

  const answer = { answerId: 'a-1', questionHash: env.questionHash, optionValue: 'us' };
  const res = session.answer(answer, { nowTick: 2, generation: 2, actor: 'session:owner' });
  assert.equal(res.ok, true);
  assert.equal(session.status, 'resolved');
  assert.deepEqual(session.resolution, { values: { region: 'us' }, releasedSlots: ['region'] });
  assert.equal(session.answer(answer, { nowTick: 2, generation: 2, actor: 'session:owner' }).duplicate, true);
  assert.equal(session.answer({ ...answer, answerId: 'a-2' }, { nowTick: 2 }).code, 'E_ASK_CLOSED');
  assert.equal(session.cancel().code, 'E_ASK_CLOSED');
  assert.equal(session.timeout(99).code, 'E_ASK_CLOSED');

  const reversible = new AskSession(env);
  reversible.start();
  assert.deepEqual(reversible.timeout(10), { ok: true, transitioned: false, status: 'suspended' });
  const timedOut = reversible.timeout(11);
  assert.equal(timedOut.transitioned, true);
  assert.equal(timedOut.status, 'timeout');
  assert.deepEqual(timedOut.assumption, { slot: 'region', value: 'cn' });
  assert.equal(reversible.answer({ answerId: 'z', optionValue: 'us' }, { nowTick: 1, actor: 'session:owner' }).code, 'E_ASK_CLOSED');

  const irreversibleEnv = createAskEnvelope({ ...baseInput(), irreversible: true });
  const irreversible = new AskSession(irreversibleEnv);
  assert.equal(irreversible.timeout(1).code, 'E_ASK_CLOSED');
  irreversible.start();
  const held = irreversible.timeout(11);
  assert.equal(held.transitioned, false);
  assert.equal(held.status, 'suspended');
  assert.equal(held.policy, 'suspend-for-human');
  assert.equal(irreversible.executionSlotsUsed, 0);

  const cancelled = new AskSession(env);
  assert.equal(cancelled.cancel().status, 'cancelled');
  assert.equal(cancelled.cancel().code, 'E_ASK_CLOSED');

  const suspended = Array.from({ length: 8 }, () => {
    const s = new AskSession(env);
    s.start();
    return s;
  });
  assert.equal(suspended.reduce((n, s) => n + s.executionSlotsUsed, 0), 0);
});
