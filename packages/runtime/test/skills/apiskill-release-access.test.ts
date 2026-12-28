import test from 'node:test';
import assert from 'node:assert/strict';
import { ACCESS_DISCLOSURE_ERRORS, ACCESS_ERRORS } from '@agentix-e/operon-specs';
import {
  API_SKILL_SCHEMA, API_SKILL_ERRORS,
  evaluateSkill, buildReleaseChangeSet, createReleaseHub, requestRelease, decideRelease,
  buildAccessDisclosure, AccessDisclosureError, ACCESS_RELEASE_PURPOSE,
} from '../../dist/skills/index.js';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createMemoryWhitelistStore } = __sandbox;

const isInput = (error: unknown) => (error as { code?: unknown } | null | undefined)?.code === API_SKILL_ERRORS.INPUT;
const isDisclosure = (code: string) => (error: unknown) => error instanceof AccessDisclosureError && error.code === code;
type StoredEntry = Record<string, unknown> & { methods?: string[] };
const entriesOf = (store: { read(): { entries: unknown[] } }): StoredEntry[] => store.read().entries as StoredEntry[];

const CATALOG = {
  operations: [
    { operationId: 'createOrder', method: 'POST', pathTemplate: '/orders', summary: 'Create an order' },
    { operationId: 'getOrder', method: 'GET', pathTemplate: '/orders/{orderId}', summary: 'Read an order' },
  ],
  environments: {
    'non-prod': { baseUrl: 'http://127.0.0.1:8080/v1/' },
    prod: { baseUrl: 'https://api.example.com' },
  },
};

const SKILL = {
  schema: API_SKILL_SCHEMA,
  name: 'order-flow',
  version: '1.0.0',
  inputs: {},
  steps: [
    {
      stepId: 'create',
      operationId: 'createOrder',
      method: 'POST',
      path: '/orders',
      inputs: { path: {}, query: {}, body: {} },
      extract: { outputs: { id: 'body.id' } },
      successCriteria: [],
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
      successCriteria: [],
      onSuccess: [],
      onFailure: [],
    },
  ],
};

const MAPPING = Object.freeze({
  mappingDigest: 'a'.repeat(64),
  entries: [
    { kind: 'tool', id: 'orders.read', effect: 'permit' },
    { kind: 'skill', id: 'refund', effect: 'deny' },
  ],
});

const PROXY = {
  transport: 'staff-proxy',
  invoke: async (request: { stepId: string }) => ({
    status: 200, body: { id: 'ord-1' }, via: 'staff-proxy', exchangeId: `ex_${request.stepId}`,
  }),
};

async function fixture() {
  const evaluation = await evaluateSkill({ skill: SKILL, catalog: CATALOG, inputs: {}, proxy: PROXY });
  const changeSet = buildReleaseChangeSet({
    skill: SKILL, catalog: CATALOG, evaluation, requestedBy: 'analyst', at: '2026-12-22T00:00:00Z',
  });
  const disclosure = buildAccessDisclosure({ skill: SKILL, catalog: CATALOG, mapping: MAPPING });
  return { changeSet, disclosure };
}

type DisclosureLike = {
  items: ReadonlyArray<{ itemId: string; kind: string; lines: number; content: string }>;
};
const annotationsOf = (disclosure: DisclosureLike) => disclosure.items.map((item) => ({
  itemId: item.itemId,
  startLine: 1,
  endLine: item.lines,
  quote: item.content.split('\n')[0],
  body: `reviewed ${item.kind}`,
}));

