// Structural and security validation for a composed API skill.
//
// Validation is the gate every skill passes before any execution or egress:
//   * every step names a catalog operation with the same method and path;
//   * every path parameter is bound;
//   * every `{{...}}` binding references a declared input, an earlier step and
//     an output that step actually extracts (no forward or self references);
//   * no inline executable key and no credential-shaped literal appears.

import {
  API_SKILL_ERRORS, API_SKILL_SCHEMA, ApiSkillError, inputError, isObject,
} from './internal.js';

const FORBIDDEN_KEYS = new Set([
  'script', 'code', 'eval', 'function', 'event', 'preRequestScript', 'afterResponseScript',
]);
const SECRET_KEYS = new Set(['authorization', 'x-api-key', 'cookie']);
const SECRET_PATTERN = /^(?:Bearer|Basic)\s+\S{3,}$|^(?:ghp_|github_pat_|sk-)[A-Za-z0-9_]{6,}/;

interface ValidationSkill {
  steps: Array<Record<string, unknown>>;
  inputs: Record<string, unknown>;
}

export interface ValidatableCatalogOperation {
  operationId: string;
  method: string;
  pathTemplate: string;
}

const failure = (code: string, message: string, details: Record<string, unknown> = {}): ApiSkillError =>
  new ApiSkillError(code, message, details);

function scanForbidden(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    items.forEach((item, index) => scanForbidden(item, `${path}[${index}]`));
    return;
  }
  if (!isObject(value)) {
    if (typeof value === 'string' && SECRET_PATTERN.test(value)) {
      throw failure(API_SKILL_ERRORS.SECRET_LITERAL, 'credential-shaped literal is forbidden in a skill', { path });
    }
    return;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw failure(API_SKILL_ERRORS.INLINE_CODE, `inline executable key ${key} is forbidden`, { path: `${path}.${key}` });
    }
    if (SECRET_KEYS.has(key.toLowerCase())) {
      throw failure(API_SKILL_ERRORS.SECRET_LITERAL, `secret-shaped key ${key} is forbidden`, { path: `${path}.${key}` });
    }
    scanForbidden(value[key], `${path}.${key}`);
  }
}

function checkExpression(
  expression: string,
  stepIndex: number,
  skill: ValidationSkill,
  order: Map<string, number>,
): void {
  const inputMatch = /^input\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(expression);
  if (inputMatch) {
    const inputName = inputMatch[1]!;
    if (!(inputName in skill.inputs)) {
      throw failure(API_SKILL_ERRORS.UNRESOLVED_BINDING, `binding references undeclared input ${inputName}`, { expression });
    }
    return;
  }
  const secretMatch = /^secrets\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(expression);
  if (secretMatch) return;
  const stepMatch = /^steps\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(expression);
  if (stepMatch) {
    const stepId = stepMatch[1]!;
    const output = stepMatch[2]!;
    const at = order.get(stepId);
    if (at === undefined) {
      throw failure(API_SKILL_ERRORS.UNRESOLVED_BINDING, `binding references unknown step ${stepId}`, { expression });
    }
    if (at >= stepIndex) {
      throw failure(API_SKILL_ERRORS.CYCLE, `binding references step ${stepId} before it runs`, { expression });
    }
    const target = skill.steps[at]!;
    const outputs = isObject(target.extract) && isObject(target.extract.outputs) ? target.extract.outputs : {};
    if (!(output in outputs)) {
      throw failure(API_SKILL_ERRORS.UNRESOLVED_BINDING, `step ${stepId} does not declare output ${output}`, { expression });
    }
    return;
  }
  throw failure(API_SKILL_ERRORS.UNRESOLVED_BINDING, `unrecognized binding expression ${expression}`, { expression });
}

