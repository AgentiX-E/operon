// Review: the client half of the three-pane review surface and the draft store
// that keeps an unfinished review alive.
//
// The panel does not compute review state. It normalizes the server projection
// (revision, digest, thread statuses, open count), derives deterministic
// read-only diff rows and thread anchors, and renders inside the renderer's
// closed tag/attribute allowlists: landmarks for navigation, document and
// annotations; a native table for the diff (read-only data, not an interactive
// grid); text markers for added and removed lines so color is never the only
// carrier; and a textarea plus send button whose disabled state follows the
// agent session and the draft.
//
// Drafts are keyed by review id, revision and digest, so reopening the same
// review after a reload or a new session finds the same text. Storage is
// injected: this package never reaches a global. An unreadable storage entry
// counts as no draft (rendering must not break); a refused write is a named
// failure the host can display.

import { REVIEW_DECISIONS } from '@agentix-e/operon-specs';
import { PLAYGROUND_ERRORS, fail } from './errors.js';
import { isInteger, isNonEmptyString, isPlainObject, isUnknownArray } from './guards.js';
import type { Dict } from './guards.js';
import type {
  CandidateModel, DraftStorage, RenderElement, RenderNode, RenderText, ReviewAnchor, ReviewComposer,
  ReviewDocument, ReviewDraftRef, ReviewDrafts, ReviewFile, ReviewFileLayout, ReviewHunk, ReviewLayout,
  ReviewLayoutOptions, ReviewLayoutThread, ReviewLine, ReviewPendingItem, ReviewReply, ReviewRow, ReviewThread,
} from './types.js';

export { REVIEW_DECISIONS };

export const REVIEW_STATUSES = Object.freeze(['open', 'changes-requested', 'approved', 'rejected'] as const);
export const REVIEW_THREAD_STATUSES = Object.freeze(['open', 'closed', 'orphaned'] as const);
export const REVIEW_FILE_STATUSES = Object.freeze(['added', 'modified', 'deleted', 'renamed'] as const);
export const REVIEW_DRAFT_MAX = 65536;
export const REVIEW_PENDING_MAX = 64;
export const DRAFT_VERSION = 1;

type ReviewStatus = (typeof REVIEW_STATUSES)[number];
type ThreadStatus = (typeof REVIEW_THREAD_STATUSES)[number];
type FileStatus = (typeof REVIEW_FILE_STATUSES)[number];
type LineKind = ReviewLine['kind'];

const DRAFT_PREFIX = 'operon.review.draft.v1';
const REPLY_DRAFT_PREFIX = 'operon.review.reply.v1';
const THREAD_DRAFT_PREFIX = 'operon.review.thread.v1';
const PENDING_DRAFT_PREFIX = 'operon.review.pending.v1';
const NOTE_DRAFT_PREFIX = 'operon.review.note.v1';
const LINE_KINDS = Object.freeze(['context', 'add', 'delete'] as const);
const MARKERS: Readonly<Record<LineKind, string>> = Object.freeze({ context: ' ', add: '+', delete: '-' });

const EMPTY_PENDING: readonly ReviewPendingItem[] = Object.freeze([]);
const hasOwn = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);

function validPendingItem(item: unknown): item is ReviewPendingItem {
  return isPlainObject(item)
    && isNonEmptyString(item.file)
    && isInteger(item.line) && item.line >= 1
    && typeof item.body === 'string' && item.body.trim().length > 0;
}

function pendingAnchor(item: ReviewPendingItem): string {
  return `${item.file}\u0000${item.line}`;
}

// Two stable passes order by file, then line, without a comparator branch.
function orderedPending(items: readonly ReviewPendingItem[]): ReviewPendingItem[] {
  const sorted = [...items];
  sorted.sort((a, b) => a.line - b.line);
  sorted.sort((a, b) => Number(a.file > b.file) - Number(a.file < b.file));
  return sorted;
}

/** Validate a pending batch on the write path: structural errors throw. */
function pendingBatch(items: unknown): readonly ReviewPendingItem[] {
  if (!isUnknownArray(items)) fail(PLAYGROUND_ERRORS.VIEW, 'pending review comments are an array');
  if (items.length > REVIEW_PENDING_MAX) {
    fail(PLAYGROUND_ERRORS.VIEW, `a pending review holds at most ${REVIEW_PENDING_MAX} comments`);
  }
  const seen = new Set<string>();
  const out: ReviewPendingItem[] = [];
  for (const item of items) {
    if (!validPendingItem(item)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a pending comment carries a file, an integer line >= 1 and a non-blank body');
    }
    const anchor = pendingAnchor(item);
    if (seen.has(anchor)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'pending comment anchors are unique', { file: item.file, line: item.line });
    }
    seen.add(anchor);
    out.push(Object.freeze({ file: item.file, line: item.line, body: item.body }));
  }
  return Object.freeze(orderedPending(out));
}

/** Read a stored pending batch leniently: any corruption means no batch. */
function storedPending(items: unknown): readonly ReviewPendingItem[] {
  if (!isUnknownArray(items) || items.length > REVIEW_PENDING_MAX) return EMPTY_PENDING;
  const seen = new Set<string>();
  const out: ReviewPendingItem[] = [];
  for (const item of items) {
    if (!validPendingItem(item)) return EMPTY_PENDING;
    const anchor = pendingAnchor(item);
    if (seen.has(anchor)) return EMPTY_PENDING;
    seen.add(anchor);
    out.push(Object.freeze({ file: item.file, line: item.line, body: item.body }));
  }
  return Object.freeze(orderedPending(out));
}

function validRevision(value: unknown): value is string | number {
  return isNonEmptyString(value) || (isInteger(value) && value >= 0);
}

