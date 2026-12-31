// Assembly: createAgent wires ports into a frozen agent surface, and
// createWorker wraps an agent with a lease and a CAS-shaped advance that
// appends every executed step to the append-only behaviour history.

import { DecisionGuard, parseVerdict } from './verdict.js';
import { planToDefinition, compileDraft, diagnose, repairDefinition, resolveCapabilities, replan } from './compiler.js';
import { interpretStep, runGates, commitBatch } from './loop.js';
import { executeEffect } from './execute.js';
import type { EffectExecutionOptions } from './execute.js';
import { createAskEnvelope, validateAskEnvelope, AskSession } from './askuser.js';
import { toEvents, foldAgUiEvents, applyJsonPatch, forkViews } from './agui.js';
import { ReviewStore } from './review.js';
import { isOakKernelPort, projectOakTools } from './oak.js';
import type { AgentConfig, BehaviorRecord, OakKernelPort } from '@agentix-e/operon-specs';
import type { Observability } from '../observability/emit.js';
import type {
  AskEnvelope, CompiledProgram, FrozenAgent, LoopState, PreplanGate,
  PreplanPlanInput, PreplanPlanResult,
} from './types.js';

export class AgentConfigError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'AgentConfigError';
    this.code = 'E_AGENT_CONFIG';
    this.details = details;
  }
}

const validHistory = (value: unknown): value is AgentConfig['history'] => {
  if (value === null || value === undefined) return false;
  if (typeof value !== 'object' && typeof value !== 'function') return false;
  const candidate = value as { append?: unknown; read?: unknown; head?: unknown; verify?: unknown };
  return typeof candidate.append === 'function' && typeof candidate.read === 'function'
    && typeof candidate.head === 'function' && typeof candidate.verify === 'function';
};

/**
 * createAgent({ workflow, sandbox, history, skillIndex?, memory?, limits?, guard? })
 * required ports: workflow, sandbox, history. skillIndex and memory are optional
 * and injected; the agent never imports the skills package.
 */
export function createAgent(config: unknown): FrozenAgent {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new AgentConfigError('config must be an object');
  }
  const record = config as Record<string, unknown>;
  const missing: string[] = [];
  const workflow = record.workflow;
  if (!workflow || typeof (workflow as { start?: unknown }).start !== 'function'
    || typeof (workflow as { inspect?: unknown }).inspect !== 'function') {
    missing.push('workflow');
  }
  const sandbox = record.sandbox;
  if (!sandbox || typeof (sandbox as { run?: unknown }).run !== 'function') missing.push('sandbox');
  const history = record.history;
  if (!validHistory(history)) missing.push('history');
  if (missing.length > 0) throw new AgentConfigError(`missing required ports: ${missing.join(', ')}`, { missing });

  const accessRaw = record.access ?? null;
  if (accessRaw !== null && (typeof accessRaw !== 'object'
    || typeof (accessRaw as { plan?: unknown }).plan !== 'function'
    || typeof (accessRaw as { projection?: unknown }).projection !== 'function')) {
    throw new AgentConfigError('access must be a pre-plan gate with plan and projection');
  }
  const access = accessRaw as PreplanGate | null;

  const oakRaw = record.oak ?? null;
  if (oakRaw !== null && !isOakKernelPort(oakRaw)) {
    throw new AgentConfigError('oak must be an operon.oak.port/1 kernel port', { port: 'oak' });
  }
  const oak = oakRaw as OakKernelPort | null;

  const obsRaw = record.observability ?? null;
  if (obsRaw !== null && (typeof obsRaw !== 'object' || Array.isArray(obsRaw)
    || typeof (obsRaw as { veto?: unknown }).veto !== 'function'
    || typeof (obsRaw as { event?: unknown }).event !== 'function'
    || typeof (obsRaw as { metric?: unknown }).metric !== 'function'
    || typeof (obsRaw as { now?: unknown }).now !== 'function')) {
    throw new AgentConfigError('observability must be an observability facade', { port: 'observability' });
  }
  const observability = obsRaw as Observability | null;

  const guard = record.guard instanceof DecisionGuard
    ? record.guard
    : new DecisionGuard((record.guard ?? {}) as ConstructorParameters<typeof DecisionGuard>[0]);
  const rawLimits = (record.limits ?? {}) as {
    maxReplan?: number | undefined;
    maxSteps?: number | undefined;
    maxToolCalls?: number | undefined;
  };
  const limits = Object.freeze({
    maxReplan: rawLimits.maxReplan ?? 3,
    maxSteps: rawLimits.maxSteps ?? 32,
    maxToolCalls: rawLimits.maxToolCalls ?? 8,
  });

  const agent: FrozenAgent = {
    workflow: workflow as AgentConfig['workflow'],
    sandbox: sandbox as AgentConfig['sandbox'],
    history: history as AgentConfig['history'],
    skillIndex: (record.skillIndex ?? null) as AgentConfig['skillIndex'] | null,
    memory: (record.memory ?? null) as AgentConfig['memory'] | null,
    oak,
    oakTools(): readonly ReturnType<typeof projectOakTools>[number][] {
      return oak === null ? Object.freeze([]) : projectOakTools(oak);
    },
    access,
    limits,
    plan: planToDefinition,
    planTask(input: PreplanPlanInput): PreplanPlanResult {
      if (access === null) throw new AgentConfigError('agent has no access gate');
      return access.plan(input);
    },
    compile: compileDraft,
    diagnose,
    repair: repairDefinition,
    resolve: resolveCapabilities,
    replan,
    interpretStep,
    runGates,
    commitBatch,
    executeEffect: (effect: unknown, options?: EffectExecutionOptions) => executeEffect(
      {
        sandbox: sandbox as AgentConfig['sandbox'],
        workflow: workflow as AgentConfig['workflow'],
        ...(oak === null ? {} : { oak }),
      },
      effect,
      observability === null ? (options ?? {}) : { ...(options ?? {}), observability },
    ),
    parseVerdict,
    judge(text: string, options: Record<string, unknown> = {}): Record<string, unknown> {
      const parsed = parseVerdict(text);
      if (!parsed.ok) {
        if (observability !== null) {
          observability.event('verdict.parsed', {
            'operon.validation.kind': 'verdict_parse', 'operon.validation.code': parsed.error,
          });
          observability.metric('operon.validation.failures', 1, {
            'operon.validation.kind': 'verdict_parse', 'operon.validation.code': parsed.error,
          });
        }
        return Object.freeze({ ok: false, error: parsed.error, decision: 'escalate', reason: 'invalid-verdict' });
      }
      if (observability !== null) {
        observability.event('verdict.parsed', {
          'operon.verdict.status': parsed.verdict.status, 'operon.verdict.score': parsed.verdict.score,
        });
      }
      return Object.freeze({
        ok: true,
        verdict: parsed.verdict,
        ...guard.decide(parsed.verdict, options as Parameters<DecisionGuard['decide']>[1]),
      });
    },
    ask: Object.freeze({
      create: createAskEnvelope,
      validate: validateAskEnvelope,
      open: (envelope: AskEnvelope) => new AskSession(envelope),
    }),
    agui: Object.freeze({ toEvents, fold: foldAgUiEvents, applyPatch: applyJsonPatch, forks: forkViews }),
    review: () => new ReviewStore(),
  };
  return Object.freeze(agent);
}

