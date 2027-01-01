// The Learn panel: the shell's view of the SkillLens surface.
//
// The panel lists the host's run history, lets the user pick runs to induce a
// candidate from and shows everything the host returned for that candidate:
// the candidate digest, each step with its yes/total support, the held-out
// with/without comparison and the named refusal when there is one. The client
// entry decides whether the candidate may be registered; registration only
// happens after the user supplies the host-issued review token and is sent
// through the entry's `register` call with the holdout evidence.

import { createLearnEntry } from '../../packages/playground/dist/index.js';

const FALLBACK_ERROR = 'E_PLAYGROUND_ENTRY';

function make(doc, tag, attributes = {}, text = null) {
  const node = doc.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text !== null) node.textContent = text;
  return node;
}

export function createLearnPanel({ doc, transport, agentId, reportError }) {
  const section = make(doc, 'section', {
    'data-shell': 'learn',
    'aria-labelledby': 'learn-heading',
  });
  section.append(
    make(doc, 'h2', { id: 'learn-heading' }, 'Learn a skill from runs'),
    make(doc, 'p', {}, 'Pick runs the agent completed. Operon induces a candidate, shows each step support and the held-out comparison, and registers it only with your approval.'),
  );

  const history = make(doc, 'ul', { 'data-learn-history': '', 'aria-label': 'Run history' });
  const induce = make(doc, 'button', { type: 'button', 'data-learn-induce': '' }, 'Induce candidate');
  const status = make(doc, 'p', {
    role: 'status',
    'data-learn-status': '',
    'aria-live': 'polite',
  }, 'Loading run history…');
  const candidate = make(doc, 'div', { 'data-learn-candidate': '', 'aria-live': 'polite' });
  const tokenLabel = make(doc, 'label', { for: 'learn-review-token' }, 'Review token');
  const token = make(doc, 'input', {
    id: 'learn-review-token',
    type: 'password',
    autocomplete: 'off',
    'data-learn-token': '',
    placeholder: 'Paste the review token',
  });
  const approve = make(doc, 'button', { type: 'button', 'data-learn-approve': '', disabled: '' }, 'Approve and register');
  section.append(history, induce, status, candidate, tokenLabel, token, approve);

  let entry;
  try {
    entry = createLearnEntry({ transport, agentId });
  } catch (error) {
    status.textContent = `Learn is unavailable: ${error?.code ?? FALLBACK_ERROR}`;
    reportError(error, 'learn entry could not start');
    return section;
  }

  let busy = false;
  let runs = 0;
  function finish(phase) {
    runs += 1;
    section.setAttribute('data-learn-phase', phase);
    section.setAttribute('data-learn-done', String(runs));
  }

  function renderCandidate() {
    const state = entry.getState();
    candidate.replaceChildren();
    const current = state.candidate;
    if (current === null) {
      approve.disabled = true;
      return;
    }
    candidate.setAttribute('data-learn-verdict', String(state.verdict));
    candidate.setAttribute('data-learn-refusal', state.refusal ?? '');
    candidate.append(make(doc, 'p', { 'data-learn-digest': '' }, current.digest));
    const steps = make(doc, 'ul', { 'aria-label': 'Candidate steps' });
    for (const step of current.steps) {
      steps.append(make(doc, 'li', {
        'data-learn-step': step.kind,
        'data-learn-support': step.supportLabel,
      }, `${step.kind}: ${step.supportLabel}`));
    }
    candidate.append(steps);
    candidate.append(make(doc, 'p', { 'data-learn-holdout': '' },
      `holdout with ${current.holdout.with} / without ${current.holdout.without}`));
    if (state.refusal !== null) {
      candidate.append(make(doc, 'p', { 'data-learn-refusal-text': '' }, `refused: ${state.refusal}`));
    }
    approve.disabled = state.verdict !== 'candidate' || token.value.length === 0;
  }

  function renderHistory(rows) {
    history.replaceChildren();
    for (const run of rows) {
      const item = make(doc, 'li', { 'data-learn-run': run.runId, 'data-learn-lsn': String(run.lsn) });
      const label = make(doc, 'label');
      const box = make(doc, 'input', { type: 'checkbox', value: run.runId });
      label.append(box, make(doc, 'span', {}, `${run.runId} (lsn ${run.lsn}${run.outcome === null ? '' : `, ${run.outcome}`})`));
      item.append(label);
      history.append(item);
    }
  }

  async function load() {
    try {
      const rows = await entry.listHistory();
      renderHistory(rows);
      status.textContent = rows.length === 0 ? 'The agent has no recorded runs.' : 'Select runs and induce a candidate.';
      induce.disabled = rows.length === 0;
    } catch (error) {
      induce.disabled = true;
      status.textContent = `History unavailable: ${error?.code ?? FALLBACK_ERROR}`;
      reportError(error, 'run history could not be loaded');
    }
  }

  async function runInduce() {
    if (busy) return;
    busy = true;
    induce.disabled = true;
    approve.disabled = true;
    status.textContent = 'Inducing a candidate…';
    try {
      const chosen = [...history.querySelectorAll('input[type="checkbox"]:checked')].map((box) => box.value);
      entry.select(chosen);
      await entry.induce();
      renderCandidate();
      const state = entry.getState();
      const current = state.candidate;
      status.textContent = `Candidate ${current?.digest ?? ''} — ${state.verdict}${state.refusal === null ? '' : ` (${state.refusal})`}`;
      finish(state.verdict === 'candidate' ? 'candidate' : 'refused');
    } catch (error) {
      status.textContent = `Refused: ${error?.code ?? FALLBACK_ERROR}`;
      reportError(error, 'candidate induction was refused');
      finish('refused');
    } finally {
      busy = false;
      induce.disabled = false;
    }
  }

  async function runApprove() {
    if (busy) return;
    busy = true;
    approve.disabled = true;
    status.textContent = 'Registering…';
    try {
      const state = entry.getState();
      if (state.candidate === null) throw new Error('no candidate');
      const result = await entry.register({
        reviewToken: token.value,
        evidence: { holdout: state.candidate.holdout },
      });
      renderCandidate();
      status.textContent = `Registered ${String(result.digest)}`;
      finish('registered');
    } catch (error) {
      status.textContent = `Registration refused: ${error?.code ?? FALLBACK_ERROR}`;
      reportError(error, 'registration was refused');
      finish('register-refused');
    } finally {
      busy = false;
      approve.disabled = entry.getState().verdict !== 'candidate' || token.value.length === 0;
    }
  }

  token.addEventListener('input', () => {
    approve.disabled = entry.getState().verdict !== 'candidate' || token.value.length === 0;
  });
  induce.addEventListener('click', runInduce);
  approve.addEventListener('click', runApprove);
  load();
  return section;
}
