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
  visibleTreeNodes,
  moveTreeFocus,
  typeAheadTreeFocus,
  buildViewModel,
} from '../dist/index.js';
import type { RenderElement, RenderNode, RenderText, ViewModel } from '../dist/index.js';

const bad = (value: unknown): never => value as never;

const code = (expected: unknown) => (error: unknown): boolean => {
  const err = error as { code?: unknown; message?: unknown } | null | undefined;
  assert.equal(err?.code, expected, `expected ${String(expected)}, got ${String(err?.code)}: ${String(err?.message)}`);
  return true;
};
const v = (fn: () => unknown) => assert.throws(fn, code(PLAYGROUND_ERRORS.VIEW));

const isElement = (node: RenderNode): node is RenderElement => node.kind === 'element';
const el = (node: RenderNode | null | undefined): RenderElement => node as RenderElement;
const txt = (node: RenderNode | undefined): string => (node as RenderText).text;

const planModel = (extra: Record<string, unknown> = {}): ViewModel => buildViewModel('v-plan', {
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

const labels: Record<string, string> = {
  'view.agent.plan.title': 'Plan',
  'view.agent.plan.body': 'Structure',
  'view.actions': 'Actions',
  'view.redaction': 'Redacted fields',
  'plan.do.label': 'Do',
  'plan.call.label': 'Call',
  'action.run.label': 'Run',
  'action.export.label': 'Export',
};

function walk(node: RenderNode, visit: (node: RenderNode) => void): void {
  visit(node);
  if (node.kind === 'element') for (const child of node.children) walk(child, visit);
}

function find(node: RenderNode, predicate: (candidate: RenderNode) => boolean): RenderNode | null {
  let found: RenderNode | null = null;
  walk(node, (candidate) => {
    if (found === null && predicate(candidate)) found = candidate;
  });
  return found;
}

const findAll = (node: RenderNode, predicate: (candidate: RenderNode) => boolean): RenderNode[] => {
  const out: RenderNode[] = [];
  walk(node, (candidate) => { if (predicate(candidate)) out.push(candidate); });
  return out;
};

const findEl = (node: RenderNode, predicate: (candidate: RenderElement) => boolean): RenderElement =>
  el(find(node, (candidate) => isElement(candidate) && predicate(candidate)));
const findAllEl = (node: RenderNode, predicate: (candidate: RenderElement) => boolean): RenderElement[] =>
  findAll(node, (candidate) => isElement(candidate) && predicate(candidate)).map(el);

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

  const heading = findEl(tree, (n) => n.tag === 'h1');
  assert.deepEqual(heading.children, [{ kind: 'text', text: 'Plan' }]);

  const regionIds = findAllEl(tree, (n) => n.attrs['data-region-id'] !== undefined).map((n) => n.attrs['data-region-id']);
  assert.deepEqual(regionIds, ['body', 'actions', 'redaction']);
  assert.equal(findEl(tree, (n) => n.attrs['data-region-id'] === 'body').attrs['aria-label'], 'Structure');
  assert.equal(findEl(tree, (n) => n.attrs['data-region-id'] === 'actions').attrs.role, 'toolbar');
  assert.equal(findEl(tree, (n) => n.attrs['data-region-id'] === 'redaction').attrs.role, 'note');
  assert.deepEqual(
    findEl(tree, (n) => n.tag === 'p').children,
    [{ kind: 'text', text: 'token, secret' }],
  );

  const treeEl = findEl(tree, (n) => n.attrs.role === 'tree');
  assert.deepEqual(treeEl.attrs, { role: 'tree', 'aria-label': 'Structure' });
  const items = findAllEl(tree, (n) => n.attrs.role === 'treeitem');
  assert.equal(items.length, 2);
  assert.deepEqual(items[0]!.attrs, {
    role: 'treeitem',
    'aria-level': '1',
    'aria-posinset': '1',
    'aria-setsize': '1',
    'aria-label': 'Do',
    'aria-expanded': 'true',
    tabindex: '0',
    'data-step-id': 'do.0',
  });
  assert.equal(el(items[0]!.children[0]).tag, 'span');
  assert.deepEqual(el(items[0]!.children[0]).children, [{ kind: 'text', text: 'Do' }]);
  // The tree is flat: both visible items are direct children of the tree list
  // and hierarchy is carried by aria-level, so a parent's visible text is its
  // own label and never its descendants'.
  assert.deepEqual(items[0]!.children.length, 1);
  assert.deepEqual(treeEl.children, items);
  assert.deepEqual(items[1]!.attrs, {
    role: 'treeitem',
    'aria-level': '2',
    'aria-posinset': '1',
    'aria-setsize': '1',
    'aria-label': 'Call',
    tabindex: '-1',
    'data-step-id': 'do.0/do.1',
  });
  assert.equal(items[1]!.children.length, 1);
  assert.deepEqual(el(items[1]!.children[0]).children, [{ kind: 'text', text: 'Call' }]);
  // A leaf has no aria-expanded; no node nests a group list.
  assert.equal('aria-expanded' in items[1]!.attrs, false);
  assert.equal(find(tree, (n) => isElement(n) && n.attrs.role === 'group'), null);
  // A reversed input still renders parent before child in the flat list.
  const reversed = buildViewModel('v-rev', {
    kind: 'agent.plan',
    lsn: 1,
    data: { steps: [{ path: 'p/c', kind: 'call' }, { path: 'p', kind: 'do' }] },
  });
  assert.deepEqual(
    findAllEl(buildRenderTree(reversed, labels), (n) => n.attrs.role === 'treeitem').map((n) => n.attrs['data-step-id']),
    ['p', 'p/c'],
  );

  const buttons = findAllEl(tree, (n) => n.tag === 'button');
  assert.deepEqual(buttons.map((b) => b.attrs), [
    { type: 'button', 'data-action-id': 'run', 'data-requires': 'run.write' },
    { type: 'button', 'data-action-id': 'export' },
  ]);
  assert.deepEqual(buttons.map((b) => txt(el(b).children[0])), ['Run', 'Export']);

  // focusId moves the roving tabindex without mutating the model.
  const moved = buildRenderTree(model, labels, { focusId: 'do.0/do.1' });
  const movedItems = findAllEl(moved, (n) => n.attrs.role === 'treeitem');
  assert.deepEqual(movedItems.map((n) => n.attrs.tabindex), ['-1', '0']);
  const unknownFocus = buildRenderTree(model, labels, { focusId: 'nope' });
  assert.deepEqual(
    findAllEl(unknownFocus, (n) => n.attrs.role === 'treeitem').map((n) => n.attrs.tabindex),
    ['0', '-1'],
  );
  assert.deepEqual(model.tree!.nodes.map((n) => n.tabIndex), [0, -1]);
});

