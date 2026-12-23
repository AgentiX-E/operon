import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as specs from '../dist/index.js';

const {
  AccessError, ACCESS_DENIAL_FIELDS, ACCESS_DENIAL_SCHEMA, ACCESS_ERRORS,
  ACCESS_ITEM_KINDS, ACCESS_DENIAL_STAGES, selectItem, checkRequirements, visiblePrompt,
} = specs;

const hash = (canonicalJson: string): string => `sha256:${createHash('sha256').update(canonicalJson).digest('hex')}`;
const digestOf = (value: unknown): string => specs.digestOf(value, hash);
const projectAccess = (input: unknown): specs.AccessProjection => (
  specs.projectAccess(input as specs.ProjectAccessInput, hash)
);
const buildDenialRecord = (input: unknown): specs.AccessDenialRecord => (
  specs.buildDenialRecord(input as Parameters<typeof specs.buildDenialRecord>[0], hash)
);
const preplanAccess = (input: unknown): specs.PreplanAccessResult => (
  specs.preplanAccess(input as specs.PreplanAccessInput, hash)
);
const verifyDenialChain = (entries: unknown): specs.DenialChainVerification => (
  specs.verifyDenialChain(entries as readonly unknown[], hash)
);
class DenialLedger extends specs.DenialLedger {
  constructor() { super(hash); }
}

const SUBJECT = Object.freeze({
  type: 'user',
  id: 'alice',
  roles: ['support', 'support', 'authenticated'],
  attributes: { tenant: 'acme', department: 'cs', clearance: 2 },
  tenant: 'acme',
});
const MAPPINGS = Object.freeze({
  id: 'mapping-1',
  revision: 3,
  mappingsDigest: 'sha256:map',
  policiesDigest: 'sha256:pol',
  assignmentsDigest: 'sha256:asg',
});
const CATALOG = Object.freeze([
  { id: 'orders.read', kind: 'tool', description: 'Read orders', effects: ['read'] },
  { id: 'pii.export', kind: 'tool', description: 'Export PII', effects: ['export', 'read'] },
  { id: 'order-triage', kind: 'skill', description: 'Triage orders' },
  { id: 'table:customers', kind: 'resource', description: 'Customers' },
  { id: 'table:orders', kind: 'resource', effects: ['read'] },
]);

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof AccessError);
    assert.equal((error as specs.AccessError).code, code);
    return true;
  });
}

const allowAll = (): specs.AccessDecision => ({ effect: 'permit' });

function standardDecide({ action }: { action: string }): specs.AccessEffect | specs.AccessDecision {
  if (action === 'tool:orders.read:invoke') return { effect: 'permit' };
  if (action === 'tool:pii.export:invoke') return { effect: 'deny', policyId: 'support-no-pii', policyIds: ['support-no-pii', 'support-no-pii'] };
  if (action === 'resource:table:customers:invoke') return { effect: 'deny' };
  if (action === 'resource:table:orders:invoke') return { effect: 'permit' };
  if (action === 'skill:order-triage:invoke') return 'permit';
  return 'indeterminate';
}

test('digestOf is canonical and case-stable across key order and arrays', () => {
  const a = digestOf({ b: 1, a: [2, { y: true, x: null }] });
  const b = digestOf({ a: [2, { x: null, y: true }], b: 1 });
  assert.match(a, /^sha256:[0-9a-f]{64}$/);
  assert.equal(a, b);
  assert.notEqual(digestOf([1, 2]), digestOf([2, 1]));
  assert.equal(digestOf('x'), `sha256:ba2df4903a2c14e86dc3bcca58911b44ac1d2514b7227bf6eb08cfb978f55a1b`);
});

test('vocabularies are closed and re-exported', () => {
  assert.deepEqual([...ACCESS_ITEM_KINDS], ['tool', 'skill', 'resource']);
  assert.equal(ACCESS_DENIAL_SCHEMA, 'operon.denial/1');
  assert.ok(ACCESS_DENIAL_FIELDS.includes('recordId'));
  assert.deepEqual([...ACCESS_DENIAL_STAGES], ['pre-workflow', 'selection', 'invocation', 'release']);
});

test('projectAccess separates visible, explicitly denied and not-granted items', () => {
  const view = projectAccess({ subject: SUBJECT, catalog: CATALOG, mappings: MAPPINGS, decide: standardDecide, context: { channel: 'web' } });
  assert.deepEqual(view.visible, { tools: ['orders.read'], skills: ['order-triage'], resources: ['table:orders'] });
  assert.deepEqual(view.visibleItems.map((item) => `${item.kind}:${item.id}`), [
    'resource:table:orders', 'skill:order-triage', 'tool:orders.read',
  ]);
  assert.deepEqual(view.excluded, [
    { type: 'resource', id: 'table:customers', code: ACCESS_ERRORS.NOT_GRANTED, policyIds: [] },
    { type: 'tool', id: 'pii.export', code: ACCESS_ERRORS.EXPLICITLY_DENIED, policyIds: ['support-no-pii'] },
  ]);
  assert.equal(view.mappingsDigest, 'sha256:map');
  assert.match(view.subjectDigest, /^sha256:/);
  assert.match(view.catalogDigest, /^sha256:/);
  assert.match(view.accessDigest, /^sha256:/);
  assert.ok(Object.isFrozen(view) && Object.isFrozen(view.visible) && Object.isFrozen(view.excluded));
  assert.deepEqual(view.visible, projectAccess({ subject: SUBJECT, catalog: CATALOG, mappings: MAPPINGS, decide: standardDecide, context: { channel: 'web' } }).visible);
});

test('projectAccess normalizes minimal subjects and string verdicts', () => {
  const view = projectAccess({
    subject: { type: 'user', id: 'bob' },
    catalog: [{ id: 'ok', kind: 'tool' }],
    mappings: MAPPINGS,
    decide: () => 'permit',
  });
  assert.deepEqual(view.visible, { tools: ['ok'], skills: [], resources: [] });
  assert.equal(view.excluded.length, 0);
});

test('projectAccess is permutation-invariant over catalog order and gives equal digests', () => {
  const first = projectAccess({ subject: SUBJECT, catalog: CATALOG, mappings: MAPPINGS, decide: standardDecide });
  const reversed = [...CATALOG].reverse();
  const second = projectAccess({ subject: SUBJECT, catalog: reversed, mappings: MAPPINGS, decide: standardDecide });
  assert.equal(first.accessDigest, second.accessDigest);
  assert.equal(first.catalogDigest, second.catalogDigest);
});

