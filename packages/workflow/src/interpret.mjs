// Pure step interpreter for a compiled workflow program.
//
// `stepOnce` reads no clock, no random source and no I/O other than the
// injected function registry. It returns the next pc, the next state, the
// observable effect (which the runtime journals) and at most one fault. That
// makes replay byte-identical instead of merely similar.

import { WorkflowError, WORKFLOW_ERRORS } from './errors.mjs';
import { evaluate, evaluationOrLiteral } from './expr.mjs';
import { hash } from './hash.mjs';

export function initialState(input = null) {
  return { input, vars: {}, output: null, outbox: [], forks: [] };
}

const faultOf = (err, instruction) => ({
  type: err.type ?? err.code ?? WORKFLOW_ERRORS.RUNTIME,
  title: err.message,
  status: err.status ?? null,
  retryable: err.retryable ?? false,
  ...(instruction?.handler !== undefined ? { handler: instruction.handler } : {}),
});

export function stepOnce({ program, pc, state, functions = {}, interrupt = null }) {
  const instruction = program.code[pc];
  if (instruction === undefined) return { pc, state, done: true, effect: null, fault: null };
  const vars = state.vars;

  try {
    switch (instruction.op) {
      case 'set': {
        const next = { ...vars };
        for (const [key, expr] of Object.entries(instruction.bindings)) {
          if (expr && typeof expr === 'object' && 'start' in expr && 'each' in expr) {
            const list = evaluate(expr.start, { input: state.input, vars, output: state.output });
            if (!Array.isArray(list)) {
              throw new WorkflowError(WORKFLOW_ERRORS.EXPRESSION_FAILED, `${key} did not resolve to an array`);
            }
            next[key] = { items: list, index: 0, each: expr.each };
          } else {
            next[key] = evaluate(expr, { input: state.input, vars, output: state.output });
          }
        }
        return {
          pc: pc + 1,
          done: false,
          state: { ...state, vars: next },
          effect: { kind: 'set', keys: Object.keys(instruction.bindings) },
          fault: null,
        };
      }
      case 'call': {
        const fn = functions[instruction.name];
        if (typeof fn !== 'function') {
          throw new WorkflowError(WORKFLOW_ERRORS.TOOL_UNRESOLVED, `unknown function ${instruction.name}`);
        }
        const args = {};
        for (const [key, expr] of Object.entries(instruction.with)) {
          args[key] = evaluate(expr, { input: state.input, vars, output: state.output });
        }
        const result = fn(args, { input: state.input, vars, output: state.output });
        const next = instruction.out ? { ...vars, [instruction.out]: result } : vars;
        return {
          pc: pc + 1,
          done: false,
          state: { ...state, vars: next, output: instruction.out ? result : state.output },
          effect: { kind: 'call', name: instruction.name, out: instruction.out ?? null, resultDigest: hash(result) },
          fault: null,
        };
      }
      case 'jmpIfNot': {
        const ctx = { input: state.input, vars, output: state.output };
        if (evaluate(instruction.when, ctx)) {
          return { pc: pc + 1, done: false, state, effect: { kind: 'branch', taken: false }, fault: null };
        }
        return { pc: program.labels[instruction.target], done: false, state, effect: { kind: 'jump', target: instruction.target }, fault: null };
      }
      case 'jmp':
        return { pc: program.labels[instruction.target], done: false, state, effect: { kind: 'jump', target: instruction.target }, fault: null };
      case 'forCheck': {
        const iter = vars[instruction.iter];
        if (!iter || iter.index >= iter.items.length) {
          return { pc: program.labels[instruction.target], done: false, state, effect: { kind: 'jump', target: instruction.target }, fault: null };
        }
        const bound = { ...vars, [iter.each]: iter.items[iter.index] };
        return { pc: pc + 1, done: false, state: { ...state, vars: bound }, effect: { kind: 'iterate', index: iter.index }, fault: null };
      }
      case 'forNext': {
        const iter = vars[instruction.iter];
        return {
          pc: pc + 1,
          done: false,
          state: { ...state, vars: { ...vars, [instruction.iter]: { ...iter, index: iter.index + 1 } } },
          effect: { kind: 'forNext', index: iter.index + 1 },
          fault: null,
        };
      }
      case 'raise': {
        const err = new WorkflowError(WORKFLOW_ERRORS.RAISED, instruction.title, { type: instruction.type });
        err.type = instruction.type;
        err.status = instruction.status;
        err.retryable = false;
        throw err;
      }
      case 'wait': {
        const ctx = { input: state.input, vars, output: state.output };
        if (interrupt && interrupt.key === instruction.key) {
          return {
            pc: pc + 1,
            done: false,
            state: { ...state, vars: { ...vars, [instruction.key]: interrupt.payload ?? null } },
            effect: { kind: 'resume', key: instruction.key },
            fault: null,
          };
        }
        return {
          pc,
          done: false,
          state,
          waiting: {
            key: instruction.key,
            kind: instruction.listen ? 'listen' : 'wait',
            on: instruction.on ?? null,
            until: instruction.until ?? null,
          },
          effect: { kind: instruction.listen ? 'listen' : 'wait', key: instruction.key },
          fault: null,
        };
      }
      case 'emit': {
        const ctx = { input: state.input, vars, output: state.output };
        const seq = state.outbox.length;
        const record = {
          eventId: hash({ name: instruction.name, event: instruction.event, seq }).slice(0, 16),
          type: instruction.event.type,
          source: instruction.event.source ?? 'operon://workflow',
          data: evaluationOrLiteral(instruction.event.data ?? null, ctx),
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
        const key = `run:${instruction.child.namespace}/${instruction.child.name}@${instruction.child.version}`;
        const fn = functions[key];
        if (typeof fn !== 'function') {
          throw new WorkflowError(WORKFLOW_ERRORS.RUNTIME_UNDECLARED, `undeclared child workflow ${key}`);
        }
        const ctx = { input: state.input, vars, output: state.output };
        const args = {};
        for (const [k, expr] of Object.entries(instruction.input)) args[k] = evaluate(expr, ctx);
        const result = fn({ ...args, taskPath: instruction.name, timeoutTicks: instruction.timeoutTicks }, ctx);
        if (result && result.status === 'pending') {
          return {
            pc,
            done: false,
            state,
            waiting: { key: `child:${result.childRunId}`, kind: 'child', childRunId: result.childRunId, childKey: key },
            effect: { kind: 'childSpawn', key, childRunId: result.childRunId },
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
      case 'runIsolated':
        throw new WorkflowError(WORKFLOW_ERRORS.SANDBOX_DISABLED, 'sandbox-bound run requires an injected sandbox provider');
      case 'fork': {
        const frame = { targets: instruction.branches, index: 0, compete: instruction.compete, join: instruction.join };
        return {
          pc: program.labels[instruction.branches[0]],
          done: false,
          state: { ...state, forks: [...state.forks, frame] },
          effect: { kind: 'fork', branches: instruction.branches.length, compete: instruction.compete },
          fault: null,
        };
      }
      case 'branchEnd': {
        const stack = [...state.forks];
        const frame = stack.pop();
        if (frame.index + 1 < frame.targets.length) {
          frame.index += 1;
          stack.push(frame);
          return {
            pc: program.labels[frame.targets[frame.index]],
            done: false,
            state: { ...state, forks: stack },
            effect: { kind: 'branch', index: frame.index },
            fault: null,
          };
        }
        return {
          pc: program.labels[frame.join],
          done: false,
          state: { ...state, forks: stack },
          effect: { kind: 'join', compete: frame.compete },
          fault: null,
        };
      }
      case 'end':
        return { pc, done: true, state, effect: null, fault: null };
      default:
        throw new WorkflowError(WORKFLOW_ERRORS.DEFINITION_INVALID, `unknown instruction op ${String(instruction.op)}`);
    }
  } catch (err) {
    const fault = faultOf(err, instruction);
    if (fault.handler !== undefined) {
      const nextVars = { ...vars, __fault: { type: fault.type, title: fault.title, status: fault.status, retryable: fault.retryable } };
      return {
        pc: program.labels[fault.handler],
        done: false,
        state: { ...state, vars: nextVars },
        effect: { kind: 'catch', at: fault.handler },
        fault: null,
      };
    }
    return { pc, done: false, state, effect: null, fault };
  }
}

/** Drive a compiled program to completion, a wait, or a fault. */
export function runProgram(compiled, input, functions = {}, { maxSteps = 10000 } = {}) {
  let state = initialState(input);
  let pc = 0;
  const trace = [];
  for (let i = 0; i < maxSteps; i += 1) {
    const step = stepOnce({ program: compiled.program, pc, state, functions });
    trace.push({ pc, ...(step.effect ?? {}) });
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
