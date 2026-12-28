// API-skill lifecycle: change-set request, review answer and drift reconcile.
//
// One object owns the sequence a validated evaluation must pass through on its
// way to a permanent Prod whitelist entry: build the change set, open the
// review task pinned to its manifest digest, apply the human decision exactly
// once, and — after the catalog or skill moves — revoke grants that no longer
// match the current footprint and flag the ones that need a fresh review. A
// bare `{ pass }` evaluation cannot enter this path: `buildReleaseChangeSet`
// refuses anything that was not executed through the staff proxy.

import { hash } from '../hash.js';
import {
  API_SKILL_ERRORS, ApiSkillError, inputError, isObject, deepFreeze,
} from './internal.js';
import { validateSkill } from './validate.js';
import {
  buildReleaseChangeSet, networkFootprint, verifyChangeSetDigest,
} from './release.js';
import { requestRelease, decideRelease } from './release-review.js';
import type {
  ApiSkillLifecycle, ApiSkillLifecycleRecord, ApiSkillReleaseChangeSet,
  ApiSkillReleaseTask, CatalogGrantImpact, NetworkWhitelistItem, ReleaseTaskHub,
} from '../types.js';

type RevokeSelector = {
  host: string;
  port: number;
  methods: string[];
  tenant?: string | undefined;
};

type WhitelistStore = Record<string, unknown> & {
  upsert(entry: unknown): unknown;
  revoke(selector: RevokeSelector): unknown;
};

type LifecycleHub = Record<string, unknown> & ReleaseTaskHub;

type ReleaseDecisionOutcome = {
  ok: boolean;
  applied: number;
  duplicate?: boolean;
  pending?: boolean;
  verdict?: string;
  code?: string;
  [key: string]: unknown;
};

function footprintKey(item: NetworkWhitelistItem): string {
  return [item.environment, item.hostKey, item.method, item.path, item.operationId].join('|');
}

function catalogDigestOf(catalog: unknown): string {
  if (isObject(catalog) && typeof catalog.digest === 'string' && catalog.digest !== '') return catalog.digest;
  return hash(catalog);
}

function requireOptions(options: unknown, label: string): asserts options is Record<string, unknown> {
  if (!isObject(options)) throw inputError(`${label} needs an options object`);
}

/**
 * Compare a verified release change set with the current skill and catalog.
 * Returns the Prod footprint items that are new (`added`, requiring a fresh
 * review), no longer needed (`removed`, whose grants are stale) and unchanged
 * (`retained`), plus whether the catalog or skill digest moved.
 */
export function catalogGrantImpact(options: unknown = {}): CatalogGrantImpact {
  requireOptions(options, 'catalogGrantImpact');
  const { changeSet, skill, catalog } = options;
  if (!verifyChangeSetDigest(changeSet)) {
    throw inputError('catalogGrantImpact needs a change set whose digest verifies');
  }
  validateSkill(skill, catalog);
  const reviewed = changeSet as ApiSkillReleaseChangeSet;
  const current: NetworkWhitelistItem[] = networkFootprint(skill, catalog, 'prod') as NetworkWhitelistItem[];
  const currentByKey = new Map<string, NetworkWhitelistItem>(
    current.map((item): [string, NetworkWhitelistItem] => [footprintKey(item), item]),
  );
  const reviewedKeys = new Set<string>(reviewed.networkWhitelist.map((item) => footprintKey(item)));
  const added = current.filter((item) => !reviewedKeys.has(footprintKey(item)));
  const removed = reviewed.networkWhitelist.filter((item) => !currentByKey.has(footprintKey(item)));
  const retained = current.filter((item) => reviewedKeys.has(footprintKey(item)));
  const catalogChanged = reviewed.catalogDigest !== catalogDigestOf(catalog);
  const skillChanged = reviewed.skill.digest !== hash(skill);
  return deepFreeze({
    catalogChanged,
    skillChanged,
    added,
    removed,
    retained,
    requiresReview: catalogChanged || skillChanged || added.length > 0,
  });
}