test('projectAccess passes the dotted request shape to the injected port', () => {
  const seen: specs.AccessDecisionRequest[] = [];
  const view = projectAccess({
    subject: { type: 'user', id: 'alice', roles: ['support'], attributes: { tenant: 'acme' }, tenant: 'acme' },
    catalog: [{ id: 'x', kind: 'skill', description: 'd', effects: ['read'] }],
    mappings: MAPPINGS,
    context: { mode: 'test' },
    decide: (request: specs.AccessDecisionRequest) => {
      seen.push(request);
      return { effect: 'permit', policyId: 'p1' };
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.action, 'skill:x:invoke');
  assert.deepEqual(seen[0]?.resource, { type: 'operon.skill', id: 'x', attributes: { effects: ['read'] } });
  assert.deepEqual(seen[0]?.context, { mode: 'test' });
  assert.equal(view.visible.skills[0], 'x');
});

test('projectAccess rejects malformed inputs and closed shapes', () => {
  const base = { subject: SUBJECT, catalog: CATALOG, mappings: MAPPINGS, decide: allowAll };
  expectCode(() => projectAccess(null), ACCESS_ERRORS.INVALID);
  expectCode(() => projectAccess({ ...base, extra: true }), ACCESS_ERRORS.INVALID);
  expectCode(() => projectAccess({ subject: SUBJECT, catalog: CATALOG, mappings: MAPPINGS }), ACCESS_ERRORS.INVALID);
  expectCode(() => projectAccess({ ...base, decide: 'no' }), ACCESS_ERRORS.INVALID);
  expectCode(() => projectAccess({ ...base, subject: { type: 'user', id: 'a', extra: 1 } }), ACCESS_ERRORS.INVALID);
  expectCode(() => projectAccess({ ...base, subject: { type: 'user' } }), ACCESS_ERRORS.INVALID);
  expectCode(() => projectAccess({ ...base, subject: { type: 'u', id: 'a', roles: ['ok', ''] } }), ACCESS_ERRORS.INVALID);
  expectCode(() => projectAccess({ ...base, subject: { type: 'u', id: 'a', attributes: [] } }), ACCESS_ERRORS.INVALID);
  expectCode(() => projectAccess({ ...base, subject: { type: 'u', id: 'a', tenant: '' } }), ACCESS_ERRORS.INVALID);
  expectCode(() => projectAccess({ ...base, catalog: 'no' }), ACCESS_ERRORS.INVALID);
  expectCode(() => projectAccess({ ...base, catalog: [{ id: '', kind: 'tool' }] }), ACCESS_ERRORS.INVALID);
  expectCode(() => projectAccess({ ...base, catalog: [{ id: 'x', kind: 'bad' }] }), ACCESS_ERRORS.INVALID);
  expectCode(() => projectAccess({ ...base, catalog: [{ id: 'x', kind: 'tool' }, { id: 'x', kind: 'tool' }] }), ACCESS_ERRORS.INVALID);
  expectCode(() => projectAccess({ ...base, catalog: [{ id: 'x', kind: 'tool', description: 1 }] }), ACCESS_ERRORS.INVALID);
  expectCode(() => projectAccess({ ...base, catalog: [{ id: 'x', kind: 'tool', effects: [1] }] }), ACCESS_ERRORS.INVALID);
  expectCode(() => projectAccess({ ...base, catalog: [{ id: 'x', kind: 'tool', extra: 1 }] }), ACCESS_ERRORS.INVALID);
  expectCode(() => projectAccess({ ...base, context: null }), ACCESS_ERRORS.INVALID);
});

test('projectAccess rejects malformed mapping revisions', () => {
  const base = { subject: SUBJECT, catalog: CATALOG, decide: allowAll };
  expectCode(() => projectAccess({ ...base, mappings: null }), ACCESS_ERRORS.MAPPING_INVALID);
  expectCode(() => projectAccess({ ...base, mappings: { ...MAPPINGS, extra: 1 } }), ACCESS_ERRORS.MAPPING_INVALID);
  expectCode(() => projectAccess({ ...base, mappings: { id: 'x' } }), ACCESS_ERRORS.MAPPING_INVALID);
  expectCode(() => projectAccess({ ...base, mappings: { ...MAPPINGS, id: '' } }), ACCESS_ERRORS.MAPPING_INVALID);
  expectCode(() => projectAccess({ ...base, mappings: { ...MAPPINGS, revision: 0 } }), ACCESS_ERRORS.MAPPING_INVALID);
  expectCode(() => projectAccess({ ...base, mappings: { ...MAPPINGS, mappingsDigest: '' } }), ACCESS_ERRORS.MAPPING_INVALID);
  expectCode(() => projectAccess({ ...base, mappings: { ...MAPPINGS, policiesDigest: '' } }), ACCESS_ERRORS.MAPPING_INVALID);
  expectCode(() => projectAccess({ ...base, mappings: { ...MAPPINGS, assignmentsDigest: '' } }), ACCESS_ERRORS.MAPPING_INVALID);
});

test('projectAccess treats malformed decision verdicts as a mapping failure', () => {
  const base = { subject: SUBJECT, catalog: [{ id: 'x', kind: 'tool' }], mappings: MAPPINGS };
  expectCode(() => projectAccess({ ...base, decide: () => 1 }), ACCESS_ERRORS.MAPPING_INVALID);
  expectCode(() => projectAccess({ ...base, decide: () => ({ effect: 'permit', extra: 1 }) }), ACCESS_ERRORS.MAPPING_INVALID);
  expectCode(() => projectAccess({ ...base, decide: () => ({}) }), ACCESS_ERRORS.MAPPING_INVALID);
  expectCode(() => projectAccess({ ...base, decide: () => ({ effect: 'permit', policyId: '' }) }), ACCESS_ERRORS.MAPPING_INVALID);
  expectCode(() => projectAccess({ ...base, decide: () => ({ effect: 'permit', policyIds: [1] }) }), ACCESS_ERRORS.MAPPING_INVALID);
  expectCode(() => projectAccess({ ...base, decide: () => ({ effect: 'maybe' }) }), ACCESS_ERRORS.MAPPING_INVALID);
  expectCode(() => projectAccess({ ...base, decide: () => 'maybe' }), ACCESS_ERRORS.MAPPING_INVALID);
});

test('projectAccess policyId and policyIds are merged and deduplicated', () => {
  const view = projectAccess({
    ...{ subject: SUBJECT, catalog: [{ id: 'x', kind: 'tool' }], mappings: MAPPINGS },
    decide: () => ({ effect: 'deny', policyId: 'p2', policyIds: ['p1', 'p2'] }),
  });
  assert.deepEqual(view.excluded[0]!.policyIds, ['p1', 'p2']);
  assert.equal(view.excluded[0]!.code, ACCESS_ERRORS.EXPLICITLY_DENIED);
});

test('selectItem returns visible items and typed refusals', () => {
  const view = projectAccess({ subject: SUBJECT, catalog: CATALOG, mappings: MAPPINGS, decide: standardDecide });
  assert.deepEqual(selectItem(view, { kind: 'tool', id: 'orders.read' }).ok, true);
  const denied = selectItem(view, { kind: 'tool', id: 'pii.export' });
  assert.deepEqual(denied, {
    ok: false, code: ACCESS_ERRORS.ITEM_NOT_VISIBLE, cause: ACCESS_ERRORS.EXPLICITLY_DENIED,
    kind: 'tool', id: 'pii.export',
  });
  const notGranted = selectItem(view, { kind: 'resource', id: 'table:customers' });
  assert.equal(notGranted.ok, false);
  if (notGranted.ok) throw new Error('expected refusal');
  assert.equal(notGranted.cause, ACCESS_ERRORS.NOT_GRANTED);
  const unknown = selectItem(view, { kind: 'skill', id: 'missing' });
  assert.equal(unknown.ok, false);
  if (unknown.ok) throw new Error('expected refusal');
  assert.equal(unknown.code, ACCESS_ERRORS.ITEM_NOT_VISIBLE);
  assert.equal(unknown.cause, ACCESS_ERRORS.NOT_GRANTED);
});

test('selectItem validates its view and reference', () => {
  const view = projectAccess({ subject: SUBJECT, catalog: CATALOG, mappings: MAPPINGS, decide: standardDecide });
  expectCode(() => selectItem(null as never, { kind: 'tool', id: 'orders.read' }), ACCESS_ERRORS.INVALID);
  expectCode(() => selectItem(view, { kind: 'tool', id: 'orders.read', extra: 1 } as never), ACCESS_ERRORS.INVALID);
  expectCode(() => selectItem(view, { kind: 'bad', id: 'orders.read' } as never), ACCESS_ERRORS.INVALID);
  expectCode(() => selectItem(view, { kind: 'tool', id: '' }), ACCESS_ERRORS.INVALID);
});

test('visiblePrompt serializes visible items and never names excluded ones', () => {
  const view = projectAccess({ subject: SUBJECT, catalog: CATALOG, mappings: MAPPINGS, decide: standardDecide });
  const prompt = visiblePrompt(view);
  assert.match(prompt, /You may only use the tools/);
  assert.match(prompt, /- skill:order-triage — "Triage orders"/);
  assert.match(prompt, /- tool:orders\.read — "Read orders" effects=read/);
  assert.match(prompt, /- resource:table:orders effects=read/);
  assert.match(prompt, /E_PREPLAN_INSUFFICIENT_AUTHORITY/);
  assert.equal(prompt.includes('pii.export'), false);
  assert.equal(prompt.includes('table:customers'), false);
  const bare = visiblePrompt(view, { refusalInstruction: false });
  assert.equal(bare.includes('E_PREPLAN_INSUFFICIENT_AUTHORITY'), false);
  expectCode(() => visiblePrompt(null as never), ACCESS_ERRORS.INVALID);
  expectCode(() => visiblePrompt(view, { extra: true } as never), ACCESS_ERRORS.INVALID);
  expectCode(() => visiblePrompt(view, { refusalInstruction: 'yes' } as never), ACCESS_ERRORS.INVALID);
});

test('checkRequirements reports missing items with the exclusion cause', () => {
  const view = projectAccess({ subject: SUBJECT, catalog: CATALOG, mappings: MAPPINGS, decide: standardDecide });
  const ok = checkRequirements(view, { tools: ['orders.read'], skills: ['order-triage'] });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.missing, { tools: [], skills: [], resources: [] });
  const bad = checkRequirements(view, {
    tools: ['orders.read', 'pii.export', 'unlisted'],
    skills: ['missing-skill'],
    resources: ['table:customers', 'table:unknown'],
  });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.missing.tools, [
    { id: 'pii.export', code: ACCESS_ERRORS.EXPLICITLY_DENIED },
    { id: 'unlisted', code: ACCESS_ERRORS.NOT_GRANTED },
  ]);
  assert.deepEqual(bad.missing.skills, [{ id: 'missing-skill', code: ACCESS_ERRORS.NOT_GRANTED }]);
  assert.deepEqual(bad.missing.resources, [
    { id: 'table:customers', code: ACCESS_ERRORS.NOT_GRANTED },
    { id: 'table:unknown', code: ACCESS_ERRORS.NOT_GRANTED },
  ]);
});

