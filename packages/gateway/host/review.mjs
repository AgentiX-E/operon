// The example host's review board: applies permitted review actions to a
// review document and returns a frozen snapshot.
//
// This is host wiring, not part of the gateway package export surface. The
// gateway carries a permitted action reference across the boundary; the host
// decides what an action means for its review state and projects the new
// document, so a decision advances the review instead of only being recorded.
// Thread anchors are new-line numbers in the file's hunks, the same numbering
// the client diff table uses.

import { REVIEW_DECISIONS } from '@agentix-e/operon-specs';
import { HOST_ERRORS, fail } from './errors.mjs';

export const REVIEW_BOARD_STATUSES = Object.freeze(['open', 'changes-requested', 'approved', 'rejected']);
export const REVIEW_BOARD_PENDING_MAX = 64;
const THREAD_STATUSES = Object.freeze(['open', 'closed', 'orphaned']);
const FILE_STATUSES = Object.freeze(['added', 'modified', 'deleted', 'renamed']);
const LINE_KINDS = Object.freeze(['context', 'add', 'delete']);
const DECISION_STATUS = Object.freeze({ approve: 'approved', 'request-changes': 'changes-requested', comment: 'open' });

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
const validRevision = (v) => nonEmpty(v) || (Number.isInteger(v) && v >= 0);

function normalizeFiles(input) {
  if (!Array.isArray(input)) fail(HOST_ERRORS.INPUT, 'review files are an array');
  const seen = new Set();
  const files = [];
  for (const file of input) {
    if (!isPlainObject(file) || !nonEmpty(file.path)) {
      fail(HOST_ERRORS.INPUT, 'a review file carries a non-empty path');
    }
    if (seen.has(file.path)) fail(HOST_ERRORS.INPUT, 'review file paths are unique', { path: file.path });
    seen.add(file.path);
    const status = file.status === undefined ? 'modified' : file.status;
    if (!FILE_STATUSES.includes(status)) fail(HOST_ERRORS.INPUT, 'unknown review file status', { status });
    const hunks = file.hunks === undefined ? [] : file.hunks;
    if (!Array.isArray(hunks)) fail(HOST_ERRORS.INPUT, 'review hunks are an array', { path: file.path });
    const cleanHunks = hunks.map((hunk) => {
      if (!isPlainObject(hunk) || !Number.isInteger(hunk.oldStart) || hunk.oldStart < 0
        || !Number.isInteger(hunk.newStart) || hunk.newStart < 0) {
        fail(HOST_ERRORS.INPUT, 'a review hunk carries non-negative integer starts', { path: file.path });
      }
      if (!Array.isArray(hunk.lines)) fail(HOST_ERRORS.INPUT, 'a review hunk carries lines', { path: file.path });
      const lines = hunk.lines.map((line) => {
        if (!isPlainObject(line) || !LINE_KINDS.includes(line.kind) || typeof line.content !== 'string') {
          fail(HOST_ERRORS.INPUT, 'a review line carries a kind and string content', { path: file.path });
        }
        return { kind: line.kind, content: line.content };
      });
      return { oldStart: hunk.oldStart, newStart: hunk.newStart, lines };
    });
    files.push({ path: file.path, status, hunks: cleanHunks });
  }
  return files;
}

