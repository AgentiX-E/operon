import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_SKILL_SCHEMA, API_SKILL_ERRORS, ReleaseError, ingestApiSkill, evaluateSkill,
  buildReleaseChangeSet, networkFootprint, verifyChangeSetDigest, hash,
  API_SKILL_RELEASE_TASK_KIND, createReleaseHub, requestRelease, decideRelease,
} from '../../dist/skills/index.js';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createMemoryWhitelistStore, createEgressPolicy, SandboxError } = __sandbox;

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
    exchangeId: 'ex_review',
  }),
};

async function changeSetOf() {
  const evaluation = await evaluateSkill({ skill: SKILL, catalog: CATALOG, inputs: { item: 'widget' }, proxy: PROXY });
  const changeSet = buildReleaseChangeSet({
    skill: SKILL, catalog: CATALOG, evaluation, requestedBy: 'alice', at: '2026-12-20T04:00:00Z',
  });
  return { evaluation, changeSet };
}

test('NETWORK footprint derives permanent prod and evaluation-only non-prod targets', async () => {
  const { changeSet } = await changeSetOf();
  const prod = networkFootprint(SKILL, CATALOG, 'prod');
  assert.deepEqual(prod, changeSet.networkWhitelist);
  assert.equal(Object.isFrozen(prod), true);
  assert.equal(Object.isFrozen(prod[0]), true);
  assert.equal(prod.every((item) => item.permanent === true && item.environment === 'prod'), true);
  assert.deepEqual(networkFootprint(SKILL, CATALOG), changeSet.evaluationNetwork);
  assert.equal(networkFootprint(SKILL, CATALOG).every((item) => item.permanent === false), true);

  // The same operation used by two steps is one footprint item.
  const duplicated = {
    ...SKILL,
    steps: [SKILL.steps[0], { ...SKILL.steps[0], stepId: 'create-again' }],
  };
  const deduped = networkFootprint(duplicated, CATALOG, 'prod');
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0]!.stepId, 'create');

  // Unnamed skills still get a stable label, and both fallback branches agree.
  const unnamed = { ...SKILL, name: undefined, version: undefined };
  delete (unnamed as Record<string, unknown>).name;
  delete (unnamed as Record<string, unknown>).version;
  assert.equal(networkFootprint(unnamed, CATALOG)[0]!.reason,
    'evaluation:api-skill@0.0.0 calls GET /orders/{orderId}');
  const typed = { ...SKILL, name: 5, version: 7 };
  assert.equal(networkFootprint(typed, CATALOG, 'prod')[0]!.reason,
    'release:api-skill@0.0.0 calls GET /orders/{orderId}');
  const versionOnly = { ...SKILL, name: '', version: '2.0.0' };
  assert.equal(networkFootprint(versionOnly, CATALOG)[0]!.reason,
    'evaluation:api-skill@2.0.0 calls GET /orders/{orderId}');

  // A trailing slash on the base and a template without a leading slash still join cleanly.
  const plainCatalog = {
    operations: [{ operationId: 'plainOp', method: 'GET', pathTemplate: 'plain' }],
    environments: { 'non-prod': { baseUrl: 'https://api.example.com/base/' } },
  };
  const plainSkill = {
    schema: API_SKILL_SCHEMA,
    inputs: {},
    steps: [{
      stepId: 'plain', operationId: 'plainOp', method: 'GET', path: 'plain',
      inputs: {}, extract: { outputs: {} }, successCriteria: [], onSuccess: [], onFailure: [],
    }],
  };
  const plain = networkFootprint(plainSkill, plainCatalog);
  assert.equal(plain[0]!.urlTemplate, 'https://api.example.com/base/plain');
  assert.equal(plain[0]!.path, 'plain');

  assert.throws(() => networkFootprint(SKILL, CATALOG, 'stage'), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => networkFootprint(null, CATALOG), isCode(API_SKILL_ERRORS.INPUT));

  assert.equal(verifyChangeSetDigest(changeSet), true);
  assert.equal(verifyChangeSetDigest(null), false);
  assert.equal(verifyChangeSetDigest({ kind: 'other' }), false);
  assert.equal(verifyChangeSetDigest({ kind: 'api-skill-release', manifestDigest: '' }), false);
  assert.equal(verifyChangeSetDigest({
    kind: 'api-skill-release', manifestDigest: 'a'.repeat(64), id: 'cs_api_bbbbbbbbbbbb',
  }), false);
  assert.equal(verifyChangeSetDigest({
    kind: 'api-skill-release', manifestDigest: 'a'.repeat(64), id: `cs_api_${'a'.repeat(12)}`,
  }), false);
  assert.equal(verifyChangeSetDigest({ ...changeSet, note: 'tampered' }), false);
});

