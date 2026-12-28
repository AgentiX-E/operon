import test from 'node:test';
import assert from 'node:assert/strict';
import { REVIEW_DECISIONS, REVIEW_ERRORS, SKILL_ERRORS, SKILL_REVIEW_FILE } from '@agentix-e/operon-specs';
import { agent as __agent } from '@agentix-e/operon-runtime';
const { ReviewStore } = __agent;
import { skills as __skills } from '@agentix-e/operon-runtime';
const { SkillWiki, canonical, createSkillReview } = __skills;
import {
  HOST_ERRORS, REVIEW_BOARD_PENDING_MAX, createSkillReviewHost,
} from '../dist/index.js';

interface HostLike {
  apply(input: unknown): SnapshotLike;
  snapshot(): SnapshotLike;
  register(): unknown;
}

interface ThreadLike {
  id: string;
  status: string;
  anchor: { file: string; line: number; quote: string };
  replies: { author: string | null; body: string }[];
  resolvedBy: string | null;
}

interface SnapshotLike {
  reviewId: string;
  revision: string | number;
  digest: string;
  status: string;
  agentAlive: boolean;
  openCount: number;
  files: unknown[];
  threads: ThreadLike[];
}

const candidate = () => ({
  path: ['refund', 'policy'],
  name: 'refund.policy',
  steps: [
    { op: 'fetch', tool: 'orders.get' },
    { op: 'verify', guard: 'amount <= limit' },
    { op: 'post', tool: 'refunds.create' },
  ],
});

const codeIs = (code: string) => (error: unknown): boolean =>
  error instanceof Error && (error as { code?: unknown }).code === code;

const codeMessage = (code: string, part: string) => (error: unknown): boolean =>
  error instanceof Error && (error as { code?: unknown }).code === code && error.message.includes(part);

function hostFor(options: { skill?: ReturnType<typeof candidate>; revision?: unknown; author?: unknown; reviewId?: string } = {}) {
  const skill = options.skill ?? candidate();
  const store = new ReviewStore();
  const flow = createSkillReview({ store, reviewId: options.reviewId ?? 'skill-rv' });
  const wiki = new SkillWiki();
  const host = createSkillReviewHost({
    flow, wiki, skill, revision: options.revision ?? 'r1', author: options.author ?? 'alice',
  }) as unknown as HostLike;
  return { skill, store, flow, wiki, host };
}

