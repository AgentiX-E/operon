// Arazzo 1.0.1 <-> Open Workflow 1.1.0 interoperability layer.
//
// Arazzo coordinates API operations from OpenAPI descriptions; Open Workflow
// coordinates general tasks. Both runtimes keep the same seam: a pure step
// (no clock, no socket, no process state) plus an injected transport or
// function registry. This module binds them in both directions and writes
// both sides into one digest-chained audit trail:
//
//   Arazzo -> Open Workflow : createOpenWorkflowTransport(programs, options)
//   Open Workflow -> Arazzo : bindArazzoWorkflow(compiled, options)
//   audited program run     : runOpenWorkflow(compiled, input, options)
//
// Every invocation is bounded by a call budget so a mistaken cycle between the
// two engines fails with a named error instead of recursing without end.

import {
  ARAZZO_SCHEMA, ARAZZO_VERSION, runArazzo,
} from './arazzo.js';
import type { ArazzoFault, CompiledArazzo } from './arazzo.js';
import { WorkflowError, WORKFLOW_ERRORS } from './errors.js';
import { hash } from './hash.js';
import { initialState, stepOnceAsync } from './interpret.js';
import { getOwn, setOwn } from './own.js';
import type { ArazzoTransport, ArazzoTransportRequest, ArazzoTransportResponse } from './arazzo.js';
import type { WorkflowAudit } from './audit.js';
import type {
  CompiledDefinition, CompiledInstruction, CompiledProgram, Fault, FunctionRegistry,
  GlobalFunction, RunState, TraceEntry, WaitingState,
} from './types.js';

export const OPENWORKFLOW_VERSION = '1.1.0';
export const OPENWORKFLOW_SCHEMA = 'operon.workflow.openworkflow/v1';
export const INTEROP_DEFAULTS = Object.freeze({ maxSteps: 10000, maxCalls: 1000 });

const RUN_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SEGMENT = /^[A-Za-z0-9._-]{1,64}$/;
const JSON_HEADERS = Object.freeze({ 'content-type': 'application/json' });
const MAX_LIMIT = 100000;

export interface OpenWorkflowTransportOptions {
  readonly audit?: WorkflowAudit | undefined;
  readonly functions?: FunctionRegistry | undefined;
  readonly maxSteps?: number | undefined;
  readonly maxCalls?: number | undefined;
  readonly strict?: boolean | undefined;
}

export interface ArazzoWorkflowBindingOptions {
  readonly transport: ArazzoTransport;
  readonly workflowId?: string | undefined;
  readonly namespace?: string | undefined;
  readonly name?: string | undefined;
  readonly version?: string | undefined;
  readonly audit?: WorkflowAudit | undefined;
  readonly maxSteps?: number | undefined;
  readonly maxCalls?: number | undefined;
  readonly runId?: string | undefined;
}

export interface ArazzoWorkflowBinding {
  readonly key: string;
  readonly workflowId: string;
  readonly handler: GlobalFunction;
}

export interface OpenWorkflowRunOptions {
  readonly functions?: FunctionRegistry | undefined;
  readonly maxSteps?: number | undefined;
  readonly audit?: WorkflowAudit | undefined;
  readonly runId?: string | undefined;
}

export interface OpenWorkflowRunResult {
  readonly status: 'completed' | 'failed' | 'waiting';
  readonly state: RunState;
  readonly trace: readonly TraceEntry[];
  readonly fault: Fault | null;
  readonly waiting: WaitingState | null;
  readonly steps: number;
  readonly auditDigest: string | null;
}

function invalid(message: string, details: Record<string, unknown> = {}): WorkflowError {
  return new WorkflowError(WORKFLOW_ERRORS.INTEROP_INVALID, message, details);
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCompiledProgram(value: unknown): value is CompiledDefinition {
  return isPlain(value)
    && isPlain(value.program)
    && Array.isArray(value.program.code)
    && isPlain(value.document)
    && typeof value.digest === 'string'
    && value.digest.length > 0;
}

function isCompiledArazzo(value: unknown): value is CompiledArazzo {
  return isPlain(value)
    && value.schema === ARAZZO_SCHEMA
    && isPlain(value.workflows)
    && isPlain(value.info)
    && typeof value.digest === 'string'
    && value.digest.length > 0;
}

function isAudit(value: unknown): value is WorkflowAudit {
  return isPlain(value) && typeof value.append === 'function' && typeof value.head === 'function';
}

function auditOf(value: unknown): WorkflowAudit | undefined {
  if (value === undefined) return undefined;
  if (!isAudit(value)) throw invalid('audit must provide append() and head()');
  return value;
}

function checkOptions(value: unknown, allowed: readonly string[], label: string): Record<string, unknown> {
  if (!isPlain(value)) throw invalid(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw invalid(`unknown ${label} field ${key}`);
  }
  return value;
}

function boundedInteger(value: unknown, label: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
    throw invalid(`${label} must be an integer between 1 and ${MAX_LIMIT}`);
  }
  return value;
}

