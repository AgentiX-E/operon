// Arazzo 1.0.1 round-trip and in-process runtime for API skills.
//
// `fromArazzo` rebuilds a validated `operon.apiskill.skill/v1` document from
// an exported Arazzo description (same catalog, runtime expressions rewritten
// back to `{{...}}` bindings). `executeSkill` runs a skill against an injected
// transport (no network of its own): it resolves input and prior-step output
// bindings, checks `status-in` success criteria, projects declared outputs,
// and follows `goto` / `end` / `retry` transitions under a transition budget.
// `runArazzo` composes the two so an exported document executes end to end.

import {
  API_SKILL_SCHEMA, API_SKILL_ERRORS, ApiSkillError, inputError, isObject, deepFreeze,
} from './internal.js';
import { API_SKILL_ENVIRONMENT_PARAMETER } from './compose.js';
import { validateSkill } from './validate.js';
import { projectResponse } from './projection.js';
import { ARAZZO_VERSION } from './arazzo.js';
import type { SkillRunOutcome } from '../types.js';

export const API_SKILL_RUNTIME_SCHEMA = 'operon.apiskill.runtime/v1';
export const ARAZZO_RUNTIME_DEFAULT_MAX_TRANSITIONS = 100;

interface RuntimeSkillStep extends Record<string, unknown> {
  stepId: string;
  operationId: string;
  method: string;
  path: string;
  inputs: { path: Record<string, unknown>; query: Record<string, unknown>; body: Record<string, unknown> };
  extract: { outputs: Record<string, unknown> };
  successCriteria: unknown[];
  onSuccess: unknown[];
  onFailure: unknown[];
}

interface RuntimeSkill extends Record<string, unknown> {
  schema: string;
  name: string;
  version: string;
  task: string;
  environmentParameter: string;
  inputs: Record<string, unknown>;
  steps: RuntimeSkillStep[];
}

interface RuntimeSkillStepDoc extends Record<string, unknown> {
  stepId: string;
  operationId: string;
  method: string;
  path: string;
  inputs?: unknown;
  extract?: unknown;
  successCriteria?: unknown;
  onSuccess?: unknown;
  onFailure?: unknown;
}

interface RuntimeSkillDoc extends Record<string, unknown> {
  steps: RuntimeSkillStepDoc[];
}

interface ResolvedStepRequest extends Record<string, unknown> {
  stepId: unknown;
  operationId: unknown;
  method: unknown;
  path: unknown;
  parameters: { path: Record<string, unknown>; query: Record<string, unknown> };
  body: Record<string, unknown>;
}

interface RuntimeTransport {
  invoke(request: Record<string, unknown>): unknown | Promise<unknown>;
}

type RuntimeHistoryEntry = SkillRunOutcome['steps'][number];

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function copyValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    return items.map(copyValue);
  }
  if (isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) out[key] = copyValue(value[key]);
    return out;
  }
  return value;
}

function fromRuntimeExpression(text: string): string {
  const inputMatch = /^\$(?:input|inputs)\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(text);
  if (inputMatch !== null) return `{{input.${inputMatch[1]!}}}`;
  const stepMatch = /^\$steps\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(text);
  if (stepMatch !== null) return `{{steps.${stepMatch[1]!}.outputs.${stepMatch[2]!}}}`;
  throw inputError(`unsupported Arazzo runtime expression ${text}`);
}

function rewriteFromArazzo(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  if (/^\$[A-Za-z_][A-Za-z0-9_-]*\./.test(value)) return fromRuntimeExpression(value);
  let out = '';
  let at = 0;
  let changed = false;
  while (at < value.length) {
    const start = value.indexOf('{$', at);
    if (start === -1) {
      out += value.slice(at);
      break;
    }
    const close = value.indexOf('}', start + 2);
    if (close === -1) {
      out += value.slice(at);
      break;
    }
    out += value.slice(at, start) + fromRuntimeExpression(value.slice(start + 1, close));
    at = close + 1;
    changed = true;
  }
  return changed ? out : value;
}

function rewriteDeepFromArazzo(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    return items.map(rewriteDeepFromArazzo);
  }
  if (isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) out[key] = rewriteDeepFromArazzo(value[key]);
    return out;
  }
  return rewriteFromArazzo(value);
}

function outputPathOf(expression: unknown): string {
  const prefix = '$response.body#/';
  if (typeof expression !== 'string' || !expression.startsWith(prefix)) {
    throw inputError('Arazzo step outputs must use $response.body#/ pointers');
  }
  const pointer = expression.slice(prefix.length);
  return pointer === '' ? 'body' : `body.${pointer.split('/').join('.')}`;
}

/**
 * Rebuild a validated skill document from an Arazzo 1.0.1 description and the
 * catalog it references. Throws typed `E_API_SKILL_INPUT` /
 * `E_COMPOSE_UNKNOWN_OPERATION` errors on malformed documents.
 */
