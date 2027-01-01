// The Build panel: the shell's view of the conversational build surface.
//
// The host advertises the agent and session the Build entry works on. The
// panel submits a goal through the public build entry, inspects the run's
// steps, diagnostics, frozen definition and lineage, and offers only the
// actions the entry's phase allows: a replan while diagnostics remain, a
// trigger and an export once the definition is frozen, and a plan diff or a
// rollback between two generations when the run is unmet. The panel never
// decides a phase itself.

import { actionsFor, createBuildEntry } from '../../packages/playground/dist/index.js';

const FALLBACK_ERROR = 'E_PLAYGROUND_ENTRY';

function make(doc, tag, attributes = {}, text = null) {
  const node = doc.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text !== null) node.textContent = text;
  return node;
}

function describeStep(step) {
  if (step !== null && typeof step === 'object' && typeof step.path === 'string') {
    const kind = typeof step.kind === 'string' ? step.kind : 'step';
    return { path: step.path, kind, text: `${kind} ${step.path}` };
  }
  return { path: '', kind: '', text: JSON.stringify(step) };
}

function describeDiagnostic(item) {
  if (item !== null && typeof item === 'object' && typeof item.code === 'string') {
    const path = typeof item.path === 'string' ? item.path : '';
    const message = typeof item.message === 'string' ? ` — ${item.message}` : '';
    return { code: item.code, path, text: `${item.code} ${path}${message}` };
  }
  return { code: '', path: '', text: JSON.stringify(item) };
}

