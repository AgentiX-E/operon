import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAYGROUND_ERRORS,
  VIEW_KINDS,
  RENDER_TAGS,
  RENDER_ATTRS,
  PANEL_LIMIT,
  PANEL_KEYS,
  PANEL_ORDER,
  buildPanels,
  movePanelFocus,
  buildPanelBar,
} from '../dist/index.js';
import type { PanelView, RenderElement, RenderNode, RenderText } from '../dist/index.js';

const bad = (value: unknown): never => value as never;

const code = (expected: unknown) => (error: unknown): boolean => {
  const err = error as { code?: unknown; message?: unknown } | null | undefined;
  assert.equal(err?.code, expected, `expected ${String(expected)}, got ${String(err?.code)}: ${String(err?.message)}`);
  return true;
};
const invalid = (fn: () => unknown) => assert.throws(fn, code(PLAYGROUND_ERRORS.VIEW));

const view = (viewId: string, kind: string, lsn = 1): PanelView => ({ viewId, kind, lsn });
const element = (node: RenderNode | undefined): RenderElement => node as RenderElement;

test('panel order is a closed permutation of the view kinds, never a second vocabulary', () => {
  assert.equal(PANEL_LIMIT, 4);
  assert.deepEqual([...PANEL_KEYS], ['ArrowRight', 'ArrowLeft', 'Home', 'End']);
  assert.deepEqual([...PANEL_ORDER].sort(), [...VIEW_KINDS].sort());
  assert.equal(new Set(PANEL_ORDER).size, PANEL_ORDER.length);
});

test('buildPanels orders views deterministically regardless of arrival order', () => {
  const views = [
    view('z.plan', 'agent.plan', 2),
    view('a.run', 'agent.run', 1),
    view('b.plan', 'agent.plan', 3),
    view('w.wiki', 'skill.wiki', 4),
  ];
  const layout = buildPanels(views);
  // Kinds follow PANEL_ORDER (plan before run), ties break on viewId ascending.
  assert.deepEqual(layout.panels.map((p) => p.viewId), ['b.plan', 'z.plan', 'a.run', 'w.wiki']);
  assert.equal(layout.activeViewId, 'b.plan');
  assert.deepEqual(layout.overflow, []);
  const shuffled = buildPanels([views[3]!, views[1]!, views[2]!, views[0]!]);
  assert.deepEqual(shuffled, layout);
  assert.equal(Object.isFrozen(layout), true);
  assert.equal(Object.isFrozen(layout.panels), true);
  assert.equal(Object.isFrozen(layout.panels[0]), true);
  assert.equal(Object.isFrozen(layout.overflow), true);
  assert.deepEqual(layout.panels.map((p) => p.tabIndex), [0, -1, -1, -1]);
  assert.deepEqual(layout.panels.map((p) => p.active), [true, false, false, false]);
  assert.deepEqual(layout.panels.map((p) => p.tabId), ['panel-tab-1', 'panel-tab-2', 'panel-tab-3', 'panel-tab-4']);
  assert.deepEqual(layout.panels.map((p) => p.panelId), ['panel-1', 'panel-2', 'panel-3', 'panel-4']);
  assert.equal(layout.panels[0]!.lsn, 3);
  assert.equal(layout.panels[0]!.kind, 'agent.plan');
});

test('an existing active view stays active, a stale one falls back, and empty input is empty', () => {
  const views = [view('a.plan', 'agent.plan'), view('b.run', 'agent.run')];
  const chosen = buildPanels(views, { activeViewId: 'b.run' });
  assert.equal(chosen.activeViewId, 'b.run');
  assert.deepEqual(chosen.panels.map((p) => p.active), [false, true]);
  assert.deepEqual(chosen.panels.map((p) => p.tabIndex), [-1, 0]);
  // Selecting the active view is not reordering: positions stay stable.
  assert.deepEqual(chosen.panels.map((p) => p.viewId), ['a.plan', 'b.run']);

  const stale = buildPanels(views, { activeViewId: 'gone' });
  assert.equal(stale.activeViewId, 'a.plan');
  const empty = buildPanels([], { activeViewId: 'a.plan' });
  assert.deepEqual(empty, { activeViewId: null, panels: [], overflow: [] });
  assert.deepEqual(buildPanels([], null), { activeViewId: null, panels: [], overflow: [] });
});

