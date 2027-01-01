import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_SKILL_ERRORS, ASK_DECISION_SCHEMA, buildAskTask, openAskTask, askDecisionValidator,
  askTaskView, createHitlHub, createHitlHttpServer,
} from '../../dist/skills/index.js';
import { hash } from '../../dist/skills/hash.js';

const { INPUT, HITL_ANSWER_INVALID, HITL_ANSWER_CONFLICT, HITL_CLOSED } = API_SKILL_ERRORS;
const isCode = (code: string) => (err: unknown) => (err as { code?: unknown }).code === code;

type LooseAnswer = Record<string, unknown> & {
  verdict?: string;
  reason?: string | null;
  values?: Record<string, unknown>;
  freeText?: string;
};
type LooseOutcome = {
  ok: boolean;
  code?: string;
  details?: Record<string, unknown>;
  duplicate?: boolean;
  task: { answer: LooseAnswer | null };
};
const asOutcome = (outcome: unknown): LooseOutcome => outcome as LooseOutcome;

const OPTIONS = [
  { label: 'US', value: 'us' },
  { label: 'CN', value: 'cn', recommended: true, header: 'CN' },
];

type EnvelopeOverrides = {
  questionId?: string;
  slots?: string[];
  options?: unknown[];
  generation?: number;
  [key: string]: unknown;
};

function makeEnvelope(overrides: EnvelopeOverrides = {}) {
  const questionId = overrides.questionId ?? 'q-1';
  const slots = overrides.slots ?? ['region'];
  const options = overrides.options ?? OPTIONS;
  const generation = overrides.generation ?? 0;
  const base = {
    questionId,
    questionHash: hash({ questionId, slots, options: options.map((o) => ({ ...(o as Record<string, unknown>) })), generation }),
    slots,
    options,
    defaultPolicy: 'safe-guess-with-assumption',
    blocking: false,
    timeoutTicks: 12,
    dedupeKey: `${questionId}:abc:${generation}`,
    generation,
    irreversible: false,
    actorScope: ['human:alice'],
    source: 'operon://skills',
  };
  return { ...base, ...overrides };
}

function withoutKeys(source: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const copy = { ...source };
  for (const key of keys) delete copy[key];
  return copy;
}

