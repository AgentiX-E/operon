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

import { JUDGE_ERRORS } from '@agentix-e/operon-specs';
import { hash } from '../hash.js';
import {
  API_SKILL_ERRORS, ApiSkillError, inputError, isObject, deepFreeze, mapTemplateParams,
} from './internal.js';
import { validateSkill } from './validate.js';
import { API_SKILL_ENVIRONMENTS, resolveTarget } from './environment.js';
import { projectResponse } from './projection.js';
import { resolveStepRequest, stepSucceeded } from './arazzo-runtime.js';
import {
  assertOperationCredentialHosts, oauth2CredentialId, oauth2DpopCredential,
  prepareOperationAuth, resolveOperationHeaders,
} from './auth.js';
import {
  DPOP_RESOURCE_DEFAULTS, dpopResourceChallenge, dpopResourceNonce,
  requireDpopResourceSigner,
} from './dpop-resource.js';
import type { DpopResourceSigner } from './dpop-resource.js';
import type { OperationAuthInjection } from './auth.js';
import { operationArgumentDigest } from './argument-digest.js';
import type { OperationTokenSource } from './oauth.js';
import {
  auditJudgeEvidence, normalizeJudgeEvidence, normalizeIntervalEvidence,
} from './judge-audit.js';
import type {
  ApiSkillEvaluation, ApiSkillEvaluationInterval, ApiSkillExecution, ApiSkillJudgeEvidence,
  ApiSkillReleaseChangeSet, ApiSkillTarget, NetworkWhitelistItem, StaffProxyClient,
} from '../types.js';

export const API_SKILL_EVALUATION_SCHEMA = 'operon.apiskill.evaluation/v1';
export const API_SKILL_EXECUTION_SCHEMA = 'operon.apiskill.execution/v1';
export const API_SKILL_RELEASE_SCHEMA = 'operon.apiskill.release/v1';
export const API_SKILL_EVALUATION_TRANSPORT = 'staff-proxy';

interface SkillStepDoc extends Record<string, unknown> {
  stepId: string;
  operationId: string;
  method: string;
  path: string;
  successCriteria?: unknown;
  onSuccess?: unknown;
  onFailure?: unknown;
}

interface SkillDoc extends Record<string, unknown> {
  name?: unknown;
  version?: unknown;
  steps: SkillStepDoc[];
}

interface CatalogOperationDoc extends Record<string, unknown> {
  operationId: string;
  method: string;
  pathTemplate: string;
}

interface CatalogDoc extends Record<string, unknown> {
  operations: CatalogOperationDoc[];
}

/** Typed release guard failure (`E_APISKILL_*` codes). */
export class ReleaseError extends ApiSkillError {
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(code, message, details);
    this.name = 'ReleaseError';
  }
}

function catalogDigestOf(catalog: unknown): string {
  if (isObject(catalog) && typeof catalog.digest === 'string' && catalog.digest !== '') return catalog.digest;
  return hash(catalog);
}

// Judge and interval evidence enter the digest only when the evaluation
// carries them: an evaluation without either keeps the exact legacy digest.
function evaluationDigestOf(evaluation: ApiSkillEvaluation | Record<string, unknown>): string {
  const record = evaluation as Record<string, unknown>;
  const canonical: Record<string, unknown> = {
    skillDigest: record.skillDigest,
    catalogDigest: record.catalogDigest,
    environment: record.environment,
    pass: record.pass,
    error: record.error ?? null,
    trace: record.trace,
    outputs: record.outputs,
  };
  if (record.judge !== undefined) canonical.judge = record.judge;
  if (record.interval !== undefined) canonical.interval = record.interval;
  return hash(canonical);
}

// The released-execution digest binds the manifest the human approved (change
// set id and manifest digest), the current skill and catalog, the environment
// and the step trace. It is a separate evidence object from the Non-Prod
// evaluation: neither is derivable from the other.
function executionDigestOf(execution: ApiSkillExecution | Record<string, unknown>): string {
  const record = execution as Record<string, unknown>;
  return hash({
    changeSetId: record.changeSetId,
    manifestDigest: record.manifestDigest,
    skillDigest: record.skillDigest,
    catalogDigest: record.catalogDigest,
    environment: record.environment,
    ok: record.ok,
    error: record.error ?? null,
    trace: record.trace,
    outputs: record.outputs,
  });
}