test('the panel count is bounded and overflow views are reported, not silently dropped', () => {
  const views = [
    view('s1', 'skill.wiki'), view('s2', 'skill.candidate'), view('d1', 'agent.diagnostics'),
    view('p1', 'agent.plan'), view('l1', 'agent.lineage'), view('r1', 'agent.run'),
  ];
  const layout = buildPanels(views);
  assert.equal(layout.panels.length, PANEL_LIMIT);
  assert.deepEqual(layout.panels.map((p) => p.viewId), ['p1', 'r1', 'd1', 'l1']);
  assert.deepEqual(layout.overflow, ['s1', 's2']);
  const narrow = buildPanels(views, { limit: 2, activeViewId: 'l1' });
  assert.deepEqual(narrow.panels.map((p) => p.viewId), ['p1', 'r1']);
  assert.deepEqual(narrow.overflow, ['d1', 'l1', 's1', 's2']);
  // An active view outside the visible bound falls back to the first panel.
  assert.equal(narrow.activeViewId, 'p1');
  const single = buildPanels(views, { limit: 1 });
  assert.deepEqual(single.panels.map((p) => p.viewId), ['p1']);
});

test('malformed views, limits and active ids are refused with E_PLAYGROUND_VIEW', () => {
  invalid(() => buildPanels(bad('x')));
  invalid(() => buildPanels(bad([null])));
  invalid(() => buildPanels(bad([{ viewId: '', kind: 'agent.plan', lsn: 0 }])));
  invalid(() => buildPanels(bad([{ viewId: 'a', kind: 'unknown', lsn: 0 }])));
  invalid(() => buildPanels(bad([{ viewId: 'a', kind: 'agent.plan', lsn: -1 }])));
  invalid(() => buildPanels(bad([{ viewId: 'a', kind: 'agent.plan', lsn: 1.5 }])));
  invalid(() => buildPanels([view('a', 'agent.plan'), view('a', 'agent.run')]));
  invalid(() => buildPanels([], bad({ limit: 0 })));
  invalid(() => buildPanels([], bad({ limit: 1.5 })));
  invalid(() => buildPanels([], bad({ limit: '4' })));
  invalid(() => buildPanels([], bad({ activeViewId: '' })));
  invalid(() => buildPanels([], bad({ activeViewId: 7 })));
});

test('movePanelFocus follows the tablist keys with wrapping and clamping', () => {
  const layout = buildPanels([
    view('p', 'agent.plan'), view('r', 'agent.run'), view('w', 'skill.wiki'),
  ]);
  assert.equal(layout.activeViewId, 'p');
  assert.equal(movePanelFocus(layout, 'ArrowRight'), 'r');
  assert.equal(movePanelFocus({ ...layout, activeViewId: 'r' }, 'ArrowRight'), 'w');
  assert.equal(movePanelFocus({ ...layout, activeViewId: 'w' }, 'ArrowRight'), 'p');
  assert.equal(movePanelFocus(layout, 'ArrowLeft'), 'w');
  assert.equal(movePanelFocus({ ...layout, activeViewId: 'r' }, 'ArrowLeft'), 'p');
  assert.equal(movePanelFocus(layout, 'End'), 'w');
  assert.equal(movePanelFocus(layout, 'Home'), 'p');
  assert.equal(movePanelFocus({ ...layout, activeViewId: 'stale' }, 'ArrowRight'), 'r');
  const only = buildPanels([view('p', 'agent.plan')]);
  assert.equal(movePanelFocus(only, 'ArrowRight'), 'p');
  assert.equal(movePanelFocus(only, 'ArrowLeft'), 'p');
  assert.equal(movePanelFocus(layout, 'Tab'), null);
  assert.equal(movePanelFocus(layout, ''), null);
  assert.equal(movePanelFocus(layout, bad(7)), null);
  assert.equal(movePanelFocus(bad(null), 'Home'), null);
  assert.equal(movePanelFocus(bad({ panels: [] }), 'Home'), null);
  assert.equal(movePanelFocus(bad({ panels: 'x' }), 'Home'), null);
  assert.equal(movePanelFocus(bad({}), 'Home'), null);
  assert.equal(movePanelFocus(bad({ panels: [{ viewId: '' }], activeViewId: null }), 'Home'), null);
});