test('every built node and attribute stays in the closed sets and text is never markup', () => {
  const model = planModel({ data: { steps: [{ path: 'a', kind: 'do' }] } });
  const tree = buildRenderTree(model, {});
  walk(tree, (node) => {
    assert.ok((RENDER_NODE_KINDS as readonly string[]).includes(node.kind));
    if (node.kind === 'element') {
      assert.ok((RENDER_TAGS as readonly string[]).includes(node.tag), `tag ${node.tag}`);
      for (const key of Object.keys(node.attrs)) assert.ok((RENDER_ATTRS as readonly string[]).includes(key), `attr ${key}`);
    } else {
      assert.equal(typeof node.text, 'string');
    }
  });
  // Missing catalog entries fall back to the derived key, never to invented copy.
  assert.equal(tree.attrs['aria-label'], 'view.agent.plan.title');
  assert.deepEqual(findEl(tree, (n) => n.tag === 'h1').children, [{ kind: 'text', text: 'view.agent.plan.title' }]);
  // Markup in a label stays a text node.
  const hostile = buildRenderTree(model, { 'view.agent.plan.title': '<img src=x onerror=alert(1)>' });
  assert.deepEqual(findEl(hostile, (n) => n.tag === 'h1').children, [
    { kind: 'text', text: '<img src=x onerror=alert(1)>' },
  ]);
  assert.equal(find(hostile, (n) => n.kind === 'element' && n.tag === 'img'), null);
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
  const dts = findAllEl(tree, (n) => n.tag === 'dt').map((n) => txt(el(n).children[0]));
  assert.deepEqual(dts, ['runId', 'ok', 'retries', 'note', 'steps', 'kind', 'count', 'empty']);
  const textValues = findAll(tree, (n) => n.kind === 'text')
    .filter((n): n is RenderText => n.kind === 'text')
    .map((n) => n.text);
  for (const expected of ['r1', 'true', '2', 'null', 'a', 'call', '0.5']) assert.ok(textValues.includes(expected));
  assert.equal(findAllEl(tree, (n) => n.tag === 'ol').length, 2);
  assert.equal(findAllEl(tree, (n) => n.tag === 'dl').length, 3);

  const shared = { a: 1 };
  const dag = buildViewModel('v-dag', { kind: 'agent.run', lsn: 1, data: { first: shared, second: shared } });
  const dagTree = buildRenderTree(dag, {});
  assert.equal(findAllEl(dagTree, (n) => n.tag === 'dt').filter((n) => txt(n.children[0]) === 'a').length, 2);
});