function validJudgeEvidence(value: unknown): boolean {
  try {
    normalizeJudgeEvidence(value);
    return true;
  } catch {
    return false;
  }
}

function validIntervalEvidence(value: unknown): boolean {
  try {
    normalizeIntervalEvidence(value);
    return true;
  } catch {
    return false;
  }
}

function stepStatusOk(step: Record<string, unknown>, status: unknown): boolean {
  if (typeof status !== 'number') return false;
  const criteria: unknown[] = Array.isArray(step.successCriteria) ? step.successCriteria : [];
  if (criteria.length === 0) return status >= 200 && status < 300;
  return stepSucceeded(step, { status });
}

function prodBaseOf(catalog: Record<string, unknown>): string | null {
  if (!isObject(catalog.environments)) return null;
  const prod = catalog.environments.prod;
  if (!isObject(prod)) return null;
  if (typeof prod.baseUrl !== 'string') return null;
  return prod.baseUrl === '' ? null : prod.baseUrl;
}

function templatePlaceholders(template: string): Record<string, string> {
  const values: Record<string, string> = {};
  mapTemplateParams(template, (name) => {
    values[name] = name;
    return '';
  });
  return values;
}

function skillLabel(skill: Record<string, unknown>): string {
  const name = typeof skill.name === 'string' && skill.name !== '' ? skill.name : 'api-skill';
  const version = typeof skill.version === 'string' && skill.version !== '' ? skill.version : '0.0.0';
  return `${name}@${version}`;
}

function footprintKey(item: Pick<NetworkWhitelistItem, 'environment' | 'hostKey' | 'method' | 'path' | 'operationId'>): string {
  return [item.environment, item.hostKey, item.method, item.path, item.operationId].join('|');
}

function uniqueFootprint(items: NetworkWhitelistItem[]): NetworkWhitelistItem[] {
  const byKey = new Map<string, NetworkWhitelistItem>();
  for (const item of items) {
    const key = footprintKey(item);
    if (!byKey.has(key)) byKey.set(key, item);
  }
  return [...byKey.values()].sort((left, right) => footprintKey(left).localeCompare(footprintKey(right)));
}

function isStaffProxy(value: unknown): value is StaffProxyClient {
  return isObject(value)
    && value.transport === API_SKILL_EVALUATION_TRANSPORT
    && typeof value.invoke === 'function';
}

/**
 * Static set of `(method, url)` pairs a skill's steps will call in one
 * environment, one item per `(host, port, method, path, operationId)`. This is
 * a property of the skill and catalog, not of an evaluation trace: a step
 * that was retried or never executed is still in the footprint. Prod items are
 * permanent release candidates; Non-Prod items are evaluation-only.
 */
export function networkFootprint(skill: unknown, catalog: unknown, environment: unknown = 'non-prod'): NetworkWhitelistItem[] {
  if (typeof environment !== 'string'
    || !(API_SKILL_ENVIRONMENTS as readonly string[]).includes(environment)) {
    throw inputError('environment must be non-prod or prod');
  }
  const env = environment as 'non-prod' | 'prod';
  validateSkill(skill, catalog);
  const skillDoc = skill as SkillDoc;
  const catalogDoc = catalog as CatalogDoc;
  const permanent = env === 'prod';
  const prefix = permanent ? 'release' : 'evaluation';
  const label = skillLabel(skillDoc);
  const items: NetworkWhitelistItem[] = [];
  for (const step of skillDoc.steps) {
    const operation = catalogDoc.operations.find((candidate) => isObject(candidate)
      && candidate.operationId === step.operationId);
    const target: ApiSkillTarget = resolveTarget(catalogDoc, operation, env, {
      path: templatePlaceholders(operation!.pathTemplate),
    });
    let base = target.baseUrl;
    while (base.endsWith('/')) base = base.slice(0, -1);
    const path = operation!.pathTemplate.startsWith('/') ? operation!.pathTemplate : `/${operation!.pathTemplate}`;
    items.push({
      environment: env,
      permanent,
      host: target.host,
      port: target.port,
      hostKey: target.hostKey,
      method: target.method,
      path: operation!.pathTemplate,
      urlTemplate: `${base}${path}`,
      operationId: step.operationId,
      stepId: step.stepId,
      reason: `${prefix}:${label} calls ${target.method} ${operation!.pathTemplate}`,
    });
  }
  return deepFreeze(uniqueFootprint(items));
}

