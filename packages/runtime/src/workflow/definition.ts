// Definition validation and compilation to a flat, step-addressable program.
//
// Validation reports every structural defect with an `instancePath`; nothing
// throws on malformed input. Compilation flattens the twelve closed task kinds
// into instructions with resolved jumps, so execution never looks a task up by
// name and never re-parses the document.

import { TASK_KINDS } from '@agentix-e/operon-specs';
import { expressionRoots } from './expr.js';
import { hash } from './hash.js';
import { setOwn } from './own.js';
import { WorkflowError, WORKFLOW_ERRORS } from './errors.js';
import type {
  CompiledDefinition, CompiledInstruction, CompiledProgram, FunctionContract, FunctionRegistry,
  FunctionTarget, Requirement, ValidationError,
} from './types.js';

export type TaskKind = (typeof TASK_KINDS)[number];

const SHARED_KEYS = new Set<string>(['name', 'if', 'then', 'with', 'output', 'metadata', 'timeout', ...TASK_KINDS]);
const RUN_FORMS = ['workflow', 'container', 'script', 'shell'] as const;
const PINNED_IMAGE = /^[^@]+@sha256:[0-9a-f]{64}$/;
const ALLOWED_ROOTS = new Set<string>(['input', 'vars', 'output']);
const ALLOWED_ROOTS_TEXT = '.input, .vars, .output';
const DESCRIPTOR_KEYS = new Set<string>(['handler', 'risk', 'source', 'schema', 'targets']);
const TARGET_KEYS = new Set<string>(['type', 'operation', 'id', 'attributes']);

type AddError = (path: string, message: string, code?: string) => void;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isArgv(value: unknown): value is string[] {
  return Array.isArray(value) && (value as unknown[]).every((arg) => typeof arg === 'string');
}

export function entryOf(task: Record<string, unknown>): [TaskKind | null, unknown] {
  const kind = TASK_KINDS.find((k) => k in task) ?? null;
  return [kind, kind ? task[kind] : undefined];
}

export function validateDefinition(definition: unknown): { ok: boolean; errors: ValidationError[] } {
  const errors: ValidationError[] = [];
  const add: AddError = (path, message, code = WORKFLOW_ERRORS.DEFINITION_INVALID) => {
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
  const tasks = definition.do as unknown[];
  validateList(tasks, '/do', add);
  const names = new Set<string>();
  collectNames(tasks, '/do', names, add);
  checkTargets(tasks, '/do', names, add);
  return { ok: errors.length === 0, errors };
}


function checkExpression(value: unknown, path: string, add: AddError): void {
  for (const root of expressionRoots(value)) {
    if (!ALLOWED_ROOTS.has(root)) {
      const shown = root === '$' ? '$' : `.${root}`;
      add(
        path,
        `expression root ${shown} is not allowed; allowed roots are ${ALLOWED_ROOTS_TEXT}`,
        WORKFLOW_ERRORS.EXPRESSION_INVALID,
      );
      return;
    }
  }
}

function checkObjectExpressions(record: Record<string, unknown>, base: string, add: AddError): void {
  for (const [key, value] of Object.entries(record)) {
    checkExpression(value, `${base}/${key}`, add);
  }
}

function checkSetBindings(bindings: Record<string, unknown>, base: string, add: AddError): void {
  for (const [key, value] of Object.entries(bindings)) {
    const path = `${base}/${key}`;
    if (isObject(value) && 'start' in value && 'each' in value) {
      checkExpression(value.start, `${path}/start`, add);
    } else {
      checkExpression(value, path, add);
    }
  }
}

function checkDataExpressions(value: unknown, path: string, add: AddError): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => checkDataExpressions(item, `${path}/${index}`, add));
    return;
  }
  if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) checkDataExpressions(item, `${path}/${key}`, add);
    return;
  }
  checkExpression(value, path, add);
}

function validateDocument(doc: unknown, add: AddError): void {
  if (!isObject(doc)) {
    add('/document', 'document is required');
    return;
  }
  for (const key of ['dsl', 'namespace', 'name', 'version']) {
    const value = doc[key];
    if (typeof value !== 'string' || value === '') {
      add(`/document/${key}`, `${key} must be a non-empty string`);
    }
  }
  if (typeof doc.dsl === 'string' && doc.dsl !== '' && doc.dsl !== '1.1.0') {
    add('/document/dsl', 'only dsl 1.1.0 is accepted');
  }
}

