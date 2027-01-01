// Example host wiring for the Playground Learn entry: the shell asks for an
// agent's run history, induces a skill candidate from the selected runs and
// registers the candidate only after a human supplies the review token.
//
// The host owns the runs it exposes, the candidate it derived (its steps,
// their per-step support and the held-out with/without comparison) and the
// review token that authorizes registration. A candidate that carries a
// refusal is still returned to the client so the panel can show the refusal
// and the client-side gate keeps registration closed; the host refuses a
// registration whose token does not match or whose evidence is empty.

import { HOST_ERRORS, fail, requestPath } from './errors.js';

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

export interface LearnRun {
  readonly runId: string;
  readonly lsn: number;
  readonly outcome?: string | null;
}

export interface LearnCandidateStep {
  readonly kind: string;
  readonly support: { readonly yes: number; readonly total: number };
}

export interface LearnCandidateInput {
  readonly digest: string;
  readonly steps: readonly LearnCandidateStep[];
  readonly holdout: { readonly with: number; readonly without: number };
  readonly refusals?: readonly string[];
  readonly contexts?: readonly string[];
}

export interface SkillLearnHostOptions {
  /** Runs the host exposes to the Learn entry's history lookup. */
  readonly runs: readonly LearnRun[];
  /** The candidate the host induces from the selected runs. */
  readonly candidate: LearnCandidateInput;
  /** The human review token that authorizes registration. */
  readonly reviewToken: string;
}

export interface SkillLearnRequest {
  readonly method?: string | undefined;
  readonly path?: string | undefined;
  readonly query?: Readonly<Record<string, string>> | undefined;
  readonly body?: unknown;
}

export interface SkillLearnReply {
  readonly status: number;
  readonly body: unknown;
}

export interface SkillLearnHost {
  handle(request: SkillLearnRequest): SkillLearnReply;
}

const envelope = (result: unknown): SkillLearnReply => Object.freeze({
  status: 200,
  body: Object.freeze({
    results: Object.freeze([result]),
    applied: 1,
    degraded: false,
    checks: Object.freeze({ ok: true }),
    explain: Object.freeze({}),
  }),
});

const refusal = (status: number, code: string, message: string): SkillLearnReply => Object.freeze({
  status,
  body: Object.freeze({ code, message, retryable: false }),
});

const rate = (value: unknown, what: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    fail(HOST_ERRORS.INPUT, `${what} must be a rate between 0 and 1`, { what });
  }
  return value;
};

const integer = (value: unknown, what: string): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    fail(HOST_ERRORS.INPUT, `${what} must be a positive integer`, { what });
  }
  return value;
};

/**
 * Build the Learn surface of the example host. Every option is validated once
 * at construction so a misconfigured host fails before serving a request.
 */
