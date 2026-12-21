// Skill review: candidates are reviewed as pointer-addressable step lines
// through the agent review state machine injected by the host, decisions feed
// the registration gate, and edit proposals are archived against the same
// revision as the annotations they answer.
//
// The module keeps no second review state machine: `store` is the injected
// review store (for example `ReviewStore` from `@agentix-e/operon-agent`), and
// skills maps candidate steps to `/steps/N` pointers on top of it.

import { REVIEW_ERRORS, SKILL_ERRORS, SKILL_REVIEW_FILE } from '@agentix-e/operon-specs';
import { hash, canonical } from './hash.mjs';
import { applyEdit } from './refine.mjs';

export { SKILL_REVIEW_FILE };
export const SKILL_REVIEW_STATES = Object.freeze(['idle', 'open', 'approved', 'changes-requested', 'commented']);

const POINTER = /^\/steps\/(0|[1-9]\d*)$/;
const STATE_OF = Object.freeze({
  approve: 'approved',
  'request-changes': 'changes-requested',
  comment: 'commented',
});

export class SkillReviewError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SkillReviewError';
    this.code = code;
    this.details = details;
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value) => typeof value === 'string' && value.length > 0;
const clone = (value) => JSON.parse(JSON.stringify(value));

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function assertCandidate(skill) {
  if (!isObject(skill) || !Array.isArray(skill.steps) || skill.steps.length === 0
    || skill.steps.some((step) => !isObject(step))) {
    throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID,
      'a skill candidate needs a non-empty array of step objects');
  }
}

/** Map a candidate's steps to one reviewable line per step, in pointer order. */
export function skillReviewFiles(skill) {
  assertCandidate(skill);
  return [{ path: SKILL_REVIEW_FILE, content: skill.steps.map(canonical).join('\n') }];
}

function pointerIndex(pointer, steps) {
  const match = typeof pointer === 'string' ? POINTER.exec(pointer) : null;
  if (!match) {
    throw new SkillReviewError(REVIEW_ERRORS.ANCHOR_DRIFT, 'a skill anchor must name /steps/<index>');
  }
  const index = Number(match[1]);
  if (index >= steps.length) {
    throw new SkillReviewError(REVIEW_ERRORS.ANCHOR_DRIFT, `step ${index} is outside the candidate`);
  }
  return index;
}

function assertStore(store) {
  if (!isObject(store)) {
    throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, 'skill review needs an injected review store');
  }
  for (const method of ['open', 'addThread', 'decide']) {
    if (typeof store[method] !== 'function') {
      throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, `skill review store needs ${method}()`);
    }
  }
}

/**
 * Create a review flow for one skill candidate (and its follow-up revisions).
 * The injected store owns revisions, threads and decisions; this object maps
 * pointers, archives edit proposals and gates registration on an approval.
 */
