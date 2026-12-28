import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_SKILL_ERRORS, ingestApiSkill, evaluateSkill, composeSkill,
  createReleaseHub, createApiSkillLifecycle, catalogGrantImpact,
  verifyChangeSetDigest, buildReleaseChangeSet,
  evaluatedFact, releaseRequestedFact, releaseApprovedFact,
  materializeApiSkillWhitelist,
} from '../../dist/skills/index.js';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createMemoryWhitelistStore } = __sandbox;

type StoredEntry = Record<string, unknown> & {
  host?: string; port?: number; methods?: string[]; tenant?: string;
};
const entriesOf = (store: { read(): { entries: unknown[] } }): StoredEntry[] => store.read().entries as StoredEntry[];
const asRecord = (value: unknown): Record<string, unknown> => value as Record<string, unknown>;
const isCode = (code: string) => (err: unknown) => (err as { code?: unknown }).code === code;

const ORDER_SPEC = {
  openapi: '3.0.3',
  info: { title: 'Orders API' },
  servers: [{ url: 'https://sandbox.api.example.com', description: 'sandbox' }],
  paths: {
    '/orders': {
      post: {
        operationId: 'createOrder',
        summary: 'Create an order',
        requestBody: {
          content: {
            'application/json': {
              schema: { type: 'object', required: ['item'], properties: { item: { type: 'string' } } },
              example: { item: 'widget' },
            },
          },
        },
        responses: { 201: { description: 'created', content: { 'application/json': { example: { id: 'ord-1' } } } } },
      },
    },
    '/orders/{orderId}/pay': {
      post: {
        operationId: 'payOrder',
        summary: 'Pay an order',
        parameters: [{ name: 'orderId', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { content: { 'application/json': { example: { amount: 5 } } } },
        responses: { 200: { description: 'paid', content: { 'application/json': { example: { id: 'pay-1' } } } } },
      },
    },
  },
};

const CATALOG = ingestApiSkill({ openapi: [ORDER_SPEC], overrides: { prod: 'https://api.example.com/' } });
const SKILL = composeSkill({
  catalog: CATALOG,
  task: 'create an order and then pay the order',
  inputs: { item: { type: 'string' }, amount: { type: 'string' } },
});

const PROXY = {
  transport: 'staff-proxy',
  invoke: async (request: { stepId: string }) => ({
    status: request.stepId === 'create-order' ? 201 : 200,
    body: request.stepId === 'create-order' ? { id: 'ord-1' } : { id: 'pay-1' },
    via: 'staff-proxy',
    exchangeId: `ex_${request.stepId}`,
  }),
};

type RequestOfOptions = {
  lifecycle?: ReturnType<typeof createApiSkillLifecycle>;
  extra?: Record<string, unknown>;
  skill?: unknown;
  catalog?: unknown;
};
async function requestOf({ lifecycle, extra = {}, skill = SKILL, catalog = CATALOG }: RequestOfOptions = {}) {
  const evaluation = await evaluateSkill({
    skill, catalog, inputs: { item: 'widget', amount: '5' }, proxy: PROXY,
  });
  assert.equal(evaluation.pass, true);
  return lifecycle!.request({
    skill,
    catalog,
    evaluation,
    requestedBy: 'alice',
    at: '2026-12-20T10:00:00Z',
    ...extra,
  });
}

test('LIFECYCLE_validation rejects bad option shapes and missing capabilities', () => {
  for (const value of [null, [], 'x']) {
    assert.throws(() => createApiSkillLifecycle(value), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => createApiSkillLifecycle({ hub: null, whitelistStore: createMemoryWhitelistStore() }),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createApiSkillLifecycle({
    hub: { open() {}, answer() {} }, whitelistStore: createMemoryWhitelistStore(),
  }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createApiSkillLifecycle({ hub: createReleaseHub(), whitelistStore: null }),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createApiSkillLifecycle({ hub: createReleaseHub(), whitelistStore: { upsert() {} } }),
    isCode(API_SKILL_ERRORS.INPUT));

  const lifecycle = createApiSkillLifecycle({
    hub: createReleaseHub(), whitelistStore: createMemoryWhitelistStore(),
  });
  for (const value of [null, []]) {
    assert.throws(() => lifecycle.request(value), isCode(API_SKILL_ERRORS.INPUT));
    assert.throws(() => lifecycle.answer(value as unknown as Parameters<typeof lifecycle.answer>[0]), isCode(API_SKILL_ERRORS.INPUT));
    assert.throws(() => lifecycle.reconcile(value as unknown as Parameters<typeof lifecycle.reconcile>[0]), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => lifecycle.answer({ taskId: '' } as unknown as Parameters<typeof lifecycle.answer>[0]), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => lifecycle.answer({ taskId: 'missing', answer: {} }),
    isCode(API_SKILL_ERRORS.REVIEW_UNKNOWN));
  assert.throws(() => lifecycle.get(''), isCode(API_SKILL_ERRORS.INPUT));
  assert.equal(lifecycle.get('missing'), null);
  for (const value of [null, {}]) {
    assert.throws(() => catalogGrantImpact(value), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => catalogGrantImpact({ changeSet: {}, skill: SKILL, catalog: CATALOG }),
    isCode(API_SKILL_ERRORS.INPUT));
});

test('LIFECYCLE_request_answer_materializes_once_and_tracks_state', async () => {
  const hub = createReleaseHub();
  const store = createMemoryWhitelistStore();
  const lifecycle = createApiSkillLifecycle({ hub, whitelistStore: store });
  const { changeSet, task } = await requestOf({ lifecycle, extra: { tenant: 'team-a' } });
  assert.equal(verifyChangeSetDigest(changeSet), true);
  assert.equal(task.binding.tenant, 'team-a');
  assert.equal(task.binding.changeSetId, changeSet.id);
  // Requesting the same manifest again is idempotent and keeps the first task.
  const again = await requestOf({ lifecycle, extra: { tenant: 'team-a' } });
  assert.equal(again.task.taskId, task.taskId);
  assert.equal(lifecycle.get(changeSet.manifestDigest)!.status, 'open');

  const approve = { revision: 1, verdict: 'approve', by: 'bob' };
  const applied = lifecycle.answer({ taskId: task.taskId, answer: approve });
  assert.equal(applied.ok, true);
  assert.equal(applied.applied, 2);
  assert.equal(lifecycle.get(changeSet.manifestDigest)!.status, 'approved');
  assert.equal(lifecycle.get(changeSet.manifestDigest)!.applied, 2);
  assert.deepEqual(entriesOf(store).map((entry) => ({
    host: entry.host, port: entry.port, methods: entry.methods, tenant: entry.tenant,
  })), [{ host: 'api.example.com', port: 443, methods: ['POST'], tenant: 'team-a' }]);

  const replay = lifecycle.answer({ taskId: task.taskId, answer: approve });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.applied, 0);
  // Conflict and rejection keep the approved state untouched.
  assert.equal(lifecycle.answer({
    taskId: task.taskId, answer: { ...approve, verdict: 'reject', reason: 'no' },
  }).ok, false);
  assert.equal(lifecycle.get(changeSet.manifestDigest)!.status, 'approved');

  // A rejected change set is recorded as rejected and never reconciled.
  const second = await requestOf({ lifecycle, extra: { tenant: 'team-b' } });
  const rejected = lifecycle.answer({
    taskId: second.task.taskId, answer: { revision: 1, verdict: 'reject', by: 'carol', reason: 'not now' },
  });
  assert.equal(rejected.ok, true);
  assert.equal(lifecycle.get(second.changeSet.manifestDigest)!.status, 'rejected');
  const reconcileRejected = lifecycle.reconcile({ skill: asRecord(SKILL), catalog: CATALOG });
  assert.equal(reconcileRejected.reviewed, 1);
  assert.equal(reconcileRejected.revoked, 0);
  assert.equal(reconcileRejected.requiresReview, false);
});

test('LIFECYCLE_quorum_pending_answer_does_not_resolve_or_apply', async () => {
  const hub = createReleaseHub({ quorum: 2 });
  const store = createMemoryWhitelistStore();
  const lifecycle = createApiSkillLifecycle({ hub, whitelistStore: store });
  const { changeSet, task } = await requestOf({ lifecycle });
  const first = lifecycle.answer({ taskId: task.taskId, answer: { revision: 1, verdict: 'approve', by: 'bob' } });
  assert.equal(first.pending, true);
  assert.equal(first.approvals, 1);
  assert.equal(lifecycle.get(changeSet.manifestDigest)!.status, 'open');
  assert.equal(store.read().entries.length, 0);
  const second = lifecycle.answer({ taskId: task.taskId, answer: { revision: 1, verdict: 'approve', by: 'carol' } });
  assert.equal(second.ok, true);
  assert.equal(second.applied, 2);
  assert.equal(lifecycle.get(changeSet.manifestDigest)!.status, 'approved');
});

test('LIFECYCLE_catalog_drift_revokes_stale_methods_and_requires_review', async () => {
  const hub = createReleaseHub();
  const store = createMemoryWhitelistStore();
  const lifecycle = createApiSkillLifecycle({ hub, whitelistStore: store });
  const { changeSet, task } = await requestOf({ lifecycle, extra: { tenant: 'team-drift' } });
  lifecycle.answer({ taskId: task.taskId, answer: { revision: 1, verdict: 'approve', by: 'bob' } });
  assert.deepEqual(entriesOf(store)[0]!.methods, ['POST']);
  assert.equal(catalogGrantImpact({ changeSet, skill: SKILL, catalog: CATALOG }).requiresReview, false);

  // The catalog moves the pay path: the old grant is stale, the new path needs
  // a fresh review, and the approval record flips to re-review-required.
  const moved = {
    ...ORDER_SPEC,
    paths: {
      '/orders': ORDER_SPEC.paths['/orders'],
      '/orders/{orderId}/settle': ORDER_SPEC.paths['/orders/{orderId}/pay'],
    },
  };
  const movedCatalog = ingestApiSkill({ openapi: [moved], overrides: { prod: 'https://api.example.com/' } });
  const movedSkill = composeSkill({
    catalog: movedCatalog,
    task: 'create an order and then pay the order',
    inputs: { item: { type: 'string' }, amount: { type: 'string' } },
  });
  const impact = catalogGrantImpact({ changeSet, skill: movedSkill, catalog: movedCatalog });
  assert.equal(impact.catalogChanged, true);
  assert.equal(impact.skillChanged, true);
  assert.equal(impact.requiresReview, true);
  assert.equal(impact.added.length, 1);
  assert.equal(impact.added[0]!.path, '/orders/{orderId}/settle');
  assert.equal(impact.removed.length, 1);
  assert.equal(impact.removed[0]!.path, '/orders/{orderId}/pay');
  assert.equal(impact.retained.length, 1);
  assert.equal(impact.retained[0]!.path, '/orders');

  const reconciled = lifecycle.reconcile({ skill: asRecord(movedSkill), catalog: movedCatalog });
  assert.equal(reconciled.reviewed, 1);
  assert.equal(reconciled.revoked, 1);
  assert.equal(reconciled.requiresReview, true);
  assert.equal(reconciled.items[0]!.added, 1);
  assert.equal(reconciled.items[0]!.removed, 1);
  assert.equal(reconciled.items[0]!.revoked, 1);
  assert.equal(reconciled.items[0]!.requiresReview, true);
  assert.equal(lifecycle.get(changeSet.manifestDigest)!.status, 're-review-required');
  assert.equal(store.read().entries.length, 0);

  // A re-review-required record stays parked until a fresh change set is approved.
  const repeat = lifecycle.reconcile({ skill: asRecord(movedSkill), catalog: movedCatalog });
  assert.equal(repeat.reviewed, 0);
  assert.equal(repeat.revoked, 0);
  assert.equal(repeat.requiresReview, false);
  assert.equal(lifecycle.get(changeSet.manifestDigest)!.status, 're-review-required');
  const freshEval = await evaluateSkill({
    skill: movedSkill, catalog: movedCatalog, inputs: { item: 'widget', amount: '5' }, proxy: PROXY,
  });
  const fresh = lifecycle.request({
    skill: movedSkill,
    catalog: movedCatalog,
    evaluation: freshEval,
    requestedBy: 'alice',
    at: '2026-12-20T11:00:00Z',
    tenant: 'team-drift',
  });
  assert.notEqual(fresh.changeSet.manifestDigest, changeSet.manifestDigest);
  assert.equal(lifecycle.answer({
    taskId: fresh.task.taskId, answer: { revision: 1, verdict: 'approve', by: 'bob' },
  }).applied, 2);
  const settled = lifecycle.reconcile({ skill: asRecord(movedSkill), catalog: movedCatalog });
  assert.equal(settled.reviewed, 1);
  assert.equal(settled.revoked, 0);
  assert.equal(settled.requiresReview, false);

  // A brand-new catalog object with the recorded digest is still compared by digest.
  const sameDigestCatalog = { ...CATALOG, digest: changeSet.catalogDigest };
  const unchanged = catalogGrantImpact({ changeSet, skill: SKILL, catalog: sameDigestCatalog });
  assert.equal(unchanged.catalogChanged, false);
  assert.equal(unchanged.requiresReview, false);

  // A catalog without a usable digest falls back to hashing the document.
  for (const catalog of [{ ...CATALOG, digest: undefined }, { ...CATALOG, digest: '' }]) {
    const fallback = catalogGrantImpact({ changeSet, skill: SKILL, catalog });
    assert.equal(fallback.catalogChanged, true);
  }
});

test('LIFECYCLE_reconcile_handles_untagged_grants', async () => {
  const hub = createReleaseHub();
  const store = createMemoryWhitelistStore();
  const lifecycle = createApiSkillLifecycle({ hub, whitelistStore: store });
  const { task } = await requestOf({ lifecycle });
  assert.equal(lifecycle.answer({
    taskId: task.taskId, answer: { revision: 1, verdict: 'approve', by: 'bob' },
  }).applied, 2);
  const reconciled = lifecycle.reconcile({ skill: asRecord(SKILL), catalog: CATALOG });
  assert.equal(reconciled.reviewed, 1);
  assert.equal(reconciled.revoked, 0);
  assert.equal(reconciled.requiresReview, false);
});

test('LIFECYCLE_materialize_whitelist_from_committed_facts', async () => {
  const evaluation = await evaluateSkill({
    skill: SKILL, catalog: CATALOG, inputs: { item: 'widget', amount: '5' }, proxy: PROXY,
  });
  const tenantChangeSet = buildReleaseChangeSet({
    skill: SKILL, catalog: CATALOG, evaluation, requestedBy: 'alice',
    at: '2026-12-20T12:00:00Z', tenant: 'team-facts',
  });
  const bareChangeSet = buildReleaseChangeSet({
    skill: SKILL, catalog: CATALOG, evaluation, requestedBy: 'alice',
    at: '2026-12-21T12:00:00Z',
  });
  const evalFact = evaluatedFact({ changeSetId: tenantChangeSet.id, evaluation });
  const reqFact = releaseRequestedFact({ changeSet: tenantChangeSet });
  const appFact = releaseApprovedFact({ changeSet: tenantChangeSet, approvedBy: 'bob', appliedAt: '2026-12-20T12:01:00Z' });

  for (const bad of [null, [], 'x']) {
    assert.throws(() => materializeApiSkillWhitelist(bad), isCode(API_SKILL_ERRORS.FACT_INVALID));
  }
  assert.throws(() => materializeApiSkillWhitelist({ entries: null, whitelistStore: createMemoryWhitelistStore() }),
    isCode(API_SKILL_ERRORS.FACT_INVALID));
  assert.throws(() => materializeApiSkillWhitelist({ entries: [appFact], whitelistStore: {} }),
    isCode(API_SKILL_ERRORS.FACT_INVALID));
  assert.throws(() => materializeApiSkillWhitelist({ entries: [appFact], whitelistStore: createMemoryWhitelistStore() }),
    isCode(API_SKILL_ERRORS.UNKNOWN_CHANGE_SET));

  const store = createMemoryWhitelistStore();
  const ordered = materializeApiSkillWhitelist({ entries: [appFact, reqFact, evalFact], whitelistStore: store });
  assert.equal(ordered.applied, 2);
  assert.equal(ordered.releases, 1);
  assert.deepEqual(ordered.manifestDigests, [tenantChangeSet.manifestDigest]);
  assert.equal(Object.isFrozen(ordered), true);
  const firstEntry = entriesOf(store)[0]!;
  assert.equal(firstEntry.tenant, 'team-facts');
  assert.equal(firstEntry.methods!.join(','), 'POST');
  assert.equal(firstEntry.grantedBy, `release:${tenantChangeSet.id}`);
  // Replaying the committed log is idempotent on the store.
  const replay = materializeApiSkillWhitelist({ entries: [evalFact, reqFact, appFact], whitelistStore: store });
  assert.equal(replay.applied, 2);
  assert.equal(store.read().entries.length, 1);

  const bareStore = createMemoryWhitelistStore();
  const bareReq = releaseRequestedFact({ changeSet: bareChangeSet });
  const bareApp = releaseApprovedFact({ changeSet: bareChangeSet, approvedBy: 'carol', appliedAt: '2026-12-21T12:01:00Z' });
  const bare = materializeApiSkillWhitelist({ entries: [bareApp, bareReq], whitelistStore: bareStore });
  assert.equal(bare.applied, 2);
  assert.equal('tenant' in entriesOf(bareStore)[0]!, false);
});
