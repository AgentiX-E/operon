import test from 'node:test';
import assert from 'node:assert/strict';
import { ACCESS_DISCLOSURE_KINDS, ACCESS_DISCLOSURE_ERRORS, ACCESS_ERRORS } from '@agentix-e/operon-specs';
import {
  API_SKILL_SCHEMA,
  evaluateSkill, buildReleaseChangeSet,
  ACCESS_DISCLOSURE_SCHEMA, ACCESS_RELEASE_PURPOSE, AccessDisclosureError,
  buildAccessDisclosure, assertAccessDisclosure, validateDisclosureAnnotations,
  requestAccessReleaseTask, accessReleaseValidator,
  createHitlHub, hash,
} from '../../dist/skills/index.js';

const isInput = (error: unknown) => (error as { code?: unknown } | null | undefined)?.code === 'E_API_SKILL_INPUT';
const isCode = (code: string, type: unknown = AccessDisclosureError) => (error: unknown) =>
  error instanceof (type as new (...args: never[]) => object) && (error as { code?: unknown }).code === code;
const clone = <T>(value: T): T => structuredClone(value);

type MutableItem = {
  extra?: unknown;
  title?: unknown;
  itemId: unknown;
  path: unknown;
  content: unknown;
  lines: number;
  anchor: { startLine: number; endLine: number; [key: string]: unknown } | null;
  commentable: unknown;
  digest: unknown;
};
type MutableDisclosure = {
  extra?: unknown;
  schema: unknown;
  items: Array<MutableItem | null> | null;
  digest: unknown;
};
const detailsOf = (outcome: unknown): Record<string, unknown> => (outcome as { details: Record<string, unknown> }).details;

const CATALOG = {
  operations: [
    { operationId: 'createOrder', method: 'POST', pathTemplate: '/orders', summary: 'Create an order' },
    { operationId: 'getOrder', method: 'GET', pathTemplate: '/orders/{orderId}', summary: 'Read an order' },
  ],
  environments: {
    'non-prod': { baseUrl: 'http://127.0.0.1:8080/v1/' },
    prod: { baseUrl: 'https://api.example.com' },
  },
};

const SKILL = {
  schema: API_SKILL_SCHEMA,
  name: 'order-flow',
  version: '1.0.0',
  inputs: {},
  steps: [
    {
      stepId: 'create',
      operationId: 'createOrder',
      method: 'POST',
      path: '/orders',
      inputs: { path: {}, query: {}, body: {} },
      extract: { outputs: { id: 'body.id' } },
      successCriteria: [],
      onSuccess: [],
      onFailure: [],
    },
    {
      stepId: 'read',
      operationId: 'getOrder',
      method: 'GET',
      path: '/orders/{orderId}',
      inputs: { path: { orderId: '{{steps.create.outputs.id}}' }, query: {}, body: {} },
      extract: { outputs: { id: 'body.id' } },
      successCriteria: [],
      onSuccess: [],
      onFailure: [],
    },
  ],
};

const MAPPING = Object.freeze({
  mappingDigest: 'a'.repeat(64),
  entries: [
    { kind: 'tool', id: 'orders.read', effect: 'permit' },
    { kind: 'skill', id: 'refund', effect: 'deny' },
  ],
});

const okProxy = {
  transport: 'staff-proxy',
  invoke: async (request: { stepId: string }) => ({
    status: 200, body: { id: 'ord-1' }, via: 'staff-proxy', exchangeId: `ex_${request.stepId}`,
  }),
};

async function evaluationOf(skill = SKILL, catalog = CATALOG, inputs = {}) {
  return evaluateSkill({ skill, catalog, inputs, proxy: okProxy });
}

async function changeSetOf(version = '1.0.0') {
  const skill = { ...SKILL, version };
  const evaluation = await evaluationOf(skill);
  return buildReleaseChangeSet({
    skill, catalog: CATALOG, evaluation, requestedBy: 'analyst', at: '2026-12-22T00:00:00Z',
  });
}

