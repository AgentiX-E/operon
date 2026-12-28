import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REVIEW_ERRORS,
  SKILL_REVIEW_EVENTS,
  SKILL_REVIEW_PROVIDER_CONTRACT,
  SKILL_REVIEW_PROVIDER_ERRORS,
  SKILL_REVIEW_SKIP_REASONS,
} from '@agentix-e/operon-specs';
import { agent as __agent } from '@agentix-e/operon-runtime';
const { ReviewStore } = __agent;
type ReviewStore = __agent.ReviewStore;
import type { Skill } from '../../dist/skills/types.js';
import { SkillWiki } from '../../dist/skills/wiki.js';
import { createSkillReview } from '../../dist/skills/review.js';

const candidate = (): Skill => ({
  path: ['refund', 'policy'],
  name: 'refund.policy',
  steps: [
    { op: 'fetch', tool: 'orders.get' },
    { op: 'verify', guard: 'amount <= limit' },
    { op: 'post', tool: 'refunds.create' },
  ],
});

const codeValue = (value: unknown): string | undefined => (value as { code?: string }).code;

interface ThreadView {
  anchor: { file: string; line: number; quote: string };
}
const openThreads = (store: ReviewStore): ThreadView[] =>
  store.openThreads() as unknown as ThreadView[];

interface EventView {
  event: string;
  eventId: string;
  contract: string;
  revision: string | number;
  reviewId: string;
  stepCount?: number;
  findings?: readonly unknown[];
  skipped?: { total: number; byReason: Record<string, number> };
  summary?: string | null;
  code?: string;
  cause?: string;
}

test('review provider contract is closed vocabulary and rejects malformed wiring', () => {
  assert.equal(SKILL_REVIEW_PROVIDER_CONTRACT, 'operon.skills.review-provider');
  assert.deepEqual(SKILL_REVIEW_EVENTS, {
    REQUESTED: 'operon.skills.review.requested',
    COMPLETED: 'operon.skills.review.completed',
    DEGRADED: 'operon.skills.review.degraded',
  });
  assert.deepEqual(SKILL_REVIEW_PROVIDER_ERRORS, {
    PROVIDER_INVALID: 'E_HITL_PROVIDER_INVALID',
    PROVIDER_ABSENT: 'E_HITL_PROVIDER_ABSENT',
    PROVIDER_FAILED: 'E_HITL_PROVIDER_FAILED',
  });
  assert.deepEqual(SKILL_REVIEW_SKIP_REASONS, ['anchor-drift', 'empty-body', 'invalid-finding']);

  const store = new ReviewStore();
  const invalid: unknown[] = [
    null, 'provider', 7, [],
    { name: 'only-name' },
    { review() { return { findings: [] }; } },
    { name: '', review() { return { findings: [] }; } },
    { name: 7, review() { return { findings: [] }; } },
    { name: 'ok', review: 7 },
    { name: 'ok', review() { return { findings: [] }; }, extra: true },
  ];
  for (const provider of invalid) {
    assert.throws(
      () => createSkillReview({ store, provider }),
      (error) => codeValue(error) === 'E_HITL_PROVIDER_INVALID'
        && error instanceof Error && error.name === 'SkillReviewError',
    );
  }
  assert.throws(
    () => createSkillReview({ store, onEvent: 'listener' }),
    (error) => codeValue(error) === REVIEW_ERRORS.DECISION_INVALID,
  );
  assert.throws(
    () => createSkillReview({ store, onEvent: null }),
    (error) => codeValue(error) === REVIEW_ERRORS.DECISION_INVALID,
  );
  const review = createSkillReview({
    store,
    provider: { name: 'ok', review() { return { findings: [] }; } },
    onEvent: () => {},
  });
  assert.equal(typeof review.review, 'function');
});

test('absent provider degrades with typed code and emits requested then degraded', async () => {
  const store = new ReviewStore();
  const events: EventView[] = [];
  const review = createSkillReview({ store, onEvent: (event: EventView) => events.push(event) });
  await assert.rejects(
    () => review.review(),
    (error) => codeValue(error) === REVIEW_ERRORS.STALE_DECISION,
  );

  const skill = candidate();
  review.submit(skill, { revision: 'r1', author: 'alice' });
  const outcome = await review.review();
  assert.equal(outcome.ok, false);
  assert.equal(outcome.degraded, true);
  assert.equal(outcome.code, 'E_HITL_PROVIDER_ABSENT');
  assert.equal(outcome.cause, 'no review provider is injected');
  assert.equal(outcome.reviewId, review.status().reviewId);
  assert.equal(outcome.revision, 'r1');
  assert.equal(outcome.digest, review.status().digest);
  assert.deepEqual(outcome.findings, []);
  assert.deepEqual(outcome.skipped, {
    total: 0,
    byReason: { 'anchor-drift': 0, 'empty-body': 0, 'invalid-finding': 0 },
  });
  assert.equal(outcome.summary, null);
  assert.equal(events.length, 2);
  assert.equal(events[0]!.event, 'operon.skills.review.requested');
  assert.equal(events[0]!.stepCount, 3);
  assert.equal(events[0]!.contract, 'operon.skills.review-provider');
  assert.equal(events[0]!.reviewId, outcome.reviewId);
  assert.equal(events[0]!.eventId, outcome.eventId);
  assert.equal(events[1]!.event, 'operon.skills.review.degraded');
  assert.equal(events[1]!.eventId, outcome.eventId);
  assert.equal(events[1]!.code, 'E_HITL_PROVIDER_ABSENT');
  assert.equal(events[1]!.cause, 'no review provider is injected');
  assert.equal(Object.isFrozen(events[0]), true);
  assert.equal(Object.isFrozen(events[1]), true);
  assert.equal(Object.isFrozen(outcome), true);

  const again = await review.review();
  assert.equal(again.eventId, outcome.eventId);
  assert.equal(events.length, 4);
  assert.equal(openThreads(store).length, 0);
  assert.equal(review.status().state, 'open');
  assert.equal(review.status().lastDecision, null);
  assert.equal(codeValue(review.register({ wiki: new SkillWiki() })), 'E_SKILL_REVIEW_REQUIRED');
});

