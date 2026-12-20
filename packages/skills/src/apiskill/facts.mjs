// Replicated API-skill facts: content-addressed log entries and a reducer used
// by cluster and federation validation.
//
// Three journal entry kinds carry API-skill state across a Raft group:
//   * ApiSkillEvaluated          `apiskill:eval:<evaluationDigest>`
//   * ApiSkillReleaseRequested   `apiskill:release:<manifestDigest>`
//   * ApiSkillReleaseApproved    `apiskill:release-approved:<manifestDigest>`
// The validator re-checks the payload invariants on every entry so a log can
// never carry a passing evaluation over any transport other than the Staff
// Proxy, a Prod whitelist item without `environment: 'prod' && permanent:
// true`, or a Non-Prod network that overlaps the release whitelist. The reducer
// is idempotent per idemKey and refuses conflicting content or an approval
// that pins a different whitelist digest than the request it references.

import { hash } from '../hash.mjs';
import {
  API_SKILL_ERRORS, ApiSkillError, isObject, deepFreeze,
} from './internal.mjs';

export const API_SKILL_FACT_SCHEMA = 'operon.apiskill.facts/v1';
export const API_SKILL_FACT_KINDS = Object.freeze({
  EVALUATED: 'ApiSkillEvaluated',
  REQUESTED: 'ApiSkillReleaseRequested',
  APPROVED: 'ApiSkillReleaseApproved',
});
const DEFAULT_RUN_ID = 'apiskill';
const DEFAULT_TASK_PATH = 'apiskill/facts';

function invalid(message, details = {}) {
  return new ApiSkillError(API_SKILL_ERRORS.FACT_INVALID, message, details);
}

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string') throw invalid(`${label} must be a string`, { field: label });
  if (value === '') throw invalid(`${label} must be non-empty`, { field: label });
}

function isDigest(value) {
  if (typeof value !== 'string') return false;
  return /^[0-9a-f]{64}$/.test(value);
}

function requireDigest(value, label) {
  if (!isDigest(value)) throw invalid(`${label} must be a sha256 hex digest`, { field: label });
}

function networkKey(item) {
  return `${item.hostKey}|${item.method}|${item.path}`;
}

function requireEndpoint(item, label) {
  requireNonEmptyString(item.host, `${label} host`);
  if (!Number.isInteger(item.port)) throw invalid(`${label} port must be an integer`, { field: label });
  if (item.port < 1 || item.port > 65535) throw invalid(`${label} port is out of range`, { field: label });
  requireNonEmptyString(item.hostKey, `${label} hostKey`);
  requireNonEmptyString(item.method, `${label} method`);
  requireNonEmptyString(item.path, `${label} path`);
  if (!item.path.startsWith('/')) throw invalid(`${label} path must start with /`, { field: label });
}

function requireWhitelistList(list, environment, permanent, label) {
  if (!Array.isArray(list)) throw invalid(`${label} must be an array`, { field: label });
  if (list.length === 0) throw invalid(`${label} must not be empty`, { field: label });
  for (const item of list) {
    if (!isObject(item)) throw invalid(`${label} entries must be objects`, { field: label });
    if (item.environment !== environment) {
      throw invalid(`${label} entries must use environment ${environment}`, { field: label });
    }
    if (item.permanent !== permanent) {
      throw invalid(`${label} entries must use permanent=${permanent}`, { field: label });
    }
    requireEndpoint(item, label);
  }
}

function requireDisjoint(networkWhitelist, evaluationNetwork) {
  const prodKeys = new Set(networkWhitelist.map(networkKey));
  for (const item of evaluationNetwork) {
    if (prodKeys.has(networkKey(item))) {
      throw invalid('evaluationNetwork must not overlap networkWhitelist');
    }
  }
}

