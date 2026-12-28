import test from 'node:test';
import assert from 'node:assert/strict';
import { interpretStep, runGates, commitBatch, LOOP_ERRORS } from '../../dist/agent/loop.js';
import { hash } from '../../dist/agent/hash.js';

const baseState = () => ({ pc: 0, values: {}, effects: [], steps: 0, toolCalls: 0, done: false });
const effectOf = (result: { effect: Record<string, unknown> | null }): Record<string, unknown> => result.effect as Record<string, unknown>;
const firstOf = (result: { first: { gate: string; code: string; reason: string } | null }): { gate: string; code: string; reason: string } => result.first as { gate: string; code: string; reason: string };
const field = <T>(value: unknown, key: string): T => (value as Record<string, unknown>)[key] as T;

test('interpretStep interprets all twelve task kinds purely', () => {
  assert.throws(() => interpretStep(null, { kind: 'set' }), TypeError);
  assert.throws(() => interpretStep(baseState(), null), TypeError);

  const cases = [
    [{ id: 's', kind: 'set', value: { a: 1 } }, 'set'],
    [{ id: 'c', kind: 'call', tool: 'fetch', args: { q: 1 } }, 'tool'],
    [{ id: 'e', kind: 'emit', event: 'done', data: { x: 1 } }, 'event'],
    [{ id: 'w', kind: 'wait', until: 'answer', ticks: 3 }, 'wait'],
    [{ id: 'l', kind: 'listen', event: 'reply' }, 'listen'],
    [{ id: 'r', kind: 'raise', error: 'E_X' }, 'raise'],
    [{ id: 'ru', kind: 'run', ref: 'child' }, 'run'],
    [{ id: 'sw', kind: 'switch', on: 'x', cases: [] }, 'switch'],
    [{ id: 't', kind: 'try', body: [], maxAttempts: 2 }, 'try'],
    [{ id: 'f', kind: 'for', each: 'items', body: [] }, 'for'],
    [{ id: 'fk', kind: 'fork', branches: ['a'] }, 'fork'],
    [{ id: 'd', kind: 'do', steps: [{ kind: 'set' }] }, 'do'],
  ];
  for (const [step, type] of cases) {
    const state = baseState();
    const out = interpretStep(state, step);
    assert.equal(out.fault, null);
    assert.equal(out.effect.type, type);
    assert.equal(out.state.steps, 1);
    assert.equal(out.state.pc, 1);
    assert.equal(out.state.effects.length, 1);
    assert.deepEqual(state, baseState(), 'input state must not be mutated');
  }

  const setOut = interpretStep(baseState(), { kind: 'set', value: 1 });
  assert.equal(effectOf(setOut).id, null);
  assert.equal(setOut.state.values['v-0'], 1);

  const emitData = interpretStep(baseState(), { kind: 'emit', event: 'e', args: { k: 2 } });
  assert.deepEqual(effectOf(emitData).data, { k: 2 });
  const emitDefault = interpretStep(baseState(), { kind: 'emit', event: 'e' });
  assert.equal(effectOf(emitDefault).data, null);

  const raiseDefault = interpretStep(baseState(), { kind: 'raise' });
  assert.equal(effectOf(raiseDefault).error, 'E_UNSPECIFIED');
  const listenAlt = interpretStep(baseState(), { kind: 'listen', to: 'x' });
  assert.equal(effectOf(listenAlt).to, 'x');
  const runAlt = interpretStep(baseState(), { kind: 'run', tool: 't' });
  assert.equal(effectOf(runAlt).ref, 't');
  const tryDefault = interpretStep(baseState(), { kind: 'try', body: [] });
  assert.equal(effectOf(tryDefault).maxAttempts, 1);
  const callDefault = interpretStep(baseState(), { kind: 'call' });
  assert.deepEqual(effectOf(callDefault).args, {});

  const fault = interpretStep(baseState(), { kind: 'unknown-kind' });
  assert.equal(fault.fault, LOOP_ERRORS.E_STEP_UNSUPPORTED);
  assert.equal(fault.effect, null);
  assert.equal(fault.state.steps, 0);

  const program = { instructions: [{}, {}] } as unknown as Parameters<typeof interpretStep>[2];
  const partial = interpretStep(baseState(), { kind: 'set', value: 1 }, program);
  assert.equal(partial.done, false);
  const final = interpretStep(partial.state, { kind: 'set', value: 2 }, program);
  assert.equal(final.done, true);
  assert.equal(final.state.values['v-0'], 1);
});

