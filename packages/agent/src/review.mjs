// Artifact review: immutable per revision, anchors that relocate or orphan but
// are never silently dropped, and decisions bound to the revision digest.
//
// A review document belongs to one revision. Opening the next revision carries
// every annotation whose quoted text still resolves, relocates it when the text
// moved, and marks it orphaned when it disappeared. A decision is bound to the
// digest it was made against; an approval by the author of the change is
// refused.

import { REVIEW_DECISIONS, REVIEW_ERRORS } from '@agentix-e/operon-specs';
import { hash } from './hash.mjs';

export class ReviewError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ReviewError';
    this.code = code;
    this.details = details;
  }
}

const linesOf = (content) => String(content).split('\n');

export class ReviewStore {
  constructor() {
    this.current = null;
    this.revisions = [];
    this.threads = [];
    this.decisions = [];
    this._threadSeq = 0;
  }

  /** Open a revision (or return the existing one with the same digest). */
  open({ revision, files = [], author = null }) {
    if (revision === undefined || revision === null) {
      throw new ReviewError(REVIEW_ERRORS.STALE_DECISION, 'revision is required');
    }
    const normalized = files.map((f) => ({ path: String(f.path), content: String(f.content ?? '') }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const digest = hash({ revision, files: normalized });
    if (this.current && this.current.revision === revision && this.current.digest === digest) {
      return { revision, digest, carried: 0, orphaned: 0 };
    }
    const byPath = new Map(normalized.map((f) => [f.path, linesOf(f.content)]));
    let carried = 0;
    let orphaned = 0;
    for (const thread of this.threads) {
      if (thread.status === 'orphaned') continue;
      const lines = byPath.get(thread.anchor.file);
      if (!lines) {
        thread.status = 'orphaned';
        orphaned += 1;
        continue;
      }
      const sameLine = lines[thread.anchor.line - 1] ?? '';
      if (sameLine.includes(thread.anchor.quote)) {
        if (thread.status !== 'closed') thread.status = 'open';
        carried += 1;
        continue;
      }
      const movedTo = lines.findIndex((line) => line.includes(thread.anchor.quote));
      if (movedTo >= 0) {
        thread.anchor.line = movedTo + 1;
        if (thread.status !== 'closed') thread.status = 'open';
        carried += 1;
      } else {
        thread.status = 'orphaned';
        orphaned += 1;
      }
    }
    this.current = Object.freeze({ revision, digest, author, files: normalized });
    this.revisions.push(this.current);
    return { revision, digest, carried, orphaned };
  }

  addThread({ file, line, quote, body, author }) {
    if (!this.current) throw new ReviewError(REVIEW_ERRORS.UNKNOWN_THREAD, 'no review revision is open');
    const lines = this.current.files.find((f) => f.path === file);
    if (!lines) throw new ReviewError(REVIEW_ERRORS.ANCHOR_DRIFT, `file not in revision: ${file}`);
    if (!Number.isInteger(line) || line < 1 || line > linesOf(lines.content).length) {
      throw new ReviewError(REVIEW_ERRORS.ANCHOR_DRIFT, `line ${line} is outside ${file}`);
    }
    const actual = linesOf(lines.content)[line - 1];
    if (typeof quote !== 'string' || quote.length === 0 || !actual.includes(quote)) {
      throw new ReviewError(REVIEW_ERRORS.ANCHOR_DRIFT, 'quote does not resolve at the anchored line');
    }
    if (typeof body !== 'string' || body.length === 0) {
      throw new ReviewError(REVIEW_ERRORS.DECISION_INVALID, 'comment body must be non-empty');
    }
    this._threadSeq += 1;
    const thread = {
      id: `th-${this._threadSeq}`,
      status: 'open',
      anchor: { file, line, quote },
      replies: [{ author: author ?? null, body }],
      revision: this.current.revision,
    };
    this.threads.push(thread);
    return thread;
  }

  reply({ threadId, author, body }) {
    const thread = this.threads.find((t) => t.id === threadId);
    if (!thread) throw new ReviewError(REVIEW_ERRORS.UNKNOWN_THREAD, `unknown thread ${threadId}`);
    if (thread.status === 'closed') {
      throw new ReviewError(REVIEW_ERRORS.THREAD_CLOSED, `thread ${threadId} is closed`);
    }
    if (typeof body !== 'string' || body.length === 0) {
      throw new ReviewError(REVIEW_ERRORS.DECISION_INVALID, 'reply body must be non-empty');
    }
    thread.replies.push({ author: author ?? null, body });
    return { ok: true, replies: thread.replies.length };
  }

  resolve({ threadId, actor }) {
    const thread = this.threads.find((t) => t.id === threadId);
    if (!thread) throw new ReviewError(REVIEW_ERRORS.UNKNOWN_THREAD, `unknown thread ${threadId}`);
    if (thread.status === 'closed') {
      throw new ReviewError(REVIEW_ERRORS.THREAD_CLOSED, `thread ${threadId} is closed`);
    }
    thread.status = 'closed';
    thread.resolvedBy = actor ?? null;
    return { ok: true, status: 'closed' };
  }

  /** A decision is valid only against the exact revision digest it names. */
  decide({ actor, decision, expectedRevision, expectedDigest }) {
    if (!REVIEW_DECISIONS.includes(decision)) {
      throw new ReviewError(REVIEW_ERRORS.DECISION_INVALID, `unknown decision ${decision}`);
    }
    if (!this.current) throw new ReviewError(REVIEW_ERRORS.STALE_DECISION, 'no review revision is open');
    if (expectedRevision !== this.current.revision || expectedDigest !== this.current.digest) {
      throw new ReviewError(REVIEW_ERRORS.STALE_DECISION, 'decision names a different revision or digest');
    }
    if (decision === 'approve' && actor === this.current.author) {
      throw new ReviewError(REVIEW_ERRORS.SELF_REVIEW, 'the author cannot approve their own change');
    }
    const record = {
      actor: actor ?? null,
      decision,
      revision: this.current.revision,
      digest: this.current.digest,
    };
    this.decisions.push(record);
    return { ok: true, decision: record };
  }

  openThreads() {
    return this.threads.filter((t) => t.status === 'open');
  }

  orphanedThreads() {
    return this.threads.filter((t) => t.status === 'orphaned');
  }
}
