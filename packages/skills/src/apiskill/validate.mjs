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
} from './internal.mjs';

const FORBIDDEN_KEYS = new Set([
  'script', 'code', 'eval', 'function', 'event', 'preRequestScript', 'afterResponseScript',
]);
const SECRET_KEYS = new Set(['authorization', 'x-api-key', 'cookie']);
const SECRET_PATTERN = /^(?:Bearer|Basic)\s+\S{3,}$|^(?:ghp_|github_pat_|sk-)[A-Za-z0-9_]{6,}/;

const failure = (code, message, details = {}) => new ApiSkillError(code, message, details);

function scanForbidden(value, path) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanForbidden(item, `${path}[${index}]`));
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

function checkExpression(expression, stepIndex, skill, order) {
  const inputMatch = /^input\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(expression);
  if (inputMatch) {
    if (!(inputMatch[1] in skill.inputs)) {
      throw failure(API_SKILL_ERRORS.UNRESOLVED_BINDING, `binding references undeclared input ${inputMatch[1]}`, { expression });
    }
    return;
  }
  const secretMatch = /^secrets\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(expression);
  if (secretMatch) return;
  const stepMatch = /^steps\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(expression);
  if (stepMatch) {
    const [, stepId, output] = stepMatch;
    const at = order.get(stepId);
    if (at === undefined) {
      throw failure(API_SKILL_ERRORS.UNRESOLVED_BINDING, `binding references unknown step ${stepId}`, { expression });
    }
    if (at >= stepIndex) {
      throw failure(API_SKILL_ERRORS.CYCLE, `binding references step ${stepId} before it runs`, { expression });
    }
    const target = skill.steps[at];
    const outputs = isObject(target.extract) && isObject(target.extract.outputs) ? target.extract.outputs : {};
    if (!(output in outputs)) {
      throw failure(API_SKILL_ERRORS.UNRESOLVED_BINDING, `step ${stepId} does not declare output ${output}`, { expression });
    }
    return;
  }
  throw failure(API_SKILL_ERRORS.UNRESOLVED_BINDING, `unrecognized binding expression ${expression}`, { expression });
}

function checkBindings(value, stepIndex, skill, order) {
  if (typeof value === 'string') {
    const pattern = /\{\{([^}]+)\}\}/g;
    let match = pattern.exec(value);
    while (match !== null) {
      checkExpression(match[1].trim(), stepIndex, skill, order);
      match = pattern.exec(value);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) checkBindings(item, stepIndex, skill, order);
    return;
  }
  if (isObject(value)) {
    for (const key of Object.keys(value)) checkBindings(value[key], stepIndex, skill, order);
  }
}

/**
 * Validate a skill document against its catalog; throws ApiSkillError with a
 * stable code, returns `{ ok: true, steps }` otherwise.
 */
export function validateSkill(skill, catalog) {
  if (!isObject(skill) || skill.schema !== API_SKILL_SCHEMA || !Array.isArray(skill.steps)
    || skill.steps.length === 0 || !isObject(skill.inputs)) {
    throw inputError('validateSkill needs a skill document with inputs and steps');
  }
  if (!isObject(catalog) || !Array.isArray(catalog.operations)) {
    throw inputError('validateSkill needs an API catalog');
  }
  scanForbidden(skill, 'skill');

  const order = new Map();
  for (let index = 0; index < skill.steps.length; index += 1) {
    const step = skill.steps[index];
    if (!isObject(step) || typeof step.stepId !== 'string' || step.stepId === '') {
      throw inputError('every skill step needs a stepId');
    }
    if (order.has(step.stepId)) throw inputError(`duplicate stepId ${step.stepId}`);
    order.set(step.stepId, index);
  }

  for (let index = 0; index < skill.steps.length; index += 1) {
    const step = skill.steps[index];
    const operation = catalog.operations.find((candidate) => candidate.operationId === step.operationId);
    if (!operation || operation.method !== step.method || operation.pathTemplate !== step.path) {
      throw failure(API_SKILL_ERRORS.UNKNOWN_OPERATION, `step ${step.stepId} names an unknown operation`, {
        stepId: step.stepId, operationId: step.operationId,
      });
    }
    const pathInputs = isObject(step.inputs) && isObject(step.inputs.path) ? step.inputs.path : {};
    for (const match of operation.pathTemplate.matchAll(/\{([^}]+)\}/g)) {
      if (typeof pathInputs[match[1]] !== 'string') {
        throw failure(API_SKILL_ERRORS.UNRESOLVED_BINDING, `step ${step.stepId} does not bind path parameter ${match[1]}`, {
          stepId: step.stepId, parameter: match[1],
        });
      }
    }
    if (isObject(step.inputs)) checkBindings(step.inputs, index, skill, order);
  }
  return { ok: true, steps: skill.steps.length };
}