test('runGates applies four gates in the fixed order and reports all refusals', () => {
  const effect = { type: 'tool', tool: 'fetch' };
  const ok = runGates({ state: { steps: 1, toolCalls: 1 }, effect, limits: { maxSteps: 3, maxToolCalls: 3 } });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.refusals, []);
  assert.equal(ok.first, null);

  const steps = runGates({ state: { steps: 5, toolCalls: 0 }, effect, limits: { maxSteps: 3 } });
  assert.equal(firstOf(steps).gate, 'budget');
  assert.equal(firstOf(steps).reason, 'max-steps');

  const tools = runGates({ state: { steps: 0, toolCalls: 3 }, effect, limits: { maxToolCalls: 3 } });
  assert.equal(firstOf(tools).reason, 'max-tool-calls');

  const denied = runGates({
    state: { steps: 0, toolCalls: 0 },
    effect,
    policy: { allow: () => false },
  });
  assert.equal(firstOf(denied).gate, 'policy');
  assert.equal(firstOf(denied).code, 'E_GATE_POLICY');
  const allowed = runGates({
    state: { steps: 0, toolCalls: 0 },
    effect,
    policy: { allow: () => true },
  });
  assert.equal(allowed.ok, true);

  const approval = runGates({ state: {}, effect: { type: 'tool', requiresApproval: true }, approval: null });
  assert.equal(firstOf(approval).gate, 'approval');
  const approved = runGates({ state: {}, effect: { type: 'tool', requiresApproval: true }, approval: { approved: true } });
  assert.equal(approved.ok, true);

  const raised = runGates({ state: {}, effect: { type: 'raise' } });
  assert.equal(firstOf(raised).gate, 'verdict');
  assert.equal(firstOf(raised).code, 'E_GATE_VERDICT');
  const faulty = runGates({ state: { fault: 'E_X' }, effect: { type: 'set' } });
  assert.equal(firstOf(faulty).gate, 'verdict');

  const all = runGates({
    state: { steps: 9, toolCalls: 9 },
    effect: { type: 'tool', requiresApproval: true },
    limits: { maxSteps: 1 },
    policy: { allow: () => false },
    approval: { approved: false },
  });
  assert.deepEqual(all.refusals.map((r) => r.gate), ['budget', 'policy', 'approval']);
  assert.equal(all.refusals[0]!.gate, 'budget');
});

test('commitBatch is CAS, chain-linked, and idempotent by key', () => {
  assert.throws(() => commitBatch({ state: null, expectedPosition: 0, batch: [] }), TypeError);
  const state = { position: 0, digest: 'GENESIS' };
  const conflict = commitBatch({ state, expectedPosition: 1, batch: [{ a: 1 }] });
  assert.equal(conflict.ok, false);
  assert.equal(field<string>(conflict, 'code'), LOOP_ERRORS.E_COMMIT_CONFLICT);
  assert.equal(conflict.position, 0);

  const empty = commitBatch({ state, expectedPosition: 0, batch: [] });
  assert.equal(field<string>(empty, 'code'), LOOP_ERRORS.E_COMMIT_EMPTY);

  const seen = new Map();
  const ok = commitBatch({ state, expectedPosition: 0, batch: [{ a: 1 }], idempotencyKey: 'k', seen });
  assert.equal(ok.ok, true);
  assert.equal(ok.position, 1);
  assert.equal(ok.replayed, false);
  assert.equal(ok.digest, hash({ prev: 'GENESIS', batch: [{ a: 1 }] }));
  assert.equal(state.position, 0, 'input state must not be mutated');

  const replay = commitBatch({ state, expectedPosition: 99, batch: [{ a: 2 }], idempotencyKey: 'k', seen });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.digest, ok.digest);

  const next = commitBatch({ state: { position: 1, digest: ok.digest }, expectedPosition: 1, batch: [{ b: 2 }] });
  assert.equal(next.position, 2);
  assert.notEqual(field<string>(next, 'digest'), ok.digest);

  const noMap = commitBatch({ state, expectedPosition: 0, batch: [{ a: 1 }], idempotencyKey: 'k', seen: null });
  assert.equal(noMap.ok, true);
});


