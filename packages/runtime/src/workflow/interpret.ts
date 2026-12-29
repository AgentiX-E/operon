// Pure step interpreter for a compiled workflow program.
//
// `stepOnce` reads no clock, no random source and no I/O other than the
// injected function registry. It returns the next pc, the next state, the
// observable effect (which the runtime journals) and at most one fault. That
// makes replay byte-identical instead of merely similar.

import { WorkflowError, WORKFLOW_ERRORS } from './errors.js';
import { evaluate, evaluationOrLiteral } from './expr.js';
import { hash } from './hash.js';
import { setOwn } from './own.js';
import {
  ISOLATED_EXECUTOR_KEY, ISOLATED_EXECUTOR_PREFIX,
} from './types.js';
import type {
  CompiledDefinition, CompiledInstruction, CompiledProgram, Effect, Fault, FunctionRegistry,
  GlobalFunction, OutboxRecord, RunProgramResult, RunState, StepArgs, StepResult, TraceEntry, WaitingState,
} from './types.js';

const SANDBOX_RUN_REQUIRED = 'sandbox-bound run requires an injected sandbox provider';

function resolveHandler(functions: FunctionRegistry, name: string): GlobalFunction | null {
  const entry = functions[name];
  if (typeof entry === 'function') return entry;
  if (typeof entry === 'object' && entry !== null && typeof entry.handler === 'function') {
    return entry.handler;
  }
  return null;
}

// A named `run` task resolves `isolated:<task name>` first; any other task
// falls back to the host's default `isolated` executor.
function isolatedHandler(
  functions: FunctionRegistry,
  name: string | null,
): { key: string; handler: GlobalFunction } | null {
  if (name !== null) {
    const key = `${ISOLATED_EXECUTOR_PREFIX}${name}`;
    const named = resolveHandler(functions, key);
    if (named !== null) return { key, handler: named };
  }
  const fallback = resolveHandler(functions, ISOLATED_EXECUTOR_KEY);
  return fallback === null ? null : { key: ISOLATED_EXECUTOR_KEY, handler: fallback };
}

function synchronous(value: unknown, ref: string): unknown {
  if (value === null) return value;
  if (typeof value !== 'object' && typeof value !== 'function') return value;
  if (typeof (value as { then?: unknown }).then === 'function') {
    throw new WorkflowError(
      WORKFLOW_ERRORS.ASYNC_UNSUPPORTED,
      `handler ${ref} returned a thenable; the synchronous interpreter does not await handlers`,
      { ref },
    );
  }
  return value;
}

export function initialState(input: unknown = null): RunState {
  return { input, vars: {}, output: null, outbox: [] };
}

function faultOf(err: unknown, instruction: CompiledInstruction): Fault {
  const source = err as {
    type?: unknown; code?: unknown; message?: string; status?: unknown; retryable?: unknown;
  };
  const type = typeof source.type === 'string'
    ? source.type
    : typeof source.code === 'string' ? source.code : WORKFLOW_ERRORS.RUNTIME;
  const fault: Fault = {
    type,
    title: source.message as string,
    status: typeof source.status === 'number' ? source.status : null,
    retryable: source.retryable === true,
  };
  if (instruction.handler !== undefined) fault.handler = instruction.handler;
  return fault;
}

interface LoopIterator {
  items: unknown[];
  index: number;
  each: string;
}

interface ChildResult {
  status?: string;
  output?: unknown;
  childRunId?: string;
  title?: string;
  cached?: boolean;
}

function catchFault(
  err: unknown,
  instruction: CompiledInstruction,
  program: CompiledProgram,
  state: RunState,
  vars: Record<string, unknown>,
  pc: number,
): StepResult {
  const fault = faultOf(err, instruction);
  if (fault.handler !== undefined) {
    const nextVars = {
      ...vars,
      __fault: { type: fault.type, title: fault.title, status: fault.status, retryable: fault.retryable },
    };
    return {
      pc: program.labels[fault.handler] as number,
      done: false,
      state: { ...state, vars: nextVars },
      effect: { kind: 'catch', at: fault.handler },
      fault: null,
    };
  }
  return { pc, done: false, state, effect: null, fault };
}