export function fromArazzo(document: unknown, catalog: unknown): RuntimeSkill {
  if (!isObject(catalog) || !Array.isArray(catalog.operations)) {
    throw inputError('fromArazzo needs an API catalog');
  }
  const catalogOperations: unknown[] = catalog.operations;
  if (!isObject(document) || document.arazzo !== ARAZZO_VERSION || !Array.isArray(document.workflows)
    || document.workflows.length !== 1) {
    throw inputError('fromArazzo needs an Arazzo 1.0.1 document with one workflow');
  }
  const workflows: unknown[] = document.workflows;
  const workflow = workflows[0];
  if (!isObject(workflow) || typeof workflow.workflowId !== 'string' || workflow.workflowId === ''
    || !Array.isArray(workflow.steps) || workflow.steps.length === 0) {
    throw inputError('Arazzo workflow needs a workflowId and non-empty steps');
  }
  const workflowId = workflow.workflowId;
  const workflowSteps: unknown[] = workflow.steps;
  const documentInfo = document.info;
  const info = isObject(documentInfo) ? documentInfo : {};
  const version = typeof info.version === 'string' && info.version !== '' ? info.version : '0.1.0';
  const steps: RuntimeSkillStep[] = workflowSteps.map((step) => {
    if (!isObject(step) || typeof step.stepId !== 'string' || step.stepId === ''
      || typeof step.operationId !== 'string' || step.operationId === '') {
      throw inputError('Arazzo step needs stepId and operationId');
    }
    const stepId = step.stepId;
    const operationId = step.operationId;
    const operation = catalogOperations.find((candidate) => isObject(candidate)
      && candidate.operationId === operationId);
    if (operation === undefined || !isObject(operation)) {
      throw new ApiSkillError(API_SKILL_ERRORS.UNKNOWN_OPERATION, `step ${stepId} names an unknown operation`, {
        stepId, operationId,
      });
    }
    const pathInputs: Record<string, unknown> = {};
    const queryInputs: Record<string, unknown> = {};
    const bodyInputs: Record<string, unknown> = {};
    const rawParameters: unknown[] = Array.isArray(step.parameters) ? step.parameters : [];
    for (const parameter of rawParameters) {
      if (!isObject(parameter) || typeof parameter.name !== 'string' || parameter.name === '') {
        throw inputError('Arazzo parameter needs a name');
      }
      const location = parameter.in;
      if (location !== 'path' && location !== 'query') {
        throw inputError(`unsupported Arazzo parameter location ${location}`);
      }
      const value = rewriteFromArazzo(parameter.value);
      if (location === 'path') pathInputs[parameter.name] = value;
      else queryInputs[parameter.name] = value;
    }
    if (step.requestBody !== undefined) {
      if (!isObject(step.requestBody) || !isObject(step.requestBody.payload)) {
        throw inputError('Arazzo requestBody needs an object payload');
      }
      const payload = rewriteDeepFromArazzo(step.requestBody.payload) as Record<string, unknown>;
      for (const key of Object.keys(payload)) bodyInputs[key] = payload[key];
    }
    const outputs: Record<string, unknown> = {};
    const stepOutputs = step.outputs;
    if (stepOutputs !== undefined) {
      if (!isObject(stepOutputs)) throw inputError('Arazzo step outputs must be an object');
      for (const name of Object.keys(stepOutputs)) outputs[name] = outputPathOf(stepOutputs[name]);
    }
    const rawSuccessCriteria: unknown[] = Array.isArray(step.successCriteria) ? step.successCriteria : [];
    const rawOnSuccess: unknown[] = Array.isArray(step.onSuccess) ? step.onSuccess : [];
    const rawOnFailure: unknown[] = Array.isArray(step.onFailure) ? step.onFailure : [];
    return {
      stepId,
      operationId,
      method: operation.method as string,
      path: operation.pathTemplate as string,
      inputs: { path: pathInputs, query: queryInputs, body: bodyInputs },
      extract: { outputs },
      successCriteria: rawSuccessCriteria.map(copyValue),
      onSuccess: rawOnSuccess.map(copyValue),
      onFailure: rawOnFailure.map(copyValue),
    };
  });
  const rawInputs = isObject(workflow.inputs) ? workflow.inputs : {};
  const skill: RuntimeSkill = {
    schema: API_SKILL_SCHEMA,
    name: workflowId,
    version,
    task: typeof workflow.summary === 'string' ? workflow.summary : '',
    environmentParameter: API_SKILL_ENVIRONMENT_PARAMETER,
    inputs: copyValue(rawInputs) as Record<string, unknown>,
    steps,
  };
  validateSkill(skill, catalog);
  return deepFreeze(skill);
}

