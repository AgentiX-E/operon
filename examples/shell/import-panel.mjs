// The Import panel: the shell's view of the Resource2Skill surface.
//
// The host lists the resources it is willing to import; the user picks one and
// the panel posts it through the public import entry, which calls the host's
// `/skills/resources:ingest` route with an envelope. The panel prints the
// extractor progress, every quality-gate outcome the host returned (in the
// closed order safety → executability → completeness → lift), and the wiki
// nodes the host reports afterwards. It validates nothing itself beyond the
// entry's own contract and reports every failure as its named code.

import { createImportEntry } from '../../packages/playground/dist/index.js';

const FALLBACK_ERROR = 'E_PLAYGROUND_ENTRY';

function make(doc, tag, attributes = {}, text = null) {
  const node = doc.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text !== null) node.textContent = text;
  return node;
}

function readResources(envelope) {
  const first = envelope?.results?.[0];
  const list = first && typeof first === 'object' ? first.resources : null;
  if (!Array.isArray(list)) return [];
  return list.filter((row) => row && typeof row.uri === 'string' && row.uri.length > 0
    && typeof row.kind === 'string' && row.title !== undefined);
}

export function createImportPanel({ doc, transport, reportError }) {
  const section = make(doc, 'section', {
    'data-shell': 'import',
    'aria-labelledby': 'import-heading',
  });
  section.append(
    make(doc, 'h2', { id: 'import-heading' }, 'Import a resource'),
    make(doc, 'p', {}, 'Pick a resource the host offers. Operon runs the extractors, derives a skill candidate and evaluates the quality gates.'),
  );

  const label = make(doc, 'label', { for: 'import-resource' }, 'Resource');
  const select = make(doc, 'select', { id: 'import-resource', 'data-import-resource': '' });
  const submit = make(doc, 'button', { type: 'button', 'data-import-submit': '' }, 'Import');
  const status = make(doc, 'p', {
    role: 'status',
    'data-import-status': '',
    'aria-live': 'polite',
  }, 'No resource imported yet.');
  const extractors = make(doc, 'ul', { 'data-import-extractors': '', 'aria-label': 'Extractors' });
  const items = make(doc, 'ul', { 'data-import-items': '', 'aria-label': 'Candidate skills' });
  const wiki = make(doc, 'ul', { 'data-import-wiki': '', 'aria-label': 'Wiki nodes' });
  section.append(label, select, submit, status, extractors, items, wiki);

  let entry;
  try {
    entry = createImportEntry({ transport });
  } catch (error) {
    status.textContent = `Import is unavailable: ${error?.code ?? FALLBACK_ERROR}`;
    reportError(error, 'import entry could not start');
    return section;
  }

  let busy = false;
  let runs = 0;

  function renderState(state) {
    section.setAttribute('data-import-phase', String(state.phase));
    extractors.replaceChildren();
    for (const [kind, entryState] of Object.entries(state.extractors ?? {})) {
      extractors.append(make(doc, 'li', {
        'data-import-extractor': kind,
        'data-status': String(entryState.status),
      }, `${kind}: ${entryState.status} (${entryState.produced})`));
    }
    items.replaceChildren();
    for (const item of state.items ?? []) {
      const row = make(doc, 'li', {
        'data-import-item': '',
        'data-accepted': String(item.accepted),
        'data-refusal': item.refusal ?? '',
      });
      row.append(make(doc, 'span', {}, item.path));
      const gates = make(doc, 'ul', { 'aria-label': `Gates for ${item.path}` });
      for (const gate of item.gates) {
        gates.append(make(doc, 'li', {
          'data-import-gate': gate.gate,
          'data-passed': String(gate.passed),
        }, gate.passed ? `${gate.gate}: pass` : `${gate.gate}: ${gate.code}`));
      }
      row.append(gates);
      items.append(row);
    }
  }

  function renderWiki(nodes) {
    wiki.replaceChildren();
    for (const node of nodes) {
      wiki.append(make(doc, 'li', { 'data-import-wiki-node': node.path }, node.path));
    }
  }

  async function loadResources() {
    try {
      const envelope = await transport.requestEnvelope({ method: 'GET', path: '/skills/resources' });
      const resources = readResources(envelope);
      select.replaceChildren();
      for (const resource of resources) {
        const option = make(doc, 'option', { value: resource.uri, 'data-kind': resource.kind }, `${resource.title} (${resource.kind})`);
        select.append(option);
      }
      select.disabled = resources.length === 0;
      submit.disabled = resources.length === 0;
      status.textContent = resources.length === 0 ? 'The host offers no importable resource.' : 'Choose a resource and import it.';
    } catch (error) {
      select.disabled = true;
      submit.disabled = true;
      status.textContent = `Resources unavailable: ${error?.code ?? FALLBACK_ERROR}`;
      reportError(error, 'resources could not be loaded');
    }
  }

  async function runImport() {
    if (busy) return;
    const chosen = select.selectedOptions ? select.selectedOptions[0] : null;
    if (!chosen) return;
    busy = true;
    submit.disabled = true;
    status.textContent = 'Importing…';
    try {
      const state = await entry.ingest({
        uri: chosen.value,
        kind: chosen.getAttribute('data-kind') ?? '',
      });
      renderState(state);
      let nodes = [];
      try {
        nodes = await entry.viewWiki({ path: 'skills' });
      } catch (error) {
        reportError(error, 'wiki lookup failed');
      }
      renderWiki(nodes);
      const accepted = (state.items ?? []).filter((item) => item.accepted).length;
      status.textContent = `${state.phase}: ${state.uri} — ${accepted}/${(state.items ?? []).length} candidates accepted`;
      runs += 1;
      section.setAttribute('data-import-done', String(runs));
    } catch (error) {
      section.setAttribute('data-import-phase', 'refused');
      status.textContent = `Refused: ${error?.code ?? FALLBACK_ERROR}`;
      reportError(error, 'the import was refused');
      runs += 1;
      section.setAttribute('data-import-done', String(runs));
    } finally {
      busy = false;
      submit.disabled = select.options.length === 0;
    }
  }

  submit.addEventListener('click', runImport);
  loadResources();
  return section;
}
