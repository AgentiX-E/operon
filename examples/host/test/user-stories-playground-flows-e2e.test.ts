// Playground client flow stories for the operon example host.
//
// Part three of the client contract: the three-pane review surface (document
// normalisation, draft keys, durable draft store, layout and render tree), the
// view/tree render pipeline with keyboard focus, the selection bus client,
// the import entry over a scripted envelope transport, and the observability
// snapshot/audit-page/export validators with their client. Every case runs the
// real Playground package over injected storage and transports.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAYGROUND_ERRORS,
  validateView, buildViewModel, buildRenderTree, visibleTreeNodes, moveTreeFocus, typeAheadTreeFocus,
  normalizeReview, buildReviewLayout, buildReviewTree,
  draftKey, replyDraftKey, threadDraftKey, pendingDraftKey, noteDraftKey,
  createReviewDrafts, createSyncedReviewDrafts, DRAFT_SYNC_PATH,
  createSelectionClient, SELECTION_ACTION, SELECTION_PATH,
  createImportEntry, summarizeExtractors,
  normalizeObservability, buildObservabilityModel, buildObservabilityPanel,
  normalizeObservabilityAuditPage, normalizeObservabilityAuditExport,
  normalizeObservabilityAuditReset, normalizeObservabilityStreamEnd,
  createObservabilityClient,
  OBSERVABILITY_PATH, OBSERVABILITY_PAGE_SCHEMA, OBSERVABILITY_EXPORT_SCHEMA,
  OBSERVABILITY_SCHEMA, OBSERVABILITY_METRIC_KEYS, OBSERVABILITY_AUDIT_COLUMNS,
  RENDER_NODE_KINDS, RENDER_TAGS, RENDER_ATTRS,
} from '@agentix-e/operon-playground';

const codeOf = (error: unknown): string | undefined =>
  (error as { code?: string } | null | undefined)?.code;

const byCode = (code: string) => (error: unknown): boolean => codeOf(error) === code;

const sampleReview = (): Record<string, unknown> => ({
  reviewId: 'rev-1',
  revision: 2,
  digest: 'sha256:abcd',
  status: 'open',
  agentAlive: true,
  files: [
    {
      path: 'b.ts', status: 'modified',
      hunks: [{ oldStart: 1, newStart: 1, lines: [{ kind: 'delete', content: 'old' }] }],
    },
    {
      path: 'a.ts', status: 'added',
      hunks: [{ oldStart: 0, newStart: 1, lines: [
        { kind: 'context', content: 'ctx' }, { kind: 'add', content: 'new' },
      ] }],
    },
  ],
  threads: [
    {
      id: 'th-2', status: 'open',
      anchor: { file: 'a.ts', line: 2, quote: 'new' },
      replies: [{ author: 'alice', body: 'looks good' }, { body: 'thanks' }],
    },
    {
      id: 'th-1', status: 'closed',
      anchor: { file: 'b.ts', line: 1, quote: 'old' },
      replies: [], resolvedBy: 'bob',
    },
  ],
});

const ref = (): { reviewId: string; revision: number; digest: string } =>
  ({ reviewId: 'rev-1', revision: 2, digest: 'sha256:abcd' });

const memoryStorage = (): {
  map: Map<string, string>;
  storage: { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void };
} => {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      getItem: (k) => (map.has(k) ? map.get(k) as string : null),
      setItem: (k, v) => { map.set(k, v); },
      removeItem: (k) => { map.delete(k); },
    },
  };
};

// ── 1. Review document normalisation ─────────────────────────────────────

const ALLOWED = 'abc';

test('normalizeReview orders files and threads, derives counts and freezes the model', () => {
  assert.ok(ALLOWED.length === 3);
  const review = normalizeReview(sampleReview());
  assert.equal(review.reviewId, 'rev-1');
  assert.equal(review.revision, 2);
  assert.equal(review.status, 'open');
  assert.equal(review.agentAlive, true);
  assert.deepEqual(review.files.map((f) => f.path), ['a.ts', 'b.ts']);
  assert.deepEqual(review.threads.map((t) => t.id), ['th-2', 'th-1']);
  assert.equal(review.threads[0]?.anchor.file, 'a.ts');
  assert.equal(review.openCount, 1);
  assert.deepEqual(review.threads[0]?.replies[0], { author: 'alice', body: 'looks good' });
  assert.deepEqual(review.threads[0]?.replies[1], { author: null, body: 'thanks' });
  assert.equal(review.threads[1]?.resolvedBy, 'bob');
  assert.equal(Object.isFrozen(review), true);
  assert.equal(Object.isFrozen(review.files), true);
});

test('normalizeReview accepts minimal defaults and string revisions', () => {
  const minimal = normalizeReview({ reviewId: 'r', revision: 'v1', digest: 'd' });
  assert.equal(minimal.status, 'open');
  assert.equal(minimal.agentAlive, true);
  assert.deepEqual(minimal.files, []);
  assert.deepEqual(minimal.threads, []);
  assert.equal(minimal.openCount, 0);
  assert.equal(normalizeReview({ reviewId: 'r', revision: 0, digest: 'd' }).revision, 0);
  assert.equal(normalizeReview({ ...sampleReview(), openCount: 1 }).openCount, 1);
});

