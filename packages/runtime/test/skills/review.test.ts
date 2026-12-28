import test from 'node:test';
import assert from 'node:assert/strict';
import { REVIEW_DECISIONS, REVIEW_ERRORS, SKILL_ERRORS } from '@agentix-e/operon-specs';
import { agent as __agent } from '@agentix-e/operon-runtime';
const { ReviewStore } = __agent;
type ReviewStore = __agent.ReviewStore;
import type { Skill, SkillStep } from '../../dist/skills/types.js';
import { SkillWiki } from '../../dist/skills/wiki.js';
import { canonical } from '../../dist/skills/hash.js';
import {
  SKILL_REVIEW_FILE, SKILL_REVIEW_STATES, SkillReviewError, skillReviewFiles, createSkillReview,
} from '../../dist/skills/review.js';

const candidate = (): Skill => ({
  path: ['refund', 'policy'],
  name: 'refund.policy',
  steps: [
    { op: 'fetch', tool: 'orders.get' },
    { op: 'verify', guard: 'amount <= limit' },
    { op: 'post', tool: 'refunds.create' },
  ],
});

const codeOf = (code: string) => (error: unknown): boolean =>
  error instanceof SkillReviewError && error.code === code;
const codeValue = (value: unknown): string | undefined => (value as { code?: string }).code;

interface ThreadView {
  anchor: { file: string; line: number; quote: string };
}
const openThreads = (store: ReviewStore): ThreadView[] =>
  store.openThreads() as unknown as ThreadView[];
const storeDecisions = (store: ReviewStore): unknown[] =>
  (store as unknown as { decisions: unknown[] }).decisions;

interface RegisteredNode {
  name?: string;
  digest?: string;
}
interface RegisteredView {
  ok: boolean;
  reviewId: string | null;
  node: RegisteredNode;
}
const registeredView = (result: unknown): RegisteredView => result as unknown as RegisteredView;

interface AppliedProposal {
  ok: boolean;
  proposalId: string;
  revision: string | number | null;
  digest: string | null;
  before: SkillStep[];
  after: SkillStep[];
}
const proposalView = (result: unknown): AppliedProposal => result as unknown as AppliedProposal;

test('skill review maps candidate steps to pointer-addressable lines and validates wiring', () => {
  const skill = candidate();
  const files = skillReviewFiles(skill);
  assert.equal(files.length, 1);
  assert.equal(files[0]!.path, SKILL_REVIEW_FILE);
  assert.deepEqual(files[0]!.content.split('\n'), skill.steps.map(canonical));
  assert.deepEqual(SKILL_REVIEW_STATES, ['idle', 'open', 'approved', 'changes-requested', 'commented']);

  assert.throws(() => skillReviewFiles(null as unknown as Skill), (err) => codeValue(err) === REVIEW_ERRORS.DECISION_INVALID);
  assert.throws(() => skillReviewFiles({ steps: 'x' } as unknown as Skill), (err) => codeValue(err) === REVIEW_ERRORS.DECISION_INVALID);
  assert.throws(() => skillReviewFiles({ steps: [] } as unknown as Skill), (err) => codeValue(err) === REVIEW_ERRORS.DECISION_INVALID);
  assert.throws(() => skillReviewFiles({ steps: [{ op: 'fetch' }, null] } as unknown as Skill), (err) => codeValue(err) === REVIEW_ERRORS.DECISION_INVALID);

  assert.throws(() => createSkillReview(), (err) => codeValue(err) === REVIEW_ERRORS.DECISION_INVALID);
  const store = new ReviewStore();
  assert.throws(() => createSkillReview({ store: { open() {}, addThread() {} } }),
    (err) => codeValue(err) === REVIEW_ERRORS.DECISION_INVALID);
  assert.throws(() => createSkillReview({ store: { open() {}, decide() {} } }),
    (err) => codeValue(err) === REVIEW_ERRORS.DECISION_INVALID);
  assert.throws(() => createSkillReview({ store: { addThread() {}, decide() {} } }),
    (err) => codeValue(err) === REVIEW_ERRORS.DECISION_INVALID);
  assert.throws(() => createSkillReview({ store: { ...store } }),
    (err) => codeValue(err) === REVIEW_ERRORS.DECISION_INVALID);
  assert.throws(() => createSkillReview({ store: { open() {}, addThread() {}, decide() {}, resolve() {}, threads: [] } }),
    (err) => codeValue(err) === REVIEW_ERRORS.DECISION_INVALID && (err as Error).message.includes('needs reply()'));
  assert.throws(() => createSkillReview({ store: { open() {}, addThread() {}, reply() {}, decide() {}, threads: [] } }),
    (err) => codeValue(err) === REVIEW_ERRORS.DECISION_INVALID && (err as Error).message.includes('needs resolve()'));
  assert.throws(() => createSkillReview({ store: { open() {}, addThread() {}, reply() {}, resolve() {}, decide() {} } }),
    (err) => codeValue(err) === REVIEW_ERRORS.DECISION_INVALID && (err as Error).message.includes('needs threads'));
  assert.throws(() => createSkillReview({ store, reviewId: '' }),
    (err) => codeValue(err) === REVIEW_ERRORS.DECISION_INVALID);
  assert.throws(() => createSkillReview({ store, reviewId: 7 } as unknown as Parameters<typeof createSkillReview>[0]),
    (err) => codeValue(err) === REVIEW_ERRORS.DECISION_INVALID);

  const review = createSkillReview({ store });
  assert.equal(review.status().state, 'idle');
  assert.equal(review.status().reviewId, null);
  const named = createSkillReview({ store: new ReviewStore(), reviewId: 'rv-7' });
  assert.equal(named.submit(skill, { revision: 'r1', author: 'alice' }).reviewId, 'rv-7');
});

