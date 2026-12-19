// The example browser shell: transport + session stream + renderer bind to DOM.
//
// It owns no domain decision. It reads the session handle from a server-
// rendered <meta name="operon-session"> tag, streams views from /gateway/stream
// with Last-Event-ID cursor resumption, renders each view through the package's
// data-only render tree, moves tree focus with the WAI-ARIA movement keys, and
// publishes a selection through the linkage bus client. Every failure renders
// the named Playground error code; none is swallowed.

import {
  createTransport,
  createSessionStream,
  createSelectionClient,
  buildViewModel,
  buildRenderTree,
  moveTreeFocus,
} from '../src/index.mjs';
import { mountTree } from './mount.mjs';
import { LABELS } from './labels.mjs';

const RECONNECT_MS = 400;
const root = document.getElementById('app');

function renderAlert(code, message) {
  let alert = root.querySelector('[role="alert"]');
  if (!alert) {
    alert = document.createElement('div');
    alert.setAttribute('role', 'alert');
    alert.setAttribute('data-error', code);
    root.prepend(alert);
  }
  alert.setAttribute('data-error', code);
  alert.textContent = `${code}: ${message}`;
}

function clearAlert() {
  const alert = root.querySelector('[role="alert"]');
  if (alert) alert.remove();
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

  function renderView(viewId, focusId = null) {
    const entry = views.get(viewId);
    const container = containers.get(viewId);
    if (!entry || !container) return;
    const targetFocus = focusId ?? focusByView.get(viewId) ?? null;
    const tree = buildRenderTree(entry.model, LABELS, { focusId: targetFocus });
    mountTree(document, container, tree);
    if (targetFocus !== null) {
      const target = [...container.querySelectorAll('[data-step-id]')]
        .find((node) => node.getAttribute('data-step-id') === targetFocus);
      if (target) target.focus();
    }
  }

  function syncContainers() {
    for (const [viewId, container] of [...containers.entries()]) {
      if (!views.has(viewId)) {
        container.remove();
        containers.delete(viewId);
      }
    }
    for (const viewId of views.keys()) {
      if (!containers.has(viewId)) {
        const container = document.createElement('div');
        container.setAttribute('data-view-mount', viewId);
        root.appendChild(container);
        containers.set(viewId, container);
      }
      renderView(viewId);
    }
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
      syncContainers();
      return;
    }
    if (event.event === 'state_delta') {
      views.set(event.viewId, {
        payload: event.payload,
        model: buildViewModel(event.viewId, event.payload, { locale: 'en', direction: 'ltr' }),
      });
      syncContainers();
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
    const item = event.target instanceof Element ? event.target.closest('[data-step-id]') : null;
    if (!item) return;
    const mount = item.closest('[data-view-mount]');
    const viewId = mount ? mount.getAttribute('data-view-mount') : null;
    const entry = viewId ? views.get(viewId) : null;
    if (!entry) return;
    const stepId = item.getAttribute('data-step-id');
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      focusByView.set(viewId, stepId);
      selectStep(viewId, stepId);
      return;
    }
    const next = moveTreeFocus(entry.model, event.key, stepId);
    if (next === null) return;
    event.preventDefault();
    focusByView.set(viewId, next);
    renderView(viewId, next);
  });

  root.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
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
      clearAlert();
    } catch (error) {
      renderAlert(error?.code ?? 'E_PLAYGROUND_NETWORK', error?.message ?? 'gateway request failed');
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