const disclosureOf = (overrides = {}) => buildAccessDisclosure({
  skill: SKILL, catalog: CATALOG, mapping: MAPPING, ...overrides,
});

const parsed = (item: { content: string } | undefined) => JSON.parse(item!.content);

test('buildAccessDisclosure renders the six closed commentable items deterministically', () => {
  const disclosure = disclosureOf();
  assert.equal(disclosure.schema, ACCESS_DISCLOSURE_SCHEMA);
  assert.deepEqual(disclosure.items.map((item) => item.kind), [...ACCESS_DISCLOSURE_KINDS]);
  assert.match(disclosure.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(disclosureOf(), disclosure);
  for (const item of disclosure.items) {
    assert.equal(item.itemId, item.kind);
    assert.equal(item.path, `disclosures/${item.kind}.json`);
    assert.equal(item.commentable, true);
    assert.ok(item.title.length > 0);
    assert.equal(item.lines, item.content.split('\n').length);
    assert.deepEqual(item.anchor, { startLine: 1, endLine: item.lines });
    assert.equal(item.digest, hash(item.content));
  }
  const mapping = parsed(disclosure.items[0]);
  assert.equal(mapping.mappingDigest, MAPPING.mappingDigest);
  assert.deepEqual(mapping.entries, [
    { kind: 'skill', id: 'refund', effect: 'deny' },
    { kind: 'tool', id: 'orders.read', effect: 'permit' },
  ]);
  assert.equal(mapping.taskId, null);
  const prod = parsed(disclosure.items[1]);
  const evaluation = parsed(disclosure.items[2]);
  assert.equal(prod.network.length, 2);
  assert.ok(prod.network.every((entry: { environment: string }) => entry.environment === 'prod'));
  assert.ok(evaluation.network.every((entry: { environment: string }) => entry.environment === 'non-prod'));
  assert.notEqual(disclosure.items[1]!.digest, disclosure.items[2]!.digest);
  const effects = parsed(disclosure.items[3]);
  assert.deepEqual(effects.mapping, [
    { item: 'skill:refund', effect: 'deny' },
    { item: 'tool:orders.read', effect: 'permit' },
  ]);
  assert.deepEqual(effects.steps, [
    { stepId: 'create', operationId: 'createOrder', method: 'POST', effect: 'write' },
    { stepId: 'read', operationId: 'getOrder', method: 'GET', effect: 'read' },
  ]);
  const steps = parsed(disclosure.items[4]);
  assert.equal(steps.name, 'order-flow');
  assert.equal(steps.version, '1.0.0');
  assert.equal(steps.digest, hash(SKILL));
  assert.deepEqual(steps.steps.map((step: { stepId: string }) => step.stepId), ['create', 'read']);
  assert.deepEqual(parsed(disclosure.items[5]), { evaluated: false });
});

test('buildAccessDisclosure accepts optional mapping metadata and evaluation evidence', async () => {
  const evaluation = await evaluationOf();
  const mapping = {
    ...MAPPING,
    taskId: 'hitl_abc', answerId: 'answer-9', by: 'root', extra: 'ignored',
  };
  assert.throws(() => buildAccessDisclosure({
    skill: SKILL, catalog: CATALOG, mapping,
  }), isCode(ACCESS_ERRORS.MAPPING_INVALID));
  const withMeta = disclosureOf({ mapping: { ...MAPPING, taskId: 'hitl_abc', answerId: 'answer-9', by: 'root' } });
  const meta = parsed(withMeta.items[0]);
  assert.equal(meta.taskId, 'hitl_abc');
  assert.equal(meta.answerId, 'answer-9');
  assert.equal(meta.by, 'root');
  const withEval = disclosureOf({ evaluation });
  const item = parsed(withEval.items[5]);
  assert.equal(item.evaluated, true);
  assert.equal(item.pass, true);
  assert.equal(item.digest, evaluation.digest);
  assert.equal(item.environment, 'non-prod');
  assert.equal(item.transport, 'staff-proxy');
  assert.deepEqual(item.steps.map((entry: { stepId: string }) => entry.stepId), ['create', 'read']);
  assert.ok(item.steps.every((entry: { status: number; via: string }) => entry.status === 200 && entry.via === 'staff-proxy'));

  const partial = disclosureOf({
    skill: { ...SKILL, name: undefined, version: undefined },
    evaluation: { pass: false, trace: [{ stepId: 's', operationId: 'o', method: 'GET' }] },
  });
  assert.equal(parsed(partial.items[4]).name, null);
  assert.equal(parsed(partial.items[4]).version, null);
  const partialEval = parsed(partial.items[5]);
  assert.equal(partialEval.evaluated, true);
  assert.equal(partialEval.pass, false);
  assert.equal(partialEval.digest, null);
  assert.equal(partialEval.environment, null);
  assert.equal(partialEval.transport, null);
  assert.deepEqual(partialEval.steps, [{ stepId: 's', operationId: 'o', method: 'GET', status: null, via: null }]);
  const noTrace = parsed(disclosureOf({ evaluation: { pass: false } }).items[5]);
  assert.deepEqual(noTrace.steps, []);
});

test('buildAccessDisclosure requires a recorded, closed, covering mapping', () => {
  const cases: Array<[unknown, string]> = [
    [undefined, ACCESS_ERRORS.MAPPING_REQUIRED],
    [null, ACCESS_ERRORS.MAPPING_REQUIRED],
    ['x', ACCESS_ERRORS.MAPPING_INVALID],
    [{ ...MAPPING, extra: true }, ACCESS_ERRORS.MAPPING_INVALID],
    [{ mappingDigest: 'short', entries: MAPPING.entries }, ACCESS_ERRORS.MAPPING_INVALID],
    [{ mappingDigest: MAPPING.mappingDigest, entries: [] }, ACCESS_ERRORS.MAPPING_INVALID],
    [{ mappingDigest: MAPPING.mappingDigest, entries: [null] }, ACCESS_ERRORS.MAPPING_INVALID],
    [{ mappingDigest: MAPPING.mappingDigest, entries: [{ kind: 'bogus', id: 'x', effect: 'permit' }] },
      ACCESS_ERRORS.MAPPING_INVALID],
    [{ mappingDigest: MAPPING.mappingDigest, entries: [{ kind: 'tool', id: ' ', effect: 'permit' }] },
      ACCESS_ERRORS.MAPPING_INVALID],
    [{ mappingDigest: MAPPING.mappingDigest, entries: [{ kind: 'tool', id: 'x', effect: 'maybe' }] },
      ACCESS_ERRORS.MAPPING_INVALID],
    [{ mappingDigest: MAPPING.mappingDigest, entries: [{ kind: 'tool', id: 'x', effect: 'permit', extra: 1 }] },
      ACCESS_ERRORS.MAPPING_INVALID],
    [{ mappingDigest: MAPPING.mappingDigest, entries: [
      { kind: 'tool', id: 'x', effect: 'permit' }, { kind: 'tool', id: 'x', effect: 'deny' },
    ] }, ACCESS_ERRORS.MAPPING_INVALID],
  ];
  for (const [mapping, code] of cases) {
    assert.throws(() => buildAccessDisclosure({ skill: SKILL, catalog: CATALOG, mapping }), isCode(code));
  }
  assert.throws(() => buildAccessDisclosure(null), isInput);
  assert.throws(() => buildAccessDisclosure({
    skill: { schema: API_SKILL_SCHEMA }, catalog: CATALOG, mapping: MAPPING,
  }), isInput);
});

test('assertAccessDisclosure rejects every shape, anchor and digest tamper', () => {
  const valid = disclosureOf();
  assert.doesNotThrow(() => assertAccessDisclosure(valid));
  const tampered = [
    (d: MutableDisclosure) => { d.extra = true; },
    (d: MutableDisclosure) => { d.schema = 'operon.access-disclosure/0'; },
    (d: MutableDisclosure) => { d.items = null; },
    (d: MutableDisclosure) => { d.items!.pop(); },
    (d: MutableDisclosure) => { d.items![1] = null; },
    (d: MutableDisclosure) => { d.items![1]!.extra = true; },
    (d: MutableDisclosure) => { delete d.items![1]!.title; },
    (d: MutableDisclosure) => { d.items![1]!.itemId = 'other'; },
    (d: MutableDisclosure) => { d.items![1]!.title = ''; },
    (d: MutableDisclosure) => { d.items![1]!.path = 'disclosures/other.json'; },
    (d: MutableDisclosure) => { d.items![1]!.content = 5; },
    (d: MutableDisclosure) => { d.items![1]!.lines += 1; },
    (d: MutableDisclosure) => { d.items![1]!.anchor = null; },
    (d: MutableDisclosure) => { d.items![1]!.anchor!.extra = 1; },
    (d: MutableDisclosure) => { d.items![1]!.anchor!.startLine = 2; },
    (d: MutableDisclosure) => { d.items![1]!.anchor!.endLine -= 1; },
    (d: MutableDisclosure) => { d.items![1]!.commentable = false; },
    (d: MutableDisclosure) => { d.items![1]!.digest = '0'.repeat(64); },
    (d: MutableDisclosure) => { d.digest = '0'.repeat(64); },
  ];
  for (const mutate of tampered) {
    const copy = clone(valid);
    mutate(copy as unknown as MutableDisclosure);
    assert.throws(() => assertAccessDisclosure(copy), isInput);
  }
  for (const value of [null, 'x', []]) assert.throws(() => assertAccessDisclosure(value), isInput);
});

test('validateDisclosureAnnotations enforces item, anchor, quote, body and suggestion', () => {
  const disclosure = disclosureOf();
  const item = disclosure.items[0]!;
  const quote = item.content.split('\n')[1];
  const good = { itemId: 'access-mapping', startLine: 1, endLine: item.lines, quote, body: '  explain  ' };

  assert.deepEqual(validateDisclosureAnnotations(disclosure, [good]), {
    ok: true,
    annotations: [
      { itemId: 'access-mapping', startLine: 1, endLine: item.lines, quote, body: 'explain', suggestion: null },
    ],
  });
  const withSuggestion = validateDisclosureAnnotations(disclosure, [{ ...good, suggestion: 'tighten' }]);
  assert.equal((withSuggestion as { annotations: Array<{ suggestion: string | null }> }).annotations[0]!.suggestion, 'tighten');

  const failures = [
    [null, ACCESS_DISCLOSURE_ERRORS.ANCHOR_INVALID],
    [[null], ACCESS_DISCLOSURE_ERRORS.ITEM_UNKNOWN],
    [[{ ...good, itemId: 5 }], ACCESS_DISCLOSURE_ERRORS.ITEM_UNKNOWN],
    [[{ ...good, extra: true }], ACCESS_DISCLOSURE_ERRORS.ANCHOR_INVALID],
    [[{ ...good, itemId: 'ghost' }], ACCESS_DISCLOSURE_ERRORS.ITEM_UNKNOWN],
    [[{ ...good, startLine: 0 }], ACCESS_DISCLOSURE_ERRORS.ANCHOR_INVALID],
    [[{ ...good, startLine: 1.5 }], ACCESS_DISCLOSURE_ERRORS.ANCHOR_INVALID],
    [[{ ...good, startLine: item.lines, endLine: 1 }], ACCESS_DISCLOSURE_ERRORS.ANCHOR_INVALID],
    [[{ ...good, endLine: item.lines + 1 }], ACCESS_DISCLOSURE_ERRORS.ANCHOR_INVALID],
    [[{ ...good, quote: undefined }], ACCESS_DISCLOSURE_ERRORS.QUOTE_MISSING],
    [[{ ...good, quote: '' }], ACCESS_DISCLOSURE_ERRORS.QUOTE_MISSING],
    [[{ ...good, quote: 'not-in-disclosure' }], ACCESS_DISCLOSURE_ERRORS.QUOTE_MISSING],
    [[{ ...good, body: 5 }], ACCESS_DISCLOSURE_ERRORS.BODY_EMPTY],
    [[{ ...good, body: '   ' }], ACCESS_DISCLOSURE_ERRORS.BODY_EMPTY],
    [[{ ...good, suggestion: 5 }], ACCESS_DISCLOSURE_ERRORS.ANCHOR_INVALID],
  ];
  for (const [annotations, code] of failures) {
    const outcome = validateDisclosureAnnotations(disclosure, annotations);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, code);
  }
  const locked = clone(disclosure) as unknown as MutableDisclosure;
  locked.items![0]!.commentable = false;
  assert.equal((validateDisclosureAnnotations(locked, [good]) as { code?: string }).code, ACCESS_DISCLOSURE_ERRORS.ANCHOR_INVALID);
});

