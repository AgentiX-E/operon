// Human release approval for API-skill change sets.
//
// A release task is bound to the manifest digest the reviewer was shown: the
// prompt carries the pending permanent whitelist, the binding pins the change
// set, and only a fresh `approve` at the task's current revision materializes
// method-scoped whitelist entries. A wrong revision is a protocol conflict
// that leaves the task open and applies nothing; a replay of the accepted
// answer folds to `applied: 0`; a rejection applies nothing.

import { ACCESS_DISCLOSURE_ERRORS, ACCESS_ERRORS } from '@agentix-e/operon-specs';
import { hash } from '../hash.mjs';
import {
  API_SKILL_ERRORS, inputError, isObject, deepFreeze,
} from './internal.mjs';
import { ReleaseError, verifyChangeSetDigest } from './release.mjs';
import {
  ACCESS_RELEASE_PURPOSE, AccessDisclosureError, assertAccessDisclosure,
  normalizeAccessMapping, validateDisclosureAnnotations,
} from './access-disclosure.mjs';

export const API_SKILL_RELEASE_TASK_KIND = 'api-skill-release';

function answerDigest(answer) {
  return hash(answer);
}

function normalizeAnswer(answer) {
  return {
    revision: answer.revision,
    verdict: typeof answer.verdict === 'string' ? answer.verdict : '',
    by: typeof answer.by === 'string' ? answer.by : '',
    reason: typeof answer.reason === 'string' ? answer.reason : '',
  };
}

/**
 * In-memory release task hub. Tasks are idempotent by `subjectDigest`: opening
 * the same manifest twice returns the same task id, so a retried request does
 * not fork the review. The interface (`open`, `answer`, `get`) is the only
 * coupling point; any durable hub with the same three methods can be injected.
 */
