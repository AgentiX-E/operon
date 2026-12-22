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
import { PLAYGROUND_ERRORS, fail } from './errors.mjs';

export { REVIEW_DECISIONS };

export const REVIEW_STATUSES = Object.freeze(['open', 'changes-requested', 'approved', 'rejected']);
export const REVIEW_THREAD_STATUSES = Object.freeze(['open', 'closed', 'orphaned']);
export const REVIEW_FILE_STATUSES = Object.freeze(['added', 'modified', 'deleted', 'renamed']);
export const REVIEW_DRAFT_MAX = 65536;
export const REVIEW_PENDING_MAX = 64;
export const DRAFT_VERSION = 1;

const DRAFT_PREFIX = 'operon.review.draft.v1';
const REPLY_DRAFT_PREFIX = 'operon.review.reply.v1';
const THREAD_DRAFT_PREFIX = 'operon.review.thread.v1';
const PENDING_DRAFT_PREFIX = 'operon.review.pending.v1';
const LINE_KINDS = Object.freeze(['context', 'add', 'delete']);
const MARKERS = Object.freeze({ context: ' ', add: '+', delete: '-' });

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value) => typeof value === 'string' && value.length > 0;
const EMPTY_PENDING = Object.freeze([]);

function validPendingItem(item) {
  return isPlainObject(item)
    && nonEmpty(item.file)
    && Number.isInteger(item.line) && item.line >= 1
    && typeof item.body === 'string' && item.body.trim().length > 0;
}

function pendingAnchor(item) {
  return `${item.file}\u0000${item.line}`;
}

// Two stable passes order by file, then line, without a comparator branch.
function orderedPending(items) {
  const sorted = [...items];
  sorted.sort((a, b) => a.line - b.line);
  sorted.sort((a, b) => Number(a.file > b.file) - Number(a.file < b.file));
  return sorted;
}

/** Validate a pending batch on the write path: structural errors throw. */
function pendingBatch(items) {
  if (!Array.isArray(items)) fail(PLAYGROUND_ERRORS.VIEW, 'pending review comments are an array');
  if (items.length > REVIEW_PENDING_MAX) {
    fail(PLAYGROUND_ERRORS.VIEW, `a pending review holds at most ${REVIEW_PENDING_MAX} comments`);
  }
  const seen = new Set();
  const out = [];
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
function storedPending(items) {
  if (!Array.isArray(items) || items.length > REVIEW_PENDING_MAX) return EMPTY_PENDING;
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!validPendingItem(item)) return EMPTY_PENDING;
    const anchor = pendingAnchor(item);
    if (seen.has(anchor)) return EMPTY_PENDING;
    seen.add(anchor);
    out.push(Object.freeze({ file: item.file, line: item.line, body: item.body }));
  }
  return Object.freeze(orderedPending(out));
}

function validRevision(value) {
  return nonEmpty(value) || (Number.isInteger(value) && value >= 0);
}

function labelOf(labels, key) {
  if (!Object.prototype.hasOwnProperty.call(labels, key)) return key;
  const value = labels[key];
  if (!nonEmpty(value)) {
    fail(PLAYGROUND_ERRORS.VIEW, `label ${key} must be a non-empty string in the catalog`, { key });
  }
  return value;
}

function element(tag, attrs, children) {
  return Object.freeze({
    kind: 'element',
    tag,
    attrs: Object.freeze(attrs),
    children: Object.freeze(children),
  });
}

function text(value) {
  return Object.freeze({ kind: 'text', text: value });
}

