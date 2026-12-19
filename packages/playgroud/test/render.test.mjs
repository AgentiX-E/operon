import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAYGROUND_ERRORS,
  RENDER_NODE_KINDS,
  RENDER_TAGS,
  RENDER_ATTRS,
  TREE_KEYS,
  MAX_DATA_DEPTH,
  buildRenderTree,
  moveTreeFocus,
  buildViewModel,
} from '../src/index.mjs';

const code = (expected) => (error) => {
  assert.equal(error?.code, expected, `expected ${expected}, got ${error?.code}: ${error?.message}`);
  return true;
};
const v = (fn) => assert.throws(fn, code(PLAYGROUND_ERRORS.VIEW));

const planModel = (extra = {}) => buildViewModel('v-plan', {
  kind: 'agent.plan',
  lsn: 7,
  data: { steps: [{ path: 'do.0', kind: 'do' }, { path: 'do.0/do.1', kind: 'call' }] },
  actions: [
    { id: 'run', labelKey: 'action.run.label', requires: 'run.write' },
    { id: 'export', labelKey: 'action.export.label' },
  ],
  redacted: ['token', 'secret'],
  ...extra,
});

const labels = {
  'view.agent.plan.title': 'Plan',
  'view.agent.plan.body': 'Structure',
  'view.actions': 'Actions',
  'view.redaction': 'Redacted fields',
  'plan.do.label': 'Do',
  'plan.call.label': 'Call',
  'action.run.label': 'Run',
  'action.export.label': 'Export',
};

function walk(node, visit) {
  visit(node);
  if (node.kind === 'element') for (const child of node.children) walk(child, visit);
}

function find(node, predicate) {
  let found = null;
  walk(node, (candidate) => {
    if (found === null && predicate(candidate)) found = candidate;
  });
  return found;
}

const findAll = (node, predicate) => {
  const out = [];
  walk(node, (candidate) => { if (predicate(candidate)) out.push(candidate); });
  return out;
};

test('buildRenderTree renders the plan view through the label catalog, not copy', () => {
  const model = planModel();
  const tree = buildRenderTree(model, labels);
  assert.equal(tree.kind, 'element');
  assert.equal(tree.tag, 'section');
  assert.equal(tree.attrs.role, 'region');
  assert.equal(tree.attrs['aria-label'], 'Plan');
  assert.equal(tree.attrs.lang, 'en');
  assert.equal(tree.attrs.dir, 'ltr');
  assert.equal(tree.attrs['data-view-id'], 'v-plan');
  assert.equal(tree.attrs['data-view-kind'], 'agent.plan');
  assert.equal(tree.attrs['data-lsn'], '7');
  assert.equal(Object.isFrozen(tree), true);
  assert.equal(Object.isFrozen(tree.attrs), true);
  assert.equal(Object.isFrozen(tree.children), true);

  const heading = find(tree, (n) => n.tag === 'h1');
  assert.deepEqual(heading.children, [{ kind: 'text', text: 'Plan' }]);

  const regionIds = findAll(tree, (n) => n.attrs?.['data-region-id']).map((n) => n.attrs['data-region-id']);
  assert.deepEqual(regionIds, ['body', 'actions', 'redaction']);
  assert.equal(find(tree, (n) => n.attrs?.['data-region-id'] === 'body').attrs['aria-label'], 'Structure');
  assert.equal(find(tree, (n) => n.attrs?.['data-region-id'] === 'actions').attrs.role, 'toolbar');
  assert.equal(find(tree, (n) => n.attrs?.['data-region-id'] === 'redaction').attrs.role, 'note');
  assert.deepEqual(
    find(tree, (n) => n.tag === 'p').children,
    [{ kind: 'text', text: 'token, secret' }],
  );

  const items = findAll(tree, (n) => n.attrs?.role === 'treeitem');
  assert.equal(items.length, 2);
  assert.deepEqual(items[0].attrs, {
    role: 'treeitem',
    'aria-level': '1',
    'aria-posinset': '1',
    'aria-setsize': '2',
    tabindex: '0',
    'data-step-id': 'do.0',
  });
  assert.deepEqual(items[0].children, [{ kind: 'text', text: 'Do' }]);
  assert.deepEqual(items[1].attrs, {
    role: 'treeitem',
    'aria-level': '2',
    'aria-posinset': '2',
    'aria-setsize': '2',
    tabindex: '-1',
    'data-step-id': 'do.0/do.1',
  });
  assert.equal(find(tree, (n) => n.attrs?.role === 'tree').attrs.role, 'tree');

  const buttons = findAll(tree, (n) => n.tag === 'button');
  assert.deepEqual(buttons.map((b) => b.attrs), [
    { type: 'button', 'data-action-id': 'run', 'data-requires': 'run.write' },
    { type: 'button', 'data-action-id': 'export' },
  ]);
  assert.deepEqual(buttons.map((b) => b.children[0].text), ['Run', 'Export']);

  // focusId moves the roving tabindex without mutating the model.
  const moved = buildRenderTree(model, labels, { focusId: 'do.0/do.1' });
  const movedItems = findAll(moved, (n) => n.attrs?.role === 'treeitem');
  assert.deepEqual(movedItems.map((n) => n.attrs.tabindex), ['-1', '0']);
  const unknownFocus = buildRenderTree(model, labels, { focusId: 'nope' });
  assert.deepEqual(
    findAll(unknownFocus, (n) => n.attrs?.role === 'treeitem').map((n) => n.attrs.tabindex),
    ['0', '-1'],
  );
  assert.deepEqual(model.tree.nodes.map((n) => n.tabIndex), [0, -1]);
});