function labelOf(labels: Record<string, unknown>, key: string): string {
  if (!hasOwn(labels, key)) return key;
  const value = labels[key];
  if (!isNonEmptyString(value)) {
    fail(PLAYGROUND_ERRORS.VIEW, `label ${key} must be a non-empty string in the catalog`, { key });
  }
  return value;
}

function element(tag: string, attrs: Record<string, string>, children: readonly RenderNode[]): RenderElement {
  return Object.freeze({
    kind: 'element',
    tag,
    attrs: Object.freeze(attrs),
    children: Object.freeze(children),
  });
}

function text(value: string): RenderText {
  return Object.freeze({ kind: 'text', text: value });
}

/** Normalize a server-projected review document into a frozen, ordered model. */
export function normalizeReview(input: unknown): ReviewDocument {
  if (!isPlainObject(input)) fail(PLAYGROUND_ERRORS.VIEW, 'a review document is an object');
  if (!isNonEmptyString(input.reviewId)) fail(PLAYGROUND_ERRORS.VIEW, 'a review needs a non-empty reviewId');
  const reviewId = input.reviewId;
  if (!validRevision(input.revision)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a review revision is a non-empty string or a non-negative integer');
  }
  const revision = input.revision;
  if (!isNonEmptyString(input.digest)) fail(PLAYGROUND_ERRORS.VIEW, 'a review needs a non-empty digest');
  const digest = input.digest;
  const status = input.status === undefined ? 'open' : input.status;
  if (typeof status !== 'string' || !(REVIEW_STATUSES as readonly string[]).includes(status)) {
    fail(PLAYGROUND_ERRORS.VIEW, `unknown review status ${String(status)}`, { statuses: [...REVIEW_STATUSES] });
  }
  const reviewStatus = status as ReviewStatus;
  const agentAlive = input.agentAlive === undefined ? true : input.agentAlive;
  if (typeof agentAlive !== 'boolean') fail(PLAYGROUND_ERRORS.VIEW, 'agentAlive is a boolean');

  const filesInput = input.files === undefined ? [] : input.files;
  if (!isUnknownArray(filesInput)) fail(PLAYGROUND_ERRORS.VIEW, 'review files are an array');
  const seenFiles = new Set<string>();
  const files: ReviewFile[] = filesInput.map((file) => {
    if (!isPlainObject(file) || !isNonEmptyString(file.path)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a review file carries a non-empty path');
    }
    const path = file.path;
    if (seenFiles.has(path)) fail(PLAYGROUND_ERRORS.VIEW, 'review file paths are unique', { path });
    seenFiles.add(path);
    const fileStatus = file.status === undefined ? 'modified' : file.status;
    if (typeof fileStatus !== 'string' || !(REVIEW_FILE_STATUSES as readonly string[]).includes(fileStatus)) {
      fail(PLAYGROUND_ERRORS.VIEW, `unknown file status ${String(fileStatus)}`, { statuses: [...REVIEW_FILE_STATUSES] });
    }
    const hunksInput = file.hunks === undefined ? [] : file.hunks;
    if (!isUnknownArray(hunksInput)) fail(PLAYGROUND_ERRORS.VIEW, 'review hunks are an array', { path });
    const hunks: ReviewHunk[] = hunksInput.map((hunk) => {
      if (!isPlainObject(hunk)) fail(PLAYGROUND_ERRORS.VIEW, 'a review hunk is an object', { path });
      if (!isInteger(hunk.oldStart) || hunk.oldStart < 0) {
        fail(PLAYGROUND_ERRORS.VIEW, 'a hunk carries a non-negative integer oldStart', { path });
      }
      if (!isInteger(hunk.newStart) || hunk.newStart < 0) {
        fail(PLAYGROUND_ERRORS.VIEW, 'a hunk carries a non-negative integer newStart', { path });
      }
      const oldStart = hunk.oldStart;
      const newStart = hunk.newStart;
      if (!isUnknownArray(hunk.lines)) fail(PLAYGROUND_ERRORS.VIEW, 'a hunk carries lines', { path });
      const lines: ReviewLine[] = hunk.lines.map((line) => {
        if (!isPlainObject(line) || typeof line.kind !== 'string'
          || !(LINE_KINDS as readonly string[]).includes(line.kind)) {
          fail(PLAYGROUND_ERRORS.VIEW, 'a hunk line kind is context, add or delete');
        }
        if (typeof line.content !== 'string') fail(PLAYGROUND_ERRORS.VIEW, 'a hunk line carries string content');
        return Object.freeze({ kind: line.kind as LineKind, content: line.content });
      });
      return Object.freeze({
        oldStart,
        newStart,
        lines: Object.freeze(lines),
      });
    });
    return Object.freeze({ path, status: fileStatus as FileStatus, hunks: Object.freeze(hunks) });
  });
  // `Number(a > b) - Number(a < b)` orders without a conditional branch and
  // the sort is stable, so tuples compose through three stable passes.
  files.sort((a, b) => Number(a.path > b.path) - Number(a.path < b.path));

  const threadsInput = input.threads === undefined ? [] : input.threads;
  if (!isUnknownArray(threadsInput)) fail(PLAYGROUND_ERRORS.VIEW, 'review threads are an array');
  const seenThreads = new Set<string>();
  const threads: ReviewThread[] = threadsInput.map((thread) => {
    if (!isPlainObject(thread) || !isNonEmptyString(thread.id)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a review thread carries a non-empty id');
    }
    const id = thread.id;
    if (seenThreads.has(id)) fail(PLAYGROUND_ERRORS.VIEW, 'review thread ids are unique', { id });
    seenThreads.add(id);
    const threadStatus = thread.status === undefined ? 'open' : thread.status;
    if (typeof threadStatus !== 'string' || !(REVIEW_THREAD_STATUSES as readonly string[]).includes(threadStatus)) {
      fail(PLAYGROUND_ERRORS.VIEW, `unknown thread status ${String(threadStatus)}`, {
        statuses: [...REVIEW_THREAD_STATUSES],
      });
    }
    const anchor = thread.anchor;
    if (!isPlainObject(anchor) || !isNonEmptyString(anchor.file)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a thread anchor carries a non-empty file', { id });
    }
    if (!isInteger(anchor.line) || anchor.line < 1) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a thread anchor carries a line >= 1', { id });
    }
    if (!isNonEmptyString(anchor.quote)) fail(PLAYGROUND_ERRORS.VIEW, 'a thread anchor carries a quote', { id });
    const anchorValue: ReviewAnchor = Object.freeze({ file: anchor.file, line: anchor.line, quote: anchor.quote });
    const repliesInput = thread.replies === undefined ? [] : thread.replies;
    if (!isUnknownArray(repliesInput)) fail(PLAYGROUND_ERRORS.VIEW, 'thread replies are an array', { id });
    const replies: ReviewReply[] = repliesInput.map((reply) => {
      if (!isPlainObject(reply) || !isNonEmptyString(reply.body)) {
        fail(PLAYGROUND_ERRORS.VIEW, 'a reply carries a non-empty body', { id });
      }
      if (reply.author !== undefined && reply.author !== null && typeof reply.author !== 'string') {
        fail(PLAYGROUND_ERRORS.VIEW, 'a reply author is a string or null', { id });
      }
      return Object.freeze({ author: typeof reply.author === 'string' ? reply.author : null, body: reply.body });
    });
    return Object.freeze({
      id,
      status: threadStatus as ThreadStatus,
      anchor: anchorValue,
      replies: Object.freeze(replies),
      resolvedBy: typeof thread.resolvedBy === 'string' ? thread.resolvedBy : null,
    });
  });
  // A stable three-pass tuple sort: file, then line, then id.
  threads.sort((a, b) => Number(a.id > b.id) - Number(a.id < b.id));
  threads.sort((a, b) => a.anchor.line - b.anchor.line);
  threads.sort((a, b) => Number(a.anchor.file > b.anchor.file) - Number(a.anchor.file < b.anchor.file));

  const openCount = threads.filter((thread) => thread.status === 'open').length;
  if (input.openCount !== undefined) {
    if (!isInteger(input.openCount) || input.openCount < 0 || input.openCount !== openCount) {
      fail(PLAYGROUND_ERRORS.VIEW, 'review openCount is a non-negative integer equal to the open threads');
    }
  }

  return Object.freeze({
    reviewId,
    revision,
    digest,
    status: reviewStatus,
    agentAlive,
    openCount,
    files: Object.freeze(files),
    threads: Object.freeze(threads),
  });
}