export function createBuildPanel({ doc, transport, agentId, sessionId, reportError }) {
  const section = make(doc, 'section', {
    'data-shell': 'build',
    'data-build-agent': agentId,
    'data-build-session': sessionId,
    'data-build-phase': 'idle',
    'aria-labelledby': 'build-heading',
  });
  section.append(
    make(doc, 'h2', { id: 'build-heading' }, 'Build a workflow'),
    make(doc, 'p', {},
      'Describe the outcome in plain language. Operon plans the steps, reports diagnostics, repairs within a bounded number of rounds and freezes a definition you can trigger.'),
  );
  const goalInput = make(doc, 'input', {
    type: 'text',
    id: 'build-goal',
    'data-build-goal': '',
    autocomplete: 'off',
  });
  const reasonInput = make(doc, 'input', {
    type: 'text',
    id: 'build-reason',
    'data-build-reason': '',
    autocomplete: 'off',
  });
  const fromInput = make(doc, 'input', { type: 'number', min: '1', value: '1', 'data-build-diff-from': '' });
  const toInput = make(doc, 'input', { type: 'number', min: '1', value: '2', 'data-build-diff-to': '' });
  const rollbackInput = make(doc, 'input', {
    type: 'number',
    min: '1',
    value: '1',
    id: 'build-rollback-generation',
    'data-build-rollback-generation': '',
  });
  const goalRow = make(doc, 'p', {});
  goalRow.append(make(doc, 'label', { for: 'build-goal' }, 'Goal'), goalInput);
  const reasonRow = make(doc, 'p', {});
  reasonRow.append(make(doc, 'label', { for: 'build-reason' }, 'Replan reason'), reasonInput);
  const diffRow = make(doc, 'p', {});
  diffRow.append(
    make(doc, 'label', { for: 'build-diff-from' }, 'Compare generations'),
    fromInput,
    toInput,
  );
  fromInput.setAttribute('id', 'build-diff-from');
  toInput.setAttribute('aria-label', 'To generation');
  const rollbackRow = make(doc, 'p', {});
  rollbackRow.append(
    make(doc, 'label', { for: 'build-rollback-generation' }, 'Roll back to generation'),
    rollbackInput,
  );

  const submit = make(doc, 'button', { type: 'button', 'data-build-submit': '' }, 'Plan');
  const inspect = make(doc, 'button', { type: 'button', 'data-build-inspect': '', disabled: '' }, 'Inspect run');
  const replan = make(doc, 'button', { type: 'button', 'data-build-replan': '', disabled: '' }, 'Replan');
  const trigger = make(doc, 'button', { type: 'button', 'data-build-trigger': '', disabled: '' }, 'Trigger run');
  const diff = make(doc, 'button', { type: 'button', 'data-build-diff': '', disabled: '' }, 'Show plan diff');
  const exportButton = make(doc, 'button', { type: 'button', 'data-build-export': '', disabled: '' }, 'Export definition');
  const rollbackButton = make(doc, 'button', { type: 'button', 'data-build-rollback': '', disabled: '' }, 'Roll back');
  const status = make(doc, 'p', {
    role: 'status',
    'data-build-status': '',
    'aria-live': 'polite',
  }, 'Ready to plan.');
  const stateHost = make(doc, 'dl', { 'data-build-state': '', 'aria-live': 'polite' });
  const stepsHost = make(doc, 'ul', { 'data-build-steps': '', 'aria-label': 'Planned steps' });
  const diagnosticsHost = make(doc, 'ul', { 'data-build-diagnostics': '', 'aria-label': 'Diagnostics' });
  const diffHost = make(doc, 'ul', { 'data-build-changes': '', 'aria-label': 'Plan changes' });
  const exportHost = make(doc, 'p', { 'data-build-export-result': '', 'aria-live': 'polite' });
  section.append(
    goalRow,
    submit,
    inspect,
    reasonRow,
    replan,
    trigger,
    exportButton,
    exportHost,
    diffRow,
    diff,
    rollbackRow,
    rollbackButton,
    status,
    stateHost,
    stepsHost,
    diagnosticsHost,
    diffHost,
  );

  let entry;
  try {
    entry = createBuildEntry({ transport, agentId, sessionId });
  } catch (error) {
    status.textContent = `Build is unavailable: ${error?.code ?? FALLBACK_ERROR}`;
    reportError(error, 'build entry could not start');
    return section;
  }

  let busy = false;
  let runs = 0;
  let triggered = '';
  let exported = '';
  let rolledBack = '';

  function fact(label, value, attribute) {
    const wrapper = make(doc, 'div', {});
    wrapper.append(make(doc, 'dt', {}, label));
    const value_ = make(doc, 'dd', attribute, value);
    wrapper.append(value_);
    return wrapper;
  }

  function allowedActions() {
    try {
      return actionsFor(entry.getState().phase);
    } catch {
      return [];
    }
  }

  function render() {
    const state = entry.getState();
    const actions = allowedActions();
    section.setAttribute('data-build-phase', state.phase);
    if (triggered.length > 0) section.setAttribute('data-build-triggered', triggered);
    else section.removeAttribute('data-build-triggered');
    if (exported.length > 0) section.setAttribute('data-build-exported', exported);
    else section.removeAttribute('data-build-exported');
    if (rolledBack.length > 0) section.setAttribute('data-build-rolled-back-to', rolledBack);
    else section.removeAttribute('data-build-rolled-back-to');
    stateHost.replaceChildren(
      fact('Phase', state.phase, { 'data-build-phase-label': '' }),
      fact('Run', state.runId ?? 'none', { 'data-build-run': '' }),
      fact('Tokens', String(state.usedTokens), { 'data-build-tokens': '' }),
      fact('Generation', String(state.generation), { 'data-build-generation': '' }),
      fact('Definition', state.definitionDigest ?? 'none', { 'data-build-definition': '' }),
      fact('Repair rounds', String(state.repairRounds), { 'data-build-repair-rounds': '' }),
    );
    stepsHost.replaceChildren(...state.steps.map((step) => {
      const described = describeStep(step);
      return make(doc, 'li', {
        'data-build-step': '',
        'data-build-step-path': described.path,
        'data-build-step-kind': described.kind,
      }, described.text);
    }));
    diagnosticsHost.replaceChildren(...state.diagnostics.map((item) => {
      const described = describeDiagnostic(item);
      return make(doc, 'li', {
        'data-build-diagnostic': '',
        'data-build-code': described.code,
        'data-build-path': described.path,
      }, described.text);
    }));
    inspect.disabled = busy || state.runId === null;
    replan.disabled = busy || !actions.includes('replan');
    trigger.disabled = busy || !actions.includes('trigger-run');
    diff.disabled = busy || !actions.includes('view-plan-diff');
    exportButton.disabled = busy || !actions.includes('export') || state.runId === null;
    rollbackButton.disabled = busy || !actions.includes('rollback') || state.runId === null;
    submit.disabled = busy;
  }

  function finish(action, text) {
    runs += 1;
    section.setAttribute('data-build-done', String(runs));
    section.setAttribute('data-build-last', action);
    status.textContent = text;
    render();
  }

  async function runSubmit() {
    const goal = goalInput.value.trim();
    if (goal.length === 0) {
      status.textContent = 'Enter a goal to plan.';
      return;
    }
    busy = true;
    render();
    status.textContent = 'Planning…';
    try {
      await entry.submit(goal);
      const state = await entry.inspect();
      triggered = '';
      exported = '';
      rolledBack = '';
      exportHost.textContent = '';
      busy = false;
      finish('planned', `Planned ${state.runId}: ${state.phase}`);
    } catch (error) {
      status.textContent = `Planning refused: ${error?.code ?? FALLBACK_ERROR}`;
      reportError(error, 'build goal was refused');
      busy = false;
      render();
    }
  }

  async function runInspect() {
    busy = true;
    render();
    status.textContent = 'Inspecting…';
    try {
      const state = await entry.inspect();
      busy = false;
      finish('inspected', `Inspected ${state.runId}: ${state.phase}`);
    } catch (error) {
      status.textContent = `Inspect refused: ${error?.code ?? FALLBACK_ERROR}`;
      reportError(error, 'build run could not be inspected');
      busy = false;
      render();
    }
  }

  async function runReplan() {
    const reason = reasonInput.value.trim();
    if (reason.length === 0) {
      status.textContent = 'Enter a reason to replan.';
      return;
    }
    busy = true;
    render();
    status.textContent = 'Replanning…';
    try {
      const result = await entry.replan({ reason });
      busy = false;
      finish('replanned', `Replanned ${String(result.runId ?? entry.getState().runId)}: ${String(result.reason ?? reason)}`);
    } catch (error) {
      status.textContent = `Replan refused: ${error?.code ?? FALLBACK_ERROR}`;
      reportError(error, 'build replan was refused');
      busy = false;
      render();
    }
  }

  async function runTrigger() {
    busy = true;
    render();
    status.textContent = 'Triggering…';
    try {
      const result = await entry.trigger();
      triggered = String(result.runId ?? entry.getState().runId ?? '');
      busy = false;
      finish('triggered', `Triggered ${triggered}`);
    } catch (error) {
      status.textContent = `Trigger refused: ${error?.code ?? FALLBACK_ERROR}`;
      reportError(error, 'build run could not be triggered');
      busy = false;
      render();
    }
  }

  async function runDiff() {
    busy = true;
    render();
    status.textContent = 'Comparing generations…';
    try {
      const result = await entry.planDiff({
        from: Number(fromInput.value),
        to: Number(toInput.value),
      });
      diffHost.replaceChildren(...result.changes.map((change) => make(doc, 'li', {
        'data-build-change': '',
      }, JSON.stringify(change))));
      busy = false;
      finish('diffed', `Compared generations ${result.from} → ${result.to}: ${result.changes.length} change(s)`);
    } catch (error) {
      status.textContent = `Diff refused: ${error?.code ?? FALLBACK_ERROR}`;
      reportError(error, 'plan diff was refused');
      busy = false;
      render();
    }
  }

  async function runExport() {
    busy = true;
    render();
    status.textContent = 'Exporting…';
    try {
      const result = await entry.exportDefinition();
      const exportedSteps = Array.isArray(result.steps) ? result.steps.length : 0;
      exported = String(result.definitionDigest ?? '');
      exportHost.textContent = `definition ${exported} · ${exportedSteps} step(s)`;
      busy = false;
      finish('exported', `Exported ${exported}: ${exportedSteps} step(s)`);
    } catch (error) {
      status.textContent = `Export refused: ${error?.code ?? FALLBACK_ERROR}`;
      reportError(error, 'build definition could not be exported');
      busy = false;
      render();
    }
  }

  async function runRollback() {
    const toGeneration = Number(rollbackInput.value);
    if (!Number.isInteger(toGeneration) || toGeneration < 1) {
      status.textContent = 'Enter a generation to roll back to.';
      return;
    }
    busy = true;
    render();
    status.textContent = 'Rolling back…';
    try {
      const result = await entry.rollback({ toGeneration });
      rolledBack = String(result.generation ?? toGeneration);
      busy = false;
      finish('rolled-back', `Rolled back ${String(result.runId ?? entry.getState().runId)} to generation ${rolledBack}`);
    } catch (error) {
      status.textContent = `Rollback refused: ${error?.code ?? FALLBACK_ERROR}`;
      reportError(error, 'build rollback was refused');
      busy = false;
      render();
    }
  }

  submit.addEventListener('click', runSubmit);
  inspect.addEventListener('click', runInspect);
  replan.addEventListener('click', runReplan);
  trigger.addEventListener('click', runTrigger);
  diff.addEventListener('click', runDiff);
  exportButton.addEventListener('click', runExport);
  rollbackButton.addEventListener('click', runRollback);
  render();
  return section;
}
