import test from 'node:test';
import assert from 'node:assert/strict';
import {
  planToDefinition, diagnose, compileDraft, repairDefinition, resolveCapabilities, replan,
  CompileError,
} from '../../dist/agent/compiler.js';
import { hash } from '../../dist/agent/hash.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;

test('planToDefinition normalizes a draft and refuses malformed drafts', () => {
  const def = planToDefinition({ goal: 'refund order', steps: [{ tool: 'fetch' }, { id: 'emit', kind: 'emit', event: 'done' }] });
  assert.deepEqual(def.document, { dsl: '1.1.0', namespace: 'operon.agent', name: 'plan', version: '1' });
  assert.deepEqual(def.input, { goal: 'refund order' });
  assert.deepEqual(def.do, [
    { id: 'step-1', kind: 'call', tool: 'fetch' },
    { id: 'emit', kind: 'emit', event: 'done' },
  ]);
  const withInput = planToDefinition({ goal: 'g', input: { x: 1 }, steps: [{ kind: 'set', value: 2, use: 'skill-a' }] }, { version: '2' });
  assert.deepEqual(withInput.input, { x: 1 });
  assert.equal(withInput.document.version, '2');
  assert.equal(withInput.do[0]!.use, 'skill-a');

  assert.throws(() => planToDefinition(null), (e) => e instanceof CompileError && e.code === 'E_PLAN_SCHEMA');
  assert.throws(() => planToDefinition({}), (e) => codeOf(e) === 'E_PLAN_SCHEMA');
  assert.throws(() => planToDefinition({ goal: '  ', steps: [] }), (e) => codeOf(e) === 'E_PLAN_SCHEMA');
  assert.throws(() => planToDefinition({ goal: 'g' }), (e) => codeOf(e) === 'E_PLAN_SCHEMA');
  assert.throws(() => planToDefinition({ goal: 'g', steps: [null] }), (e) => codeOf(e) === 'E_PLAN_SCHEMA');
});

test('diagnose reports each structural defect with a path and repairability', () => {
  assert.deepEqual(diagnose(null), [{ code: 'E_DEF_SCHEMA', path: '$', message: 'definition must be an object', repairable: false }]);
  assert.equal(diagnose({ document: null, do: [] }).some((i) => i.path === 'document' && i.repairable), true);
  assert.equal(diagnose({ document: { dsl: '0.9' }, do: 'x' }).some((i) => i.code === 'E_DEF_BAD_VERSION'), true);
  assert.equal(diagnose({ document: { dsl: '1.1.0' }, do: 'x' }).some((i) => i.code === 'E_DEF_SCHEMA' && i.path === 'do'), true);
  assert.equal(diagnose({ document: { dsl: '1.1.0' }, do: [] }).some((i) => i.code === 'E_DEF_EMPTY'), true);

  const issues = diagnose({
    document: { dsl: '1.1.0' },
    do: [
      null,
      { kind: 'call', tool: 'x' },
      { id: 'dup', kind: 'nope' },
      { id: 'dup', kind: 'call' },
      { id: 'e', kind: 'emit' },
      { id: 's', kind: 'set' },
    ],
  });
  const codes = issues.map((i) => i.code);
  assert.ok(codes.includes('E_DEF_SCHEMA'));
  assert.ok(codes.includes('E_DEF_MISSING_FIELD'));
  assert.ok(codes.includes('E_DEF_DUP_ID'));
  assert.ok(codes.includes('E_DEF_UNKNOWN_KIND'));
  assert.equal(issues.every((i) => i.repairable), true);
  assert.ok(issues.some((i) => i.path === 'do[1].id'));
  assert.ok(issues.some((i) => i.path === 'do[3].tool'));
  assert.ok(issues.some((i) => i.path === 'do[4].event'));
  assert.ok(issues.some((i) => i.path === 'do[5].value'));
});