function functionsOf(value: unknown): FunctionRegistry {
  if (value === undefined) return {};
  if (!isPlain(value)) throw invalid('functions must be an object');
  return value as FunctionRegistry;
}

function runIdOf(value: unknown, fallback: string): string {
  const runId = value === undefined ? fallback : value;
  if (typeof runId !== 'string' || !RUN_ID.test(runId)) {
    throw invalid('runId must be 1..128 safe characters');
  }
  return runId;
}

function trimHyphens(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '-') start += 1;
  while (end > start && value[end - 1] === '-') end -= 1;
  return value.slice(start, end);
}

function slug(value: unknown, fallback: string): string {
  const text = typeof value === 'string'
    ? trimHyphens(value.toLowerCase().replace(/[^a-z0-9._-]+/g, '-'))
    : '';
  const picked = text.length === 0 ? fallback : text;
  return picked.length > 64 ? picked.slice(0, 64) : picked;
}

function segmentOf(value: unknown, label: string, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !SEGMENT.test(value)) {
    throw invalid(`${label} must be 1..64 safe path characters`);
  }
  return value;
}

function derivedRunId(runId: string, stepId: string): string {
  const clean = stepId.replace(/[^A-Za-z0-9._:-]/g, '_');
  const combined = `${runId}.${clean}`;
  return combined.length > 128 ? combined.slice(0, 128) : combined;
}

function stepNameOf(instruction: CompiledInstruction | undefined, pc: number): string {
  if (instruction === undefined) return `end#${pc}`;
  if (typeof instruction.name === 'string' && instruction.name.length > 0) return instruction.name;
  return `${instruction.op}#${pc}`;
}

function jsonResponse(status: number, body: unknown): ArazzoTransportResponse {
  return { status, headers: JSON_HEADERS, body };
}

/** Run a compiled Open Workflow program, awaiting async handlers and recording audit events. */
export async function runOpenWorkflow(
  compiled: CompiledDefinition,
  input: unknown,
  options: OpenWorkflowRunOptions = {},
): Promise<OpenWorkflowRunResult> {
  if (!isCompiledProgram(compiled)) throw invalid('compiled definition must carry a program, document and digest');
  const opts = checkOptions(options, ['functions', 'maxSteps', 'audit', 'runId'], 'open workflow options');
  const functions = functionsOf(opts.functions);
  const maxSteps = boundedInteger(opts.maxSteps, 'maxSteps', INTEROP_DEFAULTS.maxSteps);
  const audit = auditOf(opts.audit);
  const runId = runIdOf(opts.runId, 'workflow-run');
  const document = compiled.document as Record<string, unknown>;
  const rawName = getOwn(document, 'name');
  const workflowName = typeof rawName === 'string' && rawName.length > 0 ? rawName : 'workflow';
  const program: CompiledProgram = compiled.program;
  const emit = (type: string, data: Record<string, unknown>): void => {
    audit?.append({ type, runId, data });
  };
  emit('workflow.run.started', { workflow: workflowName, inputDigest: hash(input) });
  let state = initialState(input);
  let pc = 0;
  const trace: TraceEntry[] = [];
  let steps = 0;
  let status: OpenWorkflowRunResult['status'] = 'failed';
  let fault: Fault | null = null;
  let waiting: WaitingState | null = null;
  let terminated = false;
  for (let i = 0; i < maxSteps; i += 1) {
    const instruction = program.code[pc];
    const stepName = stepNameOf(instruction, pc);
    const op = instruction === undefined ? 'end' : instruction.op;
    emit('workflow.step.started', { step: stepName, op });
    const result = await stepOnceAsync({ program, pc, state, functions });
    steps += 1;
    const entry: TraceEntry = { pc, ...(result.effect ?? {}) };
    if (result.fault) entry.fault = result.fault;
    trace.push(entry);
    state = result.state;
    if (result.fault) emit('workflow.step.failed', { step: stepName, op, faultType: result.fault.type });
    else emit('workflow.step.completed', { step: stepName, op });
    if (result.done) {
      status = 'completed';
      terminated = true;
      emit('workflow.run.completed', { workflow: workflowName, steps, outputDigest: hash(state.output) });
      break;
    }
    if (result.fault) {
      status = 'failed';
      fault = result.fault;
      terminated = true;
      emit('workflow.run.failed', { workflow: workflowName, steps, faultType: result.fault.type });
      break;
    }
    if (result.waiting) {
      status = 'waiting';
      waiting = result.waiting;
      terminated = true;
      emit('workflow.run.waiting', { workflow: workflowName, steps });
      break;
    }
    pc = result.pc;
  }
  if (!terminated) {
    fault = Object.freeze({
      type: WORKFLOW_ERRORS.STEP_LIMIT, title: 'step limit exceeded', status: null, retryable: false,
    });
    status = 'failed';
    emit('workflow.run.failed', { workflow: workflowName, steps, faultType: fault.type });
  }
  return Object.freeze({
    status,
    state,
    trace: Object.freeze(trace),
    fault: fault === null ? null : Object.freeze(fault),
    waiting,
    steps,
    auditDigest: audit === undefined ? null : audit.head().digest,
  });
}

