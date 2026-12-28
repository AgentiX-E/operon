import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createHitlHub, requestMappingTask, mappingAnswerValidator, submitMappingAnswer,
  ACCESS_MAPPING_SCHEMA, ACCESS_MAPPING_PURPOSE, ACCESS_MAPPING_TASK_KIND, ACCESS_MAPPING_EFFECTS,
} from '../../dist/skills/index.js';

const CATALOG = Object.freeze([
  { kind: 'tool', id: 'orders.read' },
  { kind: 'tool', id: 'pii.export' },
  { kind: 'skill', id: 'refund' },
  { kind: 'resource', id: 'table:orders' },
]);

const fullEntries = (effect = 'permit') => CATALOG.map((item) => ({ ...item, effect }));

const makeHub = (managers: string[] = ['root']) => createHitlHub({
  now: () => 1000,
  onDecision: mappingAnswerValidator({ isPermissionManager: (by: string) => managers.includes(by) }),
});

const openTask = (hub: ReturnType<typeof createHitlHub>, extra: Record<string, unknown> = {}) => requestMappingTask(hub, {
  workflowKind: 'resource2skill', catalog: CATALOG, subjectDigest: 'subject-1', ...extra,
});

const approve = (task: { revision: number }, overrides: Record<string, unknown> = {}) => ({
  answerId: 'answer-1', revision: task.revision, verdict: 'approve', by: 'root', reason: null, ...overrides,
});

const isInput = (error: unknown) => (error as { code?: unknown } | null | undefined)?.code === 'E_API_SKILL_INPUT';

type SubmittedTask = {
  status: string;
  answer: { verdict: string; by: string; mapping: unknown; mappingDigest: string };
};

test('requestMappingTask validates its hub, input, catalog and coverage', () => {
  const hub = makeHub();
  assert.throws(() => requestMappingTask(null, {}), isInput);
  assert.throws(() => requestMappingTask({}, {}), isInput);
  assert.throws(() => requestMappingTask(hub, null), isInput);
  assert.throws(() => requestMappingTask(hub, {
    workflowKind: 'resource2skill', catalog: CATALOG, subjectDigest: 's', extra: true,
  }), isInput);
  assert.throws(() => requestMappingTask(hub, {
    workflowKind: 'other', catalog: CATALOG, subjectDigest: 's',
  }), isInput);
  assert.throws(() => requestMappingTask(hub, {
    workflowKind: 'skillopt', catalog: CATALOG, subjectDigest: ' ',
  }), isInput);

  for (const catalog of ['x', [], [null], [{ kind: 'tool', id: 'a', extra: 1 }],
    [{ kind: 'bogus', id: 'a' }], [{ kind: 'tool', id: '' }], [{ kind: 'tool', id: 'a' }, { kind: 'tool', id: 'a' }]]) {
    assert.throws(() => requestMappingTask(hub, {
      workflowKind: 'resource2skill', catalog, subjectDigest: 's',
    }), isInput);
  }

  for (const coverage of ['tool:orders.read', [], ['tool:ghost'], [5]]) {
    assert.throws(() => openTask(hub, { coverage }), isInput);
  }
});