test('every built node and attribute stays in the closed sets and text is never markup', () => {
  const model = planModel({ data: { steps: [{ path: 'a', kind: 'do' }] } });
  const tree = buildRenderTree(model, {});
  walk(tree, (node) => {
    assert.ok(RENDER_NODE_KINDS.includes(node.kind));
    if (node.kind === 'element') {
      assert.ok(RENDER_TAGS.includes(node.tag), `tag ${node.tag}`);
      for (const key of Object.keys(node.attrs)) assert.ok(RENDER_ATTRS.includes(key), `attr ${key}`);
    } else {
      assert.equal(typeof node.text, 'string');
    }
  });
  // Missing catalog entries fall back to the derived key, never to invented copy.
  assert.equal(tree.attrs['aria-label'], 'view.agent.plan.title');
  assert.deepEqual(find(tree, (n) => n.tag === 'h1').children, [{ kind: 'text', text: 'view.agent.plan.title' }]);
  // Markup in a label stays a text node.
  const hostile = buildRenderTree(model, { 'view.agent.plan.title': '<img src=x onerror=alert(1)>' });
  assert.deepEqual(find(hostile, (n) => n.tag === 'h1').children, [
    { kind: 'text', text: '<img src=x onerror=alert(1)>' },
  ]);
  assert.equal(find(hostile, (n) => n.tag === 'img'), null);
});

test('non-plan views render their data as text-only lists and maps', () => {
  const model = buildViewModel('v-run', {
    kind: 'agent.run',
    lsn: 0,
    data: {
      runId: 'r1',
      ok: true,
      retries: 2,
      note: null,
      steps: ['a', { kind: 'call', count: 0.5 }, []],
      empty: {},
    },
  });
  const tree = buildRenderTree(model, {});
  const dts = findAll(tree, (n) => n.tag === 'dt').map((n) => n.children[0].text);
  assert.deepEqual(dts, ['runId', 'ok', 'retries', 'note', 'steps', 'kind', 'count', 'empty']);
  const textValues = findAll(tree, (n) => n.kind === 'text').map((n) => n.text);
  for (const expected of ['r1', 'true', '2', 'null', 'a', 'call', '0.5']) assert.ok(textValues.includes(expected));
  assert.equal(findAll(tree, (n) => n.tag === 'ol').length, 2);
  assert.equal(findAll(tree, (n) => n.tag === 'dl').length, 3);

  const shared = { a: 1 };
  const dag = buildViewModel('v-dag', { kind: 'agent.run', lsn: 1, data: { first: shared, second: shared } });
  const dagTree = buildRenderTree(dag, {});
  assert.equal(findAll(dagTree, (n) => n.tag === 'dt').filter((n) => n.children[0].text === 'a').length, 2);
});