function validateSteps(steps, pass) {
  if (!Array.isArray(steps)) throw invalid('steps must be an array');
  for (const step of steps) {
    if (!isObject(step)) throw invalid('steps entries must be objects');
    requireNonEmptyString(step.stepId, 'stepId');
    requireNonEmptyString(step.operationId, 'operationId');
    requireNonEmptyString(step.method, 'method');
    if (typeof step.status !== 'number' && step.status !== null) {
      throw invalid('step status must be a number or null');
    }
    if (step.via !== null && step.via !== 'staff-proxy') {
      throw invalid('step via must be staff-proxy or null');
    }
    if (pass === true && step.via !== 'staff-proxy') {
      throw invalid('a passing evaluation requires every step via staff-proxy');
    }
  }
}

function validateEvaluatedPayload(payload) {
  if (!isObject(payload)) throw invalid('evaluated payload must be an object');
  requireNonEmptyString(payload.changeSetId, 'changeSetId');
  requireDigest(payload.skillDigest, 'skill digest');
  requireDigest(payload.catalogDigest, 'catalog digest');
  requireDigest(payload.evaluationDigest, 'evaluation digest');
  if (typeof payload.pass !== 'boolean') throw invalid('pass must be a boolean');
  if (payload.environment !== 'non-prod') {
    throw invalid('ApiSkillEvaluated requires environment non-prod');
  }
  if (payload.transport !== 'staff-proxy') {
    throw invalid('ApiSkillEvaluated requires transport staff-proxy');
  }
  if (typeof payload.proxyAllowed !== 'boolean') throw invalid('proxyAllowed must be a boolean');
  validateSteps(payload.steps, payload.pass);
}

function validateReleaseChangeSet(changeSet) {
  if (!isObject(changeSet)) throw invalid('changeSet must be an object');
  if (changeSet.kind !== 'api-skill-release') throw invalid('changeSet kind must be api-skill-release');
  requireNonEmptyString(changeSet.id, 'changeSet id');
  requireDigest(changeSet.manifestDigest, 'manifest digest');
  if (!isObject(changeSet.skill)) throw invalid('changeSet skill must be an object');
  requireDigest(changeSet.skill.digest, 'skill digest');
  requireDigest(changeSet.catalogDigest, 'catalog digest');
  if (!isObject(changeSet.evaluation)) throw invalid('changeSet evaluation must be an object');
  requireDigest(changeSet.evaluation.digest, 'evaluation digest');
  requireNonEmptyString(changeSet.requestedBy, 'requestedBy');
  if (changeSet.tenant !== undefined && changeSet.tenant !== null
    && (typeof changeSet.tenant !== 'string' || changeSet.tenant.trim() === '')) {
    throw invalid('changeSet tenant must be a non-empty string or null');
  }
  requireWhitelistList(changeSet.networkWhitelist, 'prod', true, 'networkWhitelist');
  requireWhitelistList(changeSet.evaluationNetwork, 'non-prod', false, 'evaluationNetwork');
  requireDisjoint(changeSet.networkWhitelist, changeSet.evaluationNetwork);
}

function validateRequestedPayload(payload) {
  if (!isObject(payload)) throw invalid('release requested payload must be an object');
  requireNonEmptyString(payload.changeSetId, 'changeSetId');
  requireDigest(payload.manifestDigest, 'manifest digest');
  requireDigest(payload.skillDigest, 'skill digest');
  requireDigest(payload.catalogDigest, 'catalog digest');
  requireDigest(payload.evaluationDigest, 'evaluation digest');
  requireNonEmptyString(payload.requestedBy, 'requestedBy');
  if (payload.tenant !== undefined && payload.tenant !== null
    && (typeof payload.tenant !== 'string' || payload.tenant.trim() === '')) {
    throw invalid('requested tenant must be a non-empty string or null');
  }
  requireWhitelistList(payload.networkWhitelist, 'prod', true, 'networkWhitelist');
  requireWhitelistList(payload.evaluationNetwork, 'non-prod', false, 'evaluationNetwork');
  requireDisjoint(payload.networkWhitelist, payload.evaluationNetwork);
}