/** An inline new-thread composer names a file, a new-line anchor and its draft. */
function validateComposer(composer: unknown): asserts composer is ReviewComposer {
  if (!isPlainObject(composer)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a review composer is an object with file, line and draft');
  }
  if (!isNonEmptyString(composer.file)) fail(PLAYGROUND_ERRORS.VIEW, 'a review composer carries a file');
  if (!isInteger(composer.line) || composer.line < 1) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a review composer carries an integer line >= 1');
  }
  if (typeof composer.draft !== 'string') fail(PLAYGROUND_ERRORS.VIEW, 'a review composer draft is a string');
}

/** Derive the three-pane layout: file navigation, diff rows, sorted threads. */
// A candidate model is a closed shape: one canonical line per step, with its
// stable pointer and 1-based line number.
export function candidateModelFrom(input: unknown): CandidateModel {
  if (!isPlainObject(input) || !isNonEmptyString(input.file) || !isUnknownArray(input.lines)
    || !isInteger(input.count) || input.lines.length === 0 || input.count !== input.lines.length) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a candidate review carries one line per candidate step');
  }
  input.lines.forEach((line, index) => {
    if (!isPlainObject(line) || line.pointer !== `/steps/${index}` || line.line !== index + 1
      || typeof line.content !== 'string') {
      fail(PLAYGROUND_ERRORS.VIEW, 'a candidate line carries its pointer, line number and content', { index });
    }
  });
  return input as unknown as CandidateModel;
}

// A skill candidate review carries its steps as the document: the candidate
// model supplies the pointer-addressable lines the diff rows otherwise come
// from hunks. It is either absent or complete.
function readCandidateModel(input: unknown): CandidateModel | null {
  if (input === undefined || input === null) return null;
  return candidateModelFrom(input);
}

