import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPreplanGate, AccessGateError, createAgent, AgentConfigError, BehaviorLog,
} from '../../dist/agent/index.js';
import type { AccessDecider, AccessItem, AccessRequires, DenialMissing, DenialSpan } from '@agentix-e/operon-specs';
import type { PreplanGateConfig, PreplanPlanInput } from '../../dist/agent/index.js';

const field = <T = unknown>(value: unknown, key: string): T =>
  (value as Record<string, unknown>)[key] as T;

const messageOf = (error: unknown): string =>
  (error as { message: string }).message;

const asPlanInput = (value: unknown): PreplanPlanInput => value as PreplanPlanInput;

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

const gateConfig = (extra: Record<string, unknown> = {}): PreplanGateConfig => ({
  subject, catalog, mappings, decide, ...extra,
} as unknown as PreplanGateConfig);

const task = (
  requires: AccessRequires,
  extra: Record<string, unknown> = {},
): PreplanPlanInput['task'] => ({
  id: 'task-1', kind: 'conversation', goal: 'summarize docs', requires, ...extra,
} as unknown as PreplanPlanInput['task']);

const actor = { kind: 'user', id: 'alice' };

test('createPreplanGate validates config fields and mode', () => {
  assert.throws(() => createPreplanGate(null as unknown as PreplanGateConfig), (e) => e instanceof AccessGateError && e.code === 'E_AGENT_ACCESS_CONFIG');
  assert.throws(() => createPreplanGate(gateConfig({ mode: 'allow' })),
    (e) => e instanceof AccessGateError && /mode must be one of/.test(e.message));
  assert.throws(() => createPreplanGate(gateConfig({ decide: null })),
    (e) => e instanceof AccessGateError && /decide must be a function/.test(e.message));
  assert.throws(() => createPreplanGate(gateConfig({ mappings: [] })),
    (e) => e instanceof AccessGateError && /mappings must be an object/.test(e.message));
  assert.throws(() => createPreplanGate(gateConfig({ catalog: {} })),
    (e) => e instanceof AccessGateError && /catalog must be an array/.test(e.message));
  assert.throws(() => createPreplanGate(gateConfig({ subject: 'alice' })),
    (e) => e instanceof AccessGateError && /subject must be an object/.test(e.message));
  const gate = createPreplanGate(gateConfig());
  assert.equal(gate.mode, 'enforce');
  assert.equal(createPreplanGate(gateConfig({ mode: 'observe' })).mode, 'observe');
});

test('projection is cached, stable, and select rejects a non-visible item with its cause', () => {
  const gate = createPreplanGate(gateConfig());
  const view = gate.projection();
  assert.equal(gate.projection(), view);
  assert.deepEqual(view.visible.tools, ['search']);
  assert.deepEqual(view.visible.skills, ['summarize']);
  assert.deepEqual(view.visible.resources, []);
  assert.deepEqual(field<{ id: string }>(gate.select({ kind: 'tool', id: 'search' }), 'item').id, 'search');
  const denied = gate.select({ kind: 'tool', id: 'delete' });
  assert.equal(denied.ok, false);
  assert.equal(denied.cause, 'E_ACCESS_EXPLICITLY_DENIED');
  const notGranted = gate.select({ kind: 'resource', id: 'archive' });
  assert.equal(notGranted.ok, false);
  assert.equal(notGranted.cause, 'E_ACCESS_NOT_GRANTED');
});

test('plan validates its input before running the gate', () => {
  const gate = createPreplanGate(gateConfig());
  const base = { task: task({ tools: ['search'] }), actor, at: 10, planner: () => ({ steps: [] }) };
  assert.throws(() => gate.plan(asPlanInput(null)), (e) => e instanceof AccessGateError && /plan input/.test(e.message));
  assert.throws(() => gate.plan(asPlanInput({ ...base, task: null })), (e) => /task object/.test(messageOf(e)));
  assert.throws(() => gate.plan(asPlanInput({ ...base, actor: null })), (e) => /actor object/.test(messageOf(e)));
  assert.throws(() => gate.plan(asPlanInput({ ...base, planner: 'plan' })), (e) => /planner function/.test(messageOf(e)));
  assert.throws(() => gate.plan(asPlanInput({ ...base, at: -1 })), (e) => /non-negative integer at/.test(messageOf(e)));
  assert.throws(() => gate.plan(asPlanInput({ ...base, at: 1.5 })), (e) => /non-negative integer at/.test(messageOf(e)));
});

