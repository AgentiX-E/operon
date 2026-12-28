// Native Arazzo 1.0.1 runtime over the workflow execution model.
//
// Arazzo describes API-oriented workflows: each step invokes an OpenAPI
// operation (or a child workflow), checks success criteria against the
// response, projects outputs and branches through success/failure actions
// (end, goto, retry). This module validates and compiles such documents into
// a frozen digest-addressed form, then executes them as pure steps over an
// injected transport. All I/O, wall-clock sleeps for `retryAfter` and durable
// state belong to the host; the engine never opens a socket and never reads a
// clock, so replay is deterministic.

import { WorkflowError, WORKFLOW_ERRORS } from './errors.js';
import { hash } from './hash.js';
import { getOwn, setOwn } from './own.js';
import type { WorkflowAudit } from './audit.js';

export const ARAZZO_VERSION = '1.0.1';
export const ARAZZO_SCHEMA = 'operon.workflow.arazzo/v1';
export const ARAZZO_DEFAULTS = Object.freeze({
  maxSteps: 1000,
  maxRetryLimit: 10,
  defaultRetryLimit: 1,
});
export const ARAZZO_PARAMETER_LOCATIONS = Object.freeze(['path', 'query', 'header', 'cookie'] as const);
export const ARAZZO_ACTION_TYPES = Object.freeze(['end', 'goto', 'retry'] as const);

const CONDITION_OPERATORS = Object.freeze(['==', '!=', '<=', '>=', '<', '>', '&&', '||', '!', 'contains']);

export type ArazzoParameterLocation = (typeof ARAZZO_PARAMETER_LOCATIONS)[number];
export type ArazzoActionType = (typeof ARAZZO_ACTION_TYPES)[number];
export type ArazzoCriterionType = 'simple' | 'regex';

export interface ArazzoIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export interface ArazzoValidation {
  readonly ok: boolean;
  readonly errors: readonly ArazzoIssue[];
}

export interface ArazzoInfo {
  readonly title: string;
  readonly summary: string | null;
  readonly description: string | null;
  readonly version: string;
}

export interface ArazzoSourceDescription {
  readonly name: string;
  readonly url: string;
  readonly type: string;
}

export interface ArazzoParameter {
  readonly name: string;
  readonly location: ArazzoParameterLocation;
  readonly value: unknown;
}

export interface ArazzoCriterion {
  readonly condition: string;
  readonly type: ArazzoCriterionType;
  readonly context: string | null;
}

export interface ArazzoGotoTarget {
  readonly workflowId: string;
  readonly stepIndex: number;
}

export interface ArazzoAction {
  readonly name: string;
  readonly type: ArazzoActionType;
  readonly target: ArazzoGotoTarget | null;
  readonly retryAfter: number | null;
  readonly retryLimit: number | null;
  readonly criteria: readonly ArazzoCriterion[];
}

export interface ArazzoRequestBody {
  readonly contentType: string | null;
  readonly payload: unknown;
}

export type ArazzoStepTarget =
  | { readonly kind: 'operation'; readonly by: 'operationId' | 'operationPath'; readonly ref: string }
  | { readonly kind: 'workflow'; readonly ref: string };

export interface ArazzoStep {
  readonly stepId: string;
  readonly description: string | null;
  readonly target: ArazzoStepTarget;
  readonly parameters: readonly ArazzoParameter[];
  readonly body: ArazzoRequestBody | null;
  readonly successCriteria: readonly ArazzoCriterion[];
  readonly onSuccess: readonly ArazzoAction[] | null;
  readonly onFailure: readonly ArazzoAction[] | null;
  readonly outputs: Readonly<Record<string, unknown>>;
}

export interface ArazzoWorkflow {
  readonly workflowId: string;
  readonly summary: string | null;
  readonly description: string | null;
  readonly inputs: Readonly<Record<string, unknown>> | null;
  readonly steps: readonly ArazzoStep[];
  readonly successActions: readonly ArazzoAction[];
  readonly failureActions: readonly ArazzoAction[];
  readonly outputs: Readonly<Record<string, unknown>>;
}

export interface CompiledArazzo {
  readonly schema: typeof ARAZZO_SCHEMA;
  readonly version: typeof ARAZZO_VERSION;
  readonly info: ArazzoInfo;
  readonly sourceDescriptions: readonly ArazzoSourceDescription[];
  readonly workflows: Readonly<Record<string, ArazzoWorkflow>>;
  readonly digest: string;
}

export interface ArazzoExpressionContext {
  readonly statusCode: number | null;
  readonly response: {
    readonly headers: Readonly<Record<string, string>>;
    readonly body: unknown;
  };
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly steps: Readonly<Record<string, { readonly outputs: Readonly<Record<string, unknown>> }>>;
  readonly workflows: Readonly<Record<string, { readonly inputs: Readonly<Record<string, unknown>> }>>;
}

export interface ArazzoTransportRequest {
  readonly runId: string;
  readonly workflowId: string;
  readonly stepId: string;
  readonly target: ArazzoStepTarget;
  readonly parameters: readonly ArazzoParameter[];
  readonly body: ArazzoRequestBody | null;
}

export interface ArazzoTransportResponse {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: unknown;
}

export type ArazzoTransport = (
  request: ArazzoTransportRequest,
) => ArazzoTransportResponse | Promise<ArazzoTransportResponse>;

export interface ArazzoFault {
  readonly code: string;
  readonly message: string;
  readonly workflowId: string | null;
  readonly stepId: string | null;
  readonly statusCode: number | null;
}

export interface ArazzoStepOutcome {
  readonly workflowId: string;
  readonly stepId: string;
  readonly attempts: number;
  readonly statusCode: number;
  readonly outputs: Readonly<Record<string, unknown>>;
}

export interface ArazzoRunState {
  readonly workflowId: string;
  readonly stepIndex: number;
  readonly status: 'running' | 'completed' | 'failed';
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly steps: Readonly<Record<string, ArazzoStepOutcome>>;
  readonly attempts: Readonly<Record<string, number>>;
  readonly retries: Readonly<Record<string, number>>;
  readonly transitions: number;
  readonly output: unknown;
  readonly fault: ArazzoFault | null;
}