export function createSkillLearnHost(options: SkillLearnHostOptions): SkillLearnHost {
  if (!isObject(options)) fail(HOST_ERRORS.INPUT, 'skill learn host options must be an object');
  if (!Array.isArray(options.runs)) fail(HOST_ERRORS.INPUT, 'runs must be an array');
  const runs: Array<{ readonly runId: string; readonly lsn: number; readonly outcome: string | null }> = [];
  const seen = new Set<string>();
  for (const raw of options.runs) {
    if (!isObject(raw)) fail(HOST_ERRORS.INPUT, 'a run must be an object');
    if (typeof raw.runId !== 'string' || raw.runId.length === 0) {
      fail(HOST_ERRORS.INPUT, 'a run needs a non-empty runId');
    }
    if (seen.has(raw.runId)) fail(HOST_ERRORS.INPUT, 'run ids must be unique', { runId: raw.runId });
    seen.add(raw.runId);
    const lsn = integer(raw.lsn, 'run.lsn');
    const outcome = raw.outcome === undefined || raw.outcome === null
      ? null
      : typeof raw.outcome === 'string'
        ? raw.outcome
        : fail(HOST_ERRORS.INPUT, 'run.outcome must be a string or null');
    runs.push(Object.freeze({ runId: raw.runId, lsn, outcome }));
  }

  const rawCandidate = options.candidate;
  if (!isObject(rawCandidate)) fail(HOST_ERRORS.INPUT, 'candidate must be an object');
  if (typeof rawCandidate.digest !== 'string' || rawCandidate.digest.length === 0) {
    fail(HOST_ERRORS.INPUT, 'candidate.digest must be a non-empty string');
  }
  if (!Array.isArray(rawCandidate.steps) || rawCandidate.steps.length === 0) {
    fail(HOST_ERRORS.INPUT, 'candidate.steps must be a non-empty array');
  }
  const steps = rawCandidate.steps.map((rawStep) => {
    if (!isObject(rawStep)) fail(HOST_ERRORS.INPUT, 'a candidate step must be an object');
    if (typeof rawStep.kind !== 'string' || rawStep.kind.length === 0) {
      fail(HOST_ERRORS.INPUT, 'a candidate step needs a kind');
    }
    if (!isObject(rawStep.support)) fail(HOST_ERRORS.INPUT, 'a step support is { yes, total }');
    const yes = rawStep.support.yes;
    const total = integer(rawStep.support.total, 'support.total');
    if (typeof yes !== 'number' || !Number.isInteger(yes) || yes < 0 || yes > total) {
      fail(HOST_ERRORS.INPUT, 'support.yes must be an integer in [0, total]');
    }
    return Object.freeze({ kind: rawStep.kind, support: Object.freeze({ yes, total }) });
  });
  if (!isObject(rawCandidate.holdout)) fail(HOST_ERRORS.INPUT, 'candidate.holdout is { with, without }');
  const holdout = Object.freeze({
    with: rate(rawCandidate.holdout.with, 'holdout.with'),
    without: rate(rawCandidate.holdout.without, 'holdout.without'),
  });
  const refusals = rawCandidate.refusals === undefined ? [] : rawCandidate.refusals;
  if (!Array.isArray(refusals) || refusals.some((code) => typeof code !== 'string' || code.length === 0)) {
    fail(HOST_ERRORS.INPUT, 'candidate.refusals must be an array of codes');
  }
  const contexts = rawCandidate.contexts === undefined ? [] : rawCandidate.contexts;
  if (!Array.isArray(contexts) || contexts.some((text) => typeof text !== 'string')) {
    fail(HOST_ERRORS.INPUT, 'candidate.contexts must be an array of strings');
  }
  if (typeof options.reviewToken !== 'string' || options.reviewToken.length === 0) {
    fail(HOST_ERRORS.INPUT, 'reviewToken must be a non-empty string');
  }
  const reviewToken = options.reviewToken;
  const candidate = Object.freeze({
    digest: rawCandidate.digest,
    steps: Object.freeze(steps),
    holdout,
    refusals: Object.freeze([...refusals]),
    contexts: Object.freeze([...contexts]),
  });

  const registered = new Set<string>();

  function history(agentId: string, afterLsn: string | undefined): Readonly<Record<string, unknown>> {
    if (agentId.length === 0) fail(HOST_ERRORS.INPUT, 'history needs an agent id');
    if (typeof afterLsn !== 'string' || !/^\d+$/.test(afterLsn)) {
      fail(HOST_ERRORS.INPUT, 'history needs a non-negative integer afterLsn');
    }
    const cursor = Number(afterLsn);
    if (!Number.isSafeInteger(cursor)) fail(HOST_ERRORS.INPUT, 'afterLsn is out of range');
    return Object.freeze({
      runs: Object.freeze(runs.filter((run) => run.lsn > cursor).map((run) => Object.freeze({ ...run }))),
    });
  }

  function induce(body: unknown): Readonly<Record<string, unknown>> {
    if (!isObject(body)) fail(HOST_ERRORS.INPUT, 'induce body must be an object');
    const runIds = body.runIds;
    if (!Array.isArray(runIds) || runIds.length === 0) fail(HOST_ERRORS.INPUT, 'induce needs at least one runId');
    for (const runId of runIds) {
      if (typeof runId !== 'string' || !seen.has(runId)) {
        fail(HOST_ERRORS.INPUT, 'induce names an unknown run', { runId });
      }
    }
    const context = body.context;
    if (context !== null && !isObject(context)) fail(HOST_ERRORS.INPUT, 'induce context is an object or null');
    return Object.freeze({ candidate: Object.freeze({ ...candidate }) });
  }

  function register(digest: string, body: unknown): SkillLearnReply {
    if (digest !== candidate.digest) return refusal(404, HOST_ERRORS.INPUT, 'unknown candidate digest');
    if (!isObject(body)) fail(HOST_ERRORS.INPUT, 'register body must be an object');
    if (body.reviewToken !== reviewToken) {
      return refusal(403, HOST_ERRORS.REVIEW, 'review token does not match the human approval');
    }
    if (!isObject(body.evidence) || Object.keys(body.evidence).length === 0) {
      fail(HOST_ERRORS.INPUT, 'register needs a non-empty evidence object');
    }
    registered.add(digest);
    return envelope(Object.freeze({ digest, registered: true }));
  }

  return Object.freeze({
    handle(request: SkillLearnRequest): SkillLearnReply {
      const method = request?.method ?? 'GET';
      const path = requestPath(request?.path);
      if (method === 'GET' && path.startsWith('/agents/') && path.endsWith('/history')) {
        const agentId = path.slice('/agents/'.length, path.length - '/history'.length);
        return envelope(history(agentId, request?.query?.afterLsn));
      }
      if (method === 'POST' && path === '/skills/candidates:induce') return envelope(induce(request?.body));
      if (method === 'POST' && path.startsWith('/skills/') && path.endsWith(':register')) {
        const digest = path.slice('/skills/'.length, path.length - ':register'.length);
        return register(digest, request?.body);
      }
      return Object.freeze({ status: 404, body: Object.freeze({ code: HOST_ERRORS.INPUT, message: 'unknown route' }) });
    },
  });
}