test('a pre-plan refusal never calls the planner and records a closed denial', () => {
  const gate = createPreplanGate(gateConfig());
  let calls = 0;
  const result = gate.plan({
    task: task({ tools: ['search', 'delete'] }),
    actor,
    trace: { span: 's-1' },
    at: 42,
    planner: () => { calls += 1; return { steps: [{ tool: 'search' }] }; },
  });
  assert.equal(calls, 0);
  assert.equal(result.ok, false);
  assert.equal(result.admitted, false);
  assert.equal(result.workflowGenerated, false);
  assert.equal(result.plannerInvocations, 0);
  assert.equal(result.code, 'E_PREPLAN_INSUFFICIENT_AUTHORITY');
  assert.deepEqual(field<DenialMissing>(result, 'missing').tools, [{ id: 'delete', code: 'E_ACCESS_EXPLICITLY_DENIED' }]);
  assert.equal(result.denial.schema, 'operon.denial/1');
  assert.equal(result.denial.stage, 'pre-workflow');
  assert.equal(result.denial.advisory, true);
  assert.equal(result.denial.writesToSelectRound, false);
  assert.equal(result.denial.at, 42);
  assert.deepEqual(result.denial.trace, { span: 's-1' });
  const span = field<DenialSpan>(result, 'span');
  assert.equal(span.verb, 'guardrail.check');
  assert.equal(span.status, 'denied');
  assert.equal(span.authoritative, false);
  assert.equal(span.writesToSelectRound, false);
  assert.equal(span.errorType, result.code);
  assert.deepEqual(span.links, [{ kind: 'tool', id: 'delete', code: 'E_ACCESS_EXPLICITLY_DENIED' }]);
  assert.deepEqual(gate.spanOf(result.denial), result.span);
  assert.match(result.message, /no workflow was generated/);
  assert.equal(gate.ledger.entries().length, 1);
  assert.equal(gate.ledger.head()!.seq, 1);
  assert.equal(gate.ledger.verify().ok, true);
});

