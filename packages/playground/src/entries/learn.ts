// Entry 2: induce a skill from past runs.
//
// Three things the surface must show are computed here so no renderer can drop
// them: per-step support as a yes/total fraction, the holdout comparison (with
// versus without the skill), and a named refusal. Registration is never
// automatic: it needs a review token supplied by a human decision, and a
// candidate whose holdout regressed is refused by the client even if the
// server forgot to say so.

import { SKILL_ERRORS } from '@agentix-e/operon-specs';
import { PLAYGROUND_ERRORS, fail } from '../errors.js';
import { isNonEmptyString, isPlainObject } from '../guards.js';
import { digest } from '../hash.js';
import type { LearnCandidate, LearnEntry, LearnState, Transport } from '../types.js';
import { firstResult, optionalString, requireArray, requireInteger, requireString } from './shared.js';

export const LEARN_REFUSALS: readonly string[] = Object.freeze([
  SKILL_ERRORS.E_SKILL_NO_LIFT,
  SKILL_ERRORS.E_SKILL_UNSAFE,
  SKILL_ERRORS.E_SKILL_INCOMPLETE,
]);

const seg = (value: string): string => encodeURIComponent(value);

function rate(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be a rate between 0 and 1`, { what, value: value ?? null });
  }
  return value;
}

/** `3/5` — support is always shown as a fraction, never as a decimal. */
export function supportLabel(support: unknown): string {
  if (!isPlainObject(support)) fail(PLAYGROUND_ERRORS.ENTRY, 'support is an object {yes, total}');
  const yes = requireInteger(support.yes, 'support.yes');
  const total = requireInteger(support.total, 'support.total', { min: 1 });
  if (yes > total) fail(PLAYGROUND_ERRORS.ENTRY, 'support.yes cannot exceed support.total', { yes, total });
  return `${yes}/${total}`;
}

interface JudgeInput {
  holdout: { with: number; without: number };
  refusals?: readonly unknown[];
}

/** The client-side acceptance rule for a candidate's holdout numbers. */
export function judgeCandidate(input: JudgeInput): { verdict: 'candidate' | 'refused'; refusal: string | null } {
  const { holdout, refusals = [] } = input;
  const refused = refusals.find((code) => (LEARN_REFUSALS as readonly unknown[]).includes(code)) ?? null;
  if (refused !== null) return { verdict: 'refused', refusal: refused as string };
  if (holdout.with < holdout.without) return { verdict: 'refused', refusal: SKILL_ERRORS.E_SKILL_NO_LIFT };
  return { verdict: 'candidate', refusal: null };
}

export function createLearnEntry(input: { transport: Transport; agentId: string }): LearnEntry {
  const raw: unknown = input;
  const options: Record<string, unknown> = isPlainObject(raw) ? raw : {};
  const transport = options.transport as Partial<Transport> | undefined;
  if (!transport || typeof transport.requestEnvelope !== 'function') {
    fail(PLAYGROUND_ERRORS.CONFIG, 'the learn entry needs a transport');
  }
  const client = transport as Transport;
  const agentId = requireString(options.agentId, 'agentId');

  let state: LearnState = Object.freeze({
    phase: 'idle',
    runs: Object.freeze([]),
    selected: Object.freeze([]),
    candidate: null,
    verdict: 'idle',
    refusal: null,
    registeredDigest: null,
  });

  async function listHistory(optionsInput: { afterLsn?: number } = {}): Promise<readonly {
    runId: string;
    lsn: number;
    outcome: string | null;
  }[]> {
    const { afterLsn = 0 } = optionsInput;
    const lsnValue = requireInteger(afterLsn, 'afterLsn');
    const envelope = await client.requestEnvelope({
      method: 'GET',
      path: `/agents/${seg(agentId)}/history?afterLsn=${lsnValue}`,
    });
    const result = firstResult(envelope, 'history');
    const runs = requireArray(result.runs, 'history runs').map((run) => {
      if (!isPlainObject(run)) fail(PLAYGROUND_ERRORS.ENTRY, 'a history run is an object');
      return Object.freeze({
        runId: requireString(run.runId, 'history.runId'),
        lsn: requireInteger(run.lsn, 'history.lsn'),
        outcome: optionalString(run.outcome, 'history.outcome'),
      });
    });
    state = Object.freeze({ ...state, phase: 'history', runs: Object.freeze(runs) });
    return state.runs;
  }

  function select(runIds: readonly string[]): readonly string[] {
    requireArray(runIds, 'runIds');
    if (runIds.length === 0) fail(PLAYGROUND_ERRORS.ENTRY, 'select at least one run to induce from');
    const selected = [...new Set(runIds.map((id) => requireString(id, 'runIds[]')))];
    state = Object.freeze({ ...state, selected: Object.freeze(selected) });
    return state.selected;
  }

  async function induce(input: { context?: Record<string, unknown> | null } = {}): Promise<Record<string, unknown>> {
    const { context = null } = input;
    if (state.selected.length === 0) fail(PLAYGROUND_ERRORS.ENTRY, 'select at least one run before inducing');
    if (context !== null && !isPlainObject(context)) fail(PLAYGROUND_ERRORS.ENTRY, 'context is an object or null');
    const runIds = [...state.selected];
    const envelope = await client.requestEnvelope({
      method: 'POST',
      path: '/skills/candidates:induce',
      body: { runIds, context },
      idempotencyKey: `induce:${digest({ agentId, runIds, context })}`,
    });
    const result = firstResult(envelope, 'induce');
    const rawCandidate = result.candidate;
    if (!isPlainObject(rawCandidate)) fail(PLAYGROUND_ERRORS.ENTRY, 'induce returns a candidate object');
    const candidateDigest = requireString(rawCandidate.digest, 'candidate.digest');
    const steps = requireArray(rawCandidate.steps, 'candidate.steps').map((step) => {
      if (!isPlainObject(step)) fail(PLAYGROUND_ERRORS.ENTRY, 'a candidate step is an object');
      if (!isPlainObject(step.support)) fail(PLAYGROUND_ERRORS.ENTRY, 'support is an object {yes, total}');
      const support = Object.freeze({ yes: step.support.yes, total: step.support.total });
      return Object.freeze({
        kind: requireString(step.kind, 'candidate.step.kind'),
        support,
        supportLabel: supportLabel(support),
      });
    });
    if (!isPlainObject(rawCandidate.holdout)) fail(PLAYGROUND_ERRORS.ENTRY, 'candidate.holdout is an object');
    const holdout = Object.freeze({
      with: rate(rawCandidate.holdout.with, 'holdout.with'),
      without: rate(rawCandidate.holdout.without, 'holdout.without'),
    });
    const refusals = rawCandidate.refusals === undefined ? [] : requireArray(rawCandidate.refusals, 'candidate.refusals');
    const contexts = rawCandidate.contexts === undefined ? [] : requireArray(rawCandidate.contexts, 'candidate.contexts');
    const judged = judgeCandidate({ holdout, refusals });
    const candidate: LearnCandidate = Object.freeze({
      digest: candidateDigest,
      steps: Object.freeze(steps),
      holdout,
      lift: holdout.with - holdout.without,
      refusals: Object.freeze([...refusals]),
      contexts: Object.freeze([...contexts]),
    });
    state = Object.freeze({
      ...state,
      phase: 'candidate',
      candidate,
      verdict: judged.verdict,
      refusal: judged.refusal,
      registeredDigest: null,
    });
    return Object.freeze({ candidate, verdict: judged.verdict, refusal: judged.refusal });
  }

  async function register(input: { reviewToken: string; evidence: Record<string, unknown> }): Promise<Record<string, unknown>> {
    if (state.candidate === null || state.verdict !== 'candidate') {
      fail(PLAYGROUND_ERRORS.ENTRY, 'only a candidate with lift and no refusal can be registered', {
        verdict: state.verdict,
        refusal: state.refusal,
      });
    }
    const { reviewToken, evidence } = input;
    if (!isNonEmptyString(reviewToken)) {
      fail(PLAYGROUND_ERRORS.REVIEW_TOKEN, 'registration needs a human review token');
    }
    if (!isPlainObject(evidence) || Object.keys(evidence).length === 0) {
      fail(PLAYGROUND_ERRORS.ENTRY, 'registration carries the holdout evidence object');
    }
    const candidate = state.candidate;
    const envelope = await client.requestEnvelope({
      method: 'POST',
      path: `/skills/${seg(candidate.digest)}:register`,
      body: { reviewToken, evidence },
    });
    const result = firstResult(envelope, 'register');
    const registeredDigest = requireString(result.digest, 'registered digest');
    state = Object.freeze({ ...state, verdict: 'registered', registeredDigest });
    return Object.freeze({ digest: registeredDigest, verified: registeredDigest === candidate.digest });
  }

  return {
    getState: () => state,
    listHistory,
    select,
    induce,
    register,
  };
}
