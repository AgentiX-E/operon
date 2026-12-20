// Human release approval for API-skill change sets.
//
// A release task is bound to the manifest digest the reviewer was shown: the
// prompt carries the pending permanent whitelist, the binding pins the change
// set, and only a fresh `approve` at the task's current revision materializes
// method-scoped whitelist entries. A wrong revision is a protocol conflict
// that leaves the task open and applies nothing; a replay of the accepted
// answer folds to `applied: 0`; a rejection applies nothing.

import { hash } from '../hash.mjs';
import {
  API_SKILL_ERRORS, inputError, isObject, deepFreeze,
} from './internal.mjs';
import { ReleaseError, verifyChangeSetDigest } from './release.mjs';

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
export function createReleaseHub() {
  const tasks = new Map();
  return {
    open(task) {
      if (!isObject(task) || typeof task.subjectDigest !== 'string' || task.subjectDigest === '') {
        throw inputError('release task needs a subjectDigest');
      }
      for (const [taskId, existing] of tasks) {
        if (existing.subjectDigest === task.subjectDigest) return taskId;
      }
      const taskId = `rel_${hash(task).slice(0, 12)}`;
      tasks.set(taskId, { ...structuredClone(task), taskId, status: 'open', result: null });
      return taskId;
    },
    answer(taskId, answer) {
      const task = tasks.get(taskId);
      if (task === undefined) return { ok: false, code: API_SKILL_ERRORS.REVIEW_UNKNOWN };
      if (!isObject(answer)) return { ok: false, code: API_SKILL_ERRORS.REVIEW_DECISION };
      if (answer.revision !== task.revision) return { ok: false, code: API_SKILL_ERRORS.REVIEW_CONFLICT };
      const normalized = normalizeAnswer(answer);
      if (task.status === 'resolved') {
        if (answerDigest(task.result.answer) === answerDigest(normalized)) {
          return { ok: true, duplicate: true, verdict: task.result.verdict };
        }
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
      task.status = 'resolved';
      task.result = { answer: normalized, verdict: normalized.verdict, by: normalized.by, reason: normalized.reason };
      return { ok: true, duplicate: false, verdict: normalized.verdict };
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
  const { hub, changeSet } = options;
  if (!isObject(hub) || typeof hub.open !== 'function' || typeof hub.get !== 'function') {
    throw inputError('requestRelease needs a release hub');
  }
  if (!verifyChangeSetDigest(changeSet)) {
    throw inputError('release change set digest does not verify');
  }
  const task = {
    kind: API_SKILL_RELEASE_TASK_KIND,
    subjectDigest: changeSet.manifestDigest,
    binding: {
      changeSetId: changeSet.id,
      skillDigest: changeSet.skill.digest,
      catalogDigest: changeSet.catalogDigest,
      evaluationDigest: changeSet.evaluation.digest,
      networkWhitelist: changeSet.networkWhitelist,
      evaluationNetwork: changeSet.evaluationNetwork,
    },
    prompt: {
      task: changeSet.skill.operations,
      evaluation: changeSet.evaluation,
      pendingPermanentWhitelist: changeSet.networkWhitelist.map((item) => ({
        host: item.host, port: item.port, method: item.method, path: item.path, operationId: item.operationId,
      })),
    },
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
    return { applied: 0, ok: true, duplicate: true, verdict: outcome.verdict };
  }
  if (outcome.verdict !== 'approve') {
    return { applied: 0, ok: true, duplicate: false, verdict: outcome.verdict };
  }
  const task = hub.get(taskId);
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
    whitelistStore.upsert({
      host: group.host,
      port: group.port,
      methods: group.methods,
      expiresAt: null,
      grantedBy: `release:${task.binding.changeSetId}`,
      note: group.notes.join(', '),
    });
  }
  return { applied: items.length, ok: true, duplicate: false, verdict: 'approve' };
}