test('skill.candidate renders pointer-addressable step lines and links open step threads', () => {
  const model = buildViewModel('cand-1', {
    kind: 'skill.candidate',
    lsn: 3,
    data: {
      name: 'refund.policy',
      steps: [
        { op: 'fetch', tool: 'orders.get' },
        { op: 'verify', guard: 'amount <= limit' },
      ],
      review: {
        reviewId: 'rev-skill',
        revision: 'r1',
        digest: 'd-1',
        status: 'open',
        files: [],
        threads: [
          {
            id: 'th-1',
            status: 'open',
            anchor: { file: 'skill.steps', line: 2, quote: '{"guard":"amount <= limit","op":"verify"}' },
            replies: [{ author: 'bob', body: 'tighten the guard' }],
          },
          {
            id: 'th-2',
            status: 'closed',
            anchor: { file: 'skill.steps', line: 1, quote: '{"op":"fetch","tool":"orders.get"}' },
            replies: [{ author: 'bob', body: 'done' }],
          },
        ],
      },
    },
  });
  const catalog = {
    'view.skill.candidate.title': 'Skill candidate',
    'view.skill.candidate.body': 'Candidate steps',
    'candidate.table': 'Candidate steps table',
    'candidate.column.line': 'Line',
    'candidate.column.pointer': 'Pointer',
    'candidate.column.step': 'Step',
    'candidate.column.threads': 'Open threads',
    'review.column.comment': 'Comment',
    'review.comment': 'Comment on',
    'review.thread.comment': 'New thread on',
    'review.thread.send': 'Add comment',
    'review.pending.add': 'Add to pending review',
    'review.thread.cancel': 'Cancel',
    'review.note': 'Decision note',
  };
  const tree = buildRenderTree(model, catalog);
  const table = findEl(tree, (n) => n.tag === 'table' && n.attrs['aria-label'] === 'Candidate steps table');
  assert.ok(table);
  assert.deepEqual(
    findAllEl(table, (n) => n.tag === 'th').map((n) => txt(el(n).children[0])),
    ['Line', 'Pointer', 'Step', 'Open threads', 'Comment'],
  );
  const rows = findAllEl(table, (n) => n.attrs['data-candidate-step'] !== undefined);
  assert.equal(rows.length, 2);
  // The candidate table lives once inside the review panel and is not echoed
  // a second time as generic view data.
  assert.equal(findAllEl(tree, (n) => n.attrs['data-candidate-step'] !== undefined).length, 2);
  assert.deepEqual(rows[0]!.attrs, {
    'data-candidate-step': '/steps/0',
    'data-candidate-line': '1',
    'data-candidate-threads': '0',
  });
  assert.deepEqual(rows[1]!.attrs, {
    'data-candidate-step': '/steps/1',
    'data-candidate-line': '2',
    'data-candidate-threads': '1',
  });
  assert.deepEqual(rows[0]!.children.slice(0, 4).map((cell) => txt(el(el(cell).children[0]))), [
    '1', '/steps/0', '{"op":"fetch","tool":"orders.get"}', '0',
  ]);
  assert.deepEqual(rows[1]!.children.slice(0, 4).map((cell) => txt(el(el(cell).children[0]))), [
    '2', '/steps/1', '{"guard":"amount <= limit","op":"verify"}', '1',
  ]);
  const comments = findAllEl(table, (n) => n.tag === 'button' && n.attrs['data-review-comment'] !== undefined);
  assert.equal(comments.length, 2);
  assert.deepEqual(comments[0]!.attrs, {
    type: 'button',
    'data-review-comment': '1',
    'data-review-comment-file': 'skill.steps',
    'aria-label': 'Comment on skill.steps:1',
  });
  assert.equal(comments[1]!.attrs['data-review-comment'], '2');
  // Step lines are structured table data, not echoed again as generic data;
  // remaining metadata and the review surface still render.
  assert.equal(findEl(tree, (n) => n.tag === 'dd' && txt(el(n).children[0]) === 'refund.policy') !== null, true);
  assert.equal(findAllEl(tree, (n) => n.tag === 'dt').some((n) => txt(el(n).children[0]) === 'steps'), false);
  assert.ok(find(tree, (n) => isElement(n) && n.attrs['data-review-panel'] === 'rev-skill'));

  // An open inline composer attaches below the matching candidate step with
  // the shared review controls.
  const composing = buildRenderTree(model, catalog, {
    review: { composer: { file: 'skill.steps', line: 2, draft: 'why?' } },
  });
  const composer = findEl(composing, (n) => n.attrs['data-review-composer'] === 'skill.steps:2');
  assert.deepEqual(composer.attrs, { 'data-review-composer': 'skill.steps:2' });
  const composerCell = el(composer.children[0]);
  assert.equal(composerCell.attrs.colspan, '5');
  const threadDraft = findEl(composer, (n) => n.tag === 'textarea');
  assert.deepEqual(threadDraft.attrs, {
    'data-review-thread-draft': '',
    'aria-label': 'New thread on skill.steps:2',
  });
  assert.deepEqual(threadDraft.children, [{ kind: 'text', text: 'why?' }]);
  const send = findEl(composer, (n) => n.attrs['data-review-thread-send'] !== undefined);
  assert.deepEqual(send.attrs, { type: 'button', 'data-review-thread-send': '' });
  assert.equal((send.attrs as Record<string, string | undefined>).disabled, undefined);
  const pendingAdd = findEl(composer, (n) => n.attrs['data-review-pending-add'] !== undefined);
  assert.equal((pendingAdd.attrs as Record<string, string | undefined>).disabled, undefined);

  // The decision note is rendered beside the decision buttons; with a blank
  // note the non-approval decisions stay disabled.
  const note = findEl(tree, (n) => n.attrs['data-review-note'] !== undefined);
  assert.equal(note.tag, 'textarea');
  assert.deepEqual(note.attrs, { 'data-review-note': '', 'aria-label': 'Decision note' });
  assert.deepEqual(note.children, [{ kind: 'text', text: '' }]);
  assert.equal(
    (findEl(tree, (n) => n.attrs['data-review-decide'] === 'request-changes').attrs as Record<string, string | undefined>).disabled,
    '',
  );

  // A closed agent session disables every candidate comment control while
  // the composer text stays editable so the draft is not lost.
  const endedModel = buildViewModel('cand-ended', {
    kind: 'skill.candidate',
    lsn: 5,
    data: {
      steps: [{ op: 'fetch' }],
      review: {
        reviewId: 'rev-ended', revision: 'r1', digest: 'd-1', status: 'open', agentAlive: false,
        files: [], threads: [],
      },
    },
  });
  const ended = buildRenderTree(endedModel, catalog, {
    review: { composer: { file: 'skill.steps', line: 1, draft: 'kept' } },
  });
  const endedTable = findEl(ended, (n) => n.tag === 'table' && n.attrs['aria-label'] === 'Candidate steps table');
  const endedComment = findEl(endedTable, (n) => n.attrs['data-review-comment'] !== undefined);
  assert.equal(endedComment.attrs.disabled, '');
  const endedSend = findEl(endedTable, (n) => n.attrs['data-review-thread-send'] !== undefined);
  assert.equal(endedSend.attrs.disabled, '');
  const endedDraft = findEl(endedTable, (n) => n.tag === 'textarea');
  assert.equal((endedDraft.attrs as Record<string, string | undefined>).disabled, undefined);

  // A candidate without a review still renders its table (open count 0).
  const bare = buildViewModel('cand-2', {
    kind: 'skill.candidate', lsn: 4, data: { steps: [{ op: 'fetch' }] },
  });
  const bareTree = buildRenderTree(bare, {});
  assert.equal(find(bareTree, (n) => isElement(n) && n.attrs['aria-label'] === 'candidate.table') !== null, true);
  assert.equal(findEl(bareTree, (n) => n.attrs['data-candidate-step'] !== undefined).attrs['data-candidate-threads'], '0');
  assert.equal(find(bareTree, (n) => n.kind === 'element' && n.tag === 'dl'), null);
  assert.equal(findAllEl(bareTree, (n) => n.tag === 'th').length, 4);

  // A malformed candidate model is refused with a named Playground error.
  v(() => buildRenderTree(bad({ ...model, candidate: 'x' })));
  v(() => buildRenderTree(bad({ ...model, candidate: { file: 'other', lines: [], count: 0 } })));
  v(() => buildRenderTree(bad({ ...model, candidate: { file: 'skill.steps', lines: [], count: 0 } })));
  v(() => buildRenderTree(bad({ ...model, candidate: { file: 'skill.steps', lines: [], count: 1 } })));
  v(() => buildRenderTree(bad({ ...model, candidate: {
    file: 'skill.steps', count: 1, lines: [{ pointer: '/steps/1', line: 1, content: '{}' }],
  } })));
  v(() => buildRenderTree(bad({ ...model, candidate: {
    file: 'skill.steps', count: 1, lines: [{ pointer: '/steps/0', line: 2, content: '{}' }],
  } })));
  v(() => buildRenderTree(bad({ ...model, candidate: {
    file: 'skill.steps', count: 1, lines: [{ pointer: '/steps/0', line: 1, content: 5 }],
  } })));
  v(() => buildRenderTree(model, { ...catalog, 'candidate.table': '' }));
});