function completeCall(
  result: unknown,
  instruction: CompiledInstruction,
  state: RunState,
  vars: Record<string, unknown>,
  pc: number,
): StepResult {
  const name = instruction.name as string;
  const out = instruction.out ?? null;
  const next = instruction.out ? { ...vars, [instruction.out]: result } : vars;
  return {
    pc: pc + 1,
    done: false,
    state: { ...state, vars: next, output: instruction.out ? result : state.output },
    effect: { kind: 'call', name, out, resultDigest: hash(result) },
    fault: null,
  };
}

function completeChild(
  result: ChildResult | null | undefined,
  key: string,
  instruction: CompiledInstruction,
  state: RunState,
  vars: Record<string, unknown>,
  pc: number,
): StepResult {
  if (result && result.status === 'pending') {
    const childRunId = result.childRunId as string;
    return {
      pc,
      done: false,
      state,
      waiting: { key: `child:${childRunId}`, kind: 'child', childRunId, childKey: key },
      effect: { kind: 'childSpawn', key, childRunId },
      fault: null,
    };
  }
  if (!result || result.status !== 'completed') {
    const status = result?.status;
    const code = status === 'cancelled' ? WORKFLOW_ERRORS.CHILD_CANCELLED
      : status === 'timedOut' ? WORKFLOW_ERRORS.CHILD_TIMEOUT
        : WORKFLOW_ERRORS.CHILD_FAILED;
    const err = new WorkflowError(code, result?.title ?? `child run failed: ${key}`, { childRunId: result?.childRunId ?? null });
    err.type = code;
    err.status = code === WORKFLOW_ERRORS.CHILD_CANCELLED ? 499
      : code === WORKFLOW_ERRORS.CHILD_TIMEOUT ? 504 : 502;
    err.retryable = code === WORKFLOW_ERRORS.CHILD_FAILED;
    throw err;
  }
  const next = instruction.out ? { ...vars, [instruction.out]: result.output } : vars;
  return {
    pc: pc + 1,
    done: false,
    state: { ...state, vars: next, output: result.output ?? state.output },
    effect: { kind: 'childRun', key, childRunId: result.childRunId ?? null, cached: Boolean(result.cached) },
    fault: null,
  };
}