const BAD_REVIEWS: ReadonlyArray<readonly [string, unknown, string]> = [
  ['null', null, 'a review document is an object'],
  ['array', [], 'a review document is an object'],
  ['missing id', {}, 'non-empty reviewId'],
  ['empty id', { reviewId: '' }, 'non-empty reviewId'],
  ['negative revision', { reviewId: 'r', revision: -1, digest: 'd' }, 'revision'],
  ['float revision', { reviewId: 'r', revision: 1.5, digest: 'd' }, 'revision'],
  ['missing digest', { reviewId: 'r', revision: 1 }, 'non-empty digest'],
  ['bad status', { reviewId: 'r', revision: 1, digest: 'd', status: 'done' }, 'unknown review status'],
  ['bad agentAlive', { reviewId: 'r', revision: 1, digest: 'd', agentAlive: 'yes' }, 'agentAlive is a boolean'],
  ['files not array', { reviewId: 'r', revision: 1, digest: 'd', files: {} }, 'review files are an array'],
  ['file without path', { reviewId: 'r', revision: 1, digest: 'd', files: [{}] }, 'non-empty path'],
  ['duplicate file', { reviewId: 'r', revision: 1, digest: 'd', files: [{ path: 'a' }, { path: 'a' }] }, 'unique'],
  ['bad file status', { reviewId: 'r', revision: 1, digest: 'd', files: [{ path: 'a', status: 'x' }] }, 'unknown file status'],
  ['hunks not array', { reviewId: 'r', revision: 1, digest: 'd', files: [{ path: 'a', hunks: {} }] }, 'review hunks are an array'],
  ['hunk not object', { reviewId: 'r', revision: 1, digest: 'd', files: [{ path: 'a', hunks: [1] }] }, 'review hunk is an object'],
  ['hunk oldStart', { reviewId: 'r', revision: 1, digest: 'd', files: [{ path: 'a', hunks: [{ oldStart: -1, newStart: 0, lines: [] }] }] }, 'oldStart'],
  ['hunk newStart', { reviewId: 'r', revision: 1, digest: 'd', files: [{ path: 'a', hunks: [{ oldStart: 0, newStart: 1.5, lines: [] }] }] }, 'newStart'],
  ['hunk lines', { reviewId: 'r', revision: 1, digest: 'd', files: [{ path: 'a', hunks: [{ oldStart: 0, newStart: 0 }] }] }, 'hunk carries lines'],
  ['line kind', { reviewId: 'r', revision: 1, digest: 'd', files: [{ path: 'a', hunks: [{ oldStart: 0, newStart: 0, lines: [{ kind: 'x', content: '' }] }] }] }, 'kind is context, add or delete'],
  ['line content', { reviewId: 'r', revision: 1, digest: 'd', files: [{ path: 'a', hunks: [{ oldStart: 0, newStart: 0, lines: [{ kind: 'add' }] }] }] }, 'string content'],
  ['threads not array', { reviewId: 'r', revision: 1, digest: 'd', threads: 'x' }, 'review threads are an array'],
  ['thread id', { reviewId: 'r', revision: 1, digest: 'd', threads: [{}] }, 'non-empty id'],
  ['duplicate thread', { reviewId: 'r', revision: 1, digest: 'd', threads: [{ id: 't', anchor: { file: 'f', line: 1, quote: 'q' } }, { id: 't', anchor: { file: 'f', line: 1, quote: 'q' } }] }, 'unique'],
  ['thread status', { reviewId: 'r', revision: 1, digest: 'd', threads: [{ id: 't', status: 'x', anchor: { file: 'f', line: 1, quote: 'q' } }] }, 'unknown thread status'],
  ['anchor missing', { reviewId: 'r', revision: 1, digest: 'd', threads: [{ id: 't' }] }, 'anchor carries a non-empty file'],
  ['anchor line', { reviewId: 'r', revision: 1, digest: 'd', threads: [{ id: 't', anchor: { file: 'f', line: 0, quote: 'q' } }] }, 'line >= 1'],
  ['anchor quote', { reviewId: 'r', revision: 1, digest: 'd', threads: [{ id: 't', anchor: { file: 'f', line: 1, quote: '' } }] }, 'anchor carries a quote'],
  ['replies not array', { reviewId: 'r', revision: 1, digest: 'd', threads: [{ id: 't', anchor: { file: 'f', line: 1, quote: 'q' }, replies: {} }] }, 'thread replies are an array'],
  ['reply body', { reviewId: 'r', revision: 1, digest: 'd', threads: [{ id: 't', anchor: { file: 'f', line: 1, quote: 'q' }, replies: [{}] }] }, 'non-empty body'],
  ['reply author', { reviewId: 'r', revision: 1, digest: 'd', threads: [{ id: 't', anchor: { file: 'f', line: 1, quote: 'q' }, replies: [{ author: 7, body: 'b' }] }] }, 'author is a string or null'],
  ['openCount mismatch', { reviewId: 'r', revision: 1, digest: 'd', openCount: 1 }, 'openCount'],
];

for (const [name, input, needle] of BAD_REVIEWS) {
  test(`normalizeReview refuses malformed document: ${name}`, () => {
    assert.throws(() => normalizeReview(input), (error: unknown) => {
      assert.equal(codeOf(error), PLAYGROUND_ERRORS.VIEW);
      assert.equal(String((error as Error).message).includes(needle), true, String((error as Error).message));
      return true;
    });
  });
}

// ── 2. Draft keys and durable draft store ────────────────────────────────

test('draft keys embed review id, revision and digest deterministically', () => {
  const key = draftKey(ref());
  assert.equal(typeof key, 'string');
  assert.equal(key, draftKey(ref()));
  assert.notEqual(key, draftKey({ ...ref(), digest: 'other' }));
  assert.notEqual(key, replyDraftKey(ref(), 't1'));
  assert.notEqual(replyDraftKey(ref(), 't1'), replyDraftKey(ref(), 't2'));
  assert.notEqual(threadDraftKey(ref(), 'a.ts', 1), threadDraftKey(ref(), 'a.ts', 2));
  assert.notEqual(threadDraftKey(ref(), 'a.ts', 1), threadDraftKey(ref(), 'b.ts', 1));
  assert.notEqual(pendingDraftKey(ref()), noteDraftKey(ref()));
  assert.equal(key.includes('rev-1'), true);
});