test('a shared reference is not a cycle, but a cycle, depth overrun and bad data are refused', () => {
  let deep: unknown = { leaf: 1 };
  for (let i = 0; i < MAX_DATA_DEPTH - 1; i += 1) deep = { next: deep };
  const atLimitModel: ViewModel = { ...buildViewModel('v-deep', { kind: 'agent.run', lsn: 1, data: deep }), data: deep };
  assert.equal(buildRenderTree(atLimitModel).kind, 'element');
  const tooDeep = { next: deep };
  v(() => buildRenderTree(bad({ ...atLimitModel, data: tooDeep })));

  const cyclic: Record<string, unknown> = { a: 1 };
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
  assert.equal(txt(el(findEl(bareTree, (n) => n.tag === 'dt').children[0])), 'x');
});

test('malformed models, regions, trees, actions and catalogs are refused with E_PLAYGROUND_VIEW', () => {
  const model = planModel();
  v(() => buildRenderTree(bad(null)));
  v(() => buildRenderTree(bad({ ...model, viewId: '' })));
  v(() => buildRenderTree(bad({ ...model, titleKey: '' })));
  v(() => buildRenderTree(bad({ ...model, kind: '' })));
  v(() => buildRenderTree(bad({ ...model, locale: '' })));
  v(() => buildRenderTree(bad({ ...model, direction: 'up' })));
  v(() => buildRenderTree(bad({ ...model, lsn: -1 })));
  v(() => buildRenderTree(bad({ ...model, regions: 'x' })));
  v(() => buildRenderTree(model, bad([])));
  v(() => buildRenderTree(model, bad({ 'view.agent.plan.title': '' })));
  v(() => buildRenderTree(model, bad({ 'view.agent.plan.title': 3 })));
  v(() => buildRenderTree(model, labels, bad({ focusId: '' })));

  v(() => buildRenderTree(bad({ ...model, regions: [null] })));
  v(() => buildRenderTree(bad({ ...model, regions: [{ id: 'body', labelKey: 'k', role: 'region' }, { id: '', labelKey: 'k', role: 'region' }] })));
  v(() => buildRenderTree(bad({ ...model, regions: [{ id: 'body', labelKey: 'k', role: 'unknown' }] })));

  v(() => buildRenderTree(bad({ ...model, tree: 'x' })));
  v(() => buildRenderTree(bad({ ...model, tree: { nodes: [null] } })));
  v(() => buildRenderTree(bad({ ...model, tree: { nodes: [{ id: '', labelKey: 'k', level: 1, posInSet: 1, setSize: 1 }] } })));
  v(() => buildRenderTree(bad({ ...model, tree: { nodes: [{ id: 'a', labelKey: '', level: 1, posInSet: 1, setSize: 1 }] } })));
  v(() => buildRenderTree(bad({ ...model, tree: { nodes: [{ id: 'a', labelKey: 'k', level: 0, posInSet: 1, setSize: 1 }] } })));
  v(() => buildRenderTree(bad({ ...model, tree: { nodes: [{ id: 'a', labelKey: 'k', level: 1, posInSet: 1.5, setSize: 1 }] } })));
  v(() => buildRenderTree(bad({ ...model, tree: { nodes: [{ id: 'a', labelKey: 'k', level: 1, posInSet: 1, setSize: 0 }] } })));
  v(() => buildRenderTree(bad({
    ...model,
    tree: { nodes: [
      { id: 'a', labelKey: 'k', level: 1, posInSet: 1, setSize: 1, tabIndex: 0 },
      { id: 'a', labelKey: 'k', level: 1, posInSet: 1, setSize: 1, tabIndex: -1 },
    ] },
  })));
  // No node carries tabindex 0: the first node becomes the roving default.
  const noDefault = buildRenderTree(bad({
    ...model,
    tree: { nodes: [{ id: 'only', labelKey: 'k', level: 1, posInSet: 1, setSize: 1, tabIndex: -1 }] },
  }));
  assert.equal(findEl(noDefault, (n) => n.attrs.role === 'treeitem').attrs.tabindex, '0');
  // An empty tree renders an empty list and has no focus target.
  const emptyTree = buildRenderTree(bad({ ...model, tree: { nodes: [] } }));
  assert.equal(findEl(emptyTree, (n) => n.attrs.role === 'tree').children.length, 0);

  v(() => buildRenderTree(bad({ ...model, regions: [{ id: 'actions', labelKey: 'k', role: 'toolbar', actions: 'x' }] })));
  v(() => buildRenderTree(bad({ ...model, regions: [{ id: 'actions', labelKey: 'k', role: 'toolbar', actions: [null] }] })));
  v(() => buildRenderTree(bad({
    ...model,
    regions: [{ id: 'actions', labelKey: 'k', role: 'toolbar', actions: [{ id: 'a', labelKey: 'k', requires: '' }] }],
  })));
  v(() => buildRenderTree(bad({ ...model, regions: [{ id: 'redaction', labelKey: 'k', role: 'note' }] })));
  v(() => buildRenderTree(bad({ ...model, regions: [{ id: 'redaction', labelKey: 'k', role: 'note', params: { fields: [1] } }] })));

  // A region with role region that is not the body renders no children.
  const extraRegion = buildRenderTree(bad({
    ...model,
    regions: [{ id: 'side', labelKey: 'k', role: 'region' }],
  }));
  assert.deepEqual(el(extraRegion.children[1]).children, []);
  // A toolbar action without `requires` omits the attribute; null options fall back to defaults.
  const plain = buildRenderTree(bad({
    ...model,
    tree: null,
    data: { x: 1 },
    regions: [{ id: 'actions', labelKey: 'k', role: 'toolbar', actions: [{ id: 'a', labelKey: 'k' }] }],
  }), {}, null);
  assert.deepEqual(findEl(plain, (n) => n.tag === 'button').attrs, { type: 'button', 'data-action-id': 'a' });
});