/**
 * Expose compiled Open Workflow programs as Arazzo transport operations.
 * `operationId` (or `workflowId` for a workflow-target step) selects a program;
 * the program receives `{ operationId, workflowId, stepId, target, parameters, body }`
 * as its input and its output becomes the response body with status 200.
 */
export function createOpenWorkflowTransport(
  programs: Readonly<Record<string, CompiledDefinition>>,
  options: OpenWorkflowTransportOptions = {},
): ArazzoTransport {
  if (!isPlain(programs)) throw invalid('programs must be an object of compiled definitions');
  const table: Record<string, CompiledDefinition> = {};
  for (const [name, program] of Object.entries(programs)) {
    if (!isCompiledProgram(program)) throw invalid(`program ${name} must be a compiled definition`);
    setOwn(table, name, program);
  }
  const opts = checkOptions(options, ['audit', 'functions', 'maxSteps', 'maxCalls', 'strict'], 'transport options');
  const audit = auditOf(opts.audit);
  const functions = functionsOf(opts.functions);
  const maxSteps = boundedInteger(opts.maxSteps, 'maxSteps', INTEROP_DEFAULTS.maxSteps);
  const maxCalls = boundedInteger(opts.maxCalls, 'maxCalls', INTEROP_DEFAULTS.maxCalls);
  const strict = opts.strict === undefined ? false : opts.strict;
  if (typeof strict !== 'boolean') throw invalid('strict must be a boolean');
  let calls = 0;
  return async (request: ArazzoTransportRequest): Promise<ArazzoTransportResponse> => {
    if (!isPlain(request) || typeof request.runId !== 'string' || typeof request.stepId !== 'string'
      || !isPlain(request.target) || typeof request.target.ref !== 'string') {
      throw invalid('open workflow transport requires a request with runId, stepId and target.ref');
    }
    if (calls >= maxCalls) {
      throw new WorkflowError(WORKFLOW_ERRORS.INTEROP_LIMIT, `open workflow call budget of ${maxCalls} exceeded`, { maxCalls });
    }
    calls += 1;
    const operationId = request.target.ref;
    const program = getOwn(table, operationId) as CompiledDefinition | undefined;
    if (program === undefined) {
      if (strict) throw invalid(`no open workflow program registered for ${operationId}`, { operationId });
      return jsonResponse(404, { error: 'unknown_operation', operationId });
    }
    const parameters: Record<string, unknown> = {};
    for (const parameter of request.parameters) {
      setOwn(parameters, parameter.name, parameter.value);
    }
    const input = {
      operationId,
      workflowId: request.workflowId,
      stepId: request.stepId,
      target: { kind: request.target.kind, ref: operationId },
      parameters,
      body: request.body === null ? null : request.body.payload,
    };
    const result = await runOpenWorkflow(program, input, {
      functions,
      maxSteps,
      ...(audit === undefined ? {} : { audit }),
      runId: derivedRunId(request.runId, request.stepId),
    });
    if (result.status === 'completed') return jsonResponse(200, stateOutput(result.state));
    if (result.status === 'waiting') return jsonResponse(202, { status: 'waiting', waiting: result.waiting });
    const fault = result.fault as Fault;
    const status = typeof fault.status === 'number' && Number.isInteger(fault.status)
      && fault.status >= 100 && fault.status <= 599 ? fault.status : 500;
    return jsonResponse(status, {
      status: 'failed',
      fault: { type: fault.type, title: fault.title, retryable: fault.retryable },
    });
  };
}

