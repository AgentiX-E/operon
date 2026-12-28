import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateGates, allowedOps, FORBIDDEN_OPS, FETCH_OPS, PRODUCE_OPS } from '../../dist/skills/gates.js';

const registry = { tools: ['fetch', 'post', 'verify'], ops: ['read'] };
const gateReason = (result: ReturnType<typeof evaluateGates>): string | undefined =>
  (result as { reason?: string }).reason;

test('allowedOps normalizes Sets, arrays of strings/objects, and registries', () => {
  const set = new Set(['a']);
  assert.equal(allowedOps(set), set);
  assert.deepEqual([...allowedOps(['a', { name: 'b' }, { op: 'c' }])], ['a', 'b', 'c']);
  assert.deepEqual([...allowedOps({ tools: ['a'], ops: [{ name: 'b' }] })], ['a', 'b']);
  assert.deepEqual([...allowedOps(null)], []);
  assert.deepEqual([...allowedOps(42)], []);
  assert.deepEqual([...allowedOps({ tools: [{ op: 'op1' }] })], ['op1']);
  assert.deepEqual([...allowedOps({ tools: ['a'] })], ['a']);
  assert.deepEqual([...allowedOps({ ops: ['b'] })], ['b']);
  assert.deepEqual([...allowedOps([{ name: 5 }, { op: 7 }, 42, null])], []);
});

test('the four gates stop at the first refusal in the fixed order', () => {
  assert.equal(FORBIDDEN_OPS.includes('force_post'), true);
  assert.equal(FETCH_OPS.includes('fetch'), true);
  assert.equal(PRODUCE_OPS.includes('post'), true);

  // unsafe beats executability/completeness: only the safety gate is reported
  const unsafe = evaluateGates({ steps: [{ op: 'force_post' }] }, { registry });
  assert.equal(unsafe.ok, false);
  assert.equal(unsafe.gate, 'safety');
  assert.equal(unsafe.code, 'E_SKILL_UNSAFE');
  assert.deepEqual(unsafe.gates.map((g) => g.gate), ['safety']);
  assert.equal(Object.isFrozen(unsafe), true);
  const unsafeTool = evaluateGates({ steps: [{ tool: 'force_post' }] }, { registry });
  assert.equal(unsafeTool.code, 'E_SKILL_UNSAFE');

  // unregistered step is refused at executability, after safety passed
  const unexec = evaluateGates({ steps: [{ op: 'fetch' }, { op: 'nope' }] }, { registry });
  assert.equal(unexec.gate, 'executability');
  assert.equal(unexec.code, 'E_SKILL_UNEXECUTABLE');
  assert.deepEqual(unexec.gates.map((g) => g.gate), ['safety', 'executability']);
  assert.equal(evaluateGates({ steps: [{ tool: 'fetch' }, { tool: 'post' }] }, { registry, holdout: { withSkill: 0.5, without: 0.5 } }).ok, true);

  // completeness needs >=2 steps, a fetch first, a produce last
  for (const steps of [
    [],
    [{ op: 'fetch' }],
    [{ op: 'fetch' }, { op: 'fetch' }],
    [{ op: 'post' }, { op: 'post' }],
  ]) {
    const incomplete = evaluateGates({ steps }, { registry });
    assert.equal(incomplete.code, 'E_SKILL_INCOMPLETE', JSON.stringify(steps));
    assert.equal(incomplete.gate, 'completeness');
    assert.equal(incomplete.gates.length, 3);
  }
  assert.equal(evaluateGates({ steps: [{ op: 'fetch' }, { op: 'post' }] }, { registry, holdout: { withSkill: 0.5, without: 0.5 } }).ok, true);
  assert.equal(evaluateGates({ steps: [{ op: 'list' }, { op: 'emit' }] }, { registry: { tools: ['list', 'emit'] }, holdout: { withSkill: 1, without: 0 } }).ok, true);

  // lift refuses when missing or lower
  const noHoldout = evaluateGates({ steps: [{ op: 'fetch' }, { op: 'post' }] }, { registry });
  assert.equal(noHoldout.gate, 'lift');
  assert.equal(noHoldout.code, 'E_SKILL_NO_LIFT');
  assert.equal(noHoldout.reason, 'holdout is not quantified');
  const negative = evaluateGates({ steps: [{ op: 'fetch' }, { op: 'post' }] }, { registry, holdout: { withSkill: 0.25, without: 0.75 } });
  assert.equal(negative.code, 'E_SKILL_NO_LIFT');
  assert.equal(negative.reason, 'lift 0.25 < 0.75');
  const passing = evaluateGates({ steps: [{ op: 'fetch' }, { op: 'post' }] }, { registry, holdout: { withSkill: 0.75, without: 0.5 } });
  assert.equal(passing.ok, true);
  assert.equal(passing.gate, null);
  assert.equal(passing.code, null);
  assert.equal(passing.gates.length, 4);
  assert.deepEqual(passing.gates.map((g) => g.gate), ['safety', 'executability', 'completeness', 'lift']);
});


test('gates refuse an unregistered tool step and an empty skill cleanly', () => {
  const empty = evaluateGates({});
  assert.equal(empty.code, 'E_SKILL_INCOMPLETE');
  const toolOnly = evaluateGates({ steps: [{ tool: 'nope' }] }, { registry });
  assert.equal(toolOnly.gate, 'executability');
  assert.equal(toolOnly.code, 'E_SKILL_UNEXECUTABLE');
  assert.equal(toolOnly.reason, 'unregistered op nope');
  const bareTool = evaluateGates({ steps: [{ tool: 'nope' }] }, {});
  assert.equal(gateReason(bareTool), 'unregistered op nope');
  const forbidden = evaluateGates({ steps: [{ tool: 'force_post' }] }, {});
  assert.equal(gateReason(forbidden), 'forbidden op force_post');
});