export interface ArazzoStepOptions {
  readonly transport: ArazzoTransport;
  readonly runId?: string | undefined;
  readonly audit?: WorkflowAudit | undefined;
}

export interface ArazzoRunOptions extends ArazzoStepOptions {
  readonly maxSteps?: number | undefined;
}

export interface ArazzoRunResult {
  readonly status: 'completed' | 'failed';
  readonly state: ArazzoRunState;
  readonly output: unknown;
  readonly fault: ArazzoFault | null;
  readonly steps: number;
  readonly auditDigest: string | null;
}

function invalid(message: string): WorkflowError {
  return new WorkflowError(WORKFLOW_ERRORS.ARAZZO_INVALID, message);
}

function expressionError(message: string): WorkflowError {
  return new WorkflowError(WORKFLOW_ERRORS.ARAZZO_EXPRESSION, message);
}

function criterionError(message: string): WorkflowError {
  return new WorkflowError(WORKFLOW_ERRORS.ARAZZO_CRITERION, message);
}

function transportError(message: string): WorkflowError {
  return new WorkflowError(WORKFLOW_ERRORS.ARAZZO_TRANSPORT, message);
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

// ── Validation and compilation ────────────────────────────────────────────

type Add = (path: string, message: string) => void;

interface Components {
  readonly parameters: Record<string, unknown>;
  readonly successActions: Record<string, unknown>;
  readonly failureActions: Record<string, unknown>;
}

function checkKeys(record: Record<string, unknown>, allowed: readonly string[], path: string, add: Add): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key) && !key.startsWith('x-')) add(`${path}/${key}`, `unknown field ${key}`);
  }
}

function requireString(record: Record<string, unknown>, key: string, path: string, add: Add): string {
  const value = record[key];
  if (nonEmpty(value)) return value;
  add(`${path}/${key}`, `${key} must be a non-empty string`);
  return '';
}

function optionalString(record: Record<string, unknown>, key: string, path: string, add: Add): string | null {
  const value = record[key];
  if (value === undefined) return null;
  if (nonEmpty(value)) return value;
  add(`${path}/${key}`, `${key} must be a non-empty string when present`);
  return null;
}

function optionalPlainObject(record: Record<string, unknown>, key: string, path: string, add: Add): Readonly<Record<string, unknown>> | null {
  const value = record[key];
  if (value === undefined) return null;
  if (isPlain(value)) return Object.freeze({ ...value });
  add(`${path}/${key}`, `${key} must be an object`);
  return null;
}

function normalizeInfo(raw: unknown, add: Add): ArazzoInfo {
  if (!isPlain(raw)) {
    add('/info', 'info must be an object');
    return Object.freeze({ title: '', summary: null, description: null, version: '' });
  }
  checkKeys(raw, ['title', 'summary', 'description', 'version'], '/info', add);
  return Object.freeze({
    title: requireString(raw, 'title', '/info', add),
    summary: optionalString(raw, 'summary', '/info', add),
    description: optionalString(raw, 'description', '/info', add),
    version: requireString(raw, 'version', '/info', add),
  });
}

function normalizeSourceDescriptions(raw: unknown, add: Add): ArazzoSourceDescription[] {
  if (!Array.isArray(raw)) {
    add('/sourceDescriptions', 'sourceDescriptions must be an array');
    return [];
  }
  const out: ArazzoSourceDescription[] = [];
  raw.forEach((item, index) => {
    const at = `/sourceDescriptions/${index}`;
    if (!isPlain(item)) {
      add(at, 'sourceDescription must be an object');
      return;
    }
    checkKeys(item, ['name', 'url', 'type'], at, add);
    const name = requireString(item, 'name', at, add);
    const url = requireString(item, 'url', at, add);
    const rawType = item.type;
    let type = 'openapi';
    if (rawType !== undefined) {
      if (nonEmpty(rawType)) type = rawType;
      else add(`${at}/type`, 'type must be a non-empty string when present');
    }
    out.push(Object.freeze({ name, url, type }));
  });
  return out;
}

function normalizeComponents(raw: unknown, add: Add): Components {
  const bucket = (source: Record<string, unknown>, key: string): Record<string, unknown> => {
    const value = source[key];
    if (value === undefined) return {};
    if (!isPlain(value)) {
      add(`/components/${key}`, `components.${key} must be a map of names to definitions`);
      return {};
    }
    return value;
  };
  if (raw === undefined) return Object.freeze({ parameters: {}, successActions: {}, failureActions: {} });
  if (!isPlain(raw)) {
    add('/components', 'components must be an object');
    return Object.freeze({ parameters: {}, successActions: {}, failureActions: {} });
  }
  checkKeys(raw, ['parameters', 'successActions', 'failureActions', 'inputs'], '/components', add);
  return Object.freeze({
    parameters: bucket(raw, 'parameters'),
    successActions: bucket(raw, 'successActions'),
    failureActions: bucket(raw, 'failureActions'),
  });
}

function resolveComponent(
  raw: unknown,
  components: Components,
  kind: 'parameters' | 'successActions' | 'failureActions',
  path: string,
  add: Add,
): unknown {
  if (typeof raw !== 'string' || !raw.startsWith('$components.')) return raw;
  const parts = raw.split('.');
  if (parts.length !== 3 || parts[1] !== kind || parts[2] === undefined || parts[2] === '') {
    add(path, `component reference ${raw} must be $components.${kind}.<name>`);
    return {};
  }
  const name = parts[2];
  if (!Object.hasOwn(components[kind], name)) {
    add(path, `unknown ${kind} component ${name}`);
    return {};
  }
  return components[kind][name];
}

function normalizeParameter(raw: unknown, components: Components, path: string, add: Add): ArazzoParameter {
  const resolved = resolveComponent(raw, components, 'parameters', path, add);
  if (!isPlain(resolved)) {
    add(path, 'parameter must be an object');
    return Object.freeze({ name: '', location: 'query', value: null });
  }
  checkKeys(resolved, ['name', 'in', 'value', 'description'], path, add);
  const name = requireString(resolved, 'name', path, add);
  let location: ArazzoParameterLocation = 'query';
  const rawIn = resolved.in;
  if (rawIn !== undefined) {
    if (typeof rawIn === 'string' && (ARAZZO_PARAMETER_LOCATIONS as readonly string[]).includes(rawIn)) {
      location = rawIn as ArazzoParameterLocation;
    } else {
      add(`${path}/in`, `in must be one of ${ARAZZO_PARAMETER_LOCATIONS.join(', ')}`);
    }
  }
  if (!('value' in resolved)) add(`${path}/value`, 'parameter value is required');
  return Object.freeze({ name, location, value: resolved.value });
}

