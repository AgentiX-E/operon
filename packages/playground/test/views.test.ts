import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAYGROUND_ERRORS,
  VIEW_KINDS,
  WCAG_CONTRAST,
  ACTION_FIELDS,
  validateView,
  buildPlanTree,
  buildCandidateLines,
  buildViewModel,
  buildRenderTree,
  nextFocus,
  relativeLuminance,
  contrastRatio,
  meetsContrast,
} from '../dist/index.js';

const bad = (value: unknown): never => value as never;

const code = (expected: unknown) => (error: unknown): boolean => {
  const err = error as { code?: unknown; message?: unknown } | null | undefined;
  assert.equal(err?.code, expected, `expected ${String(expected)}, got ${String(err?.code)}: ${String(err?.message)}`);
  return true;
};
const v = (fn: () => unknown) => assert.throws(fn, code(PLAYGROUND_ERRORS.VIEW));

const run = { kind: 'agent.run', lsn: 3, data: { runId: 'r1' } };

test('view kinds are the seven documented ones and payloads validate strictly', () => {
  assert.deepEqual([...VIEW_KINDS], ['agent.run', 'agent.plan', 'agent.lineage', 'agent.diagnostics', 'skill.wiki', 'skill.candidate', 'agent.ask']);
  assert.deepEqual([...ACTION_FIELDS], ['id', 'labelKey', 'requires']);
  const view = validateView('v-1', {
    ...run,
    actions: [{ id: 'a1', labelKey: 'action.a1.label', requires: 'run.read' }],
    redacted: ['secret'],
  });
  assert.equal(view.kind, 'agent.run');
  assert.deepEqual(view.actions, [{ id: 'a1', labelKey: 'action.a1.label', requires: 'run.read' }]);
  assert.deepEqual(view.redacted, ['secret']);
  assert.equal(Object.isFrozen(view), true);
  assert.equal(Object.isFrozen(view.actions), true);

  v(() => validateView('', run));
  v(() => validateView('v', null));
  v(() => validateView('v', { ...run, kind: 'agent.other' }));
  v(() => validateView('v', { ...run, lsn: -1 }));
  v(() => validateView('v', { ...run, lsn: 1.2 }));
  const { data, ...noData } = run;
  assert.equal(data.runId, 'r1');
  v(() => validateView('v', noData));
  v(() => validateView('v', { ...run, actions: 'x' }));
  v(() => validateView('v', { ...run, actions: [{}] }));
  v(() => validateView('v', { ...run, actions: [{ id: 'a', labelKey: 'k', requires: '' }] }));
  v(() => validateView('v', { ...run, redacted: 'x' }));
  v(() => validateView('v', { ...run, redacted: [''] }));
});