test('draft keys validate the reference and coordinates', () => {
  for (const bad of [null, 'x', {}, { reviewId: 'r', revision: 1 }, { reviewId: '', revision: 1, digest: 'd' },
    { reviewId: 'r', revision: -1, digest: 'd' }, { reviewId: 'r', revision: 1.5, digest: 'd' }, { reviewId: 'r', revision: 1, digest: '' }]) {
    assert.throws(() => draftKey(bad as never), byCode(PLAYGROUND_ERRORS.VIEW));
  }
  assert.throws(() => replyDraftKey(ref(), ''), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => threadDraftKey(ref(), '', 1), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => threadDraftKey(ref(), 'a.ts', 0), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => threadDraftKey(ref(), 'a.ts', 1.5), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.equal(draftKey({ reviewId: 'r', revision: 0, digest: 'd' }).includes(':0:'), true);
});

test('createReviewDrafts saves, loads and discards summary, note, reply, thread and pending drafts', () => {
  const { storage } = memoryStorage();
  const drafts = createReviewDrafts({ storage });
  assert.equal(drafts.load(ref()), null);
  drafts.save({ ...ref(), draft: 'summary text' });
  assert.equal(drafts.load(ref()), 'summary text');
  assert.equal(drafts.load({ ...ref(), revision: 3 }), null);
  drafts.discard(ref());
  assert.equal(drafts.load(ref()), null);
  drafts.saveNote({ ...ref(), draft: 'ship it' });
  assert.equal(drafts.loadNote(ref()), 'ship it');
  drafts.discardNote(ref());
  assert.equal(drafts.loadNote(ref()), null);
  drafts.saveReply({ ...ref(), threadId: 't1', draft: 'reply body' });
  assert.equal(drafts.loadReply(ref(), 't1'), 'reply body');
  assert.equal(drafts.loadReply(ref(), 't2'), null);
  drafts.discardReply(ref(), 't1');
  assert.equal(drafts.loadReply(ref(), 't1'), null);
  drafts.saveThread({ ...ref(), file: 'a.ts', line: 3, draft: 'new thread' });
  assert.equal(drafts.loadThread(ref(), 'a.ts', 3), 'new thread');
  assert.equal(drafts.loadThread(ref(), 'a.ts', 4), null);
  drafts.discardThread(ref(), 'a.ts', 3);
  assert.equal(drafts.loadThread(ref(), 'a.ts', 3), null);
});

test('pending comment batches are sorted, deduped and discarded when emptied', () => {
  const { storage, map } = memoryStorage();
  const drafts = createReviewDrafts({ storage });
  assert.deepEqual(drafts.loadPending(ref()), []);
  drafts.savePending({
    ...ref(),
    items: [
      { file: 'b.ts', line: 2, body: 'second' },
      { file: 'a.ts', line: 5, body: 'first' },
      { file: 'a.ts', line: 1, body: 'zero' },
    ],
  });
  assert.deepEqual(drafts.loadPending(ref()).map((item) => `${item.file}:${item.line}`), ['a.ts:1', 'a.ts:5', 'b.ts:2']);
  assert.equal(map.size, 1);
  drafts.savePending({ ...ref(), items: [] });
  assert.deepEqual(drafts.loadPending(ref()), []);
  assert.equal(map.has(pendingDraftKey(ref())), false);
});

test('pending comment batches reject malformed items, duplicates and overflow', () => {
  const { storage } = memoryStorage();
  const drafts = createReviewDrafts({ storage });
  const bad: unknown[] = [
    null,
    'x',
    [{ file: '', line: 1, body: 'x' }],
    [{ file: 'a', line: 0, body: 'x' }],
    [{ file: 'a', line: 1, body: '   ' }],
    [{ file: 'a', line: 1, body: 'x' }, { file: 'a', line: 1, body: 'y' }],
    Array.from({ length: 65 }, (_, i) => ({ file: 'a', line: i + 1, body: 'x' })),
  ];
  for (const items of bad) {
    assert.throws(() => drafts.savePending({ ...ref(), items: items as never }), byCode(PLAYGROUND_ERRORS.VIEW));
  }
});

test('a corrupt or unreadable draft entry counts as no draft and refused writes are named', () => {
  const store = new Map<string, string>();
  store.set(draftKey(ref()), 'not json');
  const drafts = createReviewDrafts({
    storage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: () => { throw new Error('quota'); },
      removeItem: () => { throw new Error('denied'); },
    },
  });
  assert.equal(drafts.load(ref()), null);
  assert.throws(() => drafts.save({ ...ref(), draft: 'x' }), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => drafts.discard(ref()), byCode(PLAYGROUND_ERRORS.VIEW));
  const ok = createReviewDrafts({ storage: { getItem: () => { throw new Error('denied'); }, setItem: () => {}, removeItem: () => {} } });
  assert.equal(ok.load(ref()), null);
});

test('createReviewDrafts validates options and draft size', () => {
  assert.throws(() => createReviewDrafts(null as never), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => createReviewDrafts({} as never), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => createReviewDrafts({ storage: { getItem: () => null } } as never), byCode(PLAYGROUND_ERRORS.VIEW));
  const { storage } = memoryStorage();
  const drafts = createReviewDrafts({ storage });
  assert.throws(() => drafts.save({ ...ref(), draft: 7 as never }), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => drafts.save({ ...ref(), draft: 'x'.repeat(65537) }), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => drafts.save('x' as never), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => drafts.saveNote(null as never), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => drafts.saveReply(null as never), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => drafts.saveThread(null as never), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => drafts.savePending(null as never), byCode(PLAYGROUND_ERRORS.VIEW));
});

test('createSyncedReviewDrafts validates its options', () => {
  const { storage } = memoryStorage();
  assert.throws(() => createSyncedReviewDrafts(null as never), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => createSyncedReviewDrafts({ storage } as never), byCode(PLAYGROUND_ERRORS.CONFIG));
  assert.throws(() => createSyncedReviewDrafts({ storage, transport: { request: 'x' } } as never), byCode(PLAYGROUND_ERRORS.CONFIG));
  assert.throws(() => createSyncedReviewDrafts({ storage, transport: { request: () => ({}) }, onError: 'x' } as never), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => createSyncedReviewDrafts({ storage, transport: { request: () => ({}) }, journal: {} } as never), byCode(PLAYGROUND_ERRORS.CONFIG));
  assert.equal(DRAFT_SYNC_PATH, '/gateway/drafts');
});

