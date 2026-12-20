// Provider-agnostic planner contract for API skills: any provider receives a
// compact, frozen catalog view and proposes a candidate skill. The candidate
// must pass `validateSkill` (and survive JSON normalization) before it is
// accepted; otherwise the deterministic composer supplies the skill and the
// failures are recorded instead of being hidden.

import {
  API_SKILL_CATALOG_SCHEMA, API_SKILL_SCHEMA, API_SKILL_ERRORS, ApiSkillError, inputError, isObject, deepFreeze,
} from './internal.mjs';
import { composeSkill } from './compose.mjs';
import { validateSkill } from './validate.mjs';
import { deriveSemantics } from './semantics.mjs';

export const API_SKILL_PLANNER_SCHEMA = 'operon.apiskill.planner/v1';

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function requiredBodyFields(op) {
  const body = isObject(op.requestBody) ? op.requestBody : null;
  const schema = body !== null && isObject(body.schema) ? body.schema : null;
  if (schema === null || !isObject(schema.properties)) return [];
  const required = Array.isArray(schema.required) ? schema.required : [];
  return required.filter((field) => typeof field === 'string' && hasOwn(schema.properties, field)).sort();
}

/** Token-lean, frozen catalog view for planner prompts. */
export function plannerCatalogView(catalog) {
  if (!isObject(catalog) || !Array.isArray(catalog.operations)) {
    throw inputError('plannerCatalogView needs an API catalog');
  }
  const operations = catalog.operations.map((operation) => {
    const op = isObject(operation) ? operation : {};
    const semantics = isObject(op.semantics) ? op.semantics : deriveSemantics(op);
    return {
      operationId: typeof op.operationId === 'string' ? op.operationId : '',
      method: op.method,
      pathTemplate: op.pathTemplate,
      summary: typeof op.summary === 'string' ? op.summary : '',
      semantics: { entity: semantics.entity, action: semantics.action, consumes: semantics.consumes, produces: semantics.produces },
      parameters: (Array.isArray(op.parameters) ? op.parameters : [])
        .filter((parameter) => isObject(parameter) && typeof parameter.name === 'string')
        .map((parameter) => ({ name: parameter.name, in: parameter.in, required: parameter.required === true })),
      bodyFields: requiredBodyFields(op),
    };
  });
  return deepFreeze({ schema: API_SKILL_PLANNER_SCHEMA, operations });
}

function failure(stage, error) {
  const code = error instanceof ApiSkillError ? error.code : API_SKILL_ERRORS.INPUT;
  const message = error instanceof Error ? error.message : String(error);
  return { stage, code, message };
}

// A proposal names operations by `operationId` while repeating `method` and
// `path` as denormalized copies of the catalog. Models sometimes drop or
// paraphrase those copies or an id (`getMovieAlias`, lowercase `get`, a
// trailing slash). Every rewrite needs an exact attribution: fields are filled
// from the operation the id resolves to, and an unknown id is rewritten only
// when exactly one catalog operation matches its normalized method and path.
// Each rewrite is recorded in `repairs` instead of being silently applied.
function canonicalStepFields(step, operation, repairs) {
  const stepId = typeof step.stepId === 'string' ? step.stepId : null;
  if (step.method !== operation.method) {
    repairs.push({
      stepId, field: 'method', from: typeof step.method === 'string' ? step.method : null, to: operation.method,
    });
    step.method = operation.method;
  }
  if (step.path !== operation.pathTemplate) {
    repairs.push({
      stepId, field: 'path', from: typeof step.path === 'string' ? step.path : null, to: operation.pathTemplate,
    });
    step.path = operation.pathTemplate;
  }
}

function normalizeMethodPath(step) {
  if (typeof step.method !== 'string' || typeof step.path !== 'string') return null;
  const method = step.method.trim().toUpperCase();
  const rawPath = step.path.trim();
  const path = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath;
  return { method, path };
}