test('api-skill-release hub binds mapping and disclosure and validates annotations', async () => {
  const { changeSet, disclosure } = await fixture();
  const hub = createReleaseHub({ requireAccess: true });
  assert.throws(() => createReleaseHub({ requireAccess: 'yes' }), isInput);
  assert.throws(() => requestRelease({ hub, changeSet, mapping: MAPPING }),
    isDisclosure(ACCESS_DISCLOSURE_ERRORS.MISSING));
  assert.throws(() => requestRelease({ hub, changeSet, disclosure }),
    isDisclosure(ACCESS_ERRORS.MAPPING_REQUIRED));
  assert.throws(() => requestRelease({ hub, changeSet, mapping: { ...MAPPING, entries: [] }, disclosure }),
    isDisclosure(ACCESS_ERRORS.MAPPING_INVALID));
  assert.throws(() => requestRelease({
    hub, changeSet, mapping: MAPPING, disclosure: { ...disclosure, digest: 'bad' },
  }), isInput);

  const task = requestRelease({ hub, changeSet, mapping: MAPPING, disclosure });
  assert.equal(task.binding.purpose, ACCESS_RELEASE_PURPOSE);
  assert.equal(task.binding.mappingDigest, MAPPING.mappingDigest);
  assert.equal(task.binding.disclosureDigest, disclosure.digest);
  assert.equal((task.prompt.disclosure as { digest: string }).digest, disclosure.digest);

  const store = createMemoryWhitelistStore();
  const approve = { revision: 1, verdict: 'approve', by: 'root' };
  const bad = decideRelease({
    hub, taskId: task.taskId, whitelistStore: store,
    answer: { ...approve, annotations: [{ itemId: 'ghost', startLine: 1, endLine: 1, quote: 'x', body: 'y' }] },
  });
  assert.deepEqual(bad, { applied: 0, ok: false, code: ACCESS_DISCLOSURE_ERRORS.ITEM_UNKNOWN });
  assert.equal(hub.get(task.taskId)!.status, 'open');
  assert.equal(store.read().entries.length, 0);

  const annotations = annotationsOf(disclosure);
  const applied = decideRelease({
    hub, taskId: task.taskId, whitelistStore: store,
    answer: { ...approve, annotations },
  });
  assert.deepEqual(applied, { applied: 2, ok: true, duplicate: false, verdict: 'approve' });
  const resolved = hub.get(task.taskId)!;
  assert.equal((resolved.result as unknown as { annotations: unknown[] }).annotations.length, 6);
  assert.equal(store.read().entries.length, 1);
  assert.deepEqual(entriesOf(store)[0]!.methods, ['GET', 'POST']);

  // Replaying the identical annotated answer folds; changing annotations does not.
  assert.deepEqual(decideRelease({
    hub, taskId: task.taskId, whitelistStore: store,
    answer: { ...approve, annotations },
  }), { applied: 0, ok: true, duplicate: true, verdict: 'approve' });
  assert.deepEqual(decideRelease({
    hub, taskId: task.taskId, whitelistStore: store,
    answer: { ...approve, annotations: annotations.slice(0, 1) },
  }), { applied: 0, ok: false, code: API_SKILL_ERRORS.REVIEW_CLOSED });
  assert.equal(store.read().entries.length, 1);
});

test('api-skill-release hub refuses bare approvals when access binding is required', async () => {
  const { changeSet } = await fixture();
  const strictHub = createReleaseHub({ requireAccess: true });
  const bare = requestRelease({ hub: strictHub, changeSet });
  const store = createMemoryWhitelistStore();
  const approve = { revision: 1, verdict: 'approve', by: 'root' };
  assert.deepEqual(decideRelease({
    hub: strictHub, taskId: bare.taskId, answer: approve, whitelistStore: store,
  }), { applied: 0, ok: false, code: ACCESS_ERRORS.MAPPING_REQUIRED });
  assert.equal(strictHub.get(bare.taskId)!.status, 'open');

  // An access-bound task without a prompt disclosure is refused on approval.
  const gapHub = createReleaseHub();
  const boundId = gapHub.open({
    kind: 'api-skill-release', subjectDigest: 'bound-without-disclosure', revision: 1,
    binding: { purpose: ACCESS_RELEASE_PURPOSE, mappingDigest: MAPPING.mappingDigest },
    prompt: {},
    decisionSchema: { allowed: ['approve', 'reject'], reasonRequiredFor: ['reject'] },
  });
  assert.deepEqual(decideRelease({
    hub: gapHub, taskId: boundId, answer: approve, whitelistStore: store,
  }), { applied: 0, ok: false, code: ACCESS_DISCLOSURE_ERRORS.MISSING });
  assert.equal(gapHub.get(boundId)!.status, 'open');
});