test('buildPanelBar renders tabs that stay inside the closed node and attribute sets', () => {
  const layout = buildPanels([view('p', 'agent.plan'), view('w', 'skill.wiki')], { activeViewId: 'w' });
  const labels = { 'panel.tablist': 'Views', 'panel.agent.plan.label': 'Plan', 'panel.skill.wiki.label': 'Wiki' };
  const bar = buildPanelBar(layout, labels);
  assert.equal(bar.kind, 'element');
  assert.equal(bar.tag, 'div');
  assert.deepEqual(bar.attrs, { role: 'tablist', 'aria-label': 'Views' });
  assert.equal(Object.isFrozen(bar), true);
  assert.equal(Object.isFrozen(bar.children), true);
  assert.equal(Object.isFrozen(bar.children[0]), true);
  assert.deepEqual(bar.children.map((tab) => element(tab).tag), ['button', 'button']);
  assert.deepEqual(element(bar.children[0]).attrs, {
    type: 'button',
    role: 'tab',
    id: 'panel-tab-1',
    'aria-controls': 'panel-1',
    'aria-selected': 'false',
    tabindex: '-1',
    'data-panel-tab': 'p',
  });
  assert.deepEqual(element(bar.children[1]).attrs, {
    type: 'button',
    role: 'tab',
    id: 'panel-tab-2',
    'aria-controls': 'panel-2',
    'aria-selected': 'true',
    tabindex: '0',
    'data-panel-tab': 'w',
  });
  assert.deepEqual(bar.children.map((tab) => element(tab).children), [
    [{ kind: 'text', text: 'Plan' }],
    [{ kind: 'text', text: 'Wiki' }],
  ]);
  // Every node and attribute of a panel bar stays in the render allowlists.
  const walk = (node: RenderNode): void => {
    if (node.kind === 'element') {
      assert.ok((RENDER_TAGS as readonly string[]).includes(node.tag), `tag ${node.tag}`);
      for (const key of Object.keys(node.attrs)) assert.ok((RENDER_ATTRS as readonly string[]).includes(key), `attr ${key}`);
      for (const child of node.children) walk(child);
    }
  };
  walk(bar);

  // Missing catalog entries fall back to the derived key, never to invented copy.
  const bare = buildPanelBar(layout, {});
  assert.deepEqual(bare.attrs['aria-label'], 'panel.tablist');
  assert.deepEqual(bare.children.map((tab) => (element(tab).children[0] as RenderText).text), ['panel.agent.plan.label', 'panel.skill.wiki.label']);
  // A label with markup stays a text node; an empty bar is still a valid tablist.
  const hostile = buildPanelBar(layout, { 'panel.tablist': '<b>x</b>', 'panel.agent.plan.label': '<img>' });
  assert.deepEqual(hostile.attrs['aria-label'], '<b>x</b>');
  assert.deepEqual(element(hostile.children[0]).children, [{ kind: 'text', text: '<img>' }]);
  const emptyBar = buildPanelBar(buildPanels([]), {});
  assert.equal(emptyBar.children.length, 0);
});

test('buildPanelBar refuses malformed layouts and catalogs', () => {
  const layout = buildPanels([view('p', 'agent.plan')]);
  invalid(() => buildPanelBar(bad(null)));
  invalid(() => buildPanelBar(bad({})));
  invalid(() => buildPanelBar(bad({ panels: 'x' })));
  invalid(() => buildPanelBar(bad({ panels: [null] })));
  invalid(() => buildPanelBar(bad({ panels: [{ viewId: '', kind: 'agent.plan', tabId: 't', panelId: 'p' }] })));
  invalid(() => buildPanelBar(bad({ panels: [{ viewId: 'p', kind: 'unknown', tabId: 't', panelId: 'p' }] })));
  invalid(() => buildPanelBar(bad({ panels: [{ viewId: 'p', kind: 'agent.plan', tabId: '', panelId: 'p' }] })));
  invalid(() => buildPanelBar(bad({ panels: [{ viewId: 'p', kind: 'agent.plan', tabId: 't', panelId: '' }] })));
  invalid(() => buildPanelBar(bad({ panels: [{ viewId: 'p', kind: 'agent.plan', tabId: 't', panelId: 'p', tabIndex: 3 }] })));
  invalid(() => buildPanelBar(bad({ panels: [{ viewId: 'p', kind: 'agent.plan', tabId: 't', panelId: 'p', tabIndex: 0 }] })));
  invalid(() => buildPanelBar(bad({ panels: [{ viewId: 'p', kind: 'agent.plan', tabId: 't', panelId: 'p', tabIndex: 0, active: 'yes' }] })));
  invalid(() => buildPanelBar(layout, bad([])));
  invalid(() => buildPanelBar(layout, { 'panel.tablist': '' }));
  invalid(() => buildPanelBar(layout, bad({ 'panel.agent.plan.label': 5 })));
});