test('ASK_CONTRACT validates envelopes and builds task payloads', () => {
  assert.equal(Object.isFrozen(ASK_DECISION_SCHEMA), true);
  assert.deepEqual(ASK_DECISION_SCHEMA, { allowed: ['answer', 'reject'], reasonRequiredFor: ['reject'] });

  for (const input of [null, 'x', 5]) {
    assert.throws(() => buildAskTask(input), isCode(INPUT));
  }
  assert.throws(() => buildAskTask({ envelope: makeEnvelope(), extra: 1 }), isCode(INPUT));

  const valid = makeEnvelope();
  const badEnvelopes = [
    null, [], 'x',
    { ...valid, unexpected: true },
    (() => { const { slots, ...rest } = valid; return rest; })(),
    { ...valid, questionId: '' },
    { ...valid, slots: [] },
    { ...valid, slots: 'region' },
    { ...valid, slots: ['a', 'b', 'c', 'd', 'e'] },
    { ...valid, slots: [''] },
    { ...valid, options: {} },
    { ...valid, options: [OPTIONS[0]] },
    { ...valid, options: [...OPTIONS, { label: 'A', value: 'a' }, { label: 'B', value: 'b' }, { label: 'C', value: 'c' }] },
    { ...valid, options: [null, OPTIONS[1]] },
    { ...valid, options: [{ label: '', value: 'us' }, OPTIONS[1]] },
    { ...valid, options: [{ label: 'US', value: '' }, OPTIONS[1]] },
    { ...valid, options: [{ label: 'Other', value: '__other__' }, OPTIONS[1]] },
    { ...valid, options: [{ ...OPTIONS[0], description: 5 }, OPTIONS[1]] },
    { ...valid, options: [{ ...OPTIONS[0], recommended: 'yes' }, OPTIONS[1]] },
    { ...valid, options: [{ ...OPTIONS[0], header: '' }, OPTIONS[1]] },
    { ...valid, options: [{ ...OPTIONS[0], header: '1234567890123' }, OPTIONS[1]] },
    { ...valid, defaultPolicy: 'ask-later' },
    { ...valid, blocking: true },
    { ...valid, timeoutTicks: 0 },
    { ...valid, timeoutTicks: 1.5 },
    { ...valid, dedupeKey: '' },
    { ...valid, generation: -1 },
    { ...valid, irreversible: 'no' },
    { ...valid, actorScope: 'human:alice' },
    { ...valid, actorScope: [''] },
    { ...valid, source: 'skills' },
    { ...valid, questionHash: 'deadbeef' },
  ];
  for (const bad of badEnvelopes) {
    assert.throws(() => buildAskTask({ envelope: bad }), isCode(INPUT), JSON.stringify(bad));
  }

  const task = buildAskTask({
    envelope: valid, title: 'Pick region', requestedBy: 'agent:x', expiresAt: 500, revision: 2,
  });
  assert.equal(task.kind, 'ask');
  assert.equal(task.title, 'Pick region');
  assert.equal(task.subjectDigest, valid.questionHash);
  assert.deepEqual(task.decisionSchema, ASK_DECISION_SCHEMA);
  assert.deepEqual(task.binding, {
    questionId: 'q-1',
    questionHash: valid.questionHash,
    generation: 0,
    slots: ['region'],
    dedupeKey: valid.dedupeKey,
    source: 'operon://skills',
  });
  assert.deepEqual(task.prompt.envelope, valid);
  assert.equal(task.prompt.rows.length, 3);
  assert.deepEqual(task.prompt.rows.map((row) => [row.kind, row.value, row.displayLabel]), [
    ['option', 'us', 'US'],
    ['option', 'cn', 'CN (Recommended)'],
    ['other', '__other__', 'Other'],
  ]);
  assert.equal(task.prompt.rowsDigest, hash(task.prompt.rows));
  assert.equal(task.requestedBy, 'agent:x');
  assert.equal(task.expiresAt, 500);
  assert.equal(task.revision, 2);

  const bare = buildAskTask({ envelope: valid });
  assert.equal(bare.title, 'q-1');
  assert.equal(bare.subjectDigest, valid.questionHash);
  const customSubject = buildAskTask({ envelope: valid, subjectDigest: 'sha256:custom' });
  assert.equal(customSubject.subjectDigest, 'sha256:custom');

  assert.throws(() => openAskTask(null, { envelope: valid }), isCode(INPUT));
  assert.throws(() => openAskTask({}, { envelope: valid }), isCode(INPUT));
  const hub = createHitlHub({ now: () => 1000 });
  const opened = openAskTask(hub, { envelope: valid });
  assert.equal(opened.kind, 'ask');
  assert.equal(opened.prompt.envelope.questionId, 'q-1');
  assert.deepEqual(opened.decisionSchema, { allowed: ['answer', 'reject'], reasonRequiredFor: ['reject'] });
  const again = openAskTask(hub, { envelope: valid, title: 'another title' });
  assert.equal(again.id, opened.id);
  assert.equal(again.title, 'q-1');
});