test('checkRequirements validates closed requirement shapes', () => {
  const view = projectAccess({ subject: SUBJECT, catalog: CATALOG, mappings: MAPPINGS, decide: standardDecide });
  expectCode(() => checkRequirements(null as never, {}), ACCESS_ERRORS.INVALID);
  expectCode(() => checkRequirements(view, { unknown: [] } as never), ACCESS_ERRORS.INVALID);
  expectCode(() => checkRequirements(view, { tools: '' } as never), ACCESS_ERRORS.INVALID);
  expectCode(() => checkRequirements(view, { tools: [1] } as never), ACCESS_ERRORS.INVALID);
});

const BASE_RECORD = Object.freeze({
  schema: ACCESS_DENIAL_SCHEMA,
  stage: 'pre-workflow',
  code: ACCESS_ERRORS.PREPLAN_INSUFFICIENT_AUTHORITY,
  message: 'insufficient authority for conversation task task-1: not granted tool:pii.export; no workflow was generated',
  subject: { type: 'user', id: 'alice', roles: ['support'], attributes: { tenant: 'acme' }, tenant: 'acme' },
  actor: { kind: 'user', id: 'alice' },
  task: { id: 'task-1', kind: 'conversation', goal: 'export', requires: { tools: ['pii.export'] } },
  missing: {
    tools: [{ id: 'pii.export', code: ACCESS_ERRORS.EXPLICITLY_DENIED }, { id: 'pii.export', code: ACCESS_ERRORS.NOT_GRANTED }],
    skills: [],
    resources: [{ id: 'table:customers', code: ACCESS_ERRORS.NOT_GRANTED }],
  },
  excluded: [
    { type: 'resource', id: 'table:customers', code: ACCESS_ERRORS.NOT_GRANTED, policyIds: [] },
    { type: 'tool', id: 'pii.export', code: ACCESS_ERRORS.EXPLICITLY_DENIED, policyIds: ['support-no-pii', 'support-no-pii'] },
  ],
  visible: { tools: 1, skills: 0, resources: 0 },
  accessDigest: 'sha256:access',
  mappingsDigest: 'sha256:map',
  trace: { traceId: 't1', spanId: 's1', at: 6 },
  advisory: true,
  writesToSelectRound: false,
  at: 6,
});