export function buildReviewLayout(
  review: unknown,
  options: ReviewLayoutOptions = {},
  candidateInput: unknown = null,
): ReviewLayout {
  const rawOptions: unknown = options;
  if (!isPlainObject(rawOptions)) fail(PLAYGROUND_ERRORS.VIEW, 'review layout options are an object');
  const {
    activeFile = null, draft = '', note = '', replies = {}, composer: composerInput = null, pending: pendingInput = [],
  } = rawOptions;
  if (activeFile !== null && !isNonEmptyString(activeFile)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'activeFile is a non-empty string or null');
  }
  const activeFileValue = activeFile as string | null;
  if (typeof draft !== 'string') fail(PLAYGROUND_ERRORS.VIEW, 'a review draft is a string');
  if (typeof note !== 'string') fail(PLAYGROUND_ERRORS.VIEW, 'a review decision note is a string');
  if (!isPlainObject(replies)) fail(PLAYGROUND_ERRORS.VIEW, 'review reply drafts are an object');
  for (const [threadId, value] of Object.entries(replies)) {
    if (typeof value !== 'string') {
      fail(PLAYGROUND_ERRORS.VIEW, 'a review reply draft is a string', { threadId });
    }
  }
  const replyDrafts = replies as Record<string, string>;
  if (composerInput !== null) validateComposer(composerInput);
  const composer: ReviewComposer | null = composerInput === null
    ? null
    : Object.freeze({ file: composerInput.file, line: composerInput.line, draft: composerInput.draft });
  const pending = pendingBatch(pendingInput);
  const candidate = readCandidateModel(candidateInput);
  const normalized = normalizeReview(review);

  const counts = { open: 0, closed: 0, orphaned: 0 };
  for (const thread of normalized.threads) counts[thread.status] += 1;

  let activePath: string | null;
  let files: ReviewFileLayout[];
  const rows: ReviewRow[] = [];
  if (candidate !== null) {
    if (normalized.files.length !== 0) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a candidate review carries its steps as the document');
    }
    for (const thread of normalized.threads) {
      if (thread.anchor.file !== candidate.file) {
        fail(PLAYGROUND_ERRORS.VIEW, 'candidate review threads anchor to the candidate steps file', {
          threadId: thread.id,
        });
      }
    }
    activePath = candidate.file;
    files = [Object.freeze({
      path: candidate.file,
      status: 'modified',
      additions: 0,
      deletions: 0,
      threads: normalized.threads.length,
      openThreads: counts.open,
      active: true,
    })];
    const threadsByLine = new Map<number, string[]>();
    for (const thread of normalized.threads) {
      const line = thread.anchor.line;
      if (!threadsByLine.has(line)) threadsByLine.set(line, []);
      threadsByLine.get(line)!.push(thread.id);
    }
    candidate.lines.forEach((line, index) => {
      rows.push(Object.freeze({
        id: `${candidate.file}#0:${index}`,
        hunkIndex: 0,
        kind: 'context',
        oldLine: null,
        newLine: line.line,
        marker: ' ',
        content: line.content,
        commentable: true,
        threadIds: Object.freeze([...(threadsByLine.get(line.line) ?? [])]),
        pointer: line.pointer,
      }));
    });
  } else {
    const fileStats = normalized.files.map((file) => {
      let additions = 0;
      let deletions = 0;
      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          if (line.kind === 'add') additions += 1;
          if (line.kind === 'delete') deletions += 1;
        }
      }
      const fileThreads = normalized.threads.filter((thread) => thread.anchor.file === file.path);
      return {
        path: file.path,
        status: file.status,
        additions,
        deletions,
        threads: fileThreads.length,
        openThreads: fileThreads.filter((thread) => thread.status === 'open').length,
      };
    });

    const hasActive = activeFileValue !== null && fileStats.some((file) => file.path === activeFileValue);
    activePath = hasActive ? activeFileValue : (fileStats.length > 0 ? fileStats[0]!.path : null);
    files = fileStats.map((file) => Object.freeze({ ...file, active: file.path === activePath }));

    const activeDoc = normalized.files.find((file) => file.path === activePath) ?? null;
    if (activeDoc) {
      const threadsByLine = new Map<number, string[]>();
      for (const thread of normalized.threads) {
        if (thread.anchor.file !== activePath) continue;
        if (!threadsByLine.has(thread.anchor.line)) threadsByLine.set(thread.anchor.line, []);
        threadsByLine.get(thread.anchor.line)!.push(thread.id);
      }
      activeDoc.hunks.forEach((hunk, hunkIndex) => {
        let oldLine = hunk.oldStart;
        let newLine = hunk.newStart;
        hunk.lines.forEach((line, lineIndex) => {
          let oldAt: number | null = oldLine;
          let newAt: number | null = newLine;
          if (line.kind === 'delete') {
            newAt = null;
            oldLine += 1;
          } else if (line.kind === 'add') {
            oldAt = null;
            newLine += 1;
          } else {
            oldLine += 1;
            newLine += 1;
          }
          const threadIds = newAt === null ? [] : (threadsByLine.get(newAt) ?? []);
          rows.push(Object.freeze({
            id: `${activeDoc.path}#${hunkIndex}:${lineIndex}`,
            hunkIndex,
            kind: line.kind,
            oldLine: oldAt,
            newLine: newAt,
            marker: MARKERS[line.kind],
            content: line.content,
            commentable: newAt !== null,
            threadIds: Object.freeze([...threadIds]),
          }));
        });
      });
    }
  }

  const threads: ReviewLayoutThread[] = normalized.threads.map((thread) => Object.freeze({
    id: thread.id,
    file: thread.anchor.file,
    line: thread.anchor.line,
    quote: thread.anchor.quote,
    status: thread.status,
    replies: thread.replies,
    replyCount: thread.replies.length,
    resolvedBy: thread.resolvedBy,
    replyDraft: hasOwn(replyDrafts, thread.id) ? replyDrafts[thread.id]! : '',
  }));

  return Object.freeze({
    reviewId: normalized.reviewId,
    revision: normalized.revision,
    digest: normalized.digest,
    status: normalized.status,
    agentAlive: normalized.agentAlive,
    openCount: normalized.openCount,
    activeFile: activePath,
    files: Object.freeze(files),
    rows: Object.freeze(rows),
    threads: Object.freeze(threads),
    counts: Object.freeze({
      files: files.length,
      threads: normalized.threads.length,
      open: counts.open,
      closed: counts.closed,
      orphaned: counts.orphaned,
    }),
    draft,
    note,
    composer,
    pending,
  });
}