test('ASK_CONTRACT views recompute rows and detect cache drift', () => {
  const envelope = makeEnvelope();
  const hub = createHitlHub({ now: () => 1000 });
  const task = openAskTask(hub, { envelope });

  assert.equal(askTaskView(null), null);
  assert.equal(askTaskView({ kind: 'release', prompt: {} }), null);
  assert.equal(askTaskView({ kind: 'ask', prompt: {} }), null);
  assert.equal(askTaskView({ kind: 'ask', prompt: 'x' }), null);

  const view = askTaskView(task)!;
  assert.equal(Object.isFrozen(view), true);
  assert.equal(view.id, task.id);
  assert.equal(view.questionId, 'q-1');
  assert.equal(view.rows.length, 3);
  assert.equal(view.rowsDigest, task.prompt.rowsDigest);
  assert.equal(view.verified, true);
  assert.deepEqual(view.envelope, envelope);

  const driftedDigest = structuredClone(task);
  driftedDigest.prompt.rowsDigest = 'tampered';
  assert.equal(askTaskView(driftedDigest)!.verified, false);

  const driftedRows = structuredClone(task);
  driftedRows.prompt.rows = [driftedRows.prompt.rows[2]!];
  assert.equal(askTaskView(driftedRows)!.verified, false);

  const missingRows = structuredClone(task);
  delete (missingRows.prompt as Record<string, unknown>).rows;
  assert.equal(askTaskView(missingRows)!.verified, false);
});

test('ASK_CONTRACT malformed stored envelopes fail closed instead of throwing', async () => {
  const envelope = makeEnvelope();
  const brokenEnvelopes: Array<[string, Record<string, unknown>]> = [
    ['no options', withoutKeys(envelope, ['options'])],
    ['options not an array', { ...envelope, options: 'us,cn' }],
    ['option element null', { ...envelope, options: [null, { label: 'CN', value: 'cn' }] }],
    ['options out of bounds', { ...envelope, options: [{ label: 'US', value: 'us' }] }],
    ['no slots', withoutKeys(envelope, ['slots'])],
    ['slots not an array', { ...envelope, slots: 'region' }],
    ['no actorScope', withoutKeys(envelope, ['actorScope'])],
    ['actorScope not an array', { ...envelope, actorScope: 'human:alice' }],
    ['blocking true', { ...envelope, blocking: true }],
    ['stale questionHash', { ...envelope, questionHash: 'deadbeef' }],
    ['missing dedupeKey', withoutKeys(envelope, ['dedupeKey'])],
    ['unknown envelope field', { ...envelope, extra: 1 }],
  ];
  for (const [label, stored] of brokenEnvelopes) {
    const task = { kind: 'ask', id: 'hitl_x', prompt: { envelope: stored } };
    assert.equal(askTaskView(task), null, `askTaskView ${label}`);
    const outcome = askDecisionValidator(task, { verdict: 'answer', by: 'human:alice', optionValue: 'us' }) as {
      ok: boolean; askCode?: string; details?: Record<string, unknown>;
    };
    assert.equal(outcome.ok, false, `askDecisionValidator ${label}`);
    assert.equal(outcome.askCode, 'E_ASK_MISSING_REQUIRED', label);
    assert.equal(outcome.details?.field, 'envelope', label);
    assert.equal(typeof outcome.details?.problem, 'string', label);
  }

  // A hub opened through the legacy path accepts any object prompt for kind
  // "ask"; answering such a task must return the named refusal, keep the task
  // open and emit no answer events, never surface an untyped TypeError.
  const hub = createHitlHub({ now: () => 1000, onDecision: askDecisionValidator });
  const opened = hub.open({
    kind: 'ask',
    subjectDigest: 'subject-malformed',
    prompt: { envelope: brokenEnvelopes[0]![1] },
  });
  const refused = asOutcome(hub.answer(opened.id, {
    answerId: 'a-broken', revision: 1, verdict: 'answer', by: 'human:alice', reason: 'unblock',
    optionValue: 'us',
  }));
  assert.equal(refused.ok, false);
  assert.equal(refused.code, HITL_ANSWER_INVALID);
  assert.equal(refused.details?.askCode, 'E_ASK_MISSING_REQUIRED');
  assert.equal(refused.details?.field, 'envelope');
  assert.equal(hub.get(opened.id)!.status, 'open');
  const events = (hub.events(opened.id) as { events: unknown[] }).events;
  assert.equal(events.length, 3);

  // The same refusal crosses the real HTTP edge: 400 with details.askCode and
  // the task still readable, never a 500 from an untyped throw.
  const server = createHitlHttpServer({ hub });
  try {
    const { url } = await server.listen();
    const posted = await fetch(`${url}/hitl/tasks/${opened.id}/answers`, {
      method: 'POST',
      body: JSON.stringify({
        answerId: 'a-http', revision: 1, verdict: 'answer', by: 'human:alice', reason: 'unblock', optionValue: 'us',
      }),
    });
    const body = (await posted.json()) as { code?: string; details?: Record<string, unknown> };
    assert.equal(posted.status, 400);
    assert.equal(body.code, HITL_ANSWER_INVALID);
    assert.equal(body.details?.askCode, 'E_ASK_MISSING_REQUIRED');
    assert.equal(body.details?.field, 'envelope');
    const read = await fetch(`${url}/hitl/tasks/${opened.id}`);
    assert.equal(read.status, 200);
    const readBody = (await read.json()) as { task: { status?: string } };
    assert.equal(readBody.task.status, 'open');
  } finally {
    await server.closeNow();
  }
});