test('buildDenialRecord sorts missing and excluded entries deterministically', () => {
  const record = buildDenialRecord({
    ...BASE_RECORD,
    missing: {
      tools: [{ id: 'zeta', code: ACCESS_ERRORS.NOT_GRANTED }, { id: 'alpha', code: ACCESS_ERRORS.NOT_GRANTED }, { id: 'mid', code: ACCESS_ERRORS.NOT_GRANTED }],
      skills: [{ id: 'beta', code: ACCESS_ERRORS.NOT_GRANTED }, { id: 'beta', code: ACCESS_ERRORS.NOT_GRANTED }],
      resources: [{ id: 'table:b', code: ACCESS_ERRORS.NOT_GRANTED }, { id: 'table:a', code: ACCESS_ERRORS.NOT_GRANTED }],
    },
    excluded: [
      { type: 'tool', id: 'zeta', code: ACCESS_ERRORS.NOT_GRANTED, policyIds: [] },
      { type: 'resource', id: 'table:a', code: ACCESS_ERRORS.NOT_GRANTED, policyIds: [] },
      { type: 'tool', id: 'alpha', code: ACCESS_ERRORS.NOT_GRANTED, policyIds: [] },
      { type: 'tool', id: 'alpha', code: ACCESS_ERRORS.NOT_GRANTED, policyIds: [] },
    ],
  });
  assert.deepEqual(record.missing.tools.map((entry) => entry.id), ['alpha', 'mid', 'zeta']);
  assert.deepEqual(record.missing.skills.map((entry) => entry.id), ['beta', 'beta']);
  assert.deepEqual(record.missing.resources.map((entry) => entry.id), ['table:a', 'table:b']);
  assert.deepEqual(record.excluded.map((entry) => `${entry.type}:${entry.id}`), ['resource:table:a', 'tool:alpha', 'tool:alpha', 'tool:zeta']);
});

test('buildDenialRecord returns a closed deterministic record', () => {
  const record = buildDenialRecord(BASE_RECORD);
  assert.equal(record.schema, ACCESS_DENIAL_SCHEMA);
  assert.match(record.recordId, /^sha256:[0-9a-f]{64}$/);
  assert.equal(record.advisory, true);
  assert.equal(record.writesToSelectRound, false);
  assert.deepEqual(record.excluded, [
    { type: 'resource', id: 'table:customers', code: ACCESS_ERRORS.NOT_GRANTED, policyIds: [] },
    { type: 'tool', id: 'pii.export', code: ACCESS_ERRORS.EXPLICITLY_DENIED, policyIds: ['support-no-pii'] },
  ]);
  assert.deepEqual(record.missing.tools.map((entry) => entry.id), ['pii.export', 'pii.export']);
  assert.equal(buildDenialRecord(BASE_RECORD).recordId, record.recordId);
  assert.ok(Object.isFrozen(record));
});

test('buildDenialRecord accepts null trace and rejects malformed shapes', () => {
  const noTrace = buildDenialRecord({ ...BASE_RECORD, trace: null });
  assert.equal(noTrace.trace, null);
  const base = BASE_RECORD;
  expectCode(() => buildDenialRecord(null), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, extra: true }), ACCESS_ERRORS.INVALID);
  const missingField: Record<string, unknown> = { ...base };
  delete missingField.message;
  expectCode(() => buildDenialRecord(missingField), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, schema: 'wrong' }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, stage: 'nowhere' }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, code: '' }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, message: '' }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, accessDigest: '' }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, mappingsDigest: '' }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, trace: 1 }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, advisory: false }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, writesToSelectRound: true }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, at: -1 }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, missing: { tools: {}, skills: [], resources: [] } }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, missing: { tools: [{ id: 'x' }], skills: [], resources: [] } }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, missing: { tools: [{ id: 'x', code: 'c', extra: 1 }], skills: [], resources: [] } }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, missing: { tools: [], skills: [], resources: [] }, extra: 1 }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, excluded: {} }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, excluded: [{ type: 'bad', id: 'x', code: 'c', policyIds: [] }] }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, excluded: [{ type: 'tool', id: '', code: 'c', policyIds: [] }] }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, excluded: [{ type: 'tool', id: 'x', code: 'c', policyIds: [1] }] }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, excluded: [{ type: 'tool', id: 'x', code: 'c', policyIds: [], extra: 1 }] }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, visible: { tools: -1, skills: 0, resources: 0 } }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, visible: { tools: 0, skills: 0, resources: 0, extra: 1 } }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, actor: { kind: 'user' } }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, actor: { kind: 'user', id: 'a', extra: 1 } }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, actor: { kind: 'schedule', id: 's', owner: '' } }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, task: { id: 't', kind: 'k' } }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, task: { id: '', kind: 'k', requires: {} } }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, task: { id: 't', kind: '', requires: {} } }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, task: { id: 't', kind: 'k', goal: 1, requires: {} } }), ACCESS_ERRORS.INVALID);
  expectCode(() => buildDenialRecord({ ...base, task: { id: 't', kind: 'k', requires: { extra: [] } } }), ACCESS_ERRORS.INVALID);
});


