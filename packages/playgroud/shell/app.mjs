// The example browser shell: transport + session stream + renderer bind to DOM.
//
// It owns no domain decision. It reads the session handle from a server-
// rendered <meta name="operon-session"> tag, streams views from /gateway/stream
// with Last-Event-ID cursor resumption, composes the session's views into an
// accessible tablist of panels (deterministic order, bounded count, active
// selection as roving tabindex), renders each panel through the package's
// data-only render tree, moves tree focus and toggles branches with the
// WAI-ARIA tree keys (including Left/Right and type-ahead), and publishes a
// selection through the linkage bus client. Every failure renders the named
// Playground error code; none is swallowed.

import {
  createTransport,
  createSessionStream,
  createSelectionClient,
  buildViewModel,
  buildRenderTree,
  moveTreeFocus,
  typeAheadTreeFocus,
  buildPanels,
  buildPanelBar,
  movePanelFocus,
  PANEL_LIMIT,
} from '../src/index.mjs';
import { mountTree } from './mount.mjs';
import { LABELS } from './labels.mjs';

const RECONNECT_MS = 400;
const TYPE_AHEAD_MS = 500;
const root = document.getElementById('app');

// A transport error may go away on the next successful poll, so it is marked
// transient and cleared by a healthy sync. A refused action or selection is
// the user's last answer: only the next successful user action clears it — a
// poll landing 400 ms later must not erase the refusal before it is read.
function renderAlert(code, message, { transient = false } = {}) {
  let alert = root.querySelector('[role="alert"]');
  if (!alert) {
    alert = document.createElement('div');
    alert.setAttribute('role', 'alert');
    root.prepend(alert);
  }
  alert.setAttribute('data-error', code);
  if (transient) alert.setAttribute('data-transient', 'true');
  else alert.removeAttribute('data-transient');
  alert.textContent = `${code}: ${message}`;
}

function clearAlert({ onlyTransient = false } = {}) {
  const alert = root.querySelector('[role="alert"]');
  if (!alert) return;
  if (onlyTransient && alert.getAttribute('data-transient') !== 'true') return;
  alert.remove();
}