test('buildPlanTree derives parent links, levels and sibling positions and refuses bad plans', () => {
  const tree = buildPlanTree({
    steps: [
      { path: 'root', kind: 'do' },
      { path: 'root/a', kind: 'call' },
      { path: 'root/a/x', kind: 'run' },
      { path: 'root/b', kind: 'call' },
      { path: 'other', kind: 'listen' },
      { path: 'orphan/leaf', kind: 'do' },
    ],
  });
  assert.equal(tree.role, 'tree');
  assert.deepEqual(tree.nodes.map((n) => n.id), ['root', 'root/a', 'root/a/x', 'root/b', 'other', 'orphan/leaf']);
  assert.deepEqual(tree.nodes.map((n) => n.parentId), [null, 'root', 'root/a', 'root', null, null]);
  assert.deepEqual(tree.nodes.map((n) => n.level), [1, 2, 3, 2, 1, 1]);
  assert.deepEqual(tree.nodes.map((n) => n.posInSet), [1, 1, 1, 2, 2, 3]);
  assert.deepEqual(tree.nodes.map((n) => n.setSize), [3, 2, 1, 2, 3, 3]);
  assert.deepEqual(tree.nodes.map((n) => n.tabIndex), [0, -1, -1, -1, -1, -1]);
  assert.equal(tree.nodes[0]!.role, 'treeitem');
  assert.equal(tree.nodes[1]!.labelKey, 'plan.call.label');
  assert.deepEqual(tree.nodes[1]!.params, { path: 'root/a', kind: 'call' });

  // Out-of-order input still yields a valid hierarchy; a missing intermediate
  // segment collapses to the nearest present ancestor instead of inventing one.
  const outOfOrder = buildPlanTree({
    steps: [{ path: 'p/c', kind: 'call' }, { path: 'p', kind: 'do' }, { path: 'p/c/x', kind: 'run' }],
  });
  assert.deepEqual(outOfOrder.nodes.map((n) => n.id), ['p/c', 'p', 'p/c/x']);
  assert.deepEqual(outOfOrder.nodes.map((n) => n.parentId), ['p', null, 'p/c']);
  assert.deepEqual(outOfOrder.nodes.map((n) => n.level), [2, 1, 3]);
  assert.deepEqual(outOfOrder.nodes.map((n) => n.posInSet), [1, 1, 1]);
  assert.deepEqual(outOfOrder.nodes.map((n) => n.setSize), [1, 1, 1]);
  const empty = buildPlanTree({ steps: [] });
  assert.deepEqual(empty, { role: 'tree', nodes: [] });

  v(() => buildPlanTree({}));
  v(() => buildPlanTree({ steps: ['x'] }));
  v(() => buildPlanTree({ steps: [{ path: 'a' }] }));
  v(() => buildPlanTree({ steps: [{ path: 'a', kind: 'do' }, { path: 'a', kind: 'do' }] }));
});

test('skill.candidate builds pointer-addressable step lines in canonical form', () => {
  const lines = buildCandidateLines({
    name: 'refund.policy',
    steps: [
      { tool: 'orders.get', op: 'fetch' },
      { op: 'verify', guard: 'amount <= limit' },
    ],
  });
  assert.equal(lines.file, 'skill.steps');
  assert.equal(lines.count, 2);
  assert.deepEqual(lines.lines, [
    { pointer: '/steps/0', line: 1, content: '{"op":"fetch","tool":"orders.get"}' },
    { pointer: '/steps/1', line: 2, content: '{"guard":"amount <= limit","op":"verify"}' },
  ]);
  assert.equal(Object.isFrozen(lines), true);
  assert.equal(Object.isFrozen(lines.lines), true);
  assert.equal(Object.isFrozen(lines.lines[0]), true);

  for (const bad of [null, [], {}, { steps: [] }, { steps: 'x' }, { steps: [null] }, { steps: [[]] },
    { steps: [{ op: 'fetch', fn: () => 1 }] }, { steps: [{ op: 'fetch', n: Number.NaN }] },
    { steps: [{ op: 'fetch', big: 1n }] }]) {
    v(() => buildCandidateLines(bad));
  }
});

test('buildViewModel derives regions, actions, redaction and the plan tree without copy', () => {
  const model = buildViewModel('v-plan', {
    kind: 'agent.plan',
    lsn: 9,
    data: { steps: [{ path: 'do.0', kind: 'do' }] },
    actions: [{ id: 'run', labelKey: 'action.run.label' }],
    redacted: ['token'],
  }, { locale: 'zh', direction: 'rtl' });
  assert.equal(model.titleKey, 'view.agent.plan.title');
  assert.equal(model.locale, 'zh');
  assert.equal(model.direction, 'rtl');
  assert.deepEqual(model.regions.map((r) => r.id), ['body', 'actions', 'redaction']);
  assert.equal(model.regions[0]!.labelKey, 'view.agent.plan.body');
  assert.deepEqual(model.regions[1]!.actions, [{ id: 'run', labelKey: 'action.run.label', requires: null, enabled: true }]);
  assert.deepEqual(model.regions[2]!.params, { fields: ['token'] });
  assert.equal(model.tree!.nodes.length, 1);
  assert.deepEqual(model.data, { steps: [{ path: 'do.0', kind: 'do' }] });
  assert.equal(Object.isFrozen(model), true);

  const simple = buildViewModel('v-run', run);
  assert.equal(simple.tree, null);
  assert.equal(simple.candidate, null);
  assert.equal(simple.locale, 'en');
  assert.equal(simple.regions.length, 1);
  v(() => buildViewModel('v-run', run, { locale: '' }));
  v(() => buildViewModel('v-run', run, bad({ direction: 'up' })));
});

