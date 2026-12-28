// The example host's review board: applies permitted review actions to a
// review document and returns a frozen snapshot.
//
// This is host wiring, not part of the gateway package export surface. The
// gateway carries a permitted action reference across the boundary; the host
// decides what an action means for its review state and projects the new
// document, so a decision advances the review instead of only being recorded.
// Thread anchors are new-line numbers in the file's hunks, the same numbering
// the client diff table uses. A skill candidate review has no diff: its
// document is the candidate's ordered steps, so a `steps` option makes line
// N of `skill.steps` name the canonical JSON of step N-1.

import { REVIEW_DECISIONS, SKILL_REVIEW_FILE } from '@agentix-e/operon-specs';
import { gateway as __gateway } from '@agentix-e/operon-runtime';
const { canonical } = __gateway;
import { HOST_ERRORS, fail } from './errors.js';

export const REVIEW_BOARD_STATUSES = Object.freeze(['open', 'changes-requested', 'approved', 'rejected'] as const);
export type ReviewBoardStatus = (typeof REVIEW_BOARD_STATUSES)[number];
export const REVIEW_BOARD_PENDING_MAX = 64;

type ThreadStatus = 'open' | 'closed' | 'orphaned';
type FileStatus = 'added' | 'modified' | 'deleted' | 'renamed';
type LineKind = 'context' | 'add' | 'delete';

const THREAD_STATUSES = Object.freeze(['open', 'closed', 'orphaned'] as const);
const FILE_STATUSES = Object.freeze(['added', 'modified', 'deleted', 'renamed'] as const);
const LINE_KINDS = Object.freeze(['context', 'add', 'delete'] as const);
const DECISION_STATUS = Object.freeze({
  approve: 'approved',
  'request-changes': 'changes-requested',
  comment: 'open',
}) as Readonly<Record<'approve' | 'request-changes' | 'comment', ReviewBoardStatus>>;

export interface ReviewLine {
  kind: LineKind;
  content: string;
}

export interface ReviewHunk {
  oldStart: number;
  newStart: number;
  lines: ReviewLine[];
}

export interface ReviewFile {
  path: string;
  status: FileStatus;
  hunks: ReviewHunk[];
}

export interface ReviewReply {
  author: string | null;
  body: string;
}

export interface ReviewThread {
  id: string;
  status: ThreadStatus;
  anchor: { file: string; line: number; quote: string };
  replies: ReviewReply[];
  resolvedBy: string | null;
}

export interface ReviewDocument {
  reviewId: string;
  revision: string | number;
  digest: string;
  status: ReviewBoardStatus;
  agentAlive: boolean;
  openCount: number;
  files: ReviewFile[];
  threads: ReviewThread[];
}

export interface ThreadSpec {
  file: string;
  line: number;
  quote: string;
  body: string;
}

