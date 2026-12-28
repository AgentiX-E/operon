import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_SKILL_SCHEMA, API_SKILL_ERRORS, ingestApiSkill, evaluateSkill,
  buildReleaseChangeSet, releaseManifest, verifyChangeSetDigest, hash,
  createReleaseHub, requestRelease, decideRelease,
  releaseRequestedFact, validateApiSkillFact,
} from '../../dist/skills/index.js';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createMemoryWhitelistStore, createEgressPolicy, SandboxError } = __sandbox;

type StoredEntry = Record<string, unknown> & { tenant?: string; methods?: string[] };
const entriesOf = (store: { read(): { entries: unknown[] } }): StoredEntry[] => store.read().entries as StoredEntry[];
const isCode = (code: string) => (err: unknown) => (err as { code?: unknown }).code === code;

const OPENAPI = {
  openapi: '3.0.3',
  info: { title: 'Orders API' },
  servers: [{ url: 'https://sandbox.api.example.com', description: 'sandbox' }],
  paths: {
    '/orders': {
      post: {
        operationId: 'createOrder',
        summary: 'Create an order',
        responses: { 201: { description: 'created' } },
      },
    },
    '/orders/{orderId}': {
      get: {
        operationId: 'getOrder',
        summary: 'Get an order',
        parameters: [{ name: 'orderId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'ok' } },
      },
    },
  },
};

const CATALOG = ingestApiSkill({ openapi: [OPENAPI], overrides: { prod: 'https://api.example.com/' } });

const SKILL = {
  schema: API_SKILL_SCHEMA,
  name: 'order-flow',
  version: '1.0.0',
  task: 'create an order then read it',
  inputs: { item: 'widget' },
  steps: [
    {
      stepId: 'create',
      operationId: 'createOrder',
      method: 'POST',
      path: '/orders',
      inputs: { path: {}, query: {}, body: { item: '{{input.item}}' } },
      extract: { outputs: { id: 'body.id' } },
      successCriteria: [{ condition: 'status-in', status: [201] }],
      onSuccess: [],
      onFailure: [],
    },
    {
      stepId: 'read',
      operationId: 'getOrder',
      method: 'GET',
      path: '/orders/{orderId}',
      inputs: { path: { orderId: '{{steps.create.outputs.id}}' }, query: {}, body: {} },
      extract: { outputs: { id: 'body.id' } },
      successCriteria: [{ condition: 'status-in', status: [200] }],
      onSuccess: [],
      onFailure: [],
    },
  ],
};

const PROXY = {
  transport: 'staff-proxy',
  invoke: async (request: { stepId: string }) => ({
    status: request.stepId === 'create' ? 201 : 200,
    body: { id: 'ord-1' },
    via: 'staff-proxy',
    exchangeId: 'ex_gov',
  }),
};

async function releaseOf(extra = {}) {
  const evaluation = await evaluateSkill({ skill: SKILL, catalog: CATALOG, inputs: { item: 'widget' }, proxy: PROXY });
  const changeSet = buildReleaseChangeSet({
    skill: SKILL,
    catalog: CATALOG,
    evaluation,
    requestedBy: 'alice',
    at: '2026-12-20T04:00:00Z',
    ...extra,
  });
  return { evaluation, changeSet };
}

test('TENANT binding flows from change set to approval and tenant-scoped whitelist', async () => {
  const plain = await releaseOf();
  assert.equal(plain.changeSet.tenant, null);
  assert.equal(releaseManifest(plain.changeSet).tenant, null);
  assert.equal(verifyChangeSetDigest(plain.changeSet), true);

  const { changeSet } = await releaseOf({ tenant: ' team-a ' });
  assert.equal(changeSet.tenant, 'team-a');
  assert.equal(changeSet.manifestDigest.includes(' '), false);
  assert.notEqual(changeSet.manifestDigest, plain.changeSet.manifestDigest);
  assert.equal(releaseManifest(changeSet).tenant, 'team-a');
  assert.equal(verifyChangeSetDigest(changeSet), true);
  // Any post-build edit to the tenant breaks the manifest digest.
  assert.equal(verifyChangeSetDigest({ ...changeSet, tenant: 'team-b' }), false);
  for (const tenant of ['', '   ', 5, {}]) {
    await assert.rejects(() => releaseOf({ tenant }), isCode(API_SKILL_ERRORS.INPUT));
  }

  const fact = releaseRequestedFact({ changeSet });
  assert.equal(fact.payload.tenant, 'team-a');
  assert.equal(validateApiSkillFact(fact), fact);
  const badTenantFact = {
    ...fact,
    payload: { ...fact.payload, tenant: 5 },
  };
  assert.throws(() => validateApiSkillFact(badTenantFact), isCode(API_SKILL_ERRORS.FACT_INVALID));
  assert.throws(() => releaseRequestedFact({ changeSet: { ...changeSet, tenant: '' } }),
    isCode(API_SKILL_ERRORS.FACT_INVALID));
  assert.equal(releaseRequestedFact({ changeSet: plain.changeSet }).payload.tenant, null);

  const store = createMemoryWhitelistStore();
  const hub = createReleaseHub();
  const task = requestRelease({ hub, changeSet });
  assert.equal(task.binding.tenant, 'team-a');
  assert.equal(task.binding.approvalQuorum, 1);
  assert.equal(task.approvalsRequired, 1);
  assert.equal(task.approvals.length, 0);
  const plainTask = requestRelease({ hub, changeSet: plain.changeSet });
  assert.equal(plainTask.binding.tenant, null);
  const approve = { revision: 1, verdict: 'approve', by: 'bob' };
  assert.deepEqual(decideRelease({ hub, taskId: task.taskId, answer: approve, whitelistStore: store }),
    { applied: 2, ok: true, duplicate: false, verdict: 'approve' });
  const entries = entriesOf(store);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.tenant, 'team-a');
  assert.deepEqual(entries[0]!.methods, ['GET', 'POST']);

  const closed = createEgressPolicy({ store });
  for (const method of ['GET', 'POST']) {
    assert.equal(closed.authorize({
      runId: 'r1', url: 'https://api.example.com/orders', method, tenant: 'team-a',
    }).via, 'whitelist');
    assert.throws(
      () => closed.authorize({ runId: 'r1', url: 'https://api.example.com/orders', method, tenant: 'team-b' }),
      (err) => err instanceof SandboxError && err.code === 'E_EGRESS_ASK_UNAVAILABLE',
    );
    assert.throws(
      () => closed.authorize({ runId: 'r1', url: 'https://api.example.com/orders', method }),
      (err) => err instanceof SandboxError && err.code === 'E_EGRESS_ASK_UNAVAILABLE',
    );
  }

  // A second tenant's approval is an isolated grant on the same origin.
  const second = await releaseOf({ tenant: 'team-b' });
  const secondTask = requestRelease({ hub, changeSet: second.changeSet });
  assert.deepEqual(decideRelease({
    hub, taskId: secondTask.taskId, answer: { ...approve, by: 'carol' }, whitelistStore: store,
  }), { applied: 2, ok: true, duplicate: false, verdict: 'approve' });
  assert.equal(entriesOf(store).length, 2);
  assert.deepEqual(entriesOf(store).map((entry) => entry.tenant).sort(), ['team-a', 'team-b']);
  assert.equal(closed.authorize({
    runId: 'r1', url: 'https://api.example.com/orders', method: 'GET', tenant: 'team-b',
  }).via, 'whitelist');

  // Defense in depth: a binding tenant that is not a non-empty string is refused.
  const stubHub = (binding: Record<string, unknown>) => ({
    answer: () => ({ ok: true, duplicate: false, verdict: 'approve' }),
    get: () => ({ binding }),
  });
  const item = changeSet.networkWhitelist[0];
  for (const tenant of [5, '', '   ']) {
    assert.throws(() => decideRelease({
      hub: stubHub({ changeSetId: 'cs_api_x', networkWhitelist: [item], tenant }),
      taskId: 't',
      answer: approve,
      whitelistStore: createMemoryWhitelistStore(),
    }), isCode(API_SKILL_ERRORS.INPUT));
  }
  // A missing tenant field on an older in-memory binding stays unscoped.
  const legacyStore = createMemoryWhitelistStore();
  decideRelease({
    hub: stubHub({ changeSetId: 'cs_api_x', networkWhitelist: [item] }),
    taskId: 't',
    answer: approve,
    whitelistStore: legacyStore,
  });
  assert.equal('tenant' in entriesOf(legacyStore)[0]!, false);
  assert.equal(hash(store.digest()) === hash(legacyStore.digest()), false);
});

test('QUORUM hub requires distinct approvals and records the quorum in the task binding', async () => {
  assert.throws(() => createReleaseHub(null), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createReleaseHub([]), isCode(API_SKILL_ERRORS.INPUT));
  for (const quorum of [0, -1, 1.5, '2', null]) {
    assert.throws(() => createReleaseHub({ quorum }), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.equal(createReleaseHub({ quorum: undefined }).quorum, 1);

  const { changeSet } = await releaseOf({ tenant: 'team-q' });
  const hub = createReleaseHub({ quorum: 2 });
  const task = requestRelease({ hub, changeSet });
  assert.equal(task.binding.approvalQuorum, 2);
  assert.equal(task.approvalsRequired, 2);
  assert.equal(hub.open({
    kind: 'api-skill-release', subjectDigest: changeSet.manifestDigest, revision: 1, decisionSchema: task.decisionSchema,
  }), task.taskId);
  const store = createMemoryWhitelistStore();
  const bob = { revision: 1, verdict: 'approve', by: 'bob' };

  // First approval stays pending and writes nothing.
  assert.deepEqual(decideRelease({ hub, taskId: task.taskId, answer: bob, whitelistStore: store }), {
    applied: 0, ok: true, duplicate: false, pending: true, verdict: 'approve', approvals: 1, required: 2,
  });
  assert.equal(store.read().entries.length, 0);
  assert.equal(hub.get(task.taskId)!.status, 'open');
  assert.equal(hub.get(task.taskId)!.approvals.length, 1);

  // The same reviewer replaying the same answer is a duplicate; changing it conflicts.
  assert.deepEqual(hub.answer(task.taskId, bob), {
    ok: true, duplicate: true, pending: true, verdict: 'approve', approvals: 1, required: 2,
  });
  assert.deepEqual(decideRelease({ hub, taskId: task.taskId, answer: bob, whitelistStore: store }), {
    applied: 0, ok: true, duplicate: true, verdict: 'approve', pending: true, approvals: 1, required: 2,
  });
  assert.deepEqual(hub.answer(task.taskId, { revision: 1, verdict: 'reject', by: 'bob', reason: 'changed' }), {
    ok: false, code: API_SKILL_ERRORS.REVIEW_CONFLICT,
  });
  assert.deepEqual(decideRelease({
    hub, taskId: task.taskId, answer: { revision: 1, verdict: 'reject', by: 'bob', reason: 'changed' }, whitelistStore: store,
  }), { applied: 0, ok: false, code: API_SKILL_ERRORS.REVIEW_CONFLICT });

  // Invalid answers are refused before quorum accounting.
  assert.deepEqual(hub.answer(task.taskId, null), { ok: false, code: API_SKILL_ERRORS.REVIEW_DECISION });
  assert.deepEqual(hub.answer(task.taskId, { ...bob, revision: 2 }), {
    ok: false, code: API_SKILL_ERRORS.REVIEW_CONFLICT,
  });
  assert.deepEqual(hub.answer(task.taskId, { ...bob, by: '' }), {
    ok: false, code: API_SKILL_ERRORS.REVIEW_DECISION,
  });
  assert.deepEqual(hub.answer(task.taskId, { ...bob, verdict: 'reject' }), {
    ok: false, code: API_SKILL_ERRORS.REVIEW_DECISION,
  });

  // A distinct second approval reaches the quorum and materializes the tenant grant.
  const carol = { revision: 1, verdict: 'approve', by: 'carol' };
  assert.deepEqual(decideRelease({ hub, taskId: task.taskId, answer: carol, whitelistStore: store }),
    { applied: 2, ok: true, duplicate: false, verdict: 'approve' });
  assert.equal(entriesOf(store).length, 1);
  assert.equal(entriesOf(store)[0]!.tenant, 'team-q');
  const resolved = hub.get(task.taskId)!;
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.result!.verdict, 'approve');
  assert.equal(resolved.result!.approvals.length, 2);
  for (const answer of [bob, carol]) {
    assert.deepEqual(hub.answer(task.taskId, answer), { ok: true, duplicate: true, verdict: 'approve' });
    assert.deepEqual(decideRelease({ hub, taskId: task.taskId, answer, whitelistStore: store }),
      { applied: 0, ok: true, duplicate: true, verdict: 'approve' });
  }
  assert.deepEqual(hub.answer(task.taskId, { revision: 1, verdict: 'reject', by: 'carol', reason: 'late' }), {
    ok: false, code: API_SKILL_ERRORS.REVIEW_CLOSED,
  });

  // One rejection resolves the task as rejected and applies nothing.
  const rejectHub = createReleaseHub({ quorum: 2 });
  const rejectTask = requestRelease({ hub: rejectHub, changeSet });
  const rejectStore = createMemoryWhitelistStore();
  decideRelease({ hub: rejectHub, taskId: rejectTask.taskId, answer: bob, whitelistStore: rejectStore });
  assert.deepEqual(decideRelease({
    hub: rejectHub,
    taskId: rejectTask.taskId,
    answer: { revision: 1, verdict: 'reject', by: 'carol', reason: 'not now' },
    whitelistStore: rejectStore,
  }), { applied: 0, ok: true, duplicate: false, verdict: 'reject' });
  assert.equal(rejectStore.read().entries.length, 0);
  const rejected = rejectHub.get(rejectTask.taskId)!;
  assert.equal(rejected.status, 'resolved');
  assert.equal(rejected.result!.verdict, 'reject');
  assert.equal(rejected.result!.approvals.length, 2);
});