function normalizeParameterList(raw: unknown, components: Components, path: string, add: Add): ArazzoParameter[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    add(path, 'parameters must be an array');
    return [];
  }
  return raw.map((item, index) => normalizeParameter(item, components, `${path}/${index}`, add));
}

function mergeParameters(
  defaults: readonly ArazzoParameter[],
  overrides: readonly ArazzoParameter[],
): ArazzoParameter[] {
  const merged: ArazzoParameter[] = [];
  const keyOf = (parameter: ArazzoParameter): string => `${parameter.location}:${parameter.name}`;
  const overridden = new Set(overrides.map(keyOf));
  for (const parameter of defaults) {
    if (!overridden.has(keyOf(parameter))) merged.push(parameter);
  }
  merged.push(...overrides);
  return merged;
}

function normalizeCriteria(raw: unknown, path: string, add: Add): ArazzoCriterion[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    add(path, 'criteria must be an array');
    return [];
  }
  const out: ArazzoCriterion[] = [];
  raw.forEach((item, index) => {
    const at = `${path}/${index}`;
    if (!isPlain(item)) {
      add(at, 'criterion must be an object');
      return;
    }
    checkKeys(item, ['condition', 'type', 'context'], at, add);
    const condition = requireString(item, 'condition', at, add);
    let type: ArazzoCriterionType = 'simple';
    const rawType = item.type;
    if (rawType !== undefined) {
      if (rawType === 'simple' || rawType === 'regex') type = rawType;
      else add(`${at}/type`, 'criterion type must be simple or regex');
    }
    const context = optionalString(item, 'context', at, add);
    if (type === 'regex') {
      if (context === null) {
        add(`${at}/context`, 'regex criterion requires a context expression');
      } else {
        try {
          RegExp(condition);
        } catch {
          add(`${at}/condition`, 'regex criterion condition must compile');
        }
      }
    }
    out.push(Object.freeze({ condition, type, context }));
  });
  return out;
}

function resolveGoto(
  record: Record<string, unknown>,
  at: string,
  currentWorkflowId: string,
  workflowSteps: ReadonlyMap<string, ReadonlyMap<string, number>>,
  add: Add,
): ArazzoGotoTarget {
  const rawWorkflow = record.workflowId;
  const rawStep = record.stepId;
  let targetWorkflow: string | null;
  if (rawWorkflow === undefined) {
    targetWorkflow = currentWorkflowId;
  } else if (typeof rawWorkflow === 'string' && workflowSteps.has(rawWorkflow)) {
    targetWorkflow = rawWorkflow;
  } else {
    add(`${at}/workflowId`, `unknown workflow ${String(rawWorkflow)}`);
    targetWorkflow = null;
  }
  if (targetWorkflow === null) return Object.freeze({ workflowId: '', stepIndex: 0 });
  const steps = workflowSteps.get(targetWorkflow)!;
  if (rawStep === undefined) return Object.freeze({ workflowId: targetWorkflow, stepIndex: 0 });
  if (typeof rawStep !== 'string' || !steps.has(rawStep)) {
    add(`${at}/stepId`, `unknown step ${String(rawStep)}`);
    return Object.freeze({ workflowId: targetWorkflow, stepIndex: 0 });
  }
  return Object.freeze({ workflowId: targetWorkflow, stepIndex: steps.get(rawStep)! });
}

function normalizeActions(
  raw: unknown,
  components: Components,
  kind: 'successActions' | 'failureActions',
  currentWorkflowId: string,
  workflowSteps: ReadonlyMap<string, ReadonlyMap<string, number>>,
  path: string,
  add: Add,
): ArazzoAction[] {
  if (!Array.isArray(raw)) {
    add(path, 'actions must be an array');
    return [];
  }
  const out: ArazzoAction[] = [];
  raw.forEach((item, index) => {
    const at = `${path}/${index}`;
    const resolved = resolveComponent(item, components, kind, at, add);
    if (!isPlain(resolved)) {
      add(at, 'action must be an object');
      return;
    }
    checkKeys(resolved, ['name', 'type', 'workflowId', 'stepId', 'criteria', 'retryAfter', 'retryLimit'], at, add);
    const name = requireString(resolved, 'name', at, add);
    const rawType = resolved.type;
    if (typeof rawType !== 'string' || !(ARAZZO_ACTION_TYPES as readonly string[]).includes(rawType)) {
      add(`${at}/type`, 'action type must be end, goto or retry');
      return;
    }
    const type = rawType as ArazzoActionType;
    if (type === 'retry' && kind === 'successActions') add(`${at}/type`, 'retry is only valid in failure actions');
    let target: ArazzoGotoTarget | null = null;
    if (type === 'goto') {
      target = resolveGoto(resolved, at, currentWorkflowId, workflowSteps, add);
    } else {
      if (resolved.workflowId !== undefined) add(`${at}/workflowId`, 'workflowId is only valid on goto actions');
      if (resolved.stepId !== undefined) add(`${at}/stepId`, 'stepId is only valid on goto actions');
    }
    let retryAfter: number | null = null;
    if (resolved.retryAfter !== undefined) {
      if (type !== 'retry') add(`${at}/retryAfter`, 'retryAfter is only valid on retry actions');
      if (typeof resolved.retryAfter === 'number' && Number.isFinite(resolved.retryAfter) && resolved.retryAfter >= 0) {
        retryAfter = resolved.retryAfter;
      } else {
        add(`${at}/retryAfter`, 'retryAfter must be a non-negative finite number');
      }
    }
    let retryLimit: number | null = null;
    if (resolved.retryLimit !== undefined) {
      if (type !== 'retry') add(`${at}/retryLimit`, 'retryLimit is only valid on retry actions');
      const value = resolved.retryLimit;
      if (Number.isInteger(value) && (value as number) >= 1 && (value as number) <= ARAZZO_DEFAULTS.maxRetryLimit) {
        retryLimit = value as number;
      } else {
        add(`${at}/retryLimit`, `retryLimit must be an integer between 1 and ${ARAZZO_DEFAULTS.maxRetryLimit}`);
      }
    }
    const criteria = normalizeCriteria(resolved.criteria, `${at}/criteria`, add);
    out.push(Object.freeze({ name, type, target, retryAfter, retryLimit, criteria }));
  });
  return out;
}