function canonicalizeProposal(candidate, catalog) {
  const repairs = [];
  if (!isObject(candidate) || !Array.isArray(candidate.steps)) return repairs;
  const byId = new Map(catalog.operations.map((operation) => [operation.operationId, operation]));
  for (const step of candidate.steps) {
    if (!isObject(step)) continue;
    const known = typeof step.operationId === 'string' ? byId.get(step.operationId) : undefined;
    if (known !== undefined) {
      canonicalStepFields(step, known, repairs);
      continue;
    }
    if (typeof step.operationId !== 'string') continue;
    const normalized = normalizeMethodPath(step);
    if (normalized === null) continue;
    const matches = catalog.operations.filter(
      (operation) => operation.method === normalized.method && operation.pathTemplate === normalized.path,
    );
    if (matches.length !== 1) continue;
    const operation = matches[0];
    repairs.push({
      stepId: typeof step.stepId === 'string' ? step.stepId : null,
      field: 'operationId', from: step.operationId, to: operation.operationId,
    });
    step.operationId = operation.operationId;
    canonicalStepFields(step, operation, repairs);
  }
  return repairs;
}

/**
 * Plan a skill through a provider-agnostic `planner` object
 * (`{ provider, model?, propose(request) }`), falling back to `composeSkill`.
 * Options: catalog, task, planner, plus optional name, version, inputs.
 */
export async function planSkill(options = {}) {
  if (!isObject(options)) throw inputError('planSkill expects an options object');
  const { catalog, task, planner, name, version, inputs } = options;
  if (!isObject(catalog) || catalog.schema !== API_SKILL_CATALOG_SCHEMA || !Array.isArray(catalog.operations)) {
    throw inputError('planSkill needs an API skill catalog');
  }
  if (typeof task !== 'string' || task.trim() === '') throw inputError('planSkill needs a non-empty task');
  if (name !== undefined && (typeof name !== 'string' || name.trim() === '')) {
    throw inputError('skill name must be a non-empty string');
  }
  if (version !== undefined && (typeof version !== 'string' || version.trim() === '')) {
    throw inputError('skill version must be a non-empty string');
  }
  if (inputs !== undefined && !isObject(inputs)) throw inputError('skill inputs must be an object');
  if (!isObject(planner) || typeof planner.provider !== 'string' || planner.provider === ''
    || typeof planner.propose !== 'function') {
    throw inputError('planSkill needs a planner with a provider and a propose function');
  }
  const provider = planner.provider;
  const model = typeof planner.model === 'string' && planner.model !== '' ? planner.model : null;
  const request = deepFreeze({
    schema: API_SKILL_PLANNER_SCHEMA,
    task,
    skillSchema: API_SKILL_SCHEMA,
    catalog: plannerCatalogView(catalog),
  });
  const errors = [];
  let repairs = [];
  let proposed;
  try {
    proposed = await planner.propose(request);
  } catch (error) {
    errors.push(failure('propose', error));
  }
  if (errors.length === 0) {
    let candidate = null;
    try {
      candidate = JSON.parse(JSON.stringify(proposed));
    } catch (error) {
      errors.push(failure('validate', error));
    }
    if (errors.length === 0) {
      repairs = canonicalizeProposal(candidate, catalog);
      try {
        validateSkill(candidate, catalog);
      } catch (error) {
        errors.push(failure('validate', error));
      }
    }
    if (errors.length === 0) {
      return deepFreeze({
        ok: true, source: 'planner', provider, model, skill: deepFreeze(candidate), errors: [], repairs,
      });
    }
  }
  const fallbackOptions = { catalog, task };
  if (name !== undefined) fallbackOptions.name = name;
  if (version !== undefined) fallbackOptions.version = version;
  if (inputs !== undefined) fallbackOptions.inputs = inputs;
  const skill = composeSkill(fallbackOptions);
  return deepFreeze({ ok: true, source: 'deterministic', provider, model, skill, errors, repairs });
}
