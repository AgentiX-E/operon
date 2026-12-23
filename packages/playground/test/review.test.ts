import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAYGROUND_ERRORS,
  RENDER_TAGS,
  RENDER_ATTRS,
  REVIEW_STATUSES,
  REVIEW_THREAD_STATUSES,
  REVIEW_FILE_STATUSES,
  REVIEW_DRAFT_MAX,
  REVIEW_PENDING_MAX,
  DRAFT_VERSION,
  REVIEW_DECISIONS,
  normalizeReview,
  buildReviewLayout,
  buildReviewTree,
  draftKey,
  replyDraftKey,
  threadDraftKey,
  pendingDraftKey,
  noteDraftKey,
  createReviewDrafts as createReviewDraftsRaw,
  buildViewModel,
  buildRenderTree,
} from '../dist/index.js';
import type {
  DraftStorage,
  RenderElement,
  RenderNode,
} from '../dist/index.js';

const raw = (value: unknown): never => value as never;

const code = (expected: unknown) => (error: unknown): boolean => {
  const err = error as { code?: unknown; message?: unknown } | null | undefined;
  assert.equal(err?.code, expected, `expected ${String(expected)}, got ${String(err?.code)}: ${String(err?.message)}`);
  return true;
};
const v = (fn: () => unknown) => assert.throws(fn, code(PLAYGROUND_ERRORS.VIEW));

interface LooseList<T> extends Array<T> {
  0: T; 1: T; 2: T; 3: T; 4: T; 5: T;
}
interface TestLine { kind?: unknown; content?: unknown }
interface TestHunk { oldStart?: unknown; newStart?: unknown; lines: LooseList<TestLine> }
interface TestFile { path?: unknown; status?: unknown; hunks: LooseList<TestHunk> }
interface TestAnchor { file?: unknown; line?: unknown; quote?: unknown }
interface TestReply { author?: unknown; body?: unknown }
interface TestThread {
  id?: unknown; status?: unknown; anchor?: TestAnchor | null;
  replies: LooseList<TestReply>; resolvedBy?: unknown;
}
interface TestDoc {
  reviewId?: unknown; revision?: unknown; digest?: unknown; status?: unknown;
  agentAlive?: unknown; openCount?: unknown;
  files: LooseList<TestFile>; threads: LooseList<TestThread>;
}

const LABELS = Object.freeze({
  'review.nav': 'Files',
  'review.document': 'Review document',
  'review.threads': 'Threads',
  'review.openCount': 'Open threads',
  'review.column.old': 'Old line',
  'review.column.new': 'New line',
  'review.column.line': 'Line',
  'review.noChanges': 'No textual changes',
  'review.noFile': 'No file selected',
  'review.noFiles': 'No changed files',
  'review.noThreads': 'No threads',
  'review.agentGone': 'Agent session ended; draft is kept',
  'review.draft': 'Review draft',
  'review.send': 'Send review',
  'review.reply.unknownAuthor': 'Unknown author',
  'review.thread.status.open': 'Open',
  'review.thread.status.closed': 'Resolved',
  'review.thread.status.orphaned': 'Orphaned',
  'review.status': 'Status',
  'review.status.open': 'Open review',
  'review.status.changes-requested': 'Changes requested',
  'review.status.approved': 'Approved',
  'review.status.rejected': 'Rejected',
  'review.decisions': 'Review decision',
  'review.note': 'Decision note',
  'review.decide.approve': 'Approve',
  'review.decide.request-changes': 'Request changes',
  'review.decide.comment': 'Comment',
  'review.reply': 'Reply to',
  'review.reply.send': 'Send reply',
  'review.resolve': 'Resolve',
  'review.resolvedBy': 'Resolved by',
  'review.column.comment': 'Comment',
  'review.comment': 'Comment on',
  'review.thread.comment': 'New thread on',
  'review.thread.send': 'Add comment',
  'review.thread.cancel': 'Cancel',
  'review.pending': 'Pending review',
  'review.pending.count': 'Pending comments',
  'review.pending.empty': 'No pending comments',
  'review.pending.add': 'Add to pending review',
  'review.pending.remove': 'Remove',
  'review.pending.submit': 'Submit pending review',
});

/** A valid review document in intentionally unsorted order. */
const doc = (): TestDoc => ({
  reviewId: 'rev-1',
  revision: 'r2',
  digest: 'd-abc',
  status: 'open',
  agentAlive: true,
  files: [
    {
      path: 'src/b.mjs',
      status: 'modified',
      hunks: [{
        oldStart: 1,
        newStart: 1,
        lines: [
          { kind: 'context', content: 'const a = 1;' },
          { kind: 'add', content: 'const b = 2;' },
        ],
      }],
    },
    {
      path: 'docs/a.md',
      hunks: [{
        oldStart: 10,
        newStart: 10,
        lines: [
          { kind: 'delete', content: 'old line' },
          { kind: 'context', content: 'same' },
          { kind: 'add', content: 'new line' },
        ],
      }],
    },
  ],
  threads: [
    {
      id: 'th-2',
      status: 'closed',
      anchor: { file: 'docs/a.md', line: 11, quote: 'new line' },
      replies: [{ author: 'bob', body: 'done' }],
      resolvedBy: 'bob',
    },
    {
      id: 'th-1',
      status: 'open',
      anchor: { file: 'docs/a.md', line: 11, quote: 'new line' },
      replies: [{ author: 'alice', body: 'fix this <b>now</b>' }],
    },
    {
      id: 'th-3',
      status: 'orphaned',
      anchor: { file: 'gone.txt', line: 2, quote: 'x' },
      replies: [],
    },
  ],
  openCount: 1,
} as unknown as TestDoc);

interface ElemList extends Array<RenderElement> {
  0: RenderElement; 1: RenderElement; 2: RenderElement; 3: RenderElement; 4: RenderElement;
}
const el = (node: RenderNode | undefined): RenderElement => node as RenderElement;
const txt = (node: RenderNode | undefined): string => (node as { text: string }).text;

function findAll(node: RenderNode, predicate: (node: RenderElement) => boolean): ElemList {
  const out: RenderElement[] = [];
  const visit = (current: RenderNode): void => {
    if (current.kind === 'element' && predicate(current)) out.push(current);
    if (current.kind === 'element') for (const child of current.children) visit(child);
  };
  visit(node);
  return out as ElemList;
}

function findOrNull(node: RenderNode, predicate: (node: RenderElement) => boolean): RenderElement | null {
  return findAll(node, predicate)[0] ?? null;
}

function find(node: RenderNode, predicate: (node: RenderElement) => boolean): RenderElement {
  const found = findOrNull(node, predicate);
  if (found === null) throw new Error('expected render element');
  return found;
}

function texts(node: RenderNode | null | undefined, out: string[] = []): string[] {
  if (node === null || node === undefined) throw new Error('missing render node');
  if (node.kind === 'text') out.push(node.text);
  else for (const child of node.children) texts(child, out);
  return out;
}

function memoryStorage(): DraftStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
    removeItem: (key: string) => { map.delete(key); },
  };
}

const createReviewDrafts = (options?: unknown) => createReviewDraftsRaw(options as { storage: DraftStorage });

test('review vocabularies are the closed sets the model normalizes against', () => {
  assert.deepEqual([...REVIEW_STATUSES], ['open', 'changes-requested', 'approved', 'rejected']);
  assert.deepEqual([...REVIEW_THREAD_STATUSES], ['open', 'closed', 'orphaned']);
  assert.deepEqual([...REVIEW_FILE_STATUSES], ['added', 'modified', 'deleted', 'renamed']);
  assert.equal(DRAFT_VERSION, 1);
  assert.equal(REVIEW_DRAFT_MAX, 65536);
});

test('normalizeReview is deterministic, frozen, defaults optional fields and never mutates input', () => {
  const input = doc();
  const review = normalizeReview(input);
  assert.equal(Object.isFrozen(review), true);
  assert.equal(Object.isFrozen(review.files), true);
  assert.equal(Object.isFrozen(review.files[0]!.hunks), true);
  assert.equal(Object.isFrozen(review.files[0]!.hunks[0]!.lines), true);
  assert.equal(Object.isFrozen(review.threads), true);
  assert.deepEqual(review.files.map((f) => f.path), ['docs/a.md', 'src/b.mjs']);
  assert.deepEqual(review.files.map((f) => f.status), ['modified', 'modified']);
  assert.equal(review.openCount, 1);
  assert.equal(review.agentAlive, true);
  assert.equal(review.status, 'open');
  assert.deepEqual(review.threads.map((t) => t.id), ['th-1', 'th-2', 'th-3']);
  assert.deepEqual(review.threads.map((t) => t.status), ['open', 'closed', 'orphaned']);
  assert.equal(review.threads[1]!.resolvedBy, 'bob');
  assert.equal(review.threads[2]!.resolvedBy, null);
  assert.deepEqual(review.threads[2]!.replies, []);
  assert.deepEqual(review.threads[0]!.replies, [{ author: 'alice', body: 'fix this <b>now</b>' }]);
  assert.equal(input.files[0]!.path, 'src/b.mjs', 'input order is untouched');
  assert.deepEqual(normalizeReview(review), review, 'normalization is idempotent');

  const minimal = normalizeReview({ reviewId: 'r', revision: 0, digest: 'd' });
  assert.deepEqual(minimal.files, []);
  assert.deepEqual(minimal.threads, []);
  assert.equal(minimal.openCount, 0);
  assert.equal(minimal.status, 'open');
  assert.equal(minimal.agentAlive, true);

  const derived = { ...doc() };
  delete derived.openCount;
  assert.equal(normalizeReview(derived).openCount, 1);

  const bareThread = normalizeReview({
    reviewId: 'r', revision: 0, digest: 'd',
    threads: [{ id: 't', anchor: { file: 'a', line: 1, quote: 'q' } }],
  });
  assert.deepEqual(bareThread.threads[0]!.replies, []);
  assert.equal(bareThread.threads[0]!.status, 'open');
});

