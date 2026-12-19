// Definition validation and compilation to a flat, step-addressable program.
//
// Validation reports every structural defect with an `instancePath`; nothing
// throws on malformed input. Compilation flattens the twelve closed task kinds
// into instructions with resolved jumps, so execution never looks a task up by
// name and never re-parses the document.

import { TASK_KINDS } from '@agentix-e/operon-specs';
import { hash } from './hash.mjs';
import { WorkflowError, WORKFLOW_ERRORS } from './errors.mjs';

const SHARED_KEYS = new Set(['name', 'if', 'then', 'with', 'output', 'metadata', 'timeout', ...TASK_KINDS]);
const RUN_FORMS = ['workflow', 'container', 'script', 'shell'];
const PINNED_IMAGE = /^[^@]+@sha256:[0-9a-f]{64}$/;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isArgv = (value) => Array.isArray(value) && value.every((arg) => typeof arg === 'string');

export function entryOf(task) {
  const kind = TASK_KINDS.find((k) => k in task) ?? null;
  return [kind, kind ? task[kind] : undefined];
}

export function validateDefinition(definition) {
  const errors = [];
  const add = (path, message, code = WORKFLOW_ERRORS.DEFINITION_INVALID) => {
    errors.push({ path, code, message });
  };
  if (!isObject(definition)) {
    add('/', 'definition must be an object');
    return { ok: false, errors };
  }
  validateDocument(definition.document, add);
  if (!Array.isArray(definition.do) || definition.do.length === 0) {
    add('/do', 'do must be a non-empty array');
    return { ok: false, errors };
  }
  validateList(definition.do, '/do', add);
  const names = new Set();
  collectNames(definition.do, '/do', names, add);
  checkTargets(definition.do, '/do', names, add);
  return { ok: errors.length === 0, errors };
}

function validateDocument(doc, add) {
  if (!isObject(doc)) {
    add('/document', 'document is required');
    return;
  }
  for (const key of ['dsl', 'namespace', 'name', 'version']) {
    if (typeof doc[key] !== 'string' || doc[key] === '') {
      add(`/document/${key}`, `${key} must be a non-empty string`);
    }
  }
  if (typeof doc.dsl === 'string' && doc.dsl !== '' && doc.dsl !== '1.1.0') {
    add('/document/dsl', 'only dsl 1.1.0 is accepted');
  }
}

function validateList(tasks, base, add) {
  tasks.forEach((task, i) => validateTask(task, `${base}/${i}`, add));
}