export interface ReviewBoard {
  apply(input: unknown): ReviewDocument;
  snapshot(): ReviewDocument;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const validRevision = (value: unknown): boolean => nonEmpty(value) || (Number.isInteger(value) && (value as number) >= 0);

function normalizeFiles(input: unknown): ReviewFile[] {
  if (!Array.isArray(input)) fail(HOST_ERRORS.INPUT, 'review files are an array');
  const seen = new Set<string>();
  const files: ReviewFile[] = [];
  for (const item of input as unknown[]) {
    if (!isPlainObject(item) || !nonEmpty(item.path)) {
      fail(HOST_ERRORS.INPUT, 'a review file carries a non-empty path');
    }
    const path = item.path as string;
    if (seen.has(path)) fail(HOST_ERRORS.INPUT, 'review file paths are unique', { path });
    seen.add(path);
    const status = (item.status === undefined ? 'modified' : item.status) as FileStatus;
    if (!(FILE_STATUSES as readonly string[]).includes(status)) fail(HOST_ERRORS.INPUT, 'unknown review file status', { status });
    const hunksInput = item.hunks === undefined ? [] : item.hunks;
    if (!Array.isArray(hunksInput)) fail(HOST_ERRORS.INPUT, 'review hunks are an array', { path });
    const cleanHunks = (hunksInput as unknown[]).map((hunk): ReviewHunk => {
      if (!isPlainObject(hunk) || !Number.isInteger(hunk.oldStart) || (hunk.oldStart as number) < 0
        || !Number.isInteger(hunk.newStart) || (hunk.newStart as number) < 0) {
        fail(HOST_ERRORS.INPUT, 'a review hunk carries non-negative integer starts', { path });
      }
      if (!Array.isArray(hunk.lines)) fail(HOST_ERRORS.INPUT, 'a review hunk carries lines', { path });
      const lines = (hunk.lines as unknown[]).map((line): ReviewLine => {
        if (!isPlainObject(line) || !(LINE_KINDS as readonly string[]).includes(line.kind as string) || typeof line.content !== 'string') {
          fail(HOST_ERRORS.INPUT, 'a review line carries a kind and string content', { path });
        }
        return { kind: line.kind as LineKind, content: line.content as string };
      });
      return { oldStart: hunk.oldStart as number, newStart: hunk.newStart as number, lines };
    });
    files.push({ path, status, hunks: cleanHunks });
  }
  return files;
}

function normalizeThreads(input: unknown): ReviewThread[] {
  if (!Array.isArray(input)) fail(HOST_ERRORS.INPUT, 'review threads are an array');
  const seen = new Set<string>();
  const threads: ReviewThread[] = [];
  for (const item of input as unknown[]) {
    if (!isPlainObject(item) || !nonEmpty(item.id)) {
      fail(HOST_ERRORS.INPUT, 'a review thread carries a non-empty id');
    }
    const id = item.id as string;
    if (seen.has(id)) fail(HOST_ERRORS.INPUT, 'review thread ids are unique', { id });
    seen.add(id);
    const status = (item.status === undefined ? 'open' : item.status) as ThreadStatus;
    if (!(THREAD_STATUSES as readonly string[]).includes(status)) fail(HOST_ERRORS.INPUT, 'unknown review thread status', { status });
    const anchor = item.anchor;
    if (!isPlainObject(anchor) || !nonEmpty(anchor.file) || !Number.isInteger(anchor.line) || (anchor.line as number) < 1
      || !nonEmpty(anchor.quote)) {
      fail(HOST_ERRORS.INPUT, 'a review thread anchor carries file, line and quote', { id });
    }
    const anchorRecord = anchor as Record<string, unknown>;
    const repliesInput = item.replies === undefined ? [] : item.replies;
    if (!Array.isArray(repliesInput)) fail(HOST_ERRORS.INPUT, 'thread replies are an array', { id });
    const replies = (repliesInput as unknown[]).map((reply): ReviewReply => {
      if (!isPlainObject(reply) || !nonEmpty(reply.body)) {
        fail(HOST_ERRORS.INPUT, 'a reply carries a non-empty body', { id });
      }
      if (reply.author !== undefined && reply.author !== null && typeof reply.author !== 'string') {
        fail(HOST_ERRORS.INPUT, 'a reply author is a string or null', { id });
      }
      return { author: typeof reply.author === 'string' ? reply.author : null, body: reply.body as string };
    });
    threads.push({
      id,
      status,
      anchor: { file: anchorRecord.file as string, line: anchorRecord.line as number, quote: anchorRecord.quote as string },
      replies,
      resolvedBy: typeof item.resolvedBy === 'string' ? item.resolvedBy : null,
    });
  }
  return threads;
}

function normalizeDocument(input: unknown): ReviewDocument {
  if (!isPlainObject(input)) fail(HOST_ERRORS.INPUT, 'a review board needs a review document');
  const record = input as Record<string, unknown>;
  if (!nonEmpty(record.reviewId)) fail(HOST_ERRORS.INPUT, 'a review needs a non-empty reviewId');
  if (!validRevision(record.revision)) fail(HOST_ERRORS.INPUT, 'a review revision is a string or non-negative integer');
  if (!nonEmpty(record.digest)) fail(HOST_ERRORS.INPUT, 'a review needs a non-empty digest');
  const status = (record.status === undefined ? 'open' : record.status) as ReviewBoardStatus;
  if (!(REVIEW_BOARD_STATUSES as readonly string[]).includes(status)) fail(HOST_ERRORS.INPUT, 'unknown review status', { status });
  const agentAlive = record.agentAlive === undefined ? true : record.agentAlive;
  if (typeof agentAlive !== 'boolean') fail(HOST_ERRORS.INPUT, 'agentAlive is a boolean');
  return {
    reviewId: record.reviewId as string,
    revision: record.revision as string | number,
    digest: record.digest as string,
    status,
    agentAlive,
    openCount: 0,
    files: normalizeFiles(record.files === undefined ? [] : record.files),
    threads: normalizeThreads(record.threads === undefined ? [] : record.threads),
  };
}

function normalizeSteps(input: unknown): readonly string[] {
  if (input === undefined) return Object.freeze([]);
  if (!Array.isArray(input) || input.length === 0) {
    fail(HOST_ERRORS.INPUT, 'skill review steps are a non-empty array');
  }
  return Object.freeze((input as unknown[]).map((step) => {
    if (!isPlainObject(step)) fail(HOST_ERRORS.INPUT, 'a skill review step is an object');
    return canonical(step);
  }));
}

function quoteAt(files: ReviewFile[], file: string, line: number, stepLines: readonly string[]): string {
  const found = files.find((item) => item.path === file);
  if (!found) {
    const quoted = file === SKILL_REVIEW_FILE ? stepLines[line - 1] : undefined;
    if (quoted !== undefined) return quoted;
    return fail(HOST_ERRORS.REVIEW, 'the review has no such file', { file });
  }
  for (const hunk of found.hunks) {
    let newLine = hunk.newStart;
    for (const entry of hunk.lines) {
      if (entry.kind === 'delete') continue;
      if (newLine === line) return entry.content;
      newLine += 1;
    }
  }
  return fail(HOST_ERRORS.REVIEW, 'the review has no commentable line at that anchor', { file, line });
}

function threadSpec(args: Record<string, unknown>, files: ReviewFile[], stepLines: readonly string[]): ThreadSpec {
  if (!nonEmpty(args.file)) fail(HOST_ERRORS.REVIEW, 'a thread action needs a file');
  if (!Number.isInteger(args.line) || (args.line as number) < 1) fail(HOST_ERRORS.REVIEW, 'a thread action needs a line >= 1');
  if (typeof args.body !== 'string' || args.body.trim().length === 0) {
    fail(HOST_ERRORS.REVIEW, 'a thread action needs a non-blank body');
  }
  return {
    file: args.file as string,
    line: args.line as number,
    quote: quoteAt(files, args.file as string, args.line as number, stepLines),
    body: args.body as string,
  };
}

function nextThreadId(threads: ReviewThread[]): string {
  const used = new Set(threads.map((thread) => thread.id));
  let n = threads.length + 1;
  while (used.has(`th-${n}`)) n += 1;
  return `th-${n}`;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) deepFreeze(record[key]);
    Object.freeze(value);
  }
  return value;
}