test('HITL ask tasks answer through the shared validator and refuse with askCode', () => {
  const envelope = makeEnvelope();
  const hub = createHitlHub({ now: () => 1000, onDecision: askDecisionValidator });
  const task = openAskTask(hub, { envelope });
  const base = { answerId: 'r1', revision: 1, verdict: 'answer', by: 'human:alice' };

  assert.equal(askDecisionValidator(null, {}).ok, true);
  assert.equal(askDecisionValidator({ kind: 'release' }, {}).ok, true);
  assert.equal(askDecisionValidator({ kind: 'ask', prompt: {} }, { verdict: 'reject' }).ok, true);
  assert.equal(askDecisionValidator({ kind: 'ask', prompt: {} }, 'x').ok, true);
  assert.equal(askDecisionValidator({ kind: 'ask', prompt: {} }, { verdict: 'answer' }).ok, true);
  assert.equal(askDecisionValidator({ kind: 'ask', prompt: 'x' }, { verdict: 'answer' }).ok, true);
  assert.equal(
    (askDecisionValidator({ kind: 'ask', prompt: { envelope } }, { verdict: 'answer', by: 5, optionValue: 'us' }) as { askCode?: string }).askCode,
    'E_ASK_UNAUTHORIZED_ACTOR',
  );

  const refusals: Array<[Record<string, unknown>, string, Record<string, unknown>]> = [
    [base, 'E_ASK_MISSING_REQUIRED', { field: 'optionValue' }],
    [{ ...base, optionValue: 'mars' }, 'E_ASK_MISSING_REQUIRED', { field: 'optionValue' }],
    [{ ...base, optionValue: 'us', extra: 1 }, 'E_ASK_UNKNOWN_FIELD', { unknown: ['extra'] }],
    [{ ...base, by: 'human:bob', optionValue: 'us' }, 'E_ASK_UNAUTHORIZED_ACTOR', { actor: 'human:bob' }],
    [{ ...base, actor: 'human:bob', optionValue: 'us' }, 'E_ASK_UNAUTHORIZED_ACTOR', { actor: 'human:alice' }],
    [{ ...base, generation: 1, optionValue: 'us' }, 'E_ASK_GENERATION_MISMATCH', { expected: 0 }],
    [{ ...base, questionHash: 'deadbeef', optionValue: 'us' }, 'E_ASK_GENERATION_MISMATCH', { expected: envelope.questionHash }],
    [{ ...base, freeText: 5 }, 'E_ASK_FREE_TEXT_INVALID', { reason: 'not-a-string' }],
    [{ ...base, freeText: '   ' }, 'E_ASK_FREE_TEXT_INVALID', { reason: 'empty' }],
    [{ ...base, freeText: 'x'.repeat(1001) }, 'E_ASK_FREE_TEXT_INVALID', { reason: 'too-long' }],
    [{ ...base, freeText: 'bad\u0000text' }, 'E_ASK_FREE_TEXT_INVALID', { reason: 'control-char' }],
    [{ ...base, freeText: 'custom', optionValue: 'us' }, 'E_ASK_FREE_TEXT_INVALID', { reason: 'stand-alone' }],
  ];
  for (const [input, askCode, details] of refusals) {
    const outcome = asOutcome(hub.answer(task.id, input));
    assert.equal(outcome.ok, false, askCode);
    assert.equal(outcome.code, HITL_ANSWER_INVALID);
    assert.deepEqual(outcome.details, { ...details, askCode });
  }
  // Hub-level rules run before the hook: a reject without a reason carries no askCode.
  const noReason = asOutcome(hub.answer(task.id, { answerId: 'r-reject', revision: 1, verdict: 'reject', by: 'human:alice' }));
  assert.equal(noReason.code, HITL_ANSWER_INVALID);
  assert.equal(noReason.details, undefined);
  assert.equal(hub.get(task.id)!.status, 'open');
  const eventsBefore = (hub.events(task.id) as { events: Array<{ data: Record<string, unknown> }> }).events;
  assert.equal(eventsBefore.length, 3);

  const accepted = asOutcome(hub.answer(task.id, { ...base, answerId: 'a1', optionValue: 'cn' }));
  assert.equal(accepted.ok, true);
  assert.equal(accepted.duplicate, false);
  assert.deepEqual(accepted.task.answer, {
    answerId: 'a1',
    revision: 1,
    verdict: 'answer',
    by: 'human:alice',
    reason: null,
    questionHash: envelope.questionHash,
    generation: 0,
    values: { region: 'cn' },
    optionValue: 'cn',
    at: 1000,
  });
  const events = (hub.events(task.id) as { events: Array<{ data: Record<string, unknown> }> }).events;
  assert.deepEqual(events.at(-2)!.data.answer, accepted.task.answer);

  const replay = asOutcome(hub.answer(task.id, { ...base, answerId: 'a1', optionValue: 'cn' }));
  assert.equal(replay.ok, true);
  assert.equal(replay.duplicate, true);
  const conflict = asOutcome(hub.answer(task.id, { ...base, answerId: 'a1', optionValue: 'us' }));
  assert.equal(conflict.code, HITL_ANSWER_CONFLICT);
  const closed = asOutcome(hub.answer(task.id, { ...base, answerId: 'a2', optionValue: 'us' }));
  assert.equal(closed.code, HITL_CLOSED);

  const rejectTask = openAskTask(hub, { envelope: makeEnvelope({ questionId: 'q-reject' }) });
  const rejected = asOutcome(hub.answer(rejectTask.id, {
    answerId: 'rr', revision: 1, verdict: 'reject', by: 'human:alice', reason: 'not my call',
  }));
  assert.equal(rejected.ok, true);
  assert.equal(rejected.task.answer!.verdict, 'reject');
  assert.equal(rejected.task.answer!.reason, 'not my call');
  assert.equal('values' in rejected.task.answer!, false);

  const freeTask = openAskTask(hub, { envelope: makeEnvelope({ questionId: 'q-free' }) });
  const free = asOutcome(hub.answer(freeTask.id, { answerId: 'f1', revision: 1, verdict: 'answer', by: 'human:alice', freeText: '京都' }));
  assert.equal(free.ok, true);
  assert.deepEqual(free.task.answer!.values, { region: '京都' });
  assert.equal(free.task.answer!.freeText, '京都');

  const maxTask = openAskTask(hub, { envelope: makeEnvelope({ questionId: 'q-max' }) });
  const maxText = 'a'.repeat(1000);
  const boundary = asOutcome(hub.answer(maxTask.id, { answerId: 'm1', revision: 1, verdict: 'answer', by: 'human:alice', freeText: maxText }));
  assert.equal(boundary.ok, true);
  assert.equal(boundary.task.answer!.values!.region, maxText);

  const valueTask = openAskTask(hub, { envelope: makeEnvelope({ questionId: 'q-value', slots: ['region', 'zone'] }) });
  const mapped = asOutcome(hub.answer(valueTask.id, {
    answerId: 'v1', revision: 1, verdict: 'answer', by: 'human:alice', value: { region: 'eu', zone: 'b' },
  }));
  assert.equal(mapped.ok, true);
  assert.deepEqual(mapped.task.answer!.values, { region: 'eu', zone: 'b' });

  const legacy = hub.open({ kind: 'ask', subjectDigest: 'sha256:legacy-ask' });
  const legacyAnswer = asOutcome(hub.answer(legacy.id, {
    answerId: 'l1', revision: 1, verdict: 'answer', by: 'alice', reason: 'old contract',
  }));
  assert.equal(legacyAnswer.ok, true);
  assert.equal('values' in legacyAnswer.task.answer!, false);
});