function checkBindings(
  value: unknown,
  stepIndex: number,
  skill: ValidationSkill,
  order: Map<string, number>,
): void {
  if (typeof value === 'string') {
    // Scan linearly instead of /\{\{([^}]+)\}\}/g: a string with many '{{'
    // prefixes and no closing '}}' backtracks quadratically in the regex engine
    // (CodeQL js/polynomial-redos). Semantics match the regex: '{{', one or more
    // non-'}' characters, then '}}'; a failed candidate advances one character
    // so overlapping '{{' prefixes are still considered.
    let cursor = 0;
    let close = -1;
    while (cursor < value.length) {
      const open = value.indexOf('{{', cursor);
      if (open === -1) break;
      const contentStart = open + 2;
      if (close < contentStart) close = value.indexOf('}', contentStart);
      if (close === -1) break;
      if (close === contentStart || value[close + 1] !== '}') {
        cursor = open + 1;
        continue;
      }
      checkExpression(value.slice(contentStart, close).trim(), stepIndex, skill, order);
      cursor = close + 2;
      close = -1;
    }
    return;
  }
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    for (const item of items) checkBindings(item, stepIndex, skill, order);
    return;
  }
  if (isObject(value)) {
    for (const key of Object.keys(value)) checkBindings(value[key], stepIndex, skill, order);
  }
}

/**
 * Structural guard for catalog operations shared by validation and the Arazzo
 * runtime: every operation needs a non-empty string identity, method and path
 * template before any field is read or copied.
 */
export function checkedCatalogOperations(
  catalog: unknown,
  surface = 'validateSkill',
): ValidatableCatalogOperation[] {
  if (!isObject(catalog) || !Array.isArray(catalog.operations)) {
    throw inputError(`${surface} needs an API catalog`);
  }
  const operations: unknown[] = catalog.operations;
  for (let index = 0; index < operations.length; index += 1) {
    const operation = operations[index];
    if (!isObject(operation) || typeof operation.operationId !== 'string' || operation.operationId.trim() === ''
      || typeof operation.method !== 'string' || operation.method.trim() === ''
      || typeof operation.pathTemplate !== 'string') {
      throw inputError(`catalog operation ${index} needs string operationId, method and pathTemplate`);
    }
  }
  return operations as ValidatableCatalogOperation[];
}

/**
 * Validate a skill document against its catalog; throws ApiSkillError with a
 * stable code, returns `{ ok: true, steps }` otherwise.
 */
export function validateSkill(skill: unknown, catalog: unknown): { ok: true; steps: number } {
  if (!isObject(skill) || skill.schema !== API_SKILL_SCHEMA || !Array.isArray(skill.steps)
    || skill.steps.length === 0 || !isObject(skill.inputs)) {
    throw inputError('validateSkill needs a skill document with inputs and steps');
  }
  const catalogOperations = checkedCatalogOperations(catalog);
  scanForbidden(skill, 'skill');

  const rawSteps: unknown[] = skill.steps;
  const inputs = skill.inputs;
  const steps: Array<Record<string, unknown>> = [];
  const order = new Map<string, number>();
  for (let index = 0; index < rawSteps.length; index += 1) {
    const step = rawSteps[index];
    if (!isObject(step) || typeof step.stepId !== 'string' || step.stepId === '') {
      throw inputError('every skill step needs a stepId');
    }
    if (order.has(step.stepId)) throw inputError(`duplicate stepId ${step.stepId}`);
    order.set(step.stepId, index);
    steps.push(step);
  }

  const validated: ValidationSkill = { steps, inputs };
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    const operation = catalogOperations.find((candidate) => candidate.operationId === step.operationId);
    if (!operation || operation.method !== step.method || operation.pathTemplate !== step.path) {
      throw failure(API_SKILL_ERRORS.UNKNOWN_OPERATION, `step ${step.stepId} names an unknown operation`, {
        stepId: step.stepId, operationId: step.operationId,
      });
    }
    const stepInputs = step.inputs;
    const pathInputs = isObject(stepInputs) && isObject(stepInputs.path) ? stepInputs.path : {};
    for (const match of operation.pathTemplate.matchAll(/\{([^}]+)\}/g)) {
      const parameter = match[1]!;
      if (typeof pathInputs[parameter] !== 'string') {
        throw failure(API_SKILL_ERRORS.UNRESOLVED_BINDING, `step ${step.stepId} does not bind path parameter ${parameter}`, {
          stepId: step.stepId, parameter,
        });
      }
    }
    if (isObject(step.inputs)) checkBindings(step.inputs, index, validated, order);
  }
  return { ok: true, steps: steps.length };
}