interface StepRunResult {
  trace: ApiSkillEvaluation['trace'];
  outputs: Record<string, Record<string, unknown>>;
  errorCode: string | null;
  complete: boolean;
}

// Shared fail-closed step loop for Non-Prod evaluation and Prod released
// execution: resolve each step against the chosen environment, invoke only the
// injected Staff Proxy client, project declared outputs and stop at the first
// step that is not a verified Staff Proxy success. `fallbackCode` names the
// error when the proxy throws a value without a typed code.
async function runSkillSteps(
  skillDoc: SkillDoc,
  catalogDoc: CatalogDoc,
  environment: 'non-prod' | 'prod',
  proxy: StaffProxyClient,
  inputs: Record<string, unknown>,
  secrets: Record<string, unknown>,
  credentials: Record<string, unknown>,
  env: Record<string, unknown>,
  oauth: OperationTokenSource | undefined,
  dpopSigner: DpopResourceSigner | undefined,
  fallbackCode: string,
): Promise<StepRunResult> {
  const outputs: Record<string, Record<string, unknown>> = {};
  const trace: ApiSkillEvaluation['trace'] = [];
  let errorCode: string | null = null;
  // Resource servers may rotate their DPoP nonce on any response; the latest
  // valid value is reused by every following step of this run.
  let dpopNonce: string | undefined;
  for (const step of skillDoc.steps) {
    const request = resolveStepRequest(step, inputs, outputs, secrets);
    const operation = catalogDoc.operations.find((candidate) => isObject(candidate)
      && candidate.operationId === step.operationId);
    const authOptions = oauth === undefined ? { credentials, env } : { credentials, env, oauth };
    const dpop = dpopSigner !== undefined && oauth2DpopCredential(operation, authOptions)
      ? dpopSigner : null;
    let oauth2Session: { token: string; refresh: (staleToken: string) => Promise<string> } | null = null;
    if (oauth !== undefined) {
      const id = oauth2CredentialId(operation, authOptions);
      if (id !== null) {
        const token = await oauth.token(id);
        const refresh = oauth.refresh;
        if (typeof refresh === 'function') {
          oauth2Session = { token, refresh: (staleToken) => refresh.call(oauth, id, staleToken) };
        }
      }
    }
    let attempts = 0;
    let target: ApiSkillTarget | null = null;
    let response: unknown = null;
    let thrown: unknown = null;
    let refreshError: unknown = null;
    let nonceRetries = 0;
    let tokenRefreshed = false;
    for (;;) {
      let auth: OperationAuthInjection;
      if (dpop === null) {
        auth = await prepareOperationAuth(operation, secrets, authOptions);
        target = resolveTarget(catalogDoc, operation, environment, {
          path: request.parameters.path,
          query: { ...request.parameters.query, ...auth.query },
        });
      } else {
        // The proof binds the resolved target URL, and a DPoP credential adds
        // no query parameter, so the target is resolved before auth.
        target = resolveTarget(catalogDoc, operation, environment, {
          path: request.parameters.path,
          query: { ...request.parameters.query },
        });
        auth = await prepareOperationAuth(operation, secrets, {
          ...authOptions,
          dpop: {
            dpop,
            method: step.method,
            url: target.url,
            ...(dpopNonce === undefined ? {} : { nonce: dpopNonce }),
          },
        });
      }
      const transform = resolveOperationHeaders(operation, secrets, authOptions);
      attempts += 1;
      thrown = null;
      response = null;
      try {
        assertOperationCredentialHosts(operation, target.host, authOptions);
        response = await proxy.invoke({
          stepId: step.stepId,
          operationId: step.operationId,
          method: step.method,
          environment,
          url: target.url,
          host: target.host,
          port: target.port,
          hostKey: target.hostKey,
          path: target.path,
          pathTemplate: target.pathTemplate,
          query: { ...request.parameters.query, ...auth.query },
          headers: { ...transform, ...auth.headers },
          body: request.body,
          argumentDigest: operationArgumentDigest({
            method: step.method,
            url: target.url,
            body: request.body,
            redactQuery: Object.keys(auth.query),
          }),
        });
      } catch (err) {
        thrown = err;
      }
      const probe: Record<string, unknown> = isObject(response) ? response : {};
      const probeVia = probe.via === API_SKILL_EVALUATION_TRANSPORT;
      const probeAllowed = probe.allowed !== false;
      const probeStatus = typeof probe.status === 'number' ? probe.status : null;
      if (thrown === null && probeVia && probeAllowed && probeStatus === 401) {
        if (dpop !== null) {
          // A nonce challenge retries with a fresh proof and the same token:
          // never refresh an access token the resource server did not reject.
          const challenge = dpopResourceChallenge(response);
          if (challenge !== null) {
            if (nonceRetries >= DPOP_RESOURCE_DEFAULTS.maxNonceRetries) break;
            nonceRetries += 1;
            dpopNonce = challenge;
            continue;
          }
        }
        if (oauth2Session !== null && !tokenRefreshed) {
          const session = oauth2Session;
          try {
            session.token = await session.refresh(session.token);
          } catch (err) {
            refreshError = err;
            break;
          }
          tokenRefreshed = true;
          continue;
        }
      }
      if (dpop !== null && thrown === null) {
        const rotated = dpopResourceNonce(response);
        if (rotated !== null) dpopNonce = rotated;
      }
      break;
    }
    const resolvedTarget = target as ApiSkillTarget;
    if (thrown !== null) {
      errorCode = isObject(thrown) && typeof thrown.code === 'string' && thrown.code !== ''
        ? thrown.code : fallbackCode;
      trace.push({
        stepId: step.stepId,
        operationId: step.operationId,
        method: step.method,
        status: null,
        via: null,
        allowed: false,
        ok: false,
        host: resolvedTarget.host,
        port: resolvedTarget.port,
        hostKey: resolvedTarget.hostKey,
        pathTemplate: resolvedTarget.pathTemplate,
        exchangeId: null,
        error: errorCode,
      });
      break;
    }
    const result: Record<string, unknown> = isObject(response) ? response : {};
    const via = result.via === API_SKILL_EVALUATION_TRANSPORT ? API_SKILL_EVALUATION_TRANSPORT : null;
    const allowed = result.allowed !== false;
    const status = typeof result.status === 'number' ? result.status : null;
    const exchangeId = typeof result.exchangeId === 'string' && result.exchangeId !== ''
      ? result.exchangeId : null;
    if (refreshError !== null) {
      errorCode = isObject(refreshError) && typeof refreshError.code === 'string'
        && refreshError.code !== '' ? refreshError.code : fallbackCode;
    }
    let ok = errorCode === null && via !== null && allowed && exchangeId !== null
      && stepStatusOk(step, status);
    if (ok) {
      const projected = projectResponse(skillDoc, step.stepId, result.body);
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
      host: resolvedTarget.host,
      port: resolvedTarget.port,
      hostKey: resolvedTarget.hostKey,
      pathTemplate: resolvedTarget.pathTemplate,
      exchangeId,
      error: errorCode,
      ...(attempts > 1 ? { attempts } : {}),
    });
    if (!ok) break;
  }
  const complete = trace.length === skillDoc.steps.length
    && trace.every((entry) => entry.ok && entry.allowed && entry.via === API_SKILL_EVALUATION_TRANSPORT
      && typeof entry.exchangeId === 'string');
  return { trace, outputs, errorCode, complete };
}