test('requestMappingTask opens a bound authorization task with sorted catalog and coverage', () => {
  const hub = makeHub();
  const task = openTask(hub, {
    coverage: ['tool:orders.read', 'resource:table:orders'],
    title: 'Map tools',
    requestedBy: 'planner-1',
    expiresAt: 5000,
    revision: 2,
  });
  assert.equal(task.kind, ACCESS_MAPPING_TASK_KIND);
  assert.equal(task.kind, 'authorization');
  assert.equal(task.status, 'open');
  assert.equal(task.title, 'Map tools');
  assert.equal(task.requestedBy, 'planner-1');
  assert.equal(task.expiresAt, 5000);
  assert.equal(task.revision, 2);
  assert.equal(task.prompt.purpose, ACCESS_MAPPING_PURPOSE);
  assert.deepEqual(task.prompt.catalog, task.binding.catalog);
  assert.deepEqual(task.binding, {
    purpose: ACCESS_MAPPING_PURPOSE,
    schema: ACCESS_MAPPING_SCHEMA,
    workflowKind: 'resource2skill',
    catalog: [
      { kind: 'resource', id: 'table:orders' },
      { kind: 'skill', id: 'refund' },
      { kind: 'tool', id: 'orders.read' },
      { kind: 'tool', id: 'pii.export' },
    ],
    coverage: ['resource:table:orders', 'tool:orders.read'],
    catalogDigest: task.binding.catalogDigest,
  });
  assert.match(task.binding.catalogDigest as string, /^[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(task.binding), true);

  const plain = openTask(makeHub(), { subjectDigest: 'subject-2', workflowKind: 'skillopt' });
  assert.equal(plain.title, 'access-mapping:skillopt');
  assert.deepEqual(plain.binding.coverage, [
    'resource:table:orders', 'skill:refund', 'tool:orders.read', 'tool:pii.export',
  ]);
  assert.equal(plain.binding.workflowKind, 'skillopt');
});

test('mappingAnswerValidator requires the permission-manager port', () => {
  assert.throws(() => mappingAnswerValidator(), isInput);
  assert.throws(() => mappingAnswerValidator({}), isInput);
  assert.throws(() => mappingAnswerValidator({ isPermissionManager: 'root' }), isInput);
  assert.deepEqual(ACCESS_MAPPING_EFFECTS, ['permit', 'deny']);
});

test('a non-manager approval is refused with E_ACCESS_MAPPING_NOT_AUTHORIZED and leaves the task open', () => {
  const hub = makeHub();
  const task = openTask(hub);
  const refused = submitMappingAnswer(hub, task.id, approve(task, {
    by: 'alice', mapping: { schema: ACCESS_MAPPING_SCHEMA, entries: fullEntries() },
  }));
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'E_ACCESS_MAPPING_NOT_AUTHORIZED');
  assert.match(refused.message as string, /alice/);
  assert.equal(hub.get(task.id)!.status, 'open');
  assert.equal(hub.get(task.id)!.answer, null);
});

test('malformed mappings are refused with E_ACCESS_MAPPING_INVALID and leave the task open', () => {
  const hub = makeHub();
  const task = openTask(hub);
  const bad = [
    null,
    'map',
    { schema: ACCESS_MAPPING_SCHEMA, entries: fullEntries(), extra: true },
    { schema: 'other', entries: fullEntries() },
    { schema: ACCESS_MAPPING_SCHEMA },
    { schema: ACCESS_MAPPING_SCHEMA, entries: [] },
    { schema: ACCESS_MAPPING_SCHEMA, entries: 'x' },
    { schema: ACCESS_MAPPING_SCHEMA, entries: [null] },
    { schema: ACCESS_MAPPING_SCHEMA, entries: [{ kind: 'tool', id: 'orders.read', effect: 'permit', extra: 1 }] },
    { schema: ACCESS_MAPPING_SCHEMA, entries: [{ kind: 'bogus', id: 'orders.read', effect: 'permit' }] },
    { schema: ACCESS_MAPPING_SCHEMA, entries: [{ kind: 'tool', id: '', effect: 'permit' }] },
    { schema: ACCESS_MAPPING_SCHEMA, entries: [{ kind: 'tool', id: 'orders.read', effect: 'maybe' }] },
    { schema: ACCESS_MAPPING_SCHEMA, entries: [CATALOG[0], CATALOG[0]].map((item) => ({ ...item, effect: 'permit' })) },
  ];
  for (const [index, mapping] of bad.entries()) {
    const refused = submitMappingAnswer(hub, task.id, approve(task, {
      answerId: `bad-${index}`, mapping,
    }));
    assert.equal(refused.ok, false, `case ${index}`);
    assert.equal(refused.code, 'E_ACCESS_MAPPING_INVALID', `case ${index}`);
    assert.equal(hub.get(task.id)!.status, 'open', `case ${index}`);
  }
});

test('unknown items and missing coverage are refused separately and leave the task open', () => {
  const hub = makeHub();
  const task = openTask(hub);
  const unknown = submitMappingAnswer(hub, task.id, approve(task, {
    answerId: 'unknown-item',
    mapping: {
      schema: ACCESS_MAPPING_SCHEMA,
      entries: [...fullEntries(), { kind: 'tool', id: 'ghost', effect: 'permit' }],
    },
  }));
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'E_ACCESS_MAPPING_UNKNOWN_ITEM');
  assert.deepEqual((unknown.details as Record<string, unknown>).item, 'tool:ghost');
  assert.equal(hub.get(task.id)!.status, 'open');

  const scopedHub = makeHub();
  const scopedTask = openTask(scopedHub, {
    subjectDigest: 'subject-scoped-2',
    coverage: ['tool:orders.read', 'skill:refund'],
  });
  const refusal = submitMappingAnswer(scopedHub, scopedTask.id, approve(scopedTask, {
    mapping: {
      schema: ACCESS_MAPPING_SCHEMA,
      entries: [{ kind: 'tool', id: 'orders.read', effect: 'permit' }],
    },
  }));
  assert.equal(refusal.ok, false);
  assert.equal(refusal.code, 'E_ACCESS_MAPPING_INVALID');
  assert.deepEqual((refusal.details as Record<string, unknown>).uncovered, ['skill:refund']);
  assert.equal(scopedHub.get(scopedTask.id)!.status, 'open');
});

