// Example host wiring for the Playground Improve entry: the shell proposes a
// bounded edit to a registered skill from its recent failed runs, then runs a
// paired holdout evaluation and accepts the edit only when the holdout rule
// says so.
//
// The host owns the failed run set, the bounded proposal and the paired trial
// outcomes. It recomputes acceptance from baseline, candidate and step counts
// (the same rule the client recomputes), keeps the rejection counter for the
// edit direction and reports suppression once the counter reaches three.

import { HOST_ERRORS, fail, requestPath } from './errors.js';

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const EDIT_OPS = Object.freeze(['add', 'delete', 'replace'] as const);
const EDIT_STEP_BOUND = 2;
const DEFAULT_TRIALS = 5;
const SUPPRESS_AFTER = 3;

export interface ImproveOpInput {
  readonly op: string;
  readonly path?: string | undefined;
}

export interface ImproveProposalInput {
  readonly editId: string;
  readonly ops: readonly ImproveOpInput[];
  readonly stepsBefore: number;
  readonly stepsAfter: number;
}

export interface ImproveTrialInput {
  readonly baseline: number;
  readonly candidate: number;
}

export interface SkillImproveHostOptions {
  /** Digest of the registered skill the edit applies to. */
  readonly digest: string;
  /** Failed run ids the proposal may cite. */
  readonly failures: readonly string[];
  /** Bounded edit the host proposes from those runs. */
  readonly proposal: ImproveProposalInput;
  /** Paired holdout outcomes for the edit, at least DEFAULT_TRIALS rows. */
  readonly trials: readonly ImproveTrialInput[];
  /** Digest assigned when the edit is accepted. */
  readonly newDigest: string;
  /** Rejections already recorded for this edit direction (default 0). */
  readonly priorRejections?: number;
}

export interface SkillImproveRequest {
  readonly method?: string | undefined;
  readonly path?: string | undefined;
  readonly body?: unknown;
}

export interface SkillImproveReply {
  readonly status: number;
  readonly body: unknown;
}

export interface SkillImproveHost {
  handle(request: SkillImproveRequest): SkillImproveReply;
}

const envelope = (result: unknown): SkillImproveReply => Object.freeze({
  status: 200,
  body: Object.freeze({
    results: Object.freeze([result]),
    applied: 1,
    degraded: false,
    checks: Object.freeze({ ok: true }),
    explain: Object.freeze({}),
  }),
});

const refusal = (status: number, code: string, message: string): SkillImproveReply => Object.freeze({
  status,
  body: Object.freeze({ code, message, retryable: false }),
});

const rate = (value: unknown, what: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    fail(HOST_ERRORS.INPUT, `${what} must be a rate between 0 and 1`, { what });
  }
  return value;
};

const stepCount = (value: unknown, what: string, min: number): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    fail(HOST_ERRORS.INPUT, `${what} must be an integer >= ${min}`, { what });
  }
  return value;
};

/**
 * Build the Improve surface of the example host. Every option is validated
 * once at construction so a misconfigured host fails before serving a request.
 */