/** Normalize a server-projected review document into a frozen, ordered model. */
export function normalizeReview(input) {
  if (!isPlainObject(input)) fail(PLAYGROUND_ERRORS.VIEW, 'a review document is an object');
  if (!nonEmpty(input.reviewId)) fail(PLAYGROUND_ERRORS.VIEW, 'a review needs a non-empty reviewId');
  if (!validRevision(input.revision)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a review revision is a non-empty string or a non-negative integer');
  }
  if (!nonEmpty(input.digest)) fail(PLAYGROUND_ERRORS.VIEW, 'a review needs a non-empty digest');
  const status = input.status === undefined ? 'open' : input.status;
  if (!REVIEW_STATUSES.includes(status)) {
    fail(PLAYGROUND_ERRORS.VIEW, `unknown review status ${String(status)}`, { statuses: [...REVIEW_STATUSES] });
  }
  const agentAlive = input.agentAlive === undefined ? true : input.agentAlive;
  if (typeof agentAlive !== 'boolean') fail(PLAYGROUND_ERRORS.VIEW, 'agentAlive is a boolean');

  const filesInput = input.files === undefined ? [] : input.files;
  if (!Array.isArray(filesInput)) fail(PLAYGROUND_ERRORS.VIEW, 'review files are an array');
  const seenFiles = new Set();
  const files = filesInput.map((file) => {
    if (!isPlainObject(file) || !nonEmpty(file.path)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a review file carries a non-empty path');
    }
    if (seenFiles.has(file.path)) fail(PLAYGROUND_ERRORS.VIEW, 'review file paths are unique', { path: file.path });
    seenFiles.add(file.path);
    const fileStatus = file.status === undefined ? 'modified' : file.status;
    if (!REVIEW_FILE_STATUSES.includes(fileStatus)) {
      fail(PLAYGROUND_ERRORS.VIEW, `unknown file status ${String(fileStatus)}`, { statuses: [...REVIEW_FILE_STATUSES] });
    }
    const hunksInput = file.hunks === undefined ? [] : file.hunks;
    if (!Array.isArray(hunksInput)) fail(PLAYGROUND_ERRORS.VIEW, 'review hunks are an array', { path: file.path });
    const hunks = hunksInput.map((hunk) => {
      if (!isPlainObject(hunk)) fail(PLAYGROUND_ERRORS.VIEW, 'a review hunk is an object', { path: file.path });
      if (!Number.isInteger(hunk.oldStart) || hunk.oldStart < 0) {
        fail(PLAYGROUND_ERRORS.VIEW, 'a hunk carries a non-negative integer oldStart', { path: file.path });
      }
      if (!Number.isInteger(hunk.newStart) || hunk.newStart < 0) {
        fail(PLAYGROUND_ERRORS.VIEW, 'a hunk carries a non-negative integer newStart', { path: file.path });
      }
      if (!Array.isArray(hunk.lines)) fail(PLAYGROUND_ERRORS.VIEW, 'a hunk carries lines', { path: file.path });
      const lines = hunk.lines.map((line) => {
        if (!isPlainObject(line) || !LINE_KINDS.includes(line.kind)) {
          fail(PLAYGROUND_ERRORS.VIEW, 'a hunk line kind is context, add or delete');
        }
        if (typeof line.content !== 'string') fail(PLAYGROUND_ERRORS.VIEW, 'a hunk line carries string content');
        return Object.freeze({ kind: line.kind, content: line.content });
      });
      return Object.freeze({
        oldStart: hunk.oldStart,
        newStart: hunk.newStart,
        lines: Object.freeze(lines),
      });
    });
    return Object.freeze({ path: file.path, status: fileStatus, hunks: Object.freeze(hunks) });
  });
  // `Number(a > b) - Number(a < b)` orders without a conditional branch and
  // the sort is stable, so tuples compose through three stable passes.
  files.sort((a, b) => Number(a.path > b.path) - Number(a.path < b.path));

  const threadsInput = input.threads === undefined ? [] : input.threads;
  if (!Array.isArray(threadsInput)) fail(PLAYGROUND_ERRORS.VIEW, 'review threads are an array');
  const seenThreads = new Set();
  const threads = threadsInput.map((thread) => {
    if (!isPlainObject(thread) || !nonEmpty(thread.id)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a review thread carries a non-empty id');
    }
    if (seenThreads.has(thread.id)) fail(PLAYGROUND_ERRORS.VIEW, 'review thread ids are unique', { id: thread.id });
    seenThreads.add(thread.id);
    const threadStatus = thread.status === undefined ? 'open' : thread.status;
    if (!REVIEW_THREAD_STATUSES.includes(threadStatus)) {
      fail(PLAYGROUND_ERRORS.VIEW, `unknown thread status ${String(threadStatus)}`, {
        statuses: [...REVIEW_THREAD_STATUSES],
      });
    }
    const anchor = thread.anchor;
    if (!isPlainObject(anchor) || !nonEmpty(anchor.file)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a thread anchor carries a non-empty file', { id: thread.id });
    }
    if (!Number.isInteger(anchor.line) || anchor.line < 1) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a thread anchor carries a line >= 1', { id: thread.id });
    }
    if (!nonEmpty(anchor.quote)) fail(PLAYGROUND_ERRORS.VIEW, 'a thread anchor carries a quote', { id: thread.id });
    const repliesInput = thread.replies === undefined ? [] : thread.replies;
    if (!Array.isArray(repliesInput)) fail(PLAYGROUND_ERRORS.VIEW, 'thread replies are an array', { id: thread.id });
    const replies = repliesInput.map((reply) => {
      if (!isPlainObject(reply) || !nonEmpty(reply.body)) {
        fail(PLAYGROUND_ERRORS.VIEW, 'a reply carries a non-empty body', { id: thread.id });
      }
      if (reply.author !== undefined && reply.author !== null && typeof reply.author !== 'string') {
        fail(PLAYGROUND_ERRORS.VIEW, 'a reply author is a string or null', { id: thread.id });
      }
      return Object.freeze({ author: typeof reply.author === 'string' ? reply.author : null, body: reply.body });
    });
    return Object.freeze({
      id: thread.id,
      status: threadStatus,
      anchor: Object.freeze({ file: anchor.file, line: anchor.line, quote: anchor.quote }),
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
    if (!Number.isInteger(input.openCount) || input.openCount < 0 || input.openCount !== openCount) {
      fail(PLAYGROUND_ERRORS.VIEW, 'review openCount is a non-negative integer equal to the open threads');
    }
  }

  return Object.freeze({
    reviewId: input.reviewId,
    revision: input.revision,
    digest: input.digest,
    status,
    agentAlive,
    openCount,
    files: Object.freeze(files),
    threads: Object.freeze(threads),
  });
}

/** An inline new-thread composer names a file, a new-line anchor and its draft. */
function validateComposer(composer) {
  if (!isPlainObject(composer)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a review composer is an object with file, line and draft');
  }
  if (!nonEmpty(composer.file)) fail(PLAYGROUND_ERRORS.VIEW, 'a review composer carries a file');
  if (!Number.isInteger(composer.line) || composer.line < 1) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a review composer carries an integer line >= 1');
  }
  if (typeof composer.draft !== 'string') fail(PLAYGROUND_ERRORS.VIEW, 'a review composer draft is a string');
}

/** Derive the three-pane layout: file navigation, diff rows, sorted threads. */
export function buildReviewLayout(review, options = {}) {
  if (!isPlainObject(options)) fail(PLAYGROUND_ERRORS.VIEW, 'review layout options are an object');
  const { activeFile = null, draft = '', replies = {}, composer: composerInput = null, pending: pendingInput = [] } = options;
  if (activeFile !== null && !nonEmpty(activeFile)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'activeFile is a non-empty string or null');
  }
  if (typeof draft !== 'string') fail(PLAYGROUND_ERRORS.VIEW, 'a review draft is a string');
  if (!isPlainObject(replies)) fail(PLAYGROUND_ERRORS.VIEW, 'review reply drafts are an object');
  for (const [threadId, value] of Object.entries(replies)) {
    if (typeof value !== 'string') {
      fail(PLAYGROUND_ERRORS.VIEW, 'a review reply draft is a string', { threadId });
    }
  }
  if (composerInput !== null) validateComposer(composerInput);
  const composer = composerInput === null
    ? null
    : Object.freeze({ file: composerInput.file, line: composerInput.line, draft: composerInput.draft });
  const pending = pendingBatch(pendingInput);
  const normalized = normalizeReview(review);

  const counts = { open: 0, closed: 0, orphaned: 0 };
  for (const thread of normalized.threads) counts[thread.status] += 1;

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

  const hasActive = activeFile !== null && fileStats.some((file) => file.path === activeFile);
  const activePath = hasActive ? activeFile : (fileStats.length > 0 ? fileStats[0].path : null);
  const files = fileStats.map((file) => Object.freeze({ ...file, active: file.path === activePath }));

  const rows = [];
  const activeDoc = normalized.files.find((file) => file.path === activePath) ?? null;
  if (activeDoc) {
    const threadsByLine = new Map();
    for (const thread of normalized.threads) {
      if (thread.anchor.file !== activePath) continue;
      if (!threadsByLine.has(thread.anchor.line)) threadsByLine.set(thread.anchor.line, []);
      threadsByLine.get(thread.anchor.line).push(thread.id);
    }
    activeDoc.hunks.forEach((hunk, hunkIndex) => {
      let oldLine = hunk.oldStart;
      let newLine = hunk.newStart;
      hunk.lines.forEach((line, lineIndex) => {
        let oldAt = oldLine;
        let newAt = newLine;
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

  const threads = normalized.threads.map((thread) => Object.freeze({
    id: thread.id,
    file: thread.anchor.file,
    line: thread.anchor.line,
    quote: thread.anchor.quote,
    status: thread.status,
    replies: thread.replies,
    replyCount: thread.replies.length,
    resolvedBy: thread.resolvedBy,
    replyDraft: Object.prototype.hasOwnProperty.call(replies, thread.id) ? replies[thread.id] : '',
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
      files: fileStats.length,
      threads: normalized.threads.length,
      open: counts.open,
      closed: counts.closed,
      orphaned: counts.orphaned,
    }),
    draft,
    composer,
    pending,
  });
}

function assertLayout(layout) {
  if (!isPlainObject(layout)) fail(PLAYGROUND_ERRORS.VIEW, 'a review layout is an object');
  if (!nonEmpty(layout.reviewId)) fail(PLAYGROUND_ERRORS.VIEW, 'a review layout carries a reviewId');
  if (!Array.isArray(layout.files) || !Array.isArray(layout.rows) || !Array.isArray(layout.threads)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a review layout carries files, rows and threads');
  }
  if (typeof layout.draft !== 'string') fail(PLAYGROUND_ERRORS.VIEW, 'a review layout carries a draft string');
  if (typeof layout.agentAlive !== 'boolean') fail(PLAYGROUND_ERRORS.VIEW, 'a review layout carries agentAlive');
  if (!Number.isInteger(layout.openCount) || layout.openCount < 0) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a review layout carries an openCount >= 0');
  }
  if (layout.activeFile !== null && !nonEmpty(layout.activeFile)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a review layout activeFile is a non-empty string or null');
  }
  if (!REVIEW_STATUSES.includes(layout.status)) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a review layout carries a known status');
  }
  for (const thread of layout.threads) {
    if (!isPlainObject(thread) || typeof thread.replyDraft !== 'string') {
      fail(PLAYGROUND_ERRORS.VIEW, 'a review layout thread carries a replyDraft string');
    }
  }
  if (layout.composer !== undefined && layout.composer !== null) validateComposer(layout.composer);
  if (!Array.isArray(layout.pending)) fail(PLAYGROUND_ERRORS.VIEW, 'a review layout carries pending comments');
  const pendingSeen = new Set();
  for (const item of layout.pending) {
    if (!validPendingItem(item)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a review layout pending comment carries file, line and body');
    }
    const anchor = pendingAnchor(item);
    if (pendingSeen.has(anchor)) fail(PLAYGROUND_ERRORS.VIEW, 'a review layout pending comment anchors are unique');
    pendingSeen.add(anchor);
  }
}

function pendingAddAttrs(draft, agentAlive) {
  const attrs = { type: 'button', 'data-review-pending-add': '' };
  if (!agentAlive || draft.trim().length === 0) attrs.disabled = '';
  return attrs;
}

/** Render the three-pane review surface as a data-only render tree. */
export function buildReviewTree(layout, labels = {}) {
  if (!isPlainObject(labels)) fail(PLAYGROUND_ERRORS.VIEW, 'a label catalog is an object');
  assertLayout(layout);
  const label = (key) => labelOf(labels, key);

  const fileItems = layout.files.map((file) => {
    const attrs = { type: 'button', 'data-review-file': file.path };
    if (file.active) attrs['aria-current'] = 'true';
    return element('li', {}, [element('button', attrs, [
      element('span', {}, [text(file.path)]),
      text(' '),
      element('span', {}, [text(`+${file.additions} -${file.deletions}`)]),
    ])]);
  });
  const navChildren = [element('h2', {}, [text(label('review.nav'))])];
  if (layout.files.length === 0) navChildren.push(element('p', {}, [text(label('review.noFiles'))]));
  else navChildren.push(element('ul', {}, fileItems));

  const active = layout.files.find((file) => file.active) ?? null;
  const mainChildren = [element('h2', {}, [text(active === null ? label('review.noFile') : active.path)])];
  if (layout.rows.length > 0) {
    const headerCells = ['review.column.old', 'review.column.new', 'review.column.line', 'review.column.comment']
      .map((key) => element('th', { scope: 'col' }, [text(label(key))]));
    const bodyRows = [];
    for (const row of layout.rows) {
      const commentChildren = [];
      if (row.commentable) {
        const commentAttrs = {
          type: 'button',
          'data-review-comment': String(row.newLine),
          'data-review-comment-file': layout.activeFile,
          'aria-label': `${label('review.comment')} ${layout.activeFile}:${row.newLine}`,
        };
        if (!layout.agentAlive) commentAttrs.disabled = '';
        commentChildren.push(element('button', commentAttrs, [text(label('review.column.comment'))]));
      }
      bodyRows.push(element('tr', {}, [
        element('td', {}, [text(row.oldLine === null ? '' : String(row.oldLine))]),
        element('td', {}, [text(row.newLine === null ? '' : String(row.newLine))]),
        element('td', {}, [text(`${row.marker}${row.content}`)]),
        element('td', {}, commentChildren),
      ]));
      const composer = layout.composer ?? null;
      if (composer !== null && composer.file === layout.activeFile && composer.line === row.newLine) {
        const threadSendAttrs = { type: 'button', 'data-review-thread-send': '' };
        if (!layout.agentAlive || composer.draft.trim().length === 0) threadSendAttrs.disabled = '';
        bodyRows.push(element('tr', { 'data-review-composer': `${composer.file}:${composer.line}` }, [
          element('td', { colspan: '4' }, [
            element('textarea', {
              'data-review-thread-draft': '',
              'aria-label': `${label('review.thread.comment')} ${composer.file}:${composer.line}`,
            }, [text(composer.draft)]),
            element('button', threadSendAttrs, [text(label('review.thread.send'))]),
            element('button', pendingAddAttrs(composer.draft, layout.agentAlive), [
              text(label('review.pending.add')),
            ]),
            element('button', { type: 'button', 'data-review-thread-cancel': '' }, [
              text(label('review.thread.cancel')),
            ]),
          ]),
        ]));
      }
    }
    mainChildren.push(element('table', {}, [
      element('thead', {}, [element('tr', {}, headerCells)]),
      element('tbody', {}, bodyRows),
    ]));
  } else {
    mainChildren.push(element('p', {}, [text(label('review.noChanges'))]));
  }

  const asideChildren = [
    element('h2', {}, [text(label('review.threads'))]),
    element('p', {}, [
      element('span', {}, [text(label('review.openCount'))]),
      text(': '),
      element('span', { 'data-review-open-count': String(layout.openCount) }, [text(String(layout.openCount))]),
    ]),
    element('p', {}, [
      element('span', {}, [text(label('review.status'))]),
      text(': '),
      element('span', { 'data-review-status': layout.status }, [text(label(`review.status.${layout.status}`))]),
    ]),
    element('div', { role: 'group', 'aria-label': label('review.decisions') }, REVIEW_DECISIONS.map((decision) => {
      const attrs = { type: 'button', 'data-review-decide': decision };
      if (!layout.agentAlive || layout.status !== 'open') attrs.disabled = '';
      return element('button', attrs, [text(label(`review.decide.${decision}`))]);
    })),
  ];
  if (!layout.agentAlive) {
    asideChildren.push(element('p', { role: 'note' }, [text(label('review.agentGone'))]));
  }
  const sendDisabled = !layout.agentAlive || layout.draft.trim().length === 0;
  const sendAttrs = { type: 'button', 'data-review-send': '' };
  if (sendDisabled) sendAttrs.disabled = '';
  asideChildren.push(element('div', {}, [
    element('textarea', { 'data-review-draft': '', 'aria-label': label('review.draft') }, [text(layout.draft)]),
    element('button', sendAttrs, [text(label('review.send'))]),
  ]));
  const pending = layout.pending;
  const pendingChildren = [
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
  const pendingSubmitAttrs = { type: 'button', 'data-review-pending-submit': '' };
  if (!layout.agentAlive || pending.length === 0) pendingSubmitAttrs.disabled = '';
  pendingChildren.push(element('button', pendingSubmitAttrs, [text(label('review.pending.submit'))]));
  asideChildren.push(element('section', {
    'data-review-pending': '',
    role: 'region',
    'aria-label': label('review.pending'),
  }, pendingChildren));
  if (layout.threads.length === 0) {
    asideChildren.push(element('p', {}, [text(label('review.noThreads'))]));
  } else {
    asideChildren.push(element('ol', {}, layout.threads.map((thread) => {
      const children = [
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
        const replyAttrs = { type: 'button', 'data-review-reply-send': thread.id };
        if (!layout.agentAlive || thread.replyDraft.trim().length === 0) replyAttrs.disabled = '';
        const resolveAttrs = { type: 'button', 'data-review-resolve': thread.id };
        if (!layout.agentAlive) resolveAttrs.disabled = '';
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

  return element('div', { 'data-review-panel': layout.reviewId }, [
    element('nav', { 'aria-label': label('review.nav') }, navChildren),
    // The review panel lives inside the shell's main landmark, so its document
    // pane is a named section (a region landmark), never a nested main.
    element('section', { 'aria-label': label('review.document') }, mainChildren),
    element('aside', { 'aria-label': label('review.threads') }, asideChildren),
  ]);
}

/** The storage key of a draft: review id, revision and digest, escaped. */
function checkRef(ref, what) {
  if (!isPlainObject(ref)) fail(PLAYGROUND_ERRORS.VIEW, `a ${what} reference is an object`);
  if (!nonEmpty(ref.reviewId)) fail(PLAYGROUND_ERRORS.VIEW, `a ${what} reference needs a reviewId`);
  if (!validRevision(ref.revision)) {
    fail(PLAYGROUND_ERRORS.VIEW, `a ${what} revision is a non-empty string or a non-negative integer`);
  }
  if (!nonEmpty(ref.digest)) fail(PLAYGROUND_ERRORS.VIEW, `a ${what} reference needs a digest`);
}

export function draftKey(ref) {
  checkRef(ref, 'draft');
  return `${DRAFT_PREFIX}:${encodeURIComponent(ref.reviewId)}:${encodeURIComponent(String(ref.revision))}:${encodeURIComponent(ref.digest)}`;
}

export function replyDraftKey(ref, threadId) {
  checkRef(ref, 'reply draft');
  if (!nonEmpty(threadId)) fail(PLAYGROUND_ERRORS.VIEW, 'a reply draft needs a threadId');
  return `${REPLY_DRAFT_PREFIX}:${encodeURIComponent(ref.reviewId)}:${encodeURIComponent(String(ref.revision))}:${encodeURIComponent(ref.digest)}:${encodeURIComponent(threadId)}`;
}

export function threadDraftKey(ref, file, line) {
  checkRef(ref, 'thread draft');
  if (!nonEmpty(file)) fail(PLAYGROUND_ERRORS.VIEW, 'a thread draft needs a file');
  if (!Number.isInteger(line) || line < 1) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a thread draft line is an integer >= 1');
  }
  return `${THREAD_DRAFT_PREFIX}:${encodeURIComponent(ref.reviewId)}:${encodeURIComponent(String(ref.revision))}:${encodeURIComponent(ref.digest)}:${encodeURIComponent(file)}:${encodeURIComponent(String(line))}`;
}

export function pendingDraftKey(ref) {
  checkRef(ref, 'pending draft');
  return `${PENDING_DRAFT_PREFIX}:${encodeURIComponent(ref.reviewId)}:${encodeURIComponent(String(ref.revision))}:${encodeURIComponent(ref.digest)}`;
}

/** A draft store over an injected synchronous storage (getItem/setItem/removeItem). */
export function createReviewDrafts(options = {}) {
  if (!isPlainObject(options)) fail(PLAYGROUND_ERRORS.VIEW, 'draft store options are an object');
  const { storage } = options;
  if (!isPlainObject(storage)) fail(PLAYGROUND_ERRORS.VIEW, 'a draft storage is an object');
  const missing = ['getItem', 'setItem', 'removeItem'].filter((name) => typeof storage[name] !== 'function');
  if (missing.length > 0) {
    fail(PLAYGROUND_ERRORS.VIEW, 'a draft storage exposes getItem, setItem and removeItem', { missing });
  }

  function read(key, matches) {
    let raw;
    try {
      raw = storage.getItem(key);
    } catch {
      return null;
    }
    if (typeof raw !== 'string') return null;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!isPlainObject(parsed) || parsed.version !== DRAFT_VERSION || typeof parsed.draft !== 'string') return null;
    return matches(parsed) ? parsed.draft : null;
  }

  function write(key, fields, draft) {
    if (typeof draft !== 'string') fail(PLAYGROUND_ERRORS.VIEW, 'a draft is a string');
    if (draft.length > REVIEW_DRAFT_MAX) {
      fail(PLAYGROUND_ERRORS.VIEW, `a draft is at most ${REVIEW_DRAFT_MAX} characters`);
    }
    const value = JSON.stringify({ version: DRAFT_VERSION, ...fields, draft });
    try {
      storage.setItem(key, value);
    } catch {
      fail(PLAYGROUND_ERRORS.VIEW, 'draft storage refused the write');
    }
  }

  function remove(key) {
    try {
      storage.removeItem(key);
    } catch {
      fail(PLAYGROUND_ERRORS.VIEW, 'draft storage refused the delete');
    }
  }

  function refFields(ref) {
    return { reviewId: ref.reviewId, revision: ref.revision, digest: ref.digest };
  }

  function load(ref) {
    const key = draftKey(ref);
    const fields = refFields(ref);
    return read(key, (parsed) => parsed.reviewId === fields.reviewId
      && parsed.revision === fields.revision
      && parsed.digest === fields.digest);
  }

  function save(input) {
    if (!isPlainObject(input)) fail(PLAYGROUND_ERRORS.VIEW, 'a draft write is an object');
    const key = draftKey(input);
    write(key, refFields(input), input.draft);
  }

  function discard(ref) {
    remove(draftKey(ref));
  }

  function loadReply(ref, threadId) {
    const key = replyDraftKey(ref, threadId);
    const fields = refFields(ref);
    return read(key, (parsed) => parsed.reviewId === fields.reviewId
      && parsed.revision === fields.revision
      && parsed.digest === fields.digest
      && parsed.threadId === threadId);
  }

  function saveReply(input) {
    if (!isPlainObject(input)) fail(PLAYGROUND_ERRORS.VIEW, 'a reply draft write is an object');
    const key = replyDraftKey(input, input.threadId);
    write(key, { ...refFields(input), threadId: input.threadId }, input.draft);
  }

  function discardReply(ref, threadId) {
    remove(replyDraftKey(ref, threadId));
  }

  function loadThread(ref, file, line) {
    const key = threadDraftKey(ref, file, line);
    const fields = refFields(ref);
    return read(key, (parsed) => parsed.reviewId === fields.reviewId
      && parsed.revision === fields.revision
      && parsed.digest === fields.digest
      && parsed.file === file
      && parsed.line === line);
  }

  function saveThread(input) {
    if (!isPlainObject(input)) fail(PLAYGROUND_ERRORS.VIEW, 'a thread draft write is an object');
    const key = threadDraftKey(input, input.file, input.line);
    write(key, { ...refFields(input), file: input.file, line: input.line }, input.draft);
  }

  function discardThread(ref, file, line) {
    remove(threadDraftKey(ref, file, line));
  }

  function loadPending(ref) {
    const key = pendingDraftKey(ref);
    const fields = refFields(ref);
    let raw;
    try {
      raw = storage.getItem(key);
    } catch {
      return EMPTY_PENDING;
    }
    if (typeof raw !== 'string') return EMPTY_PENDING;
    let parsed;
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

  function savePending(input) {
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
      storage.setItem(key, value);
    } catch {
      fail(PLAYGROUND_ERRORS.VIEW, 'pending review storage refused the write');
    }
  }

  function discardPending(ref) {
    remove(pendingDraftKey(ref));
  }

  return Object.freeze({
    save, load, discard, saveReply, loadReply, discardReply, saveThread, loadThread, discardThread,
    loadPending, savePending, discardPending,
  });
}