test('interpretStep defaults a bare state and missing optional fields', () => {
  const bare = interpretStep({}, { kind: 'set' });
  assert.deepEqual(bare.state, {
    pc: 1,
    values: { 'v-0': null },
    effects: [{ type: 'set', id: null, value: null }],
    steps: 1,
    toolCalls: 0,
    done: false,
  });
  const bareKinds = ['emit', 'wait', 'listen', 'raise', 'run', 'switch', 'try', 'for', 'fork', 'do'];
  for (const kind of bareKinds) {
    const out = interpretStep({}, { kind });
    assert.equal(out.fault, null, kind);
    assert.equal(out.state.steps, 1, kind);
  }
  assert.deepEqual(interpretStep({}, { kind: 'emit' }).effect, { type: 'event', event: null, data: null });
  assert.deepEqual(interpretStep({}, { kind: 'wait' }).effect, { type: 'wait', until: null, ticks: null });
  assert.deepEqual(interpretStep({}, { kind: 'listen' }).effect, { type: 'listen', to: null });
  assert.deepEqual(interpretStep({}, { kind: 'switch' }).effect, { type: 'switch', on: null, cases: [] });
  assert.deepEqual(interpretStep({}, { kind: 'try' }).effect, { type: 'try', body: [], maxAttempts: 1 });
  assert.deepEqual(interpretStep({}, { kind: 'for' }).effect, { type: 'for', each: null, body: [] });
  assert.deepEqual(interpretStep({}, { kind: 'fork' }).effect, { type: 'fork', branches: [] });
  assert.deepEqual(interpretStep({}, { kind: 'do' }).effect, { type: 'do', steps: [] });
  assert.deepEqual(interpretStep({}, { kind: 'run' }).effect, { type: 'run', ref: null });

  const noStatePosition = commitBatch({ state: {}, expectedPosition: 0, batch: [{ a: 1 }] });
  assert.equal(noStatePosition.ok, true);
  assert.equal(noStatePosition.digest, hash({ prev: 'GENESIS', batch: [{ a: 1 }] }));
});

test('interpretStep carries fork mode and memory hints only when present', () => {
  const parallel = interpretStep({}, {
    kind: 'fork', branches: ['a'], mode: 'parallel',
    memory: { query: 'q', ticket: { schema: 'operon.memory.ticket/1', token: 't' } },
  });
  assert.deepEqual(parallel.effect, {
    type: 'fork', branches: ['a'], mode: 'parallel',
    memory: { query: 'q', ticket: { schema: 'operon.memory.ticket/1', token: 't' } },
  });
  const serial = interpretStep({}, { kind: 'fork', branches: [], mode: 'serial' });
  assert.deepEqual(serial.effect, { type: 'fork', branches: [], mode: 'serial' });
  const invalidMode = interpretStep({}, { kind: 'fork', mode: 'other', memory: 'x' });
  assert.deepEqual(invalidMode.effect, { type: 'fork', branches: [], mode: 'other', memory: 'x' });
  const nullMemory = interpretStep({}, { kind: 'fork', memory: null });
  assert.deepEqual(nullMemory.effect, { type: 'fork', branches: [], memory: null });
  const arrayMemory = interpretStep({}, { kind: 'fork', memory: [] });
  assert.deepEqual(arrayMemory.effect, { type: 'fork', branches: [], memory: [] });
});

test('interpretStep carries the sandbox execution fields on a run effect', () => {
  const full = interpretStep({}, {
    kind: 'run', ref: 'job', command: ['echo', 'hi'], runtime: 'node', opId: 'op-1',
    skillDigest: 'skill-1', limits: { timeoutMs: 250 },
  });
  assert.deepEqual(full.effect, {
    type: 'run', ref: 'job', command: ['echo', 'hi'], runtime: 'node', opId: 'op-1',
    skillDigest: 'skill-1', limits: { timeoutMs: 250 },
  });
  const rejected = interpretStep({}, { kind: 'run', command: 'not-array', runtime: 7, opId: null, skillDigest: 1, limits: [] });
  assert.deepEqual(rejected.effect, { type: 'run', ref: null });
  const nullLimits = interpretStep({}, { kind: 'run', limits: null });
  assert.deepEqual(nullLimits.effect, { type: 'run', ref: null });
});
