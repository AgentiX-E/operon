import test from 'node:test';
import assert from 'node:assert/strict';
import { induceSkill, induceVariants, toolOf } from '../../dist/skills/induce.js';

const trace = (tools: readonly string[], context = 'ctx', satisfied = true) => ({
  context,
  satisfied,
  steps: tools.map((tool: string) => ({ tool })),
});

test('induceSkill votes over successful traces and orders by mean relative position', () => {
  assert.throws(() => induceSkill(null as unknown as Parameters<typeof induceSkill>[0]), TypeError);
  assert.throws(() => induceSkill([], { minTraces: 0 }), TypeError);
  assert.equal(toolOf(null), null);
  assert.equal(toolOf({ op: 'x' }), 'x');
  assert.equal(toolOf({ tool: '' }), null);

  const empty = induceSkill([]);
  assert.deepEqual(empty, { k: 0, threshold: 0, admitted: [], steps: [], statistics: [] });

  const single = induceSkill([trace(['fetch', 'verify'])]);
  assert.equal(single.k, 1);
  assert.equal(single.threshold, 1);
  assert.deepEqual(single.admitted, ['fetch', 'verify']);

  const traces = [
    trace(['fetch', 'notify', 'verify', 'reconcile', 'diff', 'post']),
    trace(['fetch', 'verify', 'diff', 'post']),
    trace(['fetch', 'verify', 'diff', 'post']),
    trace(['fetch', 'verify', 'diff', 'post']),
    trace(['fetch', 'verify', 'diff', 'post']),
    trace(['should-not-count'], 'ctx', false),
  ];
  const induced = induceSkill(traces);
  assert.equal(induced.k, 5);
  assert.equal(induced.threshold, 3);
  assert.deepEqual(induced.admitted, ['fetch', 'verify', 'diff', 'post']);
  assert.equal(induced.statistics[0]!.meanPosition, 0);
  assert.equal(induced.statistics.at(-1)!.op, 'post');
  assert.equal(induced.statistics.at(-1)!.meanPosition, 1);

  const withOps = induceSkill([
    { satisfied: true, steps: [{ op: 'a' }, { op: 'b' }, { foo: 1 }] },
    { satisfied: true, steps: [{ op: 'a' }] },
  ]);
  assert.equal(withOps.k, 2);
  assert.deepEqual(withOps.admitted.sort(), ['a', 'b']);

  // a tie in mean position sorts by name
  const tie = induceSkill([{ satisfied: true, steps: [{ op: 'b' }, { op: 'a' }] }]);
  assert.deepEqual(tie.admitted, ['b', 'a']);
  assert.equal(tie.threshold, 1);
  assert.equal(induceSkill([{ satisfied: true }]).k, 1);

  const many = Array.from({ length: 4 }, () => trace(['fetch', 'post']));
  const minTracesIgnored = induceSkill(many, { minTraces: 99 });
  assert.equal(minTracesIgnored.k, 4);
});

test('induceVariants keeps conditional steps in their context', () => {
  assert.throws(() => induceVariants('x' as unknown as Parameters<typeof induceVariants>[0]), TypeError);
  const traces = [
    trace(['fetch', 'verify', 'post'], 'plain'),
    trace(['fetch', 'verify', 'post'], 'plain'),
    trace(['fetch', 'reconcile', 'post'], 'refund'),
    trace(['fetch', 'reconcile', 'post'], 'refund'),
    trace(['fetch'], ''),
  ];
  const variants = induceVariants(traces, { minPerContext: 2 });
  assert.deepEqual(variants.map((v) => v.context), ['plain', 'refund']);
  assert.deepEqual(variants[0]!.admitted, ['fetch', 'verify', 'post']);
  assert.deepEqual(variants[1]!.admitted, ['fetch', 'reconcile', 'post']);
  const all = induceVariants(traces);
  assert.equal(all.length, 3);
  assert.deepEqual(all.map((v) => v.context), ['default', 'plain', 'refund']);
});


test('induceSkill breaks equal positions by name', () => {
  const tied = induceSkill([
    { satisfied: true, steps: [{ op: 'a' }, { op: 'b' }] },
    { satisfied: true, steps: [{ op: 'b' }, { op: 'a' }] },
  ]);
  assert.equal(tied.k, 2);
  assert.equal(tied.threshold, 1);
  assert.deepEqual(tied.admitted, ['a', 'b']);
});