function validateApprovedPayload(payload) {
  if (!isObject(payload)) throw invalid('release approved payload must be an object');
  requireNonEmptyString(payload.changeSetId, 'changeSetId');
  requireDigest(payload.manifestDigest, 'manifest digest');
  requireNonEmptyString(payload.approvedBy, 'approvedBy');
  requireDigest(payload.networkWhitelistDigest, 'networkWhitelist digest');
  if (!Number.isInteger(payload.permanentItems)) throw invalid('permanentItems must be an integer');
  if (payload.permanentItems < 1) throw invalid('permanentItems must be positive');
  requireNonEmptyString(payload.appliedAt, 'appliedAt');
}

function factEnvelope(kind, idemKey, payload, runId, taskPath) {
  requireNonEmptyString(runId, 'runId');
  requireNonEmptyString(taskPath, 'taskPath');
  return deepFreeze({ kind, runId, taskPath, idemKey, payload });
}

/** Build an `ApiSkillEvaluated` journal entry from a Staff Proxy evaluation. */
export function evaluatedFact(options = {}) {
  if (!isObject(options)) throw invalid('evaluatedFact needs an options object');
  const { changeSetId, evaluation } = options;
  const proxyAllowed = options.proxyAllowed === undefined ? true : options.proxyAllowed;
  const runId = options.runId === undefined ? DEFAULT_RUN_ID : options.runId;
  const taskPath = options.taskPath === undefined ? DEFAULT_TASK_PATH : options.taskPath;
  if (!isObject(evaluation)) throw invalid('evaluation must be an object');
  if (!Array.isArray(evaluation.trace)) throw invalid('evaluation trace must be an array');
  const steps = evaluation.trace.map((entry) => {
    if (!isObject(entry)) throw invalid('evaluation trace entries must be objects');
    return {
      stepId: entry.stepId,
      operationId: entry.operationId,
      method: entry.method,
      status: entry.status === undefined ? null : entry.status,
      via: entry.via === undefined ? null : entry.via,
    };
  });
  const payload = {
    changeSetId,
    skillDigest: evaluation.skillDigest,
    catalogDigest: evaluation.catalogDigest,
    evaluationDigest: evaluation.digest,
    pass: evaluation.pass,
    environment: evaluation.environment,
    transport: evaluation.transport,
    steps,
    proxyAllowed,
  };
  validateEvaluatedPayload(payload);
  return factEnvelope(API_SKILL_FACT_KINDS.EVALUATED, `apiskill:eval:${payload.evaluationDigest}`, payload, runId, taskPath);
}

/** Build an `ApiSkillReleaseRequested` journal entry from a release change set. */
export function releaseRequestedFact(options = {}) {
  if (!isObject(options)) throw invalid('releaseRequestedFact needs an options object');
  const { changeSet } = options;
  const runId = options.runId === undefined ? DEFAULT_RUN_ID : options.runId;
  const taskPath = options.taskPath === undefined ? DEFAULT_TASK_PATH : options.taskPath;
  validateReleaseChangeSet(changeSet);
  const payload = {
    changeSetId: changeSet.id,
    manifestDigest: changeSet.manifestDigest,
    skillDigest: changeSet.skill.digest,
    catalogDigest: changeSet.catalogDigest,
    evaluationDigest: changeSet.evaluation.digest,
    networkWhitelist: changeSet.networkWhitelist,
    evaluationNetwork: changeSet.evaluationNetwork,
    tenant: changeSet.tenant ?? null,
    requestedBy: changeSet.requestedBy,
  };
  validateRequestedPayload(payload);
  return factEnvelope(
    API_SKILL_FACT_KINDS.REQUESTED,
    `apiskill:release:${payload.manifestDigest}`,
    payload,
    runId,
    taskPath,
  );
}