test('preplanAccess admits a complete requirement set with a visible-only prompt', () => {
  const result = preplanAccess({
    subject: SUBJECT,
    catalog: CATALOG,
    mappings: MAPPINGS,
    decide: standardDecide,
    requires: { tools: ['orders.read'], skills: ['order-triage'], resources: ['table:orders'] },
    task: { id: 'task-1', kind: 'conversation', goal: 'inspect orders', requires: { tools: ['orders.read'] } },
    actor: { kind: 'user', id: 'alice' },
    trace: { traceId: 't1' },
    at: 10,
  });
  assert.equal(result.admitted, true);
  assert.equal(result.workflowGenerated, true);
  assert.match(result.prompt, /tool:orders\.read/);
  assert.equal(result.prompt.includes('pii.export'), false);
});

test('preplanAccess forwards its optional context to the decision port', () => {
  const seen: specs.AccessDecisionRequest['context'][] = [];
  const result = preplanAccess({
    subject: SUBJECT,
    catalog: CATALOG,
    mappings: MAPPINGS,
    decide: (request: specs.AccessDecisionRequest): specs.AccessEffect => {
      seen.push(request.context);
      return 'permit';
    },
    context: { channel: 'mobile', region: 'eu' },
    requires: {},
    task: { id: 'task-ctx', kind: 'conversation', requires: {} },
    actor: { kind: 'user', id: 'alice' },
    at: 11,
  });
  assert.equal(result.admitted, true);
  assert.equal(seen.length, CATALOG.length);
  assert.deepEqual(seen[0], { channel: 'mobile', region: 'eu' });
  assert.ok(Object.isFrozen(seen[0]));
});

test('preplanAccess refuses before workflow generation and records the denial', () => {
  const result = preplanAccess({
    subject: SUBJECT,
    catalog: CATALOG,
    mappings: MAPPINGS,
    decide: standardDecide,
    requires: { tools: ['orders.read', 'pii.export'], skills: ['missing'], resources: ['table:customers'] },
    task: { id: 'task-1', kind: 'conversation', requires: {} },
    actor: { kind: 'schedule', id: 'sched-1', owner: 'alice' },
    at: 6,
  });
  assert.equal(result.admitted, false);
  assert.equal(result.workflowGenerated, false);
  assert.equal(result.code, ACCESS_ERRORS.PREPLAN_INSUFFICIENT_AUTHORITY);
  assert.deepEqual(result.missing.tools, [{ id: 'pii.export', code: ACCESS_ERRORS.EXPLICITLY_DENIED }]);
  assert.match(result.denial.message, /insufficient authority for conversation task task-1/);
  assert.match(result.denial.message, /skill:missing/);
  assert.match(result.denial.message, /resource:table:customers/);
  assert.equal(result.denial.actor.owner, 'alice');
  assert.equal(result.denial.trace, null);
  assert.equal(result.denial.advisory, true);
  assert.equal(result.denial.writesToSelectRound, false);
  assert.equal(result.denial.visible.tools, 1);
  assert.match(result.denial.recordId, /^sha256:/);
});

test('preplanAccess validates its closed input', () => {
  const valid = {
    subject: SUBJECT,
    catalog: CATALOG,
    mappings: MAPPINGS,
    decide: standardDecide,
    requires: {},
    task: { id: 't', kind: 'k', requires: {} },
    actor: { kind: 'user', id: 'alice' },
    at: 0,
  };
  expectCode(() => preplanAccess(null), ACCESS_ERRORS.INVALID);
  expectCode(() => preplanAccess({ ...valid, extra: 1 }), ACCESS_ERRORS.INVALID);
  const missing: Record<string, unknown> = { ...valid };
  delete missing.at;
  expectCode(() => preplanAccess(missing), ACCESS_ERRORS.INVALID);
});

test('DenialLedger chains records, folds duplicates and verifies tamper', () => {
  const ledger = new DenialLedger();
  assert.equal(ledger.head(), null);
  assert.deepEqual(ledger.verify(), { ok: true, length: 0 });
  const record = buildDenialRecord(BASE_RECORD);
  const first = ledger.append(record);
  assert.deepEqual(first.ok, true);
  assert.equal(first.duplicate, false);
  assert.equal(first.seq, 1);
  const duplicate = ledger.append(record);
  assert.deepEqual(duplicate, { ok: true, duplicate: true, seq: 1, digest: first.digest });
  assert.equal(ledger.entries().length, 1);
  assert.equal(ledger.head()!.seq, 1);
  assert.deepEqual(ledger.verify(), { ok: true, length: 1 });

  const secondRecord = buildDenialRecord({ ...BASE_RECORD, message: 'second refusal', at: 7 });
  const second = ledger.append(secondRecord);
  assert.equal(second.seq, 2);
  const entries = ledger.entries();
  assert.equal(entries[1]!.prev, entries[0]!.digest);
  assert.deepEqual(verifyDenialChain(entries), { ok: true, length: 2 });

  const brokenSeq = [{ ...entries[0], seq: 2 }];
  assert.equal(verifyDenialChain(brokenSeq).ok, false);
  const brokenPrev = [entries[0], { ...entries[1], prev: 'wrong' }];
  assert.equal(verifyDenialChain(brokenPrev).seq, 2);
  const forgedRecord = [{ ...entries[0], record: { ...record, message: 'edited' } }];
  assert.equal(verifyDenialChain(forgedRecord).ok, false);
  const forgedDigest = [{ ...entries[0], digest: 'sha256:bad' }];
  assert.equal(verifyDenialChain(forgedDigest).ok, false);
  const notEntry = [42];
  assert.equal(verifyDenialChain(notEntry).ok, false);
  expectCode(() => verifyDenialChain(null), ACCESS_ERRORS.INVALID);

  expectCode(() => ledger.append(null as never), ACCESS_ERRORS.INVALID);
  expectCode(() => ledger.append({ ...record, recordId: '' }), ACCESS_ERRORS.INVALID);
  expectCode(() => ledger.append({ ...record, recordId: 'sha256:forged' }), ACCESS_ERRORS.DENIAL_CHAIN);
  expectCode(() => ledger.append({ ...record, extra: 1 } as never), ACCESS_ERRORS.INVALID);
});

test('DenialLedger append rejects a record with tampered content but original recordId', () => {
  const record = buildDenialRecord(BASE_RECORD);
  const ledger = new DenialLedger();
  const tampered = { ...record, message: 'edited message' };
  expectCode(() => ledger.append(tampered), ACCESS_ERRORS.DENIAL_CHAIN);
  assert.equal(ledger.entries().length, 0);
});