function stateOutput(state: RunState): unknown {
  return state.output === undefined ? null : state.output;
}

/**
 * Bind a compiled Arazzo workflow to the Open Workflow `run` task seam.
 * The returned handler is async, so it must be driven by `runOpenWorkflow`
 * (or `runProgramAsync`); it resolves to a completed child with the workflow
 * output or a failed child with the Arazzo fault message.
 */
export function bindArazzoWorkflow(
  compiled: CompiledArazzo,
  options: ArazzoWorkflowBindingOptions,
): ArazzoWorkflowBinding {
  if (!isCompiledArazzo(compiled)) throw invalid('compiled arazzo must carry workflows, info and digest');
  const opts = checkOptions(options, [
    'transport', 'workflowId', 'namespace', 'name', 'version', 'audit', 'maxSteps', 'maxCalls', 'runId',
  ], 'arazzo binding options');
  if (typeof opts.transport !== 'function') throw invalid('binding transport must be a function');
  const transport = opts.transport as ArazzoTransport;
  const workflows = compiled.workflows as Readonly<Record<string, unknown>>;
  let workflowId: string;
  if (opts.workflowId === undefined) {
    const ids = Object.keys(workflows);
    const only = ids.length === 1 ? ids[0] as string : null;
    if (only === null) throw invalid('workflowId is required when the document has zero or multiple workflows');
    workflowId = only;
  } else {
    if (typeof opts.workflowId !== 'string' || opts.workflowId.length === 0) {
      throw invalid('workflowId must be a non-empty string');
    }
    workflowId = opts.workflowId;
  }
  if (getOwn(workflows, workflowId) === undefined) throw invalid(`unknown workflow ${workflowId}`);
  const info = compiled.info as unknown as Record<string, unknown>;
  const namespace = segmentOf(opts.namespace, 'namespace', 'arazzo');
  const name = segmentOf(opts.name, 'name', slug(getOwn(info, 'title'), 'arazzo'));
  const version = segmentOf(opts.version, 'version', slug(getOwn(info, 'version'), ARAZZO_VERSION));
  const audit = auditOf(opts.audit);
  const maxSteps = boundedInteger(opts.maxSteps, 'maxSteps', INTEROP_DEFAULTS.maxSteps);
  const maxCalls = boundedInteger(opts.maxCalls, 'maxCalls', INTEROP_DEFAULTS.maxCalls);
  const runId = runIdOf(opts.runId, 'arazzo-run');
  const key = `run:${namespace}/${name}@${version}`;
  let calls = 0;
  const handler: GlobalFunction = async (args: Record<string, unknown>) => {
    if (calls >= maxCalls) {
      throw new WorkflowError(WORKFLOW_ERRORS.INTEROP_LIMIT, `arazzo binding call budget of ${maxCalls} exceeded`, { maxCalls });
    }
    calls += 1;
    const inputs: Record<string, unknown> = {};
    if (isPlain(args)) {
      for (const [inputName, value] of Object.entries(args)) {
        if (inputName !== 'taskPath' && inputName !== 'timeoutTicks') setOwn(inputs, inputName, value);
      }
    }
    const result = await runArazzo(compiled, workflowId, inputs, {
      transport,
      ...(audit === undefined ? {} : { audit }),
      runId,
      maxSteps,
    });
    if (result.status === 'completed') return { status: 'completed', output: result.output };
    const fault = result.fault as ArazzoFault;
    return { status: 'failed', title: fault.message };
  };
  return Object.freeze({ key, workflowId, handler });
}