test('normalizeReview refuses malformed documents with E_PLAYGROUND_VIEW', () => {
  const bad = (mutate: (d: TestDoc) => void) => () => {
    const d = doc();
    mutate(d);
    return normalizeReview(d);
  };
  v(() => normalizeReview(null));
  v(() => normalizeReview([]));
  v(bad((d) => { d.reviewId = ''; }));
  v(bad((d) => { delete d.reviewId; }));
  v(bad((d) => { d.revision = ''; }));
  v(bad((d) => { d.revision = -1; }));
  v(bad((d) => { d.revision = 1.5; }));
  v(bad((d) => { d.digest = ''; }));
  v(bad((d) => { delete d.digest; }));
  v(bad((d) => { d.status = 'merged'; }));
  v(bad((d) => { d.agentAlive = 'yes'; }));
  v(bad((d) => { (d as unknown as Record<string, unknown>).files = {}; }));
  v(bad((d) => { (d as unknown as Record<string, unknown>).threads = {}; }));
  v(bad((d) => { d.files[0]!.path = ''; }));
  v(bad((d) => { d.files.push(raw({ path: 'docs/a.md' })); }));
  v(bad((d) => { d.files[0]!.status = 'copied'; }));
  v(bad((d) => { (d.files[0]! as unknown as Record<string, unknown>).hunks = {}; }));
  v(bad((d) => { (d.files[0]! as unknown as Record<string, unknown>).hunks = [null]; }));
  v(bad((d) => { d.files[0]!.hunks[0]!.oldStart = -1; }));
  v(bad((d) => { d.files[0]!.hunks[0]!.newStart = 1.5; }));
  v(bad((d) => { delete d.files[0]!.hunks[0]!.oldStart; }));
  v(bad((d) => { (d.files[0]!.hunks[0]! as unknown as Record<string, unknown>).lines = {}; }));
  v(bad((d) => { d.files[0]!.hunks[0]!.lines[0]!.kind = 'move'; }));
  v(bad((d) => { d.files[0]!.hunks[0]!.lines[0]!.content = 5; }));
  v(bad((d) => { d.threads[0]!.id = ''; }));
  v(bad((d) => { d.threads[1]!.id = 'th-2'; }));
  v(bad((d) => { d.threads[0]!.status = 'resolved'; }));
  v(bad((d) => { d.threads[0]!.anchor = null; }));
  v(bad((d) => { d.threads[0]!.anchor!.file = ''; }));
  v(bad((d) => { d.threads[0]!.anchor!.line = 0; }));
  v(bad((d) => { d.threads[0]!.anchor!.line = 1.5; }));
  v(bad((d) => { d.threads[0]!.anchor!.quote = ''; }));
  v(bad((d) => { (d.threads[0]! as unknown as Record<string, unknown>).replies = {}; }));
  v(bad((d) => { d.threads[0]!.replies[0]!.body = ''; }));
  v(bad((d) => { d.threads[0]!.replies[0]!.author = 5; }));
  v(bad((d) => { d.openCount = 2; }));
  v(bad((d) => { d.openCount = -1; }));
  v(bad((d) => { d.openCount = 1.5; }));
  v(bad((d) => { d.openCount = '1'; }));
});

test('buildReviewLayout derives line numbers, markers, anchors and counts per file', () => {
  const layout = buildReviewLayout(doc(), {});
  assert.equal(layout.reviewId, 'rev-1');
  assert.equal(layout.revision, 'r2');
  assert.equal(layout.digest, 'd-abc');
  assert.equal(layout.status, 'open');
  assert.equal(layout.agentAlive, true);
  assert.equal(layout.openCount, 1);
  assert.equal(layout.activeFile, 'docs/a.md');
  assert.equal(layout.draft, '');
  assert.equal(layout.note, '');
  assert.equal(layout.composer, null);
  assert.equal(Object.isFrozen(layout), true);
  assert.deepEqual(
    layout.files.map((f) => ({
      path: f.path, active: f.active, additions: f.additions, deletions: f.deletions,
      threads: f.threads, openThreads: f.openThreads,
    })),
    [
      { path: 'docs/a.md', active: true, additions: 1, deletions: 1, threads: 2, openThreads: 1 },
      { path: 'src/b.mjs', active: false, additions: 1, deletions: 0, threads: 0, openThreads: 0 },
    ],
  );
  assert.deepEqual(
    layout.rows.map((r) => ({
      kind: r.kind, oldLine: r.oldLine, newLine: r.newLine, marker: r.marker, content: r.content,
    })),
    [
      { kind: 'delete', oldLine: 10, newLine: null, marker: '-', content: 'old line' },
      { kind: 'context', oldLine: 11, newLine: 10, marker: ' ', content: 'same' },
      { kind: 'add', oldLine: null, newLine: 11, marker: '+', content: 'new line' },
    ],
  );
  assert.deepEqual(layout.rows.map((r) => r.threadIds), [[], [], ['th-1', 'th-2']]);
  assert.deepEqual(layout.rows.map((r) => r.commentable), [false, true, true]);
  assert.equal(new Set(layout.rows.map((r) => r.id)).size, 3);
  assert.deepEqual(layout.threads.map((t) => t.id), ['th-1', 'th-2', 'th-3']);
  assert.deepEqual(layout.threads.map((t) => t.file), ['docs/a.md', 'docs/a.md', 'gone.txt']);
  assert.deepEqual(layout.threads.map((t) => t.replyCount), [1, 1, 0]);
  assert.deepEqual(layout.counts, { files: 2, threads: 3, open: 1, closed: 1, orphaned: 1 });

  const second = buildReviewLayout(doc(), { activeFile: 'src/b.mjs', draft: 'please fix', note: 'see line 11' });
  assert.equal(second.activeFile, 'src/b.mjs');
  assert.equal(second.note, 'see line 11');
  assert.equal(second.draft, 'please fix');
  assert.deepEqual(second.files.map((f) => f.active), [false, true]);
  assert.deepEqual(
    second.rows.map((r) => [r.kind, r.oldLine, r.newLine, r.marker, r.content]),
    [
      ['context', 1, 1, ' ', 'const a = 1;'],
      ['add', null, 2, '+', 'const b = 2;'],
    ],
  );
  assert.deepEqual(second.rows.map((r) => r.threadIds), [[], []]);
  assert.deepEqual(second.rows.map((r) => r.commentable), [true, true]);
  assert.equal(second.draft, 'please fix');

  assert.equal(buildReviewLayout(doc(), { activeFile: 'nope' }).activeFile, 'docs/a.md');
  assert.deepEqual(buildReviewLayout(doc()).threads.map((t) => t.replyDraft), ['', '', '']);
  const withReplies = buildReviewLayout(doc(), { replies: { 'th-1': 'will fix', 'th-3': '   ' } });
  assert.deepEqual(withReplies.threads.map((t) => t.replyDraft), ['will fix', '', '   ']);
  v(() => buildReviewLayout(doc(), raw(null)));
  v(() => buildReviewLayout(doc(), raw('x')));
  v(() => buildReviewLayout(doc(), { activeFile: '' }));
  v(() => buildReviewLayout(doc(), raw({ activeFile: 5 })));
  v(() => buildReviewLayout(doc(), raw({ draft: 5 })));
  v(() => buildReviewLayout(doc(), raw({ note: 5 })));
  v(() => buildReviewLayout(doc(), raw({ note: null })));
  v(() => buildReviewLayout(doc(), raw({ replies: null })));
  v(() => buildReviewLayout(doc(), raw({ replies: [] })));
  v(() => buildReviewLayout(doc(), raw({ replies: { 'th-1': 5 } })));
  const composing = buildReviewLayout(doc(), {
    activeFile: 'docs/a.md', composer: { file: 'docs/a.md', line: 11, draft: 'why?' },
  });
  assert.deepEqual(composing.composer, { file: 'docs/a.md', line: 11, draft: 'why?' });
  assert.equal(Object.isFrozen(composing.composer), true);
  assert.deepEqual(buildReviewLayout(doc(), { composer: null }).composer, null);
  v(() => buildReviewLayout(doc(), { composer: 'x' }));
  v(() => buildReviewLayout(doc(), { composer: [] }));
  v(() => buildReviewLayout(doc(), { composer: { file: '', line: 1, draft: '' } }));
  v(() => buildReviewLayout(doc(), { composer: { file: 5, line: 1, draft: '' } }));
  v(() => buildReviewLayout(doc(), { composer: { file: 'a', line: 0, draft: '' } }));
  v(() => buildReviewLayout(doc(), { composer: { file: 'a', line: 1.5, draft: '' } }));
  v(() => buildReviewLayout(doc(), { composer: { file: 'a', line: '1', draft: '' } }));
  v(() => buildReviewLayout(doc(), { composer: { file: 'a', line: 1, draft: 5 } }));
});