test('HITL hub validates disclosure annotations before committing and keeps the task open', async () => {
  const disclosure = disclosureOf();
  const changeSet = await changeSetOf();
  const hub = createHitlHub({ now: () => 1000, onDecision: accessReleaseValidator() });
  const task = requestAccessReleaseTask(hub, { changeSet, mapping: MAPPING, disclosure });
  assert.equal(task.kind, 'release');
  assert.equal(task.title, ACCESS_RELEASE_PURPOSE);
  assert.equal(task.binding.purpose, ACCESS_RELEASE_PURPOSE);
  assert.equal(task.binding.mappingDigest, MAPPING.mappingDigest);
  assert.equal(task.binding.disclosureDigest, disclosure.digest);
  assert.equal((task.prompt.disclosure as { digest: string }).digest, disclosure.digest);
  assert.equal(task.decisionSchema.allowed.includes('approve'), true);

  const baseAnswer = {
    answerId: 'a-1', revision: task.revision, verdict: 'approve', by: 'root', reason: null,
  };
  const before = hub.get(task.id)!.revision;
  const eventsBefore = (hub.events(task.id) as { events: unknown[] }).events.length;
  const bad = hub.answer(task.id, { ...baseAnswer, annotations: [{ itemId: 'ghost' }] });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, ACCESS_DISCLOSURE_ERRORS.ITEM_UNKNOWN);
  assert.equal(hub.get(task.id)!.status, 'open');
  assert.equal(hub.get(task.id)!.revision, before);
  assert.equal((hub.events(task.id) as { events: unknown[] }).events.length, eventsBefore);

  const annotations = disclosure.items.map((entry) => ({
    itemId: entry.itemId,
    startLine: 1,
    endLine: entry.lines,
    quote: entry.content.split('\n')[0],
    body: `reviewed ${entry.kind}`,
  }));
  const approved = hub.answer(task.id, { ...baseAnswer, annotations });
  assert.equal(approved.ok, true);
  const answered = hub.get(task.id)!;
  assert.equal(answered.status, 'answered');
  const answer = answered.answer as unknown as { annotations: unknown[]; mappingDigest: string; disclosureDigest: string };
  assert.equal(answer.annotations.length, ACCESS_DISCLOSURE_KINDS.length);
  assert.equal(answer.mappingDigest, MAPPING.mappingDigest);
  assert.equal(answer.disclosureDigest, disclosure.digest);

  // Replay of the identical answer folds; a changed annotation set conflicts.
  const replay = hub.answer(task.id, { ...baseAnswer, annotations });
  assert.equal(replay.ok, true);
  assert.equal((replay as { duplicate?: boolean }).duplicate, true);
  const changed = hub.answer(task.id, { ...baseAnswer, annotations: annotations.slice(1) });
  assert.equal(changed.ok, false);
  assert.equal(changed.code, 'E_HITL_ANSWER_CONFLICT');
});

