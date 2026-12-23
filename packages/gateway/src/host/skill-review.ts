// Example host wiring for an injected skill review flow: gateway review
// actions advance the domain flow, the board-shaped snapshot projects its
// threads for the playground, and registration goes through the domain gate
// into the injected SkillWiki.
//
// The flow, store and wiki are supplied by the host application; this module
// imports no domain package. Thread anchors name `skill.steps` lines (1-based,
// one per candidate step), the same anchors the browser renders. Domain
// refusals such as a self-review or a closed thread propagate with their
// domain codes; malformed actions and stale snapshots are refused with host
// review codes.

import { REVIEW_DECISIONS, SKILL_REVIEW_FILE } from '@agentix-e/operon-specs';
import { HOST_ERRORS, fail } from './errors.js';
import { REVIEW_BOARD_PENDING_MAX } from './review.js';
import type { ReviewBoardStatus, ReviewDocument, ReviewThread } from './review.js';

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const validRevision = (value: unknown): value is string | number =>
  nonEmpty(value) || (Number.isInteger(value) && (value as number) >= 0);

const FLOW_METHODS = Object.freeze([
  'submit', 'annotate', 'reply', 'resolve', 'decide', 'register', 'status',
] as const);

interface SkillReviewThreadLike {
  id: string;
  status: string;
  anchor: { file: string; line: number; quote: string };
  replies: readonly { author: string | null; body: string }[];
  resolvedBy?: string | null | undefined;
}

interface SkillReviewStatusLike {
  reviewId: string | null;
  revision: string | number | null;
  digest: string | null;
  state: string;
  threads: readonly SkillReviewThreadLike[];
}

interface SkillReviewFlowPort {
  submit(skill: unknown, options?: { revision?: string | number | undefined; author?: string | null | undefined }): unknown;
  annotate(options?: { pointer?: string | undefined; body?: string | undefined; author?: string | null | undefined }): unknown;
  reply(options?: { threadId?: string | undefined; body?: string | undefined; author?: string | null | undefined }): unknown;
  resolve(options?: { threadId?: string | undefined; actor?: string | null | undefined }): unknown;
  decide(options?: {
    decision?: string | undefined;
    note?: string | undefined;
    actor?: string | null | undefined;
    expectedRevision?: unknown;
    expectedDigest?: unknown;
  }): unknown;
  register(options?: { wiki?: unknown }): unknown;
  status(): SkillReviewStatusLike;
}

interface WikiPort {
  put(skill: unknown): unknown;
}

export interface SkillReviewHostOptions {
  flow?: unknown;
  wiki?: unknown;
  skill?: unknown;
  revision?: unknown;
  author?: unknown;
}