test('collapsed branches omit their group and keep the focused ancestor reachable', () => {
  const model = planModel();
  const collapsed = buildRenderTree(model, labels, { collapsed: ['do.0'] });
  const items = findAllEl(collapsed, (n) => n.attrs.role === 'treeitem');
  assert.deepEqual(items.map((n) => n.attrs['data-step-id']), ['do.0']);
  assert.equal(items[0]!.attrs['aria-expanded'], 'false');
  assert.equal(find(collapsed, (n) => isElement(n) && n.attrs.role === 'group'), null);
  assert.equal(items[0]!.children.length, 1);

  // A focus target inside a closed branch falls back to a visible node.
  const hiddenFocus = buildRenderTree(model, labels, { collapsed: ['do.0'], focusId: 'do.0/do.1' });
  assert.deepEqual(
    findAllEl(hiddenFocus, (n) => n.attrs.role === 'treeitem').map((n) => n.attrs.tabindex),
    ['0'],
  );
  // Unknown collapsed ids and a leaf id are harmless; omitted/null means fully open.
  const inert = buildRenderTree(model, labels, { collapsed: ['nope', 'do.0/do.1'] });
  assert.equal(findAllEl(inert, (n) => n.attrs.role === 'treeitem').length, 2);
  assert.equal(findAllEl(buildRenderTree(model, labels, null), (n) => n.attrs.role === 'treeitem').length, 2);
  assert.equal(findAllEl(buildRenderTree(model, labels, { collapsed: null }), (n) => n.attrs.role === 'treeitem').length, 2);

  v(() => buildRenderTree(model, labels, bad({ collapsed: 'do.0' })));
  v(() => buildRenderTree(model, labels, bad({ collapsed: [''] })));
  v(() => buildRenderTree(model, labels, bad({ collapsed: [1] })));
});