interface WorkerLease {
  readonly workerId: string;
  readonly acquiredAtTick: number;
  readonly expiresAtTick: number;
}

interface WorkerAdvanceResult {
  ok: boolean;
  code?: string | undefined;
  reason?: string | undefined;
  owner?: unknown;
  fault?: string | undefined;
  state?: LoopState;
  effect?: Record<string, unknown> | null;
  done?: boolean;
  lsn?: number | undefined;
  field?: string | undefined;
}

interface Worker {
  readonly id: string;
  lease(tick?: number): WorkerLease;
  advance(run: unknown, step: unknown, tick?: number): WorkerAdvanceResult;
}

interface WorkerOptions {
  agent?: unknown;
  id?: string | undefined;
  leaseTicks?: number | undefined;
}

interface WorkerAgent {
  interpretStep: typeof interpretStep;
  history: AgentConfig['history'];
}

const validWorkerAgent = (value: unknown): value is WorkerAgent => {
  if (!value) return false;
  if (typeof value !== 'object' && typeof value !== 'function') return false;
  const candidate = value as { interpretStep?: unknown; history?: unknown };
  return typeof candidate.interpretStep === 'function' && validHistory(candidate.history);
};

/**
 * createWorker({ agent, id?, leaseTicks? }) -> { id, lease(tick), advance(run, step, tick) }.
 * advance refuses a run leased to another worker, interprets the step purely,
 * and records the step in the behaviour history.
 */
export function createWorker({ agent, id = 'worker-1', leaseTicks = 30 }: WorkerOptions = {}): Worker {
  if (!validWorkerAgent(agent)) {
    throw new AgentConfigError('createWorker needs an agent with interpretStep and history');
  }
  if (typeof id !== 'string' || id.length === 0) throw new AgentConfigError('worker id must be a non-empty string');
  if (!Number.isInteger(leaseTicks) || leaseTicks < 1) throw new AgentConfigError('leaseTicks must be a positive integer');

  const worker: Worker = {
    id,
    lease(tick = 0): WorkerLease {
      return Object.freeze({ workerId: id, acquiredAtTick: tick, expiresAtTick: tick + leaseTicks });
    },
    advance(run: unknown, step: unknown, tick = 0): WorkerAdvanceResult {
      if (run === null || typeof run !== 'object') {
        return { ok: false, code: 'E_WORKER_RUN', reason: 'run.state is required' };
      }
      const runRecord = run as Record<string, unknown>;
      if (runRecord.state === null || typeof runRecord.state !== 'object') {
        return { ok: false, code: 'E_WORKER_RUN', reason: 'run.state is required' };
      }
      if (runRecord.workerId && runRecord.workerId !== id) {
        return { ok: false, code: 'E_WORKER_LEASE', reason: 'run is leased to another worker', owner: runRecord.workerId };
      }
      const out = agent.interpretStep(
        runRecord.state,
        step,
        (runRecord.program ?? null) as CompiledProgram | null,
      );
      if (out.fault) return { ok: false, fault: out.fault };
      const effect = out.effect as Record<string, unknown>;
      const stepRecord = step as { id?: unknown; kind?: unknown; tool?: unknown };
      const entry: BehaviorRecord = {
        runId: (runRecord.runId ?? 'run') as string,
        generation: Number.isInteger(runRecord.generation) ? (runRecord.generation as number) : 1,
        parentLsn: agent.history.head().digest,
        kind: 'step',
        taskPath: String(stepRecord.id ?? stepRecord.kind),
        tool: String(stepRecord.tool ?? ''),
        outcome: effect.type as string,
        tick,
        actor: id,
      };
      const recorded = agent.history.append(entry);
      if (!recorded.ok) return { ok: false, code: recorded.error, field: recorded.field };
      return { ok: true, state: out.state, effect, done: out.done, lsn: recorded.lsn };
    },
  };
  return Object.freeze(worker);
}