export function stepOnce({ program, pc, state, functions = {}, interrupt = null }: StepArgs): StepResult {
  const instruction = program.code[pc];
  if (instruction === undefined) return { pc, state, done: true, effect: null, fault: null };
  const vars = state.vars;

  try {
    switch (instruction.op) {
      case 'set': {
        const bindings = instruction.bindings as Record<string, unknown>;
        const next: Record<string, unknown> = { ...vars };
        for (const [key, expr] of Object.entries(bindings)) {
          if (expr !== null && typeof expr === 'object' && 'start' in expr && 'each' in expr) {
            const spec = expr as { start: unknown; each: unknown };
            const list = evaluate(spec.start, { input: state.input, vars, output: state.output });
            if (!Array.isArray(list)) {
              throw new WorkflowError(WORKFLOW_ERRORS.EXPRESSION_FAILED, `${key} did not resolve to an array`);
            }
            setOwn(next, key, { items: list, index: 0, each: spec.each });
          } else {
            setOwn(next, key, evaluate(expr, { input: state.input, vars, output: state.output }));
          }
        }
        return {
          pc: pc + 1,
          done: false,
          state: { ...state, vars: next },
          effect: { kind: 'set', keys: Object.keys(bindings) },
          fault: null,
        };
      }
      case 'call': {
        const name = instruction.name as string;
        const handler = resolveHandler(functions, name);
        if (handler === null) {
          throw new WorkflowError(WORKFLOW_ERRORS.TOOL_UNRESOLVED, `unknown function ${name}`);
        }
        const args: Record<string, unknown> = {};
        for (const [key, expr] of Object.entries(instruction.with as Record<string, unknown>)) {
          setOwn(args, key, evaluate(expr, { input: state.input, vars, output: state.output }));
        }
        const result = synchronous(handler(args, { input: state.input, vars, output: state.output }), name);
        return completeCall(result, instruction, state, vars, pc);
      }
      case 'jmpIfNot': {
        const ctx = { input: state.input, vars, output: state.output };
        const target = instruction.target as string;
        if (evaluate(instruction.when, ctx)) {
          return { pc: pc + 1, done: false, state, effect: { kind: 'branch', taken: false }, fault: null };
        }
        return {
          pc: program.labels[target] as number,
          done: false, state, effect: { kind: 'jump', target }, fault: null,
        };
      }
      case 'jmp': {
        const target = instruction.target as string;
        return { pc: program.labels[target] as number, done: false, state, effect: { kind: 'jump', target }, fault: null };
      }
      case 'forCheck': {
        const iterKey = instruction.iter as string;
        const iter = vars[iterKey] as LoopIterator | undefined;
        const target = instruction.target as string;
        if (!iter || iter.index >= iter.items.length) {
          return {
            pc: program.labels[target] as number,
            done: false, state, effect: { kind: 'jump', target }, fault: null,
          };
        }
        const bound = { ...vars, [iter.each]: iter.items[iter.index] };
        return { pc: pc + 1, done: false, state: { ...state, vars: bound }, effect: { kind: 'iterate', index: iter.index }, fault: null };
      }
      case 'forNext': {
        const iterKey = instruction.iter as string;
        const iter = vars[iterKey] as LoopIterator;
        return {
          pc: pc + 1,
          done: false,
          state: { ...state, vars: { ...vars, [iterKey]: { ...iter, index: iter.index + 1 } } },
          effect: { kind: 'forNext', index: iter.index + 1 },
          fault: null,
        };
      }
      case 'raise': {
        const err = new WorkflowError(WORKFLOW_ERRORS.RAISED, instruction.title as string, { type: instruction.type });
        err.type = instruction.type;
        err.status = instruction.status;
        err.retryable = false;
        throw err;
      }
      case 'wait': {
        const key = instruction.key as string;
        if (interrupt && interrupt.key === key) {
          return {
            pc: pc + 1,
            done: false,
            state: { ...state, vars: { ...vars, [key]: interrupt.payload ?? null } },
            effect: { kind: 'resume', key },
            fault: null,
          };
        }
        const waiting: WaitingState = {
          key,
          kind: instruction.listen ? 'listen' : 'wait',
          on: instruction.on ?? null,
          until: instruction.until ?? null,
        };
        return {
          pc,
          done: false,
          state,
          waiting,
          effect: { kind: instruction.listen ? 'listen' : 'wait', key },
          fault: null,
        };
      }
      case 'emit': {
        const ctx = { input: state.input, vars, output: state.output };
        const event = instruction.event as Record<string, unknown>;
        const seq = state.outbox.length;
        const record: OutboxRecord = {
          eventId: hash({ name: instruction.name, event, seq }).slice(0, 16),
          type: event.type as string,
          source: (event.source ?? 'operon://workflow') as string,
          data: evaluationOrLiteral(event.data ?? null, ctx),
          seq,
        };
        return {
          pc: pc + 1,
          done: false,
          state: { ...state, outbox: [...state.outbox, record] },
          effect: { kind: 'emit', type: record.type, eventId: record.eventId },
          fault: null,
        };
      }
      case 'runChild': {
        const child = instruction.child as { namespace: string; name: string; version: string };
        const key = `run:${child.namespace}/${child.name}@${child.version}`;
        const handler = resolveHandler(functions, key);
        if (handler === null) {
          throw new WorkflowError(WORKFLOW_ERRORS.RUNTIME_UNDECLARED, `undeclared child workflow ${key}`);
        }
        const ctx = { input: state.input, vars, output: state.output };
        const args: Record<string, unknown> = {};
        for (const [k, expr] of Object.entries(instruction.input as Record<string, unknown>)) {
          setOwn(args, k, evaluate(expr, ctx));
        }
        const result = synchronous(
          handler({ ...args, taskPath: instruction.name, timeoutTicks: instruction.timeoutTicks }, ctx),
          key,
        ) as ChildResult | null | undefined;
        return completeChild(result, key, instruction, state, vars, pc);
      }
      case 'runIsolated': {
        const resolved = isolatedHandler(functions, (instruction.name as string | null | undefined) ?? null);
        if (resolved === null) {
          throw new WorkflowError(WORKFLOW_ERRORS.SANDBOX_DISABLED, SANDBOX_RUN_REQUIRED);
        }
        throw new WorkflowError(
          WORKFLOW_ERRORS.ASYNC_UNSUPPORTED,
          `handler ${resolved.key} executes in an isolated sandbox; drive the run through the async interpreter`,
          { ref: resolved.key },
        );
      }
      case 'end':
        return { pc, done: true, state, effect: null, fault: null };
      default:
        throw new WorkflowError(WORKFLOW_ERRORS.DEFINITION_INVALID, `unknown instruction op ${String(instruction.op)}`);
    }
  } catch (err) {
    return catchFault(err, instruction, program, state, vars, pc);
  }
}