function reviewContext(args: Record<string, unknown>, state: ReviewDocument): void {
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
export function createReviewBoard(input: { review?: unknown; steps?: unknown } = {}): ReviewBoard {
  const state = normalizeDocument(input.review);
  const stepLines = normalizeSteps(input.steps);

  function addThread(threads: ReviewThread[], spec: ThreadSpec, actor: string | null): void {
    threads.push({
      id: nextThreadId(threads),
      status: 'open',
      anchor: { file: spec.file, line: spec.line, quote: spec.quote },
      replies: [{ author: actor, body: spec.body }],
      resolvedBy: null,
    });
  }

  function apply(inputAction: unknown): ReviewDocument {
    if (!isPlainObject(inputAction)) fail(HOST_ERRORS.INPUT, 'a review board action is an object');
    const record = inputAction as Record<string, unknown>;
    const { actionId, args, actor = null } = record;
    if (!nonEmpty(actionId)) fail(HOST_ERRORS.INPUT, 'a review board action needs an actionId');
    if (!isPlainObject(args)) fail(HOST_ERRORS.INPUT, 'a review board action needs args');
    if (actor !== null && typeof actor !== 'string') fail(HOST_ERRORS.INPUT, 'a review board actor is a string or null');
    const argsRecord = args as Record<string, unknown>;
    reviewContext(argsRecord, state);
    const action = actionId as string;
    const actorName = actor as string | null;

    if (action === 'review.thread') {
      addThread(state.threads, threadSpec(argsRecord, state.files, stepLines), actorName);
    } else if (action === 'review.pending') {
      const threadInputs = argsRecord.threads;
      if (!Array.isArray(threadInputs) || threadInputs.length === 0) {
        fail(HOST_ERRORS.REVIEW, 'a pending review action needs a non-empty threads array');
      }
      if (threadInputs.length > REVIEW_BOARD_PENDING_MAX) {
        fail(HOST_ERRORS.REVIEW, `a pending review action holds at most ${REVIEW_BOARD_PENDING_MAX} comments`);
      }
      const specs: ThreadSpec[] = [];
      const seen = new Set<string>();
      for (const item of threadInputs as unknown[]) {
        const spec = threadSpec(item as Record<string, unknown>, state.files, stepLines);
        const anchor = `${spec.file}\u0000${spec.line}`;
        if (seen.has(anchor)) fail(HOST_ERRORS.REVIEW, 'pending review anchors are unique', { file: spec.file, line: spec.line });
        seen.add(anchor);
        specs.push(spec);
      }
      for (const spec of specs) addThread(state.threads, spec, actorName);
    } else if (action === 'review.reply') {
      if (!nonEmpty(argsRecord.threadId)) fail(HOST_ERRORS.REVIEW, 'a reply action needs a threadId');
      if (typeof argsRecord.body !== 'string' || argsRecord.body.trim().length === 0) {
        fail(HOST_ERRORS.REVIEW, 'a reply action needs a non-blank body');
      }
      const threadId = argsRecord.threadId as string;
      const thread = state.threads.find((item) => item.id === threadId);
      if (!thread) return fail(HOST_ERRORS.REVIEW, 'the review has no such thread', { threadId });
      if (thread.status !== 'open') fail(HOST_ERRORS.REVIEW, 'only an open thread accepts replies', { threadId });
      thread.replies.push({ author: actorName, body: argsRecord.body as string });
    } else if (action === 'review.resolve') {
      if (!nonEmpty(argsRecord.threadId)) fail(HOST_ERRORS.REVIEW, 'a resolve action needs a threadId');
      const threadId = argsRecord.threadId as string;
      const thread = state.threads.find((item) => item.id === threadId);
      if (!thread) return fail(HOST_ERRORS.REVIEW, 'the review has no such thread', { threadId });
      if (thread.status !== 'open') fail(HOST_ERRORS.REVIEW, 'only an open thread can be resolved', { threadId });
      thread.status = 'closed';
      thread.resolvedBy = actorName;
    } else if (action === 'review.decide') {
      const decision = argsRecord.decision;
      if (!(REVIEW_DECISIONS as readonly unknown[]).includes(decision)) {
        fail(HOST_ERRORS.REVIEW, `a decision is one of ${REVIEW_DECISIONS.join('/')}`, { decision: argsRecord.decision ?? null });
      }
      if (state.status !== 'open') fail(HOST_ERRORS.REVIEW, 'only an open review accepts a decision', { status: state.status });
      state.status = DECISION_STATUS[decision as keyof typeof DECISION_STATUS];
    } else {
      fail(HOST_ERRORS.REVIEW, `unsupported review action ${action}`, { actionId: action });
    }

    state.openCount = state.threads.filter((thread) => thread.status === 'open').length;
    return deepFreeze(JSON.parse(JSON.stringify(state)) as ReviewDocument);
  }

  return Object.freeze({
    apply,
    snapshot(): ReviewDocument {
      state.openCount = state.threads.filter((thread) => thread.status === 'open').length;
      return deepFreeze(JSON.parse(JSON.stringify(state)) as ReviewDocument);
    },
  });
}
