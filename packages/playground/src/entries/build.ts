// Entry 1: conversational build.
//
// The client does not plan, compile, validate or repair; it calls the agent's
// documented routes, reads the four read-only projections, and turns them into
// one of the states the build surface can render. Diagnostics and repair stay
// side by side: the state carries both the remaining diagnostics and the
// generation that produced them.

import { PLAYGROUND_ERRORS, fail } from '../errors.js';
import { isPlainObject } from '../guards.js';
import { digest } from '../hash.js';
import type { BuildEntry, BuildState, Transport } from '../types.js';
import { firstResult, optionalString, requireArray, requireInteger, requireString } from './shared.js';

export const BUILD_PHASES = Object.freeze([
  'idle', 'planning', 'diagnostics', 'repair-exhausted', 'resolution-failed', 'frozen', 'unmet',
] as const);

export const BUILD_ACTIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  idle: Object.freeze([]),
  planning: Object.freeze(['cancel']),
  diagnostics: Object.freeze(['edit', 'replan']),
  'repair-exhausted': Object.freeze(['edit-goal', 'edit-tools', 'abandon']),
  'resolution-failed': Object.freeze(['register-tool', 'delete-step']),
  frozen: Object.freeze(['trigger-run', 'export']),
  unmet: Object.freeze(['view-plan-diff', 'rollback']),
});

export function actionsFor(phase: string): readonly string[] {
  if (typeof phase !== 'string' || !(phase in BUILD_ACTIONS)) {
    fail(PLAYGROUND_ERRORS.ENTRY, `unknown build phase ${phase}`, { phase });
  }
  return BUILD_ACTIONS[phase]!;
}

const seg = (value: string): string => encodeURIComponent(value);