/**
 * Evaluate a validated skill against `non-prod` through an injected Staff
 * Proxy client (`{ transport: 'staff-proxy', invoke(request) }`). The proxy is
 * the only egress: a response that does not report `via: 'staff-proxy'` or
 * that is denied makes the evaluation fail closed. Returns a frozen
 * `operon.apiskill.evaluation/v1` evidence object.
 */
export async function evaluateSkill(options: unknown = {}): Promise<ApiSkillEvaluation> {
  if (!isObject(options)) throw inputError('evaluateSkill needs an options object');
  const { skill, catalog, proxy } = options;
  const environment = options.environment === undefined ? 'non-prod' : options.environment;
  if (environment !== 'non-prod') {
    throw new ReleaseError(API_SKILL_ERRORS.ENVIRONMENT_NOT_EVALUABLE, 'evaluation runs against non-prod only', {
      environment,
    });
  }
  validateSkill(skill, catalog);
  const skillDoc = skill as SkillDoc;
  const catalogDoc = catalog as CatalogDoc;
  if (!isStaffProxy(proxy)) {
    throw new ReleaseError(API_SKILL_ERRORS.EVALUATION_UNAVAILABLE,
      'evaluation requires an injected staff-proxy transport');
  }
  const inputs = options.inputs === undefined ? {} : options.inputs;
  if (!isObject(inputs)) throw inputError('evaluateSkill inputs must be an object');
  const secrets = options.secrets === undefined ? {} : options.secrets;
  if (!isObject(secrets)) throw inputError('evaluateSkill secrets must be an object');
  const credentials = options.credentials === undefined ? {} : options.credentials;
  if (!isObject(credentials)) throw inputError('evaluateSkill credentials must be an object');
  const env = options.env === undefined ? {} : options.env;
  if (!isObject(env)) throw inputError('evaluateSkill env must be an object');
  const oauth = options.oauth;
  if (oauth !== undefined && (!isObject(oauth) || typeof oauth.token !== 'function')) {
    throw inputError('evaluateSkill oauth must be a token source');
  }
  const dpop = options.dpop === undefined
    ? undefined : requireDpopResourceSigner(options.dpop, 'evaluateSkill dpop');
  const judge: ApiSkillJudgeEvidence | null = options.judge === undefined
    ? null : normalizeJudgeEvidence(options.judge);
  const interval: ApiSkillEvaluationInterval | null = options.interval === undefined
    ? null : normalizeIntervalEvidence(options.interval);

  const skillDigest = hash(skill);
  const catalogDigest = catalogDigestOf(catalog);
  const run = await runSkillSteps(
    skillDoc, catalogDoc, 'non-prod', proxy, inputs, secrets, credentials, env,
    oauth as OperationTokenSource | undefined, dpop, API_SKILL_ERRORS.EVALUATION_UNAVAILABLE,
  );
  const pass = run.complete;
  const evaluation: ApiSkillEvaluation = {
    schema: API_SKILL_EVALUATION_SCHEMA,
    pass,
    environment: 'non-prod',
    transport: API_SKILL_EVALUATION_TRANSPORT,
    skillDigest,
    catalogDigest,
    error: pass ? null : run.errorCode,
    trace: run.trace,
    outputs: run.outputs,
    digest: '',
  };
  if (judge !== null) evaluation.judge = judge;
  if (interval !== null) evaluation.interval = interval;
  evaluation.digest = evaluationDigestOf(evaluation);
  return deepFreeze(evaluation);
}