test('a shared reference is not a cycle, but a cycle, depth overrun and bad data are refused', () => {
  let deep = { leaf: 1 };
  for (let i = 0; i < MAX_DATA_DEPTH - 1; i += 1) deep = { next: deep };
  const atLimitModel = { ...buildViewModel('v-deep', { kind: 'agent.run', lsn: 1, data: deep }), data: deep };
  assert.equal(buildRenderTree(atLimitModel).kind, 'element');
  const tooDeep = { next: deep };
  v(() => buildRenderTree({ ...atLimitModel, data: tooDeep }));

  const cyclic = { a: 1 };
  cyclic.self = cyclic;
  v(() => buildRenderTree({ ...atLimitModel, data: cyclic }));
  v(() => buildRenderTree({ ...atLimitModel, data: Number.NaN }));
  v(() => buildRenderTree({ ...atLimitModel, data: Number.POSITIVE_INFINITY }));
  v(() => buildRenderTree({ ...atLimitModel, data: undefined }));
  v(() => buildRenderTree({ ...atLimitModel, data: () => 1 }));
  v(() => buildRenderTree({ ...atLimitModel, data: new Date(0) }));
  v(() => buildRenderTree({ ...atLimitModel, data: BigInt(1) }));
  const bare = Object.create(null);
  bare.x = 1;
  const bareTree = buildRenderTree({ ...atLimitModel, data: bare });
  assert.equal(find(bareTree, (n) => n.tag === 'dt').children[0].text, 'x');
});

test('malformed models, regions, trees, actions and catalogs are refused with E_PLAYGROUND_VIEW', () => {
  const model = planModel();
  v(() => buildRenderTree(null));
  v(() => buildRenderTree({ ...model, viewId: '' }));
  v(() => buildRenderTree({ ...model, titleKey: '' }));
  v(() => buildRenderTree({ ...model, kind: '' }));
  v(() => buildRenderTree({ ...model, locale: '' }));
  v(() => buildRenderTree({ ...model, direction: 'up' }));
  v(() => buildRenderTree({ ...model, lsn: -1 }));
  v(() => buildRenderTree({ ...model, regions: 'x' }));
  v(() => buildRenderTree(model, []));
  v(() => buildRenderTree(model, { 'view.agent.plan.title': '' }));
  v(() => buildRenderTree(model, { 'view.agent.plan.title': 3 }));
  v(() => buildRenderTree(model, labels, { focusId: '' }));

  v(() => buildRenderTree({ ...model, regions: [null] }));
  v(() => buildRenderTree({ ...model, regions: [{ id: 'body', labelKey: 'k', role: 'region' }, { id: '', labelKey: 'k', role: 'region' }] }));
  v(() => buildRenderTree({ ...model, regions: [{ id: 'body', labelKey: 'k', role: 'unknown' }] }));

  v(() => buildRenderTree({ ...model, tree: 'x' }));
  v(() => buildRenderTree({ ...model, tree: { nodes: [null] } }));
  v(() => buildRenderTree({ ...model, tree: { nodes: [{ id: '', labelKey: 'k', level: 1, posInSet: 1, setSize: 1 }] } }));
  v(() => buildRenderTree({ ...model, tree: { nodes: [{ id: 'a', labelKey: '', level: 1, posInSet: 1, setSize: 1 }] } }));
  v(() => buildRenderTree({ ...model, tree: { nodes: [{ id: 'a', labelKey: 'k', level: 0, posInSet: 1, setSize: 1 }] } }));
  v(() => buildRenderTree({ ...model, tree: { nodes: [{ id: 'a', labelKey: 'k', level: 1, posInSet: 1.5, setSize: 1 }] } }));
  v(() => buildRenderTree({ ...model, tree: { nodes: [{ id: 'a', labelKey: 'k', level: 1, posInSet: 1, setSize: 0 }] } }));
  v(() => buildRenderTree({
    ...model,
    tree: { nodes: [
      { id: 'a', labelKey: 'k', level: 1, posInSet: 1, setSize: 1, tabIndex: 0 },
      { id: 'a', labelKey: 'k', level: 1, posInSet: 1, setSize: 1, tabIndex: -1 },
    ] },
  }));
  // No node carries tabindex 0: the first node becomes the roving default.
  const noDefault = buildRenderTree({
    ...model,
    tree: { nodes: [{ id: 'only', labelKey: 'k', level: 1, posInSet: 1, setSize: 1, tabIndex: -1 }] },
  });
  assert.equal(find(noDefault, (n) => n.attrs?.role === 'treeitem').attrs.tabindex, '0');
  // An empty tree renders an empty list and has no focus target.
  const emptyTree = buildRenderTree({ ...model, tree: { nodes: [] } });
  assert.equal(find(emptyTree, (n) => n.attrs?.role === 'tree').children.length, 0);

  v(() => buildRenderTree({ ...model, regions: [{ id: 'actions', labelKey: 'k', role: 'toolbar', actions: 'x' }] }));
  v(() => buildRenderTree({ ...model, regions: [{ id: 'actions', labelKey: 'k', role: 'toolbar', actions: [null] }] }));
  v(() => buildRenderTree({
    ...model,
    regions: [{ id: 'actions', labelKey: 'k', role: 'toolbar', actions: [{ id: 'a', labelKey: 'k', requires: '' }] }],
  }));
  v(() => buildRenderTree({ ...model, regions: [{ id: 'redaction', labelKey: 'k', role: 'note' }] }));
  v(() => buildRenderTree({ ...model, regions: [{ id: 'redaction', labelKey: 'k', role: 'note', params: { fields: [1] } }] }));

  // A region with role region that is not the body renders no children.
  const extraRegion = buildRenderTree({
    ...model,
    regions: [{ id: 'side', labelKey: 'k', role: 'region' }],
  });
  assert.deepEqual(extraRegion.children[1].children, []);
  // A toolbar action without `requires` omits the attribute; null options fall back to defaults.
  const plain = buildRenderTree({
    ...model,
    tree: null,
    data: { x: 1 },
    regions: [{ id: 'actions', labelKey: 'k', role: 'toolbar', actions: [{ id: 'a', labelKey: 'k' }] }],
  }, {}, null);
  assert.deepEqual(find(plain, (n) => n.tag === 'button').attrs, { type: 'button', 'data-action-id': 'a' });
});