test('RELEASE hub binds answers to revision, folds replays and refuses unknown tasks', () => {
  const hub = createReleaseHub();
  const schema = { allowed: ['approve', 'reject'], reasonRequiredFor: ['reject'], approvalVerdicts: ['approve'] };
  assert.throws(() => hub.open(null), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => hub.open({}), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => hub.open({ subjectDigest: 5 }), isCode(API_SKILL_ERRORS.INPUT));
  const task = { kind: 'api-skill-release', subjectDigest: 'd1', revision: 1, decisionSchema: schema };
  const id = hub.open(task);
  assert.equal(hub.open(task), id);
  assert.equal(hub.get('missing'), null);
  const view = hub.get(id)!;
  assert.equal(view.status, 'open');
  assert.equal(view.taskId, id);
  assert.equal(Object.isFrozen(view), true);

  assert.deepEqual(hub.answer('missing', { revision: 1, verdict: 'approve', by: 'a' }),
    { ok: false, code: API_SKILL_ERRORS.REVIEW_UNKNOWN });
  assert.deepEqual(hub.answer(id, null), { ok: false, code: API_SKILL_ERRORS.REVIEW_DECISION });
  assert.deepEqual(hub.answer(id, { revision: 2, verdict: 'approve', by: 'a' }),
    { ok: false, code: API_SKILL_ERRORS.REVIEW_CONFLICT });
  assert.equal(hub.get(id)!.status, 'open');
  assert.deepEqual(hub.answer(id, { revision: 1, verdict: 7, by: 'a' }),
    { ok: false, code: API_SKILL_ERRORS.REVIEW_DECISION });
  assert.deepEqual(hub.answer(id, { revision: 1, verdict: 'bogus', by: 'a' }),
    { ok: false, code: API_SKILL_ERRORS.REVIEW_DECISION });
  assert.deepEqual(hub.answer(id, { revision: 1, verdict: 'approve', by: 5 }),
    { ok: false, code: API_SKILL_ERRORS.REVIEW_DECISION });
  assert.deepEqual(hub.answer(id, { revision: 1, verdict: 'reject', by: 'a', reason: 5 }),
    { ok: false, code: API_SKILL_ERRORS.REVIEW_DECISION });
  assert.deepEqual(hub.answer(id, { revision: 1, verdict: 'reject', by: 'a' }),
    { ok: false, code: API_SKILL_ERRORS.REVIEW_DECISION });
  assert.equal(hub.get(id)!.status, 'open');

  assert.deepEqual(hub.answer(id, { revision: 1, verdict: 'approve', by: 'a', extra: 'ignored' }),
    { ok: true, duplicate: false, verdict: 'approve' });
  const resolved = hub.get(id)!;
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.result!.by, 'a');
  assert.equal(resolved.result!.reason, '');
  assert.deepEqual(hub.answer(id, { revision: 1, verdict: 'approve', by: 'a' }),
    { ok: true, duplicate: true, verdict: 'approve' });
  assert.deepEqual(hub.answer(id, { revision: 1, verdict: 'reject', by: 'a', reason: 'no' }),
    { ok: false, code: API_SKILL_ERRORS.REVIEW_CLOSED });
  assert.deepEqual(hub.answer(id, { revision: 0, verdict: 'approve', by: 'a' }),
    { ok: false, code: API_SKILL_ERRORS.REVIEW_CONFLICT });

  // A rejection with a reason is accepted and recorded.
  const rejectedId = hub.open({ ...task, subjectDigest: 'd2' });
  assert.deepEqual(hub.answer(rejectedId, { revision: 1, verdict: 'reject', by: 'bob', reason: 'not now' }),
    { ok: true, duplicate: false, verdict: 'reject' });
  assert.equal(hub.get(rejectedId)!.result!.reason, 'not now');
});