/** True only when the evaluation is a Staff Proxy evaluation matching this skill and catalog. */
export function evaluationIsCurrent(evaluation: unknown, skill: unknown, catalog: unknown): boolean {
  if (!isObject(evaluation)) return false;
  if (evaluation.transport !== API_SKILL_EVALUATION_TRANSPORT) return false;
  if (typeof evaluation.digest !== 'string') return false;
  if (evaluation.judge !== undefined && !validJudgeEvidence(evaluation.judge)) return false;
  if (evaluation.interval !== undefined && !validIntervalEvidence(evaluation.interval)) return false;
  if (!Array.isArray(evaluation.trace) || !isObject(evaluation.outputs)) return false;
  if (evaluation.error !== null && evaluation.error !== undefined && typeof evaluation.error !== 'string') return false;
  if (evaluation.skillDigest !== hash(skill)) return false;
  if (evaluation.catalogDigest !== catalogDigestOf(catalog)) return false;
  return evaluation.digest === evaluationDigestOf(evaluation);
}

/**
 * Execute a released skill against `prod` through an injected Staff Proxy
 * client. The change set must verify and still match the current skill and
 * catalog: a release is stale after either digest moves. There is no other
 * egress and no implicit approval — whether a Prod call is allowed is decided
 * by the egress policy's whitelist entries, so an unapproved origin is denied
 * with one audit line and zero connections. Returns a frozen
 * `operon.apiskill.execution/v1` evidence object, separate from the Non-Prod
 * evaluation.
 */