test('tree parent links are validated: dangling, self and cyclic parents are refused', () => {
  const model = planModel();
  const node = (id: string, parentId: unknown) => ({ id, labelKey: 'k', level: 1, posInSet: 1, setSize: 1, parentId });
  v(() => buildRenderTree(bad({ ...model, tree: { nodes: [node('a', 'nope')] } })));
  v(() => buildRenderTree(bad({ ...model, tree: { nodes: [node('a', 'a')] } })));
  v(() => buildRenderTree(bad({ ...model, tree: { nodes: [node('a', 'b'), node('b', 'a')] } })));
  v(() => buildRenderTree(bad({ ...model, tree: { nodes: [node('a', '')] } })));
  v(() => buildRenderTree(bad({ ...model, tree: { nodes: [node('a', 7)] } })));
  // Explicit null and an omitted parentId are both roots.
  const roots = buildRenderTree(bad({ ...model, tree: { nodes: [node('a', null), node('b', undefined)] } }));
  assert.deepEqual(
    findAllEl(roots, (n) => n.attrs.role === 'treeitem').map((n) => n.attrs['data-step-id']),
    ['a', 'b'],
  );
});

test('visibleTreeNodes flattens only visible nodes in depth-first order', () => {
  const model = planModel();
  assert.deepEqual(visibleTreeNodes(model).map((n) => n.id), ['do.0', 'do.0/do.1']);
  assert.deepEqual(visibleTreeNodes(model, { collapsed: [] }).map((n) => n.id), ['do.0', 'do.0/do.1']);
  assert.deepEqual(visibleTreeNodes(model, { collapsed: ['do.0'] }).map((n) => n.id), ['do.0']);
  // Collapsing a leaf does not hide anything else.
  assert.deepEqual(visibleTreeNodes(model, { collapsed: ['do.0/do.1'] }).map((n) => n.id), ['do.0', 'do.0/do.1']);
  assert.equal(Object.isFrozen(visibleTreeNodes(model)), true);
  assert.deepEqual(visibleTreeNodes(bad(null)), []);
  assert.deepEqual(visibleTreeNodes(bad({ tree: null })), []);
  assert.deepEqual(visibleTreeNodes(bad({ tree: { nodes: [] } })), []);
  assert.deepEqual(visibleTreeNodes(bad('x')), []);
  v(() => visibleTreeNodes(model, bad({ collapsed: 'x' })));
});