test('buildReviewLayout renders candidate steps as the review document with pointer rows', () => {
  const candidate = {
    file: 'skill.steps',
    count: 2,
    lines: [
      { pointer: '/steps/0', line: 1, content: '{"op":"fetch","tool":"orders.get"}' },
      { pointer: '/steps/1', line: 2, content: '{"guard":"amount <= limit","op":"verify"}' },
    ],
  };
  const doc = () => ({
    reviewId: 'rev-skill',
    revision: 'r1',
    digest: 'd-1',
    files: [],
    threads: [
      {
        id: 'th-1', status: 'open', anchor: { file: 'skill.steps', line: 2, quote: '{"guard":"amount <= limit","op":"verify"}' },
        replies: [{ author: 'bob', body: 'tighten the guard' }],
      },
      {
        id: 'th-2', status: 'closed', anchor: { file: 'skill.steps', line: 1, quote: '{"op":"fetch","tool":"orders.get"}' },
        replies: [], resolvedBy: 'bob',
      },
    ],
  });
  const layout = buildReviewLayout(doc(), { composer: { file: 'skill.steps', line: 2, draft: 'why?' } }, candidate);
  assert.equal(layout.activeFile, 'skill.steps');
  assert.deepEqual(layout.files, [{
    path: 'skill.steps', status: 'modified', additions: 0, deletions: 0, threads: 2, openThreads: 1, active: true,
  }]);
  assert.deepEqual(
    layout.rows.map((row) => ({
      id: row.id, pointer: row.pointer, kind: row.kind, oldLine: row.oldLine, newLine: row.newLine,
      marker: row.marker, content: row.content, commentable: row.commentable, threadIds: row.threadIds,
    })),
    [
      {
        id: 'skill.steps#0:0', pointer: '/steps/0', kind: 'context', oldLine: null, newLine: 1,
        marker: ' ', content: '{"op":"fetch","tool":"orders.get"}', commentable: true, threadIds: ['th-2'],
      },
      {
        id: 'skill.steps#0:1', pointer: '/steps/1', kind: 'context', oldLine: null, newLine: 2,
        marker: ' ', content: '{"guard":"amount <= limit","op":"verify"}', commentable: true, threadIds: ['th-1'],
      },
    ],
  );
  assert.deepEqual(layout.counts, { files: 1, threads: 2, open: 1, closed: 1, orphaned: 0 });
  assert.deepEqual(layout.composer, { file: 'skill.steps', line: 2, draft: 'why?' });
  // A candidate review has one document, so an active-file switch cannot move it.
  assert.equal(buildReviewLayout(doc(), { activeFile: 'other.txt' }, candidate).activeFile, 'skill.steps');
  // A null candidate keeps the plain multi-file review semantics.
  const plain = buildReviewLayout({ reviewId: 'r', revision: 1, digest: 'd', files: [], threads: [] }, {}, null);
  assert.equal(plain.activeFile, null);
  assert.deepEqual(plain.files, []);

  // Candidate rows are closed: the candidate file carries no diff files and
  // every thread anchors to its own steps file.
  v(() => buildReviewLayout(doc(), {}, raw('x')));
  v(() => buildReviewLayout(doc(), {}, raw([])));
  v(() => buildReviewLayout(doc(), {}, raw({ file: '', count: 1, lines: candidate.lines })));
  v(() => buildReviewLayout(doc(), {}, raw({ file: 'skill.steps', count: 1, lines: candidate.lines })));
  v(() => buildReviewLayout(doc(), {}, raw({ file: 'skill.steps', count: 2, lines: [] })));
  v(() => buildReviewLayout(doc(), {}, raw({ file: 'skill.steps', count: 2, lines: 'x' })));
  v(() => buildReviewLayout(doc(), {}, raw({ file: 'skill.steps', count: '2', lines: candidate.lines })));
  v(() => buildReviewLayout(doc(), {}, raw({ file: 'skill.steps', count: 2, lines: candidate.lines.map(() => 5) })));
  v(() => buildReviewLayout(doc(), {}, raw({
    file: 'skill.steps', count: 1, lines: [{ pointer: '/steps/1', line: 1, content: '{}' }],
  })));
  v(() => buildReviewLayout(doc(), {}, raw({
    file: 'skill.steps', count: 1, lines: [{ pointer: '/steps/0', line: 2, content: '{}' }],
  })));
  v(() => buildReviewLayout(doc(), {}, raw({
    file: 'skill.steps', count: 1, lines: [{ pointer: '/steps/0', line: 1, content: 5 }],
  })));
  v(() => buildReviewLayout({
    ...doc(), files: [{ path: 'other.txt' }],
  }, {}, candidate));
  v(() => buildReviewLayout({
    ...doc(),
    threads: [{ id: 't', status: 'open', anchor: { file: 'other.txt', line: 1, quote: 'q' }, replies: [] }],
  }, {}, candidate));
});

test('buildReviewLayout handles no files, multiple hunks and anonymous replies', () => {
  const empty = normalizeReview({ reviewId: 'rev-0', revision: 0, digest: 'd', files: [] });
  const emptyLayout = buildReviewLayout(empty);
  assert.equal(emptyLayout.activeFile, null);
  assert.deepEqual(emptyLayout.files, []);
  assert.deepEqual(emptyLayout.rows, []);
  assert.deepEqual(emptyLayout.counts, { files: 0, threads: 0, open: 0, closed: 0, orphaned: 0 });

  const multi = normalizeReview({
    reviewId: 'rev-2',
    revision: 'r1',
    digest: 'd2',
    files: [{
      path: 'one.txt',
      status: 'added',
      hunks: [
        { oldStart: 0, newStart: 1, lines: [{ kind: 'add', content: 'a' }] },
        { oldStart: 1, newStart: 2, lines: [{ kind: 'add', content: 'a' }] },
      ],
    }],
    threads: [{
      id: 't1',
      anchor: { file: 'one.txt', line: 1, quote: 'a' },
      replies: [{ body: 'anonymous note' }, { author: null, body: 'null author' }],
    }],
  });
  const layout = buildReviewLayout(multi);
  assert.equal(layout.rows.length, 2);
  assert.equal(new Set(layout.rows.map((r) => r.id)).size, 2, 'identical lines in different hunks stay distinct');
  assert.deepEqual(layout.rows.map((r) => r.newLine), [1, 2]);
  assert.deepEqual(layout.rows.map((r) => r.threadIds), [['t1'], []]);
  assert.deepEqual(layout.threads[0]!.replies.map((r) => r.author), [null, null]);
  assert.equal(layout.files[0]!.status, 'added');
});

