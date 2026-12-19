// Entry 2: induce a skill from past runs.
//
// Three things the surface must show are computed here so no renderer can drop
// them: per-step support as a yes/total fraction, the holdout comparison (with
// versus without the skill), and a named refusal. Registration is never
// automatic: it needs a review token supplied by a human decision, and a
// candidate whose holdout regressed is refused by the client even if the
// server forgot to say so.

import { SKILL_ERRORS } from '@agentix-e/operon-specs';
import { PLAYGROUND_ERRORS, fail } from '../errors.mjs';
import { digest } from '../hash.mjs';
import { firstResult, isPlainObject, optionalString, requireArray, requireInteger, requireString } from './shared.mjs';

export const LEARN_REFUSALS = Object.freeze([
  SKILL_ERRORS.E_SKILL_NO_LIFT,
  SKILL_ERRORS.E_SKILL_UNSAFE,
  SKILL_ERRORS.E_SKILL_INCOMPLETE,
]);

const seg = (value) => encodeURIComponent(value);

function rate(value, what) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be a rate between 0 and 1`, { what, value: value ?? null });
  }
  return value;
}

/** `3/5` — support is always shown as a fraction, never as a decimal. */
export function supportLabel(support) {
  if (!isPlainObject(support)) fail(PLAYGROUND_ERRORS.ENTRY, 'support is an object {yes, total}');
  const yes = requireInteger(support.yes, 'support.yes');
  const total = requireInteger(support.total, 'support.total', { min: 1 });
  if (yes > total) fail(PLAYGROUND_ERRORS.ENTRY, 'support.yes cannot exceed support.total', { yes, total });
  return `${yes}/${total}`;
}

/** The client-side acceptance rule for a candidate's holdout numbers. */
export function judgeCandidate({ holdout, refusals = [] }) {
  const refused = refusals.find((code) => LEARN_REFUSALS.includes(code)) ?? null;
  if (refused !== null) return { verdict: 'refused', refusal: refused };
  if (holdout.with < holdout.without) return { verdict: 'refused', refusal: SKILL_ERRORS.E_SKILL_NO_LIFT };
  return { verdict: 'candidate', refusal: null };
}

export function createLearnEntry({ transport, agentId } = {}) {
  if (!transport || typeof transport.requestEnvelope !== 'function') {
    fail(PLAYGROUND_ERRORS.CONFIG, 'the learn entry needs a transport');
  }
  requireString(agentId, 'agentId');

  let state = Object.freeze({
    phase: 'idle',
    runs: Object.freeze([]),
    selected: Object.freeze([]),
    candidate: null,
    verdict: 'idle',
    refusal: null,
    registeredDigest: null,
  });

  async function listHistory({ afterLsn = 0 } = {}) {
    requireInteger(afterLsn, 'afterLsn');
    const envelope = await transport.requestEnvelope({
      method: 'GET',
      path: `/agents/${seg(agentId)}/history?afterLsn=${afterLsn}`,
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

  function select(runIds) {
    requireArray(runIds, 'runIds');
    if (runIds.length === 0) fail(PLAYGROUND_ERRORS.ENTRY, 'select at least one run to induce from');
    const selected = [...new Set(runIds.map((id) => requireString(id, 'runIds[]')))];
    state = Object.freeze({ ...state, selected: Object.freeze(selected) });
    return state.selected;
  }

  async function induce({ context = null } = {}) {
    if (state.selected.length === 0) fail(PLAYGROUND_ERRORS.ENTRY, 'select at least one run before inducing');
    if (context !== null && !isPlainObject(context)) fail(PLAYGROUND_ERRORS.ENTRY, 'context is an object or null');
    const runIds = [...state.selected];
    const envelope = await transport.requestEnvelope({
      method: 'POST',
      path: '/skills/candidates:induce',
      body: { runIds, context },
      idempotencyKey: `induce:${digest({ agentId, runIds, context })}`,
    });
    const result = firstResult(envelope, 'induce');
    const raw = result.candidate;
    if (!isPlainObject(raw)) fail(PLAYGROUND_ERRORS.ENTRY, 'induce returns a candidate object');
    const candidateDigest = requireString(raw.digest, 'candidate.digest');
    const steps = requireArray(raw.steps, 'candidate.steps').map((step) => {
      if (!isPlainObject(step)) fail(PLAYGROUND_ERRORS.ENTRY, 'a candidate step is an object');
      if (!isPlainObject(step.support)) fail(PLAYGROUND_ERRORS.ENTRY, 'support is an object {yes, total}');
      const support = Object.freeze({ yes: step.support.yes, total: step.support.total });
      return Object.freeze({
        kind: requireString(step.kind, 'candidate.step.kind'),
        support,
        supportLabel: supportLabel(support),
      });
    });
    if (!isPlainObject(raw.holdout)) fail(PLAYGROUND_ERRORS.ENTRY, 'candidate.holdout is an object');
    const holdout = Object.freeze({
      with: rate(raw.holdout.with, 'holdout.with'),
      without: rate(raw.holdout.without, 'holdout.without'),
    });
    const refusals = raw.refusals === undefined ? [] : requireArray(raw.refusals, 'candidate.refusals');
    const contexts = raw.contexts === undefined ? [] : requireArray(raw.contexts, 'candidate.contexts');
    const judged = judgeCandidate({ holdout, refusals });
    const candidate = Object.freeze({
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

  async function register({ reviewToken, evidence } = {}) {
    if (state.candidate === null || state.verdict !== 'candidate') {
      fail(PLAYGROUND_ERRORS.ENTRY, 'only a candidate with lift and no refusal can be registered', {
        verdict: state.verdict,
        refusal: state.refusal,
      });
    }
    if (typeof reviewToken !== 'string' || reviewToken.length === 0) {
      fail(PLAYGROUND_ERRORS.REVIEW_TOKEN, 'registration needs a human review token');
    }
    if (!isPlainObject(evidence) || Object.keys(evidence).length === 0) {
      fail(PLAYGROUND_ERRORS.ENTRY, 'registration carries the holdout evidence object');
    }
    const envelope = await transport.requestEnvelope({
      method: 'POST',
      path: `/skills/${seg(state.candidate.digest)}:register`,
      body: { reviewToken, evidence },
    });
    const result = firstResult(envelope, 'register');
    const registeredDigest = requireString(result.digest, 'registered digest');
    state = Object.freeze({ ...state, verdict: 'registered', registeredDigest });
    return Object.freeze({ digest: registeredDigest, verified: registeredDigest === state.candidate.digest });
  }

  return {
    getState: () => state,
    listHistory,
    select,
    induce,
    register,
  };
}