export function createBuildEntry(input: { transport: Transport; agentId: string; sessionId: string }): BuildEntry {
  const raw: unknown = input;
  const options: Record<string, unknown> = isPlainObject(raw) ? raw : {};
  const transport = options.transport as Partial<Transport> | undefined;
  if (!transport || typeof transport.requestEnvelope !== 'function') {
    fail(PLAYGROUND_ERRORS.CONFIG, 'the build entry needs a transport');
  }
  const client = transport as Transport;
  const agentId = requireString(options.agentId, 'agentId');
  const sessionId = requireString(options.sessionId, 'sessionId');

  let state: BuildState = Object.freeze({
    phase: 'idle',
    runId: null,
    usedTokens: 0,
    generation: 0,
    definitionDigest: null,
    diagnostics: Object.freeze([]),
    repairRounds: 0,
    steps: Object.freeze([]),
  });

  async function submit(goal: string): Promise<BuildState> {
    requireString(goal, 'goal');
    const envelope = await client.requestEnvelope({
      method: 'POST',
      path: `/agents/${seg(agentId)}/sessions/${seg(sessionId)}/messages`,
      body: { goal },
      idempotencyKey: `msg:${digest({ agentId, sessionId, goal })}`,
    });
    const result = firstResult(envelope, 'submit');
    const usedTokens = 'usedTokens' in result ? requireInteger(result.usedTokens, 'usedTokens') : 0;
    const runId = requireString(result.runId, 'runId');
    state = Object.freeze({
      phase: 'planning',
      runId,
      usedTokens,
      generation: 0,
      definitionDigest: null,
      diagnostics: Object.freeze([]),
      repairRounds: 0,
      steps: Object.freeze([]),
    });
    return state;
  }

  async function inspect(runIdInput: string | null | undefined = state.runId): Promise<BuildState> {
    const runId = requireString(runIdInput, 'runId');
    const at = `/runs/${seg(runId)}`;
    const [stepsEnv, diagnosticsEnv, definitionEnv, lineageEnv] = await Promise.all([
      client.requestEnvelope({ method: 'GET', path: `${at}/steps` }),
      client.requestEnvelope({ method: 'GET', path: `${at}/diagnostics` }),
      client.requestEnvelope({ method: 'GET', path: `${at}/definition` }),
      client.requestEnvelope({ method: 'GET', path: `${at}/lineage` }),
    ]);
    const stepsResult = firstResult(stepsEnv, 'steps');
    const steps = requireArray(stepsResult.steps, 'steps');
    const diagnosticsResult = firstResult(diagnosticsEnv, 'diagnostics');
    const diagnostics = requireArray(diagnosticsResult.items, 'diagnostics');
    const repairRounds = requireInteger(diagnosticsResult.repairRounds, 'repairRounds');
    if (typeof diagnosticsResult.repairExhausted !== 'boolean') {
      fail(PLAYGROUND_ERRORS.ENTRY, 'repairExhausted must be a boolean');
    }
    const repairExhausted = diagnosticsResult.repairExhausted;
    const unresolvedTools = diagnosticsResult.unresolvedTools === undefined
      ? []
      : requireArray(diagnosticsResult.unresolvedTools, 'unresolvedTools');
    const definitionResult = firstResult(definitionEnv, 'definition');
    const definitionDigest = optionalString(definitionResult.digest, 'definition.digest');
    const lineageResult = firstResult(lineageEnv, 'lineage');
    const generations = requireArray(lineageResult.generations, 'generations');
    const latest = generations.at(-1);
    let generation = 0;
    let verdict: string | null = null;
    if (latest !== undefined) {
      if (!isPlainObject(latest)) fail(PLAYGROUND_ERRORS.ENTRY, 'a lineage generation is an object');
      generation = requireInteger(latest.g, 'generation', { min: 1 });
      verdict = optionalString(latest.verdict, 'verdict');
    }

    let phase: string;
    if (unresolvedTools.length > 0) phase = 'resolution-failed';
    else if (diagnostics.length > 0) phase = repairExhausted ? 'repair-exhausted' : 'diagnostics';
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

  async function planDiff(input: { runId?: string | null; from: number; to: number }): Promise<{
    from: number;
    to: number;
    changes: readonly unknown[];
  }> {
    const { runId: runIdInput = state.runId, from, to } = input;
    const runId = requireString(runIdInput, 'runId');
    requireInteger(from, 'from', { min: 1 });
    requireInteger(to, 'to', { min: 1 });
    if (from > to) fail(PLAYGROUND_ERRORS.ENTRY, 'plan diff ranges go forward', { from, to });
    const envelope = await client.requestEnvelope({
      method: 'GET',
      path: `/runs/${seg(runId)}/plan-diff?from=${from}&to=${to}`,
    });
    const result = firstResult(envelope, 'plan diff');
    return Object.freeze({ from, to, changes: Object.freeze([...requireArray(result.changes, 'plan diff changes')]) });
  }

  async function trigger(input: { runId?: string | null; definitionDigest?: string | null } = {}): Promise<Record<string, unknown>> {
    const { runId: runIdInput = state.runId, definitionDigest: digestInput = state.definitionDigest } = input;
    const runId = requireString(runIdInput, 'runId');
    const definitionDigest = requireString(digestInput, 'definitionDigest');
    const envelope = await client.requestEnvelope({
      method: 'POST',
      path: '/runs',
      body: { runId, definitionDigest },
      idempotencyKey: `trigger:${digest({ runId, definitionDigest })}`,
    });
    return firstResult(envelope, 'trigger');
  }

  async function replan(input: { runId?: string | null; reason: string }): Promise<Record<string, unknown>> {
    const { runId: runIdInput = state.runId, reason } = input;
    const runId = requireString(runIdInput, 'runId');
    requireString(reason, 'reason');
    const envelope = await client.requestEnvelope({
      method: 'POST',
      path: `/runs/${seg(runId)}/replan`,
      body: { reason },
    });
    return firstResult(envelope, 'replan');
  }

  async function exportDefinition(input: { runId?: string | null } = {}): Promise<Record<string, unknown>> {
    const runId = requireString(input.runId ?? state.runId, 'runId');
    const envelope = await client.requestEnvelope({
      method: 'GET',
      path: `/runs/${seg(runId)}/export`,
    });
    return firstResult(envelope, 'export');
  }

  async function rollback(input: { runId?: string | null; toGeneration: number }): Promise<Record<string, unknown>> {
    const runId = requireString(input.runId ?? state.runId, 'runId');
    const toGeneration = requireInteger(input.toGeneration, 'toGeneration', { min: 1 });
    const envelope = await client.requestEnvelope({
      method: 'POST',
      path: `/runs/${seg(runId)}/rollback`,
      body: { toGeneration },
      idempotencyKey: `rollback:${digest({ runId, toGeneration })}`,
    });
    return firstResult(envelope, 'rollback');
  }

  return {
    getState: () => state,
    submit,
    inspect,
    planDiff,
    trigger,
    replan,
    exportDefinition,
    rollback,
  };
}
