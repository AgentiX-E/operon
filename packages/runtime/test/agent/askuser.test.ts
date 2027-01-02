import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAskEnvelope, validateAskEnvelope, answerAsk, AskSession, AskError,
} from '../../dist/agent/askuser.js';
import { presentationRows, presentationDigest, freeTextProblem } from '../../dist/agent/index.js';
import { ASK_FIELDS, ASK_ERRORS } from '@agentix-e/operon-specs';

const codeOf = (error: unknown): string | undefined =>
  (error as { code?: string }).code;

const messageOf = (error: unknown): string =>
  (error as { message: string }).message;

const field = <T = unknown>(value: unknown, key: string): T =>
  (value as Record<string, unknown>)[key] as T;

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
  assert.equal(env.options[0]!.value, 'cn', 'recommended option moves first');
  assert.equal(env.options[1]!.description, 'United States');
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
  assert.throws(() => createAskEnvelope({ ...baseInput(), extra: 1 }), (e) => codeOf(e) === 'E_ASK_UNKNOWN_FIELD');
  assert.throws(() => createAskEnvelope({ ...baseInput(), slots: [] }), (e) => codeOf(e) === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), slots: ['a', 'b', 'c', 'd', 'e'] }), (e) => codeOf(e) === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), slots: [''] }), (e) => codeOf(e) === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), slots: [42] }), (e) => codeOf(e) === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), options: [{ label: 'A', value: 'a' }] }), (e) => codeOf(e) === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), options: [null, { label: 'B', value: 'b' }] }), (e) => codeOf(e) === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), options: [{ label: 'A', value: 'a', x: 1 }, { label: 'B', value: 'b' }] }), (e) => codeOf(e) === 'E_ASK_UNKNOWN_FIELD');
  assert.throws(() => createAskEnvelope({ ...baseInput(), options: [{ label: '', value: 'a' }, { label: 'B', value: 'b' }] }), (e) => codeOf(e) === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), options: [{ label: 'A', value: 'a', header: '1234567890123' }, { label: 'B', value: 'b' }] }), (e) => codeOf(e) === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), generation: -1 }), (e) => codeOf(e) === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), defaultPolicy: 'block' }), (e) => codeOf(e) === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), timeoutTicks: 0 }), (e) => codeOf(e) === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), actorScope: [''] }), (e) => codeOf(e) === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), actorScope: 'session:owner' }), (e) => codeOf(e) === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), questionId: '' }), (e) => codeOf(e) === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), source: 'not-a-uri' }), (e) => codeOf(e) === 'E_ASK_MISSING_REQUIRED');
  assert.throws(() => createAskEnvelope({ ...baseInput(), options: [{ label: 'A', value: '' }, { label: 'B', value: 'b' }] }), (e) => codeOf(e) === 'E_ASK_MISSING_REQUIRED');
});

test('option description and recommended types are checked on create and validate', () => {
  assert.throws(
    () => createAskEnvelope({ ...baseInput(), options: [{ label: 'A', value: 'a', description: 5 }, { label: 'B', value: 'b' }] }),
    (e) => e instanceof AskError && e.code === 'E_ASK_MISSING_REQUIRED' && /option 0 description/.test(messageOf(e)),
  );
  assert.throws(
    () => createAskEnvelope({ ...baseInput(), options: [{ label: 'A', value: 'a', recommended: 'yes' }, { label: 'B', value: 'b' }] }),
    (e) => e instanceof AskError && e.code === 'E_ASK_MISSING_REQUIRED' && /option 0 recommended/.test(messageOf(e)),
  );
  const env = createAskEnvelope(baseInput());
  assert.equal(validateAskEnvelope(env).ok, true);
  const badDescription = { ...env, options: [{ label: 'US', value: 'us', description: 5 }, env.options[1]!] };
  assert.equal(validateAskEnvelope(badDescription).errors.some((e) => e.path === 'options'), true);
  const badRecommended = { ...env, options: [{ label: 'US', value: 'us', recommended: 'yes' }, env.options[1]!] };
  assert.equal(validateAskEnvelope(badRecommended).errors.some((e) => e.path === 'options'), true);
});

