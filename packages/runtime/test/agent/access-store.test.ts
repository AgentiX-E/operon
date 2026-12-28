import test from 'node:test';
import assert from 'node:assert/strict';
import { createPreplanGate, AccessGateError } from '../../dist/agent/index.js';
import type { PreplanGateConfig } from '../../dist/agent/index.js';
import type { AccessDecider, AccessItem, DenialSpan } from '@agentix-e/operon-specs';

const field = <T = unknown>(value: unknown, key: string): T =>
  (value as Record<string, unknown>)[key] as T;

const mappings = Object.freeze({
  id: 'map-1',
  revision: 2,
  mappingsDigest: 'md-1',
  policiesDigest: 'pd-1',
  assignmentsDigest: 'ad-1',
});

const catalog: readonly AccessItem[] = Object.freeze([
  { id: 'search', kind: 'tool', description: 'Search docs', effects: ['read'] },
  { id: 'delete', kind: 'tool' },
  { id: 'summarize', kind: 'skill' },
  { id: 'archive', kind: 'resource' },
]);

const subject = Object.freeze({ type: 'user', id: 'alice', roles: ['support'], attributes: { dept: 'cs' } });

const decide: AccessDecider = (request) => {
  if (request.action === 'tool:search:invoke' || request.action === 'skill:summarize:invoke') return 'permit';
  if (request.action === 'tool:delete:invoke') return { effect: 'deny', policyId: 'p-delete' };
  return 'indeterminate';
};

const actor = { kind: 'user', id: 'alice' };

const task = (requires: unknown): { id: string; kind: string; goal: string; requires: never } => ({
  id: 'task-1', kind: 'conversation', goal: 'summarize docs', requires,
} as unknown as { id: string; kind: string; goal: string; requires: never });

test('a mapping store port is closed, validated and reloads changed headers', () => {
  assert.throws(() => createPreplanGate({ subject, catalog, decide } as unknown as PreplanGateConfig),
    (e) => e instanceof AccessGateError && /mappings or a mapping store/.test(e.message));
  assert.throws(() => createPreplanGate({
    subject, catalog, mappings, decide, mappingStore: { load: () => mappings },
  } as unknown as PreplanGateConfig), (e) => e instanceof AccessGateError && /not both/.test(e.message));
  for (const store of [null, [], { load: 'no' }, { load: () => mappings, extra: true }]) {
    assert.throws(() => createPreplanGate({ subject, catalog, decide, mappingStore: store } as unknown as PreplanGateConfig),
      (e) => e instanceof AccessGateError && /mapping store/.test(e.message));
  }
  let current: {
    id: string; revision: number; mappingsDigest: string; policiesDigest: string; assignmentsDigest: string;
  } = { ...mappings };
  let loads = 0;
  const gate = createPreplanGate({
    subject, catalog, decide,
    mappingStore: { load: () => { loads += 1; return current; } },
  } as unknown as PreplanGateConfig);
  const first = gate.projection();
  assert.equal(loads, 1);
  assert.equal(gate.projection(), first);
  assert.equal(loads, 2);
  assert.deepEqual(first.visible.tools, ['search']);
  current = { ...mappings, revision: 3, mappingsDigest: 'md-2' };
  const second = gate.projection();
  assert.notEqual(second, first);
  assert.notEqual(second.accessDigest, first.accessDigest);
  assert.equal(gate.projection(), second);
  assert.equal(loads, 4);
  let planned = 0;
  const admitted = gate.plan({
    task: task({ tools: ['search'] }), actor, at: 9,
    planner: () => { planned += 1; return { steps: [{ id: 's1', tool: 'search' }] }; },
  });
  assert.equal(admitted.ok, true);
  assert.equal(planned, 1);
  assert.equal(loads, 5);
});

test('mapping store failures fail closed, skip the planner and record a denial', () => {
  const cases: ReadonlyArray<readonly [string, () => unknown]> = [
    ['throws', () => { throw new Error('store offline'); }],
    ['throws-string', () => { throw 'store gone'; }],
    ['malformed', () => ({ id: 'map-1', revision: 0 })],
    ['tenant', () => ({ ...mappings, tenant: 'other' })],
  ];
  for (const [label, load] of cases) {
    const gate = createPreplanGate({ subject, catalog, decide, mappingStore: { load } } as unknown as PreplanGateConfig);
    let calls = 0;
    const result = gate.plan({
      task: task({ tools: ['search'] }), actor, trace: { span: label }, at: 5,
      planner: () => { calls += 1; return { steps: [{ tool: 'search' }] }; },
    });
    assert.equal(calls, 0, label);
    assert.equal(result.ok, false, label);
    assert.equal(result.admitted, false, label);
    assert.equal(result.code, 'E_ACCESS_MAPPING_INVALID', label);
    assert.equal(result.workflowGenerated, false, label);
    assert.equal(result.plannerInvocations, 0, label);
    assert.equal(result.denial.stage, 'pre-workflow', label);
    assert.equal(result.denial.code, 'E_ACCESS_MAPPING_INVALID', label);
    assert.deepEqual(result.denial.visible, { tools: 0, skills: 0, resources: 0 });
    assert.deepEqual(result.denial.missing, { tools: [], skills: [], resources: [] });
    assert.equal(result.denial.advisory, true, label);
    assert.equal(result.denial.writesToSelectRound, false, label);
    assert.match(result.denial.accessDigest, /^[0-9a-f]{64}$/);
    assert.equal(result.denial.accessDigest, result.denial.mappingsDigest, label);
    assert.equal(field<DenialSpan>(result, 'span').verb, 'guardrail.check', label);
    assert.equal(gate.ledger.entries().length, 1, label);
    assert.equal(gate.ledger.verify().ok, true, label);
  }
  const observing = createPreplanGate({
    subject, catalog, decide, mode: 'observe',
    mappingStore: { load: () => { throw new Error('down'); } },
  } as unknown as PreplanGateConfig);
  let observedCalls = 0;
  const observed = observing.plan({
    task: task({ tools: ['search'] }), actor, at: 7,
    planner: () => { observedCalls += 1; return {}; },
  });
  assert.equal(observedCalls, 0);
  assert.equal(observed.ok, false);
  assert.equal(observed.code, 'E_ACCESS_MAPPING_INVALID');
  const failing = createPreplanGate({
    subject, catalog, decide,
    mappingStore: { load: () => { throw new Error('down'); } },
  } as unknown as PreplanGateConfig);
  assert.throws(() => failing.projection(), (e) => (e as { code?: string }).code === 'E_ACCESS_MAPPING_INVALID');
  assert.throws(() => failing.select({ kind: 'tool', id: 'search' }), (e) => (e as { code?: string }).code === 'E_ACCESS_MAPPING_INVALID');
  assert.throws(() => createPreplanGate({
    subject, catalog, mappings, decide,
    mappingStore: { load: () => { throw new Error('down'); } },
  } as unknown as PreplanGateConfig), (e) => e instanceof AccessGateError && /not both/.test(e.message));
  const gating = createPreplanGate({
    subject, catalog, mappings, decide,
  } as unknown as PreplanGateConfig);
  assert.throws(() => gating.plan({
    task: task({ tools: ['search'], skills: 'bad' }), actor, at: 8,
    planner: () => ({}),
  }), (e) => (e as { code?: string }).code === 'E_ACCESS_INVALID');
});