test('api-skill-release covers missing annotations, prompt-less grants and plain quorum', async () => {
  const { changeSet, disclosure } = await fixture();
  const store = createMemoryWhitelistStore();
  const approve = { revision: 1, verdict: 'approve', by: 'root' };

  // A disclosure-bound task accepts an answer that omits the optional annotation list.
  const strict = createReleaseHub({ requireAccess: true });
  const bound = requestRelease({ hub: strict, changeSet, mapping: MAPPING, disclosure });
  assert.deepEqual(decideRelease({
    hub: strict, taskId: bound.taskId, answer: approve, whitelistStore: store,
  }), { applied: 2, ok: true, duplicate: false, verdict: 'approve' });
  assert.equal(strict.get(bound.taskId)!.status, 'resolved');
  assert.equal(store.read().entries.length, 1);

  // A task with no prompt at all is still refused as missing disclosure.
  const bare = createReleaseHub();
  const promptless = bare.open({
    kind: 'api-skill-release', subjectDigest: 'bound-without-prompt', revision: 1,
    binding: { purpose: ACCESS_RELEASE_PURPOSE, mappingDigest: MAPPING.mappingDigest, disclosureDigest: disclosure.digest },
    decisionSchema: { allowed: ['approve', 'reject'], reasonRequiredFor: ['reject'] },
  });
  assert.deepEqual(decideRelease({
    hub: bare, taskId: promptless, answer: approve, whitelistStore: store,
  }), { applied: 0, ok: false, code: ACCESS_DISCLOSURE_ERRORS.MISSING });
  assert.equal(bare.get(promptless)!.status, 'open');

  // Without a disclosure, a plain quorum-2 task records answers without annotations.
  const plainStore = createMemoryWhitelistStore();
  const quorum = createReleaseHub({ quorum: 2 });
  const first = quorum.open({
    kind: 'api-skill-release', subjectDigest: 'quorum-plain', revision: 1, prompt: {},
    binding: { changeSetId: 'cs-plain', networkWhitelist: changeSet.networkWhitelist },
    decisionSchema: { allowed: ['approve', 'reject'], reasonRequiredFor: ['reject'] },
  });
  assert.deepEqual(decideRelease({
    hub: quorum, taskId: first, answer: approve, whitelistStore: plainStore,
  }), { applied: 0, ok: true, duplicate: false, pending: true, verdict: 'approve', approvals: 1, required: 2 });
  const second = { revision: 1, verdict: 'approve', by: 'auditor' };
  assert.deepEqual(decideRelease({
    hub: quorum, taskId: first, answer: second, whitelistStore: plainStore,
  }), { applied: changeSet.networkWhitelist.length, ok: true, duplicate: false, verdict: 'approve' });
  const resolved = quorum.get(first)!;
  assert.equal(resolved.status, 'resolved');
  assert.equal('annotations' in resolved.approvals[0]!, false);
  assert.equal(plainStore.read().entries.length, 1);
});

test('api-skill-release quorum keeps validated annotations on each approval', async () => {
  const { changeSet, disclosure } = await fixture();
  const hub = createReleaseHub({ quorum: 2, requireAccess: true });
  const task = requestRelease({ hub, changeSet, mapping: MAPPING, disclosure });
  const annotations = annotationsOf(disclosure);
  const store = createMemoryWhitelistStore();
  assert.deepEqual(decideRelease({
    hub, taskId: task.taskId, whitelistStore: store,
    answer: { revision: 1, verdict: 'approve', by: 'root', annotations },
  }), { applied: 0, ok: true, duplicate: false, pending: true, verdict: 'approve', approvals: 1, required: 2 });
  assert.deepEqual(decideRelease({
    hub, taskId: task.taskId, whitelistStore: store,
    answer: { revision: 1, verdict: 'approve', by: 'auditor', annotations },
  }), { applied: 2, ok: true, duplicate: false, verdict: 'approve' });
  const resolved = hub.get(task.taskId)!;
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.approvals.length, 2);
  assert.equal((resolved.approvals[0]!.annotations as unknown[]).length, 6);
  assert.equal((resolved.approvals[1]!.annotations as unknown[]).length, 6);
  assert.equal(store.read().entries.length, 1);
});