export function createReleaseHub(options = {}) {
  if (!isObject(options)) throw inputError('createReleaseHub needs an options object');
  const quorum = options.quorum === undefined ? 1 : options.quorum;
  if (!Number.isInteger(quorum) || quorum < 1) throw inputError('quorum must be a positive integer');
  const requireAccess = options.requireAccess === undefined ? false : options.requireAccess;
  if (typeof requireAccess !== 'boolean') throw inputError('requireAccess must be a boolean');
  const tasks = new Map();
  const accessGap = (task) => {
    const bound = isObject(task.binding) && task.binding.purpose === ACCESS_RELEASE_PURPOSE;
    if (!requireAccess && !bound) return null;
    if (!isObject(task.binding) || typeof task.binding.mappingDigest !== 'string'
      || task.binding.mappingDigest === '') {
      return { code: ACCESS_ERRORS.MAPPING_REQUIRED, message: 'release requires a recorded access mapping answer' };
    }
    const disclosure = isObject(task.prompt) ? task.prompt.disclosure : undefined;
    if (disclosure === undefined || task.binding.disclosureDigest !== disclosure.digest) {
      return { code: ACCESS_DISCLOSURE_ERRORS.MISSING, message: 'release requires a matching attached disclosure' };
    }
    return null;
  };
  const matchesRecorded = (task, normalized) => task.result.approvals.some((entry) =>
    entry.by === normalized.by && answerDigest(entry.answer) === answerDigest(normalized));
  return {
    quorum,
    open(task) {
      if (!isObject(task) || typeof task.subjectDigest !== 'string' || task.subjectDigest === '') {
        throw inputError('release task needs a subjectDigest');
      }
      for (const [taskId, existing] of tasks) {
        if (existing.subjectDigest === task.subjectDigest) return taskId;
      }
      const taskId = `rel_${hash(task).slice(0, 12)}`;
      const stored = {
        ...structuredClone(task),
        taskId,
        status: 'open',
        result: null,
        approvalsRequired: quorum,
        approvals: [],
      };
      if (isObject(stored.binding)) stored.binding = { ...stored.binding, approvalQuorum: quorum };
      tasks.set(taskId, stored);
      return taskId;
    },
    answer(taskId, answer) {
      const task = tasks.get(taskId);
      if (task === undefined) return { ok: false, code: API_SKILL_ERRORS.REVIEW_UNKNOWN };
      if (!isObject(answer)) return { ok: false, code: API_SKILL_ERRORS.REVIEW_DECISION };
      if (answer.revision !== task.revision) return { ok: false, code: API_SKILL_ERRORS.REVIEW_CONFLICT };
      const normalized = normalizeAnswer(answer);
      const disclosure = isObject(task.prompt) ? task.prompt.disclosure : undefined;
      if (disclosure !== undefined) {
        const validated = validateDisclosureAnnotations(disclosure,
          answer.annotations === undefined ? [] : answer.annotations);
        if (validated.ok !== true) return { ok: false, code: validated.code };
        normalized.annotations = validated.annotations;
      }
      if (task.status === 'resolved') {
        if (matchesRecorded(task, normalized)) return { ok: true, duplicate: true, verdict: task.result.verdict };
        return { ok: false, code: API_SKILL_ERRORS.REVIEW_CLOSED };
      }
      const schema = task.decisionSchema;
      if (!schema.allowed.includes(normalized.verdict)) {
        return { ok: false, code: API_SKILL_ERRORS.REVIEW_DECISION };
      }
      if (normalized.by === '') return { ok: false, code: API_SKILL_ERRORS.REVIEW_DECISION };
      if (schema.reasonRequiredFor.includes(normalized.verdict) && normalized.reason === '') {
        return { ok: false, code: API_SKILL_ERRORS.REVIEW_DECISION };
      }
      if (normalized.verdict === 'approve') {
        const gap = accessGap(task);
        if (gap !== null) return { ok: false, code: gap.code, message: gap.message };
      }
      if (quorum === 1) {
        const record = {
          answer: normalized, verdict: normalized.verdict, by: normalized.by, reason: normalized.reason,
          ...(normalized.annotations === undefined ? {} : { annotations: normalized.annotations }),
        };
        task.status = 'resolved';
        task.approvals = [record];
        task.result = { ...record, approvals: [record] };
        return { ok: true, duplicate: false, verdict: normalized.verdict };
      }
      const prior = task.approvals.find((entry) => entry.by === normalized.by);
      if (prior !== undefined) {
        if (answerDigest(prior.answer) === answerDigest(normalized)) {
          return {
            ok: true, duplicate: true, pending: true, verdict: prior.verdict,
            approvals: task.approvals.length, required: quorum,
          };
        }
        return { ok: false, code: API_SKILL_ERRORS.REVIEW_CONFLICT };
      }
      const record = {
        answer: normalized, verdict: normalized.verdict, by: normalized.by, reason: normalized.reason,
        ...(normalized.annotations === undefined ? {} : { annotations: normalized.annotations }),
      };
      task.approvals.push(record);
      if (normalized.verdict === 'approve' && task.approvals.length < quorum) {
        return {
          ok: true, duplicate: false, pending: true, verdict: 'approve',
          approvals: task.approvals.length, required: quorum,
        };
      }
      task.status = 'resolved';
      task.result = {
        answer: normalized,
        verdict: normalized.verdict,
        by: normalized.by,
        reason: normalized.reason,
        approvals: task.approvals.map((entry) => ({ ...entry })),
      };
      return {
        ok: true, duplicate: false, verdict: normalized.verdict,
        approvals: task.approvals.length, required: quorum,
      };
    },
    get(taskId) {
      const task = tasks.get(taskId);
      return task === undefined ? null : deepFreeze(structuredClone(task));
    },
  };
}

/**
 * Open a `release` HITL task for a verified change set. The task's
 * `subjectDigest` is the manifest digest and its binding pins the exact
 * Prod whitelist and Non-Prod evaluation network the reviewer saw.
 */