function validateList(tasks: readonly unknown[], base: string, add: AddError): void {
  tasks.forEach((task, i) => validateTask(task, `${base}/${i}`, add));
}

function validateTask(task: unknown, path: string, add: AddError): void {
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
    const after = typeof task.timeout === 'string'
      ? task.timeout
      : (task.timeout as { after?: unknown } | null | undefined)?.after;
    if (typeof after !== 'string' || !/^PT\d+S$/.test(after)) {
      add(`${path}/timeout`, 'timeout.after must be an ISO-8601 duration of whole seconds (PT<n>S)');
    }
  }
  if (task.if !== undefined && typeof task.if !== 'string') add(`${path}/if`, 'if must be an expression string');
  if (typeof task.if === 'string') checkExpression(task.if, `${path}/if`, add);

  switch (kind) {
    case 'set':
      if (!isObject(body)) add(`${path}/set`, 'set must be an object of bindings');
      else checkSetBindings(body, `${path}/set`, add);
      return;
    case 'call':
      if (typeof body !== 'string') add(`${path}/call`, 'call must name a registered function');
      else if (isObject(task.with)) checkObjectExpressions(task.with, `${path}/with`, add);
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
      } else if (body.event.data !== undefined) {
        checkDataExpressions(body.event.data, `${path}/emit/event/data`, add);
      }
      return;
    case 'listen':
      if (!isObject(body) || (!body.on && !body.until)) {
        add(`${path}/listen/on`, 'listen needs `on` (event) or `until` (condition)');
      } else {
        if (body.on && (!isObject(body.on) || typeof body.on.type !== 'string')) {
          add(`${path}/listen/on/type`, 'listen.on.type must be a string');
        }
        if (typeof body.until === 'string') checkExpression(body.until, `${path}/listen/until`, add);
      }
      return;
    case 'switch':
      if (!isObject(body) || !Array.isArray(body.cases)) add(`${path}/switch/cases`, 'cases must be an array');
      else {
        (body.cases as unknown[]).forEach((branch, j) => {
          if (!isObject(branch) || typeof branch.when !== 'string') {
            add(`${path}/switch/cases/${j}/when`, 'when must be an expression');
          }
          if (!isObject(branch) || typeof branch.then !== 'string' || branch.then === '') {
            add(`${path}/switch/cases/${j}/then`, 'then must name a step');
          }
          if (isObject(branch) && typeof branch.when === 'string') {
            checkExpression(branch.when, `${path}/switch/cases/${j}/when`, add);
          }
        });
      }
      return;
    case 'for':
      if (!isObject(body) || !Array.isArray(body.do)) add(`${path}/for/do`, 'for.do must be an array');
      else validateList(body.do as unknown[], `${path}/for/do`, add);
      if (!isObject(body) || typeof body.in !== 'string') add(`${path}/for/in`, 'for.in must be an expression');
      else checkExpression(body.in, `${path}/for/in`, add);
      if (!isObject(body) || typeof body.each !== 'string' || body.each === '') add(`${path}/for/each`, 'for.each must name the loop variable');
      return;
    case 'do':
      if (!Array.isArray(body)) add(`${path}/do`, 'do must be an array');
      else validateList(body as unknown[], `${path}/do`, add);
      return;
    case 'try':
      if (!isObject(body) || !Array.isArray(body.do)) add(`${path}/try/do`, 'try.do must be an array');
      else validateList(body.do as unknown[], `${path}/try/do`, add);
      if (isObject(body) && body.catch !== undefined) {
        if (!isObject(body.catch)) add(`${path}/try/catch`, 'try.catch must be a task');
        else validateList([body.catch], `${path}/try/catch`, add);
      }
      return;
    case 'fork':
      add(`${path}/fork`, 'fork is not supported until static fan-out is wired', WORKFLOW_ERRORS.UNSUPPORTED_TASK);
      return;
    case 'run': {
      const forms = isObject(body) ? RUN_FORMS.filter((f) => f in body) : [];
      if (forms.length !== 1) {
        add(`${path}/run`, 'run must be exactly one of workflow / container / script / shell');
        return;
      }
      const form = forms[0]!;
      const runBody = body as Record<string, unknown>;
      if (isObject(task.with)) checkObjectExpressions(task.with, `${path}/with`, add);
      if (form === 'workflow') {
        const wf = runBody.workflow;
        for (const key of ['namespace', 'name', 'version']) {
          if (!isObject(wf) || typeof wf[key] !== 'string' || wf[key] === '' || wf[key].startsWith('$')) {
            add(`${path}/run/workflow/${key}`, `run.workflow.${key} must be a non-empty compile-time constant`);
          }
        }
      } else if (form === 'container') {
        const container = runBody.container;
        if (!isObject(container) || typeof container.image !== 'string' || !PINNED_IMAGE.test(container.image)) {
          add(`${path}/run/container/image`, 'run.container.image must be pinned as repo@sha256:<64 hex>');
        }
        if (isObject(container) && !isArgv(container.command)) {
          add(`${path}/run/container/command`, 'run.container.command must be an argv array of strings');
        }
      } else if (form === 'script') {
        const script = runBody.script;
        if (!isObject(script) || !['python', 'node'].includes(script.runtime as string)) {
          add(`${path}/run/script/runtime`, 'run.script.runtime must be python or node');
        }
        if (!isObject(script) || typeof script.source !== 'string' || script.source === '') {
          add(`${path}/run/script/source`, 'run.script.source must be a non-empty content-addressed handle');
        }
      } else {
        const shell = runBody.shell;
        if (!isObject(shell) || !isArgv(shell.command)) {
          add(`${path}/run/shell/command`, 'run.shell.command must be an argv array of strings, not a shell string');
        }
      }
      return;
    }
  }
}