function normalizeThreads(input) {
  if (!Array.isArray(input)) fail(HOST_ERRORS.INPUT, 'review threads are an array');
  const seen = new Set();
  const threads = [];
  for (const thread of input) {
    if (!isPlainObject(thread) || !nonEmpty(thread.id)) {
      fail(HOST_ERRORS.INPUT, 'a review thread carries a non-empty id');
    }
    if (seen.has(thread.id)) fail(HOST_ERRORS.INPUT, 'review thread ids are unique', { id: thread.id });
    seen.add(thread.id);
    const status = thread.status === undefined ? 'open' : thread.status;
    if (!THREAD_STATUSES.includes(status)) fail(HOST_ERRORS.INPUT, 'unknown review thread status', { status });
    const anchor = thread.anchor;
    if (!isPlainObject(anchor) || !nonEmpty(anchor.file) || !Number.isInteger(anchor.line) || anchor.line < 1
      || !nonEmpty(anchor.quote)) {
      fail(HOST_ERRORS.INPUT, 'a review thread anchor carries file, line and quote', { id: thread.id });
    }
    const repliesInput = thread.replies === undefined ? [] : thread.replies;
    if (!Array.isArray(repliesInput)) fail(HOST_ERRORS.INPUT, 'thread replies are an array', { id: thread.id });
    const replies = repliesInput.map((reply) => {
      if (!isPlainObject(reply) || !nonEmpty(reply.body)) {
        fail(HOST_ERRORS.INPUT, 'a reply carries a non-empty body', { id: thread.id });
      }
      if (reply.author !== undefined && reply.author !== null && typeof reply.author !== 'string') {
        fail(HOST_ERRORS.INPUT, 'a reply author is a string or null', { id: thread.id });
      }
      return { author: typeof reply.author === 'string' ? reply.author : null, body: reply.body };
    });
    threads.push({
      id: thread.id,
      status,
      anchor: { file: anchor.file, line: anchor.line, quote: anchor.quote },
      replies,
      resolvedBy: typeof thread.resolvedBy === 'string' ? thread.resolvedBy : null,
    });
  }
  return threads;
}

function normalizeDocument(input) {
  if (!isPlainObject(input)) fail(HOST_ERRORS.INPUT, 'a review board needs a review document');
  if (!nonEmpty(input.reviewId)) fail(HOST_ERRORS.INPUT, 'a review needs a non-empty reviewId');
  if (!validRevision(input.revision)) fail(HOST_ERRORS.INPUT, 'a review revision is a string or non-negative integer');
  if (!nonEmpty(input.digest)) fail(HOST_ERRORS.INPUT, 'a review needs a non-empty digest');
  const status = input.status === undefined ? 'open' : input.status;
  if (!REVIEW_BOARD_STATUSES.includes(status)) fail(HOST_ERRORS.INPUT, 'unknown review status', { status });
  const agentAlive = input.agentAlive === undefined ? true : input.agentAlive;
  if (typeof agentAlive !== 'boolean') fail(HOST_ERRORS.INPUT, 'agentAlive is a boolean');
  return {
    reviewId: input.reviewId,
    revision: input.revision,
    digest: input.digest,
    status,
    agentAlive,
    openCount: 0,
    files: normalizeFiles(input.files === undefined ? [] : input.files),
    threads: normalizeThreads(input.threads === undefined ? [] : input.threads),
  };
}

function quoteAt(files, file, line) {
  const found = files.find((item) => item.path === file);
  if (!found) fail(HOST_ERRORS.REVIEW, 'the review has no such file', { file });
  for (const hunk of found.hunks) {
    let newLine = hunk.newStart;
    for (const entry of hunk.lines) {
      if (entry.kind === 'delete') continue;
      if (newLine === line) return entry.content;
      newLine += 1;
    }
  }
  fail(HOST_ERRORS.REVIEW, 'the review has no commentable line at that anchor', { file, line });
}

function threadSpec(args, files) {
  if (!nonEmpty(args.file)) fail(HOST_ERRORS.REVIEW, 'a thread action needs a file');
  if (!Number.isInteger(args.line) || args.line < 1) fail(HOST_ERRORS.REVIEW, 'a thread action needs a line >= 1');
  if (typeof args.body !== 'string' || args.body.trim().length === 0) {
    fail(HOST_ERRORS.REVIEW, 'a thread action needs a non-blank body');
  }
  return { file: args.file, line: args.line, quote: quoteAt(files, args.file, args.line), body: args.body };
}