function assertLayout(layout: unknown): asserts layout is ReviewLayout {
  if (!isPlainObject(layout)) fail(PLAYGROUND_ERRORS.VIEW, 'a review layout is an object');
  if (!isNonEmptyString(layout.reviewId)) fail(PLAYGROUND_ERRORS.VIEW, 'a review layout carries a reviewId');
  if (!isUnknownArray(layout.files) || !isUnknownArray(layout.rows) || !isUnknownArray(layout.threads)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a review layout carries files, rows and threads');
  }
  if (typeof layout.draft !== 'string') fail(PLAYGROUND_ERRORS.VIEW, 'a review layout carries a draft string');
  if (typeof layout.note !== 'string') fail(PLAYGROUND_ERRORS.VIEW, 'a review layout carries a decision note string');
  if (typeof layout.agentAlive !== 'boolean') fail(PLAYGROUND_ERRORS.VIEW, 'a review layout carries agentAlive');
  if (!isInteger(layout.openCount) || layout.openCount < 0) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a review layout carries an openCount >= 0');
  }
  if (layout.activeFile !== null && !isNonEmptyString(layout.activeFile)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a review layout activeFile is a non-empty string or null');
  }
  if (typeof layout.status !== 'string' || !(REVIEW_STATUSES as readonly string[]).includes(layout.status)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a review layout carries a known status');
  }
  for (const thread of layout.threads) {
    if (!isPlainObject(thread) || typeof thread.replyDraft !== 'string') {
      fail(PLAYGROUND_ERRORS.VIEW, 'a review layout thread carries a replyDraft string');
    }
  }
  if (layout.composer !== undefined && layout.composer !== null) validateComposer(layout.composer);
  if (!isUnknownArray(layout.pending)) fail(PLAYGROUND_ERRORS.VIEW, 'a review layout carries pending comments');
  const pendingSeen = new Set<string>();
  for (const item of layout.pending) {
    if (!validPendingItem(item)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a review layout pending comment carries file, line and body');
    }
    const anchor = pendingAnchor(item);
    if (pendingSeen.has(anchor)) fail(PLAYGROUND_ERRORS.VIEW, 'a review layout pending comment anchors are unique');
    pendingSeen.add(anchor);
  }
}

function pendingAddAttrs(draft: string, agentAlive: boolean): Record<string, string> {
  const attrs: Record<string, string> = { type: 'button', 'data-review-pending-add': '' };
  if (!agentAlive || draft.trim().length === 0) attrs.disabled = '';
  return attrs;
}