export interface SkillReviewHost {
  apply(input: unknown): ReviewDocument;
  snapshot(): ReviewDocument;
  register(): unknown;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

function boardStatus(state: string): ReviewBoardStatus {
  if (state === 'approved') return 'approved';
  if (state === 'changes-requested') return 'changes-requested';
  return 'open';
}

/**
 * Build a review host over an injected skill review flow. Construction submits
 * the candidate with its revision and author; every apply advances the flow
 * atomically and returns a fresh frozen board snapshot. Registration stays
 * behind the flow's approval gate and writes into the injected wiki.
 */
export function createSkillReviewHost(input: SkillReviewHostOptions = {}): SkillReviewHost {
  if (!isPlainObject(input)) fail(HOST_ERRORS.INPUT, 'a skill review host needs an options object');
  const { flow, wiki, skill, revision, author = null } = input;
  if (!isPlainObject(flow)) fail(HOST_ERRORS.INPUT, 'a skill review host needs an injected review flow');
  for (const method of FLOW_METHODS) {
    if (typeof flow[method] !== 'function') fail(HOST_ERRORS.INPUT, `a skill review host flow needs ${method}()`);
  }
  if (!isPlainObject(wiki) || typeof wiki.put !== 'function') {
    fail(HOST_ERRORS.INPUT, 'a skill review host needs a wiki with put()');
  }
  if (!isPlainObject(skill) || !Array.isArray(skill.steps) || skill.steps.length === 0
    || skill.steps.some((step) => !isPlainObject(step))) {
    fail(HOST_ERRORS.INPUT, 'a skill candidate needs a non-empty array of step objects');
  }
  if (!validRevision(revision)) {
    fail(HOST_ERRORS.INPUT, 'a skill review revision is a non-empty string or a non-negative integer');
  }
  if (author !== null && typeof author !== 'string') {
    fail(HOST_ERRORS.INPUT, 'a skill review author is a string or null');
  }
  const reviewFlow = flow as unknown as SkillReviewFlowPort;
  const reviewWiki = wiki as unknown as WikiPort;
  const authorName = author as string | null;
  const stepCount = (skill as { steps: readonly unknown[] }).steps.length;
  reviewFlow.submit(skill, { revision, author: authorName });

  const currentStatus = (): SkillReviewStatusLike => reviewFlow.status();

  function snapshot(): ReviewDocument {
    const current = currentStatus();
    const threads: ReviewThread[] = current.threads.map((thread) => ({
      id: thread.id,
      status: thread.status as ReviewThread['status'],
      anchor: { file: thread.anchor.file, line: thread.anchor.line, quote: thread.anchor.quote },
      replies: thread.replies.map((item) => ({ author: item.author, body: item.body })),
      resolvedBy: thread.resolvedBy ?? null,
    }));
    return deepFreeze({
      reviewId: current.reviewId as string,
      revision: current.revision as string | number,
      digest: current.digest as string,
      status: boardStatus(current.state),
      agentAlive: true,
      openCount: threads.filter((thread) => thread.status === 'open').length,
      files: [],
      threads,
    });
  }

  function assertContext(args: Record<string, unknown>, current: SkillReviewStatusLike): void {
    if (args.reviewId !== current.reviewId || args.revision !== current.revision || args.digest !== current.digest) {
      fail(HOST_ERRORS.REVIEW, 'the action names a stale review snapshot', {
        reviewId: args.reviewId ?? null,
        revision: args.revision ?? null,
        digest: args.digest ?? null,
      });
    }
  }

  function threadSpec(args: Record<string, unknown>): { line: number; body: string } {
    if (!nonEmpty(args.file)) fail(HOST_ERRORS.REVIEW, 'a thread action needs a file');
    if (args.file !== SKILL_REVIEW_FILE) {
      fail(HOST_ERRORS.REVIEW, 'a skill review thread anchors to skill.steps', { file: args.file });
    }
    if (!Number.isInteger(args.line) || (args.line as number) < 1 || (args.line as number) > stepCount) {
      fail(HOST_ERRORS.REVIEW, 'a thread action needs a line within the candidate steps', { line: args.line ?? null });
    }
    if (typeof args.body !== 'string' || args.body.trim().length === 0) {
      fail(HOST_ERRORS.REVIEW, 'a thread action needs a non-blank body');
    }
    return { line: args.line as number, body: args.body as string };
  }

  const pointerFor = (line: number): string => `/steps/${line - 1}`;

  function apply(inputAction: unknown): ReviewDocument {
    if (!isPlainObject(inputAction)) fail(HOST_ERRORS.INPUT, 'a review board action is an object');
    const { actionId, args, actor = null } = inputAction as Record<string, unknown>;
    if (!nonEmpty(actionId)) fail(HOST_ERRORS.INPUT, 'a review board action needs an actionId');
    if (!isPlainObject(args)) fail(HOST_ERRORS.INPUT, 'a review board action needs args');
    if (actor !== null && typeof actor !== 'string') {
      fail(HOST_ERRORS.INPUT, 'a review board actor is a string or null');
    }
    const argsRecord = args as Record<string, unknown>;
    const current = currentStatus();
    assertContext(argsRecord, current);
    const actorName = actor as string | null;

    if (actionId === 'review.thread') {
      const spec = threadSpec(argsRecord);
      reviewFlow.annotate({ pointer: pointerFor(spec.line), body: spec.body, author: actorName });
    } else if (actionId === 'review.pending') {
      const threadInputs = argsRecord.threads;
      if (!Array.isArray(threadInputs) || threadInputs.length === 0) {
        fail(HOST_ERRORS.REVIEW, 'a pending review action needs a non-empty threads array');
      }
      if (threadInputs.length > REVIEW_BOARD_PENDING_MAX) {
        fail(HOST_ERRORS.REVIEW, `a pending review action holds at most ${REVIEW_BOARD_PENDING_MAX} comments`);
      }
      const specs: { line: number; body: string }[] = [];
      const seen = new Set<string>();
      for (const item of threadInputs as unknown[]) {
        if (!isPlainObject(item)) fail(HOST_ERRORS.REVIEW, 'a pending thread is an object');
        const spec = threadSpec(item);
        const anchor = `${SKILL_REVIEW_FILE}:${spec.line}`;
        if (seen.has(anchor)) {
          fail(HOST_ERRORS.REVIEW, 'pending thread anchors are unique', { file: SKILL_REVIEW_FILE, line: spec.line });
        }
        seen.add(anchor);
        specs.push(spec);
      }
      for (const spec of specs) {
        reviewFlow.annotate({ pointer: pointerFor(spec.line), body: spec.body, author: actorName });
      }
    } else if (actionId === 'review.reply') {
      if (!nonEmpty(argsRecord.threadId)) fail(HOST_ERRORS.REVIEW, 'a reply action needs a threadId');
      if (typeof argsRecord.body !== 'string' || argsRecord.body.trim().length === 0) {
        fail(HOST_ERRORS.REVIEW, 'a reply action needs a non-blank body');
      }
      reviewFlow.reply({
        threadId: argsRecord.threadId as string, body: argsRecord.body as string, author: actorName,
      });
    } else if (actionId === 'review.resolve') {
      if (!nonEmpty(argsRecord.threadId)) fail(HOST_ERRORS.REVIEW, 'a resolve action needs a threadId');
      reviewFlow.resolve({ threadId: argsRecord.threadId as string, actor: actorName });
    } else if (actionId === 'review.decide') {
      const decision = argsRecord.decision;
      if (!(REVIEW_DECISIONS as readonly unknown[]).includes(decision)) {
        fail(HOST_ERRORS.REVIEW, `a decision is one of ${REVIEW_DECISIONS.join('/')}`, { decision: decision ?? null });
      }
      if (argsRecord.note !== undefined && typeof argsRecord.note !== 'string') {
        fail(HOST_ERRORS.REVIEW, 'a decision note is a string when present');
      }
      if (boardStatus(current.state) !== 'open') {
        fail(HOST_ERRORS.REVIEW, 'only an open review accepts a decision', { status: boardStatus(current.state) });
      }
      reviewFlow.decide({
        decision: decision as string,
        note: argsRecord.note as string | undefined,
        actor: actorName,
        expectedRevision: argsRecord.revision,
        expectedDigest: argsRecord.digest,
      });
    } else {
      fail(HOST_ERRORS.REVIEW, `unsupported review action ${actionId}`, { actionId });
    }
    return snapshot();
  }

  function register(): unknown {
    return reviewFlow.register({ wiki: reviewWiki });
  }

  return Object.freeze({ apply, snapshot, register });
}