test('moveTreeFocus follows the WAI-ARIA tree keys, collapse state and visible order', () => {
  assert.deepEqual([...TREE_KEYS], ['ArrowDown', 'ArrowUp', 'Home', 'End', 'ArrowLeft', 'ArrowRight']);
  const model = planModel();
  assert.equal(moveTreeFocus(model, 'ArrowDown', 'do.0'), 'do.0/do.1');
  assert.equal(moveTreeFocus(model, 'ArrowDown', 'do.0/do.1'), 'do.0/do.1');
  assert.equal(moveTreeFocus(model, 'ArrowUp', 'do.0/do.1'), 'do.0');
  assert.equal(moveTreeFocus(model, 'ArrowUp', 'do.0'), 'do.0');
  assert.equal(moveTreeFocus(model, 'Home', 'do.0/do.1'), 'do.0');
  assert.equal(moveTreeFocus(model, 'End', 'do.0'), 'do.0/do.1');
  assert.equal(moveTreeFocus(model, 'ArrowRight', 'do.0'), 'do.0/do.1');
  assert.equal(moveTreeFocus(model, 'ArrowRight', 'do.0/do.1'), null);
  assert.equal(moveTreeFocus(model, 'ArrowLeft', 'do.0/do.1'), 'do.0');
  // An open parent must be collapsed by the caller, so the key moves nothing.
  assert.equal(moveTreeFocus(model, 'ArrowLeft', 'do.0'), null);
  // A closed parent expands by the caller; a leaf does nothing on Right.
  assert.equal(moveTreeFocus(model, 'ArrowRight', 'do.0', { collapsed: ['do.0'] }), null);
  assert.equal(moveTreeFocus(model, 'ArrowLeft', 'do.0', { collapsed: ['do.0'] }), null);
  // Hidden children are skipped by movement keys.
  assert.equal(moveTreeFocus(model, 'Home', 'x', { collapsed: ['do.0'] }), 'do.0');
  assert.equal(moveTreeFocus(model, 'End', 'do.0/do.1', { collapsed: ['do.0'] }), 'do.0');
  assert.equal(moveTreeFocus(model, 'ArrowDown', 'do.0', { collapsed: ['do.0'] }), 'do.0');
  // Unknown/null current starts at the first visible node.
  assert.equal(moveTreeFocus(model, 'ArrowDown', null), 'do.0/do.1');
  assert.equal(moveTreeFocus(model, 'ArrowUp', 'unknown'), 'do.0');
  assert.equal(moveTreeFocus(model, 'Home', null), 'do.0');
  assert.equal(moveTreeFocus(model, 'ArrowUp', null), 'do.0');
  assert.equal(moveTreeFocus(model, 'Enter', 'do.0'), null);
  assert.equal(moveTreeFocus(model, 'ArrowDown'), 'do.0/do.1');
  assert.equal(moveTreeFocus(buildViewModel('v-run', { kind: 'agent.run', lsn: 0, data: {} }), 'ArrowDown', 'x'), null);
  assert.equal(moveTreeFocus(bad({ tree: null }), 'ArrowDown'), null);
  assert.equal(moveTreeFocus(bad({ tree: { nodes: [] } }), 'Home'), null);
  assert.equal(moveTreeFocus(bad(null), 'Home'), null);
  assert.equal(moveTreeFocus(bad('x'), 'Home'), null);
  v(() => moveTreeFocus(model, 'Home', null, bad({ collapsed: 'x' })));
  assert.deepEqual(model.tree!.nodes.map((n) => n.tabIndex), [0, -1]);
});

