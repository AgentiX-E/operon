// Reference browser host page for @agentix-e/operon-browser.
//
// The page is the host. It imports the browser-safe product entry, runs the
// agent loop inside this tab (no CDP session, no Node builtins), delegates
// server-authoritative effects to the gateway with the opaque session handle,
// and keeps dual-end memory: device Web Storage as the near side and the host
// memory routes as the far side. Every refusal is a named code surfaced in the
// alert region; nothing is swallowed and nothing is retried silently.

import {
  createBrowserAgentRuntime,
  createHttpMemoryRemote,
  createWebStorageStore,
} from '../../packages/browser/dist/index.js';

const meta = (name) => (document.querySelector(`meta[name="${name}"]`)?.getAttribute('content') ?? '').trim();
const SESSION = meta('operon-session');
// A same-origin deployment leaves both origins empty and the page calls its
// own origin. A split-origin deployment (static page plus API host) names the
// gateway and node origins; those listeners must list this page's origin in
// their CORS allowlist or the browser refuses the response.
const GATEWAY_ORIGIN = meta('operon-gateway').replace(/\/+$/, '');
const MEMORY_ORIGIN = meta('operon-memory').replace(/\/+$/, '');
const DELEGATE_ENDPOINT = `${GATEWAY_ORIGIN}/gateway/agent/delegate`;
const TICKET_ENDPOINT = `${MEMORY_ORIGIN}/node/memory/tickets`;
const PAGE_ERROR = 'E_BROWSER_HOST_PAGE';

// One program exercises the whole browser axis: a local step, a fork whose
// branches run in parallel (one local, one delegated to the gateway), then a
// second local step that commits after the server authority receipt rebases
// the local journal.
const PROGRAM = Object.freeze({
  dsl: 'browser-host',
  digest: 'browser-host-1',
  instructions: [
    { pc: 0, id: 's0', kind: 'set', value: { opened: 'tab' } },
    {
      pc: 1,
      id: 'f1',
      kind: 'fork',
      mode: 'parallel',
      branches: [
        { id: 'tab-note', side: 'local', steps: [{ kind: 'set', id: 'note', value: 'written in the tab' }] },
        { id: 'gateway-add', side: 'remote', effect: { type: 'tool', tool: 'add', args: { a: 1, b: 2 } } },
      ],
    },
    { pc: 2, id: 's2', kind: 'set', value: 'committed after the receipt' },
  ],
});

const byId = (id) => document.getElementById(id);
const runButton = byId('run');
const statusLine = byId('status');
const traceBody = byId('trace-body');
const noteInput = byId('note');
const rememberButton = byId('remember');
const queryInput = byId('query');
const recallButton = byId('recall');
const memoryStatus = byId('memory-status');
const memoryItems = byId('memory-items');
const alertRegion = byId('alert');

const codeOf = (error) => (
  error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code.length > 0
    ? error.code
    : PAGE_ERROR
);

function setStatus(state, text) {
  statusLine.dataset.status = state;
  statusLine.textContent = text;
}

function setMemoryStatus(state, text) {
  memoryStatus.dataset.state = state;
  memoryStatus.textContent = text;
}

function clearAlert() {
  alertRegion.hidden = true;
  alertRegion.removeAttribute('data-error');
  alertRegion.textContent = '';
}

function raise(code, message) {
  alertRegion.dataset.error = code;
  alertRegion.textContent = `${code}: ${message}`;
  alertRegion.hidden = false;
}

function renderTrace(trace) {
  traceBody.replaceChildren();
  for (const entry of Array.isArray(trace) ? trace : []) {
    const row = document.createElement('tr');
    const cells = [
      String(entry.pc),
      String(entry.route),
      String(entry.effectType),
      entry.authority === null || entry.authority === undefined
        ? 'local'
        : `#${entry.authority.position} ${entry.authority.digest}`,
    ];
    for (const value of cells) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.append(cell);
    }
    traceBody.append(row);
  }
}