test('validateAskEnvelope reports paths for every schema violation', () => {
  assert.equal(validateAskEnvelope(null).ok, false);
  const env = createAskEnvelope(baseInput());
  assert.equal(validateAskEnvelope(env).ok, true);

  const unknown = { ...env, extra: 1 };
  assert.equal(validateAskEnvelope(unknown).errors.some((e) => e.path === 'extra' && e.message.includes('unknown')), true);

  const missing: Record<string, unknown> = { ...env };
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
  const seen = new Map<string, string>();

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
    assert.equal(field(r, 'code'), 'E_ASK_CLOSED', `closed status ${status}`);
  }

  // 3. generation beats deadline, actor and fields
  const gen = answerAsk(env, { answerId: 'n2', foo: 1 }, { generation: 1, nowTick: 99, actor: 'nobody' });
  assert.equal(field(gen, 'code'), 'E_ASK_GENERATION_MISMATCH');
  const genHash = answerAsk(env, { answerId: 'n2', questionHash: 'wrong' }, { nowTick: 99, actor: 'nobody' });
  assert.equal(field(genHash, 'code'), 'E_ASK_GENERATION_MISMATCH');
  const genAnswer = answerAsk(env, { answerId: 'n2', generation: 0 }, { nowTick: 99, actor: 'nobody' });
  assert.equal(field(genAnswer, 'code'), 'E_ASK_GENERATION_MISMATCH');

  // 4. deadline beats actor and fields
  const expired = answerAsk(env, { answerId: 'n3', foo: 1 }, { nowTick: 11, actor: 'nobody' });
  assert.equal(field(expired, 'code'), 'E_ASK_EXPIRED');
  assert.equal(answerAsk(env, answer, { nowTick: 10, actor: 'session:owner' }).ok, true, 'deadline is inclusive');

  // 5. actor beats fields
  const actor = answerAsk(env, { answerId: 'n4', foo: 1 }, { nowTick: 1, actor: 'nobody' });
  assert.equal(field(actor, 'code'), 'E_ASK_UNAUTHORIZED_ACTOR');
  const noScope = createAskEnvelope({ ...baseInput(), actorScope: [] });
  assert.equal(answerAsk(noScope, { answerId: 'a-x', questionHash: noScope.questionHash, optionValue: 'us' }, { actor: 'anyone' }).ok, true);

  // 6. unknown field beats missing required
  const unknown = answerAsk(env, { answerId: 'n5', foo: 1 }, { nowTick: 1, actor: 'session:owner' });
  assert.equal(field(unknown, 'code'), 'E_ASK_UNKNOWN_FIELD');

  // 7. missing required
  assert.equal(field(answerAsk(env, null, { nowTick: 1, actor: 'session:owner' }), 'code'), 'E_ASK_MISSING_REQUIRED');
  assert.equal(field(answerAsk(env, { answerId: 'n6' }, { nowTick: 1, actor: 'session:owner' }), 'code'), 'E_ASK_MISSING_REQUIRED');
  assert.equal(field(answerAsk(env, { answerId: 'n7', optionValue: 'mars' }, { nowTick: 1, actor: 'session:owner' }), 'code'), 'E_ASK_MISSING_REQUIRED');

  // value rather than optionValue is accepted
  const byValue = answerAsk(env, { answerId: 'n8', value: { region: 'eu' } }, { nowTick: 1, actor: 'session:owner' });
  assert.deepEqual(field(byValue, 'values'), { region: 'eu' });

  // invalid envelope path mapping
  assert.equal(field(answerAsk(null, answer), 'code'), 'E_ASK_MISSING_REQUIRED');
  assert.equal(field(answerAsk({ ...env, extra: 1 }, answer), 'code'), 'E_ASK_UNKNOWN_FIELD');
  assert.equal(field(answerAsk({ ...env, questionHash: 'bad' }, answer), 'code'), 'E_ASK_UNKNOWN_FIELD');

  assert.equal(new Set(ASK_ERRORS).size, 9);
});

