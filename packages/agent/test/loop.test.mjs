import test from 'node:test';
import assert from 'node:assert/strict';
import { interpretStep, runGates, commitBatch, LOOP_ERRORS } from '../src/loop.mjs';
import { hash } from '../src/hash.mjs';

const baseState = () => ({ pc: 0, values: {}, effects: [], steps: 0, toolCalls: 0, done: false });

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
  assert.equal(setOut.effect.id, null);
  assert.equal(setOut.state.values['v-0'], 1);

  const emitData = interpretStep(baseState(), { kind: 'emit', event: 'e', args: { k: 2 } });
  assert.deepEqual(emitData.effect.data, { k: 2 });
  const emitDefault = interpretStep(baseState(), { kind: 'emit', event: 'e' });
  assert.equal(emitDefault.effect.data, null);

  const raiseDefault = interpretStep(baseState(), { kind: 'raise' });
  assert.equal(raiseDefault.effect.error, 'E_UNSPECIFIED');
  const listenAlt = interpretStep(baseState(), { kind: 'listen', to: 'x' });
  assert.equal(listenAlt.effect.to, 'x');
  const runAlt = interpretStep(baseState(), { kind: 'run', tool: 't' });
  assert.equal(runAlt.effect.ref, 't');
  const tryDefault = interpretStep(baseState(), { kind: 'try', body: [] });
  assert.equal(tryDefault.effect.maxAttempts, 1);
  const callDefault = interpretStep(baseState(), { kind: 'call' });
  assert.deepEqual(callDefault.effect.args, {});

  const fault = interpretStep(baseState(), { kind: 'unknown-kind' });
  assert.equal(fault.fault, LOOP_ERRORS.E_STEP_UNSUPPORTED);
  assert.equal(fault.effect, null);
  assert.equal(fault.state.steps, 0);

  const program = { instructions: [{}, {}] };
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
  assert.equal(steps.first.gate, 'budget');
  assert.equal(steps.first.reason, 'max-steps');

  const tools = runGates({ state: { steps: 0, toolCalls: 3 }, effect, limits: { maxToolCalls: 3 } });
  assert.equal(tools.first.reason, 'max-tool-calls');

  const denied = runGates({
    state: { steps: 0, toolCalls: 0 },
    effect,
    policy: { allow: () => false },
  });
  assert.equal(denied.first.gate, 'policy');
  assert.equal(denied.first.code, 'E_GATE_POLICY');
  const allowed = runGates({
    state: { steps: 0, toolCalls: 0 },
    effect,
    policy: { allow: () => true },
  });
  assert.equal(allowed.ok, true);

  const approval = runGates({ state: {}, effect: { type: 'tool', requiresApproval: true }, approval: null });
  assert.equal(approval.first.gate, 'approval');
  const approved = runGates({ state: {}, effect: { type: 'tool', requiresApproval: true }, approval: { approved: true } });
  assert.equal(approved.ok, true);

  const raised = runGates({ state: {}, effect: { type: 'raise' } });
  assert.equal(raised.first.gate, 'verdict');
  assert.equal(raised.first.code, 'E_GATE_VERDICT');
  const faulty = runGates({ state: { fault: 'E_X' }, effect: { type: 'set' } });
  assert.equal(faulty.first.gate, 'verdict');

  const all = runGates({
    state: { steps: 9, toolCalls: 9 },
    effect: { type: 'tool', requiresApproval: true },
    limits: { maxSteps: 1 },
    policy: { allow: () => false },
    approval: { approved: false },
  });
  assert.deepEqual(all.refusals.map((r) => r.gate), ['budget', 'policy', 'approval']);
  assert.equal(all.refusals[0].gate, 'budget');
});

test('commitBatch is CAS, chain-linked, and idempotent by key', () => {
  assert.throws(() => commitBatch({ state: null, expectedPosition: 0, batch: [] }), TypeError);
  const state = { position: 0, digest: 'GENESIS' };
  const conflict = commitBatch({ state, expectedPosition: 1, batch: [{ a: 1 }] });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, LOOP_ERRORS.E_COMMIT_CONFLICT);
  assert.equal(conflict.position, 0);

  const empty = commitBatch({ state, expectedPosition: 0, batch: [] });
  assert.equal(empty.code, LOOP_ERRORS.E_COMMIT_EMPTY);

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
  assert.notEqual(next.digest, ok.digest);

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