function revokeItems(store: WhitelistStore, removed: readonly NetworkWhitelistItem[], tenant: string | null): number {
  const groups = new Map<string, { host: string; port: number; methods: Set<string> }>();
  for (const item of removed) {
    const key = `${item.host}|${item.port}`;
    const group = groups.get(key) ?? { host: item.host, port: item.port, methods: new Set<string>() };
    group.methods.add(item.method);
    groups.set(key, group);
  }
  let revoked = 0;
  for (const group of groups.values()) {
    const selector: RevokeSelector = { host: group.host, port: group.port, methods: [...group.methods].sort() };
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
export function createApiSkillLifecycle(options: unknown = {}): ApiSkillLifecycle {
  requireOptions(options, 'createApiSkillLifecycle');
  const { hub: hubValue, whitelistStore: storeValue } = options;
  if (!isObject(hubValue) || typeof hubValue.open !== 'function' || typeof hubValue.answer !== 'function'
    || typeof hubValue.get !== 'function') {
    throw inputError('createApiSkillLifecycle needs a task hub with open, answer and get');
  }
  if (!isObject(storeValue) || typeof storeValue.upsert !== 'function'
    || typeof storeValue.revoke !== 'function') {
    throw inputError('createApiSkillLifecycle needs a whitelist store with upsert and revoke');
  }
  const hub = hubValue as LifecycleHub;
  const whitelistStore = storeValue as WhitelistStore;
  const records = new Map<string, ApiSkillLifecycleRecord>();
  const byTask = new Map<string, string>();

  function request(requestOptions: unknown = {}): { changeSet: ApiSkillReleaseChangeSet; task: ApiSkillReleaseTask } {
    requireOptions(requestOptions, 'request');
    const changeSet = buildReleaseChangeSet(requestOptions) as ApiSkillReleaseChangeSet;
    const task = requestRelease({ hub, changeSet }) as ApiSkillReleaseTask;
    const existing = records.get(changeSet.manifestDigest);
    if (existing === undefined) {
      const record: ApiSkillLifecycleRecord = {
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

  function answer(answerOptions: unknown = {}): Record<string, unknown> {
    requireOptions(answerOptions, 'answer');
    const { taskId, answer: rawAnswer } = answerOptions;
    if (typeof taskId !== 'string' || taskId === '') throw inputError('answer needs a taskId');
    const manifestDigest = byTask.get(taskId);
    if (manifestDigest === undefined) {
      throw new ApiSkillError(API_SKILL_ERRORS.REVIEW_UNKNOWN, 'no release task belongs to this lifecycle', { taskId });
    }
    const record = records.get(manifestDigest);
    const outcome = decideRelease({
      hub, taskId, answer: rawAnswer, whitelistStore,
    }) as ReleaseDecisionOutcome;
    if (outcome.ok !== true) return deepFreeze(outcome);
    if (outcome.pending === true || outcome.duplicate === true) return deepFreeze(outcome);
    if (outcome.verdict === 'approve') {
      record!.status = 'approved';
      record!.applied = outcome.applied;
    } else {
      record!.status = 'rejected';
    }
    return deepFreeze(outcome);
  }

  function get(manifestDigest: unknown): ApiSkillLifecycleRecord | null {
    if (typeof manifestDigest !== 'string' || manifestDigest === '') {
      throw inputError('get needs a manifest digest');
    }
    const record = records.get(manifestDigest);
    return record === undefined ? null : deepFreeze(structuredClone(record));
  }

  function reconcile(reconcileOptions: unknown = {}): {
    reviewed: number;
    revoked: number;
    requiresReview: boolean;
    items: Array<Record<string, unknown>>;
  } {
    requireOptions(reconcileOptions, 'reconcile');
    const { skill, catalog } = reconcileOptions;
    const details: Array<Record<string, unknown>> = [];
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