function collectNames(tasks: readonly unknown[], base: string, names: Set<string>, add: AddError): void {
  tasks.forEach((raw, i) => {
    if (!isObject(raw)) return;
    const task = raw;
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
    if (kind === 'do' && Array.isArray(body)) collectNames(body as unknown[], `${base}/${i}/do`, names, add);
    if (kind === 'for' && isObject(body) && Array.isArray(body.do)) collectNames(body.do as unknown[], `${base}/${i}/for/do`, names, add);
    if (kind === 'try' && isObject(body)) {
      if (Array.isArray(body.do)) collectNames(body.do as unknown[], `${base}/${i}/try/do`, names, add);
      if (isObject(body.catch)) collectNames([body.catch], `${base}/${i}/try/catch`, names, add);
    }
  });
}

function checkTargets(tasks: readonly unknown[], base: string, names: Set<string>, add: AddError): void {
  tasks.forEach((raw, i) => {
    if (!isObject(raw)) return;
    const task = raw;
    const [kind, body] = entryOf(task);
    if (task.then !== undefined && (typeof task.then !== 'string' || !names.has(task.then))) {
      add(`${base}/${i}/then`, `unknown jump target ${String(task.then)}`);
    }
    if (kind === 'switch' && isObject(body) && Array.isArray(body.cases)) {
      (body.cases as unknown[]).forEach((rawBranch, j) => {
        if (isObject(rawBranch) && rawBranch.then !== undefined
          && (typeof rawBranch.then !== 'string' || !names.has(rawBranch.then))) {
          add(`${base}/${i}/switch/cases/${j}/then`, `unknown jump target ${String(rawBranch.then)}`);
        }
      });
      if (body.default !== undefined && body.default !== null
        && (typeof body.default !== 'string' || !names.has(body.default))) {
        add(`${base}/${i}/switch/default`, `unknown jump target ${String(body.default)}`);
      }
    }
    if (kind === 'do' && Array.isArray(body)) checkTargets(body as unknown[], `${base}/${i}/do`, names, add);
    if (kind === 'for' && isObject(body) && Array.isArray(body.do)) checkTargets(body.do as unknown[], `${base}/${i}/for/do`, names, add);
    if (kind === 'try' && isObject(body)) {
      if (Array.isArray(body.do)) checkTargets(body.do as unknown[], `${base}/${i}/try/do`, names, add);
      if (isObject(body.catch)) checkTargets([body.catch], `${base}/${i}/try/catch`, names, add);
    }
  });
}