test('AskSession releases slots while suspended and handles timeout and cancel', () => {
  const env = createAskEnvelope(baseInput());
  assert.throws(() => new AskSession({}), AskError);
  const session = new AskSession(env);
  assert.equal(session.status, 'idle');
  assert.equal(session.executionSlotsUsed, 1);
  assert.equal(field<number>(session.start(), 'executionSlotsUsed'), 0);
  assert.equal(session.status, 'suspended');
  assert.equal(field(session.start(), 'code'), 'E_ASK_CLOSED');
  assert.equal(session.view().status, 'suspended');
  assert.equal(Object.isFrozen(session.view()), true);

  const answer = { answerId: 'a-1', questionHash: env.questionHash, optionValue: 'us' };
  const res = session.answer(answer, { nowTick: 2, generation: 2, actor: 'session:owner' });
  assert.equal(res.ok, true);
  assert.equal(session.status, 'resolved');
  assert.deepEqual(session.resolution, { values: { region: 'us' }, releasedSlots: ['region'] });
  assert.equal(session.answer(answer, { nowTick: 2, generation: 2, actor: 'session:owner' }).duplicate, true);
  assert.equal(field(session.answer({ ...answer, answerId: 'a-2' }, { nowTick: 2 }), 'code'), 'E_ASK_CLOSED');
  assert.equal(field(session.cancel(), 'code'), 'E_ASK_CLOSED');
  assert.equal(field(session.timeout(99), 'code'), 'E_ASK_CLOSED');

  const reversible = new AskSession(env);
  reversible.start();
  assert.deepEqual(reversible.timeout(10), { ok: true, transitioned: false, status: 'suspended' });
  const timedOut = reversible.timeout(11);
  assert.equal(field(timedOut, 'transitioned'), true);
  assert.equal(field(timedOut, 'status'), 'timeout');
  assert.deepEqual(field(timedOut, 'assumption'), { slot: 'region', value: 'cn' });
  assert.equal(field(reversible.answer({ answerId: 'z', optionValue: 'us' }, { nowTick: 1, actor: 'session:owner' }), 'code'), 'E_ASK_CLOSED');

  const irreversibleEnv = createAskEnvelope({ ...baseInput(), irreversible: true });
  const irreversible = new AskSession(irreversibleEnv);
  assert.equal(field(irreversible.timeout(1), 'code'), 'E_ASK_CLOSED');
  irreversible.start();
  const held = irreversible.timeout(11);
  assert.equal(field(held, 'transitioned'), false);
  assert.equal(field(held, 'status'), 'suspended');
  assert.equal(field(held, 'policy'), 'suspend-for-human');
  assert.equal(irreversible.executionSlotsUsed, 0);

  const cancelled = new AskSession(env);
  assert.equal(field(cancelled.cancel(), 'status'), 'cancelled');
  assert.equal(field(cancelled.cancel(), 'code'), 'E_ASK_CLOSED');

  const suspended = Array.from({ length: 8 }, () => {
    const s = new AskSession(env);
    s.start();
    return s;
  });
  assert.equal(suspended.reduce((n, s) => n + s.executionSlotsUsed, 0), 0);
});