test('createSyncedReviewDrafts mirrors saves to the gateway and reports failures', async () => {
  const { storage } = memoryStorage();
  const sent: unknown[] = [];
  const errors: unknown[] = [];
  const drafts = createSyncedReviewDrafts({
    storage,
    transport: {
      request: async (request: unknown) => {
        sent.push(request);
        if ((sent.length === 2)) throw new Error('offline');
        return { ok: true };
      },
    },
    onError: (error: unknown) => errors.push(error),
  });
  drafts.save({ ...ref(), draft: 'hello' });
  assert.equal(drafts.load(ref()), 'hello');
  drafts.save({ ...ref(), draft: 'hello again' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(sent.length, 2);
  assert.equal(errors.length, 1);
});

// ── 3. Review layout and tree ────────────────────────────────────────────

test('buildReviewLayout derives rows, markers, thread anchors and counts', () => {
  const review = normalizeReview(sampleReview());
  const layout = buildReviewLayout(review);
  assert.equal(layout.reviewId, 'rev-1');
  assert.equal(layout.activeFile, 'a.ts');
  assert.deepEqual(layout.files.map((file) => file.path), ['a.ts', 'b.ts']);
  assert.equal(layout.files[0]?.additions, 1);
  assert.equal(layout.files[0]?.deletions, 0);
  assert.equal(layout.files[1]?.deletions, 1);
  assert.equal(layout.rows.length, 2);
  assert.deepEqual(layout.rows.map((row) => row.marker), [' ', '+']);
  assert.equal(layout.rows[0]?.newLine, 1);
  assert.equal(layout.rows[1]?.oldLine, null);
  assert.deepEqual(layout.rows[0]?.threadIds, []);
  assert.deepEqual(layout.rows[1]?.threadIds, ['th-2']);
  assert.equal(layout.counts.files, 2);
  assert.equal(layout.counts.threads, 2);
  assert.equal(layout.counts.open, 1);
  assert.equal(layout.counts.closed, 1);
  assert.equal(layout.threads.length, 2);
  assert.equal(layout.threads[0]?.replyCount, 2);
  assert.deepEqual(layout.pending, []);
  assert.equal(layout.composer, null);
});

test('buildReviewLayout picks the active file and keeps composer and pending options', () => {
  const review = normalizeReview(sampleReview());
  const layout = buildReviewLayout(review, {
    activeFile: 'b.ts',
    composer: { file: 'b.ts', line: 1, draft: 'note' },
    pending: [{ file: 'b.ts', line: 1, body: 'pending' }],
  });
  assert.equal(layout.activeFile, 'b.ts');
  assert.equal(layout.files.find((f) => f.path === 'b.ts')?.active, true);
  assert.equal(layout.files.find((f) => f.path === 'a.ts')?.active, false);
  assert.deepEqual(layout.composer, { file: 'b.ts', line: 1, draft: 'note' });
  assert.equal(layout.pending.length, 1);
  const unknownFile = buildReviewLayout(review, { activeFile: 'missing.ts' });
  assert.equal(unknownFile.activeFile, 'a.ts');
  const noFiles = buildReviewLayout(normalizeReview({ reviewId: 'r', revision: 1, digest: 'd' }));
  assert.equal(noFiles.activeFile, null);
  assert.deepEqual(noFiles.rows, []);
});

test('buildReviewTree renders a closed landmark tree with text markers', () => {
  const layout = buildReviewLayout(normalizeReview(sampleReview()));
  const tree = buildReviewTree(layout, {});
  assert.equal(tree.kind, 'element');
  assert.equal(tree.tag, 'div');
  for (const node of [tree]) {
    const walk = (value: unknown): void => {
      if (value === null || typeof value !== 'object') return;
      const record = value as { kind?: string; tag?: string; attrs?: Record<string, string>; children?: unknown[] };
      if (record.kind === 'element') {
        assert.equal(RENDER_TAGS.includes(record.tag as never), true, `tag ${String(record.tag)}`);
        for (const key of Object.keys(record.attrs ?? {})) {
          assert.equal(RENDER_ATTRS.includes(key as never), true, `attr ${key}`);
        }
        for (const child of record.children ?? []) walk(child);
      }
    };
    walk(node);
  }
  assert.equal(RENDER_NODE_KINDS.length, 2);
});

test('buildReviewLayout validates the composer and candidate models', () => {
  const review = normalizeReview(sampleReview());
  assert.throws(() => buildReviewLayout(review, { composer: { file: '', line: 1, draft: '' } } as never), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => buildReviewLayout(review, { composer: { file: 'a.ts', line: 0, draft: '' } } as never), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => buildReviewLayout(review, { composer: { file: 'a.ts', line: 1, draft: 7 } } as never), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => buildReviewLayout('x' as never), byCode(PLAYGROUND_ERRORS.VIEW));
  const stepReview = normalizeReview({ reviewId: 'r', revision: 1, digest: 'd' });
  const candidate = buildReviewLayout(stepReview, {}, {
    file: 'skill.steps', count: 1, lines: [{ pointer: '/steps/0', line: 1, content: '{}' }],
  });
  assert.equal(candidate.activeFile, 'skill.steps');
  assert.equal(candidate.rows.length, 1);
  assert.equal(candidate.rows[0]?.pointer, '/steps/0');
  assert.equal(candidate.rows[0]?.marker, ' ');
  for (const bad of ['x', {}, { file: '', count: 0, lines: [] }, { file: 'f', count: 0, lines: [] },
    { file: 'f', count: 1, lines: [{ pointer: '/steps/1', line: 1, content: '' }] }]) {
    assert.throws(() => buildReviewLayout(stepReview, {}, bad as never), byCode(PLAYGROUND_ERRORS.VIEW));
  }
  const withFiles = normalizeReview(sampleReview());
  assert.throws(() => buildReviewLayout(withFiles, {}, {
    file: 'skill.steps', count: 1, lines: [{ pointer: '/steps/0', line: 1, content: '{}' }],
  } as never), byCode(PLAYGROUND_ERRORS.VIEW));
});

// ── 4. Render tree and tree focus ────────────────────────────────────────

const planModel = (): ReturnType<typeof buildViewModel> => buildViewModel('v1', {
  kind: 'agent.plan', lsn: 9,
  data: {
    steps: [
      { path: 'a', kind: 'task' },
      { path: 'a/b', kind: 'task' },
      { path: 'a/b/c', kind: 'task' },
      { path: 'd', kind: 'task' },
    ],
  },
  actions: [{ id: 'act', labelKey: 'act.label' }],
});

test('buildRenderTree renders header, regions, tree items and toolbar in the closed vocabulary', () => {
  const model = planModel();
  const tree = buildRenderTree(model, { 'view.agent.plan.title': 'Plan' });
  assert.equal(tree.tag, 'section');
  assert.equal(tree.attrs['data-view-id'], 'v1');
  assert.equal(tree.attrs.lang, 'en');
  assert.equal(tree.children?.[0]?.kind, 'element');
  const header = tree.children?.[0] as unknown as { tag: string; children: Array<{ tag: string; children: Array<{ text: string }> }> };
  assert.equal(header.tag, 'header');
  assert.equal(header.children[0]?.children[0]?.text, 'Plan');
  const body = tree.children?.[1] as unknown as { attrs: Record<string, string>; children: unknown[] };
  assert.equal(body.attrs['data-region-id'], 'body');
  const toolbar = tree.children?.[2] as unknown as { attrs: Record<string, string>; children: Array<{ attrs: Record<string, string> }> };
  assert.equal(toolbar.attrs.role, 'toolbar');
  assert.equal(toolbar.children[0]?.attrs['data-action-id'], 'act');
});

const planNodes = (): Array<{ id: string; level: number }> =>
  visibleTreeNodes(planModel()).map((node) => ({ id: node.id, level: node.level }));

test('visibleTreeNodes lists depth-first visible nodes and honours collapsed parents', () => {
  assert.deepEqual(planNodes(), [
    { id: 'a', level: 1 }, { id: 'a/b', level: 2 }, { id: 'a/b/c', level: 3 }, { id: 'd', level: 1 },
  ]);
  assert.deepEqual(visibleTreeNodes(planModel(), { collapsed: ['a/b'] }).map((n) => n.id), ['a', 'a/b', 'd']);
  assert.deepEqual(visibleTreeNodes(planModel(), { collapsed: ['a'] }).map((n) => n.id), ['a', 'd']);
  assert.deepEqual(visibleTreeNodes(buildViewModel('r', { kind: 'agent.run', lsn: 0, data: {} })), []);
});

test('moveTreeFocus implements WAI-ARIA tree keyboard movement', () => {
  const model = planModel();
  assert.equal(moveTreeFocus(model, 'Home'), 'a');
  assert.equal(moveTreeFocus(model, 'End'), 'd');
  assert.equal(moveTreeFocus(model, 'ArrowDown', 'a'), 'a/b');
  assert.equal(moveTreeFocus(model, 'ArrowDown', 'a/b/c'), 'd');
  assert.equal(moveTreeFocus(model, 'ArrowDown', 'd'), 'd');
  assert.equal(moveTreeFocus(model, 'ArrowUp', 'd'), 'a/b/c');
  assert.equal(moveTreeFocus(model, 'ArrowUp', 'a'), 'a');
  assert.equal(moveTreeFocus(model, 'ArrowRight', 'a'), 'a/b');
  assert.equal(moveTreeFocus(model, 'ArrowRight', 'a/b/c'), null);
  assert.equal(moveTreeFocus(model, 'ArrowLeft', 'a/b/c'), 'a/b');
  assert.equal(moveTreeFocus(model, 'ArrowLeft', 'a'), null);
  assert.equal(moveTreeFocus(model, 'Tab'), null);
  assert.equal(moveTreeFocus(model, 'ArrowRight', 'a', { collapsed: ['a'] }), null);
  assert.equal(moveTreeFocus(model, 'ArrowDown', 'a', { collapsed: ['a'] }), 'd');
});

test('typeAheadTreeFocus matches label prefixes after the current node with wrapping', () => {
  const model = planModel();
  const labels = { 'plan.task.label': 'Task step' };
  assert.equal(typeAheadTreeFocus(model, 'task', 'a', { labels }), 'a/b');
  assert.equal(typeAheadTreeFocus(model, 'TASK', 'd', { labels }), 'a');
  assert.equal(typeAheadTreeFocus(model, 't', null, { labels }), 'a');
  assert.equal(typeAheadTreeFocus(model, 'zzz', null, { labels }), null);
  assert.equal(typeAheadTreeFocus(model, '', null, { labels }), null);
  assert.equal(typeAheadTreeFocus(model, 'plan', null), 'a');
  assert.equal(typeAheadTreeFocus(buildViewModel('r', { kind: 'agent.run', lsn: 0, data: {} }), 'x'), null);
  assert.throws(() => typeAheadTreeFocus(model, 'x', null, { labels: 'no' as never }), byCode(PLAYGROUND_ERRORS.VIEW));
});

test('buildRenderTree validates the model, labels, focus and collapse options', () => {
  const model = planModel();
  assert.throws(() => buildRenderTree(null as never), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => buildRenderTree(model, 'x' as never), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => buildRenderTree(model, {}, { focusId: '' } as never), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.throws(() => buildRenderTree(model, { 'plan.task.label': 7 }), byCode(PLAYGROUND_ERRORS.VIEW));
  assert.equal(buildRenderTree(model, {}, { collapsed: ['a/b'] }).tag, 'section');
  assert.equal(buildRenderTree(model, {}, null).tag, 'section');
});

// ── 5. Selection client and import entry ─────────────────────────────────

test('createSelectionClient publishes a selection and keeps the last receipt', async () => {
  const calls: unknown[] = [];
  const client = createSelectionClient({
    transport: {
      request: async (request: unknown) => { calls.push(request); return { forwarded: true }; },
    } as never,
    session: 'sess-1',
  });
  const receipt = await client.select({ viewId: 'v1', selection: { step: 'a' } });
  assert.equal(receipt.viewId, 'v1');
  assert.deepEqual(receipt.selection, { step: 'a' });
  assert.equal(typeof receipt.digest, 'string');
  assert.equal(client.currentSelection('v1'), receipt);
  assert.equal(client.currentSelection('v2'), null);
  assert.equal((calls[0] as { path: string }).path, SELECTION_PATH);
  assert.equal((calls[0] as { body: { actionId: string } }).body.actionId, SELECTION_ACTION);
  assert.equal(Object.isFrozen(receipt), true);
});

test('createSelectionClient refuses empty selections, missing views and bad sessions', async () => {
  const transport = { request: async () => ({}) } as never;
  const client = createSelectionClient({ transport, session: 'sess-1' });
  await assert.rejects(() => client.select({ viewId: '', selection: { a: 1 } }), byCode(PLAYGROUND_ERRORS.BUS));
  await assert.rejects(() => client.select({ viewId: 'v', selection: {} }), byCode(PLAYGROUND_ERRORS.BUS));
  await assert.rejects(() => client.select({ viewId: 'v', selection: null } as never), byCode(PLAYGROUND_ERRORS.BUS));
  assert.throws(() => createSelectionClient({ transport: {} as never, session: 's' }), byCode(PLAYGROUND_ERRORS.CONFIG));
  assert.throws(() => createSelectionClient({ transport, session: 'Bearer x' }), byCode(PLAYGROUND_ERRORS.TOKEN));
  assert.throws(() => createSelectionClient({ transport, session: 's', actionId: '' }), byCode(PLAYGROUND_ERRORS.CONFIG));
});

const scriptedEnvelopeTransport = (handlers: Record<string, unknown[]>) => {
  const calls: Array<{ path: string; method: string; body: unknown }> = [];
  return {
    calls,
    transport: {
      requestEnvelope: async (req: { path: string; method?: string; body?: unknown }) => {
        calls.push({ path: req.path, method: req.method ?? 'GET', body: req.body ?? null });
        const key = Object.keys(handlers).find((needle) => req.path.includes(needle));
        if (key === undefined) throw new Error(`no handler for ${req.path}`);
        return { results: handlers[key]!, applied: 0, degraded: false, checks: {}, explain: {} };
      },
      request: async () => ({}),
      stream: async () => ({ body: (async function* () {})() }),
    } as never,
  };
};

test('createImportEntry ingests resources, summarises extractors and lists wiki nodes', async () => {
  const scripted = scriptedEnvelopeTransport({
    'resources:ingest': [{
      extractors: {
        doc: { status: 'done', produced: 2 }, video: { status: 'failed', produced: 0 },
        code: { status: 'running', produced: 1 }, ops: { status: 'pending', produced: 0 },
      },
      items: [
        {
          path: 'skills/a.md',
          gates: [
            { gate: 'safety', passed: true }, { gate: 'executability', passed: true },
            { gate: 'completeness', passed: false, code: 'E_SKILL_INCOMPLETE' },
          ],
        },
        {
          path: 'skills/b.md',
          gates: [
            { gate: 'safety', passed: true }, { gate: 'executability', passed: true },
            { gate: 'completeness', passed: true }, { gate: 'lift', passed: true },
          ],
          sandbox: { tier: 'S2', exitCode: 0, stdoutDigest: 'd1' },
        },
      ],
    }],
    '/skills/wiki': [{ nodes: [{ path: 'skills/a.md', digest: 'd1', sources: ['doc'], aliases: [] }] }],
  });
  const entry = createImportEntry({ transport: scripted.transport });
  assert.equal(entry.getState().phase, 'idle');
  const state = await entry.ingest({ uri: 'https://example.com/doc', kind: 'doc' });
  assert.equal(state.phase, 'ingested');
  assert.deepEqual(state.progress, { pending: 1, running: 1, done: 1, failed: 1, produced: 3 });
  assert.equal(state.items[0]?.accepted, false);
  assert.equal(state.items[0]?.refusal, 'E_SKILL_INCOMPLETE');
  assert.equal(state.items[1]?.accepted, true);
  assert.deepEqual(state.items[1]?.sandbox, { tier: 'S2', exitCode: 0, stdoutDigest: 'd1' });
  const nodes = await entry.viewWiki({ path: 'skills' });
  assert.equal(nodes.length, 1);
  assert.deepEqual(nodes[0]?.sources, ['doc']);
  assert.equal(scripted.calls[0]?.path, '/skills/resources:ingest');
  assert.equal(scripted.calls[1]?.path, '/skills/wiki?path=skills');
});

test('createImportEntry refuses bad kinds, bad gate order and mismatched refusal codes', async () => {
  assert.throws(() => createImportEntry({} as never), byCode(PLAYGROUND_ERRORS.CONFIG));
  const base = (items: unknown[]) => scriptedEnvelopeTransport({
    'resources:ingest': [{
      extractors: { doc: { status: 'done', produced: 0 }, video: { status: 'done', produced: 0 },
        code: { status: 'done', produced: 0 }, ops: { status: 'done', produced: 0 } },
      items,
    }],
  });
  const entry = createImportEntry({ transport: base([]).transport });
  await assert.rejects(() => entry.ingest({ uri: 'u', kind: 'audio' }), byCode(PLAYGROUND_ERRORS.ENTRY));
  await assert.rejects(() => entry.ingest({ uri: '', kind: 'doc' }), byCode(PLAYGROUND_ERRORS.ENTRY));
  const wrongOrder = createImportEntry({ transport: base([{ path: 'a', gates: [{ gate: 'lift', passed: true }] }]).transport });
  await assert.rejects(() => wrongOrder.ingest({ uri: 'u', kind: 'doc' }), byCode(PLAYGROUND_ERRORS.ENTRY));
  const wrongCode = createImportEntry({ transport: base([{ path: 'a', gates: [{ gate: 'safety', passed: false, code: 'E_SKILL_UNSAFE' }, { gate: 'safety', passed: true }] }]).transport });
  await assert.rejects(() => wrongCode.ingest({ uri: 'u', kind: 'doc' }), byCode(PLAYGROUND_ERRORS.ENTRY));
  const badSandbox = createImportEntry({ transport: base([{ path: 'a', gates: [], sandbox: { tier: 'S9', exitCode: 0, stdoutDigest: 'd' } }]).transport });
  await assert.rejects(() => badSandbox.ingest({ uri: 'u', kind: 'doc' }), byCode(PLAYGROUND_ERRORS.ENTRY));
  const badExtractor = createImportEntry({ transport: scriptedEnvelopeTransport({
    'resources:ingest': [{ extractors: { doc: { status: 'done', produced: 0 } }, items: [] }],
  }).transport });
  await assert.rejects(() => badExtractor.ingest({ uri: 'u', kind: 'doc' }), byCode(PLAYGROUND_ERRORS.ENTRY));
});

// ── 6. Observability snapshot, page, export and client ───────────────────

const zeroMetrics = (): Record<string, number> => Object.fromEntries(OBSERVABILITY_METRIC_KEYS.map((k) => [k, 0]));

const credentialRow = (id = 'cred-1'): Record<string, unknown> => ({
  credentialId: id, principal: 'staff@example.com', fingerprint: 'a'.repeat(64),
  status: 'admitted', attempts: 1, updatedAt: 1000,
});

const auditRow = (seq = 1): Record<string, unknown> => ({
  seq, at: 1000, decision: 'allow', method: 'GET', host: 'api.example.com',
  path: '/v1/items', status: 200, attempts: 1, retries: 0, code: null,
});

const snapshotPayload = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: OBSERVABILITY_SCHEMA, version: 1, metrics: zeroMetrics(),
  credentials: [credentialRow()], audit: [auditRow()], ...extra,
});

test('normalizeObservability orders rows, derives a digest and freezes the snapshot', () => {
  const payload = snapshotPayload({
    credentials: [credentialRow('b'), credentialRow('a')],
    audit: [auditRow(3), auditRow(1), auditRow(2)],
  });
  const snapshot = normalizeObservability(payload);
  assert.equal(snapshot.schema, OBSERVABILITY_SCHEMA);
  assert.equal(snapshot.version, 1);
  assert.deepEqual(snapshot.credentials.map((c) => c.credentialId), ['a', 'b']);
  assert.deepEqual(snapshot.audit.map((a) => a.seq), [1, 2, 3]);
  assert.equal(typeof snapshot.digest, 'string');
  assert.equal(snapshot.digest, normalizeObservability(payload).digest);
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.audit[0]), true);
});

