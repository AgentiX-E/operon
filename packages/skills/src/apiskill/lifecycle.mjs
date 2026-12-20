// API-skill lifecycle: change-set request, review answer and drift reconcile.
//
// One object owns the sequence a validated evaluation must pass through on its
// way to a permanent Prod whitelist entry: build the change set, open the
// review task pinned to its manifest digest, apply the human decision exactly
// once, and — after the catalog or skill moves — revoke grants that no longer
// match the current footprint and flag the ones that need a fresh review. A
// bare `{ pass }` evaluation cannot enter this path: `buildReleaseChangeSet`
// refuses anything that was not executed through the staff proxy.

import { hash } from '../hash.mjs';
import {
  API_SKILL_ERRORS, ApiSkillError, inputError, isObject, deepFreeze,
} from './internal.mjs';
import { validateSkill } from './validate.mjs';
import {
  buildReleaseChangeSet, networkFootprint, verifyChangeSetDigest,
} from './release.mjs';
import { requestRelease, decideRelease } from './release-review.mjs';

function footprintKey(item) {
  return [item.environment, item.hostKey, item.method, item.path, item.operationId].join('|');
}

function catalogDigestOf(catalog) {
  if (isObject(catalog) && typeof catalog.digest === 'string' && catalog.digest !== '') return catalog.digest;
  return hash(catalog);
}

function requireOptions(options, label) {
  if (!isObject(options)) throw inputError(`${label} needs an options object`);
}

/**
 * Compare a verified release change set with the current skill and catalog.
 * Returns the Prod footprint items that are new (`added`, requiring a fresh
 * review), no longer needed (`removed`, whose grants are stale) and unchanged
 * (`retained`), plus whether the catalog or skill digest moved.
 */
export function catalogGrantImpact(options = {}) {
  requireOptions(options, 'catalogGrantImpact');
  const { changeSet, skill, catalog } = options;
  if (!verifyChangeSetDigest(changeSet)) {
    throw inputError('catalogGrantImpact needs a change set whose digest verifies');
  }
  validateSkill(skill, catalog);
  const current = networkFootprint(skill, catalog, 'prod');
  const currentByKey = new Map(current.map((item) => [footprintKey(item), item]));
  const reviewedKeys = new Set(changeSet.networkWhitelist.map((item) => footprintKey(item)));
  const added = current.filter((item) => !reviewedKeys.has(footprintKey(item)));
  const removed = changeSet.networkWhitelist.filter((item) => !currentByKey.has(footprintKey(item)));
  const retained = current.filter((item) => reviewedKeys.has(footprintKey(item)));
  const catalogChanged = changeSet.catalogDigest !== catalogDigestOf(catalog);
  const skillChanged = changeSet.skill.digest !== hash(skill);
  return deepFreeze({
    catalogChanged,
    skillChanged,
    added,
    removed,
    retained,
    requiresReview: catalogChanged || skillChanged || added.length > 0,
  });
}

function revokeItems(store, removed, tenant) {
  const groups = new Map();
  for (const item of removed) {
    const key = `${item.host}|${item.port}`;
    const group = groups.get(key) ?? { host: item.host, port: item.port, methods: new Set() };
    group.methods.add(item.method);
    groups.set(key, group);
  }
  let revoked = 0;
  for (const group of groups.values()) {
    const selector = { host: group.host, port: group.port, methods: [...group.methods].sort() };
    if (tenant !== null) selector.tenant = tenant;
    store.revoke(selector);
    revoked += group.methods.size;
  }
  return revoked;
}

/**
 * Create the coordinated lifecycle over a release task hub and a whitelist
 * store. Options: `hub` (`createReleaseHub` or any compatible `open`/`answer`/
 * `get` task hub) and `whitelistStore` (`upsert` and `revoke`).
 */
export function createApiSkillLifecycle(options = {}) {
  requireOptions(options, 'createApiSkillLifecycle');
  const { hub, whitelistStore } = options;
  if (!isObject(hub) || typeof hub.open !== 'function' || typeof hub.answer !== 'function'
    || typeof hub.get !== 'function') {
    throw inputError('createApiSkillLifecycle needs a task hub with open, answer and get');
  }
  if (!isObject(whitelistStore) || typeof whitelistStore.upsert !== 'function'
    || typeof whitelistStore.revoke !== 'function') {
    throw inputError('createApiSkillLifecycle needs a whitelist store with upsert and revoke');
  }
  const records = new Map();
  const byTask = new Map();

  function request(requestOptions = {}) {
    requireOptions(requestOptions, 'request');
    const changeSet = buildReleaseChangeSet(requestOptions);
    const task = requestRelease({ hub, changeSet });
    const existing = records.get(changeSet.manifestDigest);
    if (existing === undefined) {
      const record = {
        changeSet,
        taskId: task.taskId,
        status: 'open',
        applied: 0,
      };
      records.set(changeSet.manifestDigest, record);
      byTask.set(task.taskId, changeSet.manifestDigest);
    }
    return deepFreeze({ changeSet, task });
  }

  function answer(answerOptions = {}) {
    requireOptions(answerOptions, 'answer');
    const { taskId } = answerOptions;
    if (typeof taskId !== 'string' || taskId === '') throw inputError('answer needs a taskId');
    const manifestDigest = byTask.get(taskId);
    if (manifestDigest === undefined) {
      throw new ApiSkillError(API_SKILL_ERRORS.REVIEW_UNKNOWN, 'no release task belongs to this lifecycle', { taskId });
    }
    const record = records.get(manifestDigest);
    const outcome = decideRelease({
      hub, taskId, answer: answerOptions.answer, whitelistStore,
    });
    if (outcome.ok !== true) return deepFreeze(outcome);
    if (outcome.pending === true || outcome.duplicate === true) return deepFreeze(outcome);
    if (outcome.verdict === 'approve') {
      record.status = 'approved';
      record.applied = outcome.applied;
    } else {
      record.status = 'rejected';
    }
    return deepFreeze(outcome);
  }

  function get(manifestDigest) {
    if (typeof manifestDigest !== 'string' || manifestDigest === '') {
      throw inputError('get needs a manifest digest');
    }
    const record = records.get(manifestDigest);
    return record === undefined ? null : deepFreeze(structuredClone(record));
  }

  function reconcile(reconcileOptions = {}) {
    requireOptions(reconcileOptions, 'reconcile');
    const { skill, catalog } = reconcileOptions;
    const details = [];
    let reviewed = 0;
    let revoked = 0;
    let requiresReview = false;
    for (const record of records.values()) {
      if (record.status !== 'approved') continue;
      reviewed += 1;
      const impact = catalogGrantImpact({ changeSet: record.changeSet, skill, catalog });
      const tenant = record.changeSet.tenant ?? null;
      const revokedCount = revokeItems(whitelistStore, impact.removed, tenant);
      revoked += revokedCount;
      const needsReview = impact.requiresReview || revokedCount > 0;
      if (needsReview) {
        record.status = 're-review-required';
        requiresReview = true;
      }
      details.push({
        manifestDigest: record.changeSet.manifestDigest,
        catalogChanged: impact.catalogChanged,
        skillChanged: impact.skillChanged,
        added: impact.added.length,
        removed: impact.removed.length,
        revoked: revokedCount,
        requiresReview: needsReview,
      });
    }
    return deepFreeze({
      reviewed,
      revoked,
      requiresReview,
      items: details,
    });
  }

  return Object.freeze({
    request,
    answer,
    get,
    reconcile,
  });
}