/** Render the three-pane review surface as a data-only render tree. */
export function buildReviewTree(layout: ReviewLayout, labels: Record<string, unknown> = {}): RenderElement {
  if (!isPlainObject(labels)) fail(PLAYGROUND_ERRORS.VIEW, 'a label catalog is an object');
  const rawLayout: unknown = layout;
  assertLayout(rawLayout);
  const label = (key: string): string => labelOf(labels, key);

  const fileItems = rawLayout.files.map((file) => {
    const attrs: Record<string, string> = { type: 'button', 'data-review-file': file.path };
    if (file.active) attrs['aria-current'] = 'true';
    return element('li', {}, [element('button', attrs, [
      element('span', {}, [text(file.path)]),
      text(' '),
      element('span', {}, [text(`+${file.additions} -${file.deletions}`)]),
    ])]);
  });
  const navChildren: RenderNode[] = [element('h2', {}, [text(label('review.nav'))])];
  if (rawLayout.files.length === 0) navChildren.push(element('p', {}, [text(label('review.noFiles'))]));
  else navChildren.push(element('ul', {}, fileItems));

  const active = rawLayout.files.find((file) => file.active) ?? null;
  const mainChildren: RenderNode[] = [element('h2', {}, [text(active === null ? label('review.noFile') : active.path)])];
  if (rawLayout.rows.length > 0) {
    // Candidate rows carry step pointers; diff rows never do.
    const candidateMode = rawLayout.rows[0]!.pointer !== undefined;
    const headerKeys = candidateMode
      ? ['candidate.column.line', 'candidate.column.pointer', 'candidate.column.step',
        'candidate.column.threads', 'review.column.comment']
      : ['review.column.old', 'review.column.new', 'review.column.line', 'review.column.comment'];
    const headerCells = headerKeys.map((key) => element('th', { scope: 'col' }, [text(label(key))]));
    const openByLine = new Map<number, number>();
    if (candidateMode) {
      for (const thread of rawLayout.threads) {
        if (thread.status !== 'open') continue;
        openByLine.set(thread.line, (openByLine.get(thread.line) ?? 0) + 1);
      }
    }
    const bodyRows: RenderNode[] = [];
    for (const row of rawLayout.rows) {
      const commentChildren: RenderNode[] = [];
      if (row.commentable) {
        const commentAttrs: Record<string, string> = {
          type: 'button',
          'data-review-comment': String(row.newLine),
          'data-review-comment-file': rawLayout.activeFile as string,
          'aria-label': `${label('review.comment')} ${rawLayout.activeFile}:${row.newLine}`,
        };
        if (!rawLayout.agentAlive) commentAttrs.disabled = '';
        commentChildren.push(element('button', commentAttrs, [text(label('review.column.comment'))]));
      }
      const openCount = openByLine.get(row.newLine as number) ?? 0;
      const cells: RenderNode[] = candidateMode
        ? [
          element('td', {}, [text(String(row.newLine))]),
          element('td', {}, [text(row.pointer as string)]),
          element('td', {}, [text(row.content)]),
          element('td', {}, [text(String(openCount))]),
          element('td', {}, commentChildren),
        ]
        : [
          element('td', {}, [text(row.oldLine === null ? '' : String(row.oldLine))]),
          element('td', {}, [text(row.newLine === null ? '' : String(row.newLine))]),
          element('td', {}, [text(`${row.marker}${row.content}`)]),
          element('td', {}, commentChildren),
        ];
      const rowAttrs: Record<string, string> = candidateMode
        ? {
          'data-candidate-step': row.pointer as string,
          'data-candidate-line': String(row.newLine),
          'data-candidate-threads': String(openCount),
        }
        : {};
      bodyRows.push(element('tr', rowAttrs, cells));
      const composer = rawLayout.composer ?? null;
      if (composer !== null && composer.file === rawLayout.activeFile && composer.line === row.newLine) {
        const threadSendAttrs: Record<string, string> = { type: 'button', 'data-review-thread-send': '' };
        if (!rawLayout.agentAlive || composer.draft.trim().length === 0) threadSendAttrs.disabled = '';
        bodyRows.push(element('tr', { 'data-review-composer': `${composer.file}:${composer.line}` }, [
          element('td', { colspan: String(cells.length) }, [
            element('textarea', {
              'data-review-thread-draft': '',
              'aria-label': `${label('review.thread.comment')} ${composer.file}:${composer.line}`,
            }, [text(composer.draft)]),
            element('button', threadSendAttrs, [text(label('review.thread.send'))]),
            element('button', pendingAddAttrs(composer.draft, rawLayout.agentAlive), [
              text(label('review.pending.add')),
            ]),
            element('button', { type: 'button', 'data-review-thread-cancel': '' }, [
              text(label('review.thread.cancel')),
            ]),
          ]),
        ]));
      }
    }
    mainChildren.push(element('table', candidateMode ? { 'aria-label': label('candidate.table') } : {}, [
      element('thead', {}, [element('tr', {}, headerCells)]),
      element('tbody', {}, bodyRows),
    ]));
  } else {
    mainChildren.push(element('p', {}, [text(label('review.noChanges'))]));
  }

  const asideChildren: RenderNode[] = [
    element('h2', {}, [text(label('review.threads'))]),
    element('p', {}, [
      element('span', {}, [text(label('review.openCount'))]),
      text(': '),
      element('span', { 'data-review-open-count': String(rawLayout.openCount) }, [text(String(rawLayout.openCount))]),
    ]),
    element('p', {}, [
      element('span', {}, [text(label('review.status'))]),
      text(': '),
      element('span', { 'data-review-status': rawLayout.status }, [text(label(`review.status.${rawLayout.status}`))]),
    ]),
    element('div', { role: 'group', 'aria-label': label('review.decisions') }, [
      element('textarea', {
        'data-review-note': '',
        'aria-label': label('review.note'),
      }, [text(rawLayout.note)]),
      ...REVIEW_DECISIONS.map((decision) => {
        const attrs: Record<string, string> = { type: 'button', 'data-review-decide': decision };
        if (!rawLayout.agentAlive || rawLayout.status !== 'open'
          || (decision !== 'approve' && rawLayout.note.trim().length === 0)) attrs.disabled = '';
        return element('button', attrs, [text(label(`review.decide.${decision}`))]);
      }),
    ]),
  ];
  if (!rawLayout.agentAlive) {
    asideChildren.push(element('p', { role: 'note' }, [text(label('review.agentGone'))]));
  }
  const sendDisabled = !rawLayout.agentAlive || rawLayout.draft.trim().length === 0;
  const sendAttrs: Record<string, string> = { type: 'button', 'data-review-send': '' };
  if (sendDisabled) sendAttrs.disabled = '';
  asideChildren.push(element('div', {}, [
    element('textarea', { 'data-review-draft': '', 'aria-label': label('review.draft') }, [text(rawLayout.draft)]),
    element('button', sendAttrs, [text(label('review.send'))]),
  ]));
  const pending = rawLayout.pending;
  const pendingChildren: RenderNode[] = [
    element('h2', {}, [text(label('review.pending'))]),
    element('p', {}, [
      element('span', {}, [text(label('review.pending.count'))]),
      text(': '),
      element('span', { 'data-review-pending-count': String(pending.length) }, [text(String(pending.length))]),
    ]),
  ];
  if (pending.length === 0) {
    pendingChildren.push(element('p', {}, [text(label('review.pending.empty'))]));
  } else {
    pendingChildren.push(element('ol', {}, pending.map((item) => element('li', {
      'data-review-pending-item': `${item.file}:${item.line}`,
    }, [
      element('p', {}, [text(`${item.file}:${item.line}`)]),
      element('p', {}, [text(item.body)]),
      element('button', {
        type: 'button',
        'data-review-pending-remove': String(item.line),
        'data-review-pending-file': item.file,
        'aria-label': `${label('review.pending.remove')} ${item.file}:${item.line}`,
      }, [text(label('review.pending.remove'))]),
    ]))));
  }
  const pendingSubmitAttrs: Record<string, string> = { type: 'button', 'data-review-pending-submit': '' };
  if (!rawLayout.agentAlive || pending.length === 0) pendingSubmitAttrs.disabled = '';
  pendingChildren.push(element('button', pendingSubmitAttrs, [text(label('review.pending.submit'))]));
  asideChildren.push(element('section', {
    'data-review-pending': '',
    role: 'region',
    'aria-label': label('review.pending'),
  }, pendingChildren));
  if (rawLayout.threads.length === 0) {
    asideChildren.push(element('p', {}, [text(label('review.noThreads'))]));
  } else {
    asideChildren.push(element('ol', {}, rawLayout.threads.map((thread) => {
      const children: RenderNode[] = [
        element('p', {}, [text(`${thread.file}:${thread.line}`)]),
        element('p', {}, [text(thread.quote)]),
        element('p', {}, [text(label(`review.thread.status.${thread.status}`))]),
      ];
      if (thread.resolvedBy !== null) {
        children.push(element('p', {}, [text(`${label('review.resolvedBy')}: ${thread.resolvedBy}`)]));
      }
      if (thread.replies.length > 0) {
        children.push(element('ul', {}, thread.replies.map((reply) => element('li', {}, [
          element('p', {}, [text(reply.author === null ? label('review.reply.unknownAuthor') : reply.author)]),
          element('p', {}, [text(reply.body)]),
        ]))));
      }
      if (thread.status === 'open') {
        const replyAttrs: Record<string, string> = { type: 'button', 'data-review-reply-send': thread.id };
        if (!rawLayout.agentAlive || thread.replyDraft.trim().length === 0) replyAttrs.disabled = '';
        const resolveAttrs: Record<string, string> = { type: 'button', 'data-review-resolve': thread.id };
        if (!rawLayout.agentAlive) resolveAttrs.disabled = '';
        children.push(element('div', {}, [
          element('textarea', {
            'data-review-reply': thread.id,
            'aria-label': `${label('review.reply')} ${thread.id}`,
          }, [text(thread.replyDraft)]),
          element('button', replyAttrs, [text(label('review.reply.send'))]),
          element('button', resolveAttrs, [text(label('review.resolve'))]),
        ]));
      }
      return element('li', { 'data-thread-id': thread.id, 'data-thread-status': thread.status }, children);
    })));
  }

  return element('div', { 'data-review-panel': rawLayout.reviewId }, [
    element('nav', { 'aria-label': label('review.nav') }, navChildren),
    // The review panel lives inside the shell's main landmark, so its document
    // pane is a named section (a region landmark), never a nested main.
    element('section', { 'aria-label': label('review.document') }, mainChildren),
    element('aside', { 'aria-label': label('review.threads') }, asideChildren),
  ]);
}