export function collectCalls(definition: unknown): Array<{ name: string; path: string }> {
  const calls: Array<{ name: string; path: string }> = [];
  const walk = (tasks: readonly unknown[], base: string): void => {
    tasks.forEach((raw, i) => {
      if (!isObject(raw)) return;
      const [kind, body] = entryOf(raw);
      if (kind === 'call' && typeof body === 'string') calls.push({ name: body, path: `${base}/${i}/call` });
      if (kind === 'do' && Array.isArray(body)) walk(body as unknown[], `${base}/${i}/do`);
      if (kind === 'for' && isObject(body) && Array.isArray(body.do)) walk(body.do as unknown[], `${base}/${i}/for/do`);
      if (kind === 'try' && isObject(body) && Array.isArray(body.do)) walk(body.do as unknown[], `${base}/${i}/try/do`);
    });
  };
  walk((definition as { do: unknown[] }).do, '/do');
  return calls;
}

function collectRequirements(definition: unknown): Requirement[] {
  const requirements: Requirement[] = [];
  const walkList = (tasks: readonly unknown[], base: string): void => {
    (tasks as unknown[]).forEach((raw, index) => walkTask(raw, `${base}/${index}`));
  };
  const walkTask = (raw: unknown, at: string): void => {
    const task = raw as Record<string, unknown>;
    const [kind, body] = entryOf(task);
    if (kind === 'call') {
      requirements.push({ kind: 'call', ref: body as string, path: `${at}/call` });
    }
    if (kind === 'run' && (body as Record<string, unknown>).workflow !== undefined) {
      const wf = (body as { workflow: { namespace: string; name: string; version: string } }).workflow;
      requirements.push({
        kind: 'child',
        ref: `run:${wf.namespace}/${wf.name}@${wf.version}`,
        path: `${at}/run/workflow`,
      });
    }
    if (kind === 'do') walkList(body as unknown[], `${at}/do`);
    if (kind === 'for') walkList((body as { do: unknown[] }).do, `${at}/for/do`);
    if (kind === 'try') {
      const attempt = body as { do: unknown[]; catch?: unknown };
      walkList(attempt.do, `${at}/try/do`);
      if (attempt.catch !== undefined) walkTask(attempt.catch, `${at}/try/catch`);
    }
  };
  walkList((definition as { do: unknown[] }).do, '/do');
  return requirements;
}

function invalidDescriptor(ref: string, path: string, message: string): never {
  throw new WorkflowError(
    WORKFLOW_ERRORS.FUNCTION_DESCRIPTOR_INVALID,
    `function descriptor ${ref}: ${message}`,
    { ref, path },
  );
}

function normalizeTargets(raw: unknown, ref: string, path: string): FunctionTarget[] {
  if (!Array.isArray(raw)) invalidDescriptor(ref, path, 'targets must be an array');
  return raw.map((item, index) => {
    if (!isObject(item)) invalidDescriptor(ref, path, `targets[${index}] must be an object`);
    for (const key of Object.keys(item)) {
      if (!TARGET_KEYS.has(key)) invalidDescriptor(ref, path, `unknown targets[${index}] field ${key}`);
    }
    const type = item.type;
    if (typeof type !== 'string' || type === '') {
      invalidDescriptor(ref, path, `targets[${index}].type must be a non-empty string`);
    }
    const operation = item.operation;
    if (operation !== undefined && (typeof operation !== 'string' || operation === '')) {
      invalidDescriptor(ref, path, `targets[${index}].operation must be a non-empty string`);
    }
    const id = item.id;
    if (id !== undefined && (typeof id !== 'string' || id === '')) {
      invalidDescriptor(ref, path, `targets[${index}].id must be a non-empty string`);
    }
    const attributes = item.attributes;
    if (attributes !== undefined && !isObject(attributes)) {
      invalidDescriptor(ref, path, `targets[${index}].attributes must be an object`);
    }
    const target: Record<string, unknown> = { type };
    if (operation !== undefined) target.operation = operation;
    if (id !== undefined) target.id = id;
    if (attributes !== undefined) target.attributes = Object.freeze({ ...attributes });
    return Object.freeze(target) as unknown as FunctionTarget;
  });
}

