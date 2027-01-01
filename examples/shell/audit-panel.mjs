// The Audit panel: the shell's view of an exported workflow audit trail.
//
// The host lists the trails it can show and verifies each one with the product
// verifier; the panel loads one through the public audit entry and replays its
// entries one event at a time. A trail whose chain is broken is still shown —
// the badge names the sequence position and reason the verifier reported —
// because hiding a tampered trail would hide the finding this panel exists to
// display. The panel verifies nothing itself: every verdict, trace and entry
// comes from the host's reply.

import { createAuditEntry } from '../../packages/playground/dist/index.js';

const FALLBACK_ERROR = 'E_PLAYGROUND_ENTRY';

function make(doc, tag, attributes = {}, text = null) {
  const node = doc.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text !== null) node.textContent = text;
  return node;
}

function verifyText(verify) {
  return verify.ok
    ? `chain verified through seq ${verify.seq}`
    : `chain broken at seq ${verify.seq} (${verify.reason})`;
}

function traceText(trace) {
  const spans = trace.spans.length;
  const ended = trace.endedSeq === null ? 'not ended' : `seq ${trace.endedSeq}`;
  return `trace: ${trace.status}, started seq ${trace.startedSeq ?? 'none'}, ended ${ended}, ${spans} step${spans === 1 ? '' : 's'}, ${trace.retries} retr${trace.retries === 1 ? 'y' : 'ies'}`;
}

