// Panels: which views the workbench shows, in which order, and which one is open.
//
// A session can project more than one view at a time. The client does not let
// arrival order decide the layout: views are ordered by the closed panel
// precedence (a permutation of the view kinds, never a second vocabulary) and
// then by viewId, so two browsers that saw the same pushes in different orders
// show the same tabs. The active view is selection state only — changing it
// never moves a tab.
//
// The panel count is bounded: a session that keeps pushing views cannot grow
// the page without limit. Views past the bound are reported in `overflow`
// rather than silently dropped.
//
// The tab bar follows the WAI-ARIA Tabs pattern: `role="tablist"` with
// `role="tab"` buttons, `aria-controls` pointing at the panel id, exactly one
// `aria-selected="true"` and one `tabindex="0"` (roving tabindex), and
// ArrowLeft/ArrowRight (wrapping) plus Home/End for keyboard selection.

import { PLAYGROUND_VIEW_KINDS } from '@agentix-e/operon-specs';
import { PLAYGROUND_ERRORS, fail } from './errors.mjs';

export const PANEL_LIMIT = 4;
export const PANEL_KEYS = Object.freeze(['ArrowRight', 'ArrowLeft', 'Home', 'End']);
export const PANEL_ORDER = Object.freeze([
  'agent.plan', 'agent.run', 'agent.diagnostics', 'agent.lineage', 'skill.wiki', 'skill.candidate',
]);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
const kindRank = (kind) => PANEL_ORDER.indexOf(kind);

function labelOf(labels, key) {
  if (!Object.prototype.hasOwnProperty.call(labels, key)) return key;
  const value = labels[key];
  if (!nonEmpty(value)) {
    fail(PLAYGROUND_ERRORS.VIEW, `label ${key} must be a non-empty string in the catalog`, { key });
  }
  return value;
}

function readViews(views) {
  if (!Array.isArray(views)) fail(PLAYGROUND_ERRORS.VIEW, 'panels need an array of views');
  const seen = new Set();
  return views.map((view) => {
    if (!isPlainObject(view) || !nonEmpty(view.viewId) || !PLAYGROUND_VIEW_KINDS.includes(view.kind)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a panel view carries a viewId and a known kind');
    }
    if (!Number.isInteger(view.lsn) || view.lsn < 0) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a panel view carries an lsn >= 0');
    }
    if (seen.has(view.viewId)) fail(PLAYGROUND_ERRORS.VIEW, 'view ids are unique', { viewId: view.viewId });
    seen.add(view.viewId);
    return { viewId: view.viewId, kind: view.kind, lsn: view.lsn };
  });
}

/**
 * The deterministic panel layout for a set of views.
 *
 * `views` are `{viewId, kind, lsn}` entries; `activeViewId` preserves the open
 * panel when it is still visible and falls back to the first panel otherwise.
 */
export function buildPanels(views, options = {}) {
  const { activeViewId = null, limit = PANEL_LIMIT } = options ?? {};
  if (!Number.isInteger(limit) || limit < 1) {
    fail(PLAYGROUND_ERRORS.VIEW, 'the panel limit is a positive integer');
  }
  if (activeViewId !== null && !nonEmpty(activeViewId)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'an active view id is a non-empty string or null');
  }
  // readViews rejects duplicate ids, so viewId is a total tie-break.
  const ordered = readViews(views).sort((a, b) => kindRank(a.kind) - kindRank(b.kind)
    || (a.viewId < b.viewId ? -1 : 1));
  const visible = ordered.slice(0, limit);
  // Only a panel the bar actually shows can be active: a view past the bound
  // has no tab, so the selection falls back instead of pointing at nothing.
  const active = activeViewId !== null && visible.some((view) => view.viewId === activeViewId)
    ? activeViewId
    : (visible[0]?.viewId ?? null);
  const panels = visible.map((view, index) => Object.freeze({
    viewId: view.viewId,
    kind: view.kind,
    lsn: view.lsn,
    tabId: `panel-tab-${index + 1}`,
    panelId: `panel-${index + 1}`,
    active: view.viewId === active,
    tabIndex: view.viewId === active ? 0 : -1,
  }));
  return Object.freeze({
    activeViewId: active,
    panels: Object.freeze(panels),
    overflow: Object.freeze(ordered.slice(limit).map((view) => view.viewId)),
  });
}

/**
 * The WAI-ARIA Tabs movement keys over a panel layout.
 *
 * ArrowLeft/ArrowRight move with wrapping, Home/End go to the first/last
 * panel. Anything else, or a layout without panels, yields null.
 */
export function movePanelFocus(layout, key) {
  if (!PANEL_KEYS.includes(key)) return null;
  if (!isPlainObject(layout) || !Array.isArray(layout.panels) || layout.panels.length === 0) return null;
  const at = layout.panels.findIndex((panel) => panel?.viewId === layout.activeViewId);
  const position = at === -1 ? 0 : at;
  const count = layout.panels.length;
  const next = key === 'Home' ? 0
    : key === 'End' ? count - 1
      : key === 'ArrowRight' ? (position + 1) % count
        : (position + count - 1) % count;
  const target = layout.panels[next];
  return target && nonEmpty(target.viewId) ? target.viewId : null;
}

function assertPanel(panel) {
  if (!isPlainObject(panel) || !nonEmpty(panel.viewId) || !PLAYGROUND_VIEW_KINDS.includes(panel.kind)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a panel bar entry carries a viewId and a known kind');
  }
  if (!nonEmpty(panel.tabId) || !nonEmpty(panel.panelId)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a panel carries a tab id and a panel id');
  }
  if (panel.tabIndex !== 0 && panel.tabIndex !== -1) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a panel tab index is 0 or -1');
  }
  if (panel.active !== true && panel.active !== false) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a panel carries whether it is active');
  }
}

/**
 * Build the data-only tablist for a panel layout. The nodes stay inside the
 * closed render vocabulary (element/text; every attribute is a RENDER_ATTRS
 * entry) so a host mounts the bar with the same tree walker as a view.
 */
export function buildPanelBar(layout, labels = {}) {
  if (!isPlainObject(layout) || !Array.isArray(layout.panels)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a panel bar needs a panel layout');
  }
  if (!isPlainObject(labels)) fail(PLAYGROUND_ERRORS.VIEW, 'a label catalog is an object');
  const tabs = layout.panels.map((panel) => {
    assertPanel(panel);
    return Object.freeze({
      kind: 'element',
      tag: 'button',
      attrs: Object.freeze({
        type: 'button',
        role: 'tab',
        id: panel.tabId,
        'aria-controls': panel.panelId,
        'aria-selected': panel.active ? 'true' : 'false',
        tabindex: panel.tabIndex === 0 ? '0' : '-1',
        'data-panel-tab': panel.viewId,
      }),
      children: Object.freeze([Object.freeze({
        kind: 'text',
        text: labelOf(labels, `panel.${panel.kind}.label`),
      })]),
    });
  });
  return Object.freeze({
    kind: 'element',
    tag: 'div',
    attrs: Object.freeze({ role: 'tablist', 'aria-label': labelOf(labels, 'panel.tablist') }),
    children: Object.freeze(tabs),
  });
}