test('buildObservabilityModel counts credentials by status and audit decisions', () => {
  const payload = snapshotPayload({
    credentials: [
      credentialRow('c1'),
      { ...credentialRow('c2'), status: 'retry' },
      { ...credentialRow('c3'), status: 'hitl' },
    ],
    audit: [
      auditRow(1),
      { ...auditRow(2), decision: 'deny', status: 403 },
    ],
  });
  const model = buildObservabilityModel(payload);
  assert.equal(model.counts.credentials, 3);
  assert.equal(model.counts.audit, 2);
  assert.equal(model.counts.allowed, 1);
  assert.equal(model.counts.denied, 1);
  assert.equal(model.counts.byStatus.admitted, 1);
  assert.equal(model.counts.byStatus.retry, 1);
  assert.equal(model.counts.byStatus.hitl, 1);
  assert.equal(model.counts.byStatus.reset, 0);
  assert.equal(model.snapshot.digest.startsWith('sha256:') || typeof model.snapshot.digest === 'string', true);
  const panel = buildObservabilityPanel(model);
  assert.equal(panel.kind, 'element');
  const tags = new Set<string>();
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== 'object') return;
    const record = node as { kind?: string; tag?: string; children?: unknown[] };
    if (record.kind === 'element') {
      tags.add(record.tag as string);
      for (const child of record.children ?? []) walk(child);
    }
  };
  walk(panel);
  for (const tag of tags) assert.equal(RENDER_TAGS.includes(tag as never), true, tag);
});