function normalizeOptionalActions(
  raw: unknown,
  components: Components,
  kind: 'successActions' | 'failureActions',
  currentWorkflowId: string,
  workflowSteps: ReadonlyMap<string, ReadonlyMap<string, number>>,
  path: string,
  add: Add,
): readonly ArazzoAction[] | null {
  if (raw === undefined) return null;
  return Object.freeze(normalizeActions(raw, components, kind, currentWorkflowId, workflowSteps, path, add));
}

function normalizeRequestBody(raw: unknown, path: string, add: Add): ArazzoRequestBody | null {
  if (raw === undefined) return null;
  if (!isPlain(raw)) {
    add(path, 'requestBody must be an object');
    return null;
  }
  checkKeys(raw, ['contentType', 'payload'], path, add);
  const contentType = optionalString(raw, 'contentType', path, add);
  if (!('payload' in raw)) add(`${path}/payload`, 'requestBody payload is required');
  return Object.freeze({ contentType, payload: raw.payload });
}

function normalizeOutputs(raw: unknown, path: string, add: Add): Readonly<Record<string, unknown>> {
  if (raw === undefined) return Object.freeze({});
  if (!isPlain(raw)) {
    add(path, 'outputs must be an object');
    return Object.freeze({});
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) setOwn(out, key, value);
  return Object.freeze(out);
}

function normalizeStep(
  raw: unknown,
  components: Components,
  path: string,
  workflowId: string,
  workflowSteps: ReadonlyMap<string, ReadonlyMap<string, number>>,
  workflowParameters: readonly ArazzoParameter[],
  add: Add,
): ArazzoStep {
  if (!isPlain(raw)) {
    add(path, 'step must be an object');
    return Object.freeze({
      stepId: '',
      description: null,
      target: Object.freeze({ kind: 'operation', by: 'operationId', ref: '' }) as ArazzoStepTarget,
      parameters: Object.freeze([]),
      body: null,
      successCriteria: Object.freeze([]),
      onSuccess: null,
      onFailure: null,
      outputs: Object.freeze({}),
    });
  }
  checkKeys(raw, [
    'stepId', 'description', 'operationId', 'operationPath', 'workflowId', 'parameters', 'requestBody',
    'successCriteria', 'onSuccess', 'onFailure', 'outputs',
  ], path, add);
  const stepId = requireString(raw, 'stepId', path, add);
  const description = optionalString(raw, 'description', path, add);
  const present = [raw.operationId, raw.operationPath, raw.workflowId].filter((value) => value !== undefined);
  let target: ArazzoStepTarget = Object.freeze({ kind: 'operation', by: 'operationId', ref: '' });
  if (present.length !== 1) {
    add(path, 'step must declare exactly one of operationId, operationPath or workflowId');
  } else if (raw.workflowId !== undefined) {
    if (!nonEmpty(raw.workflowId)) add(`${path}/workflowId`, 'workflowId must be a non-empty string');
    else if (!workflowSteps.has(raw.workflowId)) add(`${path}/workflowId`, `unknown workflow ${raw.workflowId}`);
    else target = Object.freeze({ kind: 'workflow', ref: raw.workflowId });
  } else if (raw.operationId !== undefined) {
    if (!nonEmpty(raw.operationId)) add(`${path}/operationId`, 'operationId must be a non-empty string');
    else target = Object.freeze({ kind: 'operation', by: 'operationId', ref: raw.operationId });
  } else if (!nonEmpty(raw.operationPath)) {
    add(`${path}/operationPath`, 'operationPath must be a non-empty string');
  } else {
    target = Object.freeze({ kind: 'operation', by: 'operationPath', ref: raw.operationPath });
  }
  const parameters = mergeParameters(
    workflowParameters,
    normalizeParameterList(raw.parameters, components, `${path}/parameters`, add),
  );
  const body = normalizeRequestBody(raw.requestBody, `${path}/requestBody`, add);
  const successCriteria = normalizeCriteria(raw.successCriteria, `${path}/successCriteria`, add);
  const onSuccess = normalizeOptionalActions(raw.onSuccess, components, 'successActions', workflowId, workflowSteps, `${path}/onSuccess`, add);
  const onFailure = normalizeOptionalActions(raw.onFailure, components, 'failureActions', workflowId, workflowSteps, `${path}/onFailure`, add);
  const outputs = normalizeOutputs(raw.outputs, `${path}/outputs`, add);
  return Object.freeze({
    stepId, description, target,
    parameters: Object.freeze(parameters),
    body,
    successCriteria: Object.freeze(successCriteria),
    onSuccess, onFailure, outputs,
  });
}

function validateDependsOn(
  raw: unknown,
  workflowSteps: ReadonlyMap<string, ReadonlyMap<string, number>>,
  path: string,
  add: Add,
): void {
  if (raw === undefined) return;
  if (!Array.isArray(raw)) {
    add(path, 'dependsOn must be an array of workflow ids');
    return;
  }
  raw.forEach((item, index) => {
    if (typeof item !== 'string' || !workflowSteps.has(item)) {
      add(`${path}/${index}`, `unknown workflow dependency ${String(item)}`);
    }
  });
}

