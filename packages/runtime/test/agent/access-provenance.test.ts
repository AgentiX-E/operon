import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPreplanGate, AccessGateError, createAgent, BehaviorLog,
} from '../../dist/agent/index.js';
import type { AccessDecider, AccessItem, DenialSpan } from '@agentix-e/operon-specs';
import type { PreplanCallInput, PreplanGateConfig } from '../../dist/agent/index.js';

const field = <T = unknown>(value: unknown, key: string): T =>
  (value as Record<string, unknown>)[key] as T;

const asCallInput = (value: unknown): PreplanCallInput => value as PreplanCallInput;

const mappings = Object.freeze({
  id: 'map-p',
  revision: 1,
  mappingsDigest: 'md-p',
  policiesDigest: 'pd-p',
  assignmentsDigest: 'ad-p',
});

const catalog: readonly AccessItem[] = Object.freeze([
  {
    id: 'search',
    kind: 'tool',
    description: 'Search docs',
    parameters: [
      { name: 'query', authoritySensitive: true, groundingRule: 'user_literal', semanticRole: 'reviewed:query' },
      { name: 'limit', authoritySensitive: false, groundingRule: 'operational_default', defaultValue: 5 },
      { name: 'city', authoritySensitive: false, groundingRule: 'user_goal' },
      { name: 'cursor', authoritySensitive: true, groundingRule: 'previous_read_output' },
    ],
  },
  { id: 'plain', kind: 'tool' },
  { id: 'delete', kind: 'tool' },
]);

const subject = Object.freeze({
  type: 'user', id: 'alice', roles: ['support'], attributes: { dept: 'cs' }, tenant: 'acme',
});

const decide: AccessDecider = (request) => {
  if (request.action === 'tool:search:invoke' || request.action === 'tool:plain:invoke') return 'permit';
  if (request.action === 'tool:delete:invoke') return { effect: 'deny', policyId: 'p-delete' };
  return 'indeterminate';
};

const task = {
  id: 'task-1', kind: 'conversation', goal: 'book a table in New York', requires: { tools: ['search'] },
};
const actor = { kind: 'user', id: 'alice' };
const evidence = {
  userLiterals: ['alpha'],
  goal: 'book a table in New   York',
  readValues: ['r-1'],
};

const gateOf = (extra: Record<string, unknown> = {}) => createPreplanGate({
  subject, catalog, mappings, decide, ...extra,
} as unknown as PreplanGateConfig);

const groundedArgs = { query: 'alpha', limit: 5, city: 'new york', cursor: 'r-1' };

test('authorizeCall validates its input shape before checking anything', () => {
  const gate = gateOf();
  const base = { tool: 'search', args: groundedArgs, evidence, actor, task, at: 10 };
  assert.throws(() => gate.authorizeCall(asCallInput(null)),
    (e) => e instanceof AccessGateError && /call input/.test(e.message));
  assert.throws(() => gate.authorizeCall(asCallInput({ ...base, tool: '' })),
    (e) => e instanceof AccessGateError && /tool/.test(e.message));
  assert.throws(() => gate.authorizeCall(asCallInput({ ...base, tool: 5 })),
    (e) => e instanceof AccessGateError && /tool/.test(e.message));
  assert.throws(() => gate.authorizeCall(asCallInput({ ...base, args: [] })),
    (e) => e instanceof AccessGateError && /args/.test(e.message));
  assert.throws(() => gate.authorizeCall(asCallInput({ ...base, evidence: [] })),
    (e) => e instanceof AccessGateError && /evidence/.test(e.message));
  assert.throws(() => gate.authorizeCall(asCallInput({ ...base, actor: null })),
    (e) => e instanceof AccessGateError && /actor/.test(e.message));
  assert.throws(() => gate.authorizeCall(asCallInput({ ...base, task: null })),
    (e) => e instanceof AccessGateError && /task/.test(e.message));
  assert.throws(() => gate.authorizeCall(asCallInput({ ...base, at: -1 })),
    (e) => e instanceof AccessGateError && /non-negative integer at/.test(e.message));
  assert.throws(() => gate.authorizeCall(asCallInput({ ...base, at: 1.5 })),
    (e) => e instanceof AccessGateError && /non-negative integer at/.test(e.message));
  assert.throws(() => gate.authorizeCall(asCallInput({ ...base, evidence: { userLiterals: [5] } })),
    (e) => (e as { code?: string }).code === 'E_ACCESS_INVALID');
});