function normalizeContract(ref: string, entry: unknown, path: string): FunctionContract | null {
  if (typeof entry === 'function') return null;
  if (!isObject(entry)) invalidDescriptor(ref, path, 'must be a function or a descriptor object');
  for (const key of Object.keys(entry)) {
    if (!DESCRIPTOR_KEYS.has(key)) invalidDescriptor(ref, path, `unknown descriptor field ${key}`);
  }
  const handler: unknown = entry.handler;
  if (typeof handler !== 'function') invalidDescriptor(ref, path, 'handler must be a function');
  const risk = entry.risk;
  if (risk !== undefined && (typeof risk !== 'string' || risk === '')) {
    invalidDescriptor(ref, path, 'risk must be a non-empty string');
  }
  const source = entry.source;
  if (source !== undefined && (typeof source !== 'string' || source === '')) {
    invalidDescriptor(ref, path, 'source must be a non-empty string');
  }
  const rawTargets = entry.targets;
  const targets = rawTargets === undefined ? [] : normalizeTargets(rawTargets, ref, path);
  return Object.freeze({
    ref,
    risk: risk === undefined ? null : risk,
    source: source === undefined ? null : source,
    schema: entry.schema === undefined ? null : entry.schema,
    targets: Object.freeze(targets),
  });
}