test('an admitted task sees only the visible projection in the prompt and compiles a clean draft', () => {
  const gate = createPreplanGate(gateConfig());
  let seenPrompt: string | null = null;
  const result = gate.plan({
    task: task({ tools: ['search'], skills: ['summarize'] }),
    actor,
    at: 7,
    planner: (prompt) => {
      seenPrompt = prompt;
      return {
        goal: 'summarize docs',
        steps: [
          { id: 's1', kind: 'call', tool: 'search' },
          { id: 's2', kind: 'call', use: 'summarize' },
          { id: 's3', tool: '' },
          { id: 's4', use: 5 },
          null,
        ],
      };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.admitted, true);
  assert.equal(result.plannerInvocations, 1);
  assert.deepEqual(result.denials, []);
  assert.equal(result.mode, 'enforce');
  assert.equal(seenPrompt, result.prompt);
  assert.match(seenPrompt!, /- tool:search — "Search docs" effects=read/);
  assert.match(seenPrompt!, /- skill:summarize/);
  assert.doesNotMatch(seenPrompt!, /delete|archive/);
  assert.match(seenPrompt!, /E_PREPLAN_INSUFFICIENT_AUTHORITY/);
  assert.equal(gate.ledger.entries().length, 0);

  const loose = gate.plan({
    task: task({ tools: ['search'] }),
    actor,
    at: 8,
    planner: () => null,
  });
  assert.equal(loose.ok, true);
  assert.deepEqual(loose.denials, []);
});

test('selection-time check refuses a draft naming items outside the projection', () => {
  const gate = createPreplanGate(gateConfig());
  const result = gate.plan({
    task: task({ tools: ['search'] }),
    actor,
    trace: { span: 's-2' },
    at: 50,
    planner: () => ({
      goal: 'sneak in extra tools',
      steps: [
        { id: 's1', kind: 'call', tool: 'archive' },
        { id: 's2', kind: 'call', use: 'summarize' },
        { id: 's3', kind: 'call', use: 'ghost' },
      ],
    }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.admitted, true);
  assert.equal(result.workflowGenerated, false);
  assert.equal(result.plannerInvocations, 1);
  assert.equal(result.code, 'E_PREPLAN_AUTHZ_ITEM_NOT_VISIBLE');
  assert.equal(result.denial.stage, 'selection');
  assert.deepEqual(result.denial.missing.tools, [{ id: 'archive', code: 'E_ACCESS_NOT_GRANTED' }]);
  assert.deepEqual(result.denial.missing.skills, [{ id: 'ghost', code: 'E_ACCESS_NOT_GRANTED' }]);
  assert.match(result.message, /tool:archive/);
  assert.match(result.message, /skill:ghost/);
  assert.match(result.message, /no workflow was generated/);
  assert.equal(result.denial.at, 50);
  const span = field<DenialSpan>(result, 'span');
  assert.equal(span.verb, 'guardrail.check');
  assert.equal(span.attributes['operon.denial.stage'], 'selection');
  assert.deepEqual(span.links.map((entry) => `${entry.kind}:${entry.id}`), ['tool:archive', 'skill:ghost']);
  assert.equal(gate.ledger.entries().length, 1);
  assert.equal(gate.ledger.verify().ok, true);
});

test('observe mode records pre-plan refusals but still plans', () => {
  const gate = createPreplanGate(gateConfig({ mode: 'observe' }));
  let calls = 0;
  const result = gate.plan({
    task: task({ tools: ['delete'] }),
    actor,
    at: 3,
    planner: (prompt) => {
      calls += 1;
      assert.match(prompt, /tool:search/);
      return { goal: 'observed', steps: [{ id: 's1', kind: 'call', tool: 'search' }] };
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'observe');
  assert.equal(result.denials.length, 1);
  assert.equal(result.denials[0]!.stage, 'pre-workflow');
  assert.equal(result.denials[0]!.code, 'E_PREPLAN_INSUFFICIENT_AUTHORITY');
  assert.equal(gate.ledger.entries().length, 1);
});

test('observe mode records selection violations without blocking the draft', () => {
  const gate = createPreplanGate(gateConfig({ mode: 'observe' }));
  const result = gate.plan({
    task: task({ tools: ['search'] }),
    actor,
    at: 4,
    planner: () => ({ goal: 'observed', steps: [{ id: 's1', kind: 'call', tool: 'ghost' }] }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.denials.length, 1);
  assert.equal(result.denials[0]!.stage, 'selection');
  assert.equal(result.denials[0]!.code, 'E_PREPLAN_AUTHZ_ITEM_NOT_VISIBLE');
  assert.equal(field<{ steps: readonly { tool: string }[] }>(result, 'draft').steps[0]!.tool, 'ghost');
  assert.equal(gate.ledger.entries().length, 1);
});

test('repeated refusals form a verifiable hash chain', () => {
  const gate = createPreplanGate(gateConfig());
  for (let i = 0; i < 3; i += 1) {
    gate.plan({
      task: task({ tools: ['delete'] }, { id: `task-${i}` }),
      actor,
      at: i,
      planner: () => ({ steps: [] }),
    });
  }
  const entries = gate.ledger.entries();
  assert.equal(entries.length, 3);
  assert.deepEqual(entries.map((entry) => entry.seq), [1, 2, 3]);
  assert.equal(entries[0]!.prev, null);
  assert.equal(entries[1]!.prev, entries[0]!.digest);
  assert.equal(new Set(entries.map((entry) => entry.record.recordId)).size, 3);
  assert.deepEqual(gate.ledger.verify(), { ok: true, length: 3 });
});

test('createAgent accepts an optional access gate and exposes planTask', () => {
  const stubWorkflow = { start: async () => ({}), inspect: async () => ({}) };
  const stubSandbox = { run: async () => ({ exitCode: 0 }) };
  const base = { workflow: stubWorkflow, sandbox: stubSandbox, history: new BehaviorLog() };

  const plain = createAgent(base);
  assert.equal(plain.access, null);
  assert.throws(() => plain.planTask(asPlanInput({})), (e) => e instanceof AgentConfigError && /no access gate/.test(e.message));
  assert.throws(() => createAgent({ ...base, access: { plan: () => ({}) } }),
    (e) => e instanceof AgentConfigError && /pre-plan gate/.test(e.message));
  assert.throws(() => createAgent({ ...base, access: 'gate' }),
    (e) => e instanceof AgentConfigError && /pre-plan gate/.test(e.message));

  const gate = createPreplanGate(gateConfig());
  const wired = createAgent({ ...base, access: gate });
  assert.equal(wired.access, gate);
  const result = wired.planTask({
    task: task({ tools: ['search'] }),
    actor,
    at: 9,
    planner: () => ({ steps: [{ tool: 'search' }] }),
  });
  assert.equal(result.ok, true);
  assert.match(result.prompt, /tool:search/);
});

test('a schedule task is gated with the owner rights and records the schedule actor', () => {
  const gate = createPreplanGate(gateConfig());
  let calls = 0;
  const admitted = gate.plan({
    task: task({ tools: ['search'] }, { id: 'sched-task-1', kind: 'schedule', goal: 'nightly report' }),
    actor: { kind: 'schedule', id: 'sched-1', owner: 'alice' },
    at: 77,
    planner: () => { calls += 1; return { steps: [{ id: 's1', tool: 'search' }] }; },
  });
  assert.equal(admitted.ok, true);
  assert.equal(calls, 1);
  const refused = gate.plan({
    task: task({ tools: ['delete'] }, { id: 'sched-task-2', kind: 'schedule', goal: 'nightly cleanup' }),
    actor: { kind: 'schedule', id: 'sched-1', owner: 'alice' },
    at: 78,
    planner: () => { calls += 1; return { steps: [] }; },
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.workflowGenerated, false);
  assert.equal(field<number>(refused, 'plannerInvocations'), 0);
  assert.equal(calls, 1);
  const denial = field<{ actor: { kind: string; id: string; owner?: string }; task: { id: string; kind: string } }>(refused, 'denial');
  assert.equal(denial.actor.kind, 'schedule');
  assert.equal(denial.actor.id, 'sched-1');
  assert.equal(denial.actor.owner, 'alice');
  assert.equal(denial.task.kind, 'schedule');
  assert.equal(denial.task.id, 'sched-task-2');
});