/** Build an `ApiSkillReleaseApproved` journal entry that pins the whitelist digest. */
export function releaseApprovedFact(options = {}) {
  if (!isObject(options)) throw invalid('releaseApprovedFact needs an options object');
  const { changeSet, approvedBy, appliedAt } = options;
  const runId = options.runId === undefined ? DEFAULT_RUN_ID : options.runId;
  const taskPath = options.taskPath === undefined ? DEFAULT_TASK_PATH : options.taskPath;
  validateReleaseChangeSet(changeSet);
  requireNonEmptyString(approvedBy, 'approvedBy');
  requireNonEmptyString(appliedAt, 'appliedAt');
  const payload = {
    changeSetId: changeSet.id,
    manifestDigest: changeSet.manifestDigest,
    approvedBy,
    networkWhitelistDigest: hash(changeSet.networkWhitelist),
    permanentItems: changeSet.networkWhitelist.length,
    appliedAt,
  };
  validateApprovedPayload(payload);
  return factEnvelope(
    API_SKILL_FACT_KINDS.APPROVED,
    `apiskill:release-approved:${payload.manifestDigest}`,
    payload,
    runId,
    taskPath,
  );
}

/**
 * Validate one journal entry (envelope, payload invariants, content-addressed
 * idemKey). Returns the entry; throws `E_API_SKILL_FACT_INVALID` otherwise.
 */
export function validateApiSkillFact(entry) {
  if (!isObject(entry)) throw invalid('API-skill fact entry must be an object');
  const { kind, payload } = entry;
  if (kind !== API_SKILL_FACT_KINDS.EVALUATED && kind !== API_SKILL_FACT_KINDS.REQUESTED
    && kind !== API_SKILL_FACT_KINDS.APPROVED) {
    throw invalid('unknown API-skill fact kind');
  }
  requireNonEmptyString(entry.runId, 'runId');
  requireNonEmptyString(entry.taskPath, 'taskPath');
  requireNonEmptyString(entry.idemKey, 'idemKey');
  if (kind === API_SKILL_FACT_KINDS.EVALUATED) {
    validateEvaluatedPayload(payload);
    if (entry.idemKey !== `apiskill:eval:${payload.evaluationDigest}`) {
      throw invalid('ApiSkillEvaluated idemKey must be content-addressed by evaluationDigest');
    }
    return entry;
  }
  if (kind === API_SKILL_FACT_KINDS.REQUESTED) {
    validateRequestedPayload(payload);
    if (entry.idemKey !== `apiskill:release:${payload.manifestDigest}`) {
      throw invalid('ApiSkillReleaseRequested idemKey must be content-addressed by manifestDigest');
    }
    return entry;
  }
  validateApprovedPayload(payload);
  if (entry.idemKey !== `apiskill:release-approved:${payload.manifestDigest}`) {
    throw invalid('ApiSkillReleaseApproved idemKey must be content-addressed by manifestDigest');
  }
  return entry;
}

/**
 * Fold validated journal entries into `{ evaluations, releases, approvals,
 * pendingApprovals }`. Duplicate idemKeys with identical content are skipped;
 * identical idemKeys with different content are refused
 * (`E_API_SKILL_FACT_CONFLICT`). Releases are collected before approvals so an
 * approval that arrives before its request in a replicated log still resolves
 * once both entries are present. An approval with no matching request throws
 * `E_API_SKILL_FACT_UNKNOWN_RELEASE`, or is returned in `pendingApprovals` when
 * `options.parkUnknownApprovals` is true. An approval must pin the exact
 * whitelist digest and item count of the request it references.
 */
