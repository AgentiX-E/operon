// Assembly: createAgent wires ports into a frozen agent surface, and
// createWorker wraps an agent with a lease and a CAS-shaped advance that
// appends every executed step to the append-only behaviour history.

import { DecisionGuard, parseVerdict } from './verdict.mjs';
import { planToDefinition, compileDraft, diagnose, repairDefinition, resolveCapabilities, replan } from './compiler.mjs';
import { interpretStep, runGates, commitBatch } from './loop.mjs';
import { createAskEnvelope, validateAskEnvelope, AskSession } from './askuser.mjs';
import { toEvents, foldAgUiEvents, applyJsonPatch } from './agui.mjs';
import { ReviewStore } from './review.mjs';

export class AgentConfigError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'AgentConfigError';
    this.code = 'E_AGENT_CONFIG';
    this.details = details;
  }
}

const validHistory = (h) => h && typeof h.append === 'function' && typeof h.read === 'function'
  && typeof h.head === 'function' && typeof h.verify === 'function';

/**
 * createAgent({ workflow, sandbox, history, skillIndex?, memory?, limits?, guard? })
 * required ports: workflow, sandbox, history. skillIndex and memory are optional
 * and injected; the agent never imports the skills package.
 */
export function createAgent(config) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new AgentConfigError('config must be an object');
  }
  const missing = [];
  if (!config.workflow || typeof config.workflow.start !== 'function' || typeof config.workflow.inspect !== 'function') {
    missing.push('workflow');
  }
  if (!config.sandbox || typeof config.sandbox.run !== 'function') missing.push('sandbox');
  if (!validHistory(config.history)) missing.push('history');
  if (missing.length > 0) throw new AgentConfigError(`missing required ports: ${missing.join(', ')}`, { missing });

  const access = config.access ?? null;
  if (access !== null && (typeof access !== 'object' || typeof access.plan !== 'function'
    || typeof access.projection !== 'function')) {
    throw new AgentConfigError('access must be a pre-plan gate with plan and projection');
  }

  const guard = config.guard instanceof DecisionGuard ? config.guard : new DecisionGuard(config.guard ?? {});
  const limits = Object.freeze({
    maxReplan: config.limits?.maxReplan ?? 3,
    maxSteps: config.limits?.maxSteps ?? 32,
    maxToolCalls: config.limits?.maxToolCalls ?? 8,
  });

  return Object.freeze({
    workflow: config.workflow,
    sandbox: config.sandbox,
    history: config.history,
    skillIndex: config.skillIndex ?? null,
    memory: config.memory ?? null,
    access,
    limits,
    plan: planToDefinition,
    planTask(input) {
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
    parseVerdict,
    judge(text, options = {}) {
      const parsed = parseVerdict(text);
      if (!parsed.ok) return Object.freeze({ ok: false, error: parsed.error, decision: 'escalate', reason: 'invalid-verdict' });
      return Object.freeze({ ok: true, verdict: parsed.verdict, ...guard.decide(parsed.verdict, options) });
    },
    ask: Object.freeze({
      create: createAskEnvelope,
      validate: validateAskEnvelope,
      open: (envelope) => new AskSession(envelope),
    }),
    agui: Object.freeze({ toEvents, fold: foldAgUiEvents, applyPatch: applyJsonPatch }),
    review: () => new ReviewStore(),
  });
}

/**
 * createWorker({ agent, id?, leaseTicks? }) -> { id, lease(tick), advance(run, step, tick) }.
 * advance refuses a run leased to another worker, interprets the step purely,
 * and records the step in the behaviour history.
 */
export function createWorker({ agent, id = 'worker-1', leaseTicks = 30 } = {}) {
  if (!agent || typeof agent.interpretStep !== 'function' || !validHistory(agent.history)) {
    throw new AgentConfigError('createWorker needs an agent with interpretStep and history');
  }
  if (typeof id !== 'string' || id.length === 0) throw new AgentConfigError('worker id must be a non-empty string');
  if (!Number.isInteger(leaseTicks) || leaseTicks < 1) throw new AgentConfigError('leaseTicks must be a positive integer');

  return Object.freeze({
    id,
    lease(tick = 0) {
      return Object.freeze({ workerId: id, acquiredAtTick: tick, expiresAtTick: tick + leaseTicks });
    },
    advance(run, step, tick = 0) {
      if (run === null || typeof run !== 'object' || run.state === null || typeof run.state !== 'object') {
        return { ok: false, code: 'E_WORKER_RUN', reason: 'run.state is required' };
      }
      if (run.workerId && run.workerId !== id) {
        return { ok: false, code: 'E_WORKER_LEASE', reason: 'run is leased to another worker', owner: run.workerId };
      }
      const out = agent.interpretStep(run.state, step, run.program ?? null);
      if (out.fault) return { ok: false, fault: out.fault };
      const entry = {
        runId: run.runId ?? 'run',
        generation: Number.isInteger(run.generation) ? run.generation : 1,
        parentLsn: agent.history.head().digest,
        kind: 'step',
        taskPath: String(step.id ?? step.kind),
        tool: String(step.tool ?? ''),
        outcome: out.effect.type,
        tick,
        actor: id,
      };
      const recorded = agent.history.append(entry);
      if (!recorded.ok) return { ok: false, code: recorded.error, field: recorded.field };
      return { ok: true, state: out.state, effect: out.effect, done: out.done, lsn: recorded.lsn };
    },
  });
}