function normalizeWorkflow(
  raw: unknown,
  components: Components,
  workflowSteps: ReadonlyMap<string, ReadonlyMap<string, number>>,
  path: string,
  add: Add,
): ArazzoWorkflow | null {
  if (!isPlain(raw)) {
    add(path, 'workflow must be an object');
    return null;
  }
  checkKeys(raw, [
    'workflowId', 'summary', 'description', 'inputs', 'dependsOn', 'steps', 'successActions',
    'failureActions', 'outputs', 'parameters',
  ], path, add);
  const workflowId = requireString(raw, 'workflowId', path, add);
  const summary = optionalString(raw, 'summary', path, add);
  const description = optionalString(raw, 'description', path, add);
  const inputs = optionalPlainObject(raw, 'inputs', path, add);
  validateDependsOn(raw.dependsOn, workflowSteps, `${path}/dependsOn`, add);
  const parameters = normalizeParameterList(raw.parameters, components, `${path}/parameters`, add);
  const successActions = raw.successActions === undefined
    ? []
    : normalizeActions(raw.successActions, components, 'successActions', workflowId, workflowSteps, `${path}/successActions`, add);
  const failureActions = raw.failureActions === undefined
    ? []
    : normalizeActions(raw.failureActions, components, 'failureActions', workflowId, workflowSteps, `${path}/failureActions`, add);
  const outputs = normalizeOutputs(raw.outputs, `${path}/outputs`, add);
  const steps: ArazzoStep[] = [];
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
    add(`${path}/steps`, 'steps must be a non-empty array');
  } else {
    const seen = new Set<string>();
    raw.steps.forEach((stepRaw, index) => {
      const step = normalizeStep(stepRaw, components, `${path}/steps/${index}`, workflowId, workflowSteps, parameters, add);
      if (step.stepId !== '') {
        if (seen.has(step.stepId)) add(`${path}/steps/${index}/stepId`, `duplicate stepId ${step.stepId}`);
        else seen.add(step.stepId);
      }
      steps.push(step);
    });
  }
  return Object.freeze({
    workflowId,
    summary,
    description,
    inputs,
    steps: Object.freeze(steps),
    successActions: Object.freeze(successActions),
    failureActions: Object.freeze(failureActions),
    outputs: Object.freeze(outputs),
  });
}

function compileDocument(raw: unknown): { errors: ArazzoIssue[]; compiled: CompiledArazzo | null } {
  const errors: ArazzoIssue[] = [];
  const add: Add = (path, message) => {
    errors.push(Object.freeze({ path, code: WORKFLOW_ERRORS.ARAZZO_INVALID, message }));
  };
  if (!isPlain(raw)) {
    add('/', 'document must be an object');
    return { errors, compiled: null };
  }
  checkKeys(raw, ['arazzo', 'info', 'sourceDescriptions', 'workflows', 'components'], '', add);
  if (raw.arazzo !== ARAZZO_VERSION) add('/arazzo', `arazzo must be ${ARAZZO_VERSION}`);
  const info = normalizeInfo(raw.info, add);
  const sourceDescriptions = normalizeSourceDescriptions(raw.sourceDescriptions, add);
  const components = normalizeComponents(raw.components, add);
  const rawWorkflows = Array.isArray(raw.workflows) ? raw.workflows : [];
  const workflowSteps = new Map<string, Map<string, number>>();
  for (const wf of rawWorkflows) {
    if (!isPlain(wf) || !nonEmpty(wf.workflowId) || workflowSteps.has(wf.workflowId)) continue;
    const stepIndex = new Map<string, number>();
    if (Array.isArray(wf.steps)) {
      wf.steps.forEach((step, index) => {
        if (isPlain(step) && nonEmpty(step.stepId) && !stepIndex.has(step.stepId)) stepIndex.set(step.stepId, index);
      });
    }
    workflowSteps.set(wf.workflowId, stepIndex);
  }
  const workflows: Record<string, ArazzoWorkflow> = {};
  if (!Array.isArray(raw.workflows) || raw.workflows.length === 0) {
    add('/workflows', 'workflows must be a non-empty array');
  } else {
    rawWorkflows.forEach((wfRaw, index) => {
      const wf = normalizeWorkflow(wfRaw, components, workflowSteps, `/workflows/${index}`, add);
      if (wf === null || wf.workflowId === '') return;
      if (Object.hasOwn(workflows, wf.workflowId)) {
        add(`/workflows/${index}/workflowId`, `duplicate workflowId ${wf.workflowId}`);
        return;
      }
      setOwn(workflows, wf.workflowId, wf);
    });
  }
  if (errors.length > 0) return { errors, compiled: null };
  const compiled: CompiledArazzo = Object.freeze({
    schema: ARAZZO_SCHEMA,
    version: ARAZZO_VERSION,
    info,
    sourceDescriptions: Object.freeze(sourceDescriptions),
    workflows: Object.freeze(workflows),
    digest: hash({ schema: ARAZZO_SCHEMA, version: ARAZZO_VERSION, info, sourceDescriptions, workflows }),
  });
  return { errors, compiled };
}

export function validateArazzo(document: unknown): ArazzoValidation {
  const { errors } = compileDocument(document);
  return Object.freeze({ ok: errors.length === 0, errors: Object.freeze(errors) });
}

export function compileArazzo(document: unknown): CompiledArazzo {
  const { errors, compiled } = compileDocument(document);
  if (compiled === null || errors.length > 0) {
    const first = errors[0]!;
    throw new WorkflowError(
      WORKFLOW_ERRORS.ARAZZO_INVALID,
      `${first.path}: ${first.message}`,
      { errors },
    );
  }
  return compiled;
}

// ── Runtime expressions ───────────────────────────────────────────────────

function jsonPointer(body: unknown, pointer: string, expression: string): unknown {
  if (pointer === '') return body;
  if (!pointer.startsWith('/')) throw expressionError(`invalid JSON pointer in expression ${expression}`);
  let current: unknown = body;
  for (const raw of pointer.slice(1).split('/')) {
    const token = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(current)) {
      const index = Number(token);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        throw expressionError(`array index ${token} is out of range in expression ${expression}`);
      }
      current = current[index];
      continue;
    }
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, token)) {
      throw expressionError(`path ${pointer} is missing in expression ${expression}`);
    }
    current = (current as Record<string, unknown>)[token];
  }
  return current;
}