function validateTask(task, path, add) {
  if (!isObject(task)) {
    add(path, 'task must be an object');
    return;
  }
  for (const key of Object.keys(task)) {
    if (!SHARED_KEYS.has(key)) add(`${path}/${key}`, `unknown task field ${key}`);
  }
  const [kind, body] = entryOf(task);
  if (kind === null) {
    add(path, `task has no recognised kind (${TASK_KINDS.join(', ')})`, WORKFLOW_ERRORS.UNKNOWN_TASK);
    return;
  }
  if (task.timeout !== undefined) {
    const after = typeof task.timeout === 'string' ? task.timeout : task.timeout?.after;
    if (typeof after !== 'string' || !/^PT\d+S$/.test(after)) {
      add(`${path}/timeout`, 'timeout.after must be an ISO-8601 duration of whole seconds (PT<n>S)');
    }
  }
  if (task.if !== undefined && typeof task.if !== 'string') add(`${path}/if`, 'if must be an expression string');

  switch (kind) {
    case 'set':
      if (!isObject(body)) add(`${path}/set`, 'set must be an object of bindings');
      return;
    case 'call':
      if (typeof body !== 'string') add(`${path}/call`, 'call must name a registered function');
      return;
    case 'raise':
      if (!isObject(body) || typeof body.type !== 'string') add(`${path}/raise/type`, 'raise.type must be a string');
      return;
    case 'wait':
      if (!isObject(body) || typeof body.for !== 'string') add(`${path}/wait/for`, 'wait.for must name an event key');
      return;
    case 'emit':
      if (!isObject(body) || !isObject(body.event) || typeof body.event.type !== 'string') {
        add(`${path}/emit/event/type`, 'emit.event.type must be a string');
      }
      return;
    case 'listen':
      if (!isObject(body) || (!body.on && !body.until)) {
        add(`${path}/listen/on`, 'listen needs `on` (event) or `until` (condition)');
      } else if (body.on && (!isObject(body.on) || typeof body.on.type !== 'string')) {
        add(`${path}/listen/on/type`, 'listen.on.type must be a string');
      }
      return;
    case 'switch':
      if (!isObject(body) || !Array.isArray(body.cases)) add(`${path}/switch/cases`, 'cases must be an array');
      else {
        body.cases.forEach((branch, j) => {
          if (!isObject(branch) || typeof branch.when !== 'string') {
            add(`${path}/switch/cases/${j}/when`, 'when must be an expression');
          }
          if (!isObject(branch) || typeof branch.then !== 'string' || branch.then === '') {
            add(`${path}/switch/cases/${j}/then`, 'then must name a step');
          }
        });
      }
      return;
    case 'for':
      if (!isObject(body) || !Array.isArray(body.do)) add(`${path}/for/do`, 'for.do must be an array');
      else validateList(body.do, `${path}/for/do`, add);
      if (!isObject(body) || typeof body.in !== 'string') add(`${path}/for/in`, 'for.in must be an expression');
      if (!isObject(body) || typeof body.each !== 'string' || body.each === '') add(`${path}/for/each`, 'for.each must name the loop variable');
      return;
    case 'do':
      if (!Array.isArray(body)) add(`${path}/do`, 'do must be an array');
      else validateList(body, `${path}/do`, add);
      return;
    case 'try':
      if (!isObject(body) || !Array.isArray(body.do)) add(`${path}/try/do`, 'try.do must be an array');
      else validateList(body.do, `${path}/try/do`, add);
      if (isObject(body) && body.catch !== undefined) {
        if (!isObject(body.catch)) add(`${path}/try/catch`, 'try.catch must be a task');
        else validateList([body.catch], `${path}/try/catch`, add);
      }
      return;
    case 'fork':
      if (!isObject(body) || !Array.isArray(body.branches) || body.branches.length === 0) {
        add(`${path}/fork/branches`, 'fork.branches must be a non-empty array');
        return;
      }
      body.branches.forEach((branch, j) => {
        if (!Array.isArray(branch)) add(`${path}/fork/branches/${j}`, 'fork branch must be a task array');
        else validateList(branch, `${path}/fork/branches/${j}`, add);
      });
      return;
    case 'run': {
      const forms = isObject(body) ? RUN_FORMS.filter((f) => f in body) : [];
      if (forms.length !== 1) {
        add(`${path}/run`, 'run must be exactly one of workflow / container / script / shell');
        return;
      }
      const form = forms[0];
      if (form === 'workflow') {
        const wf = body.workflow;
        for (const key of ['namespace', 'name', 'version']) {
          if (!isObject(wf) || typeof wf[key] !== 'string' || wf[key] === '' || wf[key].startsWith('$')) {
            add(`${path}/run/workflow/${key}`, `run.workflow.${key} must be a non-empty compile-time constant`);
          }
        }
      } else if (form === 'container') {
        const container = body.container;
        if (!isObject(container) || typeof container.image !== 'string' || !PINNED_IMAGE.test(container.image)) {
          add(`${path}/run/container/image`, 'run.container.image must be pinned as repo@sha256:<64 hex>');
        }
        if (isObject(container) && !isArgv(container.command)) {
          add(`${path}/run/container/command`, 'run.container.command must be an argv array of strings');
        }
      } else if (form === 'script') {
        const script = body.script;
        if (!isObject(script) || !['python', 'node'].includes(script.runtime)) {
          add(`${path}/run/script/runtime`, 'run.script.runtime must be python or node');
        }
        if (!isObject(script) || typeof script.source !== 'string' || script.source === '') {
          add(`${path}/run/script/source`, 'run.script.source must be a non-empty content-addressed handle');
        }
      } else {
        const shell = body.shell;
        if (!isObject(shell) || !isArgv(shell.command)) {
          add(`${path}/run/shell/command`, 'run.shell.command must be an argv array of strings, not a shell string');
        }
      }
      return;
    }
  }
}