test('authorizeCall admits a fully grounded call and an omitted operational default', () => {
  const gate = gateOf();
  const admitted = gate.authorizeCall(asCallInput({
    tool: 'search', args: groundedArgs, evidence, actor, task, trace: { span: 'call-1' }, at: 11,
  }));
  assert.equal(admitted.ok, true);
  assert.equal(admitted.allowed, true);
  assert.equal(admitted.mode, 'enforce');
  assert.equal(admitted.tool, 'search');
  assert.equal(admitted.checked, 4);
  assert.equal(admitted.sensitiveChecked, 2);
  assert.deepEqual(admitted.denials, []);
  assert.equal(gate.ledger.entries().length, 0);

  const defaulted = gate.authorizeCall(asCallInput({
    tool: 'search', args: { query: 'alpha', city: 'new york', cursor: 'r-1' }, evidence, actor, task, at: 12,
  }));
  assert.equal(defaulted.ok, true);
  assert.equal(defaulted.checked, 4);

  const legacy = gate.authorizeCall(asCallInput({
    tool: 'plain', args: { anything: 'goes' }, actor, task, at: 13,
  }));
  assert.equal(legacy.ok, true);
  assert.equal(legacy.checked, 0);
  assert.equal(legacy.sensitiveChecked, 0);
  assert.equal(gate.ledger.entries().length, 0);
});

test('authorizeCall refuses ungrounded sensitive arguments before invocation and audits them', () => {
  const gate = gateOf();
  const refused = gate.authorizeCall(asCallInput({
    tool: 'search',
    args: { query: 'attacker', city: 'new york', cursor: 'r-1' },
    evidence,
    actor,
    task,
    trace: { span: 'call-2' },
    at: 21,
  }));
  assert.equal(refused.ok, false);
  assert.equal(refused.allowed, false);
  assert.equal(refused.mode, 'enforce');
  assert.equal(refused.code, 'E_ACCESS_PROVENANCE_MISMATCH');
  assert.equal(refused.checked, 4);
  assert.equal(refused.sensitiveChecked, 2);
  assert.deepEqual(field<readonly unknown[]>(refused, 'failures'), [
    { parameter: 'query', reason: 'literal_mismatch', authoritySensitive: true },
  ]);
  const denial = field<{
    stage: string; code: string; at: number; trace: unknown; advisory: boolean; writesToSelectRound: boolean;
    missing: { tools: readonly { id: string; code: string }[] };
  }>(refused, 'denial');
  assert.equal(denial.stage, 'invocation');
  assert.equal(denial.code, 'E_ACCESS_PROVENANCE_MISMATCH');
  assert.equal(denial.at, 21);
  assert.deepEqual(denial.trace, { span: 'call-2' });
  assert.equal(denial.advisory, true);
  assert.equal(denial.writesToSelectRound, false);
  assert.deepEqual(denial.missing.tools, [{ id: 'search#query', code: 'E_ACCESS_PROVENANCE_MISMATCH' }]);
  assert.match(refused.message, /query:literal_mismatch/);
  assert.match(refused.message, /invocation refused/);
  const span = field<DenialSpan>(refused, 'span');
  assert.equal(span.verb, 'guardrail.check');
  assert.equal(span.status, 'denied');
  assert.equal(span.attributes['operon.denial.stage'], 'invocation');
  assert.equal(span.attributes['operon.denial.code'], 'E_ACCESS_PROVENANCE_MISMATCH');
  assert.deepEqual(span.links, [{ kind: 'tool', id: 'search#query', code: 'E_ACCESS_PROVENANCE_MISMATCH' }]);
  assert.deepEqual(gate.spanOf(refused.denial), refused.span);
  assert.equal(gate.ledger.entries().length, 1);
  assert.equal(gate.ledger.verify().ok, true);
});