test('HITL_HUB validates decisionSchema overrides and onDecision outcomes', () => {
  assert.throws(() => createHitlHub({ onDecision: 'x' }), isCode(INPUT));
  const hub = createHitlHub({ now: () => 500 });
  const badSchemas = [
    null, 'x', [],
    {}, { allowed: 'approve' }, { allowed: [] }, { allowed: [5] }, { allowed: [''] },
    { allowed: ['approve'], reasonRequiredFor: 'reject' },
    { allowed: ['approve'], reasonRequiredFor: [5] },
    { allowed: ['approve'], reasonRequiredFor: ['reject'] },
    { allowed: ['approve'], reasonRequiredFor: [], extra: true },
  ];
  for (const [index, decisionSchema] of badSchemas.entries()) {
    assert.throws(() => hub.open({
      kind: 'release', subjectDigest: `schema-${index}`, decisionSchema,
    } as unknown as Parameters<typeof hub.open>[0]), isCode(INPUT));
  }
  const custom = hub.open({
    kind: 'release',
    subjectDigest: 'schema-ok',
    decisionSchema: { allowed: ['approve', 'reject'], reasonRequiredFor: [] },
  } as unknown as Parameters<typeof hub.open>[0]);
  assert.deepEqual(custom.decisionSchema, { allowed: ['approve', 'reject'], reasonRequiredFor: [] });
  const customReject = asOutcome(hub.answer(custom.id, {
    answerId: 'c1', revision: 1, verdict: 'reject', by: 'alice',
  }));
  assert.equal(customReject.ok, true);

  const seen: unknown[][] = [];
  const observed = createHitlHub({
    now: () => 500,
    onDecision: (task: Record<string, unknown>, input: Record<string, unknown>) => {
      seen.push([task.kind, input.verdict, Object.isFrozen(task)]);
      return null;
    },
  });
  const observedTask = observed.open({ kind: 'release', subjectDigest: 'observed-hook' });
  const observedAnswer = asOutcome(observed.answer(observedTask.id, {
    answerId: 'o1', revision: 1, verdict: 'approve', by: 'alice',
  }));
  assert.equal(observedAnswer.ok, true);
  assert.deepEqual(seen, [['release', 'approve', true]]);

  const scripted = (outcome: unknown) => createHitlHub({ now: () => 500, onDecision: () => outcome });
  const nonObject = scripted('x');
  const nonObjectTask = nonObject.open({ kind: 'release', subjectDigest: 'hook-non-object' });
  assert.throws(() => nonObject.answer(nonObjectTask.id, {
    answerId: 'n1', revision: 1, verdict: 'approve', by: 'alice',
  }), isCode(INPUT));
  assert.equal(nonObject.get(nonObjectTask.id)!.status, 'open');

  const invalidOutcome = scripted({});
  const invalidTask = invalidOutcome.open({ kind: 'release', subjectDigest: 'hook-invalid' });
  assert.throws(() => invalidOutcome.answer(invalidTask.id, {
    answerId: 'n2', revision: 1, verdict: 'approve', by: 'alice',
  }), isCode(INPUT));

  const refusalHub = scripted({ ok: false, askCode: 'E_ASK_CLOSED', message: 'custom refusal' });
  const refusalTask = refusalHub.open({ kind: 'release', subjectDigest: 'hook-refusal' });
  const refusal = asOutcome(refusalHub.answer(refusalTask.id, {
    answerId: 'n3', revision: 1, verdict: 'approve', by: 'alice',
  }));
  assert.equal(refusal.code, HITL_ANSWER_INVALID);
  assert.deepEqual(refusal.details, { askCode: 'E_ASK_CLOSED' });

  const detailedHub = scripted({
    ok: false, askCode: 'E_ASK_UNKNOWN_FIELD', message: 'custom details', details: { unknown: ['x'] },
  });
  const detailedTask = detailedHub.open({ kind: 'release', subjectDigest: 'hook-detailed' });
  const detailed = asOutcome(detailedHub.answer(detailedTask.id, {
    answerId: 'n4', revision: 1, verdict: 'approve', by: 'alice',
  }));
  assert.deepEqual(detailed.details, { unknown: ['x'], askCode: 'E_ASK_UNKNOWN_FIELD' });

  const plainAccept = scripted({ ok: true });
  const plainTask = plainAccept.open({ kind: 'release', subjectDigest: 'hook-plain' });
  const plain = asOutcome(plainAccept.answer(plainTask.id, {
    answerId: 'n5', revision: 1, verdict: 'approve', by: 'alice',
  }));
  assert.equal(plain.ok, true);
  assert.equal('z' in plain.task.answer!, false);

  const extraAccept = scripted({ ok: true, answer: { z: 1 } });
  const extraTask = extraAccept.open({ kind: 'release', subjectDigest: 'hook-extra' });
  const extra = asOutcome(extraAccept.answer(extraTask.id, {
    answerId: 'n6', revision: 1, verdict: 'approve', by: 'alice',
  }));
  assert.equal(extra.ok, true);
  assert.equal(extra.task.answer!.z, 1);
});