test('buildReviewTree renders landmarks, a read-only diff table, threads and a draft control inside the closed sets', () => {
  const layout = buildReviewLayout(doc(), {});
  const tree = buildReviewTree(layout, LABELS);
  assert.equal(tree.tag, 'div');
  assert.equal(tree.attrs['data-review-panel'], 'rev-1');
  assert.deepEqual(
    tree.children.map((n) => [el(n).tag, el(n).attrs['aria-label']]),
    [['nav', 'Files'], ['section', 'Review document'], ['aside', 'Threads']],
  );

  const fileButtons = findAll(tree, (n) => n.tag === 'button' && 'data-review-file' in n.attrs);
  assert.deepEqual(fileButtons.map((b) => b.attrs['data-review-file']), ['docs/a.md', 'src/b.mjs']);
  assert.equal(fileButtons[0]!.attrs['aria-current'], 'true');
  assert.equal('aria-current' in fileButtons[1]!.attrs, false);
  assert.deepEqual(texts(fileButtons[0]), ['docs/a.md', ' ', '+1 -1']);
  assert.deepEqual(texts(fileButtons[1]), ['src/b.mjs', ' ', '+1 -0']);

  const h2s = findAll(tree, (n) => n.tag === 'h2').map((n) => texts(n, []).join(''));
  assert.deepEqual(h2s.slice(0, 3), ['Files', 'docs/a.md', 'Threads']);

  const table = find(tree, (n) => n.tag === 'table');
  assert.ok(table);
  const headers = findAll(table, (n) => n.tag === 'th');
  assert.deepEqual(headers.map((h) => [texts(h, []).join(''), h.attrs.scope]), [
    ['Old line', 'col'], ['New line', 'col'], ['Line', 'col'], ['Comment', 'col'],
  ]);
  const rowCells = findAll(table, (n) => n.tag === 'tr').slice(1).map((tr) => findAll(tr, (n) => n.tag === 'td').map((td) => texts(td, []).join('')));
  assert.deepEqual(rowCells, [
    ['10', '', '-old line', ''],
    ['11', '10', ' same', 'Comment'],
    ['', '11', '+new line', 'Comment'],
  ]);
  const commentButtons = findAll(table, (n) => n.tag === 'button' && 'data-review-comment' in n.attrs);
  assert.deepEqual(commentButtons.map((b) => [b.attrs['data-review-comment'], b.attrs['data-review-comment-file'], b.attrs['aria-label']]), [
    ['10', 'docs/a.md', 'Comment on docs/a.md:10'],
    ['11', 'docs/a.md', 'Comment on docs/a.md:11'],
  ]);
  assert.equal(commentButtons.every((b) => !('disabled' in b.attrs)), true);

  const openCount = find(tree, (n) => n.attrs['data-review-open-count'] === '1');
  assert.ok(openCount);
  assert.deepEqual(texts(openCount, []), ['1']);

  const status = find(tree, (n) => n.attrs['data-review-status'] === 'open');
  assert.ok(status);
  assert.deepEqual(texts(status, []), ['Open review']);
  assert.equal(find(tree, (n) => n.attrs['data-review-status'] === 'open') !== null, true);

  const decisions = find(tree, (n) => n.attrs.role === 'group');
  assert.equal(decisions.attrs['aria-label'], 'Review decision');
  const noteArea = find(decisions, (n) => n.tag === 'textarea');
  assert.equal(noteArea.attrs['data-review-note'], '');
  assert.equal(noteArea.attrs['aria-label'], 'Decision note');
  assert.deepEqual(texts(noteArea, []), ['']);
  const decisionButtons = findAll(decisions, (n) => n.tag === 'button');
  assert.deepEqual(REVIEW_DECISIONS, ['approve', 'request-changes', 'comment']);
  assert.deepEqual(decisionButtons.map((b) => b.attrs['data-review-decide']), ['approve', 'request-changes', 'comment']);
  assert.deepEqual(decisionButtons.map((b) => texts(b, []).join('')), ['Approve', 'Request changes', 'Comment']);
  // A blank note disables the non-approval decisions: the domain flow needs
  // a reason for anything but an approval.
  assert.deepEqual(decisionButtons.map((b) => 'disabled' in b.attrs), [false, true, true]);

  const threadItems = findAll(tree, (n) => n.tag === 'li' && 'data-thread-id' in n.attrs);
  assert.deepEqual(threadItems.map((li) => li.attrs['data-thread-id']), ['th-1', 'th-2', 'th-3']);
  assert.deepEqual(threadItems.map((li) => li.attrs['data-thread-status']), ['open', 'closed', 'orphaned']);
  assert.ok(texts(threadItems[0], []).includes('fix this <b>now</b>'), 'reply markup stays a text node');
  assert.ok(texts(threadItems[0], []).includes('Open'));
  assert.ok(texts(threadItems[1], []).includes('Resolved'));
  assert.ok(texts(threadItems[2], []).includes('Orphaned'));

  // Only an open thread carries a reply composer and a resolve control.
  const reply = find(threadItems[0], (n) => n.attrs['data-review-reply'] === 'th-1');
  assert.ok(reply);
  assert.equal(reply.tag, 'textarea');
  assert.equal(reply.attrs['aria-label'], 'Reply to th-1');
  assert.deepEqual(texts(reply, []), ['']);
  const replySend = find(threadItems[0], (n) => n.attrs['data-review-reply-send'] === 'th-1');
  assert.equal(replySend.tag, 'button');
  assert.equal(replySend.attrs.disabled, '');
  assert.deepEqual(texts(replySend, []), ['Send reply']);
  const resolve = find(threadItems[0], (n) => n.attrs['data-review-resolve'] === 'th-1');
  assert.equal(resolve.tag, 'button');
  assert.equal('disabled' in resolve.attrs, false);
  assert.deepEqual(texts(resolve, []), ['Resolve']);
  for (const closed of [threadItems[1], threadItems[2]]) {
    assert.equal(findOrNull(closed, (n) => n.attrs['data-review-reply'] !== undefined), null);
    assert.equal(findOrNull(closed, (n) => n.attrs['data-review-resolve'] !== undefined), null);
  }
  assert.ok(texts(threadItems[1], []).includes('Resolved by: bob'));
  assert.equal(texts(threadItems[2], []).some((t) => t.startsWith('Resolved by')), false);

  const draft = find(tree, (n) => n.attrs['data-review-draft'] !== undefined);
  assert.equal(draft.tag, 'textarea');
  assert.equal(draft.attrs['data-review-draft'], '');
  assert.equal(draft.attrs['aria-label'], 'Review draft');
  assert.deepEqual(texts(draft, []), ['']);
  const send = find(tree, (n) => n.attrs['data-review-send'] !== undefined);
  assert.equal(send.attrs.disabled, '');
  assert.deepEqual(texts(send, []), ['Send review']);

  // Every node and attribute is inside the renderer's closed allowlists.
  for (const node of findAll(tree, () => true)) {
    assert.ok((RENDER_TAGS as readonly string[]).includes(node.tag), `tag ${node.tag}`);
    for (const key of Object.keys(node.attrs)) assert.ok((RENDER_ATTRS as readonly string[]).includes(key), `attr ${key}`);
  }
  assert.equal(findAll(tree, (n) => n.tag === 'b').length, 0);
});

test('buildReviewTree covers empty states, active file, draft state and an ended agent session', () => {
  const labels = LABELS;
  const emptyFiles = buildReviewLayout(normalizeReview({ reviewId: 'r0', revision: 1, digest: 'd0' }));
  const emptyTree = buildReviewTree(emptyFiles, labels);
  const emptyDoc = find(emptyTree, (n) => n.tag === 'section' && n.attrs['aria-label'] === 'Review document');
  assert.equal(txt(el(el(emptyDoc.children[0]).children[0])), 'No file selected');
  assert.deepEqual(texts(emptyDoc, []).slice(1), ['No textual changes']);
  assert.equal(texts(find(emptyTree, (n) => n.tag === 'nav'), []).includes('No changed files'), true);
  assert.equal(texts(find(emptyTree, (n) => n.tag === 'aside'), []).includes('No threads'), true);
  assert.equal(findAll(emptyTree, (n) => n.tag === 'table').length, 0);

  const noHunks = buildReviewLayout(normalizeReview({
    reviewId: 'r1', revision: 1, digest: 'd1', files: [{ path: 'empty.txt' }], threads: [],
  }));
  const noHunksTree = buildReviewTree(noHunks, labels);
  assert.equal(
    texts(find(noHunksTree, (n) => n.tag === 'section' && n.attrs['aria-label'] === 'Review document'), [])
      .includes('No textual changes'),
    true,
  );
  assert.equal(findAll(noHunksTree, (n) => n.tag === 'table').length, 0);

  const active = buildReviewLayout(doc(), { activeFile: 'src/b.mjs', draft: '   ' });
  const activeTree = buildReviewTree(active, labels);
  const activeButtons = findAll(activeTree, (n) => n.tag === 'button' && 'data-review-file' in n.attrs);
  assert.equal(activeButtons[0].attrs['aria-current'], undefined);
  assert.equal(activeButtons[1].attrs['aria-current'], 'true');
  assert.deepEqual(texts(find(activeTree, (n) => n.attrs['data-review-draft'] !== undefined), []), ['   ']);
  assert.equal(find(activeTree, (n) => n.attrs['data-review-send'] !== undefined).attrs.disabled, '');

  const ready = buildReviewLayout(doc(), { draft: 'needs work' });
  const readyTree = buildReviewTree(ready, labels);
  const send = find(readyTree, (n) => n.attrs['data-review-send'] !== undefined);
  assert.equal('disabled' in send.attrs, false);

  // A non-blank note enables the change-requesting and comment decisions;
  // whitespace alone still leaves them disabled.
  const noted = buildReviewTree(buildReviewLayout(doc(), { note: 'rename the binding' }), labels);
  const notedArea = find(noted, (n) => n.attrs['data-review-note'] !== undefined);
  assert.deepEqual(texts(notedArea, []), ['rename the binding']);
  assert.deepEqual(findAll(noted, (n) => n.tag === 'button' && 'data-review-decide' in n.attrs)
    .map((b) => 'disabled' in b.attrs), [false, false, false]);
  const spacedNote = buildReviewTree(buildReviewLayout(doc(), { note: '   ' }), labels);
  assert.deepEqual(findAll(spacedNote, (n) => n.tag === 'button' && 'data-review-decide' in n.attrs)
    .map((b) => 'disabled' in b.attrs), [false, true, true]);

  const readyReply = buildReviewLayout(doc(), { replies: { 'th-1': 'looks good' } });
  const readyReplyTree = buildReviewTree(readyReply, labels);
  const readyReplySend = find(readyReplyTree, (n) => n.attrs['data-review-reply-send'] === 'th-1');
  assert.equal('disabled' in readyReplySend.attrs, false);
  assert.deepEqual(texts(find(readyReplyTree, (n) => n.attrs['data-review-reply'] === 'th-1'), []), ['looks good']);
  const blankReply = buildReviewTree(buildReviewLayout(doc(), { replies: { 'th-1': '   ' } }), labels);
  assert.equal(find(blankReply, (n) => n.attrs['data-review-reply-send'] === 'th-1').attrs.disabled, '');

  const decided = buildReviewTree(buildReviewLayout({ ...doc(), status: 'approved' }), labels);
  assert.equal(txt(el(find(decided, (n) => n.attrs['data-review-status'] === 'approved').children[0])), 'Approved');
  assert.equal(findAll(decided, (n) => n.tag === 'button' && 'data-review-decide' in n.attrs)
    .every((b) => b.attrs.disabled === ''), true);

  const gone = buildReviewLayout({ ...doc(), agentAlive: false }, { draft: 'kept' });
  const goneTree = buildReviewTree(gone, labels);
  const note = find(goneTree, (n) => n.tag === 'p' && n.attrs.role === 'note');
  assert.deepEqual(texts(note, []), ['Agent session ended; draft is kept']);
  assert.equal(find(goneTree, (n) => n.attrs['data-review-send'] !== undefined).attrs.disabled, '');
  assert.deepEqual(texts(find(goneTree, (n) => n.attrs['data-review-draft'] !== undefined), []), ['kept']);
  assert.deepEqual(texts(find(goneTree, (n) => n.attrs['data-review-note'] !== undefined), []), ['']);
  assert.equal('disabled' in find(goneTree, (n) => n.attrs['data-review-note'] !== undefined).attrs, false);
  assert.equal(findAll(goneTree, (n) => n.tag === 'button' && 'data-review-decide' in n.attrs)
    .every((b) => b.attrs.disabled === ''), true);
  assert.equal(find(goneTree, (n) => n.attrs['data-review-reply-send'] === 'th-1').attrs.disabled, '');
  assert.equal(find(goneTree, (n) => n.attrs['data-review-resolve'] === 'th-1').attrs.disabled, '');
  const anonymous = buildReviewLayout(normalizeReview({
    reviewId: 'r3', revision: 1, digest: 'd3', threads: [{
      id: 't1', anchor: { file: 'x', line: 1, quote: 'q' }, replies: [{ body: 'no author' }],
    }],
  }));
  const anonymousTree = buildReviewTree(anonymous, labels);
  assert.ok(texts(anonymousTree, []).includes('Unknown author'));
});