test('RV-S1 candidate annotations resolve /steps/N pointers and reject out-of-range pointers', () => {
  const skill = candidate();
  const store = new ReviewStore();
  const review = createSkillReview({ store });
  const opened = review.submit(skill, { revision: 'r1', author: 'alice' });
  assert.equal(opened.revision, 'r1');
  assert.equal(opened.steps, 3);
  assert.match(opened.digest, /^[0-9a-f]{64}$/);
  assert.match(opened.reviewId!, /^skill-review:[0-9a-f]{24}$/);
  assert.equal(opened.reviewId, `skill-review:${opened.reviewId!.split(':')[1]}`);
  assert.match(review.status().skillDigest!, /^[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(opened), true);
  assert.equal(review.status().state, 'open');

  const last = review.annotate({ pointer: '/steps/2', body: 'check the refund cap here', author: 'bob' });
  assert.equal(last.pointer, '/steps/2');
  assert.equal(last.revision, 'r1');
  assert.equal(last.threadId, 'th-1');
  const first = review.annotate({ pointer: '/steps/0', body: 'pin the order id', author: 'bob' });
  assert.equal(first.threadId, 'th-2');
  const open = openThreads(store);
  assert.equal(open.length, 2);
  assert.equal(open[0]!.anchor.file, SKILL_REVIEW_FILE);
  assert.equal(open[0]!.anchor.line, 3);
  assert.equal(open[0]!.anchor.quote, canonical(skill.steps[2]));
  assert.equal(open[1]!.anchor.line, 1);

  for (const pointer of ['/steps/3', '/steps/99', '/steps/', '/steps/-1', '/steps/01', 'steps/0',
    '/steps/0/op', '/ops/0', '', null, 3]) {
    assert.throws(() => review.annotate({ pointer, body: 'x' } as unknown as Parameters<typeof review.annotate>[0]), codeOf(REVIEW_ERRORS.ANCHOR_DRIFT), `pointer ${String(pointer)}`);
  }
  for (const body of ['', '   ', null, 7]) {
    assert.throws(() => review.annotate({ pointer: '/steps/1', body } as unknown as Parameters<typeof review.annotate>[0]), codeOf(REVIEW_ERRORS.DECISION_INVALID), `body ${String(body)}`);
  }
  assert.equal(store.openThreads().length, 2, 'refused annotations are not opened');

  const fresh = createSkillReview({ store: new ReviewStore() });
  assert.throws(() => fresh.annotate({ pointer: '/steps/0', body: 'x' }),
    codeOf(REVIEW_ERRORS.STALE_DECISION));

  assert.throws(() => fresh.submit(null as unknown as Skill, { revision: 'r1' }), codeOf(REVIEW_ERRORS.DECISION_INVALID));
  assert.throws(() => fresh.submit({ steps: [[]] } as unknown as Skill, { revision: 'r1' }), codeOf(REVIEW_ERRORS.DECISION_INVALID));
  assert.throws(() => fresh.submit({ steps: [1] } as unknown as Skill, { revision: 'r1' }), codeOf(REVIEW_ERRORS.DECISION_INVALID));
  for (const revision of [undefined, null, '', -1, 1.5, true, {}]) {
    assert.throws(() => fresh.submit(skill, { revision } as unknown as Parameters<typeof fresh.submit>[1]), codeOf(REVIEW_ERRORS.DECISION_INVALID));
  }
  const zero = fresh.submit(skill, { revision: 0 });
  assert.equal(zero.revision, 0);
});

test('a new skill revision carries or orphans annotations through the shared review state machine', () => {
  const store = new ReviewStore();
  const review = createSkillReview({ store, reviewId: 'skill-rv' });
  const first = candidate();
  review.submit(first, { revision: 'r1', author: 'alice' });
  review.annotate({ pointer: '/steps/2', body: 'cap check', author: 'bob' });
  review.annotate({ pointer: '/steps/1', body: 'tighten guard', author: 'bob' });

  const second = {
    ...first,
    steps: [
      { op: 'fetch', tool: 'orders.get' },
      { op: 'verify', guard: 'amount <= limit' },
      { op: 'post', tool: 'refunds.create', retry: false },
    ],
  };
  const moved = review.submit(second, { revision: 'r2', author: 'alice' });
  assert.equal(moved.carried, 1, 'the annotation on the unchanged step is carried');
  assert.equal(moved.orphaned, 1, 'the changed step quote no longer resolves');
  assert.equal(store.openThreads().length, 1);
  assert.equal(openThreads(store)[0]!.anchor.line, 2);
  assert.equal(store.orphanedThreads().length, 1);

  const third = { ...first, steps: [first.steps[0]!, first.steps[1]!, { op: 'emit', tool: 'refunds.create' }] };
  const proof = { reviewId: 'skill-rv' };
  assert.equal(review.submit(third, { revision: 'r3', author: 'alice' }).carried, 1);
  review.annotate({ pointer: '/steps/2', body: 'emit is new' });
  const back = review.submit(first, { revision: 'r1', author: 'alice' });
  assert.equal(back.revision, 'r1');
  assert.equal(store.orphanedThreads().length, 2);
  assert.equal(proof.reviewId, review.status().reviewId);
});

test('RV-S2 registration is gated on an approval of the exact reviewed candidate', () => {
  const skill = candidate();
  const store = new ReviewStore();
  const review = createSkillReview({ store });
  const wiki = new SkillWiki();

  assert.deepEqual(review.register({ wiki }), { ok: false, code: SKILL_ERRORS.E_SKILL_REVIEW_REQUIRED });
  assert.equal(wiki.list().length, 0);
  review.submit(skill, { revision: 'r1', author: 'alice' });
  assert.equal(codeValue(review.register({ wiki })), 'E_SKILL_REVIEW_REQUIRED');

  review.decide({ decision: 'request-changes', note: 'add a cap guard', actor: 'bob', expectedRevision: 'r1',
    expectedDigest: review.status().digest });
  assert.equal(review.status().state, 'changes-requested');
  assert.equal(codeValue(review.register({ wiki })), 'E_SKILL_REVIEW_REQUIRED');
  assert.equal(wiki.list().length, 0);

  const digestBefore = review.status().digest;
  const decided = review.decide({ decision: 'approve', actor: 'bob', expectedRevision: 'r1', expectedDigest: digestBefore });
  assert.equal(decided.ok, true);
  assert.equal(decided.decision.decision, 'approve');
  assert.equal(decided.decision.revision, 'r1');
  assert.equal(decided.decision.digest, digestBefore);
  assert.equal(review.status().state, 'approved');
  assert.equal(review.status().lastDecision!.decision, 'approve');

  const mutated = candidate();
  mutated.steps[2] = { op: 'post', tool: 'refunds.create', extra: true };
  assert.equal(codeValue(review.register({ wiki, skill: mutated })), 'E_SKILL_REVIEW_REQUIRED');
  assert.equal(wiki.list().length, 0);

  const registered = registeredView(review.register({ wiki }));
  assert.equal(registered.ok, true);
  assert.equal(registered.reviewId, review.status().reviewId);
  assert.equal(registered.node.name, skill.name);
  assert.equal(wiki.list().length, 1);
  const again = registeredView(review.register({ wiki, skill }));
  assert.equal(again.ok, true);
  assert.equal(again.node.digest, registered.node.digest);
  assert.equal(wiki.list().length, 1);

  const next = { ...skill, steps: [...skill.steps, { op: 'emit', tool: 'refunds.created' }] };
  review.submit(next, { revision: 'r2', author: 'alice' });
  assert.equal(review.status().state, 'open');
  assert.equal(review.status().lastDecision, null);
  assert.equal(codeValue(review.register({ wiki })), 'E_SKILL_REVIEW_REQUIRED');

  assert.throws(() => review.register({}), codeOf(REVIEW_ERRORS.DECISION_INVALID));
  assert.throws(() => review.register({ wiki: {} }), codeOf(REVIEW_ERRORS.DECISION_INVALID));
});

test('RV-S4 decisions require a reason unless they approve and bind the reviewed revision digest', () => {
  const skill = candidate();
  const store = new ReviewStore();
  const review = createSkillReview({ store });
  assert.throws(() => review.decide({ decision: 'approve', actor: 'bob' }), codeOf(REVIEW_ERRORS.STALE_DECISION));

  review.submit(skill, { revision: 'r1', author: 'alice' });
  const digest = review.status().digest;
  for (const decision of ['request-changes', 'comment']) {
    for (const note of [undefined, '', '   ', null, 5]) {
      assert.throws(() => review.decide({ decision, note, actor: 'bob', expectedRevision: 'r1', expectedDigest: digest } as unknown as Parameters<typeof review.decide>[0]),
        codeOf(REVIEW_ERRORS.DECISION_INVALID), `${decision} note ${String(note)}`);
    }
  }
  assert.equal(storeDecisions(store).length, 0);
  for (const decision of ['reject', 'ship', undefined, null]) {
    assert.throws(() => review.decide({ decision, note: 'why', actor: 'bob', expectedRevision: 'r1', expectedDigest: digest } as unknown as Parameters<typeof review.decide>[0]),
      (err) => codeValue(err) === REVIEW_ERRORS.DECISION_INVALID && !(err instanceof SkillReviewError));
  }
  assert.equal(REVIEW_DECISIONS.length, 3);
  assert.equal(storeDecisions(store).length, 0);

  assert.throws(() => review.decide({ decision: 'approve', actor: 'bob', expectedRevision: 'r0', expectedDigest: digest }),
    codeOf(REVIEW_ERRORS.STALE_DECISION));
  assert.throws(() => review.decide({ decision: 'approve', actor: 'bob', expectedRevision: 'r1', expectedDigest: 'other' }),
    codeOf(REVIEW_ERRORS.STALE_DECISION));
  assert.throws(() => review.decide({ decision: 'approve', actor: 'alice', expectedRevision: 'r1', expectedDigest: digest }),
    (err) => codeValue(err) === REVIEW_ERRORS.SELF_REVIEW);
  assert.equal(storeDecisions(store).length, 0);

  const commented = review.decide({ decision: 'comment', note: 'worth a look', expectedRevision: 'r1',
    expectedDigest: digest });
  assert.equal(commented.decision.decision, 'comment');
  assert.equal(commented.decision.actor, null);
  assert.equal(commented.decision.note, 'worth a look');
  assert.equal(review.status().state, 'commented');
  assert.equal(review.status().decisions.length, 1);

  const approved = review.decide({ decision: 'approve', actor: 'carol', expectedRevision: 'r1', expectedDigest: digest });
  assert.equal(approved.ok, true);
  assert.equal(review.status().state, 'approved');
  assert.equal(review.status().decisions.length, 2);
  assert.equal(storeDecisions(store).length, 2);
  assert.equal(Object.isFrozen(approved.decision), true);
});

test('RV-S3 edit proposals archive a diff against the same revision as the annotations', () => {
  const skill = candidate();
  const store = new ReviewStore();
  const review = createSkillReview({ store, reviewId: 'skill-edit' });
  assert.throws(() => review.proposeEdit({ ops: [{ kind: 'delete', at: 0 }], revision: 'r1' }),
    codeOf(REVIEW_ERRORS.STALE_DECISION));

  review.submit(skill, { revision: 'r1', author: 'alice' });
  review.annotate({ pointer: '/steps/1', body: 'guard cap', author: 'bob' });
  const revision = review.status().revision;
  const digest = review.status().digest;

  const stale = () => review.proposeEdit({ ops: [{ kind: 'delete', at: 2 }], revision: 'r2' });
  assert.throws(stale, codeOf(REVIEW_ERRORS.STALE_DECISION));
  assert.throws(() => review.proposeEdit({ ops: [{ kind: 'delete', at: 2 }] }), codeOf(REVIEW_ERRORS.STALE_DECISION));
  assert.equal(review.status().proposals.length, 0);

  const bound = review.decide;
  assert.equal(typeof bound, 'function');

  const invalid = review.proposeEdit({ ops: [{ kind: 'move', at: 0 }], revision });
  assert.equal(invalid.ok, false);
  assert.equal(codeValue(invalid), 'E_SKILL_EDIT_INVALID');
  assert.equal(review.status().proposals.length, 0);

  const bounded = review.proposeEdit({
    ops: [
      { kind: 'add', at: 0, step: { op: 'fetch' } },
      { kind: 'add', at: 0, step: { op: 'fetch' } },
      { kind: 'add', at: 0, step: { op: 'fetch' } },
    ],
    revision,
  });
  assert.equal(bounded.ok, false);
  assert.equal(codeValue(bounded), 'E_SKILL_EDIT_BOUNDS');
  assert.equal(review.status().proposals.length, 0);

  const proposal = proposalView(review.proposeEdit({
    ops: [{ kind: 'replace', at: 1, step: { op: 'verify', guard: 'amount <= limit && budget > 0' } }],
    revision,
  }));
  assert.equal(proposal.ok, true);
  assert.equal(proposal.revision, revision);
  assert.equal(proposal.digest, digest);
  assert.deepEqual(proposal.before, skill.steps);
  assert.equal(proposal.after[1]!.guard, 'amount <= limit && budget > 0');
  assert.equal(skill.steps[1]!.guard, 'amount <= limit', 'the source candidate is not mutated');
  assert.match(proposal.proposalId, /^[0-9a-f]{16}$/);

  const status = review.status();
  assert.equal(status.proposals.length, 1);
  assert.equal(status.proposals[0]!.revision, revision);
  assert.equal(status.proposals[0]!.digest, digest);
  assert.equal(status.annotations[0]!.revision, status.proposals[0]!.revision);
  assert.equal(status.annotations[0]!.pointer, '/steps/1');
  assert.equal(status.annotations[0]!.threadId, 'th-1');
  assert.equal(status.revision, proposal.revision);
  assert.equal(status.digest, proposal.digest);
});

test('status returns frozen snapshots and input candidates are not retained by reference', () => {
  const skill = candidate();
  const review = createSkillReview({ store: new ReviewStore() });
  review.submit(skill, { revision: 'r1', author: 'alice' });
  review.annotate({ pointer: '/steps/0', body: 'note', author: 'bob' });
  const status = review.status();
  assert.equal(Object.isFrozen(status), true);
  assert.equal(Object.isFrozen(status.annotations), true);
  assert.equal(Object.isFrozen(status.annotations[0]!), true);
  assert.equal(Object.isFrozen(status.proposals), true);
  assert.equal(Object.isFrozen(status.decisions), true);
  skill.steps.push({ op: 'emit' });
  assert.throws(() => review.annotate({ pointer: '/steps/3', body: 'x' }), codeOf(REVIEW_ERRORS.ANCHOR_DRIFT));
  const reviewed = review.status();
  assert.equal(reviewed.annotations.length, 1);
  assert.notEqual(review.status(), reviewed);
});

test('RV-S5 thread replies and resolutions go through the injected store and appear in status', () => {
  const skill = candidate();
  const store = new ReviewStore();
  const review = createSkillReview({ store });
  assert.throws(() => review.reply({ threadId: 'th-1', body: 'x' }), codeOf(REVIEW_ERRORS.STALE_DECISION));
  assert.throws(() => review.resolve({ threadId: 'th-1', actor: 'bob' }), codeOf(REVIEW_ERRORS.STALE_DECISION));

  review.submit(skill, { revision: 'r1', author: 'alice' });
  assert.equal(review.status().threads.length, 0);
  const thread = review.annotate({ pointer: '/steps/1', body: 'tighten the guard', author: 'bob' });
  const initial = review.status();
  assert.equal(initial.threads.length, 1);
  assert.equal(initial.threads[0]!.id, thread.threadId);
  assert.equal(initial.threads[0]!.status, 'open');
  assert.deepEqual(initial.threads[0]!.anchor, {
    file: SKILL_REVIEW_FILE, line: 2, quote: canonical(skill.steps[1]),
  });
  assert.deepEqual(initial.threads[0]!.replies, [{ author: 'bob', body: 'tighten the guard' }]);
  assert.equal(initial.threads[0]!.resolvedBy, null);

  for (const threadId of ['', null, 7, undefined]) {
    assert.throws(() => review.reply({ threadId, body: 'x' } as unknown as Parameters<typeof review.reply>[0]),
      codeOf(REVIEW_ERRORS.DECISION_INVALID), `reply threadId ${String(threadId)}`);
    assert.throws(() => review.resolve({ threadId } as unknown as Parameters<typeof review.resolve>[0]),
      codeOf(REVIEW_ERRORS.DECISION_INVALID), `resolve threadId ${String(threadId)}`);
  }
  for (const body of ['', '   ', null, 7, undefined]) {
    assert.throws(() => review.reply({ threadId: 'th-1', body } as unknown as Parameters<typeof review.reply>[0]),
      codeOf(REVIEW_ERRORS.DECISION_INVALID), `reply body ${String(body)}`);
  }

  const replied = review.reply({ threadId: 'th-1', body: 'done', author: 'carol' });
  assert.deepEqual(replied, { ok: true, threadId: 'th-1', replies: 2 });
  assert.equal(Object.isFrozen(replied), true);
  const anonymous = review.reply({ threadId: 'th-1', body: 'anonymous' });
  assert.deepEqual(anonymous, { ok: true, threadId: 'th-1', replies: 3 });
  assert.equal(store.threads[0]!.replies[2]!.author, null);

  const resolved = review.resolve({ threadId: 'th-1', actor: 'dave' });
  assert.deepEqual(resolved, { ok: true, threadId: 'th-1', status: 'closed' });
  assert.equal(Object.isFrozen(resolved), true);
  const closed = review.status();
  assert.equal(closed.threads[0]!.status, 'closed');
  assert.equal(closed.threads[0]!.resolvedBy, 'dave');
  assert.deepEqual(closed.threads[0]!.replies[1], { author: 'carol', body: 'done' });
  assert.equal(Object.isFrozen(closed.threads), true);
  assert.equal(Object.isFrozen(closed.threads[0]), true);
  assert.equal(Object.isFrozen(closed.threads[0]!.anchor), true);
  assert.equal(Object.isFrozen(closed.threads[0]!.replies), true);
  assert.equal(Object.isFrozen(closed.threads[0]!.replies[0]), true);

  assert.throws(() => review.reply({ threadId: 'th-1', body: 'late' }), (err) => codeValue(err) === REVIEW_ERRORS.THREAD_CLOSED);
  assert.throws(() => review.resolve({ threadId: 'th-1' }), (err) => codeValue(err) === REVIEW_ERRORS.THREAD_CLOSED);
  assert.throws(() => review.reply({ threadId: 'th-9', body: 'x' }), (err) => codeValue(err) === REVIEW_ERRORS.UNKNOWN_THREAD);
  assert.throws(() => review.resolve({ threadId: 'th-9' }), (err) => codeValue(err) === REVIEW_ERRORS.UNKNOWN_THREAD);

  const second = review.annotate({ pointer: '/steps/0', body: 'pin order id', author: 'erin' });
  assert.equal(second.threadId, 'th-2');
  assert.equal(review.resolve({ threadId: second.threadId as string }).status, 'closed');
  assert.equal(review.status().threads[1]!.resolvedBy, null);

  let response: unknown = { replies: 1 };
  const stub = {
    open: () => ({ revision: 'r1', digest: 'digest', carried: 0, orphaned: 0 }),
    addThread: () => ({ id: 'th-1' }),
    reply: () => response,
    resolve: () => ({ ok: true, status: 'closed' }),
    decide: () => ({ ok: true }),
    threads: [],
  };
  const guarded = createSkillReview({ store: stub });
  guarded.submit(skill, { revision: 'r1' });
  for (const bad of [null, {}, { replies: 1.5 }, { replies: -1 }, { replies: '1' }]) {
    response = bad;
    assert.throws(() => guarded.reply({ threadId: 'th-1', body: 'x' }), codeOf(REVIEW_ERRORS.DECISION_INVALID));
  }
  response = { replies: 1 };
  assert.deepEqual(guarded.reply({ threadId: 'th-1', body: 'x' }), { ok: true, threadId: 'th-1', replies: 1 });
});