test('provider findings normalize, annotate open review and keep the decision human', async () => {
  const store = new ReviewStore();
  const events: EventView[] = [];
  const skill = candidate();
  let seenRequest: unknown = null;
  const review = createSkillReview({
    store,
    onEvent: (event: EventView) => events.push(event),
    provider: {
      name: 'code-review',
      review: (request: unknown) => {
        seenRequest = request;
        return {
          summary: 'three findings and one pass',
          findings: [
            {
              pointer: '/steps/1', body: 'guard can be bypassed', severity: 'critical',
              rule: 'no-bypass', replacementStep: { op: 'verify', guard: 'amount <= cap' },
            },
            { pointer: '/steps/0', body: 'missing pagination', severity: undefined, rule: null, replacementStep: null },
            { pointer: '/steps/1', body: 'tie-break is implicit', severity: null, rule: undefined },
            { pointer: '/steps/2', body: 'record the id', extra: 'ignored' },
            null,
            'not a finding',
            [],
            { pointer: '/steps/x', body: 'drifted' },
            { pointer: 7, body: 'not a pointer' },
            { pointer: '/steps/9', body: 'out of range' },
            { pointer: '/steps/0', body: '   ' },
            { pointer: '/steps/0' },
            { pointer: '/steps/0', body: 'a', severity: 3 },
            { pointer: '/steps/0', body: 'b', severity: 'major', rule: 4 },
            { pointer: '/steps/0', body: 'c', severity: 'major', rule: 'r', replacementStep: 'text' },
            { pointer: '/steps/0', body: 'd', severity: 'major', rule: 'r', replacementStep: [] },
          ],
        };
      },
    },
  });
  review.submit(skill, { revision: 'r1', author: 'alice' });
  const context = { tenant: 't1', requestId: 'req-1' };
  const outcome = await review.review({ context });

  const request = seenRequest as {
    contract: string; skill: Skill; revision: string | number; reviewId: string; context: unknown;
  };
  assert.equal(request.contract, 'operon.skills.review-provider');
  assert.deepEqual(request.skill, skill);
  assert.equal(request.revision, 'r1');
  assert.equal(request.reviewId, review.status().reviewId);
  assert.deepEqual(request.context, context);
  assert.equal(Object.isFrozen(request), true);
  assert.equal(Object.isFrozen(request.skill), true);
  assert.equal(Object.isFrozen(request.context), true);

  assert.equal(outcome.ok, true);
  assert.equal(outcome.degraded, false);
  assert.equal(outcome.summary, 'three findings and one pass');
  assert.equal(outcome.findings.length, 4);
  assert.deepEqual(outcome.findings[0], {
    pointer: '/steps/1',
    body: 'guard can be bypassed',
    severity: 'critical',
    rule: 'no-bypass',
    replacementStep: { op: 'verify', guard: 'amount <= cap' },
  });
  assert.deepEqual(outcome.findings[1], {
    pointer: '/steps/0', body: 'missing pagination', severity: null, rule: null, replacementStep: null,
  });
  assert.deepEqual(outcome.findings[2], {
    pointer: '/steps/1', body: 'tie-break is implicit', severity: null, rule: null, replacementStep: null,
  });
  assert.equal((outcome.findings[3] as { extra?: unknown }).extra, undefined);
  assert.equal(Object.isFrozen(outcome.findings[0]), true);
  assert.equal(Object.isFrozen(outcome.findings[0]!.replacementStep), true);
  assert.equal(outcome.skipped.total, 12);
  assert.deepEqual(outcome.skipped.byReason, {
    'anchor-drift': 3, 'empty-body': 2, 'invalid-finding': 7,
  });
  assert.equal(Object.isFrozen(outcome.skipped), true);
  assert.equal(Object.isFrozen(outcome.skipped.byReason), true);

  const threads = openThreads(store);
  assert.equal(threads.length, 4);
  assert.deepEqual(threads.map((thread) => thread.anchor.line), [2, 1, 2, 3]);

  assert.equal(events.length, 2);
  assert.equal(events[0]!.event, 'operon.skills.review.requested');
  assert.equal(events[1]!.event, 'operon.skills.review.completed');
  assert.equal(events[1]!.eventId, outcome.eventId);
  assert.equal(events[1]!.summary, 'three findings and one pass');
  assert.equal(events[1]!.findings!.length, 4);
  assert.deepEqual(events[1]!.skipped, outcome.skipped);
  assert.equal(Object.isFrozen(events[1]), true);

  assert.equal(review.status().state, 'open');
  assert.equal(review.status().lastDecision, null);
  assert.equal(review.status().annotations.length, 4);
  assert.equal(review.status().decisions.length, 0);
  const wiki = new SkillWiki();
  assert.equal(codeValue(review.register({ wiki })), 'E_SKILL_REVIEW_REQUIRED');
  review.decide({
    decision: 'approve', actor: 'bob', expectedRevision: 'r1', expectedDigest: review.status().digest,
  });
  const registered = review.register({ wiki }) as { ok?: boolean };
  assert.equal(registered.ok, true);
  assert.equal(wiki.list().length, 1);
});