test('typeAheadTreeFocus matches visible labels case-insensitively, wrapping after the current node', () => {
  const model = planModel({ data: {
    steps: [
      { path: 'do.0', kind: 'do' },
      { path: 'do.0/do.1', kind: 'call' },
      { path: 'do.2', kind: 'listen' },
      { path: 'do.3', kind: 'do' },
    ],
  } });
  const catalog = { ...labels, 'plan.listen.label': 'Listen' };
  assert.equal(typeAheadTreeFocus(model, 'c', 'do.0', { labels: catalog }), 'do.0/do.1');
  assert.equal(typeAheadTreeFocus(model, 'L', 'do.0', { labels: catalog }), 'do.2');
  assert.equal(typeAheadTreeFocus(model, 'li', 'do.0', { labels: catalog }), 'do.2');
  assert.equal(typeAheadTreeFocus(model, 'd', 'do.0', { labels: catalog }), 'do.3');
  assert.equal(typeAheadTreeFocus(model, 'D', 'do.3', { labels: catalog }), 'do.0');
  assert.equal(typeAheadTreeFocus(model, 'zz', 'do.0', { labels: catalog }), null);
  // A missing catalog entry matches the derived key, like labelOf does.
  assert.equal(typeAheadTreeFocus(model, 'plan.', 'do.0', { labels: {} }), 'do.0/do.1');
  // A collapsed branch is not searched.
  assert.equal(typeAheadTreeFocus(model, 'c', 'do.0', { labels: catalog, collapsed: ['do.0'] }), null);
  assert.equal(typeAheadTreeFocus(model, 'l', 'do.0', { labels: catalog, collapsed: ['do.0'] }), 'do.2');
  // Unknown current starts at the beginning; a single match returns itself.
  assert.equal(typeAheadTreeFocus(model, 'c', 'unknown', { labels: catalog }), 'do.0/do.1');
  assert.equal(typeAheadTreeFocus(model, 'c', null, { labels: catalog }), 'do.0/do.1');
  assert.equal(typeAheadTreeFocus(model, 'do', 'do.0', { labels: catalog }), 'do.3');
  assert.equal(typeAheadTreeFocus(model, 'c', 'do.0/do.1', { labels: catalog }), 'do.0/do.1');
  assert.equal(typeAheadTreeFocus(planModel(), 'l', 'do.0', { labels: catalog }), null);
  // Default/empty labels fall back to derived keys; an empty tree has no target.
  assert.equal(typeAheadTreeFocus(model, 'plan.', 'do.0'), 'do.0/do.1');
  assert.equal(typeAheadTreeFocus(model, 'plan.c', 'do.0', null), 'do.0/do.1');
  assert.equal(typeAheadTreeFocus(model, 'plan.l', 'do.0', { labels: null }), 'do.2');
  assert.equal(typeAheadTreeFocus(bad({ ...model, tree: { nodes: [] } }), 'c', 'do.0', { labels: catalog }), null);
  // Empty/invalid query or missing tree yields no move.
  assert.equal(typeAheadTreeFocus(model, '', 'do.0', { labels: catalog }), null);
  assert.equal(typeAheadTreeFocus(model, bad(null), 'do.0', { labels: catalog }), null);
  assert.equal(typeAheadTreeFocus(bad(null), 'c', 'do.0', { labels: catalog }), null);
  assert.equal(typeAheadTreeFocus(bad({ tree: null }), 'c', 'do.0', { labels: catalog }), null);
  v(() => typeAheadTreeFocus(model, 'c', 'do.0', bad({ labels: 'x' })));
  v(() => typeAheadTreeFocus(model, 'zz', 'do.0', bad({ labels: { ...catalog, 'plan.do.label': '' } })));
  v(() => typeAheadTreeFocus(model, 'c', 'do.0', bad({ labels: catalog, collapsed: 'x' })));
});

test('candidate data keeps a reserved __proto__ key as own data instead of mutating its prototype', () => {
  const data: unknown = JSON.parse('{"__proto__":{"polluted":true},"kept":"yes","steps":[{"op":"fetch"}]}');
  const model = buildViewModel('cand-reserved', { kind: 'skill.candidate', lsn: 5, data });
  const tree = buildRenderTree(model, {});
  const texts = findAll(tree, (n) => n.kind === 'text')
    .filter((n): n is RenderText => n.kind === 'text')
    .map((n) => n.text);
  assert.ok(texts.includes('__proto__'));
  assert.ok(texts.includes('polluted'));
  assert.ok(texts.includes('yes'));
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});