test('compileDraft reports diagnostics on a dirty definition and compiles a clean one', () => {
  const bad = compileDraft({ document: { dsl: '1.1.0' }, do: [] });
  assert.equal(bad.ok, false);
  assert.ok(bad.diagnostics.some((d) => d.code === 'E_DEF_EMPTY'));

  const def = planToDefinition({ goal: 'g', steps: [{ id: 'a', kind: 'call', tool: 'fetch' }, { id: 'b', kind: 'emit', event: 'done' }] });
  const compiled = compileDraft(def);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.program.digest, hash(def));
  assert.equal(compiled.program.instructions.length, 2);
  assert.equal(Object.isFrozen(compiled.program.instructions), true);
  assert.equal(compiled.program.instructions[0]!.id, 'a');
});

test('repairDefinition fixes every repairable class deterministically within bounds', () => {
  assert.throws(() => repairDefinition({}, { maxRounds: 0 }), (e) => codeOf(e) === 'E_PLAN_SCHEMA');
  assert.throws(() => repairDefinition({}, { maxEdits: 0 }), (e) => codeOf(e) === 'E_PLAN_SCHEMA');

  const dirty = {
    document: { dsl: '0.1' },
    do: [
      null,
      { kind: 'call', tool: 'fetch' },
      { id: 'dup', kind: 'nope' },
      { id: 'dup', kind: 'call', tool: 'fetch' },
      { id: 'dup', kind: 'call', tool: 'fetch' },
      { id: 'ct', kind: 'call' },
      { id: 'e', kind: 'emit' },
      { id: 's', kind: 'set' },
      { id: 'ok', kind: 'emit', event: 'done' },
    ],
  };
  const repaired = repairDefinition(dirty);
  assert.equal(repaired.ok, true);
  assert.equal(repaired.definition.document.dsl, '1.1.0');
  assert.equal(repaired.definition.document.namespace, 'operon.agent');
  assert.deepEqual(repaired.definition.do.map((s) => s.id), ['step-2', 'dup', 'dup-2', 'ok']);
  assert.equal(Object.isFrozen(dirty), false);
  assert.equal(dirty.do.length, 9, 'input must not be mutated');
  assert.ok(repaired.rounds[0]!.applied.some((a) => a.action === 'assign-id'));
  assert.ok(repaired.rounds[0]!.applied.some((a) => a.action === 'rename-id'));
  assert.ok(repaired.rounds[0]!.applied.some((a) => a.action === 'drop' && a.reason === 'unknown-kind'));
  assert.ok(repaired.rounds[0]!.applied.some((a) => a.action === 'drop' && a.reason === 'call-without-tool'));
  assert.ok(repaired.rounds[0]!.applied.some((a) => a.action === 'drop' && a.reason === 'emit-without-event'));
  assert.ok(repaired.rounds[0]!.applied.some((a) => a.action === 'drop' && a.reason === 'set-without-value'));
  assert.equal(repaired.edits <= 10, true);

  const documentless = repairDefinition({ do: [{ id: 'a', kind: 'emit', event: 'x' }] });
  assert.equal(documentless.ok, true);
  assert.ok(documentless.rounds[0]!.applied.some((a) => a.action === 'document.defaults'));

  const stillEmpty = repairDefinition({ document: { dsl: '1.1.0' }, do: [] });
  assert.equal(stillEmpty.ok, false);
  assert.equal(stillEmpty.remaining[0]!.code, 'E_DEF_EMPTY');

  const capped = repairDefinition({
    document: { dsl: '1.1.0' },
    do: [
      { id: 'a', kind: 'nope' }, { id: 'b', kind: 'nope' }, { id: 'c', kind: 'nope' },
      { id: 'd', kind: 'nope' }, { id: 'ok', kind: 'emit', event: 'x' },
    ],
  }, { maxEdits: 1 });
  assert.equal(capped.ok, true, 'a single pass with many reported edits completes the pass and stops at the cap');

  const mixed = repairDefinition({ document: { dsl: '0.1' }, do: [] }, { maxEdits: 1 });
  assert.equal(mixed.ok, false);
  assert.equal(mixed.remaining[0]!.code, 'E_DEF_EMPTY');
  assert.ok(mixed.edits >= 1);

  const nonObject = repairDefinition(null);
  assert.equal(nonObject.ok, false);
  assert.equal(nonObject.rounds.length, 0);
});