test('AskUser v1.1 accepts bounded free text, derives Other, and orders check 8 last', () => {
  const env = createAskEnvelope(baseInput());
  const ctx = { nowTick: 1, actor: 'session:owner' };
  const accepted = answerAsk(env, { answerId: 'ft-1', questionHash: env.questionHash, freeText: 'settle in EUR' }, ctx);
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.values, { region: 'settle in EUR' });
  assert.deepEqual(accepted.releasedSlots, ['region']);
  assert.equal(accepted.status, 'resolved');

  assert.throws(() => createAskEnvelope({
    ...baseInput(),
    options: [{ label: 'Other', value: '__other__' }, { label: 'B', value: 'b' }],
  }), (e) => codeOf(e) === 'E_ASK_MISSING_REQUIRED' && /reserved Other value/.test(messageOf(e)));

  assert.equal(answerAsk(env, { answerId: 'ft-2', freeText: 'a'.repeat(1000) }, ctx).ok, true);
  assert.equal(answerAsk(env, { answerId: 'ft-3', freeText: '😀'.repeat(1000) }, ctx).ok, true);
  const bad = (answer: unknown, expectedReason: string): void => {
    const result = answerAsk(env, answer, ctx);
    assert.equal(result.ok, false);
    assert.equal(field(result, 'code'), 'E_ASK_FREE_TEXT_INVALID');
    assert.equal(field<Record<string, unknown>>(result, 'details').reason, expectedReason);
  };
  bad({ answerId: 'b1', freeText: 42 }, 'not-a-string');
  bad({ answerId: 'b2', freeText: '   ' }, 'empty');
  bad({ answerId: 'b3', freeText: 'a'.repeat(1001) }, 'too-long');
  bad({ answerId: 'b4', freeText: 'a\u0001b' }, 'control-char');
  bad({ answerId: 'b5', freeText: 'ok', optionValue: 'us' }, 'stand-alone');
  bad({ answerId: 'b6', freeText: 'ok', value: { region: 'eu' } }, 'stand-alone');
  assert.equal(answerAsk(env, { answerId: 'b7', freeText: 'ok' }, { ...ctx, maxFreeTextChars: 1 }).ok, false);
  assert.throws(() => answerAsk(env, { answerId: 'b8', freeText: 'ok' }, { ...ctx, maxFreeTextChars: 0 }), AskError);
  assert.throws(() => answerAsk(env, { answerId: 'b9', freeText: 'ok' }, { ...ctx, maxFreeTextChars: 1.5 }), AskError);

  // Checks 1..7 keep their precedence over check 8.
  assert.equal(field(answerAsk(env, null, ctx), 'code'), 'E_ASK_MISSING_REQUIRED');
  assert.equal(field(answerAsk(env, { answerId: 'c1' }, ctx), 'code'), 'E_ASK_MISSING_REQUIRED');
  assert.equal(field(answerAsk(env, { answerId: 'c2', optionValue: 'mars', freeText: '' }, ctx), 'code'), 'E_ASK_MISSING_REQUIRED');

  const seen = new Map<string, string>();
  assert.equal(answerAsk(env, { answerId: 'c3', freeText: 'one' }, { ...ctx, seen }).ok, true);
  assert.equal(answerAsk(env, { answerId: 'c3', freeText: 'one' }, { ...ctx, seen }).duplicate, true);
  const conflict = answerAsk(env, { answerId: 'c3', freeText: 'two' }, { ...ctx, seen });
  assert.equal(field(conflict, 'code'), 'E_ASK_DUPLICATE_ANSWER');
  assert.equal(field(answerAsk(env, { answerId: 'c3', freeText: '' }, { ...ctx, seen }), 'code'), 'E_ASK_DUPLICATE_ANSWER');

  assert.equal(field(answerAsk(env, { answerId: 'c4', freeText: '' }, { ...ctx, status: 'cancelled' }), 'code'), 'E_ASK_CLOSED');
  assert.equal(field(answerAsk(env, { answerId: 'c5', freeText: '' }, { ...ctx, generation: 9 }), 'code'), 'E_ASK_GENERATION_MISMATCH');
  assert.equal(field(answerAsk(env, { answerId: 'c6', freeText: '' }, { ...ctx, nowTick: 11 }), 'code'), 'E_ASK_EXPIRED');
  assert.equal(field(answerAsk(env, { answerId: 'c7', freeText: '' }, { ...ctx, actor: 'someone' }), 'code'), 'E_ASK_UNAUTHORIZED_ACTOR');
  assert.equal(field(answerAsk(env, { answerId: 'c8', freeText: 'ok', nope: 1 }, ctx), 'code'), 'E_ASK_UNKNOWN_FIELD');

  const session = new AskSession(env);
  session.start();
  const answered = session.answer({ answerId: 'ft-s', freeText: 'by hand' }, { nowTick: 2, actor: 'session:owner' });
  assert.deepEqual(field(answered, 'values'), { region: 'by hand' });
  assert.equal(session.status, 'resolved');

  const rows = presentationRows(env);
  assert.deepEqual(rows, [
    { kind: 'option', label: 'CN', displayLabel: 'CN (Recommended)', value: 'cn', recommended: true, header: 'CN' },
    { kind: 'option', label: 'US', displayLabel: 'US', value: 'us', recommended: false, description: 'United States' },
    { kind: 'other', label: 'Other', displayLabel: 'Other', value: '__other__', freeText: true, recommended: false },
  ]);
  assert.equal(rows.length, 3);
  assert.equal(freeTextProblem('free'), null);
  assert.equal(freeTextProblem(''), 'empty');
  assert.equal(presentationDigest(env, (value) => JSON.stringify(value)).startsWith('['), true);
  assert.match(presentationDigest(env, (value) => JSON.stringify(value)), /__other__/);
});