test('access helpers require an injected hash function', () => {
  assert.throws(() => (specs.digestOf as (value: unknown, h?: unknown) => string)('x'), (error: unknown) => error instanceof TypeError);
  const base = { subject: SUBJECT, catalog: CATALOG, mappings: MAPPINGS, decide: allowAll };
  expectCode(() => specs.projectAccess(base as specs.ProjectAccessInput, undefined as never), ACCESS_ERRORS.INVALID);
  expectCode(() => (specs.buildDenialRecord as (a: unknown, b?: unknown) => unknown)(BASE_RECORD), ACCESS_ERRORS.INVALID);
  expectCode(() => (specs.preplanAccess as (a: unknown, b?: unknown) => unknown)({
    ...base,
    requires: {},
    task: { id: 't', kind: 'k', requires: {} },
    actor: { kind: 'user', id: 'alice' },
    at: 0,
  }), ACCESS_ERRORS.INVALID);
  expectCode(() => (specs.verifyDenialChain as (a: unknown, b?: unknown) => unknown)([]), ACCESS_ERRORS.INVALID);
  expectCode(() => new specs.DenialLedger(undefined as never), ACCESS_ERRORS.INVALID);
});

test('denialSpan projects a verified record to an advisory guardrail.check span', () => {
  const record = buildDenialRecord({
    ...BASE_RECORD,
    missing: {
      tools: [{ id: 'zeta', code: ACCESS_ERRORS.NOT_GRANTED }, { id: 'alpha', code: ACCESS_ERRORS.EXPLICITLY_DENIED }],
      skills: [{ id: 'sk', code: ACCESS_ERRORS.NOT_GRANTED }],
      resources: [],
    },
    trace: {
      traceId: 't1', spanId: 's1', parentSpanId: 'p0', agent: 'operon-agent', lsn: 4, position: 3,
    },
  });
  const span = specs.denialSpan(record, hash);
  assert.equal(span.traceId, 't1');
  assert.equal(span.spanId, 's1');
  assert.equal(span.parentSpanId, 'p0');
  assert.equal(span.name, 'access.check');
  assert.equal(span.verb, 'guardrail.check');
  assert.equal(span.agent, 'operon-agent');
  assert.equal(span.taskPath, 'task-1');
  assert.equal(span.lsn, 4);
  assert.equal(span.position, 3);
  assert.equal(span.status, 'denied');
  assert.equal(span.errorType, ACCESS_ERRORS.PREPLAN_INSUFFICIENT_AUTHORITY);
  assert.equal(span.durationTicks, 0);
  assert.equal(span.authoritative, false);
  assert.equal(span.advisory, true);
  assert.equal(span.writesToSelectRound, false);
  assert.deepEqual(span.links, [
    { kind: 'tool', id: 'alpha', code: ACCESS_ERRORS.EXPLICITLY_DENIED },
    { kind: 'tool', id: 'zeta', code: ACCESS_ERRORS.NOT_GRANTED },
    { kind: 'skill', id: 'sk', code: ACCESS_ERRORS.NOT_GRANTED },
  ]);
  assert.deepEqual(span.attributes, {
    'operon.denial.recordId': record.recordId,
    'operon.denial.stage': 'pre-workflow',
    'operon.denial.code': ACCESS_ERRORS.PREPLAN_INSUFFICIENT_AUTHORITY,
    'operon.access.digest': 'sha256:access',
    'operon.access.mappingsDigest': 'sha256:map',
  });
  assert.ok(Object.isFrozen(span) && Object.isFrozen(span.links) && Object.isFrozen(span.links[0])
    && Object.isFrozen(span.attributes));

  const bare = specs.denialSpan(buildDenialRecord({ ...BASE_RECORD, trace: null }), hash);
  assert.equal(bare.traceId, null);
  assert.equal(bare.spanId, null);
  assert.equal(bare.parentSpanId, null);
  assert.equal(bare.agent, null);
  assert.equal(bare.lsn, null);
  assert.equal(bare.position, null);
});

test('denialSpan fails closed on forged records and a missing hash', () => {
  const record = buildDenialRecord(BASE_RECORD);
  expectCode(() => specs.denialSpan({ ...record, message: 'edited' }, hash), ACCESS_ERRORS.DENIAL_CHAIN);
  expectCode(() => specs.denialSpan(BASE_RECORD as never, hash), ACCESS_ERRORS.INVALID);
  expectCode(() => specs.denialSpan(null as never, hash), ACCESS_ERRORS.INVALID);
  expectCode(() => (specs.denialSpan as (a: unknown, b?: unknown) => unknown)(record), ACCESS_ERRORS.INVALID);
});

test('denialSkillOptSignal counts denials as failures and respects sample/cooldown gates', () => {
  const record = buildDenialRecord(BASE_RECORD);
  const defaults = specs.denialSkillOptSignal({ denials: [record] }, hash);
  assert.equal(defaults.due, false);
  assert.deepEqual(defaults.reasons, ['TOOL_SURFACE_CHANGED']);
  assert.deepEqual(defaults.suppressed, [{ code: 'INSUFFICIENT_SAMPLES', samples: 1, need: 20 }]);
  assert.deepEqual(defaults.missingTools, ['pii.export']);
  assert.deepEqual(defaults.missingSkills, []);
  assert.equal(defaults.toolSurfaceChanged, true);
  assert.equal(defaults.hint, 'grant-change-or-rewrite');
  assert.equal(defaults.advisory, true);
  assert.equal(defaults.writesToSelectRound, false);
  assert.equal(defaults.skillId, null);
  assert.equal(defaults.evidence.samples, 1);
  assert.equal(defaults.evidence.failures, 1);
  assert.equal(defaults.evidence.failureRate, 1);
  assert.deepEqual(defaults.denialIds, [record.recordId]);

  const lowered = specs.denialSkillOptSignal({ denials: [record], minSamples: 1, skillId: 'order-triage' }, hash);
  assert.equal(lowered.due, true);
  assert.deepEqual(lowered.reasons, ['FAILURE_RATE', 'TOOL_SURFACE_CHANGED']);
  assert.deepEqual(lowered.suppressed, []);
  assert.equal(lowered.skillId, 'order-triage');

  const cooling = specs.denialSkillOptSignal({
    denials: [record], minSamples: 1, now: 100, lastRefineAt: 50, cooldownMs: 1000,
  }, hash);
  assert.equal(cooling.due, false);
  assert.deepEqual(cooling.suppressed, [{ code: 'COOLDOWN', remainingMs: 950 }]);
  const expired = specs.denialSkillOptSignal({
    denials: [record], minSamples: 1, now: 2000, lastRefineAt: 50, cooldownMs: 1000,
  }, hash);
  assert.equal(expired.due, true);

  const skillOnly = buildDenialRecord({
    ...BASE_RECORD,
    missing: { tools: [], skills: [{ id: 'sk', code: ACCESS_ERRORS.NOT_GRANTED }], resources: [] },
  });
  const noTools = specs.denialSkillOptSignal({ denials: [skillOnly], minSamples: 1 }, hash);
  assert.equal(noTools.due, true);
  assert.deepEqual(noTools.reasons, ['FAILURE_RATE']);
  assert.equal(noTools.toolSurfaceChanged, false);
  assert.deepEqual(noTools.missingTools, []);
  assert.deepEqual(noTools.missingSkills, ['sk']);

  const empty = specs.denialSkillOptSignal({ denials: [] }, hash);
  assert.equal(empty.due, false);
  assert.deepEqual(empty.reasons, []);
  assert.equal(empty.evidence.failureRate, 0);
  assert.deepEqual(empty.suppressed, [{ code: 'INSUFFICIENT_SAMPLES', samples: 0, need: 20 }]);
});