async function isolatedStep(
  instruction: CompiledInstruction,
  program: CompiledProgram,
  state: RunState,
  functions: FunctionRegistry,
  pc: number,
): Promise<StepResult> {
  const vars = state.vars;
  const name = (instruction.name as string | null | undefined) ?? null;
  try {
    const resolved = isolatedHandler(functions, name);
    if (resolved === null) {
      throw new WorkflowError(WORKFLOW_ERRORS.SANDBOX_DISABLED, SANDBOX_RUN_REQUIRED);
    }
    const ctx = { input: state.input, vars, output: state.output };
    const input: Record<string, unknown> = {};
    for (const [key, expr] of Object.entries(instruction.input as Record<string, unknown>)) {
      setOwn(input, key, evaluate(expr, ctx));
    }
    const request: Record<string, unknown> = { name, form: instruction.form, input };
    const result: unknown = await resolved.handler(request, ctx);
    const out = instruction.out ?? null;
    const next = out === null ? vars : { ...vars, [out]: result };
    return {
      pc: pc + 1,
      done: false,
      state: { ...state, vars: next, output: out === null ? state.output : result },
      effect: { kind: 'isolated', name, out, resultDigest: hash(result) },
      fault: null,
    };
  } catch (err) {
    return catchFault(err, instruction, program, state, vars, pc);
  }
}