export async function executeReleasedSkill(options: unknown = {}): Promise<ApiSkillExecution> {
  if (!isObject(options)) throw inputError('executeReleasedSkill needs an options object');
  const { skill, catalog, proxy, changeSet } = options;
  const environment = options.environment === undefined ? 'prod' : options.environment;
  if (environment !== 'prod') {
    throw new ReleaseError(API_SKILL_ERRORS.NOT_PROD, 'released skills execute against prod only', {
      environment,
    });
  }
  validateSkill(skill, catalog);
  if (!verifyChangeSetDigest(changeSet)) {
    throw inputError('released execution needs a change set whose digest verifies');
  }
  const verified = changeSet as ApiSkillReleaseChangeSet;
  const skillDigest = hash(skill);
  const catalogDigest = catalogDigestOf(catalog);
  if (verified.skill.digest !== skillDigest || verified.catalogDigest !== catalogDigest) {
    throw new ReleaseError(API_SKILL_ERRORS.RELEASE_STALE,
      'release change set does not match the current skill and catalog', {
        changeSetId: verified.id,
        expectedSkillDigest: verified.skill.digest,
        actualSkillDigest: skillDigest,
        expectedCatalogDigest: verified.catalogDigest,
        actualCatalogDigest: catalogDigest,
      });
  }
  if (!isStaffProxy(proxy)) {
    throw inputError('released execution requires an injected staff-proxy transport');
  }
  const inputs = options.inputs === undefined ? {} : options.inputs;
  if (!isObject(inputs)) throw inputError('executeReleasedSkill inputs must be an object');
  const secrets = options.secrets === undefined ? {} : options.secrets;
  if (!isObject(secrets)) throw inputError('executeReleasedSkill secrets must be an object');
  const credentials = options.credentials === undefined ? {} : options.credentials;
  if (!isObject(credentials)) throw inputError('executeReleasedSkill credentials must be an object');
  const env = options.env === undefined ? {} : options.env;
  if (!isObject(env)) throw inputError('executeReleasedSkill env must be an object');
  const oauth = options.oauth;
  if (oauth !== undefined && (!isObject(oauth) || typeof oauth.token !== 'function')) {
    throw inputError('executeReleasedSkill oauth must be a token source');
  }
  const dpop = options.dpop === undefined
    ? undefined : requireDpopResourceSigner(options.dpop, 'executeReleasedSkill dpop');
  const run = await runSkillSteps(
    skill as SkillDoc, catalog as CatalogDoc, 'prod', proxy, inputs, secrets, credentials, env,
    oauth as OperationTokenSource | undefined, dpop, API_SKILL_ERRORS.EGRESS_TRANSPORT,
  );
  const execution: ApiSkillExecution = {
    schema: API_SKILL_EXECUTION_SCHEMA,
    ok: run.complete,
    environment: 'prod',
    transport: API_SKILL_EVALUATION_TRANSPORT,
    changeSetId: verified.id,
    manifestDigest: verified.manifestDigest,
    skillDigest,
    catalogDigest,
    error: run.complete ? null : run.errorCode,
    trace: run.trace,
    outputs: run.outputs,
    digest: '',
  };
  execution.digest = executionDigestOf(execution);
  return deepFreeze(execution);
}

/**
 * True only when the execution verifies against the current skill, catalog and
 * release change set: schema, environment, transport, bound digests and the
 * recomputed content digest.
 */
export function executionIsCurrent(
  execution: unknown, skill: unknown, catalog: unknown, changeSet: unknown,
): boolean {
  if (!isObject(execution)) return false;
  if (execution.schema !== API_SKILL_EXECUTION_SCHEMA) return false;
  if (execution.environment !== 'prod') return false;
  if (execution.transport !== API_SKILL_EVALUATION_TRANSPORT) return false;
  if (typeof execution.digest !== 'string') return false;
  if (!Array.isArray(execution.trace) || !isObject(execution.outputs)) return false;
  if (execution.error !== undefined && execution.error !== null && typeof execution.error !== 'string') {
    return false;
  }
  if (!verifyChangeSetDigest(changeSet)) return false;
  const verified = changeSet as ApiSkillReleaseChangeSet;
  if (execution.changeSetId !== verified.id || execution.manifestDigest !== verified.manifestDigest) {
    return false;
  }
  if (execution.skillDigest !== hash(skill)) return false;
  if (execution.catalogDigest !== catalogDigestOf(catalog)) return false;
  return execution.digest === executionDigestOf(execution);
}

/** The manifest bytes approved by a reviewer (the change set without envelope fields). */
export function releaseManifest(changeSet: unknown): Record<string, unknown> {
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
    ...(changeSet.judgeDigest !== undefined ? { judgeDigest: changeSet.judgeDigest } : {}),
  });
}

/**
 * True only when the change set's `id` and `manifestDigest` are reproducible
 * from its own fields: any edit after build flips the digest.
 */