test('createAskEnvelope carries optional metadata without changing question identity', () => {
  const plain = createAskEnvelope(baseInput());
  assert.equal(Object.prototype.hasOwnProperty.call(plain, 'metadata'), false);

  const source = { traceId: 't-1', nested: { attempt: 2 }, tags: ['a'] };
  const withMeta = createAskEnvelope({ ...baseInput(), metadata: source });
  assert.equal(Object.keys(withMeta).length, 13);
  assert.deepEqual(field(withMeta, 'metadata'), { traceId: 't-1', nested: { attempt: 2 }, tags: ['a'] });
  assert.equal(withMeta.questionHash, plain.questionHash, 'metadata is not part of questionHash');
  assert.equal(withMeta.dedupeKey, plain.dedupeKey, 'metadata is not part of dedupeKey');
  assert.equal(validateAskEnvelope(withMeta).ok, true);
  assert.equal(Object.isFrozen(field(withMeta, 'metadata')), true);
  assert.equal(Object.isFrozen(field(field(withMeta, 'metadata'), 'nested')), true);
  source.traceId = 'mutated';
  source.nested.attempt = 99;
  assert.equal(field(field(withMeta, 'metadata'), 'traceId'), 't-1', 'the envelope owns its copy');

  for (const bad of ['text', 7, [], { fn: () => 1 }, { nan: Number.NaN }, { a: { b: { c: { d: { e: { f: 1 } } } } } }]) {
    assert.throws(
      () => createAskEnvelope({ ...baseInput(), metadata: bad }),
      (e) => e instanceof AskError && codeOf(e) === 'E_ASK_METADATA_INVALID',
    );
  }
  assert.throws(
    () => createAskEnvelope({ ...baseInput(), metadata: { text: 'x'.repeat(2100) } }),
    (e) => e instanceof AskError && codeOf(e) === 'E_ASK_METADATA_INVALID',
  );

  const invalid = validateAskEnvelope({ ...withMeta, metadata: { fn: () => 1 } });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.errors.some((e) => e.path === 'metadata' && e.message.includes('not-json')), true);
  const undefinedMeta = validateAskEnvelope({ ...plain, metadata: undefined });
  assert.equal(undefinedMeta.ok, false);
  assert.equal(undefinedMeta.errors.some((e) => e.path === 'metadata'), true);
  const answered = answerAsk(withMeta, { answerId: 'a-meta', optionValue: 'us' }, { actor: 'session:owner' });
  assert.equal(answered.ok, true);
  assert.deepEqual(field(answered, 'values'), { region: 'us' });
});

test('validateAskEnvelope rejects malformed actor scopes before answerAsk reads them', () => {
  const env = createAskEnvelope(baseInput());
  for (const actorScope of [null, 'human', [7], ['']]) {
    const malformed = { ...env, actorScope };
    const check = validateAskEnvelope(malformed);
    assert.equal(check.ok, false);
    assert.equal(check.errors.some((e) => e.path === 'actorScope'), true);
    const result = answerAsk(malformed, baseAnswer(), { actor: 'human:alice' });
    assert.equal(result.ok, false);
  }
  assert.equal(validateAskEnvelope({ ...env, actorScope: [] }).ok, true);
});