test('HITL_SERVER exposes contract refusals with details and accepts free text', async () => {
  const envelope = makeEnvelope();
  const hub = createHitlHub({ now: () => 1000, onDecision: askDecisionValidator });
  const task = openAskTask(hub, { envelope });
  const server = createHitlHttpServer({ hub });
  try {
    const { url } = await server.listen();
    type HttpBody = Record<string, unknown> & { task: { answer: LooseAnswer } };
    const post = async (body: unknown): Promise<{ status: number; body: HttpBody }> => {
      const response = await fetch(`${url}/hitl/tasks/${task.id}/answers`, {
        method: 'POST', body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as HttpBody };
    };
    const refused = await post({ answerId: 'h0', revision: 1, verdict: 'answer', by: 'human:alice' });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.code, HITL_ANSWER_INVALID);
    assert.deepEqual(refused.body.details, {
      field: 'optionValue', askCode: 'E_ASK_MISSING_REQUIRED',
    });

    const accepted = await post({
      answerId: 'h1', revision: 1, verdict: 'answer', by: 'human:alice', freeText: '上海',
    });
    assert.equal(accepted.status, 201);
    assert.equal(accepted.body.accepted, true);
    assert.deepEqual(accepted.body.task.answer.values, { region: '上海' });
    assert.equal(accepted.body.task.answer.freeText, '上海');

    const replay = await post({
      answerId: 'h1', revision: 1, verdict: 'answer', by: 'human:alice', freeText: '上海',
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.duplicate, true);
  } finally {
    await server.closeNow();
  }
});

test('ask envelopes may carry the optional metadata carrier into the HITL task', () => {
  const withMeta = makeEnvelope({ metadata: { traceId: 't-1', nested: { attempt: 2 } } });
  const task = buildAskTask({ envelope: withMeta });
  assert.deepEqual(task.prompt.envelope.metadata, { traceId: 't-1', nested: { attempt: 2 } });
  assert.equal(task.binding.questionHash, withMeta.questionHash);

  for (const bad of ['text', [], { fn: () => 1 }, { '': 1 }, { a: { b: { c: { d: { e: { f: 1 } } } } } }]) {
    const invalid = makeEnvelope({ metadata: bad });
    assert.throws(() => buildAskTask({ envelope: invalid }), isCode(INPUT));
  }
});