function start() {
  const meta = document.querySelector('meta[name="operon-session"]');
  const session = meta ? meta.getAttribute('content') ?? '' : '';
  let transport;
  let stream;
  let selection;
  try {
    transport = createTransport({
      baseUrl: window.location.origin,
      fetchImpl: window.fetch.bind(window),
      session,
    });
    stream = createSessionStream({ transport, session });
    selection = createSelectionClient({ transport, session });
  } catch (error) {
    renderAlert(error?.code ?? 'E_PLAYGROUND_CONFIG', error?.message ?? 'playground could not start');
    return;
  }

  const views = new Map();
  const containers = new Map();
  const focusByView = new Map();
  const collapsedByView = new Map();
  const typeAheadByView = new Map();
  let activeViewId = null;
  let layout = null;
  let barSignature = null;
  const barHost = document.createElement('div');
  barHost.setAttribute('data-shell', 'panel-bar');
  const panelHost = document.createElement('div');
  panelHost.setAttribute('data-shell', 'panels');
  root.append(barHost, panelHost);

  function collapsedFor(viewId) {
    return collapsedByView.get(viewId) ?? new Set();
  }

  function resetTypeAhead(viewId) {
    const state = typeAheadByView.get(viewId);
    if (state?.timer) window.clearTimeout(state.timer);
    typeAheadByView.delete(viewId);
  }

  function runTypeAhead(viewId, entry, stepId, char, collapsed) {
    const now = Date.now();
    let state = typeAheadByView.get(viewId);
    if (!state || now - state.at > TYPE_AHEAD_MS) state = { query: '', timer: null };
    state.query += char;
    state.at = now;
    if (state.timer) window.clearTimeout(state.timer);
    state.timer = window.setTimeout(() => {
      if (typeAheadByView.get(viewId) === state) typeAheadByView.delete(viewId);
    }, TYPE_AHEAD_MS);
    typeAheadByView.set(viewId, state);
    const options = { labels: LABELS, collapsed: [...collapsed] };
    let next = typeAheadTreeFocus(entry.model, state.query, stepId, options);
    if (next === null && state.query.length > 1) {
      state.query = char;
      next = typeAheadTreeFocus(entry.model, char, stepId, options);
    }
    if (next === null || next === stepId) return;
    focusByView.set(viewId, next);
    renderView(viewId, next);
  }

  function renderView(viewId, focusId = null) {
    const entry = views.get(viewId);
    const container = containers.get(viewId);
    if (!entry || !container) return;
    const targetFocus = focusId ?? focusByView.get(viewId) ?? null;
    const tree = buildRenderTree(entry.model, LABELS, {
      focusId: targetFocus,
      collapsed: [...collapsedFor(viewId)],
    });
    mountTree(document, container, tree);
    if (targetFocus !== null) {
      const target = [...container.querySelectorAll('[data-step-id]')]
        .find((node) => node.getAttribute('data-step-id') === targetFocus);
      if (target) target.focus();
    }
  }

  // The views become an accessible tablist: one tab per panel, roles and
  // roving tabindex from the package's pure layout, only the active panel
  // reachable (the others keep updating behind `hidden`).
  function syncPanels({ focusActiveTab = false } = {}) {
    const list = [...views.entries()].map(([viewId, entry]) => ({
      viewId,
      kind: entry.payload.kind,
      lsn: entry.payload.lsn,
    }));
    layout = buildPanels(list, { activeViewId, limit: PANEL_LIMIT });
    activeViewId = layout.activeViewId;
    const signature = layout.panels.map((panel) => `${panel.viewId}:${panel.active ? '1' : '0'}`).join('|');
    if (signature !== barSignature) {
      mountTree(document, barHost, buildPanelBar(layout, LABELS));
      barSignature = signature;
    }
    const visible = new Set(layout.panels.map((panel) => panel.viewId));
    for (const [viewId, container] of [...containers.entries()]) {
      if (!visible.has(viewId)) {
        container.remove();
        containers.delete(viewId);
      }
    }
    for (let index = 0; index < layout.panels.length; index += 1) {
      const panel = layout.panels[index];
      let container = containers.get(panel.viewId);
      if (!container) {
        container = document.createElement('div');
        container.setAttribute('data-view-mount', panel.viewId);
        containers.set(panel.viewId, container);
      }
      container.setAttribute('role', 'tabpanel');
      container.setAttribute('id', panel.panelId);
      container.setAttribute('aria-labelledby', panel.tabId);
      // WAI-ARIA APG: a tabpanel is focusable so Tab reaches its content even
      // when the panel holds only text (a data-only view has no inner control).
      container.setAttribute('tabindex', '0');
      if (panel.active) container.removeAttribute('hidden');
      else container.setAttribute('hidden', '');
      const at = index;
      if (panelHost.children[at] !== container) {
        panelHost.insertBefore(container, panelHost.children[at] ?? null);
      }
      renderView(panel.viewId);
    }
    if (focusActiveTab) {
      const active = layout.panels.find((panel) => panel.active);
      const tab = active
        ? [...barHost.querySelectorAll('[data-panel-tab]')]
          .find((node) => node.getAttribute('data-panel-tab') === active.viewId)
        : null;
      if (tab) tab.focus();
    }
  }

  function activatePanel(viewId) {
    activeViewId = viewId;
    syncPanels({ focusActiveTab: true });
  }

  function syncViews() {
    for (const viewId of [...views.keys()]) {
      if (!views.has(viewId)) {
        focusByView.delete(viewId);
        collapsedByView.delete(viewId);
        resetTypeAhead(viewId);
      }
    }
    syncPanels();
  }

  function applyEvent(event) {
    if (event.event === 'state_snapshot') {
      const next = new Map();
      for (const [viewId, payload] of Object.entries(event.views)) {
        next.set(viewId, {
          payload,
          model: buildViewModel(viewId, payload, { locale: 'en', direction: 'ltr' }),
        });
      }
      views.clear();
      for (const [viewId, entry] of next) views.set(viewId, entry);
      syncViews();
      return;
    }
    if (event.event === 'state_delta') {
      views.set(event.viewId, {
        payload: event.payload,
        model: buildViewModel(event.viewId, event.payload, { locale: 'en', direction: 'ltr' }),
      });
      syncViews();
    }
  }

  async function selectStep(viewId, stepId) {
    try {
      await selection.select({ viewId, selection: { stepId } });
      clearAlert();
    } catch (error) {
      renderAlert(error?.code ?? 'E_PLAYGROUND_BUS', error?.message ?? 'selection failed');
    }
  }

  async function submitAction(viewId, actionId) {
    try {
      await stream.postAction({ actionId, resource: { type: 'view', id: viewId }, args: { viewId } });
      clearAlert();
    } catch (error) {
      renderAlert(error?.code ?? 'E_PLAYGROUND_BUS', error?.message ?? 'action failed');
    }
  }

  root.addEventListener('keydown', (event) => {
    const tab = event.target instanceof Element ? event.target.closest('[data-panel-tab]') : null;
    if (tab) {
      const viewId = tab.getAttribute('data-panel-tab');
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        activatePanel(viewId);
        return;
      }
      const next = movePanelFocus(layout, event.key);
      if (next === null) return;
      event.preventDefault();
      activatePanel(next);
      return;
    }
    const item = event.target instanceof Element ? event.target.closest('[data-step-id]') : null;
    if (!item) return;
    const mount = item.closest('[data-view-mount]');
    const viewId = mount ? mount.getAttribute('data-view-mount') : null;
    const entry = viewId ? views.get(viewId) : null;
    if (!entry) return;
    const stepId = item.getAttribute('data-step-id');
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      resetTypeAhead(viewId);
      focusByView.set(viewId, stepId);
      selectStep(viewId, stepId);
      return;
    }
    const treeNodes = entry.model.tree?.nodes ?? [];
    const hasChildren = treeNodes.some((node) => node.parentId === stepId);
    const collapsed = collapsedFor(viewId);
    if (event.key === 'ArrowLeft' && hasChildren && !collapsed.has(stepId)) {
      event.preventDefault();
      resetTypeAhead(viewId);
      collapsed.add(stepId);
      collapsedByView.set(viewId, collapsed);
      focusByView.set(viewId, stepId);
      renderView(viewId, stepId);
      return;
    }
    if (event.key === 'ArrowRight' && hasChildren && collapsed.has(stepId)) {
      event.preventDefault();
      resetTypeAhead(viewId);
      collapsed.delete(stepId);
      collapsedByView.set(viewId, collapsed);
      focusByView.set(viewId, stepId);
      renderView(viewId, stepId);
      return;
    }
    if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key.length === 1) {
      event.preventDefault();
      runTypeAhead(viewId, entry, stepId, event.key, collapsed);
      return;
    }
    const next = moveTreeFocus(entry.model, event.key, stepId, { collapsed: [...collapsed] });
    if (next === null) return;
    event.preventDefault();
    resetTypeAhead(viewId);
    focusByView.set(viewId, next);
    renderView(viewId, next);
  });

  root.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const tab = target.closest('[data-panel-tab]');
    if (tab) {
      activatePanel(tab.getAttribute('data-panel-tab'));
      return;
    }
    const mount = target.closest('[data-view-mount]');
    const viewId = mount ? mount.getAttribute('data-view-mount') : null;
    if (!viewId) return;
    const item = target.closest('[data-step-id]');
    if (item) {
      const stepId = item.getAttribute('data-step-id');
      focusByView.set(viewId, stepId);
      selectStep(viewId, stepId);
      return;
    }
    const button = target.closest('[data-action-id]');
    if (button) submitAction(viewId, button.getAttribute('data-action-id'));
  });

  let cursor = null;

  async function pump() {
    let result;
    try {
      result = await stream.sync({ lastEventId: cursor, onEvent: applyEvent });
      clearAlert({ onlyTransient: true });
    } catch (error) {
      renderAlert(error?.code ?? 'E_PLAYGROUND_NETWORK', error?.message ?? 'gateway request failed', { transient: true });
      window.setTimeout(pump, RECONNECT_MS);
      return;
    }
    // A resync asks for a new snapshot; a clean end resumes strictly after the
    // cursor the stream handed back.
    cursor = result.resync ? null : result.cursor;
    window.setTimeout(pump, RECONNECT_MS);
  }

  pump();
}

start();
