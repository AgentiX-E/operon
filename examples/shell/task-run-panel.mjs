// The task-run panel: the shell's view of a session task.
//
// A user types a task, the panel submits it through the public task-run entry
// and renders the run the host recorded for it: every step the agent loop took
// with whether it succeeded, the outcome and the usage counters. The panel
// runs nothing itself and decides no outcome: the status, the steps and the
// answer or refusal all come from the host's reply.

import { createTaskRunEntry } from '../../packages/playground/dist/index.js';

const FALLBACK_ERROR = 'E_PLAYGROUND_ENTRY';

function make(doc, tag, attributes = {}, text = null) {
  const node = doc.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text !== null) node.textContent = text;
  return node;
}

export function createTaskRunPanel({ doc, transport, reportError }) {
  const section = make(doc, 'section', {
    'data-shell': 'task-runs',
    'aria-labelledby': 'task-run-heading',
  });
  section.append(
    make(doc, 'h2', { id: 'task-run-heading' }, 'Run a task'),
    make(doc, 'p', {}, 'Submit a task to the session. The host answers with the run it recorded for that task: every step the agent loop took, the outcome and what it cost.'),
  );

  const input = make(doc, 'input', {
    type: 'text',
    id: 'task-run-task',
    'data-task-run-task': '',
    autocomplete: 'off',
  });
  const row = make(doc, 'p', {});
  row.append(make(doc, 'label', { for: 'task-run-task' }, 'Task'), input);

  const submit = make(doc, 'button', { type: 'button', 'data-task-run-submit': '' }, 'Run task');
  const refresh = make(doc, 'button', { type: 'button', 'data-task-run-refresh': '' }, 'Refresh run');
  const status = make(doc, 'p', { role: 'status', 'data-task-run-status': '', 'aria-live': 'polite' },
    'No task submitted yet.');
  const facts = make(doc, 'dl', { 'data-task-run-facts': '' });
  const steps = make(doc, 'ol', { 'data-task-run-steps': '', 'aria-label': 'Run steps' });
  const result = make(doc, 'p', { 'data-task-run-result': '' });
  const resultGroup = make(doc, 'div', { role: 'group', 'aria-label': 'Run result' });
  resultGroup.append(result);
  section.append(row, submit, refresh, status, facts, steps, resultGroup);

  let entry;
  try {
    entry = createTaskRunEntry({ transport });
  } catch (error) {
    status.textContent = `Task runs are unavailable: ${error?.code ?? FALLBACK_ERROR}`;
    reportError(error, 'task-run entry could not start');
    return section;
  }

  let busy = false;
  let runs = 0;
  let detail = null;

  function fact(labelText, value, attribute) {
    const wrapper = make(doc, 'div', {});
    wrapper.append(make(doc, 'dt', {}, labelText));
    wrapper.append(make(doc, 'dd', attribute, value));
    return wrapper;
  }

  function factList() {
    if (detail === null) return [];
    return [
      fact('Run', detail.runId, { 'data-task-run-id': '' }),
      fact('Status', detail.status, { 'data-task-run-state': '' }),
      fact('Requests', String(detail.usage.requests), { 'data-task-run-requests': '' }),
      fact('Tool calls', String(detail.usage.toolCalls), { 'data-task-run-tool-calls': '' }),
      fact('Tokens', String(detail.usage.tokens), { 'data-task-run-tokens': '' }),
    ];
  }

  function describeStep(step) {
    const failed = step.ok ? '' : ' (failed)';
    const detailText = step.detail === undefined ? '' : ` — ${step.detail}`;
    return `${step.index}. ${step.kind} ${step.name}${failed}${detailText}`;
  }

  function renderResult() {
    if (detail === null) {
      result.setAttribute('data-result-kind', '');
      result.textContent = '';
      return;
    }
    if (detail.result !== null) {
      const kind = detail.result.ok ? 'answer' : 'error';
      result.setAttribute('data-result-kind', kind);
      result.textContent = kind === 'answer' ? detail.result.text : `Failed: ${detail.result.text}`;
      return;
    }
    const kind = detail.status === 'cancelled' ? 'cancelled' : 'pending';
    result.setAttribute('data-result-kind', kind);
    result.textContent = kind === 'cancelled'
      ? 'Cancelled before an outcome.'
      : 'The run is still in progress.';
  }

  function render() {
    section.setAttribute('data-task-run', detail === null ? '' : detail.runId);
    section.setAttribute('data-task-status', detail === null ? '' : detail.status);
    facts.replaceChildren(...factList());
    steps.replaceChildren(...(detail === null ? [] : detail.steps.map((step) => make(doc, 'li', {
      'data-task-step': '',
      'data-index': String(step.index),
      'data-kind': step.kind,
      'data-ok': step.ok ? 'true' : 'false',
    }, describeStep(step)))));
    renderResult();
    submit.disabled = busy;
    refresh.disabled = busy || detail === null;
  }

  async function runSubmit() {
    const task = input.value.trim();
    if (task.length === 0) {
      status.textContent = 'Enter a task to run.';
      return;
    }
    busy = true;
    render();
    status.textContent = 'Submitting…';
    try {
      const receipt = await entry.submitTask(task);
      detail = await entry.loadRun(receipt.runId);
      busy = false;
      runs += 1;
      section.setAttribute('data-task-done', String(runs));
      status.textContent = `Loaded ${detail.runId}: ${detail.status}, ${detail.steps.length} step(s).`;
    } catch (error) {
      status.textContent = `Task refused: ${error?.code ?? FALLBACK_ERROR}`;
      reportError(error, 'the task could not be run');
      busy = false;
    }
    render();
  }

  async function runRefresh() {
    if (detail === null || busy) return;
    const runId = detail.runId;
    busy = true;
    render();
    status.textContent = `Refreshing ${runId}…`;
    try {
      detail = await entry.loadRun(runId);
      busy = false;
      status.textContent = `Loaded ${detail.runId}: ${detail.status}, ${detail.steps.length} step(s).`;
    } catch (error) {
      status.textContent = `Refresh refused: ${error?.code ?? FALLBACK_ERROR}`;
      reportError(error, 'the run could not be reloaded');
      busy = false;
    }
    render();
  }

  submit.addEventListener('click', runSubmit);
  refresh.addEventListener('click', runRefresh);
  render();
  return section;
}