function nextThreadId(threads) {
  const used = new Set(threads.map((thread) => thread.id));
  let n = threads.length + 1;
  while (used.has(`th-${n}`)) n += 1;
  return `th-${n}`;
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function reviewContext(args, state) {
  if (args.reviewId !== state.reviewId || args.revision !== state.revision || args.digest !== state.digest) {
    fail(HOST_ERRORS.REVIEW, 'the action names a stale review snapshot', {
      reviewId: args.reviewId ?? null,
      revision: args.revision ?? null,
      digest: args.digest ?? null,
    });
  }
}

/**
 * Build a review board over a normalized review document. Every apply either
 * mutates the whole action or nothing and returns a fresh frozen snapshot.
 */
export function createReviewBoard({ review } = {}) {
  const state = normalizeDocument(review);

  function addThread(threads, spec, actor) {
    threads.push({
      id: nextThreadId(threads),
      status: 'open',
      anchor: { file: spec.file, line: spec.line, quote: spec.quote },
      replies: [{ author: actor, body: spec.body }],
      resolvedBy: null,
    });
  }

  function apply(input) {
    if (!isPlainObject(input)) fail(HOST_ERRORS.INPUT, 'a review board action is an object');
    const { actionId, args, actor = null } = input;
    if (!nonEmpty(actionId)) fail(HOST_ERRORS.INPUT, 'a review board action needs an actionId');
    if (!isPlainObject(args)) fail(HOST_ERRORS.INPUT, 'a review board action needs args');
    if (actor !== null && typeof actor !== 'string') fail(HOST_ERRORS.INPUT, 'a review board actor is a string or null');
    reviewContext(args, state);

    if (actionId === 'review.thread') {
      addThread(state.threads, threadSpec(args, state.files), actor);
    } else if (actionId === 'review.pending') {
      if (!Array.isArray(args.threads) || args.threads.length === 0) {
        fail(HOST_ERRORS.REVIEW, 'a pending review action needs a non-empty threads array');
      }
      if (args.threads.length > REVIEW_BOARD_PENDING_MAX) {
        fail(HOST_ERRORS.REVIEW, `a pending review action holds at most ${REVIEW_BOARD_PENDING_MAX} comments`);
      }
      const specs = [];
      const seen = new Set();
      for (const item of args.threads) {
        const spec = threadSpec(item, state.files);
        const anchor = `${spec.file}\u0000${spec.line}`;
        if (seen.has(anchor)) fail(HOST_ERRORS.REVIEW, 'pending review anchors are unique', { file: spec.file, line: spec.line });
        seen.add(anchor);
        specs.push(spec);
      }
      for (const spec of specs) addThread(state.threads, spec, actor);
    } else if (actionId === 'review.reply') {
      if (!nonEmpty(args.threadId)) fail(HOST_ERRORS.REVIEW, 'a reply action needs a threadId');
      if (typeof args.body !== 'string' || args.body.trim().length === 0) {
        fail(HOST_ERRORS.REVIEW, 'a reply action needs a non-blank body');
      }
      const thread = state.threads.find((item) => item.id === args.threadId);
      if (!thread) fail(HOST_ERRORS.REVIEW, 'the review has no such thread', { threadId: args.threadId });
      if (thread.status !== 'open') fail(HOST_ERRORS.REVIEW, 'only an open thread accepts replies', { threadId: args.threadId });
      thread.replies.push({ author: actor, body: args.body });
    } else if (actionId === 'review.resolve') {
      if (!nonEmpty(args.threadId)) fail(HOST_ERRORS.REVIEW, 'a resolve action needs a threadId');
      const thread = state.threads.find((item) => item.id === args.threadId);
      if (!thread) fail(HOST_ERRORS.REVIEW, 'the review has no such thread', { threadId: args.threadId });
      if (thread.status !== 'open') fail(HOST_ERRORS.REVIEW, 'only an open thread can be resolved', { threadId: args.threadId });
      thread.status = 'closed';
      thread.resolvedBy = actor;
    } else if (actionId === 'review.decide') {
      if (!REVIEW_DECISIONS.includes(args.decision)) {
        fail(HOST_ERRORS.REVIEW, `a decision is one of ${REVIEW_DECISIONS.join('/')}`, { decision: args.decision ?? null });
      }
      if (state.status !== 'open') fail(HOST_ERRORS.REVIEW, 'only an open review accepts a decision', { status: state.status });
      state.status = DECISION_STATUS[args.decision];
    } else {
      fail(HOST_ERRORS.REVIEW, `unsupported review action ${actionId}`, { actionId });
    }

    state.openCount = state.threads.filter((thread) => thread.status === 'open').length;
    return deepFreeze(JSON.parse(JSON.stringify(state)));
  }

  return Object.freeze({
    apply,
    snapshot() {
      state.openCount = state.threads.filter((thread) => thread.status === 'open').length;
      return deepFreeze(JSON.parse(JSON.stringify(state)));
    },
  });
}