export function compileDefinition(
  definition: unknown,
  { functions = null }: { functions?: FunctionRegistry | null } = {},
): CompiledDefinition {
  const checked = validateDefinition(definition);
  if (!checked.ok) {
    const first = checked.errors[0]!;
    throw new WorkflowError(first.code, `${first.path}: ${first.message}`, {
      errors: checked.errors,
      path: first.path,
    });
  }
  const requirements = collectRequirements(definition);
  const contracts: FunctionContract[] = [];
  if (functions !== null) {
    const seen = new Set<string>();
    for (const requirement of requirements) {
      if (!Object.hasOwn(functions, requirement.ref)) {
        throw new WorkflowError(
          WORKFLOW_ERRORS.TOOL_UNRESOLVED,
          `call to unregistered function ${requirement.ref}`,
          { name: requirement.ref, ref: requirement.ref, path: requirement.path, kind: requirement.kind },
        );
      }
      if (seen.has(requirement.ref)) continue;
      seen.add(requirement.ref);
      const contract = normalizeContract(requirement.ref, functions[requirement.ref], requirement.path);
      if (contract !== null) contracts.push(contract);
    }
  }

  const code: CompiledInstruction[] = [];
  const labels: Record<string, number> = Object.create(null) as Record<string, number>;
  let labelSeq = 0;
  const fresh = (prefix: string): string => `${prefix}_${labelSeq++}`;
  const emit = (instruction: CompiledInstruction): void => { code.push(instruction); };
  const label = (name: string): void => { setOwn(labels, name, code.length); };

  function compileList(tasks: readonly unknown[]): void {
    for (const raw of tasks) {
      const task = raw as Record<string, unknown>;
      if (task.name !== undefined) label(task.name as string);
      if (task.if !== undefined) {
        const skip = (task.then as string | undefined) ?? fresh('__skip');
        emit({ op: 'jmpIfNot', when: task.if, target: skip });
        compileTask(task);
        if (task.then === undefined) label(skip);
      } else {
        compileTask(task);
      }
    }
  }

  function compileTask(task: Record<string, unknown>): void {
    const [kind, body] = entryOf(task);
    switch (kind) {
      case 'set':
        emit({ op: 'set', bindings: body as Record<string, unknown> });
        return;
      case 'call':
        emit({
          op: 'call',
          name: body as string,
          with: (task.with as Record<string, unknown> | undefined) ?? {},
          out: (task.output as string | undefined) ?? (body as string),
        });
        return;
      case 'raise': {
        const raise = body as Record<string, unknown>;
        emit({
          op: 'raise',
          type: raise.type as string,
          status: (raise.status as number | undefined) ?? 500,
          title: (raise.title as string | undefined) ?? (raise.type as string),
        });
        return;
      }
      case 'wait':
        emit({ op: 'wait', key: (body as { for: string }).for });
        return;
      case 'listen': {
        const listen = body as Record<string, unknown>;
        emit({
          op: 'wait',
          key: (task.name as string | undefined) ?? fresh('__listen'),
          listen: true,
          on: listen.on ?? null,
          until: listen.until ?? null,
        });
        return;
      }
      case 'emit': {
        const emitBody = body as { event: Record<string, unknown> };
        emit({ op: 'emit', name: (task.name as string | undefined) ?? null, event: emitBody.event });
        return;
      }
      case 'run': {
        const run = body as Record<string, unknown>;
        if (run.workflow) {
          const wf = run.workflow as { namespace: string; name: string; version: string };
          const after = typeof task.timeout === 'string'
            ? task.timeout
            : (task.timeout as { after?: string } | null | undefined)?.after;
          const timeoutTicks = typeof after === 'string' ? Number(/^PT(\d+)S$/.exec(after)![1]) : null;
          emit({
            op: 'runChild',
            name: (task.name as string | undefined) ?? null,
            child: { namespace: wf.namespace, name: wf.name, version: wf.version },
            input: (task.with as Record<string, unknown> | undefined) ?? {},
            out: (task.output as string | undefined) ?? `${wf.name}_result`,
            timeoutTicks,
          });
        } else {
          emit({
            op: 'runIsolated',
            name: (task.name as string | undefined) ?? null,
            form: run,
            input: (task.with as Record<string, unknown> | undefined) ?? {},
            out: (task.output as string | undefined) ?? null,
          });
        }
        return;
      }
      case 'do':
        compileList(body as unknown[]);
        return;
      case 'switch': {
        const sw = body as { cases: Array<{ when: unknown; then: string }>; default?: string | null };
        const end = fresh('__sw_end');
        for (const branch of sw.cases) {
          const next = fresh('__sw_next');
          emit({ op: 'jmpIfNot', when: branch.when, target: next });
          emit({ op: 'jmp', target: branch.then });
          label(next);
        }
        if (sw.default) emit({ op: 'jmp', target: sw.default });
        label(end);
        return;
      }
      case 'for': {
        const loop = body as { in: string; each: string; do: unknown[] };
        const iter = `__iter_${labelSeq++}`;
        const head = fresh('__for_head');
        const done = fresh('__for_done');
        emit({ op: 'set', bindings: { [iter]: { start: loop.in, each: loop.each } } });
        label(head);
        emit({ op: 'forCheck', iter, target: done });
        compileList(loop.do);
        emit({ op: 'forNext', iter });
        emit({ op: 'jmp', target: head });
        label(done);
        return;
      }
      case 'try': {
        const attempt = body as { do: unknown[]; catch?: Record<string, unknown> };
        const handler = fresh('__catch');
        const end = fresh('__try_end');
        const from = code.length;
        compileList(attempt.do);
        for (let i = from; i < code.length; i += 1) {
          const instruction = code[i]!;
          if (instruction.handler === undefined) instruction.handler = handler;
        }
        emit({ op: 'jmp', target: end });
        label(handler);
        if (attempt.catch) compileList([attempt.catch]);
        label(end);
        return;
      }
    }
  }

  const root = definition as { document: Record<string, string>; do: unknown[] };
  compileList(root.do);
  emit({ op: 'end' });

  const program: CompiledProgram = Object.freeze({
    code: Object.freeze(code.map((instruction) => Object.freeze(instruction))),
    labels: Object.freeze(labels),
  });
  const frozenRequirements = Object.freeze(requirements.map((requirement) => Object.freeze(requirement)));
  const frozenContracts = Object.freeze(contracts);
  return Object.freeze({
    document: Object.freeze({ ...root.document }),
    program,
    requirements: frozenRequirements,
    contracts: frozenContracts,
    digest: hash({ program, requirements: frozenRequirements, contracts: frozenContracts }),
    bytes: Buffer.byteLength(JSON.stringify(definition) as string),
  });
}