export function requestRelease(options = {}) {
  if (!isObject(options)) throw inputError('requestRelease needs an options object');
  const { hub, changeSet, mapping, disclosure } = options;
  if (!isObject(hub) || typeof hub.open !== 'function' || typeof hub.get !== 'function') {
    throw inputError('requestRelease needs a release hub');
  }
  if (!verifyChangeSetDigest(changeSet)) {
    throw inputError('release change set digest does not verify');
  }
  let access = null;
  if (mapping !== undefined || disclosure !== undefined) {
    const normalizedMapping = normalizeAccessMapping(mapping);
    if (disclosure === undefined) {
      throw new AccessDisclosureError(ACCESS_DISCLOSURE_ERRORS.MISSING,
        'an access-bound release requires a disclosure');
    }
    assertAccessDisclosure(disclosure);
    access = {
      mappingDigest: normalizedMapping.mappingDigest,
      disclosureDigest: disclosure.digest,
      disclosure,
    };
  }
  const binding = {
    changeSetId: changeSet.id,
    skillDigest: changeSet.skill.digest,
    catalogDigest: changeSet.catalogDigest,
    evaluationDigest: changeSet.evaluation.digest,
    networkWhitelist: changeSet.networkWhitelist,
    evaluationNetwork: changeSet.evaluationNetwork,
    tenant: changeSet.tenant ?? null,
  };
  const prompt = {
    task: changeSet.skill.operations,
    evaluation: changeSet.evaluation,
    pendingPermanentWhitelist: changeSet.networkWhitelist.map((item) => ({
      host: item.host, port: item.port, method: item.method, path: item.path, operationId: item.operationId,
    })),
  };
  if (access !== null) {
    binding.purpose = ACCESS_RELEASE_PURPOSE;
    binding.mappingDigest = access.mappingDigest;
    binding.disclosureDigest = access.disclosureDigest;
    prompt.disclosure = access.disclosure;
  }
  const task = {
    kind: API_SKILL_RELEASE_TASK_KIND,
    subjectDigest: changeSet.manifestDigest,
    binding,
    prompt,
    revision: 1,
    decisionSchema: {
      allowed: ['approve', 'reject'],
      reasonRequiredFor: ['reject'],
      approvalVerdicts: ['approve'],
    },
  };
  return hub.get(hub.open(task));
}

/**
 * Apply a human decision to a release task. Only a fresh `approve` at the
 * task's current revision writes the whitelist, grouped by `host|port` with
 * one method-scoped entry per origin. A wrong revision or a replay applies
 * zero entries and leaves any standing grant untouched.
 */
export function decideRelease(options = {}) {
  if (!isObject(options)) throw inputError('decideRelease needs an options object');
  const { hub, taskId, answer, whitelistStore } = options;
  if (!isObject(hub) || typeof hub.answer !== 'function' || typeof hub.get !== 'function') {
    throw inputError('decideRelease needs a release hub');
  }
  if (!isObject(whitelistStore) || typeof whitelistStore.upsert !== 'function') {
    throw inputError('decideRelease needs a whitelist store');
  }
  const outcome = hub.answer(taskId, answer);
  if (!outcome.ok) return { applied: 0, ok: false, code: outcome.code };
  if (outcome.duplicate === true) {
    const result = { applied: 0, ok: true, duplicate: true, verdict: outcome.verdict };
    if (outcome.pending === true) {
      result.pending = true;
      result.approvals = outcome.approvals;
      result.required = outcome.required;
    }
    return result;
  }
  if (outcome.pending === true) {
    return {
      applied: 0, ok: true, duplicate: false, pending: true, verdict: outcome.verdict,
      approvals: outcome.approvals, required: outcome.required,
    };
  }
  if (outcome.verdict !== 'approve') {
    return { applied: 0, ok: true, duplicate: false, verdict: outcome.verdict };
  }
  const task = hub.get(taskId);
  const tenant = task.binding.tenant ?? null;
  if (tenant !== null && (typeof tenant !== 'string' || tenant.trim() === '')) {
    throw inputError('binding tenant must be a non-empty string');
  }
  const tenantKey = tenant === null ? null : tenant.trim();
  const items = task.binding.networkWhitelist;
  for (const item of items) {
    if (item.environment !== 'prod' || item.permanent !== true) {
      throw new ReleaseError(API_SKILL_ERRORS.NOT_PROD,
        'approval may only materialize permanent prod whitelist items');
    }
  }
  const origins = new Map();
  for (const item of items) {
    const key = `${item.host}|${item.port}`;
    const group = origins.get(key) ?? { host: item.host, port: item.port, methods: [], notes: [] };
    if (!group.methods.includes(item.method)) group.methods.push(item.method);
    group.notes.push(`${item.method} ${item.path} (${item.operationId})`);
    origins.set(key, group);
  }
  for (const group of origins.values()) {
    const entry = {
      host: group.host,
      port: group.port,
      methods: group.methods,
      expiresAt: null,
      grantedBy: `release:${task.binding.changeSetId}`,
      note: group.notes.join(', '),
    };
    if (tenantKey !== null) entry.tenant = tenantKey;
    whitelistStore.upsert(entry);
  }
  return { applied: items.length, ok: true, duplicate: false, verdict: 'approve' };
}