test('resolveCapabilities checks tools and skills against a registry', () => {
  const def = planToDefinition({
    goal: 'g',
    steps: [
      { id: 'a', kind: 'call', tool: 'fetch', use: 'skill-a' },
      { id: 'b', kind: 'call', tool: 'missing' },
      { id: 'c', kind: 'emit', event: 'done', use: 'missing-skill' },
    ],
  });
  const ok = resolveCapabilities({
    do: [{ id: 'a', kind: 'call', tool: 'fetch' }],
  }, { tools: [{ name: 'fetch' }], skills: [{ id: 's' }] });
  assert.equal(ok.resolved, true);
  assert.deepEqual(ok.bindings, [{ stepId: 'a', tool: 'fetch' }]);

  const withSkill = resolveCapabilities({ do: [{ id: 'a', kind: 'call', use: 's' }, null] }, { skills: ['s'] });
  assert.equal(withSkill.resolved, true);
  assert.deepEqual(withSkill.bindings[0], { stepId: 'a', skill: 's' });

  const missing = resolveCapabilities(def, { tools: ['fetch'], skills: ['skill-a'] });
  assert.equal(missing.resolved, false);
  assert.deepEqual(missing.missing.map((m) => m.code), ['E_STEP_UNKNOWN_TOOL', 'E_STEP_UNKNOWN_SKILL']);
  assert.equal(resolveCapabilities({}).resolved, true);
  assert.equal(resolveCapabilities(null).resolved, true);
  assert.equal(resolveCapabilities({ do: [{ id: 'x', kind: 'emit', event: 'e' }], tools: undefined }, null).resolved, true);
});

test('replan increments generations and refuses at the cap', () => {
  assert.throws(() => replan(0), (e) => codeOf(e) === 'E_PLAN_SCHEMA');
  assert.throws(() => replan(1, { maxGenerations: 0 }), (e) => codeOf(e) === 'E_PLAN_SCHEMA');
  assert.deepEqual(replan(1, { maxGenerations: 3 }), { ok: true, generation: 2, reason: 'goal-unsatisfied' });
  const capped = replan(3, { maxGenerations: 3, reason: 'x' });
  assert.equal(capped.ok, false);
  assert.equal(capped.code, 'E_REPLAN_CAP');
  assert.equal(capped.maxGenerations, 3);
});


test('repair handles empty document fields and deep duplicate id chains', () => {
  const emptyField = repairDefinition({
    document: { dsl: '1.1.0', namespace: '', name: 'n', version: '1' },
    do: [{ id: 'a', kind: 'emit', event: 'x' }],
  });
  assert.equal(emptyField.ok, true);
  assert.equal(emptyField.definition.document.namespace, 'operon.agent');
  assert.ok(emptyField.rounds[0]!.applied.some((a) => a.action === 'document.default' && a.path === 'document.namespace'));

  const triple = repairDefinition({
    document: { dsl: '1.1.0', namespace: 'n', name: 'n', version: '1' },
    do: [
      { id: 'd', kind: 'emit', event: 'x' },
      { id: 'd', kind: 'emit', event: 'y' },
      { id: 'd', kind: 'emit', event: 'z' },
    ],
  });
  assert.equal(triple.ok, true);
  assert.deepEqual(triple.definition.do.map((s) => s.id), ['d', 'd-2', 'd-3']);
});

test('resolveCapabilities reports missing entries for steps without ids', () => {
  const res = resolveCapabilities({
    do: [{ kind: 'call', tool: 'missing' }, { kind: 'call', use: 'missing-skill' }],
  }, {});
  assert.equal(res.resolved, false);
  assert.deepEqual(res.missing.map((m) => [m.stepId, m.kind]), [[null, 'tool'], [null, 'skill']]);
  assert.deepEqual(res.bindings.map((b) => b.stepId), [null, null]);
});