test('buildReviewTree falls back to label keys and refuses malformed layouts and catalogs', () => {
  const layout = buildReviewLayout(doc());
  const bare = buildReviewTree(layout, {});
  assert.equal(find(bare, (n) => n.tag === 'nav').attrs['aria-label'], 'review.nav');
  assert.equal(
    find(bare, (n) => n.tag === 'section' && n.attrs['aria-label'] === 'review.document').tag,
    'section',
  );
  assert.equal(find(bare, (n) => n.tag === 'aside').attrs['aria-label'], 'review.threads');
  const withoutOptional: Record<string, string> = { ...LABELS };
  delete withoutOptional['review.noThreads'];
  assert.ok(findAll(buildReviewTree(buildReviewLayout(doc()), withoutOptional), () => true).length > 0);

  v(() => buildReviewTree(raw(null), LABELS));
  v(() => buildReviewTree(raw({ ...layout, reviewId: '' }), LABELS));
  v(() => buildReviewTree(raw({ ...layout, files: 'x' }), LABELS));
  v(() => buildReviewTree(raw({ ...layout, rows: null }), LABELS));
  v(() => buildReviewTree(raw({ ...layout, threads: {} }), LABELS));
  v(() => buildReviewTree(raw({ ...layout, draft: 5 }), LABELS));
  v(() => buildReviewTree(raw({ ...layout, note: 5 }), LABELS));
  v(() => buildReviewTree(raw({ ...layout, note: null }), LABELS));
  v(() => buildReviewTree(raw({ ...layout, agentAlive: 'yes' }), LABELS));
  v(() => buildReviewTree(raw({ ...layout, openCount: -1 }), LABELS));
  v(() => buildReviewTree(raw({ ...layout, activeFile: '' }), LABELS));
  v(() => buildReviewTree(raw({ ...layout, status: 'done' }), LABELS));
  v(() => buildReviewTree(raw({ ...layout, threads: [null] }), LABELS));
  v(() => buildReviewTree(raw({ ...layout, threads: [{ ...layout.threads[0], replyDraft: 5 }] }), LABELS));
  v(() => buildReviewTree(raw({ ...layout, composer: 'x' }), LABELS));
  v(() => buildReviewTree(raw({ ...layout, composer: { file: '', line: 1, draft: '' } }), LABELS));
  v(() => buildReviewTree(raw({ ...layout, composer: { file: 'a', line: 0, draft: '' } }), LABELS));
  v(() => buildReviewTree(raw({ ...layout, composer: { file: 'a', line: 1, draft: 5 } }), LABELS));
  v(() => buildReviewTree(layout, raw([])));
  v(() => buildReviewTree(layout, raw({ 'review.nav': '' })));
});

test('review drafts persist by content-addressed key and survive across store instances', () => {
  const storage = memoryStorage();
  const drafts = createReviewDrafts({ storage });
  const ref = { reviewId: 'rev/1', revision: 2, digest: 'd-1' };
  assert.equal(draftKey(ref), 'operon.review.draft.v1:rev%2F1:2:d-1');
  assert.equal(drafts.load(ref), null);

  drafts.save({ ...ref, draft: 'hello draft' });
  assert.equal(drafts.load(ref), 'hello draft');
  assert.equal(storage.map.size, 1);
  const stored = JSON.parse(storage.map.get(draftKey(ref))!);
  assert.deepEqual(stored, {
    version: DRAFT_VERSION, reviewId: 'rev/1', revision: 2, digest: 'd-1', draft: 'hello draft',
  });

  const reopened = createReviewDrafts({ storage });
  assert.equal(reopened.load(ref), 'hello draft');

  const otherRevision = { ...ref, revision: 3 };
  reopened.save({ ...otherRevision, draft: 'next revision' });
  assert.equal(reopened.load(ref), 'hello draft');
  assert.equal(reopened.load(otherRevision), 'next revision');
  assert.equal(reopened.load({ ...ref, digest: 'd-2' }), null);

  reopened.discard(ref);
  assert.equal(reopened.load(ref), null);
  assert.equal(reopened.load(otherRevision), 'next revision');

  const max = 'x'.repeat(REVIEW_DRAFT_MAX);
  reopened.save({ ...ref, draft: max });
  assert.equal(reopened.load(ref), max);
  assert.equal(reopened.load(ref)!.length, REVIEW_DRAFT_MAX);

  // Reply drafts are content-addressed per thread and revision.
  assert.equal(replyDraftKey(ref, 'th/1'), 'operon.review.reply.v1:rev%2F1:2:d-1:th%2F1');
  assert.equal(reopened.loadReply(ref, 'th/1'), null);
  reopened.saveReply({ ...ref, threadId: 'th/1', draft: 'reply body' });
  assert.equal(reopened.loadReply(ref, 'th/1'), 'reply body');
  assert.equal(reopened.loadReply(ref, 'th-2'), null);
  assert.equal(reopened.loadReply(otherRevision, 'th/1'), null);
  assert.equal(reopened.loadReply({ ...ref, digest: 'd-2' }, 'th/1'), null);
  const storedReply = JSON.parse(storage.map.get(replyDraftKey(ref, 'th/1'))!);
  assert.deepEqual(storedReply, {
    version: DRAFT_VERSION, reviewId: 'rev/1', revision: 2, digest: 'd-1', threadId: 'th/1', draft: 'reply body',
  });
  reopened.saveReply({ ...otherRevision, threadId: 'th/1', draft: 'next reply' });
  assert.equal(reopened.loadReply(ref, 'th/1'), 'reply body');
  assert.equal(reopened.loadReply(otherRevision, 'th/1'), 'next reply');
  reopened.discardReply(ref, 'th/1');
  assert.equal(reopened.loadReply(ref, 'th/1'), null);
  assert.equal(reopened.loadReply(otherRevision, 'th/1'), 'next reply');

  v(() => replyDraftKey(raw(null), 't'));
  v(() => replyDraftKey(ref, ''));
  v(() => replyDraftKey(ref, raw(5)));

  // The decision note is a separate content-addressed draft beside the
  // summary, reply, thread and pending drafts.
  assert.equal(noteDraftKey(ref), 'operon.review.note.v1:rev%2F1:2:d-1');
  assert.equal(reopened.loadNote(ref), null);
  reopened.saveNote({ ...ref, draft: 'needs a guard' });
  assert.equal(reopened.loadNote(ref), 'needs a guard');
  assert.equal(reopened.load(ref), max);
  assert.equal(reopened.loadNote(otherRevision), null);
  assert.equal(reopened.loadNote({ ...ref, digest: 'd-2' }), null);
  assert.deepEqual(JSON.parse(storage.map.get(noteDraftKey(ref))!), {
    version: DRAFT_VERSION, reviewId: 'rev/1', revision: 2, digest: 'd-1', draft: 'needs a guard',
  });
  reopened.saveNote({ ...otherRevision, draft: 'next note' });
  assert.equal(reopened.loadNote(ref), 'needs a guard');
  assert.equal(reopened.loadNote(otherRevision), 'next note');
  reopened.discardNote(ref);
  assert.equal(reopened.loadNote(ref), null);
  assert.equal(reopened.loadNote(otherRevision), 'next note');
});