function readRelativePath(root: unknown, path: string, expression: string): unknown {
  if (path === '') return root;
  const tokens = path.match(/\.[A-Za-z_][\w-]*|\[\d+\]/g);
  if (tokens === null || tokens.join('') !== path) {
    throw expressionError(`unsupported path in expression ${expression}`);
  }
  let value = root;
  for (const token of tokens) {
    if (token.startsWith('[')) {
      const index = Number(token.slice(1, -1));
      if (!Array.isArray(value) || index >= value.length) {
        throw expressionError(`array access ${token} failed in expression ${expression}`);
      }
      value = value[index];
      continue;
    }
    const key = token.slice(1);
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) {
      throw expressionError(`path ${path} is missing in expression ${expression}`);
    }
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

export function evaluateArazzoExpression(expression: string, context: ArazzoExpressionContext): unknown {
  if (expression === '$statusCode') return context.statusCode;
  if (expression === '$response.body') return context.response.body;
  if (expression.startsWith('$response.body#')) {
    return jsonPointer(context.response.body, expression.slice('$response.body#'.length), expression);
  }
  if (expression.startsWith('$response.header.')) {
    const name = expression.slice('$response.header.'.length);
    if (name === '') throw expressionError('response header expression needs a header name');
    for (const [key, value] of Object.entries(context.response.headers)) {
      if (key.toLowerCase() === name.toLowerCase()) return value;
    }
    throw expressionError(`response header ${name} is not present`);
  }
  if (expression === '$inputs' || expression.startsWith('$inputs.')) {
    return readRelativePath(context.inputs, expression.slice('$inputs'.length), expression);
  }
  if (expression.startsWith('$steps.')) {
    const match = /^\$steps\.([A-Za-z_][\w-]*)\.outputs(.*)$/.exec(expression);
    if (match === null) throw expressionError(`unsupported step expression ${expression}`);
    const step = getOwn(context.steps, match[1]!) as { outputs: Readonly<Record<string, unknown>> } | undefined;
    if (step === undefined) throw expressionError(`step ${match[1]!} has no recorded outputs`);
    return readRelativePath(step.outputs, match[2]!, expression);
  }
  if (expression.startsWith('$workflows.')) {
    const match = /^\$workflows\.([A-Za-z_][\w-]*)\.inputs(.*)$/.exec(expression);
    if (match === null) throw expressionError(`unsupported workflow expression ${expression}`);
    const workflow = getOwn(context.workflows, match[1]!) as { inputs: Readonly<Record<string, unknown>> } | undefined;
    if (workflow === undefined) throw expressionError(`unknown workflow ${match[1]!}`);
    return readRelativePath(workflow.inputs, match[2]!, expression);
  }
  throw expressionError(`unsupported expression ${expression}`);
}

function resolveRuntimeValue(value: unknown, context: ArazzoExpressionContext): unknown {
  if (typeof value === 'string' && value.startsWith('$')) return evaluateArazzoExpression(value, context);
  if (Array.isArray(value)) return value.map((item) => resolveRuntimeValue(item, context));
  if (isPlain(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) setOwn(out, key, resolveRuntimeValue(item, context));
    return out;
  }
  return value;
}

export function evaluateArazzoCriterion(criterion: ArazzoCriterion, context: ArazzoExpressionContext): boolean {
  if (criterion.type === 'regex') {
    const selected = resolveRuntimeValue(criterion.context as string, context);
    const pattern = new RegExp(criterion.condition);
    return pattern.test(typeof selected === 'string' ? selected : JSON.stringify(selected) as string);
  }
  const tokens = tokenizeCondition(criterion.condition);
  const parser = createConditionParser(tokens, context);
  const value = parser.parseOr();
  if (parser.position() !== tokens.length) {
    throw criterionError(`unexpected token ${String(tokens[parser.position()])} in criterion ${criterion.condition}`);
  }
  return Boolean(value);
}

function tokenizeCondition(condition: string): string[] {
  const tokens: string[] = [];
  let index = 0;
  while (index < condition.length) {
    const ch = condition[index]!;
    if (ch === ' ' || ch === '\t') {
      index += 1;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push(ch);
      index += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const end = condition.indexOf(ch, index + 1);
      if (end === -1) throw criterionError(`unterminated string in criterion ${condition}`);
      tokens.push(condition.slice(index, end + 1));
      index = end + 1;
      continue;
    }
    const operator = CONDITION_OPERATORS.find((candidate) => condition.startsWith(candidate, index));
    if (operator !== undefined) {
      tokens.push(operator);
      index += operator.length;
      continue;
    }
    const atom = /^(?:\$[A-Za-z_][A-Za-z0-9_.#/~-]*|-?\d+(?:\.\d+)?|[A-Za-z]+)/.exec(condition.slice(index));
    if (atom === null) throw criterionError(`unsupported token at ${index} in criterion ${condition}`);
    tokens.push(atom[0]);
    index += atom[0].length;
  }
  return tokens;
}

function compareValues(operator: string, left: unknown, right: unknown): unknown {
  if (operator === '==') return hash(left) === hash(right);
  if (operator === '!=') return hash(left) !== hash(right);
  if (operator === 'contains') {
    if (typeof left === 'string') return left.includes(String(right));
    if (Array.isArray(left)) return left.some((item) => hash(item) === hash(right));
    return false;
  }
  const a = Number(left);
  const b = Number(right);
  if (operator === '<') return a < b;
  if (operator === '<=') return a <= b;
  if (operator === '>') return a > b;
  return a >= b;
}

interface ConditionParser {
  parseOr(): unknown;
  position(): number;
}

function createConditionParser(tokens: readonly string[], context: ArazzoExpressionContext): ConditionParser {
  let index = 0;
  const peek = (): string | null => tokens[index] ?? null;
  const take = (): string => {
    const token = tokens[index];
    if (token === undefined) throw criterionError('unexpected end of criterion');
    index += 1;
    return token;
  };
  function parseAtom(): unknown {
    const token = take();
    if (token.startsWith("'") || token.startsWith('"')) return token.slice(1, -1);
    if (token === 'true') return true;
    if (token === 'false') return false;
    if (token === 'null') return null;
    if (/^-?\d+(?:\.\d+)?$/.test(token)) return Number(token);
    if (token.startsWith('$')) return evaluateArazzoExpression(token, context);
    throw criterionError(`unsupported criterion atom ${token}`);
  }
  function parseComparison(): unknown {
    const left = parseAtom();
    const operator = peek();
    if (operator !== null && CONDITION_OPERATORS.includes(operator) && operator !== '&&' && operator !== '||' && operator !== '!') {
      take();
      return compareValues(operator, left, parseAtom());
    }
    return left;
  }
  function parseUnary(): unknown {
    if (peek() === '!') {
      take();
      return !parseUnary();
    }
    if (peek() === '(') {
      take();
      const value = parseOr();
      if (take() !== ')') throw criterionError('expected closing parenthesis in criterion');
      return value;
    }
    return parseComparison();
  }
  function parseAnd(): unknown {
    let value = parseUnary();
    while (peek() === '&&') {
      take();
      const right = Boolean(parseUnary());
      value = Boolean(value) && right;
    }
    return value;
  }
  function parseOr(): unknown {
    let value = parseAnd();
    while (peek() === '||') {
      take();
      const right = Boolean(parseAnd());
      value = Boolean(value) || right;
    }
    return value;
  }
  return { parseOr, position: () => index };
}

// ── Runtime ───────────────────────────────────────────────────────────────

function faultFromError(error: unknown, workflowId: string, stepId: string, statusCode: number | null): ArazzoFault {
  const code = error instanceof WorkflowError ? error.code : WORKFLOW_ERRORS.ARAZZO_TRANSPORT;
  const message = error instanceof Error ? error.message : String(error);
  return Object.freeze({ code, message, workflowId, stepId, statusCode });
}

function withEntry<T>(record: Readonly<Record<string, T>>, key: string, value: T): Readonly<Record<string, T>> {
  const next: Record<string, T> = { ...record };
  setOwn(next, key, value);
  return Object.freeze(next);
}

function buildContext(
  compiled: CompiledArazzo,
  state: ArazzoRunState,
  statusCode: number | null,
  response: { readonly headers: Readonly<Record<string, string>>; readonly body: unknown },
  steps: Readonly<Record<string, ArazzoStepOutcome>>,
): ArazzoExpressionContext {
  const workflows: Record<string, { inputs: Readonly<Record<string, unknown>> }> = {};
  for (const workflowId of Object.keys(compiled.workflows)) {
    setOwn(workflows, workflowId, Object.freeze({
      inputs: workflowId === state.workflowId ? state.inputs : Object.freeze({}),
    }));
  }
  const stepValues: Record<string, { outputs: Readonly<Record<string, unknown>> }> = {};
  for (const [stepId, outcome] of Object.entries(steps)) {
    setOwn(stepValues, stepId, Object.freeze({ outputs: outcome.outputs }));
  }
  return {
    statusCode,
    response: { headers: response.headers, body: response.body },
    inputs: state.inputs,
    steps: stepValues,
    workflows,
  };
}

function resolveOutputs(
  outputs: Readonly<Record<string, unknown>>,
  context: ArazzoExpressionContext,
): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(outputs)) setOwn(out, key, resolveRuntimeValue(value, context));
  return Object.freeze(out);
}

function selectAction(actions: readonly ArazzoAction[], context: ArazzoExpressionContext): ArazzoAction | null {
  for (const action of actions) {
    if (action.criteria.every((criterion) => evaluateArazzoCriterion(criterion, context))) return action;
  }
  return null;
}

function normalizeResponse(raw: unknown): { readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: unknown } {
  if (!isPlain(raw)) throw transportError('transport response must be an object');
  const status = raw.status;
  if (!Number.isInteger(status) || (status as number) < 0 || (status as number) > 599) {
    throw transportError('transport response status must be an integer between 0 and 599');
  }
  const rawHeaders = raw.headers;
  if (rawHeaders !== undefined && !isPlain(rawHeaders)) {
    throw transportError('transport response headers must be an object');
  }
  const headers: Record<string, string> = {};
  if (rawHeaders !== undefined) {
    for (const [key, value] of Object.entries(rawHeaders as Record<string, unknown>)) {
      if (typeof value !== 'string') throw transportError(`transport response header ${key} must be a string`);
      setOwn(headers, key, value);
    }
  }
  return { status: status as number, headers: Object.freeze(headers), body: raw.body };
}

export function initialArazzoState(compiled: CompiledArazzo, workflowId: string, inputs?: unknown): ArazzoRunState {
  const workflow = getOwn(compiled.workflows, workflowId) as ArazzoWorkflow | undefined;
  if (workflow === undefined) throw invalid(`unknown workflow ${workflowId}`);
  if (inputs !== undefined && !isPlain(inputs)) throw invalid('workflow inputs must be an object');
  return Object.freeze({
    workflowId,
    stepIndex: 0,
    status: 'running',
    inputs: Object.freeze({ ...(inputs ?? {}) }),
    steps: Object.freeze({}),
    attempts: Object.freeze({}),
    retries: Object.freeze({}),
    transitions: 0,
    output: null,
    fault: null,
  });
}

export async function stepArazzo(
  compiled: CompiledArazzo,
  state: ArazzoRunState,
  options: ArazzoStepOptions,
): Promise<ArazzoRunState> {
  if (typeof options.transport !== 'function') throw transportError('transport must be a function');
  if (state.status !== 'running') return state;
  const workflow = getOwn(compiled.workflows, state.workflowId) as ArazzoWorkflow | undefined;
  if (workflow === undefined) throw invalid(`unknown workflow ${state.workflowId}`);
  const step = workflow.steps[state.stepIndex];
  if (step === undefined) throw invalid(`step index ${state.stepIndex} is out of range`);
  const runId = options.runId ?? 'arazzo-run';
  const audit = options.audit;
  const emit = (type: string, data: Record<string, unknown>): void => {
    audit?.append({ type, runId, data });
  };
  const attemptKey = `${state.workflowId}/${step.stepId}`;
  const attempt = ((getOwn(state.attempts, attemptKey) as number | undefined) ?? 0) + 1;
  let statusCode: number | null = null;
  emit('arazzo.step.started', { workflowId: state.workflowId, stepId: step.stepId, attempt });
  try {
    const baseContext = buildContext(compiled, state, null, { headers: {}, body: null }, state.steps);
    const parameters = step.parameters.map((parameter) => Object.freeze({
      ...parameter, value: resolveRuntimeValue(parameter.value, baseContext),
    }));
    const body = step.body === null
      ? null
      : Object.freeze({
        contentType: step.body.contentType,
        payload: resolveRuntimeValue(step.body.payload, baseContext),
      });
    const response = normalizeResponse(await options.transport({
      runId, workflowId: state.workflowId, stepId: step.stepId, target: step.target, parameters, body,
    }));
    statusCode = response.status;
    const context = buildContext(compiled, state, response.status, response, state.steps);
    const success = step.successCriteria.length === 0
      ? response.status >= 200 && response.status < 300
      : step.successCriteria.every((criterion) => evaluateArazzoCriterion(criterion, context));
    const attempts = withEntry(state.attempts, attemptKey, attempt);
    const transitions = state.transitions + 1;
    if (success) {
      const outputs = resolveOutputs(step.outputs, context);
      const steps = withEntry(state.steps, step.stepId, Object.freeze({
        workflowId: state.workflowId, stepId: step.stepId, attempts: attempt, statusCode: response.status, outputs,
      }));
      const action = selectAction(step.onSuccess ?? workflow.successActions, context);
      if (action === null && state.stepIndex + 1 < workflow.steps.length) {
        emit('arazzo.step.completed', { workflowId: state.workflowId, stepId: step.stepId, statusCode: response.status, attempt });
        return Object.freeze({ ...state, stepIndex: state.stepIndex + 1, steps, attempts, transitions });
      }
      if (action === null || action.type === 'end') {
        const output = resolveOutputs(workflow.outputs, buildContext(compiled, state, response.status, response, steps));
        emit('arazzo.step.completed', { workflowId: state.workflowId, stepId: step.stepId, statusCode: response.status, attempt });
        emit('arazzo.run.completed', {
          workflowId: state.workflowId, steps: Object.keys(steps).length, transitions,
        });
        return Object.freeze({
          ...state, steps, attempts, transitions, status: 'completed' as const, output,
        });
      }
      const target = action.target!;
      emit('arazzo.step.completed', { workflowId: state.workflowId, stepId: step.stepId, statusCode: response.status, attempt });
      emit('arazzo.step.goto', {
        workflowId: state.workflowId, stepId: step.stepId, toWorkflowId: target.workflowId, toStepIndex: target.stepIndex,
      });
      return Object.freeze({
        ...state,
        workflowId: target.workflowId,
        stepIndex: target.stepIndex,
        steps,
        attempts,
        transitions,
      });
    }
    const action = selectAction(step.onFailure ?? workflow.failureActions, context);
    const code = WORKFLOW_ERRORS.ARAZZO_FAILED;
    if (action !== null && action.type === 'retry') {
      const used = (getOwn(state.retries, attemptKey) as number | undefined) ?? 0;
      const limit = action.retryLimit ?? ARAZZO_DEFAULTS.defaultRetryLimit;
      if (used < limit) {
        emit('arazzo.step.retry', {
          workflowId: state.workflowId, stepId: step.stepId, statusCode: response.status, attempt,
          retryAfter: action.retryAfter,
        });
        return Object.freeze({
          ...state, retries: withEntry(state.retries, attemptKey, used + 1), attempts, transitions,
        });
      }
    } else if (action !== null && action.type === 'goto') {
      const target = action.target!;
      emit('arazzo.step.failed', { workflowId: state.workflowId, stepId: step.stepId, statusCode: response.status, code });
      emit('arazzo.step.goto', {
        workflowId: state.workflowId, stepId: step.stepId, toWorkflowId: target.workflowId, toStepIndex: target.stepIndex,
      });
      return Object.freeze({
        ...state,
        workflowId: target.workflowId,
        stepIndex: target.stepIndex,
        attempts,
        transitions,
      });
    }
    const fault: ArazzoFault = Object.freeze({
      code, message: `step ${step.stepId} failed with status ${response.status}`, workflowId: state.workflowId,
      stepId: step.stepId, statusCode: response.status,
    });
    emit('arazzo.step.failed', { workflowId: state.workflowId, stepId: step.stepId, statusCode: response.status, code });
    emit('arazzo.run.failed', { workflowId: state.workflowId, code, stepId: step.stepId });
    return Object.freeze({
      ...state, status: 'failed' as const, attempts, transitions, fault,
    });
  } catch (error) {
    const fault = faultFromError(error, state.workflowId, step.stepId, statusCode);
    emit('arazzo.step.failed', { workflowId: state.workflowId, stepId: step.stepId, statusCode, code: fault.code });
    emit('arazzo.run.failed', { workflowId: state.workflowId, code: fault.code, stepId: step.stepId });
    return Object.freeze({
      ...state,
      status: 'failed' as const,
      attempts: withEntry(state.attempts, attemptKey, attempt),
      transitions: state.transitions + 1,
      fault,
    });
  }
}

export async function runArazzo(
  compiled: CompiledArazzo,
  workflowId: string,
  inputs: unknown,
  options: ArazzoRunOptions,
): Promise<ArazzoRunResult> {
  const maxSteps = options.maxSteps ?? ARAZZO_DEFAULTS.maxSteps;
  if (!Number.isInteger(maxSteps) || maxSteps < 1) throw invalid('maxSteps must be a positive integer');
  const runId = options.runId ?? 'arazzo-run';
  let state = initialArazzoState(compiled, workflowId, inputs);
  options.audit?.append({
    type: 'arazzo.run.started', runId, data: { workflowId, inputDigest: hash(state.inputs) },
  });
  let steps = 0;
  while (state.status === 'running' && steps < maxSteps) {
    state = await stepArazzo(compiled, state, {
      transport: options.transport, runId, audit: options.audit,
    });
    steps += 1;
  }
  if (state.status === 'running') {
    const fault: ArazzoFault = Object.freeze({
      code: WORKFLOW_ERRORS.ARAZZO_LIMIT, message: `step limit ${maxSteps} exceeded`,
      workflowId: state.workflowId, stepId: null, statusCode: null,
    });
    state = Object.freeze({ ...state, status: 'failed' as const, fault });
    options.audit?.append({
      type: 'arazzo.run.failed', runId,
      data: { workflowId: state.workflowId, code: WORKFLOW_ERRORS.ARAZZO_LIMIT, stepId: null },
    });
  }
  return Object.freeze({
    status: state.status === 'completed' ? 'completed' as const : 'failed' as const,
    state,
    output: state.output,
    fault: state.fault,
    steps,
    auditDigest: options.audit === undefined ? null : options.audit.head().digest,
  });
}