test('a skill review host drives the injected skill review flow and exposes a board snapshot', () => {
  const { skill, flow, host } = hostFor();

  const initial = host.snapshot();
  assert.equal(initial.reviewId, 'skill-rv');
  assert.equal(initial.revision, 'r1');
  assert.match(initial.digest, /^[0-9a-f]{64}$/);
  assert.equal(initial.status, 'open');
  assert.equal(initial.agentAlive, true);
  assert.equal(initial.openCount, 0);
  assert.deepEqual(initial.files, []);
  assert.deepEqual(initial.threads, []);
  assert.equal(Object.isFrozen(initial), true);
  assert.equal(Object.isFrozen(initial.threads), true);
  assert.notEqual(host.snapshot(), initial);

  const ref = () => {
    const snap = host.snapshot();
    return { reviewId: snap.reviewId, revision: snap.revision, digest: snap.digest };
  };
  const act = (actionId: string, args: Record<string, unknown>, actor: string | null = 'bob') =>
    host.apply({ actionId, args: { viewId: 'skill.candidate', ...ref(), ...args }, actor });

  const threaded = act('review.thread', { file: SKILL_REVIEW_FILE, line: 2, body: 'tighten the guard' });
  assert.equal(threaded.threads.length, 1);
  assert.equal(threaded.openCount, 1);
  assert.deepEqual(threaded.threads[0], {
    id: 'th-1',
    status: 'open',
    anchor: { file: SKILL_REVIEW_FILE, line: 2, quote: canonical(skill.steps[1]) },
    replies: [{ author: 'bob', body: 'tighten the guard' }],
    resolvedBy: null,
  });
  assert.equal(Object.isFrozen(threaded.threads[0]), true);
  assert.equal(Object.isFrozen(threaded.threads[0]!.anchor), true);
  assert.equal(Object.isFrozen(threaded.threads[0]!.replies), true);
  assert.equal(Object.isFrozen(threaded.threads[0]!.replies[0]), true);

  const pending = act('review.pending', {
    threads: [
      { file: SKILL_REVIEW_FILE, line: 1, body: 'pin the order id' },
      { file: SKILL_REVIEW_FILE, line: 3, body: 'check the refund id' },
    ],
  }, 'carol');
  assert.equal(pending.threads.length, 3);
  assert.equal(pending.openCount, 3);
  assert.deepEqual(pending.threads.slice(1).map((thread) => [thread.id, thread.anchor.line, thread.replies[0]!.author]), [
    ['th-2', 1, 'carol'], ['th-3', 3, 'carol'],
  ]);
  assert.equal(pending.threads[2]!.anchor.quote, canonical(skill.steps[2]));

  const replied = act('review.reply', { threadId: 'th-1', body: 'done' }, 'dave');
  assert.deepEqual(replied.threads[0]!.replies[1], { author: 'dave', body: 'done' });
  const anonymous = act('review.reply', { threadId: 'th-1', body: 'noted' }, null);
  assert.deepEqual(anonymous.threads[0]!.replies[2], { author: null, body: 'noted' });

  const resolved = act('review.resolve', { threadId: 'th-2' }, 'erin');
  assert.equal(resolved.threads[1]!.status, 'closed');
  assert.equal(resolved.threads[1]!.resolvedBy, 'erin');
  assert.equal(resolved.openCount, 2);

  const commented = act('review.decide', { decision: 'comment', note: 'taking a look' }, 'frank');
  assert.equal(commented.status, 'open');
  assert.equal(flow.status().state, 'commented');

  const changes = act('review.decide', { decision: 'request-changes', note: 'add a price cap' });
  assert.equal(changes.status, 'changes-requested');
  assert.equal(flow.status().state, 'changes-requested');
  assert.throws(() => act('review.decide', { decision: 'approve' }),
    codeMessage(HOST_ERRORS.REVIEW, 'only an open review accepts a decision'));

  const second = hostFor({ reviewId: 'skill-rv-2' });
  const secondRef = () => {
    const snap = second.host.snapshot();
    return { reviewId: snap.reviewId, revision: snap.revision, digest: snap.digest };
  };
  const actSecond = (actionId: string, args: Record<string, unknown>, actor: string | null = 'bob') =>
    second.host.apply({ actionId, args: { viewId: 'skill.candidate', ...secondRef(), ...args }, actor });

  assert.deepEqual(second.host.register(), { ok: false, code: SKILL_ERRORS.E_SKILL_REVIEW_REQUIRED });
  assert.equal(second.wiki.list().length, 0);
  assert.throws(() => actSecond('review.decide', { decision: 'approve' }, 'alice'), codeIs(REVIEW_ERRORS.SELF_REVIEW));
  assert.equal(second.host.snapshot().status, 'open');
  assert.throws(() => actSecond('review.decide', { decision: 'request-changes' }), codeIs(REVIEW_ERRORS.DECISION_INVALID));
  assert.equal(second.host.snapshot().status, 'open');

  const approved = actSecond('review.decide', { decision: 'approve' }, 'bob');
  assert.equal(approved.status, 'approved');
  assert.equal(second.flow.status().state, 'approved');
  assert.throws(() => actSecond('review.decide', { decision: 'approve' }),
    codeMessage(HOST_ERRORS.REVIEW, 'only an open review accepts a decision'));

  const registered = second.host.register() as {
    ok: boolean; reviewId: string; node: { name?: string; digest?: string };
  };
  assert.equal(registered.ok, true);
  assert.equal(registered.reviewId, 'skill-rv-2');
  assert.equal(registered.node.name, skill.name);
  assert.equal(second.wiki.list().length, 1);
  const again = second.host.register() as { ok: boolean; node: { digest?: string } };
  assert.equal(again.ok, true);
  assert.equal(again.node.digest, registered.node.digest);
  assert.equal(second.wiki.list().length, 1);
});