export function verifyChangeSetDigest(changeSet: unknown): boolean {
  if (!isObject(changeSet) || changeSet.kind !== 'api-skill-release') return false;
  const manifestDigest = changeSet.manifestDigest;
  if (typeof manifestDigest !== 'string' || manifestDigest === '') return false;
  if (changeSet.id !== `cs_api_${manifestDigest.slice(0, 12)}`) return false;
  return hash(releaseManifest(changeSet)) === manifestDigest;
}

/**
 * Build an `api-skill-release` change set from a current, passing Non-Prod
 * Staff Proxy evaluation. Throws `ReleaseError` with a typed code when the
 * evaluation is missing, not passing, stale, not Non-Prod, or when the
 * catalog has no Prod base URL.
 */
export function buildReleaseChangeSet(options: unknown = {}): ApiSkillReleaseChangeSet {
  if (!isObject(options)) throw inputError('buildReleaseChangeSet needs an options object');
  const { skill, catalog, evaluation, requestedBy, at } = options;
  const note = options.note === undefined ? '' : options.note;
  const rawTenant = options.tenant === undefined ? null : options.tenant;
  let tenant: string | null = null;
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
  const policy = options.policy === undefined ? 'legacy' : options.policy;
  if (policy !== 'legacy' && policy !== 'audited') {
    throw inputError('policy must be legacy or audited');
  }
  validateSkill(skill, catalog);
  const skillDoc = skill as SkillDoc;
  const catalogDoc = catalog as CatalogDoc;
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
  const prodBase = prodBaseOf(catalogDoc);
  if (prodBase === null) {
    throw new ReleaseError(API_SKILL_ERRORS.NOT_PROD, 'catalog has no prod base URL to whitelist');
  }
  if (policy === 'audited') {
    const audit = auditJudgeEvidence(
      evaluation, options.judgeAudit === undefined ? {} : options.judgeAudit,
    );
    if (!audit.ok) {
      throw new ReleaseError(JUDGE_ERRORS.E_JUDGE_AUDIT_FAILED, 'release requires an audited judge', {
        failures: audit.failures,
        checks: audit.checks,
      });
    }
  }
  const judgeEvidence = isObject(evaluation.judge) ? evaluation.judge : null;
  const judgeDigest = judgeEvidence !== null && typeof judgeEvidence.digest === 'string'
    ? judgeEvidence.digest : null;

  const skillDigest = hash(skill);
  const operations = skillDoc.steps.map((step) => ({
    stepId: step.stepId, operationId: step.operationId, method: step.method, path: step.path,
  }));
  const networkWhitelist = networkFootprint(skill, catalog, 'prod');
  const evaluationNetwork = networkFootprint(skill, catalog, 'non-prod');
  const evaluationTrace = evaluation.trace as Array<Record<string, unknown>>;
  const evaluationSummary = {
    digest: evaluation.digest,
    pass: evaluation.pass,
    environment: evaluation.environment,
    transport: evaluation.transport,
    skillDigest: evaluation.skillDigest,
    catalogDigest: evaluation.catalogDigest,
    steps: evaluationTrace.map((entry) => ({
      stepId: entry.stepId,
      operationId: entry.operationId,
      method: entry.method,
      status: entry.status,
      via: entry.via,
    })),
  };
  const manifest = {
    kind: 'api-skill-release' as const,
    skill: {
      name: typeof skillDoc.name === 'string' ? skillDoc.name : '',
      version: typeof skillDoc.version === 'string' ? skillDoc.version : '',
      digest: skillDigest,
      stepCount: skillDoc.steps.length,
      operations,
    },
    catalogDigest: evaluation.catalogDigest as string,
    evaluation: evaluationSummary,
    networkWhitelist,
    evaluationNetwork,
    ...(judgeDigest === null ? {} : { judgeDigest }),
    tenant,
    requestedBy,
    at,
    note,
  };
  const manifestDigest = hash(manifest);
  return deepFreeze({
    schema: API_SKILL_RELEASE_SCHEMA,
    kind: manifest.kind,
    id: `cs_api_${manifestDigest.slice(0, 12)}`,
    manifestDigest,
    skill: manifest.skill,
    catalogDigest: manifest.catalogDigest,
    evaluation: manifest.evaluation,
    networkWhitelist: manifest.networkWhitelist,
    evaluationNetwork: manifest.evaluationNetwork,
    ...(judgeDigest === null ? {} : { judgeDigest }),
    tenant: manifest.tenant,
    requestedBy: manifest.requestedBy,
    at: manifest.at,
    note: manifest.note,
  });
}
