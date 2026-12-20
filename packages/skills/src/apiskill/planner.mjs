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

// Models often paraphrase a catalog id (camelCase, kebab-case, a dropped
// `METHOD_` prefix) while copying the method and path template exactly. When
// the proposal's operationId is not in the catalog and exactly one catalog
// operation matches its method and path, the catalog id is canonical; record
// the repair so it stays auditable instead of silently rewriting.
function repairOperationIds(candidate, catalog) {
  const repairs = [];
  if (!isObject(candidate) || !Array.isArray(candidate.steps)) return repairs;
  const known = new Set(catalog.operations.map((operation) => operation.operationId));
  for (const step of candidate.steps) {
    if (!isObject(step) || typeof step.operationId !== 'string' || known.has(step.operationId)) continue;
    const matches = catalog.operations.filter(
      (operation) => operation.method === step.method && operation.pathTemplate === step.path,
    );
    if (matches.length !== 1) continue;
    repairs.push({ stepId: step.stepId ?? null, from: step.operationId, to: matches[0].operationId });
    step.operationId = matches[0].operationId;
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
      repairs = repairOperationIds(candidate, catalog);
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