test('moveTreeFocus follows the WAI-ARIA tree movement keys without mutating the model', () => {
  assert.deepEqual([...TREE_KEYS], ['ArrowDown', 'ArrowUp', 'Home', 'End']);
  const model = planModel();
  assert.equal(moveTreeFocus(model, 'ArrowDown', 'do.0'), 'do.0/do.1');
  assert.equal(moveTreeFocus(model, 'ArrowDown', 'do.0/do.1'), 'do.0/do.1');
  assert.equal(moveTreeFocus(model, 'ArrowUp', 'do.0/do.1'), 'do.0');
  assert.equal(moveTreeFocus(model, 'ArrowUp', 'do.0'), 'do.0');
  assert.equal(moveTreeFocus(model, 'Home', 'do.0/do.1'), 'do.0');
  assert.equal(moveTreeFocus(model, 'End', 'do.0'), 'do.0/do.1');
  assert.equal(moveTreeFocus(model, 'ArrowDown', null), 'do.0/do.1');
  assert.equal(moveTreeFocus(model, 'ArrowUp', 'unknown'), 'do.0');
  assert.equal(moveTreeFocus(model, 'Enter', 'do.0'), null);
  assert.equal(moveTreeFocus(model, 'ArrowDown'), 'do.0/do.1');
  assert.equal(moveTreeFocus(buildViewModel('v-run', { kind: 'agent.run', lsn: 0, data: {} }), 'ArrowDown', 'x'), null);
  assert.equal(moveTreeFocus({ tree: null }, 'ArrowDown'), null);
  assert.equal(moveTreeFocus({ tree: { nodes: [] } }, 'Home'), null);
  assert.equal(moveTreeFocus(null, 'Home'), null);
  assert.equal(moveTreeFocus('x', 'Home'), null);
  assert.deepEqual(model.tree.nodes.map((n) => n.tabIndex), [0, -1]);
});