test('denial feedback signals reject malformed inputs', () => {
  const record = buildDenialRecord(BASE_RECORD);
  const forged = { ...record, message: 'edited' };
  expectCode(() => specs.denialSkillOptSignal(null as never, hash), ACCESS_ERRORS.INVALID);
  expectCode(() => specs.denialSkillOptSignal({ denials: [record], extra: 1 } as never, hash), ACCESS_ERRORS.INVALID);
  expectCode(() => specs.denialSkillOptSignal({} as never, hash), ACCESS_ERRORS.INVALID);
  expectCode(() => specs.denialSkillOptSignal({ denials: {} } as never, hash), ACCESS_ERRORS.INVALID);
  expectCode(() => specs.denialSkillOptSignal({ denials: [record], skillId: '' }, hash), ACCESS_ERRORS.INVALID);
  expectCode(() => specs.denialSkillOptSignal({ denials: [record], minSamples: 0 }, hash), ACCESS_ERRORS.INVALID);
  expectCode(() => specs.denialSkillOptSignal({ denials: [record], minSamples: 1.5 }, hash), ACCESS_ERRORS.INVALID);
  expectCode(() => specs.denialSkillOptSignal({ denials: [record], minSamples: 'x' } as never, hash), ACCESS_ERRORS.INVALID);
  expectCode(() => specs.denialSkillOptSignal({ denials: [record], cooldownMs: -1 }, hash), ACCESS_ERRORS.INVALID);
  expectCode(() => specs.denialSkillOptSignal({ denials: [record], now: 'x' } as never, hash), ACCESS_ERRORS.INVALID);
  expectCode(() => specs.denialSkillOptSignal({ denials: [record], lastRefineAt: 'x' } as never, hash), ACCESS_ERRORS.INVALID);
  expectCode(() => (specs.denialSkillOptSignal as (a: unknown, b?: unknown) => unknown)({ denials: [record] }), ACCESS_ERRORS.INVALID);
  expectCode(() => specs.denialSkillOptSignal({ denials: [forged] }, hash), ACCESS_ERRORS.DENIAL_CHAIN);

  expectCode(() => specs.denialSkillLensVerdict(null as never, hash), ACCESS_ERRORS.INVALID);
  expectCode(() => specs.denialSkillLensVerdict({ denials: [record], extra: 1 } as never, hash), ACCESS_ERRORS.INVALID);
  expectCode(() => specs.denialSkillLensVerdict({} as never, hash), ACCESS_ERRORS.INVALID);
  expectCode(() => specs.denialSkillLensVerdict({ denials: {} } as never, hash), ACCESS_ERRORS.INVALID);
  expectCode(() => specs.denialSkillLensVerdict({ denials: [record], skillId: '' }, hash), ACCESS_ERRORS.INVALID);
  expectCode(() => (specs.denialSkillLensVerdict as (a: unknown, b?: unknown) => unknown)({ denials: [record] }), ACCESS_ERRORS.INVALID);
  expectCode(() => specs.denialSkillLensVerdict({ denials: [forged] }, hash), ACCESS_ERRORS.DENIAL_CHAIN);
});

test('denialSkillLensVerdict vetoes candidates with an authority gap', () => {
  const record = buildDenialRecord(BASE_RECORD);
  const veto = specs.denialSkillLensVerdict({ denials: [record], skillId: 'order-triage' }, hash);
  assert.deepEqual(veto, {
    verdict: 'veto',
    reason: 'AUTHORITY_GAP',
    negativeTransferBlocked: true,
    denialIds: [record.recordId],
    missingTools: ['pii.export'],
    skillId: 'order-triage',
    advisory: true,
    writesToSelectRound: false,
  });
  assert.ok(Object.isFrozen(veto) && Object.isFrozen(veto.denialIds) && Object.isFrozen(veto.missingTools));
  const admit = specs.denialSkillLensVerdict({ denials: [] }, hash);
  assert.equal(admit.verdict, 'admit');
  assert.equal(admit.reason, null);
  assert.equal(admit.negativeTransferBlocked, false);
  assert.equal(admit.skillId, null);
  assert.deepEqual(admit.denialIds, []);
  assert.deepEqual(admit.missingTools, []);
});

test('normalizeAccessMappingRevision accepts the closed header and rejects drift', () => {
  const header = {
    id: 'map-1', revision: 2,
    mappingsDigest: 'sha256:m', policiesDigest: 'sha256:p', assignmentsDigest: 'sha256:a',
  };
  const normalized = specs.normalizeAccessMappingRevision(header);
  assert.deepEqual(normalized, header);
  assert.equal(Object.isFrozen(normalized), true);
  assert.deepEqual(specs.ACCESS_MAPPING_REVISION_FIELDS,
    ['id', 'revision', 'mappingsDigest', 'policiesDigest', 'assignmentsDigest', 'tenant']);
  const scoped = specs.normalizeAccessMappingRevision({ ...header, tenant: 'acme' });
  assert.deepEqual(scoped, { ...header, tenant: 'acme' });
  assert.equal(Object.isFrozen(scoped), true);
  const bad: unknown[] = [
    null,
    { ...header, extra: true },
    { ...header, id: '' },
    { ...header, revision: 0 },
    { ...header, revision: 1.5 },
    { ...header, mappingsDigest: '' },
    { ...header, policiesDigest: 7 },
    { ...header, assignmentsDigest: null },
    { ...header, tenant: '' },
    { ...header, tenant: 12 },
  ];
  for (const input of bad) expectCode(() => specs.normalizeAccessMappingRevision(input as specs.AccessMappings), ACCESS_ERRORS.MAPPING_INVALID);
});

