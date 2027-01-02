// The session panel: the shell's view of a session ledger and its memory.
//
// A user loads a session by id, reads the ordinal summary and recorded turns,
// appends a turn to the host ledger and asks the host for a session-scoped
// memory recall before the next turn. Every call passes the session id the
// panel currently names — the page-advertised default until the user switches
// it — and the host answers with the ledger state it actually holds; the panel
// renders that answer and decides nothing itself.

import { createSessionEntry } from '../../packages/playground/dist/index.js';

const FALLBACK_ERROR = 'E_PLAYGROUND_ENTRY';

function make(doc, tag, attributes = {}, text = null) {
  const node = doc.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text !== null) node.textContent = text;
  return node;
}

export function createSessionPanel({ doc, transport, sessionId, reportError }) {
  const section = make(doc, 'section', {
    'data-shell': 'session',
    'aria-labelledby': 'session-heading',
  });
  section.append(
    make(doc, 'h2', { id: 'session-heading' }, 'Session memory'),
    make(doc, 'p', {}, 'Load a session to read its turns and ordinal summary, append a turn, or recall memory before the next turn. Every request names its session id explicitly.'),
  );

  const sessionInput = make(doc, 'input', {
    type: 'text',
    id: 'session-id',
    'data-session-id': '',
    autocomplete: 'off',
  });
  sessionInput.value = sessionId;
  const sessionRow = make(doc, 'p', {});
  sessionRow.append(make(doc, 'label', { for: 'session-id' }, 'Session'), sessionInput);
  const load = make(doc, 'button', { type: 'button', 'data-session-load': '' }, 'Load session');

  const summary = make(doc, 'dl', { 'data-session-summary': '' });
  const turns = make(doc, 'ol', { 'data-session-turns': '', 'aria-label': 'Session turns' });

  const roleSelect = make(doc, 'select', { id: 'session-role', 'data-session-role': '' });
  for (const role of ['user', 'assistant', 'tool', 'system']) {
    roleSelect.append(make(doc, 'option', { value: role }, role));
  }
  const textInput = make(doc, 'input', {
    type: 'text',
    id: 'session-text',
    'data-session-text': '',
    autocomplete: 'off',
  });
  const appendRow = make(doc, 'p', {});
  appendRow.append(
    make(doc, 'label', { for: 'session-role' }, 'Role'),
    roleSelect,
    make(doc, 'label', { for: 'session-text' }, 'Turn text'),
    textInput,
  );
  const append = make(doc, 'button', { type: 'button', 'data-session-append': '' }, 'Append turn');

  const scopeSelect = make(doc, 'select', { id: 'session-scope', 'data-session-scope': '' });
  for (const scope of ['all', 'session', 'cross-session']) {
    scopeSelect.append(make(doc, 'option', { value: scope }, scope));
  }
  const queryInput = make(doc, 'input', {
    type: 'text',
    id: 'session-query',
    'data-session-query': '',
    autocomplete: 'off',
  });
  const recallRow = make(doc, 'p', {});
  recallRow.append(
    make(doc, 'label', { for: 'session-query' }, 'Memory query'),
    queryInput,
    make(doc, 'label', { for: 'session-scope' }, 'Scope'),
    scopeSelect,
  );
  const recall = make(doc, 'button', { type: 'button', 'data-session-recall': '' }, 'Recall memory');

  const recallOut = make(doc, 'p', { 'data-session-recall-out': '' });
  const status = make(doc, 'p', { role: 'status', 'data-session-status': '', 'aria-live': 'polite' },
    'No session loaded yet.');
  section.append(sessionRow, load, summary, turns, appendRow, append, recallRow, recall, recallOut, status);

  let entry;
  try {
    entry = createSessionEntry({ transport, sessionId });
  } catch (error) {
    status.textContent = `Session memory is unavailable: ${error?.code ?? FALLBACK_ERROR}`;
    reportError(error, 'session entry could not start');
    return section;
  }

  let busy = false;

  function fact(labelText, value, attribute) {
    const wrapper = make(doc, 'div', {});
    wrapper.append(make(doc, 'dt', {}, labelText));
    wrapper.append(make(doc, 'dd', attribute, value));
    return wrapper;
  }

  function renderSummary(value) {
    if (value === null) return [];
    return [
      fact('Turns', String(value.turns), { 'data-session-turns-count': '' }),
      fact('Pending', String(value.pending), { 'data-session-pending': '' }),
      fact('Next ordinal', String(value.nextOrdinal), { 'data-session-next-ordinal': '' }),
      fact('Last digest', value.lastDigest === null ? '—' : value.lastDigest, { 'data-session-last-digest': '' }),
    ];
  }

  function renderTurns(list) {
    turns.replaceChildren(...list.map((turn) => make(doc, 'li', {
      'data-session-turn': '',
      'data-ordinal': String(turn.ordinal),
      'data-role': turn.role,
      'data-digest': turn.digest,
    }, `${turn.ordinal}. ${turn.role}: ${turn.text}`)));
  }

  function renderBusy() {
    load.disabled = busy;
    append.disabled = busy;
    recall.disabled = busy;
  }

  function currentSession() {
    return sessionInput.value.trim();
  }

  function failStatus(error, prefix, fallback) {
    status.textContent = `${prefix}: ${error?.code ?? FALLBACK_ERROR}`;
    reportError(error, fallback);
  }

  async function loadSession() {
    if (busy) return;
    const sid = currentSession();
    busy = true;
    renderBusy();
    status.textContent = 'Loading session…';
    try {
      const list = await entry.listTurns(sid);
      const state = await entry.summary(sid);
      section.setAttribute('data-session-active', sid);
      renderTurns(list);
      summary.replaceChildren(...renderSummary(state));
      status.textContent = `Loaded ${sid}: ${state.turns} turn(s), next ordinal ${state.nextOrdinal}.`;
    } catch (error) {
      failStatus(error, 'Session refused', 'the session could not be loaded');
    }
    busy = false;
    renderBusy();
  }

  async function appendTurn() {
    const sid = currentSession();
    const text = textInput.value.trim();
    if (text.length === 0) {
      status.textContent = 'Enter a turn before appending.';
      return;
    }
    busy = true;
    renderBusy();
    status.textContent = 'Appending turn…';
    try {
      const turn = await entry.appendTurn({ sessionId: sid, role: roleSelect.value, text });
      const list = await entry.listTurns(sid);
      const state = await entry.summary(sid);
      section.setAttribute('data-session-active', sid);
      section.setAttribute('data-session-appended', String(turn.ordinal));
      textInput.value = '';
      renderTurns(list);
      summary.replaceChildren(...renderSummary(state));
      status.textContent = `Appended turn ${turn.ordinal} to ${sid}.`;
    } catch (error) {
      failStatus(error, 'Turn refused', 'the turn could not be appended');
    }
    busy = false;
    renderBusy();
  }

  async function recallMemory() {
    const sid = currentSession();
    const query = queryInput.value.trim();
    if (query.length === 0) {
      status.textContent = 'Enter a query before recalling.';
      return;
    }
    busy = true;
    renderBusy();
    status.textContent = 'Recalling memory…';
    try {
      const result = await entry.recall({ sessionId: sid, query, scope: scopeSelect.value });
      const items = Array.isArray(result.recalled.items) ? result.recalled.items.length : 0;
      recallOut.setAttribute('data-session-before-turn', String(result.context.beforeTurn));
      recallOut.setAttribute('data-session-recall-items', String(items));
      recallOut.setAttribute('data-session-recall-scope', result.context.scope);
      recallOut.textContent = `Recall before turn ${result.context.beforeTurn} (${result.context.scope}): ${items} item(s)`;
      status.textContent = `Recalled for ${sid} before turn ${result.context.beforeTurn}.`;
    } catch (error) {
      failStatus(error, 'Recall refused', 'the memory could not be recalled');
    }
    busy = false;
    renderBusy();
  }

  load.addEventListener('click', loadSession);
  append.addEventListener('click', appendTurn);
  recall.addEventListener('click', recallMemory);
  renderBusy();
  loadSession();
  return section;
}