function lookupReference(
  expression: string,
  inputs: Record<string, unknown>,
  outputs: Record<string, unknown>,
  secrets: Record<string, unknown>,
): unknown {
  const ref = /^(?:input\.([A-Za-z_][A-Za-z0-9_]*)|secrets\.([A-Za-z_][A-Za-z0-9_]*)|steps\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z_][A-Za-z0-9_]*))$/.exec(expression)!;
  if (ref[1] !== undefined) {
    if (!hasOwn(inputs, ref[1])) throw inputError(`runtime input ${ref[1]} is not provided`);
    return inputs[ref[1]];
  }
  if (ref[2] !== undefined) {
    if (!hasOwn(secrets, ref[2])) {
      throw new ApiSkillError(API_SKILL_ERRORS.SECRET_MISSING, 'secret reference is not available', { ref: ref[2] });
    }
    return secrets[ref[2]];
  }
  const holder = outputs[ref[3]!];
  if (!isObject(holder) || !hasOwn(holder, ref[4]!)) {
    throw inputError(`runtime output ${ref[3]}.${ref[4]} is not available`);
  }
  return holder[ref[4]!];
}

function interpolate(
  text: string,
  inputs: Record<string, unknown>,
  outputs: Record<string, unknown>,
  secrets: Record<string, unknown>,
): string {
  let out = '';
  let at = 0;
  while (at < text.length) {
    const open = text.indexOf('{{', at);
    if (open === -1) {
      out += text.slice(at);
      break;
    }
    const close = text.indexOf('}}', open + 2);
    if (close === -1) {
      out += text.slice(at);
      break;
    }
    out += text.slice(at, open) + String(lookupReference(text.slice(open + 2, close).trim(), inputs, outputs, secrets));
    at = close + 2;
  }
  return out;
}

function resolveValue(
  value: unknown,
  inputs: Record<string, unknown>,
  outputs: Record<string, unknown>,
  secrets: Record<string, unknown>,
): unknown {
  if (isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) out[key] = resolveValue(value[key], inputs, outputs, secrets);
    return out;
  }
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    return items.map((item) => resolveValue(item, inputs, outputs, secrets));
  }
  if (typeof value !== 'string') return value;
  const whole = /^\{\{([^}]+)\}\}$/.exec(value);
  if (whole !== null) return lookupReference(whole[1]!.trim(), inputs, outputs, secrets);
  return interpolate(value, inputs, outputs, secrets);
}

export function resolveStepRequest(
  step: Record<string, unknown>,
  inputs: Record<string, unknown>,
  outputs: Record<string, unknown>,
  secrets: Record<string, unknown> = {},
): ResolvedStepRequest {
  const source = isObject(step.inputs) ? step.inputs : {};
  const pathSource = isObject(source.path) ? source.path : {};
  const querySource = isObject(source.query) ? source.query : {};
  const bodySource = isObject(source.body) ? source.body : {};
  const path: Record<string, unknown> = {};
  for (const name of Object.keys(pathSource)) path[name] = resolveValue(pathSource[name], inputs, outputs, secrets);
  const query: Record<string, unknown> = {};
  for (const name of Object.keys(querySource)) query[name] = resolveValue(querySource[name], inputs, outputs, secrets);
  const body: Record<string, unknown> = {};
  for (const name of Object.keys(bodySource)) body[name] = resolveValue(bodySource[name], inputs, outputs, secrets);
  return {
    stepId: step.stepId,
    operationId: step.operationId,
    method: step.method,
    path: step.path,
    parameters: { path, query },
    body,
  };
}

function criterionMatches(criterion: unknown, response: Record<string, unknown>): boolean {
  if (!isObject(criterion) || criterion.condition !== 'status-in' || !Array.isArray(criterion.status)) {
    throw inputError('only status-in success criteria are supported');
  }
  const statuses: unknown[] = criterion.status;
  return statuses.includes(response.status);
}

/** True when every declared success criterion matches the response. */
export function stepSucceeded(step: Record<string, unknown>, response: Record<string, unknown>): boolean {
  const criteria: unknown[] = Array.isArray(step.successCriteria) ? step.successCriteria : [];
  return criteria.every((criterion) => criterionMatches(criterion, response));
}

function stepIndex(indexOf: Map<string, number>, stepId: unknown): number {
  const found = indexOf.get(stepId as string);
  if (found === undefined) throw inputError(`transition references unknown step ${stepId}`);
  return found;
}

function outcome(
  ok: boolean,
  reason: string | null,
  outputs: Record<string, Record<string, unknown>>,
  history: RuntimeHistoryEntry[],
  calls: number,
): SkillRunOutcome {
  return deepFreeze({
    schema: API_SKILL_RUNTIME_SCHEMA, ok, reason, outputs, steps: history, calls,
  });
}