test('a skill review host validates wiring and action inputs before touching the flow', () => {
  const skill = candidate();
  const wiki = new SkillWiki();
  const freshFlow = () => createSkillReview({ store: new ReviewStore() });

  assert.throws(() => createSkillReviewHost(null as unknown as Parameters<typeof createSkillReviewHost>[0]),
    codeMessage(HOST_ERRORS.INPUT, 'needs an options object'));
  for (const flowValue of [undefined, null, 'flow', 7, []]) {
    assert.throws(() => createSkillReviewHost({ flow: flowValue, wiki, skill, revision: 'r1' }),
      codeMessage(HOST_ERRORS.INPUT, 'needs an injected review flow'));
  }
  for (const method of ['submit', 'annotate', 'reply', 'resolve', 'decide', 'register', 'status']) {
    const partial: Record<string, unknown> = {
      submit() {}, annotate() {}, reply() {}, resolve() {}, decide() {}, register() {}, status() {},
    };
    delete partial[method];
    assert.throws(() => createSkillReviewHost({ flow: partial, wiki, skill, revision: 'r1' }),
      codeMessage(HOST_ERRORS.INPUT, `needs ${method}()`));
  }
  for (const badWiki of [undefined, null, 'wiki', 7, [], {}, { put: 1 }]) {
    assert.throws(() => createSkillReviewHost({ flow: freshFlow(), wiki: badWiki, skill, revision: 'r1' }),
      codeMessage(HOST_ERRORS.INPUT, 'wiki with put()'));
  }
  for (const badSkill of [undefined, null, 'skill', [], {}, { steps: 'x' }, { steps: [] },
    { steps: [null] }, { steps: [[]] }, { steps: [42] }]) {
    assert.throws(() => createSkillReviewHost({ flow: freshFlow(), wiki, skill: badSkill, revision: 'r1' }),
      codeMessage(HOST_ERRORS.INPUT, 'non-empty array of step objects'));
  }
  for (const badRevision of [undefined, null, '', -1, 1.5, true, {}]) {
    assert.throws(() => createSkillReviewHost({ flow: freshFlow(), wiki, skill, revision: badRevision }),
      codeMessage(HOST_ERRORS.INPUT, 'non-empty string or a non-negative integer'));
  }
  for (const badAuthor of [5, {}, []]) {
    assert.throws(() => createSkillReviewHost({ flow: freshFlow(), wiki, skill, revision: 'r1', author: badAuthor }),
      codeMessage(HOST_ERRORS.INPUT, 'author is a string or null'));
  }
  const zero = hostFor({ revision: 0, author: null });
  assert.equal(zero.host.snapshot().revision, 0);
  assert.equal(zero.host.snapshot().status, 'open');

  const store = new ReviewStore();
  const flow = createSkillReview({ store, reviewId: 'rv' });
  const host = createSkillReviewHost({ flow, wiki: new SkillWiki(), skill, revision: 'r1', author: 'alice' }) as unknown as HostLike;
  const snap = host.snapshot();
  const context = { viewId: 'skill.candidate', reviewId: snap.reviewId, revision: snap.revision, digest: snap.digest };

  for (const badInput of [null, 'action', 7, []]) {
    assert.throws(() => host.apply(badInput), codeMessage(HOST_ERRORS.INPUT, 'action is an object'));
  }
  assert.throws(() => host.apply({}), codeMessage(HOST_ERRORS.INPUT, 'needs an actionId'));
  assert.throws(() => host.apply({ actionId: 'review.thread' }), codeMessage(HOST_ERRORS.INPUT, 'needs args'));
  assert.throws(() => host.apply({ actionId: 'review.thread', args: context, actor: 7 }),
    codeMessage(HOST_ERRORS.INPUT, 'actor is a string or null'));
  assert.throws(() => host.apply({ actionId: 'review.unknown', args: context }),
    codeMessage(HOST_ERRORS.REVIEW, 'unsupported review action review.unknown'));
  for (const bad of [{ reviewId: 'other' }, { revision: 'r2' }, { digest: 'other' }]) {
    assert.throws(() => host.apply({
      actionId: 'review.thread',
      args: { ...context, file: SKILL_REVIEW_FILE, line: 1, body: 'x', ...bad },
    }), codeMessage(HOST_ERRORS.REVIEW, 'stale review snapshot'));
  }
  assert.throws(() => host.apply({
    actionId: 'review.thread',
    args: { file: SKILL_REVIEW_FILE, line: 1, body: 'x' },
  }), codeMessage(HOST_ERRORS.REVIEW, 'stale review snapshot'));

  const threadArgs = { ...context, file: SKILL_REVIEW_FILE, line: 1, body: 'note' };
  const threadFailures: [Record<string, unknown>, string][] = [
    [{ ...threadArgs, file: '' }, 'needs a file'],
    [{ ...threadArgs, file: undefined }, 'needs a file'],
    [{ ...threadArgs, file: 'other.ts' }, 'anchors to skill.steps'],
    [{ ...threadArgs, line: 0 }, 'line within the candidate steps'],
    [{ ...threadArgs, line: 1.5 }, 'line within the candidate steps'],
    [{ ...threadArgs, line: '1' }, 'line within the candidate steps'],
    [{ ...threadArgs, line: 4 }, 'line within the candidate steps'],
    [{ ...threadArgs, line: undefined }, 'line within the candidate steps'],
    [{ ...threadArgs, body: '   ' }, 'needs a non-blank body'],
    [{ ...threadArgs, body: 7 }, 'needs a non-blank body'],
  ];
  for (const [args, message] of threadFailures) {
    assert.throws(() => host.apply({ actionId: 'review.thread', args, actor: 'bob' }),
      codeMessage(HOST_ERRORS.REVIEW, message));
  }
  assert.equal(host.snapshot().threads.length, 0);

  const pendingArgs = (threads: unknown) => ({ ...context, threads });
  for (const bad of [undefined, null, 'x', [], {}]) {
    assert.throws(() => host.apply({ actionId: 'review.pending', args: pendingArgs(bad), actor: 'bob' }),
      codeMessage(HOST_ERRORS.REVIEW, 'needs a non-empty threads array'));
  }
  const tooMany = Array.from({ length: REVIEW_BOARD_PENDING_MAX + 1 }, () => ({
    file: SKILL_REVIEW_FILE, line: 1, body: 'x',
  }));
  assert.throws(() => host.apply({ actionId: 'review.pending', args: pendingArgs(tooMany), actor: 'bob' }),
    codeMessage(HOST_ERRORS.REVIEW, 'at most'));
  const pendingFailures: [unknown, string][] = [
    [[null], 'pending thread is an object'],
    [[{ file: SKILL_REVIEW_FILE, line: 1, body: 'a' }, { file: SKILL_REVIEW_FILE, line: 1, body: 'b' }],
      'pending thread anchors are unique'],
    [[{ file: SKILL_REVIEW_FILE, line: 1, body: 'a' }, { file: SKILL_REVIEW_FILE, line: 9, body: 'b' }],
      'line within the candidate steps'],
  ];
  for (const [threads, message] of pendingFailures) {
    assert.throws(() => host.apply({ actionId: 'review.pending', args: pendingArgs(threads), actor: 'bob' }),
      codeMessage(HOST_ERRORS.REVIEW, message));
  }
  assert.equal(host.snapshot().threads.length, 0);

  const opened = host.apply({ actionId: 'review.thread', args: threadArgs, actor: 'bob' });
  assert.equal(opened.threads.length, 1);
  const replyFailures: [Record<string, unknown>, string][] = [
    [{ ...context }, 'needs a threadId'],
    [{ ...context, threadId: '', body: 'x' }, 'needs a threadId'],
    [{ ...context, threadId: 'th-1' }, 'needs a non-blank body'],
    [{ ...context, threadId: 'th-1', body: '  ' }, 'needs a non-blank body'],
    [{ ...context, threadId: 'th-1', body: 7 }, 'needs a non-blank body'],
  ];
  for (const [args, message] of replyFailures) {
    assert.throws(() => host.apply({ actionId: 'review.reply', args, actor: 'bob' }),
      codeMessage(HOST_ERRORS.REVIEW, message));
  }
  assert.throws(() => host.apply({
    actionId: 'review.reply', args: { ...context, threadId: 'th-9', body: 'x' }, actor: 'bob',
  }), codeIs(REVIEW_ERRORS.UNKNOWN_THREAD));
  for (const args of [{ ...context }, { ...context, threadId: '' }]) {
    assert.throws(() => host.apply({ actionId: 'review.resolve', args, actor: 'bob' }),
      codeMessage(HOST_ERRORS.REVIEW, 'needs a threadId'));
  }
  assert.throws(() => host.apply({
    actionId: 'review.resolve', args: { ...context, threadId: 'th-9' }, actor: 'bob',
  }), codeIs(REVIEW_ERRORS.UNKNOWN_THREAD));
  host.apply({ actionId: 'review.resolve', args: { ...context, threadId: 'th-1' }, actor: 'bob' });
  assert.throws(() => host.apply({
    actionId: 'review.reply', args: { ...context, threadId: 'th-1', body: 'x' }, actor: 'bob',
  }), codeIs(REVIEW_ERRORS.THREAD_CLOSED));
  assert.throws(() => host.apply({
    actionId: 'review.resolve', args: { ...context, threadId: 'th-1' }, actor: 'bob',
  }), codeIs(REVIEW_ERRORS.THREAD_CLOSED));

  for (const decision of ['reject', undefined, 7]) {
    assert.throws(() => host.apply({
      actionId: 'review.decide', args: { ...context, decision }, actor: 'bob',
    }), codeMessage(HOST_ERRORS.REVIEW, 'a decision is one of'));
  }
  assert.throws(() => host.apply({
    actionId: 'review.decide', args: { ...context, decision: 'approve', note: 7 }, actor: 'bob',
  }), codeMessage(HOST_ERRORS.REVIEW, 'decision note is a string when present'));
  assert.throws(() => host.apply({
    actionId: 'review.decide', args: { ...context, decision: 'request-changes' }, actor: 'bob',
  }), codeIs(REVIEW_ERRORS.DECISION_INVALID));
  assert.equal(host.snapshot().status, 'open');
  assert.deepEqual(REVIEW_DECISIONS, ['approve', 'request-changes', 'comment']);
});
