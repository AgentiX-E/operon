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
  createSyncedReviewDrafts,
  createObservabilityClient,
  buildObservabilityPanel,
  createAskAnswer,
} from '../../packages/playground/dist/index.js';
import { mountTree } from './mount.mjs';
import { LABELS } from './labels.mjs';
import { createImportPanel } from './import-panel.mjs';
import { createLearnPanel } from './learn-panel.mjs';
import { createImprovePanel } from './improve-panel.mjs';
import { createBuildPanel } from './build-panel.mjs';
import { createAuditPanel } from './audit-panel.mjs';
import { createTaskRunPanel } from './task-run-panel.mjs';
import { createSessionPanel } from './session-panel.mjs';

const RECONNECT_MS = 400;
const TYPE_AHEAD_MS = 500;
const OBSERVABILITY_REFRESH_MS = 1000;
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

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: (key) => { values.delete(key); },
  };
}

async function start() {
  const meta = document.querySelector('meta[name="operon-session"]');
  const session = meta ? meta.getAttribute('content') ?? '' : '';
  let transport;
  let stream;
  let selection;
  let drafts;
  let observability;
  try {
    transport = createTransport({
      baseUrl: window.location.origin,
      fetchImpl: window.fetch.bind(window),
      session,
    });
    stream = createSessionStream({ transport, session });
    selection = createSelectionClient({ transport, session });
    let storage;
    let journal = null;
    try {
      storage = window.localStorage;
    } catch {
      // A profile that denies storage still gets the review surface; the
      // draft simply does not survive the page.
      storage = memoryStorage();
    }
    try {
      // The per-tab journal survives a reload, so an unacknowledged mirror
      // write is repaired instead of being overwritten by a stale snapshot.
      journal = window.sessionStorage;
    } catch {
      journal = null;
    }
    observability = createObservabilityClient({ transport, session });
    drafts = createSyncedReviewDrafts({
      storage,
      journal,
      transport,
      onError: (error) => {
        renderAlert(error?.code ?? 'E_PLAYGROUND_NETWORK', error?.message ?? 'draft sync failed', { transient: true });
      },
    });
  } catch (error) {
    renderAlert(error?.code ?? 'E_PLAYGROUND_CONFIG', error?.message ?? 'playground could not start');
    return;
  }

  // Drafts written in another session or device are merged before the stream
  // paints, so a reload never flashes an empty composer over a saved draft.
  try {
    await drafts.pull();
  } catch (error) {
    renderAlert(error?.code ?? 'E_PLAYGROUND_NETWORK', error?.message ?? 'drafts could not be loaded', { transient: true });
  }

  const views = new Map();
  const containers = new Map();
  const focusByView = new Map();
  const collapsedByView = new Map();
  const typeAheadByView = new Map();
  const reviewByView = new Map();
  const askByView = new Map();
  let activeViewId = null;
  let layout = null;
  let barSignature = null;
  const barHost = document.createElement('div');
  barHost.setAttribute('data-shell', 'panel-bar');
  const panelHost = document.createElement('div');
  panelHost.setAttribute('data-shell', 'panels');
  const observabilityHost = document.createElement('div');
  observabilityHost.setAttribute('data-shell', 'observability');
  root.append(barHost, panelHost, observabilityHost);
  // A host that offers the import surface advertises it in the page meta; the
  // panel is mounted only then, so a host without the route shows no failure.
  const importMeta = document.querySelector('meta[name="operon-import"]');
  if (importMeta !== null && (importMeta.getAttribute('content') ?? '').length > 0) {
    root.append(createImportPanel({
      doc: document,
      transport,
      reportError: (error, fallback) => renderAlert(error?.code ?? 'E_PLAYGROUND_ENTRY', error?.message ?? fallback),
    }));
  }
  // The learn surface is advertised the same way; its meta content names the
  // agent whose run history the host exposes.
  const learnMeta = document.querySelector('meta[name="operon-learn"]');
  const learnAgent = learnMeta === null ? '' : (learnMeta.getAttribute('content') ?? '');
  if (learnAgent.length > 0) {
    root.append(createLearnPanel({
      doc: document,
      transport,
      agentId: learnAgent,
      reportError: (error, fallback) => renderAlert(error?.code ?? 'E_PLAYGROUND_ENTRY', error?.message ?? fallback),
    }));
  }
  // The improve surface advertises one skill digest and the failed runs the
  // proposal starts from as a JSON meta payload; an unparsable payload mounts
  // nothing and leaves the rest of the shell untouched.
  const improveMeta = document.querySelector('meta[name="operon-improve"]');
  const improveRaw = improveMeta === null ? '' : (improveMeta.getAttribute('content') ?? '');
  if (improveRaw.length > 0) {
    let improve = null;
    try {
      improve = JSON.parse(improveRaw);
    } catch {
      improve = null;
    }
    const improveDigest = improve && typeof improve.digest === 'string' ? improve.digest : '';
    const improveRuns = improve && Array.isArray(improve.failureRunIds)
      ? improve.failureRunIds.filter((runId) => typeof runId === 'string' && runId.length > 0)
      : [];
    if (improveDigest.length > 0) {
      root.append(createImprovePanel({
        doc: document,
        transport,
        digest: improveDigest,
        failureRunIds: improveRuns,
        reportError: (error, fallback) => renderAlert(error?.code ?? 'E_PLAYGROUND_ENTRY', error?.message ?? fallback),
      }));
    }
  }

  // The build surface is advertised with the agent and session it works on;
  // like the improve payload, a malformed value mounts nothing.
  const buildMeta = document.querySelector('meta[name="operon-build"]');
  const buildRaw = buildMeta === null ? '' : (buildMeta.getAttribute('content') ?? '');
  if (buildRaw.length > 0) {
    let build = null;
    try {
      build = JSON.parse(buildRaw);
    } catch {
      build = null;
    }
    const buildAgent = build && typeof build.agentId === 'string' ? build.agentId : '';
    const buildSession = build && typeof build.sessionId === 'string' ? build.sessionId : '';
    if (buildAgent.length > 0 && buildSession.length > 0) {
      root.append(createBuildPanel({
        doc: document,
        transport,
        agentId: buildAgent,
        sessionId: buildSession,
        reportError: (error, fallback) => renderAlert(error?.code ?? 'E_PLAYGROUND_ENTRY', error?.message ?? fallback),
      }));
    }
  }

  // A host that exports audit trails advertises the audit surface in the page
  // meta; the panel is mounted only then, like the import surface.
  const auditMeta = document.querySelector('meta[name="operon-audit"]');
  if (auditMeta !== null && (auditMeta.getAttribute('content') ?? '').length > 0) {
    root.append(createAuditPanel({
      doc: document,
      transport,
      reportError: (error, fallback) => renderAlert(error?.code ?? 'E_PLAYGROUND_ENTRY', error?.message ?? fallback),
    }));
  }

  // A host that exposes recorded task runs advertises the task-run surface in
  // the page meta; the panel is mounted only then, like the audit surface.
  const taskRunsMeta = document.querySelector('meta[name="operon-task-runs"]');
  if (taskRunsMeta !== null && (taskRunsMeta.getAttribute('content') ?? '').length > 0) {
    root.append(createTaskRunPanel({
      doc: document,
      transport,
      reportError: (error, fallback) => renderAlert(error?.code ?? 'E_PLAYGROUND_ENTRY', error?.message ?? fallback),
    }));
  }

  // A host that exposes the session surface advertises its default session id
  // in the page meta; the panel is mounted only then, like the audit surface.
  const sessionsMeta = document.querySelector('meta[name="operon-sessions"]');
  const sessionDefault = sessionsMeta === null ? '' : (sessionsMeta.getAttribute('content') ?? '');
  if (sessionDefault.length > 0) {
    root.append(createSessionPanel({
      doc: document,
      transport,
      sessionId: sessionDefault,
      reportError: (error, fallback) => renderAlert(error?.code ?? 'E_PLAYGROUND_ENTRY', error?.message ?? fallback),
    }));
  }

  // The observability panel polls the gateway's read-only snapshot. A refused
  // or unwired snapshot shows the named error code in the panel instead of
  // being swallowed; the last good panel stays until the next good snapshot.
  async function refreshObservability() {
    try {
      const model = await observability.refresh();
      observabilityHost.setAttribute('data-observability-version', String(model.snapshot.version));
      observabilityHost.removeAttribute('data-observability-error');
      mountTree(document, observabilityHost, buildObservabilityPanel(model, LABELS));
    } catch (error) {
      const code = error?.code ?? 'E_PLAYGROUND_OBSERVABILITY';
      observabilityHost.setAttribute('data-observability-error', code);
      const line = document.createElement('p');
      line.setAttribute('data-observability-status', code);
      line.textContent = code;
      observabilityHost.replaceChildren(line);
    }
  }

  function collapsedFor(viewId) {
    return collapsedByView.get(viewId) ?? new Set();
  }

  // Per-view review state: the selected file is view state, and the draft is
  // loaded from the injected draft store whenever the review's revision key
  // changes. A new revision never inherits another revision's draft.
  function reviewState(viewId, review) {
    const key = `${review.reviewId}|${review.revision}|${review.digest}`;
    const existing = reviewByView.get(viewId);
    if (existing && existing.key === key) return existing;
    const ref = { reviewId: review.reviewId, revision: review.revision, digest: review.digest };
    const saved = drafts.load(ref);
    const replies = {};
    for (const thread of review.threads) {
      replies[thread.id] = drafts.loadReply(ref, thread.id) ?? '';
    }
    const state = {
      key,
      reviewId: review.reviewId,
      revision: review.revision,
      digest: review.digest,
      activeFile: null,
      draft: saved ?? '',
      note: drafts.loadNote(ref) ?? '',
      replies,
      composer: null,
      threadDraft: '',
      pending: drafts.loadPending(ref),
    };
    reviewByView.set(viewId, state);
    return state;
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

  // A live push re-renders the whole panel. Without carrying the active
  // control's identifying attributes across the mount, a streamed update
  // drops keyboard focus to the document body mid-action.
  const FOCUS_ATTRS = [
    'data-review-comment', 'data-review-comment-file', 'data-review-reply', 'data-review-reply-send',
    'data-review-resolve', 'data-review-decide', 'data-review-file', 'data-review-pending-remove',
    'data-review-pending-file', 'data-review-pending-submit', 'data-review-pending-add',
    'data-review-draft', 'data-review-note', 'data-review-send', 'data-review-thread-draft',
    'data-review-thread-send', 'data-review-thread-cancel',
    'data-ask-row', 'data-ask-free-text', 'data-ask-submit',
  ];

  function captureFocus(container) {
    const active = document.activeElement;
    if (!active || !container.contains(active)) return null;
    const entries = FOCUS_ATTRS.filter((name) => active.hasAttribute(name))
      .map((name) => [name, active.getAttribute(name)]);
    return entries.length > 0 ? entries : null;
  }

  function restoreFocus(container, entries) {
    const match = [...container.querySelectorAll('*')]
      .find((node) => entries.every(([name, value]) => node.getAttribute(name) === value));
    if (match) match.focus();
  }

  // Per-view ask state: which option is selected, the free-text draft, and
  // whether an answer is already on the action path. State is keyed by the
  // question and whether it is answered, so a fresher projection of the same
  // question keeps the selection while a resolved one starts clean.
  function askKeyOf(ask) {
    return `${ask.runId}|${ask.interruptId}|${ask.panel.digest}|${ask.answer === null ? 'open' : 'answered'}`;
  }

  function askState(viewId, ask) {
    const key = askKeyOf(ask);
    const existing = askByView.get(viewId);
    if (existing && existing.key === key) return existing;
    const state = { key, selected: null, freeText: '', pending: false };
    askByView.set(viewId, state);
    return state;
  }

  function syncAskSelection(viewId) {
    const entry = views.get(viewId);
    const ask = entry?.model.ask;
    const container = containers.get(viewId);
    if (!ask || !container) return;
    const state = askState(viewId, ask);
    for (const row of container.querySelectorAll('[data-ask-row]')) {
      row.setAttribute('aria-selected', row.getAttribute('data-ask-row') === state.selected ? 'true' : 'false');
      row.setAttribute('tabindex', row.getAttribute('data-ask-row') === state.selected ? '0' : '-1');
    }
  }

  function selectAskRow(viewId, value, kind) {
    const entry = views.get(viewId);
    const ask = entry?.model.ask;
    if (!ask || ask.answer !== null) return;
    const state = askState(viewId, ask);
    if (state.pending) return;
    if (kind === 'other') {
      const container = containers.get(viewId);
      const area = container?.querySelector('[data-ask-free-text]');
      if (area) area.focus();
      return;
    }
    state.selected = value;
    state.freeText = '';
    const container = containers.get(viewId);
    const area = container?.querySelector('[data-ask-free-text]');
    if (area) area.value = '';
    syncAskSelection(viewId);
  }

  // Submitting an answer is one action on the action path (`ask.answer`): the
  // answer body and its idempotent answerId come from the same AG-UI answer
  // builder the model uses, and the host's dispatcher performs the side effect.
  async function submitAsk(viewId) {
    const entry = views.get(viewId);
    const ask = entry?.model.ask;
    if (!ask || ask.answer !== null) return;
    const state = askState(viewId, ask);
    if (state.pending) return;
    let submission;
    try {
      const input = state.selected !== null ? { optionValue: state.selected } : { freeText: state.freeText };
      submission = createAskAnswer(ask, input);
    } catch (error) {
      renderAlert(error?.code ?? 'E_PLAYGROUND_ANSWER', error?.message ?? 'the answer is refused');
      return;
    }
    try {
      await stream.postAction({
        actionId: 'ask.answer',
        runId: ask.runId,
        resource: { type: 'ask', id: ask.interruptId },
        args: {
          viewId,
          interruptId: ask.interruptId,
          answerId: submission.answerId,
          body: submission.body,
        },
      });
    } catch (error) {
      renderAlert(error?.code ?? 'E_PLAYGROUND_BUS', error?.message ?? 'answer could not be sent');
      return;
    }
    state.pending = true;
    clearAlert();
    renderView(viewId);
    const container = containers.get(viewId);
    const submit = container?.querySelector('[data-ask-submit]');
    if (submit) submit.focus();
  }

  function renderView(viewId, focusId = null) {
    const entry = views.get(viewId);
    const container = containers.get(viewId);
    if (!entry || !container) return;
    const targetFocus = focusId ?? focusByView.get(viewId) ?? null;
    const carried = focusId === null ? captureFocus(container) : null;
    let reviewOptions;
    if (entry.model.review) {
      const state = reviewState(viewId, entry.model.review);
      reviewOptions = {
        activeFile: state.activeFile,
        draft: state.draft,
        note: state.note,
        replies: state.replies,
        composer: state.composer === null
          ? null
          : { file: state.composer.file, line: state.composer.line, draft: state.threadDraft },
        pending: state.pending,
      };
    }
    let askOptions;
    if (entry.model.ask) {
      const askStateNow = askState(viewId, entry.model.ask);
      askOptions = { heading: LABELS['view.agent.ask.title'], selected: askStateNow.selected };
    }
    const tree = buildRenderTree(entry.model, LABELS, {
      focusId: targetFocus,
      collapsed: [...collapsedFor(viewId)],
      review: reviewOptions,
      ask: askOptions,
    });
    mountTree(document, container, tree);
    if (entry.model.ask) {
      // The textarea value and the pending flag are DOM state the data-only
      // tree cannot carry; they are restored from the per-view ask state.
      const ask = entry.model.ask;
      const state = askState(viewId, ask);
      const area = container.querySelector('[data-ask-free-text]');
      if (area && ask.answer === null && state.freeText.length > 0) area.value = state.freeText;
      const submit = container.querySelector('[data-ask-submit]');
      if (submit && state.pending) submit.disabled = true;
    }
    if (carried !== null) {
      restoreFocus(container, carried);
    } else if (targetFocus !== null) {
      const target = [...container.querySelectorAll('[data-step-id]')]
        .find((node) => node.getAttribute('data-step-id') === targetFocus);
      if (target) target.focus();
    }
  }

  function focusReviewFile(viewId, path) {
    const container = containers.get(viewId);
    if (!container) return;
    const button = [...container.querySelectorAll('[data-review-file]')]
      .find((node) => node.getAttribute('data-review-file') === path);
    if (button) button.focus();
  }

  function focusReviewComment(viewId, file, line) {
    const container = containers.get(viewId);
    if (!container) return;
    const button = [...container.querySelectorAll('[data-review-comment]')]
      .find((node) => node.getAttribute('data-review-comment-file') === file
        && node.getAttribute('data-review-comment') === String(line));
    if (button) button.focus();
  }

  // Opening an inline composer loads that line's saved thread draft; a new
  // line starts blank and never inherits another line's text.
  function openThreadComposer(viewId, file, line) {
    const entry = views.get(viewId);
    const review = entry?.model.review;
    if (!review || !review.agentAlive) return;
    const state = reviewState(viewId, review);
    const ref = { reviewId: state.reviewId, revision: state.revision, digest: state.digest };
    state.composer = { file, line };
    state.threadDraft = drafts.loadThread(ref, file, line) ?? '';
    renderView(viewId);
    const container = containers.get(viewId);
    const area = container?.querySelector('[data-review-thread-draft]');
    if (area) area.focus();
  }

  async function submitThread(viewId) {
    const entry = views.get(viewId);
    const review = entry?.model.review;
    if (!review) return;
    const state = reviewState(viewId, review);
    if (state.composer === null || !review.agentAlive || state.threadDraft.trim().length === 0) return;
    const { file, line } = state.composer;
    const ref = { reviewId: state.reviewId, revision: state.revision, digest: state.digest };
    try {
      await stream.postAction({
        actionId: 'review.thread',
        resource: { type: 'review', id: review.reviewId },
        args: { viewId, ...ref, file, line, body: state.threadDraft },
      });
      drafts.discardThread(ref, file, line);
      state.composer = null;
      state.threadDraft = '';
      clearAlert();
      renderView(viewId);
      focusReviewComment(viewId, file, line);
    } catch (error) {
      renderAlert(error?.code ?? 'E_PLAYGROUND_BUS', error?.message ?? 'thread could not be added');
    }
  }

  // Adding to a pending review is a local draft operation: the comment is
  // queued under the review revision and can be edited or removed before one
  // batch action submits the whole review.
  function addPending(viewId) {
    const entry = views.get(viewId);
    const review = entry?.model.review;
    if (!review || !review.agentAlive) return;
    const state = reviewState(viewId, review);
    if (state.composer === null || state.threadDraft.trim().length === 0) return;
    const { file, line } = state.composer;
    const ref = { reviewId: state.reviewId, revision: state.revision, digest: state.digest };
    const items = state.pending.filter((item) => !(item.file === file && item.line === line));
    items.push({ file, line, body: state.threadDraft });
    try {
      drafts.savePending({ ...ref, items });
    } catch (error) {
      renderAlert(error?.code ?? 'E_PLAYGROUND_VIEW', error?.message ?? 'pending review could not be saved');
      return;
    }
    let discardError = null;
    try {
      drafts.discardThread(ref, file, line);
    } catch (error) {
      discardError = error;
    }
    state.pending = drafts.loadPending(ref);
    state.composer = null;
    state.threadDraft = '';
    if (discardError === null) clearAlert();
    else renderAlert(discardError?.code ?? 'E_PLAYGROUND_VIEW', discardError?.message ?? 'thread draft could not be discarded');
    renderView(viewId);
    focusReviewComment(viewId, file, line);
  }

  function removePending(viewId, file, line) {
    const entry = views.get(viewId);
    const review = entry?.model.review;
    if (!review) return;
    const state = reviewState(viewId, review);
    const ref = { reviewId: state.reviewId, revision: state.revision, digest: state.digest };
    const remaining = state.pending.filter((item) => !(item.file === file && item.line === line));
    try {
      if (remaining.length === 0) drafts.discardPending(ref);
      else drafts.savePending({ ...ref, items: remaining });
    } catch (error) {
      renderAlert(error?.code ?? 'E_PLAYGROUND_VIEW', error?.message ?? 'pending review could not be updated');
      return;
    }
    state.pending = drafts.loadPending(ref);
    clearAlert();
    renderView(viewId);
    const container = containers.get(viewId);
    const next = container?.querySelector('[data-review-pending-remove]');
    if (next) next.focus();
    else focusReviewComment(viewId, file, line);
  }

  async function submitPending(viewId) {
    const entry = views.get(viewId);
    const review = entry?.model.review;
    if (!review) return;
    const state = reviewState(viewId, review);
    if (!review.agentAlive || state.pending.length === 0) return;
    const ref = { reviewId: state.reviewId, revision: state.revision, digest: state.digest };
    const threads = state.pending.map((item) => ({ file: item.file, line: item.line, body: item.body }));
    try {
      await stream.postAction({
        actionId: 'review.pending',
        resource: { type: 'review', id: review.reviewId },
        args: { viewId, ...ref, threads },
      });
      drafts.discardPending(ref);
    } catch (error) {
      renderAlert(error?.code ?? 'E_PLAYGROUND_BUS', error?.message ?? 'pending review could not be sent');
      return;
    }
    state.pending = [];
    clearAlert();
    renderView(viewId);
    const container = containers.get(viewId);
    const comment = container?.querySelector('[data-review-comment]');
    if (comment) comment.focus();
    else if (container) container.focus();
  }

  function cancelThread(viewId) {
    const entry = views.get(viewId);
    const review = entry?.model.review;
    if (!review) return;
    const state = reviewState(viewId, review);
    if (state.composer === null) return;
    const { file, line } = state.composer;
    const ref = { reviewId: state.reviewId, revision: state.revision, digest: state.digest };
    try {
      drafts.discardThread(ref, file, line);
    } catch (error) {
      renderAlert(error?.code ?? 'E_PLAYGROUND_VIEW', error?.message ?? 'thread draft could not be discarded');
      return;
    }
    state.composer = null;
    state.threadDraft = '';
    renderView(viewId);
    focusReviewComment(viewId, file, line);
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
        reviewByView.delete(viewId);
        askByView.delete(viewId);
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

  // Submitting a review is an action on the action path (PEP, reference,
  // dispatcher); the shell never carries a decision itself. The draft is
  // discarded only after the gateway accepted the action.
  async function submitReview(viewId) {
    const entry = views.get(viewId);
    const review = entry?.model.review;
    if (!review) return;
    const state = reviewState(viewId, review);
    if (!review.agentAlive || state.draft.trim().length === 0) return;
    const ref = { reviewId: state.reviewId, revision: state.revision, digest: state.digest };
    try {
      await stream.postAction({
        actionId: 'review.submit',
        resource: { type: 'review', id: review.reviewId },
        args: { viewId, ...ref, comments: state.draft },
      });
      drafts.discard(ref);
      state.draft = '';
      clearAlert();
      renderView(viewId);
      const container = containers.get(viewId);
      const area = container?.querySelector('[data-review-draft]');
      if (area) area.focus();
    } catch (error) {
      renderAlert(error?.code ?? 'E_PLAYGROUND_BUS', error?.message ?? 'review could not be sent');
    }
  }

  function focusReviewReply(viewId, threadId) {
    const container = containers.get(viewId);
    if (!container) return;
    const area = [...container.querySelectorAll('[data-review-reply]')]
      .find((node) => node.getAttribute('data-review-reply') === threadId);
    if (area) area.focus();
  }

  async function submitReply(viewId, threadId) {
    const entry = views.get(viewId);
    const review = entry?.model.review;
    if (!review) return;
    const state = reviewState(viewId, review);
    const body = state.replies[threadId] ?? '';
    if (!review.agentAlive || body.trim().length === 0) return;
    const ref = { reviewId: state.reviewId, revision: state.revision, digest: state.digest };
    try {
      await stream.postAction({
        actionId: 'review.reply',
        resource: { type: 'review', id: review.reviewId },
        args: { viewId, ...ref, threadId, body },
      });
      drafts.discardReply(ref, threadId);
      state.replies[threadId] = '';
      clearAlert();
      renderView(viewId);
      focusReviewReply(viewId, threadId);
    } catch (error) {
      renderAlert(error?.code ?? 'E_PLAYGROUND_BUS', error?.message ?? 'reply could not be sent');
    }
  }

  async function resolveThread(viewId, threadId) {
    const entry = views.get(viewId);
    const review = entry?.model.review;
    if (!review) return;
    const thread = review.threads.find((item) => item.id === threadId);
    if (!thread || thread.status !== 'open' || !review.agentAlive) return;
    const state = reviewState(viewId, review);
    const ref = { reviewId: state.reviewId, revision: state.revision, digest: state.digest };
    try {
      await stream.postAction({
        actionId: 'review.resolve',
        resource: { type: 'review', id: review.reviewId },
        args: { viewId, ...ref, threadId },
      });
      clearAlert();
      renderView(viewId);
      const container = containers.get(viewId);
      const item = container
        ? [...container.querySelectorAll('[data-thread-id]')]
          .find((node) => node.getAttribute('data-thread-id') === threadId)
        : null;
      if (item) {
        item.setAttribute('tabindex', '-1');
        item.focus();
      }
    } catch (error) {
      renderAlert(error?.code ?? 'E_PLAYGROUND_BUS', error?.message ?? 'thread could not be resolved');
    }
  }

  async function decideReview(viewId, decision) {
    const entry = views.get(viewId);
    const review = entry?.model.review;
    if (!review || !review.agentAlive || review.status !== 'open') return;
    const state = reviewState(viewId, review);
    if (decision !== 'approve' && state.note.trim().length === 0) return;
    const ref = { reviewId: state.reviewId, revision: state.revision, digest: state.digest };
    try {
      await stream.postAction({
        actionId: 'review.decide',
        resource: { type: 'review', id: review.reviewId },
        args: { viewId, ...ref, decision, note: state.note },
      });
      // A decision consumes its reason: the note draft is discarded only
      // after the action is accepted, and a refused action keeps it.
      if (state.note.length > 0) drafts.discardNote(ref);
      state.note = '';
      clearAlert();
      renderView(viewId);
      const container = containers.get(viewId);
      const button = container
        ? [...container.querySelectorAll('[data-review-decide]')]
          .find((node) => node.getAttribute('data-review-decide') === decision && !node.disabled)
        : null;
      if (button) button.focus();
    } catch (error) {
      renderAlert(error?.code ?? 'E_PLAYGROUND_BUS', error?.message ?? 'review decision failed');
    }
  }

  root.addEventListener('input', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const askArea = target.closest('[data-ask-free-text]');
    if (askArea) {
      const mount = askArea.closest('[data-view-mount]');
      const viewId = mount ? mount.getAttribute('data-view-mount') : null;
      const entry = viewId ? views.get(viewId) : null;
      const ask = entry?.model.ask;
      if (!ask || ask.answer !== null) return;
      const state = askState(viewId, ask);
      if (state.pending) return;
      state.freeText = askArea.value;
      if (askArea.value.length > 0 && state.selected !== null) {
        state.selected = null;
        syncAskSelection(viewId);
      }
      return;
    }
    const noteArea = target.closest('[data-review-note]');
    if (noteArea) {
      const mount = noteArea.closest('[data-view-mount]');
      const viewId = mount ? mount.getAttribute('data-view-mount') : null;
      const entry = viewId ? views.get(viewId) : null;
      const review = entry?.model.review;
      if (!review) return;
      const state = reviewState(viewId, review);
      state.note = noteArea.value;
      const ref = { reviewId: state.reviewId, revision: state.revision, digest: state.digest };
      try {
        if (state.note.length === 0) drafts.discardNote(ref);
        else drafts.saveNote({ ...ref, draft: state.note });
      } catch (error) {
        renderAlert(error?.code ?? 'E_PLAYGROUND_VIEW', error?.message ?? 'decision note could not be saved');
      }
      const blank = state.note.trim().length === 0;
      for (const button of mount.querySelectorAll('[data-review-decide]')) {
        button.disabled = !review.agentAlive || review.status !== 'open'
          || (button.getAttribute('data-review-decide') !== 'approve' && blank);
      }
      return;
    }
    const area = target.closest('[data-review-draft]');
    if (!area) {
      const threadArea = target.closest('[data-review-thread-draft]');
      if (threadArea) {
        const mount = threadArea.closest('[data-view-mount]');
        const viewId = mount ? mount.getAttribute('data-view-mount') : null;
        const entry = viewId ? views.get(viewId) : null;
        const review = entry?.model.review;
        if (!review) return;
        const state = reviewState(viewId, review);
        if (state.composer === null) return;
        state.threadDraft = threadArea.value;
        const ref = { reviewId: state.reviewId, revision: state.revision, digest: state.digest };
        try {
          if (state.threadDraft.length === 0) {
            drafts.discardThread(ref, state.composer.file, state.composer.line);
          } else {
            drafts.saveThread({
              ...ref, file: state.composer.file, line: state.composer.line, draft: state.threadDraft,
            });
          }
        } catch (error) {
          renderAlert(error?.code ?? 'E_PLAYGROUND_VIEW', error?.message ?? 'thread draft could not be saved');
        }
        const send = mount.querySelector('[data-review-thread-send]');
        if (send) send.disabled = !review.agentAlive || threadArea.value.trim().length === 0;
        const pendingAdd = mount.querySelector('[data-review-pending-add]');
        if (pendingAdd) pendingAdd.disabled = !review.agentAlive || threadArea.value.trim().length === 0;
        return;
      }
      const reply = target.closest('[data-review-reply]');
      if (!reply) return;
      const mount = reply.closest('[data-view-mount]');
      const viewId = mount ? mount.getAttribute('data-view-mount') : null;
      const entry = viewId ? views.get(viewId) : null;
      const review = entry?.model.review;
      if (!review) return;
      const threadId = reply.getAttribute('data-review-reply');
      const state = reviewState(viewId, review);
      state.replies[threadId] = reply.value;
      const ref = { reviewId: state.reviewId, revision: state.revision, digest: state.digest };
      try {
        if (reply.value.length === 0) drafts.discardReply(ref, threadId);
        else drafts.saveReply({ ...ref, threadId, draft: reply.value });
      } catch (error) {
        renderAlert(error?.code ?? 'E_PLAYGROUND_VIEW', error?.message ?? 'reply draft could not be saved');
      }
      const send = [...mount.querySelectorAll('[data-review-reply-send]')]
        .find((node) => node.getAttribute('data-review-reply-send') === threadId);
      if (send) send.disabled = !review.agentAlive || reply.value.trim().length === 0;
      return;
    }
    const mount = area.closest('[data-view-mount]');
    const viewId = mount ? mount.getAttribute('data-view-mount') : null;
    const entry = viewId ? views.get(viewId) : null;
    const review = entry?.model.review;
    if (!review) return;
    const state = reviewState(viewId, review);
    state.draft = area.value;
    const ref = { reviewId: state.reviewId, revision: state.revision, digest: state.digest };
    try {
      if (state.draft.length === 0) drafts.discard(ref);
      else drafts.save({ ...ref, draft: state.draft });
    } catch (error) {
      renderAlert(error?.code ?? 'E_PLAYGROUND_VIEW', error?.message ?? 'draft could not be saved');
    }
    const send = mount.querySelector('[data-review-send]');
    if (send) send.disabled = !review.agentAlive || state.draft.trim().length === 0;
  });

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
    const askRow = event.target instanceof Element ? event.target.closest('[data-ask-row]') : null;
    if (askRow) {
      const mount = askRow.closest('[data-view-mount]');
      const viewId = mount ? mount.getAttribute('data-view-mount') : null;
      if (!viewId) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        selectAskRow(viewId, askRow.getAttribute('data-ask-row'), askRow.getAttribute('data-ask-kind'));
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
        const list = askRow.closest('[data-ask-options]');
        if (!list) return;
        const rows = [...list.querySelectorAll('[data-ask-row]')];
        const at = rows.indexOf(askRow);
        const next = event.key === 'ArrowDown' ? Math.min(rows.length - 1, at + 1)
          : event.key === 'ArrowUp' ? Math.max(0, at - 1)
            : event.key === 'Home' ? 0 : rows.length - 1;
        event.preventDefault();
        if (rows[next]) rows[next].focus();
        return;
      }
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
    const askRow = target.closest('[data-ask-row]');
    if (askRow) {
      selectAskRow(viewId, askRow.getAttribute('data-ask-row'), askRow.getAttribute('data-ask-kind'));
      return;
    }
    const askSubmit = target.closest('[data-ask-submit]');
    if (askSubmit) {
      submitAsk(viewId);
      return;
    }
    const reviewFile = target.closest('[data-review-file]');
    if (reviewFile) {
      const entry = views.get(viewId);
      const review = entry?.model.review;
      if (!review) return;
      const state = reviewState(viewId, review);
      state.activeFile = reviewFile.getAttribute('data-review-file');
      renderView(viewId);
      focusReviewFile(viewId, state.activeFile);
      return;
    }
    const comment = target.closest('[data-review-comment]');
    if (comment) {
      openThreadComposer(
        viewId,
        comment.getAttribute('data-review-comment-file'),
        Number(comment.getAttribute('data-review-comment')),
      );
      return;
    }
    const threadSend = target.closest('[data-review-thread-send]');
    if (threadSend) {
      submitThread(viewId);
      return;
    }
    const threadCancel = target.closest('[data-review-thread-cancel]');
    if (threadCancel) {
      cancelThread(viewId);
      return;
    }
    const pendingAdd = target.closest('[data-review-pending-add]');
    if (pendingAdd) {
      addPending(viewId);
      return;
    }
    const pendingRemove = target.closest('[data-review-pending-remove]');
    if (pendingRemove) {
      removePending(
        viewId,
        pendingRemove.getAttribute('data-review-pending-file'),
        Number(pendingRemove.getAttribute('data-review-pending-remove')),
      );
      return;
    }
    const pendingSubmit = target.closest('[data-review-pending-submit]');
    if (pendingSubmit) {
      submitPending(viewId);
      return;
    }
    const send = target.closest('[data-review-send]');
    if (send) {
      submitReview(viewId);
      return;
    }
    const replySend = target.closest('[data-review-reply-send]');
    if (replySend) {
      submitReply(viewId, replySend.getAttribute('data-review-reply-send'));
      return;
    }
    const resolve = target.closest('[data-review-resolve]');
    if (resolve) {
      resolveThread(viewId, resolve.getAttribute('data-review-resolve'));
      return;
    }
    const decide = target.closest('[data-review-decide]');
    if (decide) {
      decideReview(viewId, decide.getAttribute('data-review-decide'));
      return;
    }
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

  refreshObservability();
  window.setInterval(refreshObservability, OBSERVABILITY_REFRESH_MS);
  pump();
}

start();
