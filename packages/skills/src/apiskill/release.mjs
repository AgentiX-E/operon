// Non-Prod evaluation and release change sets for API skills.
//
// Evaluation is deterministic and runs only through an injected Staff Proxy
// transport: the evaluator has no socket of its own, every step records the
// resolved target and the `staff-proxy` verdict, and the resulting evidence is
// content-addressed over skill, catalog, environment, pass, trace and outputs.
// A release change set can only be built from a current, passing, Non-Prod
// Staff Proxy evaluation; it enumerates the Prod operations the skill needs as
// pending permanent whitelist items next to the Non-Prod network it actually
// used during evaluation.

import { hash } from '../hash.mjs';
import {
  API_SKILL_ERRORS, ApiSkillError, inputError, isObject, deepFreeze, mapTemplateParams,
} from './internal.mjs';
import { validateSkill } from './validate.mjs';
import { API_SKILL_ENVIRONMENTS, resolveTarget } from './environment.mjs';
import { projectResponse } from './projection.mjs';
import { resolveStepRequest, stepSucceeded } from './arazzo-runtime.mjs';

export const API_SKILL_EVALUATION_SCHEMA = 'operon.apiskill.evaluation/v1';
export const API_SKILL_RELEASE_SCHEMA = 'operon.apiskill.release/v1';
export const API_SKILL_EVALUATION_TRANSPORT = 'staff-proxy';

/** Typed release guard failure (`E_APISKILL_*` codes). */
export class ReleaseError extends ApiSkillError {
  constructor(code, message, details = {}) {
    super(code, message, details);
    this.name = 'ReleaseError';
  }
}

function catalogDigestOf(catalog) {
  if (isObject(catalog) && typeof catalog.digest === 'string' && catalog.digest !== '') return catalog.digest;
  return hash(catalog);
}

function evaluationDigestOf(evaluation) {
  return hash({
    skillDigest: evaluation.skillDigest,
    catalogDigest: evaluation.catalogDigest,
    environment: evaluation.environment,
    pass: evaluation.pass,
    error: evaluation.error ?? null,
    trace: evaluation.trace,
    outputs: evaluation.outputs,
  });
}

function stepStatusOk(step, status) {
  if (typeof status !== 'number') return false;
  const criteria = Array.isArray(step.successCriteria) ? step.successCriteria : [];
  if (criteria.length === 0) return status >= 200 && status < 300;
  return stepSucceeded(step, { status });
}

function prodBaseOf(catalog) {
  if (!isObject(catalog.environments)) return null;
  const prod = catalog.environments.prod;
  if (!isObject(prod)) return null;
  if (typeof prod.baseUrl !== 'string') return null;
  return prod.baseUrl === '' ? null : prod.baseUrl;
}

function templatePlaceholders(template) {
  const values = {};
  mapTemplateParams(template, (name) => {
    values[name] = name;
    return '';
  });
  return values;
}

function skillLabel(skill) {
  const name = typeof skill.name === 'string' && skill.name !== '' ? skill.name : 'api-skill';
  const version = typeof skill.version === 'string' && skill.version !== '' ? skill.version : '0.0.0';
  return `${name}@${version}`;
}

function footprintKey(item) {
  return [item.environment, item.hostKey, item.method, item.path, item.operationId].join('|');
}

function uniqueFootprint(items) {
  const byKey = new Map();
  for (const item of items) {
    const key = footprintKey(item);
    if (!byKey.has(key)) byKey.set(key, item);
  }
  return [...byKey.values()].sort((left, right) => footprintKey(left).localeCompare(footprintKey(right)));
}

/**
 * Static set of `(method, url)` pairs a skill's steps will call in one
 * environment, one item per `(host, port, method, path, operationId)`. This is
 * a property of the skill and catalog, not of an evaluation trace: a step
 * that was retried or never executed is still in the footprint. Prod items are
 * permanent release candidates; Non-Prod items are evaluation-only.
 */