test('authorizeCall refuses unknown parameters with a distinct code and fail-closed visibility', () => {
  const gate = gateOf();
  const unknownParam = gate.authorizeCall(asCallInput({
    tool: 'search', args: { ...groundedArgs, extra: 'x' }, evidence, actor, task, at: 31,
  }));
  assert.equal(unknownParam.ok, false);
  assert.equal(unknownParam.code, 'E_ACCESS_PROVENANCE_UNKNOWN_PARAMETER');
  assert.equal(field<{ missing: { tools: readonly { id: string; code: string }[] } }>(unknownParam, 'denial').missing.tools[0]!.id, 'search#extra');

  const hidden = gate.authorizeCall(asCallInput({
    tool: 'delete', args: {}, actor, task, trace: { span: 'call-3' }, at: 32,
  }));
  assert.equal(hidden.ok, false);
  assert.equal(hidden.code, 'E_PREPLAN_AUTHZ_ITEM_NOT_VISIBLE');
  assert.deepEqual(field<{ missing: { tools: readonly { id: string; code: string }[] } }>(hidden, 'denial').missing.tools,
    [{ id: 'delete', code: 'E_ACCESS_EXPLICITLY_DENIED' }]);
  assert.match(hidden.message, /tool delete is not visible/);
  assert.equal(hidden.checked, 0);
  assert.equal(gate.ledger.entries().length, 2);
  assert.equal(gate.ledger.verify().ok, true);

  const ghost = gate.authorizeCall(asCallInput({
    tool: 'ghost', args: {}, actor, task, at: 33,
  }));
  assert.equal(ghost.ok, false);
  assert.equal(ghost.code, 'E_PREPLAN_AUTHZ_ITEM_NOT_VISIBLE');
  assert.deepEqual(field<{ missing: { tools: readonly { id: string; code: string }[] } }>(ghost, 'denial').missing.tools,
    [{ id: 'ghost', code: 'E_ACCESS_NOT_GRANTED' }]);
});

test('observe mode records invocation violations without blocking and mapping failures refuse', () => {
  const observing = gateOf({ mode: 'observe' });
  const observed = observing.authorizeCall(asCallInput({
    tool: 'search',
    args: { query: 'attacker', city: 'new york', cursor: 'r-1' },
    evidence,
    actor,
    task,
    at: 41,
  }));
  assert.equal(observed.ok, true);
  assert.equal(observed.allowed, true);
  assert.equal(observed.mode, 'observe');
  assert.equal(observed.denials.length, 1);
  assert.equal(observed.denials[0]!.stage, 'invocation');
  assert.equal(observed.denials[0]!.code, 'E_ACCESS_PROVENANCE_MISMATCH');
  assert.equal(observed.checked, 4);
  assert.equal(observing.ledger.entries().length, 1);
  assert.equal(observing.ledger.verify().ok, true);

  const hidden = observing.authorizeCall(asCallInput({
    tool: 'delete', args: {}, actor, task, at: 42,
  }));
  assert.equal(hidden.ok, true);
  assert.equal(hidden.denials.length, 1);
  assert.equal(hidden.denials[0]!.code, 'E_PREPLAN_AUTHZ_ITEM_NOT_VISIBLE');

  for (const mode of ['enforce', 'observe'] as const) {
    const failing = gateOf({
      mode,
      mappings: undefined,
      mappingStore: { load: () => { throw new Error('store offline'); } },
    });
    const refused = failing.authorizeCall(asCallInput({
      tool: 'search', args: {}, actor, task, trace: { span: mode }, at: 43,
    }));
    assert.equal(refused.ok, false, mode);
    assert.equal(refused.code, 'E_ACCESS_MAPPING_INVALID', mode);
    assert.equal(refused.denial.stage, 'invocation', mode);
    assert.equal(refused.denial.code, 'E_ACCESS_MAPPING_INVALID', mode);
    assert.match(refused.message, /store offline/, mode);
    assert.equal(failing.ledger.entries().length, 1, mode);
    assert.equal(failing.ledger.verify().ok, true, mode);
    const span = field<DenialSpan>(refused, 'span');
    assert.equal(span.attributes['operon.denial.stage'], 'invocation', mode);
    assert.match(String(refused.denial.accessDigest), /^[0-9a-f]{64}$/, mode);
    assert.equal(refused.denial.accessDigest, refused.denial.mappingsDigest, mode);
  }
  const badCatalog = createPreplanGate({
    subject, catalog: [null] as unknown as AccessItem[], mappings, decide,
  } as unknown as PreplanGateConfig);
  assert.throws(() => badCatalog.authorizeCall(asCallInput({
    tool: 'search', args: {}, actor, task, at: 44,
  })), (error) => (error as { code?: string }).code === 'E_ACCESS_INVALID');
});

test('createAgent exposes authorizeCall through an attached gate', () => {
  const gate = gateOf();
  const agent = createAgent({
    workflow: { start: async () => ({}), inspect: async () => ({}) },
    sandbox: { run: async () => ({ exitCode: 0 }) },
    history: new BehaviorLog(),
    access: gate,
  });
  assert.equal(agent.access, gate);
  assert.equal(typeof agent.access!.authorizeCall, 'function');
});