test('projectAccess refuses mappings scoped to another tenant and keeps tenant in the digest', () => {
  const scoped = { ...MAPPINGS, id: 'mapping-acme', tenant: 'acme' };
  const same = projectAccess({ subject: SUBJECT, catalog: CATALOG, mappings: scoped, decide: standardDecide });
  assert.equal(same.visible.tools[0], 'orders.read');
  const global = projectAccess({ subject: SUBJECT, catalog: CATALOG, mappings: MAPPINGS, decide: standardDecide });
  assert.notEqual(same.accessDigest, global.accessDigest);

  const crossTenant = { ...SUBJECT, id: 'mallory', tenant: 'globex' };
  expectCode(() => projectAccess({ subject: crossTenant, catalog: CATALOG, mappings: scoped, decide: standardDecide }),
    ACCESS_ERRORS.MAPPING_INVALID);
  const unscopedSubject = { type: 'user', id: 'alice' };
  expectCode(() => projectAccess({ subject: unscopedSubject, catalog: CATALOG, mappings: scoped, decide: standardDecide }),
    ACCESS_ERRORS.MAPPING_INVALID);
});

test('denial records redact credential-bearing subject attributes without mutating the input', () => {
  const rawSubject = {
    type: 'user', id: 'alice', tenant: 'acme',
    attributes: {
      department: 'cs',
      password: 'hunter2',
      nested: { apiKey: 'secret-value', region: 'eu' },
      header: 'Bearer abcdef123456',
      tags: ['safe', 'ghp_exampletokenvalue'],
    },
  };
  const record = buildDenialRecord({ ...BASE_RECORD, subject: rawSubject });
  const attrs = record.subject.attributes ?? {};
  assert.equal(attrs.department, 'cs');
  assert.equal(attrs.password, '<redacted:credential>');
  assert.deepEqual(attrs.nested, { apiKey: '<redacted:credential>', region: 'eu' });
  assert.equal(attrs.header, '<redacted:credential>');
  assert.deepEqual(attrs.tags, ['safe', '<redacted:credential>']);
  assert.equal(record.subject.tenant, 'acme');
  assert.equal(rawSubject.attributes.password, 'hunter2');
  assert.deepEqual(buildDenialRecord({ ...BASE_RECORD, subject: rawSubject }), record);
  const noTenant = buildDenialRecord({ ...BASE_RECORD, subject: { type: 'user', id: 'bob' } });
  assert.equal('tenant' in noTenant.subject, false);
  assert.deepEqual(noTenant.subject.attributes, {});
});

test('projectAccess matches an independent set evaluator on generated catalogs', () => {
  let seed = 0x9e3779b9;
  const next = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const kinds: readonly specs.AccessItemKind[] = ['tool', 'skill', 'resource'];
  const effects: readonly specs.AccessEffect[] = ['permit', 'deny', 'indeterminate'];
  for (let round = 0; round < 200; round += 1) {
    const count = 1 + (next() % 8);
    const catalog: Array<{ id: string; kind: specs.AccessItemKind; description: string }> = [];
    const truth = new Map<string, specs.AccessEffect>();
    for (let i = 0; i < count; i += 1) {
      const kind = kinds[next() % kinds.length]!;
      const id = `item-${round}-${i}`;
      catalog.push({ id, kind, description: `generated ${id}` });
      truth.set(`${kind}:${id}`, effects[next() % effects.length]!);
    }
    const subject: specs.AccessSubject = {
      type: 'user', id: `u-${round}`, roles: ['generated'], attributes: { round }, tenant: 'acme',
    };
    const decide = (request: specs.AccessDecisionRequest): specs.AccessEffect => (
      truth.get(`${request.resource.type.slice('operon.'.length)}:${request.resource.id}`) ?? 'indeterminate'
    );
    const view = projectAccess({ subject, catalog, mappings: { ...MAPPINGS, tenant: 'acme' }, decide });
    const permitted = catalog.filter((item) => truth.get(`${item.kind}:${item.id}`) === 'permit');
    const expectedVisible = {
      tools: permitted.filter((item) => item.kind === 'tool').map((item) => item.id).sort(),
      skills: permitted.filter((item) => item.kind === 'skill').map((item) => item.id).sort(),
      resources: permitted.filter((item) => item.kind === 'resource').map((item) => item.id).sort(),
    };
    assert.deepEqual(view.visible, expectedVisible, `round ${round}`);
    const expectedExcluded = catalog.filter((item) => truth.get(`${item.kind}:${item.id}`) !== 'permit');
    assert.deepEqual(
      view.excluded.map((entry) => `${entry.type}:${entry.id}`).sort(),
      expectedExcluded.map((item) => `${item.kind}:${item.id}`).sort(),
    );
    const requires = {
      tools: expectedVisible.tools.slice(0, 1),
      skills: expectedVisible.skills.slice(0, 1),
      resources: expectedVisible.resources.slice(0, 1),
    };
    assert.equal(checkRequirements(view, requires).ok, true);
    const shuffled = [...catalog].sort(() => (next() % 3) - 1);
    const again = projectAccess({ subject, catalog: shuffled, mappings: { ...MAPPINGS, tenant: 'acme' }, decide });
    assert.equal(again.accessDigest, view.accessDigest);
    for (const item of catalog) {
      const selected = selectItem(view, { kind: item.kind, id: item.id });
      assert.equal(selected.ok, truth.get(`${item.kind}:${item.id}`) === 'permit');
      if (!selected.ok) assert.equal(selected.code, ACCESS_ERRORS.ITEM_NOT_VISIBLE);
    }
    const prompt = visiblePrompt(view);
    for (const excluded of expectedExcluded) {
      assert.equal(prompt.includes(`- ${excluded.kind}:${excluded.id}`), false);
    }
    for (const visible of permitted) {
      assert.equal(prompt.includes(`- ${visible.kind}:${visible.id}`), true);
    }
  }
});