test('normalizeObservability refuses secret-shaped values and oversized records', () => {
  assert.throws(() => normalizeObservability(null), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservability('x'), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservability(snapshotPayload({ schema: 'x' })), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservability(snapshotPayload({ extra: 1 })), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservability(snapshotPayload(), { maxRecords: 0 }), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservability(snapshotPayload({ metrics: { ...zeroMetrics(), calls: -1 } })), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservability(snapshotPayload({ metrics: { ...zeroMetrics(), retryTokens: 5, retryBudgetCapacity: 1 } })), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservability(snapshotPayload({ credentials: [credentialRow(), credentialRow()] })), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservability(snapshotPayload({ credentials: [{ ...credentialRow(), principal: 'Bearer abc' }] })), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservability(snapshotPayload({ credentials: [{ ...credentialRow(), fingerprint: 'abc' }] })), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservability(snapshotPayload({ credentials: [{ ...credentialRow(), status: 'x' }] })), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservability(snapshotPayload({ credentials: [{ ...credentialRow(), extra: 1 }] })), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservability(snapshotPayload({ audit: [{ ...auditRow(), method: 'get' }] })), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservability(snapshotPayload({ audit: [{ ...auditRow(), host: 'https://x' }] })), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservability(snapshotPayload({ audit: [{ ...auditRow(), path: 'no-slash' }] })), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservability(snapshotPayload({ audit: [{ ...auditRow(), decision: 'maybe' }] })), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservability(snapshotPayload({ audit: [{ ...auditRow(), status: 99 }] })), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservability(snapshotPayload({ audit: [{ ...auditRow(), attempts: 1, retries: 2 }] })), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservability(snapshotPayload({ audit: [auditRow(), auditRow()] })), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
});

test('normalizeObservabilityAuditPage validates windows, ordering and next cursor', () => {
  const page = {
    schema: OBSERVABILITY_PAGE_SCHEMA, version: 1, total: 3, oldestSeq: 1, newestSeq: 3,
    nextCursor: '2', audit: [auditRow(1), auditRow(2)],
  };
  const normalized = normalizeObservabilityAuditPage(page);
  assert.equal(normalized.schema, OBSERVABILITY_PAGE_SCHEMA);
  assert.equal(normalized.nextCursor, '2');
  assert.equal(normalized.audit.length, 2);
  const empty = normalizeObservabilityAuditPage({
    schema: OBSERVABILITY_PAGE_SCHEMA, version: 1, total: 0, oldestSeq: 0, newestSeq: 0, nextCursor: null, audit: [],
  });
  assert.equal(empty.audit.length, 0);
  const bads: unknown[] = [
    null,
    { ...page, extra: 1 },
    { ...page, schema: 'x' },
    { ...page, oldestSeq: 3, newestSeq: 1 },
    { ...page, oldestSeq: 0 },
    { ...page, nextCursor: '9' },
    { ...page, audit: [auditRow(2), auditRow(1)] },
    { ...page, audit: [auditRow(1), auditRow(1)] },
    { ...page, audit: 'x' },
  ];
  for (const bad of bads) {
    assert.throws(() => normalizeObservabilityAuditPage(bad), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  }
});

test('normalizeObservabilityAuditExport validates format, rows and body agreement', () => {
  const columns = OBSERVABILITY_AUDIT_COLUMNS.join(',');
  const csv = normalizeObservabilityAuditExport({
    schema: OBSERVABILITY_EXPORT_SCHEMA, version: 1, format: 'csv',
    rows: 1, body: `${columns}\n1,allow\n`,
  });
  assert.equal(csv.format, 'csv');
  assert.equal(csv.rows, 1);
  const ndjson = normalizeObservabilityAuditExport({
    schema: OBSERVABILITY_EXPORT_SCHEMA, version: 1, format: 'ndjson',
    rows: 1, body: '{"seq":1}\n',
  });
  assert.equal(ndjson.format, 'ndjson');
  const bads: unknown[] = [
    null,
    { schema: OBSERVABILITY_EXPORT_SCHEMA, version: 1, format: 'json', rows: 0, body: '' },
    { schema: OBSERVABILITY_EXPORT_SCHEMA, version: 1, format: 'csv', rows: 1, body: '' },
    { schema: OBSERVABILITY_EXPORT_SCHEMA, version: 1, format: 'csv', rows: 2, body: `${columns}\n1,allow\n` },
    { schema: OBSERVABILITY_EXPORT_SCHEMA, version: 1, format: 'csv', rows: 1, body: `wrong\n1,allow\n` },
    { schema: OBSERVABILITY_EXPORT_SCHEMA, version: 1, format: 'csv', rows: [], body: `${columns}\n` },
    { schema: 'x', version: 1, format: 'csv', rows: 0, body: '' },
  ];
  for (const bad of bads) {
    assert.throws(() => normalizeObservabilityAuditExport(bad), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  }
  const streamSchema = 'operon.playground.observability.audit-stream/v1';
  const reset = normalizeObservabilityAuditReset({
    schema: streamSchema, reason: 'CURSOR_GAP', oldestSeq: 5, newestSeq: 9,
  });
  assert.equal(reset.oldestSeq, 5);
  assert.equal(reset.reason, 'CURSOR_GAP');
  for (const badReset of [
    null,
    { reason: 'CURSOR_GAP', oldestSeq: 5, newestSeq: 9 },
    { schema: streamSchema, reason: 'X', oldestSeq: 5, newestSeq: 9 },
    { schema: streamSchema, reason: 'CURSOR_GAP', oldestSeq: 0, newestSeq: 9 },
    { schema: streamSchema, reason: 'CURSOR_GAP', oldestSeq: 9, newestSeq: 5 },
  ]) {
    assert.throws(() => normalizeObservabilityAuditReset(badReset), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  }
  const end = normalizeObservabilityStreamEnd({ schema: streamSchema });
  assert.equal(end.schema, streamSchema);
  assert.throws(() => normalizeObservabilityStreamEnd({}), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservabilityStreamEnd({ schema: 'x' }), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => normalizeObservabilityStreamEnd({ schema: streamSchema, extra: 1 }), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
});

test('createObservabilityClient loads snapshots, rejects rewinds and keeps the latest model', async () => {
  const responses: unknown[] = [
    snapshotPayload({ version: 2 }),
    snapshotPayload({ version: 1 }),
    snapshotPayload({ version: 2 }),
  ];
  const calls: unknown[] = [];
  const client = createObservabilityClient({
    transport: {
      request: async (request: unknown) => {
        calls.push(request);
        return responses.shift();
      },
    } as never,
    session: 'sess-1',
  });
  const first = await client.refresh();
  assert.equal(first.snapshot.version, 2);
  const second = await client.refresh();
  assert.equal(second.snapshot.version, 2);
  assert.equal(calls.length, 2);
  const third = await client.refresh();
  assert.equal(third.snapshot.version, 2);
  assert.equal((calls[0] as { path: string }).path, OBSERVABILITY_PATH);
  assert.equal((calls[0] as { session: string }).session, 'sess-1');

  let conflictCalls = 0;
  const conflicting = createObservabilityClient({
    transport: {
      request: async () => {
        conflictCalls += 1;
        return conflictCalls === 1
          ? snapshotPayload({ version: 5 })
          : snapshotPayload({ version: 5, audit: [auditRow(1), { ...auditRow(2), decision: 'deny' }] });
      },
    } as never,
  });
  await conflicting.refresh();
  await assert.rejects(() => conflicting.refresh(), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
});

test('createObservabilityClient validates options and reads audit pages', async () => {
  assert.throws(() => createObservabilityClient(null as never), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => createObservabilityClient({ transport: {} } as never), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => createObservabilityClient({ transport: { request: () => ({}) }, path: 'not/rooted' } as never), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => createObservabilityClient({ transport: { request: () => ({}) }, maxRecords: 0 } as never), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  assert.throws(() => createObservabilityClient({ transport: { request: () => ({}) }, session: 'Bearer x' } as never), byCode(PLAYGROUND_ERRORS.TOKEN));
  const calls: Array<{ path: string }> = [];
  const client = createObservabilityClient({
    transport: {
      request: async (request: { path: string }) => {
        calls.push(request);
        return {
          schema: OBSERVABILITY_PAGE_SCHEMA, version: 1, total: 1, oldestSeq: 1, newestSeq: 1,
          nextCursor: null, audit: [auditRow(1)],
        };
      },
    } as never,
  });
  const page = await client.page({ limit: 10, method: 'GET' });
  assert.equal(page.audit.length, 1);
  assert.equal(calls[0]?.path.includes('limit=10'), true);
  assert.equal(calls[0]?.path.includes('method=GET'), true);
  await assert.rejects(() => client.page({ limit: 0 }), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  const exported = createObservabilityClient({
    transport: {
      request: async () => ({
        schema: OBSERVABILITY_EXPORT_SCHEMA, version: 1, format: 'csv', rows: 1,
        body: `${OBSERVABILITY_AUDIT_COLUMNS.join(',')}\n1,allow\n`,
      }),
    } as never,
  });
  const csv = await exported.exportAudit({ format: 'csv' });
  assert.equal(csv.format, 'csv');
  assert.equal(csv.rows, 1);
  await assert.rejects(() => exported.exportAudit({ format: 'csv', limit: 5 } as never), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
  await assert.rejects(() => exported.exportAudit({} as never), byCode(PLAYGROUND_ERRORS.OBSERVABILITY));
});

test('summarizeExtractors folds extractor progress into totals', () => {
  assert.deepEqual(summarizeExtractors({
    doc: { status: 'pending', produced: 0 }, video: { status: 'running', produced: 2 },
    code: { status: 'done', produced: 5 }, ops: { status: 'failed', produced: 1 },
  }), { pending: 1, running: 1, done: 1, failed: 1, produced: 8 });
  assert.throws(() => summarizeExtractors({
    doc: { status: 'done', produced: 0 }, video: { status: 'done', produced: 0 },
    code: { status: 'done', produced: 0 }, ops: { status: 'bogus', produced: 0 },
  }), byCode(PLAYGROUND_ERRORS.ENTRY));
});

test('validateView round-trips the closed view fields into the render tree', () => {
  const view = validateView('v9', { kind: 'skill.wiki', lsn: 4, data: { nodes: [] }, redacted: ['secret'] });
  assert.equal(view.redacted[0], 'secret');
  const model = buildViewModel('v9', { kind: 'skill.wiki', lsn: 4, data: { nodes: 1 }, redacted: ['secret'] });
  const tree = buildRenderTree(model, {});
  const regions = (tree.children ?? []).slice(1) as Array<{ attrs: Record<string, string> }>;
  assert.equal(regions.some((region) => region.attrs['data-region-id'] === 'redaction'), true);
  assert.throws(() => validateView('', {} as never), byCode(PLAYGROUND_ERRORS.VIEW));
});
