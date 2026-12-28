import test from 'node:test';
import assert from 'node:assert/strict';
import { ReviewStore, ReviewError } from '../../dist/agent/review.js';

const codeOf = (error: unknown): string | undefined =>
  (error as { code?: string }).code;

const files = () => [
  { path: 'a.js', content: 'line1\nline2\nline3' },
  { path: 'b.js', content: 'alpha\nbeta' },
];

test('review revisions carry, relocate, and orphan anchors without dropping them', () => {
  const store = new ReviewStore();
  assert.throws(() => store.open({}), (e) => e instanceof ReviewError && e.code === 'E_REVIEW_STALE_DECISION');

  const first = store.open({ revision: 'r1', files: files(), author: 'alice' });
  assert.match(first.digest, /^[0-9a-f]{64}$/);
  assert.equal(first.carried, 0);
  const again = store.open({ revision: 'r1', files: files().reverse(), author: 'alice' });
  assert.equal(again.digest, first.digest, 'file order must not change the digest');
  assert.equal(again.carried, 0);
  assert.equal(store.revisions.length, 1);

  assert.throws(() => store.addThread({ file: 'a.js', line: 1, quote: 'x', body: 'b' }), (e) => codeOf(e) === 'E_REVIEW_ANCHOR_DRIFT');
  assert.throws(() => store.addThread({ file: 'z.js', line: 1, quote: 'x', body: 'b' }), (e) => codeOf(e) === 'E_REVIEW_ANCHOR_DRIFT');
  assert.throws(() => store.addThread({ file: 'a.js', line: 9, quote: 'x', body: 'b' }), (e) => codeOf(e) === 'E_REVIEW_ANCHOR_DRIFT');
  assert.throws(() => store.addThread({ file: 'a.js', line: 1, quote: 'line', body: '' }), (e) => codeOf(e) === 'E_REVIEW_DECISION_INVALID');

  const stays = store.addThread({ file: 'a.js', line: 2, quote: 'line2', body: 'check this', author: 'bob' });
  const moves = store.addThread({ file: 'a.js', line: 3, quote: 'line3', body: 'and this', author: 'bob' });
  const drops = store.addThread({ file: 'b.js', line: 1, quote: 'alpha', body: 'old', author: 'bob' });
  const goneFile = store.addThread({ file: 'b.js', line: 2, quote: 'beta', body: 'old2', author: 'bob' });
  void moves;
  void drops;
  void goneFile;
  assert.equal(store.openThreads().length, 4);
  assert.equal(stays.id, 'th-1');

  // second revision: line2 stays, line3 shifted by one, alpha disappears, b.js removed
  const second = store.open({
    revision: 'r2',
    author: 'alice',
    files: [
      { path: 'a.js', content: 'inserted\nline1\nline2\nshifted\nline3' },
    ],
  });
  assert.equal(second.carried, 2);
  assert.equal(second.orphaned, 2);
  assert.equal(store.threads[0]!.status, 'open');
  assert.equal(store.threads[0]!.anchor.line, 3);
  assert.equal(store.threads[1]!.anchor.line, 5);
  assert.equal(store.threads[2]!.status, 'orphaned');
  assert.equal(store.threads[3]!.status, 'orphaned');
  assert.equal(store.orphanedThreads().length, 2);
  assert.equal(store.threads[2]!.anchor.quote, 'alpha', 'orphaned annotation keeps its quote');

  // resolving, replying, and the closed-thread guard
  assert.throws(() => store.reply({ threadId: 'nope', body: 'x' }), (e) => codeOf(e) === 'E_REVIEW_UNKNOWN_THREAD');
  assert.equal(store.reply({ threadId: stays.id, body: 'ack', author: 'alice' }).replies, 2);
  assert.throws(() => store.reply({ threadId: stays.id, body: '' }), (e) => codeOf(e) === 'E_REVIEW_DECISION_INVALID');
  assert.equal(store.resolve({ threadId: stays.id, actor: 'alice' }).status, 'closed');
  assert.throws(() => store.resolve({ threadId: stays.id }), (e) => codeOf(e) === 'E_REVIEW_THREAD_CLOSED');
  assert.throws(() => store.resolve({ threadId: 'nope' }), (e) => codeOf(e) === 'E_REVIEW_UNKNOWN_THREAD');
  assert.throws(() => store.reply({ threadId: stays.id, body: 'late' }), (e) => codeOf(e) === 'E_REVIEW_THREAD_CLOSED');

  // close thread stays closed across a new revision that still contains it
  const third = store.open({
    revision: 'r3',
    author: 'alice',
    files: [{ path: 'a.js', content: 'inserted\nline1\nline2\nshifted\nline3' }],
  });
  assert.equal(third.carried, 2);
  assert.equal(store.threads[0]!.status, 'closed');

  // a thread whose file is gone stays orphaned across another revision
  const fourth = store.open({ revision: 'r4', author: 'alice', files: files() });
  assert.equal(fourth.carried, 2);
  assert.equal(store.orphanedThreads().length, 2);
});