export function networkFootprint(skill, catalog, environment = 'non-prod') {
  if (!API_SKILL_ENVIRONMENTS.includes(environment)) {
    throw inputError('environment must be non-prod or prod');
  }
  validateSkill(skill, catalog);
  const permanent = environment === 'prod';
  const prefix = permanent ? 'release' : 'evaluation';
  const label = skillLabel(skill);
  const items = [];
  for (const step of skill.steps) {
    const operation = catalog.operations.find((candidate) => isObject(candidate)
      && candidate.operationId === step.operationId);
    const target = resolveTarget(catalog, operation, environment, {
      path: templatePlaceholders(operation.pathTemplate),
    });
    let base = target.baseUrl;
    while (base.endsWith('/')) base = base.slice(0, -1);
    const path = operation.pathTemplate.startsWith('/') ? operation.pathTemplate : `/${operation.pathTemplate}`;
    items.push({
      environment,
      permanent,
      host: target.host,
      port: target.port,
      hostKey: target.hostKey,
      method: target.method,
      path: operation.pathTemplate,
      urlTemplate: `${base}${path}`,
      operationId: step.operationId,
      stepId: step.stepId,
      reason: `${prefix}:${label} calls ${target.method} ${operation.pathTemplate}`,
    });
  }
  return deepFreeze(uniqueFootprint(items));
}

/**
 * Evaluate a validated skill against `non-prod` through an injected Staff
 * Proxy client (`{ transport: 'staff-proxy', invoke(request) }`). The proxy is
 * the only egress: a response that does not report `via: 'staff-proxy'` or
 * that is denied makes the evaluation fail closed. Returns a frozen
 * `operon.apiskill.evaluation/v1` evidence object.
 */
export async function evaluateSkill(options = {}) {
  if (!isObject(options)) throw inputError('evaluateSkill needs an options object');
  const { skill, catalog, proxy } = options;
  const environment = options.environment === undefined ? 'non-prod' : options.environment;
  if (environment !== 'non-prod') {
    throw new ReleaseError(API_SKILL_ERRORS.ENVIRONMENT_NOT_EVALUABLE, 'evaluation runs against non-prod only', {
      environment,
    });
  }
  validateSkill(skill, catalog);
  if (!isObject(proxy) || proxy.transport !== API_SKILL_EVALUATION_TRANSPORT || typeof proxy.invoke !== 'function') {
    throw new ReleaseError(API_SKILL_ERRORS.EVALUATION_UNAVAILABLE,
      'evaluation requires an injected staff-proxy transport');
  }
  const inputs = options.inputs === undefined ? {} : options.inputs;
  if (!isObject(inputs)) throw inputError('evaluateSkill inputs must be an object');
  const secrets = options.secrets === undefined ? {} : options.secrets;
  if (!isObject(secrets)) throw inputError('evaluateSkill secrets must be an object');

  const skillDigest = hash(skill);
  const catalogDigest = catalogDigestOf(catalog);
  const outputs = {};
  const trace = [];
  let errorCode = null;
  for (const step of skill.steps) {
    const request = resolveStepRequest(step, inputs, outputs, secrets);
    const operation = catalog.operations.find((candidate) => isObject(candidate)
      && candidate.operationId === step.operationId);
    const target = resolveTarget(catalog, operation, 'non-prod', {
      path: request.parameters.path,
      query: request.parameters.query,
    });
    let response;
    try {
      response = await proxy.invoke({
        stepId: step.stepId,
        operationId: step.operationId,
        method: step.method,
        environment: 'non-prod',
        url: target.url,
        host: target.host,
        port: target.port,
        hostKey: target.hostKey,
        path: target.path,
        pathTemplate: target.pathTemplate,
        query: request.parameters.query,
        body: request.body,
      });
    } catch (err) {
      errorCode = isObject(err) && typeof err.code === 'string' && err.code !== ''
        ? err.code : API_SKILL_ERRORS.EVALUATION_UNAVAILABLE;
      trace.push({
        stepId: step.stepId,
        operationId: step.operationId,
        method: step.method,
        status: null,
        via: null,
        allowed: false,
        ok: false,
        host: target.host,
        port: target.port,
        hostKey: target.hostKey,
        pathTemplate: target.pathTemplate,
        exchangeId: null,
        error: errorCode,
      });
      break;
    }
    const result = isObject(response) ? response : {};
    const via = result.via === API_SKILL_EVALUATION_TRANSPORT ? API_SKILL_EVALUATION_TRANSPORT : null;
    const allowed = result.allowed !== false;
    const status = typeof result.status === 'number' ? result.status : null;
    const exchangeId = typeof result.exchangeId === 'string' && result.exchangeId !== ''
      ? result.exchangeId : null;
    let ok = via !== null && allowed && exchangeId !== null && stepStatusOk(step, status);
    if (ok) {
      const projected = projectResponse(skill, step.stepId, result.body);
      if (projected.missing.length > 0) {
        ok = false;
      } else {
        outputs[step.stepId] = { ...projected.outputs };
      }
    }
    trace.push({
      stepId: step.stepId,
      operationId: step.operationId,
      method: step.method,
      status,
      via,
      allowed,
      ok,
      host: target.host,
      port: target.port,
      hostKey: target.hostKey,
      pathTemplate: target.pathTemplate,
      exchangeId,
      error: null,
    });
    if (!ok) break;
  }
  const pass = trace.length === skill.steps.length
    && trace.every((entry) => entry.ok && entry.allowed && entry.via === API_SKILL_EVALUATION_TRANSPORT
      && typeof entry.exchangeId === 'string');
  const evaluation = {
    schema: API_SKILL_EVALUATION_SCHEMA,
    pass,
    environment: 'non-prod',
    transport: API_SKILL_EVALUATION_TRANSPORT,
    skillDigest,
    catalogDigest,
    error: pass ? null : errorCode,
    trace,
    outputs,
    digest: '',
  };
  evaluation.digest = evaluationDigestOf(evaluation);
  return deepFreeze(evaluation);
}