export function createSkillReview({ store, reviewId } = {}) {
  assertStore(store);
  if (reviewId !== undefined && !nonEmpty(reviewId)) {
    throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, 'reviewId must be a non-empty string when present');
  }
  let id = reviewId ?? null;
  let candidate = null;
  let revision = null;
  let digest = null;
  let skillDigest = null;
  let lastDecision = null;
  let decisions = [];
  let annotations = [];
  let proposals = [];

  function requireOpen() {
    if (candidate === null) {
      throw new SkillReviewError(REVIEW_ERRORS.STALE_DECISION, 'no skill candidate is open for review');
    }
  }

  function submit(skill, options = {}) {
    const files = skillReviewFiles(skill);
    const nextRevision = options.revision;
    if (!(nonEmpty(nextRevision) || (Number.isInteger(nextRevision) && nextRevision >= 0))) {
      throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID,
        'a skill review revision is a non-empty string or a non-negative integer');
    }
    const reviewed = clone(skill);
    const author = options.author ?? null;
    const opened = store.open({ revision: nextRevision, files, author });
    if (id === null) {
      id = `skill-review:${hash({ revision: nextRevision, steps: reviewed.steps }).slice(0, 24)}`;
    }
    candidate = reviewed;
    revision = opened.revision;
    digest = opened.digest;
    skillDigest = hash(reviewed);
    lastDecision = null;
    return Object.freeze({
      reviewId: id,
      revision,
      digest,
      steps: reviewed.steps.length,
      carried: opened.carried,
      orphaned: opened.orphaned,
    });
  }

  function annotate({ pointer, body, author } = {}) {
    requireOpen();
    const index = pointerIndex(pointer, candidate.steps);
    if (!nonEmpty(body) || body.trim().length === 0) {
      throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, 'an annotation needs a non-blank body');
    }
    const thread = store.addThread({
      file: SKILL_REVIEW_FILE,
      line: index + 1,
      quote: canonical(candidate.steps[index]),
      body,
      author: author ?? null,
    });
    const record = Object.freeze({ threadId: thread.id, pointer, line: index + 1, revision, digest });
    annotations = [...annotations, record];
    return record;
  }

  function proposeEdit({ ops, revision: proposalRevision } = {}) {
    requireOpen();
    if (proposalRevision !== revision) {
      throw new SkillReviewError(REVIEW_ERRORS.STALE_DECISION,
        'an edit proposal must name the reviewed revision');
    }
    const applied = applyEdit(candidate, { ops });
    if (!applied.ok) {
      return Object.freeze({ ok: false, code: applied.code, reason: applied.reason });
    }
    const proposal = deepFreeze({
      proposalId: hash({ revision, ops }).slice(0, 16),
      revision,
      digest,
      before: clone(candidate.steps),
      after: clone(applied.skill.steps),
    });
    proposals = [...proposals, proposal];
    return Object.freeze({ ok: true, ...proposal });
  }

  function decide({ decision, note = '', actor, expectedRevision, expectedDigest } = {}) {
    requireOpen();
    if (decision !== 'approve' && (!nonEmpty(note) || note.trim().length === 0)) {
      throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID,
        'a non-approval decision needs a non-blank note');
    }
    if (expectedRevision !== revision || expectedDigest !== digest) {
      throw new SkillReviewError(REVIEW_ERRORS.STALE_DECISION, 'decision names a different revision or digest');
    }
    store.decide({
      actor: actor ?? null,
      decision,
      expectedRevision,
      expectedDigest,
    });
    const record = Object.freeze({
      actor: actor ?? null,
      decision,
      note: nonEmpty(note) ? note : '',
      revision,
      digest,
    });
    lastDecision = record;
    decisions = [...decisions, record];
    return Object.freeze({ ok: true, reviewId: id, decision: record });
  }

  function register({ wiki, skill } = {}) {
    if (!isObject(wiki) || typeof wiki.put !== 'function') {
      throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, 'registration needs a wiki with put()');
    }
    if (lastDecision === null || lastDecision.decision !== 'approve') {
      return Object.freeze({ ok: false, code: SKILL_ERRORS.E_SKILL_REVIEW_REQUIRED });
    }
    if (skill !== undefined && hash(skill) !== skillDigest) {
      return Object.freeze({ ok: false, code: SKILL_ERRORS.E_SKILL_REVIEW_REQUIRED });
    }
    const node = wiki.put(skill === undefined ? candidate : clone(skill));
    return Object.freeze({ ok: true, reviewId: id, node });
  }

  function status() {
    const state = lastDecision === null
      ? (candidate === null ? 'idle' : 'open')
      : STATE_OF[lastDecision.decision];
    return deepFreeze({
      reviewId: id,
      revision,
      digest,
      skillDigest,
      state,
      annotations: annotations.map((item) => ({ ...item })),
      proposals: proposals.map((item) => ({ ...item })),
      decisions: decisions.map((item) => ({ ...item })),
      lastDecision: lastDecision === null ? null : { ...lastDecision },
    });
  }

  return Object.freeze({
    submit,
    annotate,
    proposeEdit,
    decide,
    register,
    status,
  });
}