test('review decisions are bound to the revision digest and refuse self-approval', () => {
  const store = new ReviewStore();
  assert.throws(() => store.decide({ actor: 'bob', decision: 'approve' }), (e) => codeOf(e) === 'E_REVIEW_STALE_DECISION');

  const rev = store.open({ revision: 1, files: files(), author: 'alice' });
  assert.throws(() => store.decide({ actor: 'bob', decision: 'merge', expectedRevision: 1, expectedDigest: rev.digest }),
    (e) => codeOf(e) === 'E_REVIEW_DECISION_INVALID');
  assert.throws(() => store.decide({ actor: 'bob', decision: 'approve', expectedRevision: 2, expectedDigest: rev.digest }),
    (e) => codeOf(e) === 'E_REVIEW_STALE_DECISION');
  assert.throws(() => store.decide({ actor: 'bob', decision: 'approve', expectedRevision: 1, expectedDigest: 'bad' }),
    (e) => codeOf(e) === 'E_REVIEW_STALE_DECISION');
  assert.throws(() => store.decide({ actor: 'alice', decision: 'approve', expectedRevision: 1, expectedDigest: rev.digest }),
    (e) => codeOf(e) === 'E_REVIEW_SELF_REVIEW');

  const comment = store.decide({ actor: 'alice', decision: 'comment', expectedRevision: 1, expectedDigest: rev.digest });
  assert.equal(comment.decision.decision, 'comment');
  const approved = store.decide({ actor: 'bob', decision: 'approve', expectedRevision: 1, expectedDigest: rev.digest });
  assert.equal(approved.decision.actor, 'bob');
  assert.equal(store.decisions.length, 2);

  const noActor = store.decide({ decision: 'comment', expectedRevision: 1, expectedDigest: rev.digest });
  assert.equal(noActor.decision.actor, null);
});


test('review optional fields, empty revisions, and quote disappearance', () => {
  const fresh = new ReviewStore();
  assert.throws(() => fresh.addThread({ file: 'a', line: 1, quote: 'x', body: 'b' }), (e) => codeOf(e) === 'E_REVIEW_UNKNOWN_THREAD');

  const empty = new ReviewStore();
  const rev = empty.open({ revision: 1, files: [{ path: 'a' }, { path: 'a' }] });
  assert.match(rev.digest, /^[0-9a-f]{64}$/);
  assert.equal(empty.current!.files[0]!.content, '');

  const store = new ReviewStore();
  store.open({ revision: 'r1', files: [{ path: 'a', content: 'hello world' }] });
  const th = store.addThread({ file: 'a', line: 1, quote: 'world', body: 'check' });
  assert.equal(th.replies[0]!.author, null);
  assert.equal(store.reply({ threadId: th.id, body: 'ack' }).replies, 2);
  assert.equal(store.resolve({ threadId: th.id }).status, 'closed');

  const orphanStore = new ReviewStore();
  orphanStore.open({ revision: 'r1', files: [{ path: 'a', content: 'hello world' }] });
  const t2 = orphanStore.addThread({ file: 'a', line: 1, quote: 'world', body: 'check', author: 'a' });
  assert.equal(t2.id, 'th-1');
  const after = orphanStore.open({ revision: 'r2', files: [{ path: 'a', content: 'nothing left' }] });
  assert.equal(after.orphaned, 1);
  assert.equal(orphanStore.threads[0]!.status, 'orphaned');
});