test('skill.candidate views expose a candidate model and normalize their review', () => {
  const review = {
    reviewId: 'rev-skill',
    revision: 'r1',
    digest: 'd-1',
    status: 'open',
    files: [],
    threads: [{
      id: 'th-1',
      status: 'open',
      anchor: { file: 'skill.steps', line: 2, quote: '{"op":"verify"}' },
      replies: [{ author: 'bob', body: 'tighten the guard' }],
    }],
  };
  const model = buildViewModel('cand-1', {
    kind: 'skill.candidate',
    lsn: 4,
    data: { name: 'refund.policy', steps: [{ op: 'fetch' }, { op: 'verify' }], review },
  });
  assert.equal(model.tree, null);
  assert.equal(model.candidate!.file, 'skill.steps');
  assert.equal(model.candidate!.count, 2);
  assert.equal(model.candidate!.lines[1]!.pointer, '/steps/1');
  assert.equal(model.review!.reviewId, 'rev-skill');
  assert.equal(model.review!.openCount, 1);
  assert.equal(Object.isFrozen(model.candidate), true);

  const bare = buildViewModel('cand-2', {
    kind: 'skill.candidate',
    lsn: 5,
    data: { steps: [{ op: 'fetch' }] },
  });
  assert.equal(bare.candidate!.count, 1);
  assert.equal(bare.review, null);

  v(() => buildViewModel('cand-3', { kind: 'skill.candidate', lsn: 6, data: { steps: [] } }));
  v(() => buildViewModel('cand-4', { kind: 'skill.candidate', lsn: 6, data: { steps: [{ op: 'ok' }], review: { reviewId: 'bad' } } }));
});

test('nextFocus walks the tree then the actions and wraps', () => {
  const model = buildViewModel('v-plan', {
    kind: 'agent.plan',
    lsn: 1,
    data: { steps: [{ path: 'a', kind: 'do' }, { path: 'b', kind: 'call' }] },
    actions: [{ id: 'run', labelKey: 'action.run.label' }],
  });
  assert.equal(nextFocus(model, null), 'a');
  assert.equal(nextFocus(model, 'a'), 'b');
  assert.equal(nextFocus(model, 'b'), 'run');
  assert.equal(nextFocus(model, 'run'), 'a');
  assert.equal(nextFocus(model, 'unknown'), 'a');
  const bare = buildViewModel('v-run', run);
  assert.equal(nextFocus(bare, null), null);
  assert.equal(nextFocus(bare, 'x'), null);
});

test('WCAG contrast: the two thresholds and the ratio itself', () => {
  assert.deepEqual({ ...WCAG_CONTRAST }, { body: 4.5, large: 3 });
  assert.equal(relativeLuminance('#000000'), 0);
  assert.equal(relativeLuminance('#ffffff'), 1);
  assert.equal(relativeLuminance('#fff'), 1);
  assert.ok(Math.abs(contrastRatio('#000000', '#ffffff') - 21) < 1e-9);
  assert.ok(Math.abs(contrastRatio('#ffffff', '#000000') - 21) < 1e-9);
  assert.ok(Math.abs(contrastRatio('#767676', '#ffffff') - 4.5422) < 0.0001);
  assert.equal(meetsContrast('#767676', '#ffffff'), true);
  assert.equal(meetsContrast('#777777', '#ffffff'), false);
  assert.equal(meetsContrast('#949494', '#ffffff'), false, '3.03:1 fails for body text');
  assert.equal(meetsContrast('#949494', '#ffffff', { large: false }), false);
  assert.equal(meetsContrast('#949494', '#ffffff', { large: true }), true);
  v(() => contrastRatio('red', '#ffffff'));
  v(() => contrastRatio('#12', '#ffffff'));
  v(() => contrastRatio(bad(undefined), '#ffffff'));
  v(() => contrastRatio(bad(null), '#ffffff'));
});