export function reduceApiSkillFacts(entries, options = {}) {
  if (!Array.isArray(entries)) throw invalid('reduceApiSkillFacts needs an entries array');
  if (!isObject(options)) throw invalid('reduceApiSkillFacts options must be an object');
  const parkUnknownApprovals = options.parkUnknownApprovals === true;
  const evaluations = {};
  const releases = {};
  const approvals = {};
  const pendingApprovals = {};
  const seen = new Map();
  const unique = [];
  for (const entry of entries) {
    validateApiSkillFact(entry);
    const contentDigest = hash(entry.payload);
    if (seen.has(entry.idemKey)) {
      if (seen.get(entry.idemKey) !== contentDigest) {
        throw new ApiSkillError(API_SKILL_ERRORS.FACT_CONFLICT,
          `conflicting payload for idempotency key ${entry.idemKey}`, { idemKey: entry.idemKey });
      }
      continue;
    }
    seen.set(entry.idemKey, contentDigest);
    unique.push(entry);
  }
  for (const entry of unique) {
    if (entry.kind === API_SKILL_FACT_KINDS.EVALUATED) {
      evaluations[entry.payload.evaluationDigest] = entry.payload;
    } else if (entry.kind === API_SKILL_FACT_KINDS.REQUESTED) {
      releases[entry.payload.manifestDigest] = entry.payload;
    }
  }
  for (const entry of unique) {
    if (entry.kind !== API_SKILL_FACT_KINDS.APPROVED) continue;
    const payload = entry.payload;
    const release = releases[payload.manifestDigest];
    if (release === undefined) {
      if (parkUnknownApprovals) {
        pendingApprovals[payload.manifestDigest] = payload;
        continue;
      }
      throw new ApiSkillError(API_SKILL_ERRORS.FACT_UNKNOWN_RELEASE,
        `approval references unknown release ${payload.manifestDigest}`,
        { manifestDigest: payload.manifestDigest });
    }
    if (hash(release.networkWhitelist) !== payload.networkWhitelistDigest) {
      throw new ApiSkillError(API_SKILL_ERRORS.FACT_MISMATCH,
        'approval pins a different network whitelist than the requested release',
        { manifestDigest: payload.manifestDigest });
    }
    if (release.networkWhitelist.length !== payload.permanentItems) {
      throw new ApiSkillError(API_SKILL_ERRORS.FACT_MISMATCH,
        'approval permanentItems does not match the requested whitelist',
        { manifestDigest: payload.manifestDigest });
    }
    approvals[payload.manifestDigest] = payload;
  }
  return deepFreeze({
    schema: API_SKILL_FACT_SCHEMA,
    evaluations,
    releases,
    approvals,
    pendingApprovals,
  });
}

/**
 * Materialize the permanent whitelist of a committed API-skill log into a
 * local store. Only approvals whose release is present in the same log are
 * applied; an approval that still has no change set fails closed with
 * `E_APISKILL_UNKNOWN_CHANGE_SET`. Each call derives the store entries from
 * the log, so replaying a committed log rebuilds the same permissions.
 */
export function materializeApiSkillWhitelist(options = {}) {
  if (!isObject(options)) throw invalid('materializeApiSkillWhitelist needs an options object');
  const { entries, whitelistStore } = options;
  if (!Array.isArray(entries)) throw invalid('materializeApiSkillWhitelist needs an entries array');
  if (!isObject(whitelistStore) || typeof whitelistStore.upsert !== 'function') {
    throw invalid('materializeApiSkillWhitelist needs a whitelist store with upsert');
  }
  const state = reduceApiSkillFacts(entries, { parkUnknownApprovals: true });
  const pending = Object.keys(state.pendingApprovals).sort();
  if (pending.length > 0) {
    throw new ApiSkillError(API_SKILL_ERRORS.UNKNOWN_CHANGE_SET,
      'release approval references an unknown change set', { manifestDigests: pending });
  }
  const digests = Object.keys(state.approvals).sort();
  let applied = 0;
  for (const digest of digests) {
    const release = state.releases[digest];
    const groups = new Map();
    for (const item of release.networkWhitelist) {
      const key = `${item.host}|${item.port}`;
      const group = groups.get(key) ?? { host: item.host, port: item.port, methods: [], notes: [] };
      if (!group.methods.includes(item.method)) group.methods.push(item.method);
      group.notes.push(`${item.method} ${item.path} (${item.operationId})`);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      const entry = {
        host: group.host,
        port: group.port,
        methods: group.methods,
        expiresAt: null,
        grantedBy: `release:${release.changeSetId}`,
        note: group.notes.join(', '),
      };
      if (typeof release.tenant === 'string' && release.tenant !== '') entry.tenant = release.tenant;
      whitelistStore.upsert(entry);
    }
    applied += release.networkWhitelist.length;
  }
  return deepFreeze({
    schema: API_SKILL_FACT_SCHEMA,
    applied,
    releases: digests.length,
    manifestDigests: digests,
  });
}