/** The storage key of a draft: review id, revision and digest, escaped. */
function checkRef(ref: unknown, what: string): asserts ref is ReviewDraftRef {
  if (!isPlainObject(ref)) fail(PLAYGROUND_ERRORS.VIEW, `a ${what} reference is an object`);
  if (!isNonEmptyString(ref.reviewId)) fail(PLAYGROUND_ERRORS.VIEW, `a ${what} reference needs a reviewId`);
  if (!validRevision(ref.revision)) {
    fail(PLAYGROUND_ERRORS.VIEW, `a ${what} revision is a non-empty string or a non-negative integer`);
  }
  if (!isNonEmptyString(ref.digest)) fail(PLAYGROUND_ERRORS.VIEW, `a ${what} reference needs a digest`);
}

export function draftKey(ref: ReviewDraftRef): string {
  const raw: unknown = ref;
  checkRef(raw, 'draft');
  return `${DRAFT_PREFIX}:${encodeURIComponent(raw.reviewId)}:${encodeURIComponent(String(raw.revision))}:${encodeURIComponent(raw.digest)}`;
}

export function replyDraftKey(ref: ReviewDraftRef, threadId: string): string {
  const raw: unknown = ref;
  checkRef(raw, 'reply draft');
  if (!isNonEmptyString(threadId)) fail(PLAYGROUND_ERRORS.VIEW, 'a reply draft needs a threadId');
  return `${REPLY_DRAFT_PREFIX}:${encodeURIComponent(raw.reviewId)}:${encodeURIComponent(String(raw.revision))}:${encodeURIComponent(raw.digest)}:${encodeURIComponent(threadId)}`;
}

export function threadDraftKey(ref: ReviewDraftRef, file: string, line: number): string {
  const raw: unknown = ref;
  checkRef(raw, 'thread draft');
  if (!isNonEmptyString(file)) fail(PLAYGROUND_ERRORS.VIEW, 'a thread draft needs a file');
  if (!isInteger(line) || line < 1) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a thread draft line is an integer >= 1');
  }
  return `${THREAD_DRAFT_PREFIX}:${encodeURIComponent(raw.reviewId)}:${encodeURIComponent(String(raw.revision))}:${encodeURIComponent(raw.digest)}:${encodeURIComponent(file)}:${encodeURIComponent(String(line))}`;
}

export function pendingDraftKey(ref: ReviewDraftRef): string {
  const raw: unknown = ref;
  checkRef(raw, 'pending draft');
  return `${PENDING_DRAFT_PREFIX}:${encodeURIComponent(raw.reviewId)}:${encodeURIComponent(String(raw.revision))}:${encodeURIComponent(raw.digest)}`;
}

/** A decision note is its own content-addressed draft beside the summary. */
export function noteDraftKey(ref: ReviewDraftRef): string {
  const raw: unknown = ref;
  checkRef(raw, 'note draft');
  return `${NOTE_DRAFT_PREFIX}:${encodeURIComponent(raw.reviewId)}:${encodeURIComponent(String(raw.revision))}:${encodeURIComponent(raw.digest)}`;
}