function collectNames(tasks, base, names, add) {
  tasks.forEach((task, i) => {
    if (!isObject(task)) return;
    if (task.name !== undefined) {
      if (typeof task.name !== 'string' || task.name === '') {
        add(`${base}/${i}/name`, 'name must be a non-empty string');
      } else if (names.has(task.name)) {
        add(`${base}/${i}/name`, `duplicate step name ${task.name}`);
      } else {
        names.add(task.name);
      }
    }
    const [kind, body] = entryOf(task);
    if (kind === 'do' && Array.isArray(body)) collectNames(body, `${base}/${i}/do`, names, add);
    if (kind === 'for' && isObject(body) && Array.isArray(body.do)) collectNames(body.do, `${base}/${i}/for/do`, names, add);
    if (kind === 'try' && isObject(body)) {
      if (Array.isArray(body.do)) collectNames(body.do, `${base}/${i}/try/do`, names, add);
      if (isObject(body.catch)) collectNames([body.catch], `${base}/${i}/try/catch`, names, add);
    }
    if (kind === 'fork' && isObject(body) && Array.isArray(body.branches)) {
      body.branches.forEach((branch, j) => {
        if (Array.isArray(branch)) collectNames(branch, `${base}/${i}/fork/branches/${j}`, names, add);
      });
    }
  });
}

function checkTargets(tasks, base, names, add) {
  tasks.forEach((task, i) => {
    if (!isObject(task)) return;
    const [kind, body] = entryOf(task);
    if (task.then !== undefined && (typeof task.then !== 'string' || !names.has(task.then))) {
      add(`${base}/${i}/then`, `unknown jump target ${String(task.then)}`);
    }
    if (kind === 'switch' && isObject(body) && Array.isArray(body.cases)) {
      body.cases.forEach((branch, j) => {
        if (isObject(branch) && branch.then !== undefined && (typeof branch.then !== 'string' || !names.has(branch.then))) {
          add(`${base}/${i}/switch/cases/${j}/then`, `unknown jump target ${String(branch.then)}`);
        }
      });
      if (body.default !== undefined && body.default !== null && (typeof body.default !== 'string' || !names.has(body.default))) {
        add(`${base}/${i}/switch/default`, `unknown jump target ${String(body.default)}`);
      }
    }
    if (kind === 'do' && Array.isArray(body)) checkTargets(body, `${base}/${i}/do`, names, add);
    if (kind === 'for' && isObject(body) && Array.isArray(body.do)) checkTargets(body.do, `${base}/${i}/for/do`, names, add);
    if (kind === 'try' && isObject(body)) {
      if (Array.isArray(body.do)) checkTargets(body.do, `${base}/${i}/try/do`, names, add);
      if (isObject(body.catch)) checkTargets([body.catch], `${base}/${i}/try/catch`, names, add);
    }
    if (kind === 'fork' && isObject(body) && Array.isArray(body.branches)) {
      body.branches.forEach((branch, j) => {
        if (Array.isArray(branch)) checkTargets(branch, `${base}/${i}/fork/branches/${j}`, names, add);
      });
    }
  });
}

export function collectCalls(definition) {
  const calls = [];
  const walk = (tasks, base) => {
    tasks.forEach((task, i) => {
      const [kind, body] = entryOf(task);
      if (kind === 'call' && typeof body === 'string') calls.push({ name: body, path: `${base}/${i}/call` });
      if (kind === 'do' && Array.isArray(body)) walk(body, `${base}/${i}/do`);
      if (kind === 'for' && isObject(body) && Array.isArray(body.do)) walk(body.do, `${base}/${i}/for/do`);
      if (kind === 'try' && isObject(body) && Array.isArray(body.do)) walk(body.do, `${base}/${i}/try/do`);
      if (kind === 'fork' && isObject(body) && Array.isArray(body.branches)) {
        body.branches.forEach((branch, j) => walk(branch, `${base}/${i}/fork/branches/${j}`));
      }
    });
  };
  walk(definition.do, '/do');
  return calls;
}