test('release binding refuses bare, unmapped and mismatched release tasks', async () => {
  const disclosure = disclosureOf();
  const changeSet = await changeSetOf();
  const hub = createHitlHub({ now: () => 2000, onDecision: accessReleaseValidator() });

  const authorization = hub.open({
    kind: 'authorization', subjectDigest: 's-auth', binding: {}, prompt: {},
  });
  const authApproved = hub.answer(authorization.id, {
    answerId: 'auth-1', revision: 1, verdict: 'approve', by: 'root', reason: null,
  });
  assert.equal(authApproved.ok, true);

  const bare = hub.open({ kind: 'release', subjectDigest: 's-bare', binding: {}, prompt: {} });
  const refusedMapping = hub.answer(bare.id, {
    answerId: 'bare-1', revision: 1, verdict: 'approve', by: 'root', reason: null,
  });
  assert.equal(refusedMapping.ok, false);
  assert.equal(refusedMapping.code, 'E_HITL_ANSWER_INVALID');
  assert.equal(detailsOf(refusedMapping).askCode, ACCESS_ERRORS.MAPPING_REQUIRED);
  assert.equal(hub.get(bare.id)!.status, 'open');

  const rejectBare = hub.answer(bare.id, {
    answerId: 'bare-2', revision: 1, verdict: 'reject', by: 'root', reason: 'no mapping',
  });
  assert.equal(rejectBare.ok, true);
  assert.equal(rejectBare.task.status, 'answered');

  const noDisclosure = hub.open({
    kind: 'release', subjectDigest: 's-nodisc', binding: { mappingDigest: MAPPING.mappingDigest }, prompt: {},
  });
  const refusedDisclosure = hub.answer(noDisclosure.id, {
    answerId: 'nd-1', revision: 1, verdict: 'approve', by: 'root', reason: null,
  });
  assert.equal(refusedDisclosure.ok, false);
  assert.equal(refusedDisclosure.code, 'E_HITL_ANSWER_INVALID');
  assert.equal(detailsOf(refusedDisclosure).askCode, ACCESS_DISCLOSURE_ERRORS.MISSING);
  assert.equal(hub.get(noDisclosure.id)!.status, 'open');

  const mismatch = hub.open({
    kind: 'release',
    subjectDigest: 's-mismatch',
    binding: { mappingDigest: MAPPING.mappingDigest, disclosureDigest: '0'.repeat(64) },
    prompt: { disclosure },
  });
  const refusedMismatch = hub.answer(mismatch.id, {
    answerId: 'mm-1', revision: 1, verdict: 'approve', by: 'root', reason: null,
  });
  assert.equal(refusedMismatch.ok, false);
  assert.equal(refusedMismatch.code, 'E_HITL_ANSWER_INVALID');
  assert.equal(detailsOf(refusedMismatch).askCode, ACCESS_DISCLOSURE_ERRORS.MISSING);
  assert.equal(hub.get(mismatch.id)!.status, 'open');

  // An unmapped authorization task still opens through the hub, and opening a
  // malformed disclosure is refused before any task exists.
  assert.throws(() => hub.open({
    kind: 'release', subjectDigest: 's-bad', binding: { mappingDigest: MAPPING.mappingDigest },
    prompt: { disclosure: { ...clone(disclosure), digest: '0'.repeat(64) } },
  }), isInput);
  assert.throws(() => requestAccessReleaseTask({}, {
    changeSet, mapping: MAPPING, disclosure,
  }), isInput);
  assert.throws(() => requestAccessReleaseTask(hub, null), isInput);
  const tamperedChangeSet = clone(changeSet);
  tamperedChangeSet.at = 'tampered';
  assert.throws(() => requestAccessReleaseTask(hub, {
    changeSet: tamperedChangeSet, mapping: MAPPING, disclosure,
  }), isInput);
  assert.throws(() => requestAccessReleaseTask(hub, {
    changeSet, mapping: undefined, disclosure,
  }), isCode(ACCESS_ERRORS.MAPPING_REQUIRED));
  const tamperedDisclosure = clone(disclosure) as unknown as MutableDisclosure;
  tamperedDisclosure.items![0]!.content = '{}';
  assert.throws(() => requestAccessReleaseTask(hub, {
    changeSet, mapping: MAPPING, disclosure: tamperedDisclosure,
  }), isInput);
});