/** True only when the evaluation is a Staff Proxy evaluation matching this skill and catalog. */
export function evaluationIsCurrent(evaluation, skill, catalog) {
  if (!isObject(evaluation)) return false;
  if (evaluation.transport !== API_SKILL_EVALUATION_TRANSPORT) return false;
  if (typeof evaluation.digest !== 'string') return false;
  if (!Array.isArray(evaluation.trace) || !isObject(evaluation.outputs)) return false;
  if (evaluation.error !== null && evaluation.error !== undefined && typeof evaluation.error !== 'string') return false;
  if (evaluation.skillDigest !== hash(skill)) return false;
  if (evaluation.catalogDigest !== catalogDigestOf(catalog)) return false;
  return evaluation.digest === evaluationDigestOf(evaluation);
}

/** The manifest bytes approved by a reviewer (the change set without envelope fields). */
export function releaseManifest(changeSet) {
  if (!isObject(changeSet) || changeSet.kind !== 'api-skill-release') {
    throw inputError('releaseManifest needs an api-skill-release change set');
  }
  return deepFreeze({
    kind: changeSet.kind,
    skill: changeSet.skill,
    catalogDigest: changeSet.catalogDigest,
    evaluation: changeSet.evaluation,
    networkWhitelist: changeSet.networkWhitelist,
    evaluationNetwork: changeSet.evaluationNetwork,
    tenant: changeSet.tenant ?? null,
    requestedBy: changeSet.requestedBy,
    at: changeSet.at,
    note: changeSet.note,
  });
}

/**
 * True only when the change set's `id` and `manifestDigest` are reproducible
 * from its own fields: any edit after build flips the digest.
 */
export function verifyChangeSetDigest(changeSet) {
  if (!isObject(changeSet) || changeSet.kind !== 'api-skill-release') return false;
  if (typeof changeSet.manifestDigest !== 'string' || changeSet.manifestDigest === '') return false;
  if (changeSet.id !== `cs_api_${changeSet.manifestDigest.slice(0, 12)}`) return false;
  return hash(releaseManifest(changeSet)) === changeSet.manifestDigest;
}