export function createSkillImproveHost(options: SkillImproveHostOptions): SkillImproveHost {
  if (!isObject(options)) fail(HOST_ERRORS.INPUT, 'skill improve host options must be an object');
  if (typeof options.digest !== 'string' || options.digest.length === 0) {
    fail(HOST_ERRORS.INPUT, 'digest must be a non-empty string');
  }
  const digest = options.digest;
  if (!Array.isArray(options.failures) || options.failures.length === 0) {
    fail(HOST_ERRORS.INPUT, 'failures must be a non-empty array of run ids');
  }
  const failures = new Set<string>();
  for (const runId of options.failures) {
    if (typeof runId !== 'string' || runId.length === 0) {
      fail(HOST_ERRORS.INPUT, 'a failure run id must be a non-empty string');
    }
    if (failures.has(runId)) fail(HOST_ERRORS.INPUT, 'failure run ids must be unique', { runId });
    failures.add(runId);
  }
  const rawProposal = options.proposal;
  if (!isObject(rawProposal)) fail(HOST_ERRORS.INPUT, 'proposal must be an object');
  if (typeof rawProposal.editId !== 'string' || rawProposal.editId.length === 0) {
    fail(HOST_ERRORS.INPUT, 'proposal.editId must be a non-empty string');
  }
  if (!Array.isArray(rawProposal.ops) || rawProposal.ops.length === 0) {
    fail(HOST_ERRORS.INPUT, 'proposal.ops must be a non-empty array');
  }
  const ops = rawProposal.ops.map((rawOp, index) => {
    if (!isObject(rawOp)) fail(HOST_ERRORS.INPUT, `proposal.ops[${index}] must be an object`);
    if (typeof rawOp.op !== 'string' || !(EDIT_OPS as readonly string[]).includes(rawOp.op)) {
      fail(HOST_ERRORS.INPUT, 'an edit op is add, delete or replace', { index });
    }
    const path = rawOp.path;
    if (path !== undefined && (typeof path !== 'string' || path.length === 0)) {
      fail(HOST_ERRORS.INPUT, 'an edit op path must be a non-empty string when present', { index });
    }
    return Object.freeze(path === undefined ? { op: rawOp.op } : { op: rawOp.op, path });
  });
  const stepsBefore = stepCount(rawProposal.stepsBefore, 'proposal.stepsBefore', 1);
  const stepsAfter = stepCount(rawProposal.stepsAfter, 'proposal.stepsAfter', 0);
  if (Math.abs(stepsAfter - stepsBefore) > EDIT_STEP_BOUND) {
    fail(HOST_ERRORS.INPUT, 'a bounded edit changes at most two steps', { stepsBefore, stepsAfter });
  }
  if (!Array.isArray(options.trials) || options.trials.length < DEFAULT_TRIALS) {
    fail(HOST_ERRORS.INPUT, `trials must provide at least ${DEFAULT_TRIALS} rows`);
  }
  const trials = options.trials.map((rawTrial, index) => {
    if (!isObject(rawTrial)) fail(HOST_ERRORS.INPUT, `trials[${index}] must be an object`);
    return Object.freeze({
      baseline: rate(rawTrial.baseline, `trials[${index}].baseline`),
      candidate: rate(rawTrial.candidate, `trials[${index}].candidate`),
    });
  });
  if (typeof options.newDigest !== 'string' || options.newDigest.length === 0) {
    fail(HOST_ERRORS.INPUT, 'newDigest must be a non-empty string');
  }
  const newDigest = options.newDigest;
  const priorRejections = options.priorRejections === undefined
    ? 0
    : stepCount(options.priorRejections, 'priorRejections', 0);

  const editId = rawProposal.editId;
  const proposal = Object.freeze({
    editId,
    ops: Object.freeze(ops),
    stepsBefore,
    stepsAfter,
  });
  const baseline = trials[0]!.baseline;
  const candidate = trials[0]!.candidate;
  for (let index = 1; index < trials.length; index += 1) {
    if (trials[index]!.baseline !== baseline || trials[index]!.candidate !== candidate) {
      fail(HOST_ERRORS.INPUT, 'trial rows must agree on the paired baseline and candidate rates');
    }
  }

  let rejectedCount = priorRejections;
  let suppressed = rejectedCount >= SUPPRESS_AFTER;

  function propose(body: unknown): Readonly<Record<string, unknown>> {
    if (!isObject(body)) fail(HOST_ERRORS.INPUT, 'propose body must be an object');
    const runIds = body.failureRunIds;
    if (!Array.isArray(runIds) || runIds.length === 0) {
      fail(HOST_ERRORS.INPUT, 'propose needs at least one failureRunId');
    }
    for (const runId of runIds) {
      if (typeof runId !== 'string' || !failures.has(runId)) {
        fail(HOST_ERRORS.INPUT, 'propose names an unknown failure run', { runId });
      }
    }
    return proposal;
  }

  function evaluate(edit: string, body: unknown): SkillImproveReply {
    if (edit !== editId) return refusal(404, HOST_ERRORS.INPUT, 'unknown edit id');
    if (!isObject(body)) fail(HOST_ERRORS.INPUT, 'evaluate body must be an object');
    const count = body.trials === undefined ? DEFAULT_TRIALS : body.trials;
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) {
      fail(HOST_ERRORS.INPUT, 'evaluate trials must be a positive integer');
    }
    if (count > trials.length) {
      fail(HOST_ERRORS.INPUT, 'evaluate asks for more trials than the host recorded', { trials: count });
    }
    const accepted = candidate > baseline
      || (candidate === baseline && stepsAfter < stepsBefore);
    if (!accepted) rejectedCount += 1;
    suppressed = rejectedCount >= SUPPRESS_AFTER;
    const rows = trials.slice(0, count).map((trial, index) => Object.freeze({
      index: index + 1,
      baseline: trial.baseline,
      candidate: trial.candidate,
    }));
    const result: Record<string, unknown> = {
      baseline,
      candidate,
      stepsBefore,
      stepsAfter,
      trials: Object.freeze(rows),
      accepted,
      rejectedCount,
      suppressed,
    };
    if (accepted) result.newDigest = newDigest;
    return envelope(Object.freeze(result));
  }

  function parseDigest(path: string): string {
    return path.slice('/skills/'.length, path.length - '/edits:propose'.length);
  }

  function parseEvaluate(path: string): { digest: string; edit: string } | null {
    const match = /^\/skills\/(.+)\/edits\/([^/]+):evaluate$/.exec(path);
    if (match === null) return null;
    return { digest: match[1]!, edit: match[2]! };
  }

  return Object.freeze({
    handle(request: SkillImproveRequest): SkillImproveReply {
      const method = request?.method ?? 'GET';
      const path = requestPath(request?.path);
      if (method === 'POST' && path.startsWith('/skills/') && path.endsWith('/edits:propose')) {
        const target = parseDigest(path);
        if (target !== digest) return refusal(404, HOST_ERRORS.INPUT, 'unknown skill digest');
        return envelope(propose(request?.body));
      }
      if (method === 'POST' && path.startsWith('/skills/') && path.endsWith(':evaluate')) {
        const parsed = parseEvaluate(path);
        if (parsed === null) return refusal(404, HOST_ERRORS.INPUT, 'unknown route');
        if (parsed.digest !== digest) return refusal(404, HOST_ERRORS.INPUT, 'unknown skill digest');
        return evaluate(parsed.edit, request?.body);
      }
      return refusal(404, HOST_ERRORS.INPUT, 'unknown route');
    },
  });
}