export function compileDefinition(definition, { functions = null } = {}) {
  const checked = validateDefinition(definition);
  if (!checked.ok) {
    const first = checked.errors[0];
    throw new WorkflowError(first.code, 'definition validation failed', { errors: checked.errors });
  }
  if (functions !== null) {
    for (const call of collectCalls(definition)) {
      if (!Object.hasOwn(functions, call.name)) {
        throw new WorkflowError(WORKFLOW_ERRORS.TOOL_UNRESOLVED, `call to unregistered function ${call.name}`, call);
      }
    }
  }

  const code = [];
  const labels = {};
  let labelSeq = 0;
  const fresh = (prefix) => `${prefix}_${labelSeq++}`;
  const emit = (instruction) => code.push(instruction);
  const label = (name) => { labels[name] = code.length; };

  function compileList(tasks) {
    for (const task of tasks) {
      if (task.name !== undefined) label(task.name);
      if (task.if !== undefined) {
        const skip = task.then ?? fresh('__skip');
        emit({ op: 'jmpIfNot', when: task.if, target: skip });
        compileTask(task);
        if (task.then === undefined) label(skip);
      } else {
        compileTask(task);
      }
    }
  }

  function compileTask(task) {
    const [kind, body] = entryOf(task);
    switch (kind) {
      case 'set':
        emit({ op: 'set', bindings: body });
        return;
      case 'call':
        emit({ op: 'call', name: body, with: task.with ?? {}, out: task.output ?? body });
        return;
      case 'raise':
        emit({ op: 'raise', type: body.type, status: body.status ?? 500, title: body.title ?? body.type });
        return;
      case 'wait':
        emit({ op: 'wait', key: body.for });
        return;
      case 'listen':
        emit({
          op: 'wait',
          key: task.name ?? fresh('__listen'),
          listen: true,
          on: body.on ?? null,
          until: body.until ?? null,
        });
        return;
      case 'emit':
        emit({ op: 'emit', name: task.name ?? null, event: body.event });
        return;
      case 'run': {
        if (body.workflow) {
          const wf = body.workflow;
          const after = typeof task.timeout === 'string' ? task.timeout : task.timeout?.after;
          const timeoutTicks = typeof after === 'string' ? Number(/^PT(\d+)S$/.exec(after)[1]) : null;
          emit({
            op: 'runChild',
            name: task.name ?? null,
            child: { namespace: wf.namespace, name: wf.name, version: wf.version },
            input: task.with ?? {},
            out: task.output ?? `${wf.name}_result`,
            timeoutTicks,
          });
        } else {
          emit({ op: 'runIsolated', name: task.name ?? null, form: body, input: task.with ?? {}, out: task.output ?? null });
        }
        return;
      }
      case 'do':
        compileList(body);
        return;
      case 'switch': {
        const end = fresh('__sw_end');
        for (const branch of body.cases) {
          const next = fresh('__sw_next');
          emit({ op: 'jmpIfNot', when: branch.when, target: next });
          emit({ op: 'jmp', target: branch.then });
          label(next);
        }
        if (body.default) emit({ op: 'jmp', target: body.default });
        label(end);
        return;
      }
      case 'for': {
        const iter = `__iter_${labelSeq++}`;
        const head = fresh('__for_head');
        const done = fresh('__for_done');
        emit({ op: 'set', bindings: { [iter]: { start: body.in, each: body.each } } });
        label(head);
        emit({ op: 'forCheck', iter, target: done });
        compileList(body.do);
        emit({ op: 'forNext', iter });
        emit({ op: 'jmp', target: head });
        label(done);
        return;
      }
      case 'try': {
        const handler = fresh('__catch');
        const end = fresh('__try_end');
        const from = code.length;
        compileList(body.do);
        for (let i = from; i < code.length; i += 1) {
          if (code[i].handler === undefined) code[i].handler = handler;
        }
        emit({ op: 'jmp', target: end });
        label(handler);
        if (body.catch) compileList([body.catch]);
        label(end);
        return;
      }
      case 'fork': {
        const join = fresh('__join');
        const branches = body.branches.map(() => fresh('__branch'));
        emit({ op: 'fork', branches, compete: body.compete === true, join });
        body.branches.forEach((branch, i) => {
          label(branches[i]);
          compileList(branch);
          emit({ op: 'branchEnd' });
        });
        label(join);
        return;
      }
    }
  }

  compileList(definition.do);
  emit({ op: 'end' });

  const program = Object.freeze({ code: Object.freeze(code.map((i) => Object.freeze(i))), labels: Object.freeze(labels) });
  return Object.freeze({
    document: Object.freeze({ ...definition.document }),
    program,
    digest: hash(program),
    bytes: Buffer.byteLength(JSON.stringify(definition)),
  });
}