/** A draft store over an injected synchronous storage (getItem/setItem/removeItem). */
export function createReviewDrafts(options: { storage: DraftStorage }): ReviewDrafts {
  const rawOptions: unknown = options;
  if (!isPlainObject(rawOptions)) fail(PLAYGROUND_ERRORS.VIEW, 'draft store options are an object');
  const storage: unknown = rawOptions.storage;
  if (!isPlainObject(storage)) fail(PLAYGROUND_ERRORS.VIEW, 'a draft storage is an object');
  const missing = ['getItem', 'setItem', 'removeItem'].filter((name) => typeof storage[name] !== 'function');
  if (missing.length > 0) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a draft storage exposes getItem, setItem and removeItem', { missing });
  }
  const store = storage as unknown as DraftStorage;

  function read(key: string, matches: (parsed: Dict) => boolean): string | null {
    let raw: unknown;
    try {
      raw = store.getItem(key);
    } catch {
      return null;
    }
    if (typeof raw !== 'string') return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!isPlainObject(parsed) || parsed.version !== DRAFT_VERSION || typeof parsed.draft !== 'string') return null;
    return matches(parsed) ? parsed.draft : null;
  }

  function write(key: string, fields: Record<string, unknown>, draft: unknown): void {
    if (typeof draft !== 'string') fail(PLAYGROUND_ERRORS.VIEW, 'a draft is a string');
    if (draft.length > REVIEW_DRAFT_MAX) {
      fail(PLAYGROUND_ERRORS.VIEW, `a draft is at most ${REVIEW_DRAFT_MAX} characters`);
    }
    const value = JSON.stringify({ version: DRAFT_VERSION, ...fields, draft });
    try {
      store.setItem(key, value);
    } catch {
      fail(PLAYGROUND_ERRORS.VIEW, 'draft storage refused the write');
    }
  }

  function remove(key: string): void {
    try {
      store.removeItem(key);
    } catch {
      fail(PLAYGROUND_ERRORS.VIEW, 'draft storage refused the delete');
    }
  }

  function refFields(ref: ReviewDraftRef): Record<string, unknown> {
    return { reviewId: ref.reviewId, revision: ref.revision, digest: ref.digest };
  }

  function load(ref: ReviewDraftRef): string | null {
    const key = draftKey(ref);
    const fields = refFields(ref);
    return read(key, (parsed) => parsed.reviewId === fields.reviewId
      && parsed.revision === fields.revision
      && parsed.digest === fields.digest);
  }

  function save(input: ReviewDraftRef & { draft: string }): void {
    if (!isPlainObject(input)) fail(PLAYGROUND_ERRORS.VIEW, 'a draft write is an object');
    const key = draftKey(input);
    write(key, refFields(input), input.draft);
  }

  function discard(ref: ReviewDraftRef): void {
    remove(draftKey(ref));
  }

  function loadNote(ref: ReviewDraftRef): string | null {
    const key = noteDraftKey(ref);
    const fields = refFields(ref);
    return read(key, (parsed) => parsed.reviewId === fields.reviewId
      && parsed.revision === fields.revision
      && parsed.digest === fields.digest);
  }

  function saveNote(input: ReviewDraftRef & { draft: string }): void {
    if (!isPlainObject(input)) fail(PLAYGROUND_ERRORS.VIEW, 'a note draft write is an object');
    const key = noteDraftKey(input);
    write(key, refFields(input), input.draft);
  }

  function discardNote(ref: ReviewDraftRef): void {
    remove(noteDraftKey(ref));
  }

  function loadReply(ref: ReviewDraftRef, threadId: string): string | null {
    const key = replyDraftKey(ref, threadId);
    const fields = refFields(ref);
    return read(key, (parsed) => parsed.reviewId === fields.reviewId
      && parsed.revision === fields.revision
      && parsed.digest === fields.digest
      && parsed.threadId === threadId);
  }

  function saveReply(input: ReviewDraftRef & { threadId: string; draft: string }): void {
    if (!isPlainObject(input)) fail(PLAYGROUND_ERRORS.VIEW, 'a reply draft write is an object');
    const key = replyDraftKey(input, input.threadId);
    write(key, { ...refFields(input), threadId: input.threadId }, input.draft);
  }

  function discardReply(ref: ReviewDraftRef, threadId: string): void {
    remove(replyDraftKey(ref, threadId));
  }

  function loadThread(ref: ReviewDraftRef, file: string, line: number): string | null {
    const key = threadDraftKey(ref, file, line);
    const fields = refFields(ref);
    return read(key, (parsed) => parsed.reviewId === fields.reviewId
      && parsed.revision === fields.revision
      && parsed.digest === fields.digest
      && parsed.file === file
      && parsed.line === line);
  }

  function saveThread(input: ReviewDraftRef & { file: string; line: number; draft: string }): void {
    if (!isPlainObject(input)) fail(PLAYGROUND_ERRORS.VIEW, 'a thread draft write is an object');
    const key = threadDraftKey(input, input.file, input.line);
    write(key, { ...refFields(input), file: input.file, line: input.line }, input.draft);
  }

  function discardThread(ref: ReviewDraftRef, file: string, line: number): void {
    remove(threadDraftKey(ref, file, line));
  }

  function loadPending(ref: ReviewDraftRef): readonly ReviewPendingItem[] {
    const key = pendingDraftKey(ref);
    const fields = refFields(ref);
    let raw: unknown;
    try {
      raw = store.getItem(key);
    } catch {
      return EMPTY_PENDING;
    }
    if (typeof raw !== 'string') return EMPTY_PENDING;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return EMPTY_PENDING;
    }
    if (!isPlainObject(parsed) || parsed.version !== DRAFT_VERSION
      || parsed.reviewId !== fields.reviewId || parsed.revision !== fields.revision
      || parsed.digest !== fields.digest) {
      return EMPTY_PENDING;
    }
    return storedPending(parsed.items);
  }

  function savePending(input: ReviewDraftRef & { items: readonly ReviewPendingItem[] }): void {
    if (!isPlainObject(input)) fail(PLAYGROUND_ERRORS.VIEW, 'a pending draft write is an object');
    const key = pendingDraftKey(input);
    const items = pendingBatch(input.items);
    if (items.length === 0) {
      remove(key);
      return;
    }
    const value = JSON.stringify({
      version: DRAFT_VERSION,
      reviewId: input.reviewId,
      revision: input.revision,
      digest: input.digest,
      items: items.map((item) => ({ file: item.file, line: item.line, body: item.body })),
    });
    try {
      store.setItem(key, value);
    } catch {
      fail(PLAYGROUND_ERRORS.VIEW, 'pending review storage refused the write');
    }
  }

  function discardPending(ref: ReviewDraftRef): void {
    remove(pendingDraftKey(ref));
  }

  return Object.freeze({
    save, load, discard, saveNote, loadNote, discardNote,
    saveReply, loadReply, discardReply, saveThread, loadThread, discardThread,
    loadPending, savePending, discardPending,
  });
}