export function createAuditPanel({ doc, transport, reportError }) {
  const section = make(doc, 'section', {
    'data-shell': 'audit',
    'aria-labelledby': 'audit-heading',
  });
  section.append(
    make(doc, 'h2', { id: 'audit-heading' }, 'Audit a trail'),
    make(doc, 'p', {}, 'Pick a run whose audit trail the host exported. The panel verifies the hash chain and lets you replay its events one by one.'),
  );

  const label = make(doc, 'label', { for: 'audit-trail' }, 'Run');
  const select = make(doc, 'select', { id: 'audit-trail', 'data-audit-trail': '' });
  const load = make(doc, 'button', { type: 'button', 'data-audit-load': '' }, 'Load trail');
  const status = make(doc, 'p', { role: 'status', 'data-audit-status': '', 'aria-live': 'polite' },
    'No trail loaded yet.');
  const verify = make(doc, 'p', { role: 'status', 'data-audit-verify': '', 'aria-live': 'polite' });
  const trace = make(doc, 'p', { 'data-audit-trace': '' });

  const controls = make(doc, 'div', { 'data-audit-controls': '', role: 'group', 'aria-label': 'Replay controls' });
  const first = make(doc, 'button', { type: 'button', 'data-audit-first': '' }, 'First');
  const previous = make(doc, 'button', { type: 'button', 'data-audit-prev': '' }, 'Previous');
  const next = make(doc, 'button', { type: 'button', 'data-audit-next': '' }, 'Next');
  const last = make(doc, 'button', { type: 'button', 'data-audit-last': '' }, 'Last');
  const position = make(doc, 'p', { 'data-audit-position': '', 'aria-live': 'polite' }, 'No event selected.');
  controls.append(first, previous, next, last);

  const entries = make(doc, 'ol', { 'data-audit-entries': '', 'aria-label': 'Audit entries' });
  const detail = make(doc, 'pre', { 'data-audit-detail': '' });
  const detailGroup = make(doc, 'div', { role: 'group', 'aria-label': 'Selected event' });
  detailGroup.append(detail);

  section.append(label, select, load, status, verify, trace, controls, position, entries, detailGroup);

  let entry;
  try {
    entry = createAuditEntry({ transport });
  } catch (error) {
    status.textContent = `Audit is unavailable: ${error?.code ?? FALLBACK_ERROR}`;
    reportError(error, 'audit entry could not start');
    return section;
  }

  let trail = null;
  let at = 0;
  let runs = 0;

  function render() {
    const total = trail === null ? 0 : trail.entries.length;
    section.setAttribute('data-audit-run', trail === null ? '' : trail.runId);
    verify.setAttribute('data-audit-verify', trail === null ? 'none' : (trail.verify.ok ? 'ok' : 'broken'));
    if (trail !== null) {
      verify.setAttribute('data-audit-reason', trail.verify.reason ?? '');
      verify.textContent = verifyText(trail.verify);
      trace.textContent = traceText(trail.trace);
    } else {
      verify.removeAttribute('data-audit-reason');
      verify.textContent = '';
      trace.textContent = '';
    }
    entries.replaceChildren();
    for (let index = 0; index < total; index += 1) {
      const record = trail.entries[index];
      const row = make(doc, 'li', {
        'data-audit-entry': '',
        'data-seq': String(record.seq),
        'data-type': record.type,
        'aria-current': index === at - 1 ? 'true' : 'false',
      }, `${record.seq}. ${record.type} (${record.runId})`);
      entries.append(row);
    }
    const current = at > 0 && trail !== null ? trail.entries[at - 1] : null;
    position.textContent = current === null
      ? 'No event selected.'
      : `event ${at} of ${total}: seq ${current.seq} ${current.type}`;
    detail.textContent = current === null
      ? ''
      : JSON.stringify({
        seq: current.seq, runId: current.runId, type: current.type,
        prev: current.prev, digest: current.digest, data: current.data,
      }, null, 2);
    const multiple = total > 1;
    first.disabled = !multiple || at <= 1;
    previous.disabled = !multiple || at <= 1;
    next.disabled = !multiple || at >= total;
    last.disabled = !multiple || at >= total;
    load.disabled = select.options.length === 0;
  }

  function move(to) {
    if (trail === null) return;
    at = Math.min(Math.max(to, trail.entries.length === 0 ? 0 : 1), trail.entries.length);
    render();
  }

  async function loadTrails() {
    try {
      const trails = await entry.listTrails();
      select.replaceChildren();
      for (const summary of trails) {
        const option = make(doc, 'option', {
          value: summary.runId,
          'data-status': summary.status,
        }, `${summary.runId} — ${summary.entries} entries, ${summary.verify.ok ? 'verified' : 'broken'}`);
        select.append(option);
      }
      load.disabled = trails.length === 0;
      status.textContent = trails.length === 0
        ? 'The host exposes no audit trail.'
        : 'Choose a run and load its trail.';
    } catch (error) {
      load.disabled = true;
      status.textContent = `Trails unavailable: ${error?.code ?? FALLBACK_ERROR}`;
      reportError(error, 'trails could not be loaded');
    }
  }

  async function runLoad() {
    const chosen = select.selectedOptions ? select.selectedOptions[0] : null;
    if (!chosen) return;
    load.disabled = true;
    status.textContent = 'Loading trail…';
    try {
      trail = await entry.loadTrail(chosen.value);
      at = trail.entries.length;
      render();
      status.textContent = trail.verify.ok
        ? `Loaded ${trail.runId}: ${trail.entries.length} entries, chain intact.`
        : `Loaded ${trail.runId}: ${trail.entries.length} entries, chain broken at seq ${trail.verify.seq} (${trail.verify.reason}).`;
      runs += 1;
      section.setAttribute('data-audit-done', String(runs));
    } catch (error) {
      status.textContent = `Refused: ${error?.code ?? FALLBACK_ERROR}`;
      reportError(error, 'the trail could not be loaded');
      load.disabled = select.options.length === 0;
    }
  }

  first.addEventListener('click', () => move(1));
  previous.addEventListener('click', () => move(at - 1));
  next.addEventListener('click', () => move(at + 1));
  last.addEventListener('click', () => move(trail === null ? 0 : trail.entries.length));
  load.addEventListener('click', runLoad);
  render();
  loadTrails();
  return section;
}