function isRuntimeTransport(value: unknown): value is RuntimeTransport {
  return isObject(value) && typeof value.invoke === 'function';
}

/**
 * Execute a validated skill through an injected transport
 * (`{ invoke(request) } -> Promise<{ status, body }>`). Options: inputs?,
 * transport, maxTransitions?.
 */
export async function executeSkill(skill: unknown, catalog: unknown, options: unknown = {}): Promise<SkillRunOutcome> {
  validateSkill(skill, catalog);
  const skillDoc = skill as RuntimeSkillDoc;
  if (!isObject(options)) throw inputError('executeSkill needs an options object');
  const inputs = options.inputs === undefined ? {} : options.inputs;
  if (!isObject(inputs)) throw inputError('executeSkill inputs must be an object');
  const transport = options.transport;
  if (!isRuntimeTransport(transport)) {
    throw inputError('executeSkill needs a transport with an invoke function');
  }
  const secrets = options.secrets === undefined ? {} : options.secrets;
  if (!isObject(secrets)) throw inputError('executeSkill secrets must be an object');
  const maxTransitions = options.maxTransitions === undefined
    ? ARAZZO_RUNTIME_DEFAULT_MAX_TRANSITIONS : options.maxTransitions;
  if (typeof maxTransitions !== 'number' || !Number.isInteger(maxTransitions) || maxTransitions <= 0) {
    throw inputError('maxTransitions must be a positive integer');
  }
  const indexOf = new Map<string, number>(
    skillDoc.steps.map((step, position): [string, number] => [step.stepId, position]),
  );
  const outputs: Record<string, Record<string, unknown>> = {};
  const history: RuntimeHistoryEntry[] = [];
  const attempts = new Map<string, number>();
  let index = 0;
  let transitions = 0;
  let calls = 0;
  while (index < skillDoc.steps.length) {
    if (transitions >= maxTransitions) throw inputError(`step transition budget ${maxTransitions} exceeded`);
    transitions += 1;
    const step = skillDoc.steps[index]!;
    const response = await transport.invoke(resolveStepRequest(step, inputs, outputs, secrets));
    calls += 1;
    const result: Record<string, unknown> = isObject(response) ? response : {};
    const attempt = (attempts.get(step.stepId) ?? 0) + 1;
    attempts.set(step.stepId, attempt);
    const ok = stepSucceeded(step, result);
    history.push({
      stepId: step.stepId, operationId: step.operationId, status: result.status, attempts: attempt, ok,
    });
    if (ok) {
      const projected = projectResponse(skill, step.stepId, result.body);
      outputs[step.stepId] = { ...projected.outputs };
      const actions: unknown[] = Array.isArray(step.onSuccess) ? step.onSuccess : [];
      let moved = false;
      for (const action of actions) {
        if (!isObject(action)) throw inputError('success transition must be an object');
        if (action.type === 'end') {
          const reason = typeof action.reason === 'string' ? action.reason : null;
          return outcome(true, reason, outputs, history, calls);
        }
        if (action.type === 'goto') {
          index = stepIndex(indexOf, action.stepId);
          moved = true;
          break;
        }
        throw inputError(`unsupported success transition ${action.type}`);
      }
      if (!moved) index += 1;
      continue;
    }
    const actions: unknown[] = Array.isArray(step.onFailure) ? step.onFailure : [];
    let retried = false;
    let jumped = false;
    let ended = false;
    let reason: string | null = null;
    for (const action of actions) {
      if (!isObject(action)) throw inputError('failure transition must be an object');
      if (action.type === 'retry') {
        const rawMaxAttempts = action.maxAttempts;
        const maxAttempts = typeof rawMaxAttempts === 'number' && Number.isInteger(rawMaxAttempts)
          && rawMaxAttempts > 0 ? rawMaxAttempts : 1;
        if (attempt < maxAttempts) {
          retried = true;
          break;
        }
        continue;
      }
      if (action.type === 'end') {
        ended = true;
        reason = typeof action.reason === 'string' ? action.reason : null;
        break;
      }
      if (action.type === 'goto') {
        index = stepIndex(indexOf, action.stepId);
        jumped = true;
        break;
      }
      throw inputError(`unsupported failure transition ${action.type}`);
    }
    if (retried) continue;
    if (ended) return outcome(false, reason, outputs, history, calls);
    if (jumped) continue;
    return outcome(false, null, outputs, history, calls);
  }
  return outcome(true, null, outputs, history, calls);
}

/** Rebuild a skill from an Arazzo document and execute it through `executeSkill`. */
export async function runArazzo(document: unknown, catalog: unknown, options: unknown = {}): Promise<SkillRunOutcome> {
  return executeSkill(fromArazzo(document, catalog), catalog, options);
}
