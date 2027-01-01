// The Improve panel: the shell's view of the bounded-edit surface (RRSI /
// SkillOpt).
//
// The host advertises the skill digest and the failed runs to start from. The
// panel proposes a bounded edit through the public improve entry, shows the
// edit operations and the step delta, then runs the paired holdout evaluation
// and prints every trial row, the lift, the accepted/rejected verdict, the
// rejection counter and any suppression. Acceptance is never decided here: the
// entry recomputes the rule and rejects a host answer that disagrees.

import { createImproveEntry } from '../../packages/playground/dist/index.js';

const FALLBACK_ERROR = 'E_PLAYGROUND_ENTRY';

function make(doc, tag, attributes = {}, text = null) {
  const node = doc.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text !== null) node.textContent = text;
  return node;
}

export function createImprovePanel({ doc, transport, digest, failureRunIds, reportError }) {
  const section = make(doc, 'section', {
    'data-shell': 'improve',
    'data-improve-digest': digest,
    'aria-labelledby': 'improve-heading',
  });
  section.append(
    make(doc, 'h2', { id: 'improve-heading' }, 'Improve a skill'),
    make(doc, 'p', {},
      'Start from failed runs. Operon proposes at most two step edits, evaluates them on paired holdout trials and keeps the edit only when it is strictly better, or equal with fewer steps.'),
  );
  const runList = make(doc, 'p', { 'data-improve-runs': '' },
    `Failed runs: ${failureRunIds.length === 0 ? 'none' : failureRunIds.join(', ')}`);
  const propose = make(doc, 'button', { type: 'button', 'data-improve-propose': '' }, 'Propose a bounded edit');
  const evaluate = make(doc, 'button', { type: 'button', 'data-improve-evaluate': '', disabled: '' }, 'Evaluate on holdout');
  const status = make(doc, 'p', {
    role: 'status',
    'data-improve-status': '',
    'aria-live': 'polite',
  }, 'Ready to propose.');
  const proposalHost = make(doc, 'div', { 'data-improve-proposal': '', 'aria-live': 'polite' });
  const evaluationHost = make(doc, 'div', { 'data-improve-evaluation': '', 'aria-live': 'polite' });
  section.append(runList, propose, evaluate, status, proposalHost, evaluationHost);

  let entry;
  try {
    entry = createImproveEntry({ transport });
  } catch (error) {
    status.textContent = `Improve is unavailable: ${error?.code ?? FALLBACK_ERROR}`;
    reportError(error, 'improve entry could not start');
    return section;
  }

  let busy = false;
  let runs = 0;
  function finish(phase) {
    runs += 1;
    section.setAttribute('data-improve-phase', phase);
    section.setAttribute('data-improve-done', String(runs));
  }

  function renderProposal() {
    const state = entry.getState();
    const current = state.proposal;
    proposalHost.replaceChildren();
    if (current === null) return;
    proposalHost.setAttribute('data-improve-edit', current.editId);
    proposalHost.setAttribute('data-improve-steps', `${current.stepsBefore}->${current.stepsAfter}`);
    proposalHost.append(make(doc, 'p', { 'data-improve-edit-id': '' },
      `${current.editId}: ${current.stepsBefore} → ${current.stepsAfter} steps`));
    const list = make(doc, 'ul', { 'aria-label': 'Proposed edit operations' });
    for (const op of current.ops) {
      list.append(make(doc, 'li', {
        'data-improve-op': op.op,
        'data-improve-path': op.path ?? '',
      }, `${op.op}${op.path === undefined ? '' : ` ${op.path}`}`));
    }
    proposalHost.append(list);
  }

  function renderEvaluation() {
    const state = entry.getState();
    const current = state.evaluation;
    evaluationHost.replaceChildren();
    if (current === null) return;
    evaluationHost.setAttribute('data-improve-verdict', String(current.accepted));
    evaluationHost.append(make(doc, 'p', { 'data-improve-rates': '' },
      `baseline ${current.baseline} → candidate ${current.candidate} (${current.stepsBefore} → ${current.stepsAfter} steps)`));
    evaluationHost.append(make(doc, 'p', { 'data-improve-lift': '' },
      `lift ${current.lift} · ${current.reason}`));
    const list = make(doc, 'ul', { 'aria-label': 'Holdout trials' });
    for (const row of current.trials) {
      list.append(make(doc, 'li', {
        'data-improve-trial': String(row.index),
        'data-improve-baseline': String(row.baseline),
        'data-improve-candidate': String(row.candidate),
      }, `trial ${row.index}: ${row.baseline} → ${row.candidate}`));
    }
    evaluationHost.append(list);
    evaluationHost.append(make(doc, 'p', { 'data-improve-rejected': String(current.rejectedCount) },
      `rejections ${current.rejectedCount}${current.suppressed ? ' · suppressed' : ''}`));
    if (current.newDigest !== null) {
      evaluationHost.append(make(doc, 'p', { 'data-improve-new-digest': '' }, `accepted digest ${current.newDigest}`));
    }
  }

  async function runPropose() {
    if (busy) return;
    busy = true;
    propose.disabled = true;
    evaluate.disabled = true;
    status.textContent = 'Proposing…';
    try {
      await entry.propose({ digest, failureRunIds });
      renderProposal();
      evaluate.disabled = false;
      status.textContent = `Proposed ${entry.getState().proposal.editId}`;
      finish('proposed');
    } catch (error) {
      status.textContent = `Proposal refused: ${error?.code ?? FALLBACK_ERROR}`;
      reportError(error, 'edit proposal was refused');
      finish('propose-refused');
    } finally {
      busy = false;
      propose.disabled = false;
    }
  }

  async function runEvaluate() {
    if (busy) return;
    busy = true;
    propose.disabled = true;
    evaluate.disabled = true;
    status.textContent = 'Evaluating on holdout…';
    try {
      const evaluation = await entry.evaluate();
      renderEvaluation();
      const verdict = evaluation.accepted ? `accepted (${evaluation.reason})` : `rejected (${evaluation.reason})`;
      status.textContent = `${verdict}${evaluation.suppressed ? ' — direction suppressed' : ''}`;
      finish(evaluation.accepted ? 'accepted' : 'rejected');
    } catch (error) {
      status.textContent = `Evaluation refused: ${error?.code ?? FALLBACK_ERROR}`;
      reportError(error, 'edit evaluation was refused');
      finish('evaluate-refused');
    } finally {
      busy = false;
      propose.disabled = false;
      evaluate.disabled = entry.getState().proposal === null;
    }
  }

  propose.addEventListener('click', runPropose);
  evaluate.addEventListener('click', runEvaluate);
  if (failureRunIds.length === 0) propose.disabled = true;
  return section;
}