test('a manager approval records normalized entries and a deterministic mapping digest', () => {
  const hub = makeHub();
  const task = openTask(hub);
  const shuffled = [...fullEntries()].reverse();
  const approved = submitMappingAnswer(hub, task.id, approve(task, {
    mapping: { schema: ACCESS_MAPPING_SCHEMA, entries: shuffled },
  }));
  assert.equal(approved.ok, true);
  assert.equal(approved.duplicate, false);
  const approvedTask = approved.task as SubmittedTask;
  assert.equal(approvedTask.status, 'answered');
  assert.equal(approvedTask.answer.verdict, 'approve');
  assert.equal(approvedTask.answer.by, 'root');
  assert.deepEqual(approvedTask.answer.mapping, [
    { kind: 'resource', id: 'table:orders', effect: 'permit' },
    { kind: 'skill', id: 'refund', effect: 'permit' },
    { kind: 'tool', id: 'orders.read', effect: 'permit' },
    { kind: 'tool', id: 'pii.export', effect: 'permit' },
  ]);
  assert.match(approvedTask.answer.mappingDigest, /^[0-9a-f]{64}$/);

  const twinHub = makeHub();
  const twinTask = openTask(twinHub);
  const twin = submitMappingAnswer(twinHub, twinTask.id, approve(twinTask, {
    mapping: { schema: ACCESS_MAPPING_SCHEMA, entries: fullEntries() },
  }));
  assert.equal((twin.task as SubmittedTask).answer.mappingDigest, approvedTask.answer.mappingDigest);

  const rejectHub = makeHub();
  const rejectTask = openTask(rejectHub);
  const rejected = submitMappingAnswer(rejectHub, rejectTask.id, approve(rejectTask, {
    verdict: 'reject', reason: 'wrong scope', mapping: null,
  }));
  assert.equal(rejected.ok, true);
  assert.equal((rejected.task as SubmittedTask).answer.verdict, 'reject');
});

test('submitMappingAnswer passes unrelated hub refusals through unchanged', () => {
  const hub = makeHub();
  const task = openTask(hub);
  const missing = submitMappingAnswer(hub, 'hitl_missing', approve(task));
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'E_HITL_TASK_UNKNOWN');

  const stale = submitMappingAnswer(hub, task.id, approve(task, { revision: 99 }));
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'E_HITL_REVISION_CONFLICT');

  const noReason = submitMappingAnswer(hub, task.id, approve(task, { verdict: 'reject' }));
  assert.equal(noReason.ok, false);
  assert.equal(noReason.code, 'E_HITL_ANSWER_INVALID');
  assert.equal(hub.get(task.id)!.status, 'open');

  assert.throws(() => submitMappingAnswer(null, task.id, approve(task)), isInput);
  assert.throws(() => submitMappingAnswer({}, task.id, approve(task)), isInput);
});

test('authorization tasks for another purpose pass validation untouched', () => {
  const hub = makeHub(['root']);
  const task = hub.open({
    kind: 'authorization',
    subjectDigest: 'other-subject',
    title: 'vault change',
    binding: { purpose: 'vault-rotation' },
  });
  const answered = submitMappingAnswer(hub, task.id, approve(task, { by: 'anyone', mapping: undefined }));
  assert.equal(answered.ok, true);
  assert.equal((answered.task as SubmittedTask).answer.verdict, 'approve');
  const validator = mappingAnswerValidator({ isPermissionManager: () => true });
  assert.equal(validator({ kind: ACCESS_MAPPING_TASK_KIND, binding: null }, { verdict: 'approve', by: 'root' }), null);
  assert.equal(validator({ kind: ACCESS_MAPPING_TASK_KIND, binding: 'other' }, { verdict: 'approve', by: 'root' }), null);
});