test('async providers, summary variants and deterministic event ids', async () => {
  const skill = candidate();
  const store = new ReviewStore();
  const review = createSkillReview({
    store,
    provider: { name: 'async-review', review: async () => ({ findings: [] }) },
  });
  review.submit(skill, { revision: 'r1', author: 'alice' });
  const first = await review.review();
  assert.equal(first.ok, true);
  assert.equal(first.summary, null);
  assert.deepEqual(first.findings, []);
  assert.equal(first.skipped.total, 0);

  const mirror = createSkillReview({
    store: new ReviewStore(),
    provider: { name: 'sync-review', review: () => ({ findings: [], summary: null }) },
  });
  mirror.submit(candidate(), { revision: 'r1', author: 'alice' });
  const second = await mirror.review();
  assert.equal(second.eventId, first.eventId);
  assert.equal(second.ok, true);
  assert.equal(second.summary, null);

  const shifted = createSkillReview({
    store: new ReviewStore(),
    provider: { name: 'sync-review', review: () => ({ findings: [], summary: '' }) },
  });
  shifted.submit(candidate(), { revision: 'r2', author: 'alice' });
  const third = await shifted.review();
  assert.notEqual(third.eventId, first.eventId);
  assert.equal(third.summary, '');
});

test('provider throws, rejects and malformed results degrade without annotations', async () => {
  const store = new ReviewStore();
  const events: EventView[] = [];
  let next: () => unknown = () => ({ findings: [] });
  const review = createSkillReview({
    store,
    onEvent: (event: EventView) => events.push(event),
    provider: { name: 'flaky', review: () => next() },
  });
  const skill = candidate();
  review.submit(skill, { revision: 'r1', author: 'alice' });

  const cases: Array<[() => unknown, string]> = [
    [() => { throw new Error('boom'); }, 'boom'],
    [() => { throw 'plain-failure'; }, 'plain-failure'],
    [async () => { throw new Error('async boom'); }, 'async boom'],
    [() => null, 'provider result must be an object with a findings array'],
    [() => [], 'provider result must be an object with a findings array'],
    [() => ({ status: 'done' }), 'provider result must be an object with a findings array'],
    [() => ({ findings: 'nope' }), 'provider result must be an object with a findings array'],
    [() => ({ findings: [], summary: 7 }), 'provider summary must be a string when present'],
  ];
  for (const [implementation, cause] of cases) {
    next = implementation;
    const outcome = await review.review();
    assert.equal(outcome.ok, false);
    assert.equal(outcome.degraded, true);
    assert.equal(outcome.code, 'E_HITL_PROVIDER_FAILED');
    assert.equal(outcome.cause, cause);
    assert.equal(outcome.summary, null);
    assert.deepEqual(outcome.findings, []);
    assert.equal(outcome.eventId, events[0]!.eventId);
  }
  assert.equal(events.length, cases.length * 2 + 0);
  for (let index = 0; index < events.length; index += 2) {
    assert.equal(events[index]!.event, 'operon.skills.review.requested');
    assert.equal(events[index + 1]!.event, 'operon.skills.review.degraded');
    assert.equal(events[index + 1]!.code, 'E_HITL_PROVIDER_FAILED');
    assert.equal(events[index + 1]!.eventId, events[index]!.eventId);
  }
  assert.equal(openThreads(store).length, 0);
  assert.equal(review.status().state, 'open');
  assert.equal(review.status().lastDecision, null);
  const wiki = new SkillWiki();
  assert.equal(codeValue(review.register({ wiki })), 'E_SKILL_REVIEW_REQUIRED');
  assert.equal(wiki.list().length, 0);
});