test('review drafts treat unreadable stored entries as absent and refuse bad input or writes loudly', () => {
  const storage = memoryStorage();
  const drafts = createReviewDrafts({ storage });
  const ref = { reviewId: 'rev-1', revision: 'r1', digest: 'd-1' };
  const key = draftKey(ref);

  storage.setItem(key, 'not json');
  assert.equal(drafts.load(ref), null);
  storage.setItem(key, JSON.stringify({ version: 2, reviewId: 'rev-1', revision: 'r1', digest: 'd-1', draft: 'x' }));
  assert.equal(drafts.load(ref), null);
  storage.setItem(key, JSON.stringify({ version: 1, reviewId: 'other', revision: 'r1', digest: 'd-1', draft: 'x' }));
  assert.equal(drafts.load(ref), null);
  storage.setItem(key, JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r1', digest: 'd-1', draft: 5 }));
  assert.equal(drafts.load(ref), null);
  storage.setItem(key, '[]');
  assert.equal(drafts.load(ref), null);
  storage.setItem(key, JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r2', digest: 'd-1', draft: 'x' }));
  assert.equal(drafts.load(ref), null);
  storage.setItem(key, JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r1', digest: 'd-2', draft: 'x' }));
  assert.equal(drafts.load(ref), null);

  const replyKey = replyDraftKey(ref, 'th-1');
  storage.setItem(replyKey, 'bad');
  assert.equal(drafts.loadReply(ref, 'th-1'), null);
  storage.setItem(replyKey, JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r1', digest: 'd-1', threadId: 'th-2', draft: 'x' }));
  assert.equal(drafts.loadReply(ref, 'th-1'), null);
  storage.setItem(replyKey, JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r1', digest: 'd-1', threadId: 'th-1', draft: 'ok' }));
  assert.equal(drafts.loadReply(ref, 'th-1'), 'ok');

  v(() => draftKey({ reviewId: '', revision: 1, digest: 'd' }));
  v(() => draftKey({ reviewId: 'r', revision: -1, digest: 'd' }));
  v(() => draftKey({ reviewId: 'r', revision: 1.5, digest: 'd' }));
  v(() => draftKey({ reviewId: 'r', revision: '', digest: 'd' }));
  v(() => draftKey({ reviewId: 'r', revision: 1, digest: '' }));
  v(() => drafts.save(raw({ ...ref, draft: 5 })));
  v(() => drafts.save({ ...ref, draft: 'x'.repeat(REVIEW_DRAFT_MAX + 1) }));
  v(() => drafts.save(raw(null)));
  v(() => drafts.load(raw(null)));
  v(() => drafts.discard(raw(null)));
  v(() => drafts.saveReply(raw(null)));
  v(() => drafts.saveReply({ ...ref, threadId: '', draft: 'x' }));
  v(() => drafts.saveReply(raw({ ...ref, threadId: 'th-1', draft: 5 })));
  v(() => drafts.saveReply({ ...ref, threadId: 'th-1', draft: 'x'.repeat(REVIEW_DRAFT_MAX + 1) }));
  v(() => drafts.loadReply(raw(null), 'th-1'));
  v(() => drafts.loadReply(ref, ''));
  v(() => drafts.discardReply(ref, ''));
  v(() => createReviewDrafts());
  v(() => createReviewDrafts(null));
  v(() => createReviewDrafts({ storage: {} }));
  v(() => createReviewDrafts({ storage: { getItem() {}, setItem() {} } }));
  v(() => createReviewDrafts({ storage: { getItem() {}, removeItem() {} } }));
  v(() => createReviewDrafts({ storage: { setItem() {}, removeItem() {} } }));

  const noteKey = noteDraftKey(ref);
  storage.setItem(noteKey, 'not json');
  assert.equal(drafts.loadNote(ref), null);
  storage.setItem(noteKey, JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r1', digest: 'd-1', draft: 5 }));
  assert.equal(drafts.loadNote(ref), null);
  storage.setItem(noteKey, JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r2', digest: 'd-1', draft: 'x' }));
  assert.equal(drafts.loadNote(ref), null);
  storage.setItem(noteKey, JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r1', digest: 'd-1', draft: 'ok' }));
  assert.equal(drafts.loadNote(ref), 'ok');

  v(() => noteDraftKey({ reviewId: '', revision: 1, digest: 'd' }));
  v(() => drafts.saveNote(raw(null)));
  v(() => drafts.saveNote(raw({ ...ref, draft: 5 })));
  v(() => drafts.loadNote(raw(null)));
  v(() => drafts.discardNote(raw(null)));

  const denied = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('quota'); },
    removeItem() { throw new Error('denied'); },
  };
  const hostile = createReviewDrafts({ storage: denied });
  assert.equal(hostile.load(ref), null, 'an unreadable storage cannot break rendering');
  assert.equal(hostile.loadNote(ref), null);
  v(() => hostile.save({ ...ref, draft: 'x' }));
  v(() => hostile.discard(ref));
  v(() => hostile.saveReply({ ...ref, threadId: 'th-1', draft: 'x' }));
  v(() => hostile.discardReply(ref, 'th-1'));
  v(() => hostile.saveNote({ ...ref, draft: 'x' }));
  v(() => hostile.discardNote(ref));
});

test('a view carrying a review projects it into the model and render tree without repeating the raw data', () => {
  const labels = { ...LABELS };
  const reviewDoc = doc();
  const model = buildViewModel('v-run', {
    kind: 'agent.run',
    lsn: 4,
    data: { runId: 'r1', review: reviewDoc },
  });
  assert.equal(model.review!.reviewId, 'rev-1');
  assert.equal(Object.isFrozen(model.review), true);
  assert.equal(model.tree, null);

  const tree = buildRenderTree(model, labels, { review: { activeFile: 'src/b.mjs', draft: 'draft text' } });
  const dts = findAll(tree, (n) => n.tag === 'dt').map((n) => txt(n.children[0]));
  assert.deepEqual(dts, ['runId'], 'the review document is not echoed as generic run data');
  assert.equal(find(tree, (n) => n.attrs['data-review-panel'] === 'rev-1') !== null, true);
  assert.deepEqual(texts(find(tree, (n) => n.attrs['data-review-draft'] !== undefined), []), ['draft text']);
  const activeButton = find(tree, (n) => n.attrs['data-review-file'] === 'src/b.mjs');
  assert.equal(activeButton.attrs['aria-current'], 'true');

  const defaults = buildRenderTree(model, labels);
  assert.deepEqual(texts(find(defaults, (n) => n.attrs['data-review-draft'] !== undefined), []), ['']);
  assert.equal(find(defaults, (n) => n.attrs['data-review-file'] === 'docs/a.md').attrs['aria-current'], 'true');

  const reviewOnly = buildViewModel('v-run', {
    kind: 'agent.run', lsn: 5, data: { review: reviewDoc },
  });
  const reviewOnlyTree = buildRenderTree(reviewOnly, labels);
  assert.equal(findAll(reviewOnlyTree, (n) => n.tag === 'dt').length, 0);
  assert.ok(find(reviewOnlyTree, (n) => n.attrs['data-review-panel'] === 'rev-1'));

  const plain = buildViewModel('v-run', {
    kind: 'agent.run', lsn: 6, data: { runId: 'r2' },
  });
  assert.equal(plain.review, null);

  v(() => buildViewModel('v-run', {
    kind: 'agent.run', lsn: 7, data: { review: { reviewId: 'bad' } },
  }));
  v(() => buildRenderTree(model, labels, raw({ review: null })));
  v(() => buildRenderTree(model, labels, raw({ review: { draft: 5 } })));

  const oddData = { ...buildViewModel('v-run', { kind: 'agent.run', lsn: 8, data: {} }), data: ['x'], review: normalizeReview(doc()) };
  const oddTree = buildRenderTree(oddData, labels);
  assert.ok(find(oddTree, (n) => n.attrs['data-review-panel'] === 'rev-1'));
  assert.equal(findAll(oddTree, (n) => n.tag === 'dl').length, 0);

  const scalar = buildViewModel('v-run', { kind: 'agent.run', lsn: 9, data: 'plain text' });
  assert.equal(scalar.review, null);
  assert.equal(findAll(buildRenderTree(scalar, labels), (n) => n.tag === 'dt').length, 0);
});

test('the review tree anchors inline thread composers to diff lines and stores thread drafts by file and line', () => {
  const ref = { reviewId: 'rev-1', revision: 'r2', digest: 'd-abc' };
  assert.equal(threadDraftKey(ref, 'src/b.mjs', 2), 'operon.review.thread.v1:rev-1:r2:d-abc:src%2Fb.mjs:2');
  v(() => threadDraftKey(raw(null), 'src/b.mjs', 2));
  v(() => threadDraftKey(ref, '', 2));
  v(() => threadDraftKey(ref, 'src/b.mjs', 0));
  v(() => threadDraftKey(ref, 'src/b.mjs', 1.5));
  v(() => threadDraftKey(ref, 'src/b.mjs', raw('2')));

  // A composer row renders only on the row of the active file that matches
  // its new-line anchor; blank drafts disable its send button and an ended
  // session disables every comment control while cancel stays usable.
  const composer = { file: 'docs/a.md', line: 11, draft: 'please explain' };
  const tree = buildReviewTree(buildReviewLayout(doc(), { activeFile: 'docs/a.md', draft: 'overall', composer }), LABELS);
  const composerRow = find(tree, (n) => n.tag === 'tr' && 'data-review-composer' in n.attrs);
  assert.ok(composerRow);
  assert.equal(composerRow.attrs['data-review-composer'], 'docs/a.md:11');
  const cell = el(composerRow.children[0]);
  assert.equal(cell.tag, 'td');
  assert.equal(cell.attrs.colspan, '4');
  const area = find(cell, (n) => n.tag === 'textarea');
  assert.equal(area.attrs['data-review-thread-draft'], '');
  assert.equal(area.attrs['aria-label'], 'New thread on docs/a.md:11');
  assert.deepEqual(texts(area, []), ['please explain']);
  const add = find(cell, (n) => n.attrs['data-review-thread-send'] !== undefined);
  assert.equal(add.tag, 'button');
  assert.equal('disabled' in add.attrs, false);
  assert.deepEqual(texts(add, []), ['Add comment']);
  const cancel = find(cell, (n) => n.attrs['data-review-thread-cancel'] !== undefined);
  assert.equal(cancel.tag, 'button');
  assert.equal('disabled' in cancel.attrs, false);
  assert.deepEqual(texts(cancel, []), ['Cancel']);
  assert.ok(find(tree, (n) => n.attrs['data-review-draft'] !== undefined), 'the summary draft stays separate');
  const dataRows = findAll(tree, (n) => n.tag === 'tr').filter((tr) => !('data-review-composer' in tr.attrs));
  assert.equal(dataRows.length, 4, 'three diff rows plus the header row');
  for (const node of findAll(tree, () => true)) {
    assert.ok((RENDER_TAGS as readonly string[]).includes(node.tag), `tag ${node.tag}`);
    for (const key of Object.keys(node.attrs)) assert.ok((RENDER_ATTRS as readonly string[]).includes(key), `attr ${key}`);
  }

  const blank = buildReviewTree(buildReviewLayout(doc(), {
    activeFile: 'docs/a.md', composer: { file: 'docs/a.md', line: 11, draft: '   ' },
  }), LABELS);
  assert.equal(find(blank, (n) => n.attrs['data-review-thread-send'] !== undefined).attrs.disabled, '');

  const gone = buildReviewTree(buildReviewLayout({ ...doc(), agentAlive: false }, {
    activeFile: 'docs/a.md', composer: { file: 'docs/a.md', line: 11, draft: 'kept' },
  }), LABELS);
  const goneButtons = findAll(gone, (n) => n.tag === 'button' && 'data-review-comment' in n.attrs);
  assert.equal(goneButtons.length, 2);
  assert.equal(goneButtons.every((b) => b.attrs.disabled === ''), true);
  assert.equal(find(gone, (n) => n.attrs['data-review-thread-send'] !== undefined).attrs.disabled, '');
  assert.equal(find(gone, (n) => n.attrs['data-review-thread-cancel'] !== undefined).attrs.disabled, undefined);
  assert.deepEqual(texts(find(gone, (n) => n.tag === 'textarea' && n.attrs['data-review-thread-draft'] !== undefined), []), ['kept']);

  // A composer anchors on a new line number: line 10 in docs/a.md is the
  // context line's new line (the deleted line only has old line 10), so the
  // composer row sits right below that context row.
  const contextLine = buildReviewTree(buildReviewLayout(doc(), {
    activeFile: 'docs/a.md', composer: { file: 'docs/a.md', line: 10, draft: 'on context' },
  }), LABELS);
  const contextRows = findAll(contextLine, (n) => n.tag === 'tr');
  const composerIndex = contextRows.findIndex((tr) => 'data-review-composer' in tr.attrs);
  assert.equal(composerIndex, 3, 'header row, delete row, context row, then its composer row');
  assert.equal(txt(el(el(contextRows[composerIndex - 1]).children[1]).children[0]), '10');

  // A composer that names another file or a line the active file lacks
  // renders no row rather than failing the whole review.
  for (const misplaced of [
    { file: 'src/b.mjs', line: 2, draft: 'x' },
    { file: 'docs/a.md', line: 12, draft: 'x' },
    { file: 'docs/a.md', line: 9, draft: 'x' },
  ]) {
    const other = buildReviewTree(buildReviewLayout(doc(), { activeFile: 'docs/a.md', composer: misplaced }), LABELS);
    assert.equal(findOrNull(other, (n) => n.tag === 'tr' && 'data-review-composer' in n.attrs), null, JSON.stringify(misplaced));
  }

  const storage = memoryStorage();
  const drafts = createReviewDrafts({ storage });
  assert.equal(drafts.loadThread(ref, 'src/b.mjs', 2), null);
  drafts.saveThread({ ...ref, file: 'src/b.mjs', line: 2, draft: 'inline note' });
  assert.equal(drafts.loadThread(ref, 'src/b.mjs', 2), 'inline note');
  assert.equal(drafts.loadThread(ref, 'src/b.mjs', 1), null);
  assert.equal(drafts.loadThread({ ...ref, revision: 'r3' }, 'src/b.mjs', 2), null);
  assert.deepEqual(JSON.parse(storage.map.get(threadDraftKey(ref, 'src/b.mjs', 2))!), {
    version: DRAFT_VERSION, reviewId: 'rev-1', revision: 'r2', digest: 'd-abc',
    file: 'src/b.mjs', line: 2, draft: 'inline note',
  });
  drafts.save({ ...ref, draft: 'overall summary' });
  assert.equal(drafts.loadThread(ref, 'src/b.mjs', 2), 'inline note');
  assert.equal(drafts.load(ref), 'overall summary');

  const threadKey = threadDraftKey(ref, 'src/b.mjs', 2);
  storage.setItem(threadKey, 'not json');
  assert.equal(drafts.loadThread(ref, 'src/b.mjs', 2), null);
  storage.setItem(threadKey, JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r2', digest: 'd-abc', file: 'src/b.mjs', line: 1, draft: 'x' }));
  assert.equal(drafts.loadThread(ref, 'src/b.mjs', 2), null);
  storage.setItem(threadKey, JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r2', digest: 'd-abc', file: 'other', line: 2, draft: 'x' }));
  assert.equal(drafts.loadThread(ref, 'src/b.mjs', 2), null);
  storage.setItem(threadKey, JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r2', digest: 'd-abc', file: 'src/b.mjs', line: 2, draft: 5 }));
  assert.equal(drafts.loadThread(ref, 'src/b.mjs', 2), null);
  storage.setItem(threadKey, JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r2', digest: 'd-abc', file: 'src/b.mjs', line: 2, draft: 'ok' }));
  assert.equal(drafts.loadThread(ref, 'src/b.mjs', 2), 'ok');
  drafts.discardThread(ref, 'src/b.mjs', 2);
  assert.equal(drafts.loadThread(ref, 'src/b.mjs', 2), null);

  v(() => drafts.saveThread(raw(null)));
  v(() => drafts.saveThread({ ...ref, file: '', line: 2, draft: 'x' }));
  v(() => drafts.saveThread({ ...ref, file: 'a', line: 0, draft: 'x' }));
  v(() => drafts.saveThread(raw({ ...ref, file: 'a', line: 2, draft: 5 })));
  v(() => drafts.saveThread({ ...ref, file: 'a', line: 2, draft: 'x'.repeat(REVIEW_DRAFT_MAX + 1) }));
  v(() => drafts.loadThread(raw(null), 'a', 1));
  v(() => drafts.loadThread(ref, '', 1));
  v(() => drafts.loadThread(ref, 'a', -1));
  v(() => drafts.discardThread(ref, 'a', 0));
  const denied = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('quota'); },
    removeItem() { throw new Error('denied'); },
  };
  const hostile = createReviewDrafts({ storage: denied });
  assert.equal(hostile.loadThread(ref, 'a', 1), null);
  v(() => hostile.saveThread({ ...ref, file: 'a', line: 1, draft: 'x' }));
  v(() => hostile.discardThread(ref, 'a', 1));

  // The render tree threads the composer option through the view model.
  const model = buildViewModel('v-run', { kind: 'agent.run', lsn: 4, data: { review: doc() } });
  const treeWithComposer = buildRenderTree(model, LABELS, {
    review: { activeFile: 'docs/a.md', composer: { file: 'docs/a.md', line: 11, draft: 'through the view' } },
  });
  assert.equal(find(treeWithComposer, (n) => n.tag === 'tr' && n.attrs['data-review-composer'] === 'docs/a.md:11') !== null, true);
  assert.deepEqual(texts(find(treeWithComposer, (n) => n.attrs['data-review-thread-draft'] !== undefined), []), ['through the view']);
  assert.equal(findOrNull(buildRenderTree(model, LABELS), (n) => n.tag === 'tr' && 'data-review-composer' in n.attrs), null);
});

test('pending review drafts batch comments by file and line and survive across store instances', () => {
  const ref = { reviewId: 'rev-1', revision: 'r2', digest: 'd-abc' };
  assert.equal(pendingDraftKey(ref), 'operon.review.pending.v1:rev-1:r2:d-abc');
  v(() => pendingDraftKey(raw(null)));
  v(() => pendingDraftKey({ reviewId: 'rev-1', revision: 'r2', digest: '' }));

  const storage = memoryStorage();
  const drafts = createReviewDrafts({ storage });
  assert.deepEqual(drafts.loadPending(ref), []);
  drafts.savePending({
    ...ref,
    items: [
      { file: 'src/b.mjs', line: 2, body: 'second' },
      { file: 'docs/a.md', line: 11, body: 'first' },
    ],
  });
  assert.deepEqual(JSON.parse(storage.map.get(pendingDraftKey(ref))!), {
    version: DRAFT_VERSION,
    reviewId: 'rev-1',
    revision: 'r2',
    digest: 'd-abc',
    items: [
      { file: 'docs/a.md', line: 11, body: 'first' },
      { file: 'src/b.mjs', line: 2, body: 'second' },
    ],
  });
  const loaded = drafts.loadPending(ref);
  assert.equal(Object.isFrozen(loaded), true);
  assert.equal(Object.isFrozen(loaded[0]), true);
  assert.deepEqual(loaded, [
    { file: 'docs/a.md', line: 11, body: 'first' },
    { file: 'src/b.mjs', line: 2, body: 'second' },
  ]);
  assert.deepEqual(createReviewDrafts({ storage }).loadPending(ref), loaded);
  assert.deepEqual(drafts.loadPending({ ...ref, revision: 'r3' }), []);
  assert.deepEqual(drafts.loadPending({ ...ref, digest: 'd-2' }), []);

  drafts.savePending({ ...ref, items: [{ file: 'a', line: 9, body: 'nine' }, { file: 'a', line: 2, body: 'two' }] });
  assert.deepEqual(drafts.loadPending(ref).map((item) => item.line), [2, 9]);

  // An empty batch clears the stored key rather than keeping an empty record.
  drafts.savePending({ ...ref, items: [] });
  assert.equal(storage.map.has(pendingDraftKey(ref)), false);
  assert.deepEqual(drafts.loadPending(ref), []);

  drafts.savePending({ ...ref, items: [{ file: 'a', line: 2, body: 'two' }] });
  drafts.discardPending(ref);
  assert.equal(storage.map.has(pendingDraftKey(ref)), false);
  assert.deepEqual(drafts.loadPending(ref), []);

  // The batch is independent from the summary, reply and per-line drafts.
  drafts.save({ ...ref, draft: 'summary' });
  drafts.saveThread({ ...ref, file: 'a', line: 2, draft: 'thread' });
  drafts.saveReply({ ...ref, threadId: 'th-1', draft: 'reply' });
  drafts.savePending({ ...ref, items: [{ file: 'a', line: 2, body: 'batch' }] });
  drafts.discardPending(ref);
  assert.equal(drafts.load(ref), 'summary');
  assert.equal(drafts.loadThread(ref, 'a', 2), 'thread');
  assert.equal(drafts.loadReply(ref, 'th-1'), 'reply');

  v(() => drafts.savePending(raw(null)));
  v(() => drafts.savePending(raw({ ...ref })));
  v(() => drafts.savePending(raw({ ...ref, items: 'x' })));
  v(() => drafts.savePending(raw({ ...ref, items: [null] })));
  v(() => drafts.savePending({ ...ref, items: [{ file: '', line: 1, body: 'x' }] }));
  v(() => drafts.savePending({ ...ref, items: [{ file: 'a', line: 0, body: 'x' }] }));
  v(() => drafts.savePending({ ...ref, items: [{ file: 'a', line: 1, body: '' }] }));
  v(() => drafts.savePending({ ...ref, items: [{ file: 'a', line: 1, body: '   ' }] }));
  v(() => drafts.savePending(raw({ ...ref, items: [{ file: 'a', line: 1, body: 5 }] })));
  v(() => drafts.savePending({
    ...ref,
    items: [{ file: 'a', line: 1, body: 'x' }, { file: 'a', line: 1, body: 'y' }],
  }));
  const many = Array.from({ length: REVIEW_PENDING_MAX + 1 }, (_, i) => ({ file: 'a', line: i + 1, body: 'x' }));
  v(() => drafts.savePending({ ...ref, items: many }));
  v(() => drafts.loadPending(raw(null)));

  const key = pendingDraftKey(ref);
  const corrupt = [
    'not json',
    '[]',
    JSON.stringify({ version: 2, reviewId: 'rev-1', revision: 'r2', digest: 'd-abc', items: [] }),
    JSON.stringify({ version: 1, reviewId: 'other', revision: 'r2', digest: 'd-abc', items: [] }),
    JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r3', digest: 'd-abc', items: [] }),
    JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r2', digest: 'other', items: [] }),
    JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r2', digest: 'd-abc', items: 'x' }),
    JSON.stringify({
      version: 1, reviewId: 'rev-1', revision: 'r2', digest: 'd-abc',
      items: [{ file: 'a', line: 1, body: 'x' }, { file: 'a', line: 1, body: 'y' }],
    }),
    JSON.stringify({
      version: 1, reviewId: 'rev-1', revision: 'r2', digest: 'd-abc',
      items: [{ file: 'a', line: 1, body: 'x' }, { file: 'a', line: 2, body: 'y' }]
        .concat(Array.from({ length: REVIEW_PENDING_MAX }, (_, i) => ({ file: 'b', line: i + 1, body: 'z' }))),
    }),
    JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r2', digest: 'd-abc', items: [null] }),
    JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r2', digest: 'd-abc', items: [{ file: '', line: 1, body: 'x' }] }),
    JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r2', digest: 'd-abc', items: [{ file: 'a', line: 0, body: 'x' }] }),
    JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r2', digest: 'd-abc', items: [{ file: 'a', line: 1, body: ' ' }] }),
    JSON.stringify({ version: 1, reviewId: 'rev-1', revision: 'r2', digest: 'd-abc', items: [{ file: 'a', line: 1, body: 2 }] }),
  ];
  for (const raw of corrupt) {
    storage.setItem(key, raw);
    assert.deepEqual(drafts.loadPending(ref), [], raw);
  }
  storage.setItem(key, JSON.stringify({
    version: 1,
    reviewId: 'rev-1',
    revision: 'r2',
    digest: 'd-abc',
    items: [
      { file: 'b', line: 1, body: 'b1' },
      { file: 'a', line: 5, body: 'a5' },
      { file: 'a', line: 2, body: 'a2' },
    ],
  }));
  assert.deepEqual(drafts.loadPending(ref).map((item) => `${item.file}:${item.line}`), ['a:2', 'a:5', 'b:1']);

  const denied = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('quota'); },
    removeItem() { throw new Error('denied'); },
  };
  const hostile = createReviewDrafts({ storage: denied });
  assert.deepEqual(hostile.loadPending(ref), []);
  v(() => hostile.savePending({ ...ref, items: [{ file: 'a', line: 1, body: 'x' }] }));
  v(() => hostile.savePending({ ...ref, items: [] }));
  v(() => hostile.discardPending(ref));
});

test('buildReviewLayout normalizes pending batches and the tree renders the pending review region', () => {
  const pending = [
    { file: 'src/b.mjs', line: 2, body: 'second' },
    { file: 'docs/a.md', line: 11, body: 'first' },
  ];
  const layout = buildReviewLayout(doc(), { pending });
  assert.equal(Object.isFrozen(layout.pending), true);
  assert.equal(Object.isFrozen(layout.pending[0]), true);
  assert.deepEqual(layout.pending.map((item) => `${item.file}:${item.line}`), ['docs/a.md:11', 'src/b.mjs:2']);
  assert.deepEqual(buildReviewLayout(doc()).pending, []);
  assert.deepEqual(pending, [
    { file: 'src/b.mjs', line: 2, body: 'second' },
    { file: 'docs/a.md', line: 11, body: 'first' },
  ], 'the input batch is not mutated');

  v(() => buildReviewLayout(doc(), { pending: null }));
  v(() => buildReviewLayout(doc(), { pending: [{ file: 'a', line: 1, body: ' ' }] }));
  v(() => buildReviewLayout(doc(), { pending: [null] }));
  v(() => buildReviewLayout(doc(), {
    pending: [{ file: 'a', line: 1, body: 'x' }, { file: 'a', line: 1, body: 'y' }],
  }));
  v(() => buildReviewLayout(doc(), {
    pending: Array.from({ length: REVIEW_PENDING_MAX + 1 }, (_, i) => ({ file: 'a', line: i + 1, body: 'x' })),
  }));

  const tree = buildReviewTree(layout, LABELS);
  const section = find(tree, (n) => n.attrs['data-review-pending'] !== undefined);
  assert.equal(section.tag, 'section');
  assert.equal(section.attrs.role, 'region');
  assert.equal(section.attrs['aria-label'], 'Pending review');
  const count = find(section, (n) => n.attrs['data-review-pending-count'] !== undefined);
  assert.deepEqual(texts(count, []), ['2']);
  const items = findAll(section, (n) => n.tag === 'li' && 'data-review-pending-item' in n.attrs);
  assert.deepEqual(items.map((li) => li.attrs['data-review-pending-item']), ['docs/a.md:11', 'src/b.mjs:2']);
  assert.ok(texts(items[0], []).includes('docs/a.md:11'));
  assert.ok(texts(items[0], []).includes('first'));
  const remove = find(items[0], (n) => n.attrs['data-review-pending-remove'] !== undefined);
  assert.equal(remove.tag, 'button');
  assert.equal(remove.attrs['data-review-pending-file'], 'docs/a.md');
  assert.equal(remove.attrs['data-review-pending-remove'], '11');
  assert.equal(remove.attrs['aria-label'], 'Remove docs/a.md:11');
  assert.deepEqual(texts(remove, []), ['Remove']);
  const submit = find(section, (n) => n.attrs['data-review-pending-submit'] !== undefined);
  assert.deepEqual(texts(submit, []), ['Submit pending review']);
  assert.equal('disabled' in submit.attrs, false);

  const empty = buildReviewTree(buildReviewLayout(doc()), LABELS);
  const emptySection = find(empty, (n) => n.attrs['data-review-pending'] !== undefined);
  assert.equal(texts(emptySection, []).includes('No pending comments'), true);
  assert.equal(findAll(emptySection, (n) => n.tag === 'li').length, 0);
  assert.equal(find(empty, (n) => n.attrs['data-review-pending-submit'] !== undefined).attrs.disabled, '');

  const composerTree = buildReviewTree(buildReviewLayout(doc(), {
    activeFile: 'docs/a.md', composer: { file: 'docs/a.md', line: 11, draft: 'batch me' },
  }), LABELS);
  const add = find(composerTree, (n) => n.attrs['data-review-pending-add'] !== undefined);
  assert.equal(add.tag, 'button');
  assert.equal(add.attrs.type, 'button');
  assert.deepEqual(texts(add, []), ['Add to pending review']);
  assert.equal('disabled' in add.attrs, false);
  const blankTree = buildReviewTree(buildReviewLayout(doc(), {
    activeFile: 'docs/a.md', composer: { file: 'docs/a.md', line: 11, draft: '  ' },
  }), LABELS);
  assert.equal(find(blankTree, (n) => n.attrs['data-review-pending-add'] !== undefined).attrs.disabled, '');

  const goneTree = buildReviewTree(buildReviewLayout({ ...doc(), agentAlive: false }, { pending }), LABELS);
  assert.equal(find(goneTree, (n) => n.attrs['data-review-pending-submit'] !== undefined).attrs.disabled, '');
  assert.equal('disabled' in find(goneTree, (n) => n.attrs['data-review-pending-remove'] !== undefined).attrs, false);
  const goneComposer = buildReviewTree(buildReviewLayout({ ...doc(), agentAlive: false }, {
    activeFile: 'docs/a.md', composer: { file: 'docs/a.md', line: 11, draft: 'kept' },
  }), LABELS);
  assert.equal(find(goneComposer, (n) => n.attrs['data-review-pending-add'] !== undefined).attrs.disabled, '');

  for (const node of [...findAll(tree, () => true), ...findAll(composerTree, () => true)]) {
    assert.ok((RENDER_TAGS as readonly string[]).includes(node.tag), `tag ${node.tag}`);
    for (const key of Object.keys(node.attrs)) assert.ok((RENDER_ATTRS as readonly string[]).includes(key), `attr ${key}`);
  }

  v(() => buildReviewTree(raw({ ...layout, pending: null }), LABELS));
  v(() => buildReviewTree(raw({ ...layout, pending: [{ file: 'a', line: 1 }] }), LABELS));
  v(() => buildReviewTree({ ...layout, pending: [{ file: 'a', line: 1, body: 'x' }, { file: 'a', line: 1, body: 'y' }] }, LABELS));
});