test('agent.ask views carry an ask model and the render tree embeds the question form', () => {
  const question = {
    questionId: 'q-1',
    questionHash: 'h-1',
    options: [
      { label: 'Staging', value: 'staging', description: 'deploy to staging' },
      { label: 'Production', value: 'prod', recommended: true },
    ],
  };
  const model = buildViewModel('ask-1', {
    kind: 'agent.ask',
    lsn: 7,
    data: { runId: 'run.7', interruptId: 'int-1', question },
  });
  assert.equal(model.kind, 'agent.ask');
  assert.equal(model.ask!.runId, 'run.7');
  assert.equal(model.ask!.interruptId, 'int-1');
  assert.equal(model.ask!.panel.questionId, 'q-1');
  assert.equal(model.ask!.answer, null);
  assert.equal(model.tree, null);

  const flat = (node: { kind: string; tag?: string; attrs?: Record<string, string>; children?: readonly unknown[] }): any[] => {
    const out: any[] = [];
    const visit = (item: any): void => {
      out.push(item);
      for (const child of item.children ?? []) visit(child);
    };
    visit(node);
    return out;
  };
  const tree = buildRenderTree(model, { 'view.agent.ask.title': 'Question' }, {
    ask: { heading: 'Deployment target', selected: 'prod' },
  });
  assert.equal(tree.attrs['data-view-kind'], 'agent.ask');
  assert.equal(tree.attrs['data-lsn'], '7');
  const nodes = flat(tree);
  const heading = nodes.find((node) => node.tag === 'h1');
  assert.deepEqual(heading.children, [{ kind: 'text', text: 'Question' }]);
  const ask = nodes.find((node) => node.attrs?.['data-ask-question'] === 'q-1');
  assert.equal(ask.attrs.role, 'region');
  assert.equal(ask.attrs['aria-label'], 'Deployment target');
  const rows = nodes.filter((node) => node.attrs?.['data-ask-row'] !== undefined);
  assert.deepEqual(rows.map((row) => [row.attrs['data-ask-row'], row.attrs['aria-selected'], row.attrs.tabindex]), [
    ['staging', 'false', '-1'],
    ['prod', 'true', '0'],
    ['__other__', 'false', '-1'],
  ]);
  assert.equal(nodes.some((node) => node.tag === 'textarea' && node.attrs['data-ask-free-text'] === 'q-1'), true);
  assert.equal(nodes.some((node) => node.tag === 'button' && node.attrs['data-ask-submit'] === 'q-1'), true);

  // Without explicit ask options the heading defaults and nothing is selected.
  const bare = flat(buildRenderTree(model, {}));
  assert.equal(bare.find((node) => node.attrs?.['data-ask-question'] === 'q-1').attrs['aria-label'], 'Question');
  assert.deepEqual(bare.filter((node) => node.attrs?.['data-ask-row'] !== undefined).map((row) => row.attrs.tabindex), [
    '0', '-1', '-1',
  ]);

  const resolved = buildViewModel('ask-2', {
    kind: 'agent.ask',
    lsn: 8,
    data: {
      runId: 'run.7',
      interruptId: 'int-1',
      question,
      answer: { answerId: 'ans-x', optionValue: 'prod' },
    },
  });
  const resolvedNodes = flat(buildRenderTree(resolved, {}));
  const answered = resolvedNodes.find((node) => node.attrs?.['data-ask-answer'] === 'ans-x');
  assert.equal(answered.attrs['data-ask-question'], 'q-1');
  assert.equal(resolvedNodes.some((node) => node.tag === 'textarea'), false);
  assert.deepEqual(resolvedNodes.find((node) => node.tag === 'p').children, [{ kind: 'text', text: 'Production' }]);

  assert.throws(
    () => buildViewModel('ask-3', { kind: 'agent.ask', lsn: 1, data: { runId: 'r', interruptId: 'i' } }),
    code(PLAYGROUND_ERRORS.ANSWER),
  );
});
