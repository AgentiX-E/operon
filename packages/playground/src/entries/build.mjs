// Entry 1: conversational build.
//
// The client does not plan, compile, validate or repair; it calls the agent's
// documented routes, reads the four read-only projections, and turns them into
// one of the states the build surface can render. Diagnostics and repair stay
// side by side: the state carries both the remaining diagnostics and the
// generation that produced them.

import { PLAYGROUND_ERRORS, fail } from '../errors.mjs';
import { digest } from '../hash.mjs';
import { firstResult, isPlainObject, optionalString, requireArray, requireInteger, requireString } from './shared.mjs';

export const BUILD_PHASES = Object.freeze([
  'idle', 'planning', 'diagnostics', 'repair-exhausted', 'resolution-failed', 'frozen', 'unmet',
]);

export const BUILD_ACTIONS = Object.freeze({
  idle: Object.freeze([]),
  planning: Object.freeze(['cancel']),
  diagnostics: Object.freeze(['edit', 'replan']),
  'repair-exhausted': Object.freeze(['edit-goal', 'edit-tools', 'abandon']),
  'resolution-failed': Object.freeze(['register-tool', 'delete-step']),
  frozen: Object.freeze(['trigger-run', 'export']),
  unmet: Object.freeze(['view-plan-diff', 'rollback']),
});

export function actionsFor(phase) {
  if (!(phase in BUILD_ACTIONS)) fail(PLAYGROUND_ERRORS.ENTRY, `unknown build phase ${phase}`, { phase });
  return BUILD_ACTIONS[phase];
}

const seg = (value) => encodeURIComponent(value);

export function createBuildEntry({ transport, agentId, sessionId } = {}) {
  if (!transport || typeof transport.requestEnvelope !== 'function') {
    fail(PLAYGROUND_ERRORS.CONFIG, 'the build entry needs a transport');
  }
  requireString(agentId, 'agentId');
  requireString(sessionId, 'sessionId');

  let state = Object.freeze({
    phase: 'idle',
    runId: null,
    usedTokens: 0,
    generation: 0,
    definitionDigest: null,
    diagnostics: Object.freeze([]),
    repairRounds: 0,
    steps: Object.freeze([]),
  });

  async function submit(goal) {
    requireString(goal, 'goal');
    const envelope = await transport.requestEnvelope({
      method: 'POST',
      path: `/agents/${seg(agentId)}/sessions/${seg(sessionId)}/messages`,
      body: { goal },
      idempotencyKey: `msg:${digest({ agentId, sessionId, goal })}`,
    });
    const result = firstResult(envelope, 'submit');
    const usedTokens = 'usedTokens' in result ? requireInteger(result.usedTokens, 'usedTokens') : 0;
    state = Object.freeze({
      phase: 'planning',
      runId: requireString(result.runId, 'runId'),
      usedTokens,
      generation: 0,
      definitionDigest: null,
      diagnostics: Object.freeze([]),
      repairRounds: 0,
      steps: Object.freeze([]),
    });
    return state;
  }

  async function inspect(runId = state.runId) {
    requireString(runId, 'runId');
    const at = `/runs/${seg(runId)}`;
    const [stepsEnv, diagnosticsEnv, definitionEnv, lineageEnv] = await Promise.all([
      transport.requestEnvelope({ method: 'GET', path: `${at}/steps` }),
      transport.requestEnvelope({ method: 'GET', path: `${at}/diagnostics` }),
      transport.requestEnvelope({ method: 'GET', path: `${at}/definition` }),
      transport.requestEnvelope({ method: 'GET', path: `${at}/lineage` }),
    ]);
    const stepsResult = firstResult(stepsEnv, 'steps');
    const steps = requireArray(stepsResult.steps, 'steps');
    const diagnosticsResult = firstResult(diagnosticsEnv, 'diagnostics');
    const diagnostics = requireArray(diagnosticsResult.items, 'diagnostics');
    const repairRounds = requireInteger(diagnosticsResult.repairRounds, 'repairRounds');
    if (typeof diagnosticsResult.repairExhausted !== 'boolean') {
      fail(PLAYGROUND_ERRORS.ENTRY, 'repairExhausted must be a boolean');
    }
    const unresolvedTools = diagnosticsResult.unresolvedTools === undefined
      ? []
      : requireArray(diagnosticsResult.unresolvedTools, 'unresolvedTools');
    const definitionResult = firstResult(definitionEnv, 'definition');
    const definitionDigest = optionalString(definitionResult.digest, 'definition.digest');
    const lineageResult = firstResult(lineageEnv, 'lineage');
    const generations = requireArray(lineageResult.generations, 'generations');
    const latest = generations.at(-1);
    let generation = 0;
    let verdict = null;
    if (latest !== undefined) {
      if (!isPlainObject(latest)) fail(PLAYGROUND_ERRORS.ENTRY, 'a lineage generation is an object');
      generation = requireInteger(latest.g, 'generation', { min: 1 });
      verdict = optionalString(latest.verdict, 'verdict');
    }

    let phase;
    if (unresolvedTools.length > 0) phase = 'resolution-failed';
    else if (diagnostics.length > 0) phase = diagnosticsResult.repairExhausted ? 'repair-exhausted' : 'diagnostics';
    else if (verdict === 'unmet') phase = 'unmet';
    else if (definitionDigest !== null) phase = 'frozen';
    else phase = 'planning';

    state = Object.freeze({
      phase,
      runId,
      usedTokens: state.usedTokens,
      generation,
      definitionDigest,
      diagnostics: Object.freeze([...diagnostics]),
      repairRounds,
      steps: Object.freeze([...steps]),
    });
    return state;
  }

  async function planDiff({ runId = state.runId, from, to } = {}) {
    requireString(runId, 'runId');
    requireInteger(from, 'from', { min: 1 });
    requireInteger(to, 'to', { min: 1 });
    if (from > to) fail(PLAYGROUND_ERRORS.ENTRY, 'plan diff ranges go forward', { from, to });
    const envelope = await transport.requestEnvelope({
      method: 'GET',
      path: `/runs/${seg(runId)}/plan-diff?from=${from}&to=${to}`,
    });
    const result = firstResult(envelope, 'plan diff');
    return Object.freeze({ from, to, changes: Object.freeze([...requireArray(result.changes, 'plan diff changes')]) });
  }

  async function trigger({ runId = state.runId, definitionDigest = state.definitionDigest } = {}) {
    requireString(runId, 'runId');
    requireString(definitionDigest, 'definitionDigest');
    const envelope = await transport.requestEnvelope({
      method: 'POST',
      path: '/runs',
      body: { runId, definitionDigest },
      idempotencyKey: `trigger:${digest({ runId, definitionDigest })}`,
    });
    return firstResult(envelope, 'trigger');
  }

  async function replan({ runId = state.runId, reason } = {}) {
    requireString(runId, 'runId');
    requireString(reason, 'reason');
    const envelope = await transport.requestEnvelope({
      method: 'POST',
      path: `/runs/${seg(runId)}/replan`,
      body: { reason },
    });
    return firstResult(envelope, 'replan');
  }

  return {
    getState: () => state,
    submit,
    inspect,
    planDiff,
    trigger,
    replan,
  };
}