function renderItems(items) {
  memoryItems.replaceChildren();
  for (const item of Array.isArray(items) ? items : []) {
    const entry = document.createElement('li');
    entry.dataset.origin = String(item.origin);
    entry.textContent = String(item.text);
    memoryItems.append(entry);
  }
}

function createRuntime() {
  return createBrowserAgentRuntime({
    runId: 'browser-host',
    program: PROGRAM,
    transport: { endpoint: DELEGATE_ENDPOINT, session: SESSION },
    memory: {
      store: createWebStorageStore(window.localStorage, 'operon.browser-host'),
      remote: createHttpMemoryRemote({ baseUrl: MEMORY_ORIGIN || window.location.origin, session: SESSION }),
      share: true,
      deviceId: 'browser-host-tab',
    },
  });
}

let runtime = null;
try {
  runtime = createRuntime();
  setStatus('ready', 'ready');
} catch (error) {
  setStatus('failed', 'failed to start');
  raise(codeOf(error), error.message);
}

runButton.addEventListener('click', async () => {
  if (runtime === null) return;
  clearAlert();
  setStatus('running', 'running');
  renderTrace([]);
  try {
    const outcome = await runtime.run();
    renderTrace(outcome.trace);
    if (outcome.ok) {
      setStatus(
        'completed',
        `completed — ${outcome.counts.steps} steps, ${outcome.counts.delegated} delegated, `
          + `journal at position ${outcome.journal.position}`,
      );
      return;
    }
    setStatus(outcome.status, `${outcome.status} — ${outcome.code ?? 'unknown'}`);
    raise(outcome.code ?? PAGE_ERROR, 'the run did not complete');
  } catch (error) {
    setStatus('failed', 'failed');
    raise(codeOf(error), error.message);
  }
});

rememberButton.addEventListener('click', async () => {
  if (runtime === null) return;
  clearAlert();
  const text = noteInput.value.trim();
  if (text.length === 0) {
    setMemoryStatus('empty', 'type a note first');
    return;
  }
  try {
    const outcome = await runtime.propose({ text });
    if (outcome.ok) {
      setMemoryStatus(
        outcome.admitted ? 'stored' : 'refused',
        `${outcome.admitted ? 'stored' : 'not stored'} — id ${outcome.id ?? 'none'} (${outcome.reason ?? 'no reason'})`,
      );
      return;
    }
    setMemoryStatus('failed', outcome.code);
  } catch (error) {
    setMemoryStatus('failed', codeOf(error));
    raise(codeOf(error), error.message);
  }
});

recallButton.addEventListener('click', async () => {
  if (runtime === null) return;
  clearAlert();
  const query = queryInput.value.trim();
  if (query.length === 0) {
    setMemoryStatus('empty', 'type a query first');
    return;
  }
  try {
    // The far host issues the single-use ticket; the runtime refuses a local
    // recall without one instead of answering from content.
    const reply = await fetch(TICKET_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-operon-session': SESSION },
      body: JSON.stringify({ query }),
    });
    if (!reply.ok) {
      setMemoryStatus('failed', 'ticket refused');
      raise(PAGE_ERROR, `the memory host refused the ticket (${reply.status})`);
      return;
    }
    const issued = (await reply.json()).ticket;
    const outcome = await runtime.recall({ query, ticket: issued });
    if (outcome.ok !== true) {
      renderItems([]);
      setMemoryStatus('failed', outcome.code);
      return;
    }
    renderItems(outcome.items);
    setMemoryStatus(
      'recalled',
      `${outcome.counts.total} items (${outcome.counts.local} local, ${outcome.counts.remote} remote); `
        + `local ${outcome.local.status}`,
    );
  } catch (error) {
    setMemoryStatus('failed', codeOf(error));
    renderItems([]);
    raise(codeOf(error), error.message);
  }
});