/** One step that awaits handlers, so a task may call an async child (for example an Arazzo workflow). */
export async function stepOnceAsync(args: StepArgs): Promise<StepResult> {
  const { program, pc, state, functions = {} } = args;
  const instruction = program.code[pc];
  if (instruction === undefined) return { pc, state, done: true, effect: null, fault: null };
  if (instruction.op === 'runIsolated') return isolatedStep(instruction, program, state, functions, pc);
  if (instruction.op !== 'call' && instruction.op !== 'runChild') return stepOnce(args);
  const vars = state.vars;
  try {
    if (instruction.op === 'call') {
      const name = instruction.name as string;
      const handler = resolveHandler(functions, name);
      if (handler === null) {
        throw new WorkflowError(WORKFLOW_ERRORS.TOOL_UNRESOLVED, `unknown function ${name}`);
      }
      const ctx = { input: state.input, vars, output: state.output };
      const callArgs: Record<string, unknown> = {};
      for (const [key, expr] of Object.entries(instruction.with as Record<string, unknown>)) {
        setOwn(callArgs, key, evaluate(expr, ctx));
      }
      const result: unknown = await handler(callArgs, ctx);
      return completeCall(result, instruction, state, vars, pc);
    }
    const child = instruction.child as { namespace: string; name: string; version: string };
    const key = `run:${child.namespace}/${child.name}@${child.version}`;
    const handler = resolveHandler(functions, key);
    if (handler === null) {
      throw new WorkflowError(WORKFLOW_ERRORS.RUNTIME_UNDECLARED, `undeclared child workflow ${key}`);
    }
    const ctx = { input: state.input, vars, output: state.output };
    const runArgs: Record<string, unknown> = {};
    for (const [k, expr] of Object.entries(instruction.input as Record<string, unknown>)) {
      setOwn(runArgs, k, evaluate(expr, ctx));
    }
    const result = await handler(
      { ...runArgs, taskPath: instruction.name, timeoutTicks: instruction.timeoutTicks }, ctx,
    ) as ChildResult | null | undefined;
    return completeChild(result, key, instruction, state, vars, pc);
  } catch (err) {
    return catchFault(err, instruction, program, state, vars, pc);
  }
}


/** Drive a compiled program to completion, a wait, or a fault. */
export function runProgram(
  compiled: CompiledDefinition,
  input: unknown,
  functions: FunctionRegistry = {},
  { maxSteps = 10000 }: { maxSteps?: number } = {},
): RunProgramResult {
  const program: CompiledProgram = compiled.program;
  let state = initialState(input);
  let pc = 0;
  const trace: TraceEntry[] = [];
  for (let i = 0; i < maxSteps; i += 1) {
    const step = stepOnce({ program, pc, state, functions });
    const effect: Effect | null = step.effect;
    const entry: TraceEntry = { pc, ...(effect ?? {}) };
    if (step.fault) entry.fault = step.fault;
    trace.push(entry);
    state = step.state;
    if (step.done) return { status: 'completed', state, trace, pc, fault: null };
    if (step.fault) return { status: 'failed', state, trace, pc, fault: step.fault };
    if (step.waiting) return { status: 'waiting', state, trace, pc, waiting: step.waiting, fault: null };
    pc = step.pc;
  }
  return {
    status: 'failed',
    state,
    trace,
    pc,
    waiting: null,
    fault: { type: WORKFLOW_ERRORS.STEP_LIMIT, title: 'step limit exceeded', status: null, retryable: false },
  };
}

/** Drive a compiled program to completion, a wait or a fault, awaiting thenable handlers. */
export async function runProgramAsync(
  compiled: CompiledDefinition,
  input: unknown,
  functions: FunctionRegistry = {},
  { maxSteps = 10000 }: { maxSteps?: number } = {},
): Promise<RunProgramResult> {
  const program: CompiledProgram = compiled.program;
  let state = initialState(input);
  let pc = 0;
  const trace: TraceEntry[] = [];
  for (let i = 0; i < maxSteps; i += 1) {
    const step = await stepOnceAsync({ program, pc, state, functions });
    const effect: Effect | null = step.effect;
    const entry: TraceEntry = { pc, ...(effect ?? {}) };
    if (step.fault) entry.fault = step.fault;
    trace.push(entry);
    state = step.state;
    if (step.done) return { status: 'completed', state, trace, pc, fault: null };
    if (step.fault) return { status: 'failed', state, trace, pc, fault: step.fault };
    if (step.waiting) return { status: 'waiting', state, trace, pc, waiting: step.waiting, fault: null };
    pc = step.pc;
  }
  return {
    status: 'failed',
    state,
    trace,
    pc,
    waiting: null,
    fault: { type: WORKFLOW_ERRORS.STEP_LIMIT, title: 'step limit exceeded', status: null, retryable: false },
  };
}