/**
 * Build an `api-skill-release` change set from a current, passing Non-Prod
 * Staff Proxy evaluation. Throws `ReleaseError` with a typed code when the
 * evaluation is missing, not passing, stale, not Non-Prod, or when the
 * catalog has no Prod base URL.
 */
export function buildReleaseChangeSet(options = {}) {
  if (!isObject(options)) throw inputError('buildReleaseChangeSet needs an options object');
  const { skill, catalog, evaluation, requestedBy, at } = options;
  const note = options.note === undefined ? '' : options.note;
  const rawTenant = options.tenant === undefined ? null : options.tenant;
  let tenant = null;
  if (rawTenant !== null) {
    if (typeof rawTenant !== 'string' || rawTenant.trim() === '') {
      throw inputError('tenant must be a non-empty string');
    }
    tenant = rawTenant.trim();
  }
  if (typeof requestedBy !== 'string' || requestedBy === '') {
    throw inputError('requestedBy must be a non-empty string');
  }
  if (typeof at !== 'string' || at === '') throw inputError('at must be a non-empty string');
  if (typeof note !== 'string') throw inputError('note must be a string');
  validateSkill(skill, catalog);
  if (!isObject(evaluation) || evaluation.transport !== API_SKILL_EVALUATION_TRANSPORT) {
    throw new ReleaseError(API_SKILL_ERRORS.EVALUATION_UNAVAILABLE,
      'release requires an evaluation performed through the staff proxy');
  }
  if (evaluation.environment !== 'non-prod') {
    throw new ReleaseError(API_SKILL_ERRORS.ENVIRONMENT_NOT_EVALUABLE,
      'release requires a non-prod evaluation');
  }
  if (evaluation.pass !== true) {
    throw new ReleaseError(API_SKILL_ERRORS.EVALUATION_NOT_PASSING,
      'release requires a passing evaluation');
  }
  if (!evaluationIsCurrent(evaluation, skill, catalog)) {
    throw new ReleaseError(API_SKILL_ERRORS.EVALUATION_STALE,
      'evaluation does not match the current skill and catalog');
  }
  const prodBase = prodBaseOf(catalog);
  if (prodBase === null) {
    throw new ReleaseError(API_SKILL_ERRORS.NOT_PROD, 'catalog has no prod base URL to whitelist');
  }

  const skillDigest = hash(skill);
  const operations = skill.steps.map((step) => ({
    stepId: step.stepId, operationId: step.operationId, method: step.method, path: step.path,
  }));
  const networkWhitelist = networkFootprint(skill, catalog, 'prod');
  const evaluationNetwork = networkFootprint(skill, catalog, 'non-prod');
  const evaluationSummary = {
    digest: evaluation.digest,
    pass: evaluation.pass,
    environment: evaluation.environment,
    transport: evaluation.transport,
    skillDigest: evaluation.skillDigest,
    catalogDigest: evaluation.catalogDigest,
    steps: evaluation.trace.map((entry) => ({
      stepId: entry.stepId,
      operationId: entry.operationId,
      method: entry.method,
      status: entry.status,
      via: entry.via,
    })),
  };
  const manifest = {
    kind: 'api-skill-release',
    skill: {
      name: typeof skill.name === 'string' ? skill.name : '',
      version: typeof skill.version === 'string' ? skill.version : '',
      digest: skillDigest,
      stepCount: skill.steps.length,
      operations,
    },
    catalogDigest: evaluation.catalogDigest,
    evaluation: evaluationSummary,
    networkWhitelist,
    evaluationNetwork,
    tenant,
    requestedBy,
    at,
    note,
  };
  const manifestDigest = hash(manifest);
  return deepFreeze({
    schema: API_SKILL_RELEASE_SCHEMA,
    kind: 'api-skill-release',
    id: `cs_api_${manifestDigest.slice(0, 12)}`,
    manifestDigest,
    ...manifest,
  });
}