test('REQUEST release opens a manifest-digest-bound task', async () => {
  const { changeSet } = await changeSetOf();
  const hub = createReleaseHub();
  assert.throws(() => requestRelease(null), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => requestRelease({ hub: null, changeSet }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => requestRelease({ hub: {}, changeSet }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => requestRelease({ hub: { open() { return 'x'; } }, changeSet }),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => requestRelease({ hub, changeSet: null }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => requestRelease({ hub, changeSet: { ...changeSet, note: 'tampered' } }),
    isCode(API_SKILL_ERRORS.INPUT));

  const task = requestRelease({ hub, changeSet });
  assert.equal(task.kind, API_SKILL_RELEASE_TASK_KIND);
  assert.match(task.taskId, /^rel_[0-9a-f]{12}$/);
  assert.equal(task.subjectDigest, changeSet.manifestDigest);
  assert.equal(task.revision, 1);
  assert.deepEqual(task.decisionSchema, {
    allowed: ['approve', 'reject'], reasonRequiredFor: ['reject'], approvalVerdicts: ['approve'],
  });
  assert.deepEqual(task.binding, {
    changeSetId: changeSet.id,
    skillDigest: hash(SKILL),
    catalogDigest: CATALOG.digest,
    evaluationDigest: changeSet.evaluation.digest,
    networkWhitelist: changeSet.networkWhitelist,
    evaluationNetwork: changeSet.evaluationNetwork,
    tenant: null,
    approvalQuorum: 1,
  });
  assert.deepEqual(task.prompt.pendingPermanentWhitelist, [
    { host: 'api.example.com', port: 443, method: 'GET', path: '/orders/{orderId}', operationId: 'getOrder' },
    { host: 'api.example.com', port: 443, method: 'POST', path: '/orders', operationId: 'createOrder' },
  ]);
  assert.deepEqual(task.prompt.task, changeSet.skill.operations);
  assert.deepEqual(task.prompt.evaluation, changeSet.evaluation);
  assert.equal(Object.isFrozen(task), true);
  assert.equal(requestRelease({ hub, changeSet }).taskId, task.taskId);
});

test('DECIDE approval materializes method-scoped entries only on a fresh approve', async () => {
  const { changeSet } = await changeSetOf();
  const hub = createReleaseHub();
  const task = requestRelease({ hub, changeSet });
  const store = createMemoryWhitelistStore();
  const approve = { revision: 1, verdict: 'approve', by: 'bob' };

  assert.throws(() => decideRelease(null), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => decideRelease({ hub: null, taskId: task.taskId, answer: approve, whitelistStore: store }),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => decideRelease({ hub: {}, taskId: task.taskId, answer: approve, whitelistStore: store }),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => decideRelease({
    hub: { answer() { return {}; } }, taskId: task.taskId, answer: approve, whitelistStore: store,
  }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => decideRelease({ hub, taskId: task.taskId, answer: approve, whitelistStore: null }),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => decideRelease({ hub, taskId: task.taskId, answer: approve, whitelistStore: {} }),
    isCode(API_SKILL_ERRORS.INPUT));

  // Wrong revision is a protocol conflict: task stays open, zero entries written.
  assert.deepEqual(decideRelease({
    hub, taskId: task.taskId, answer: { ...approve, revision: 2 }, whitelistStore: store,
  }), { applied: 0, ok: false, code: API_SKILL_ERRORS.REVIEW_CONFLICT });
  assert.equal(hub.get(task.taskId)!.status, 'open');
  assert.equal(store.read().entries.length, 0);

  // Unknown task and invalid decision apply nothing either.
  assert.deepEqual(decideRelease({
    hub, taskId: 'missing', answer: approve, whitelistStore: store,
  }), { applied: 0, ok: false, code: API_SKILL_ERRORS.REVIEW_UNKNOWN });
  assert.deepEqual(decideRelease({
    hub, taskId: task.taskId, answer: { revision: 1, verdict: 'approve', by: '' }, whitelistStore: store,
  }), { applied: 0, ok: false, code: API_SKILL_ERRORS.REVIEW_DECISION });

  // Before approval the prod origin needs a human decision; no store entry exists.
  const before = createEgressPolicy({ store });
  assert.throws(
    () => before.authorize({ runId: 'r1', url: 'https://api.example.com/orders', method: 'POST' }),
    (err) => err instanceof SandboxError && err.code === 'E_EGRESS_ASK_UNAVAILABLE',
  );

  // A rejection applies zero entries.
  const rejectHub = createReleaseHub();
  const rejectTask = requestRelease({ hub: rejectHub, changeSet });
  assert.deepEqual(decideRelease({
    hub: rejectHub,
    taskId: rejectTask.taskId,
    answer: { revision: 1, verdict: 'reject', by: 'bob', reason: 'not now' },
    whitelistStore: store,
  }), { applied: 0, ok: true, duplicate: false, verdict: 'reject' });
  assert.equal(store.read().entries.length, 0);

  const digestBefore = store.digest();
  assert.deepEqual(decideRelease({ hub, taskId: task.taskId, answer: approve, whitelistStore: store }),
    { applied: 2, ok: true, duplicate: false, verdict: 'approve' });
  const digestAfter = store.digest();
  assert.notEqual(digestAfter, digestBefore);
  assert.deepEqual(store.read().entries, [{
    host: 'api.example.com',
    port: 443,
    methods: ['GET', 'POST'],
    expiresAt: null,
    grantedBy: `release:${changeSet.id}`,
    note: 'GET /orders/{orderId} (getOrder), POST /orders (createOrder)',
  }]);

  // Replaying the accepted answer applies zero entries and does not change the store.
  assert.deepEqual(decideRelease({ hub, taskId: task.taskId, answer: approve, whitelistStore: store }),
    { applied: 0, ok: true, duplicate: true, verdict: 'approve' });
  assert.equal(store.digest(), digestAfter);

  // The approved methods pass egress; every other method on the origin is refused.
  for (const method of ['GET', 'POST']) {
    assert.equal(before.authorize({ runId: 'r2', url: 'https://api.example.com/orders', method }).via, 'whitelist');
  }
  const denying = createEgressPolicy({ store, ask: () => ({ decision: 'deny' }) });
  assert.throws(
    () => denying.authorize({ runId: 'r2', url: 'https://api.example.com/orders', method: 'DELETE' }),
    (err) => err instanceof SandboxError && err.code === 'E_EGRESS_NOT_WHITELISTED',
  );

  // Defense in depth: a binding that names a non-prod or non-permanent item is refused.
  const stubHub = (items: unknown) => ({
    answer: () => ({ ok: true, duplicate: false, verdict: 'approve' }),
    get: () => ({ binding: { changeSetId: 'cs_api_x', networkWhitelist: items } }),
  });
  const goodItem = changeSet.networkWhitelist[0];
  for (const bad of [{ ...goodItem, environment: 'non-prod' }, { ...goodItem, permanent: false }]) {
    assert.throws(() => decideRelease({
      hub: stubHub([bad]), taskId: 't', answer: approve, whitelistStore: createMemoryWhitelistStore(),
    }), (err) => err instanceof ReleaseError && err.code === API_SKILL_ERRORS.NOT_PROD);
  }

  // Items group by origin; repeated methods collapse and notes keep path provenance.
  const multiStore = createMemoryWhitelistStore();
  const multiple = [
    { ...goodItem, host: 'a.example', port: 443, method: 'POST', path: '/x', operationId: 'x1' },
    { ...goodItem, host: 'a.example', port: 443, method: 'POST', path: '/y', operationId: 'x2' },
    { ...goodItem, host: 'b.example', port: 8443, method: 'GET', path: '/z', operationId: 'z1' },
  ];
  assert.deepEqual(decideRelease({
    hub: stubHub(multiple), taskId: 't', answer: approve, whitelistStore: multiStore,
  }), { applied: 3, ok: true, duplicate: false, verdict: 'approve' });
  assert.deepEqual(multiStore.read().entries, [
    {
      host: 'a.example', port: 443, methods: ['POST'], expiresAt: null, grantedBy: 'release:cs_api_x',
      note: 'POST /x (x1), POST /y (x2)',
    },
    {
      host: 'b.example', port: 8443, methods: ['GET'], expiresAt: null, grantedBy: 'release:cs_api_x',
      note: 'GET /z (z1)',
    },
  ]);
});
