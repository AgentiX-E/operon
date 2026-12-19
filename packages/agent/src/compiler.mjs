// Planning, compilation, diagnosis, bounded repair, and capability resolution.
//
// A planner is a pure port: it proposes steps, and this module turns the draft
// into a definition, reports every structural defect with a path, applies only
// bounded deterministic repairs, and resolves tool/skill references against a
// registry. Nothing here calls a model, reads a clock, or mutates its input.

import { TASK_KINDS } from '@agentix-e/operon-specs';
import { hash } from './hash.mjs';

export const COMPILER_ERRORS = Object.freeze({
  E_DEF_SCHEMA: 'E_DEF_SCHEMA',
  E_DEF_EMPTY: 'E_DEF_EMPTY',
  E_DEF_UNKNOWN_KIND: 'E_DEF_UNKNOWN_KIND',
  E_DEF_DUP_ID: 'E_DEF_DUP_ID',
  E_DEF_MISSING_FIELD: 'E_DEF_MISSING_FIELD',
  E_DEF_BAD_VERSION: 'E_DEF_BAD_VERSION',
  E_PLAN_SCHEMA: 'E_PLAN_SCHEMA',
  E_REPLAN_CAP: 'E_REPLAN_CAP',
  E_STEP_UNKNOWN_TOOL: 'E_STEP_UNKNOWN_TOOL',
  E_STEP_UNKNOWN_SKILL: 'E_STEP_UNKNOWN_SKILL',
});

export class CompileError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'CompileError';
    this.code = code;
    this.details = details;
  }
}

const clone = (value) => JSON.parse(JSON.stringify(value));
const DEFAULT_DOCUMENT = Object.freeze({ dsl: '1.1.0', namespace: 'operon.agent', name: 'plan', version: '1' });

/** Turn a planner draft { goal, steps } into a normalized OWS-shaped definition. */
export function planToDefinition(draft, overrides = {}) {
  if (draft === null || typeof draft !== 'object' || Array.isArray(draft)) {
    throw new CompileError(COMPILER_ERRORS.E_PLAN_SCHEMA, 'draft must be an object with goal and steps');
  }
  if (typeof draft.goal !== 'string' || draft.goal.trim().length === 0) {
    throw new CompileError(COMPILER_ERRORS.E_PLAN_SCHEMA, 'draft.goal must be a non-empty string');
  }
  if (!Array.isArray(draft.steps)) {
    throw new CompileError(COMPILER_ERRORS.E_PLAN_SCHEMA, 'draft.steps must be an array');
  }
  const steps = draft.steps.map((step, index) => {
    if (step === null || typeof step !== 'object' || Array.isArray(step)) {
      throw new CompileError(COMPILER_ERRORS.E_PLAN_SCHEMA, `draft.steps[${index}] must be an object`);
    }
    const out = { id: step.id ?? `step-${index + 1}`, kind: step.kind ?? 'call' };
    for (const key of ['tool', 'args', 'event', 'value', 'use']) {
      if (step[key] !== undefined) out[key] = clone(step[key]);
    }
    return out;
  });
  return {
    document: {
      dsl: overrides.dsl ?? DEFAULT_DOCUMENT.dsl,
      namespace: overrides.namespace ?? DEFAULT_DOCUMENT.namespace,
      name: overrides.name ?? DEFAULT_DOCUMENT.name,
      version: overrides.version ?? DEFAULT_DOCUMENT.version,
    },
    input: draft.input ?? { goal: draft.goal },
    do: steps,
  };
}

/** List every structural defect. Each entry names code, path, message and repairability. */
export function diagnose(definition) {
  const issues = [];
  if (definition === null || typeof definition !== 'object' || Array.isArray(definition)) {
    return [{ code: COMPILER_ERRORS.E_DEF_SCHEMA, path: '$', message: 'definition must be an object', repairable: false }];
  }
  if (definition.document === null || typeof definition.document !== 'object' || Array.isArray(definition.document)) {
    issues.push({ code: COMPILER_ERRORS.E_DEF_SCHEMA, path: 'document', message: 'document must be an object', repairable: true });
  } else {
    for (const field of ['namespace', 'name', 'version']) {
      if (typeof definition.document[field] !== 'string' || definition.document[field].length === 0) {
        issues.push({ code: COMPILER_ERRORS.E_DEF_SCHEMA, path: `document.${field}`, message: `document.${field} is required`, repairable: true });
      }
    }
    if (definition.document.dsl !== '1.1.0') {
      issues.push({ code: COMPILER_ERRORS.E_DEF_BAD_VERSION, path: 'document.dsl', message: 'dsl must be 1.1.0', repairable: true });
    }
  }
  if (!Array.isArray(definition.do)) {
    issues.push({ code: COMPILER_ERRORS.E_DEF_SCHEMA, path: 'do', message: 'do must be an array of steps', repairable: false });
    return issues;
  }
  if (definition.do.length === 0) {
    issues.push({ code: COMPILER_ERRORS.E_DEF_EMPTY, path: 'do', message: 'definition has no steps', repairable: false });
    return issues;
  }
  const seen = new Set();
  definition.do.forEach((step, index) => {
    const path = `do[${index}]`;
    if (step === null || typeof step !== 'object' || Array.isArray(step)) {
      issues.push({ code: COMPILER_ERRORS.E_DEF_SCHEMA, path, message: 'step must be an object', repairable: true });
      return;
    }
    if (typeof step.id !== 'string' || step.id.length === 0) {
      issues.push({ code: COMPILER_ERRORS.E_DEF_MISSING_FIELD, path: `${path}.id`, message: 'step needs an id', repairable: true });
    } else if (seen.has(step.id)) {
      issues.push({ code: COMPILER_ERRORS.E_DEF_DUP_ID, path: `${path}.id`, message: `duplicate step id ${step.id}`, repairable: true });
    } else {
      seen.add(step.id);
    }
    if (!TASK_KINDS.includes(step.kind)) {
      issues.push({ code: COMPILER_ERRORS.E_DEF_UNKNOWN_KIND, path: `${path}.kind`, message: `unknown task kind ${step.kind}`, repairable: true });
      return;
    }
    if (step.kind === 'call' && (typeof step.tool !== 'string' || step.tool.length === 0)) {
      issues.push({ code: COMPILER_ERRORS.E_DEF_MISSING_FIELD, path: `${path}.tool`, message: 'call needs a tool', repairable: true });
    }
    if (step.kind === 'emit' && (typeof step.event !== 'string' || step.event.length === 0)) {
      issues.push({ code: COMPILER_ERRORS.E_DEF_MISSING_FIELD, path: `${path}.event`, message: 'emit needs an event', repairable: true });
    }
    if (step.kind === 'set' && !Object.hasOwn(step, 'value')) {
      issues.push({ code: COMPILER_ERRORS.E_DEF_MISSING_FIELD, path: `${path}.value`, message: 'set needs a value', repairable: true });
    }
  });
  return issues;
}

/** Compile a clean definition into a flat instruction list bound by a digest. */
export function compileDraft(definition) {
  const issues = diagnose(definition);
  if (issues.length > 0) return { ok: false, diagnostics: issues };
  const program = {
    dsl: definition.document.dsl,
    digest: hash(definition),
    instructions: definition.do.map((step, pc) => Object.freeze({ pc, id: step.id, kind: step.kind, ...clone(step) })),
  };
  return { ok: true, program: Object.freeze({ ...program, instructions: Object.freeze(program.instructions) }) };
}

/**
 * Bounded, deterministic repair. Each round fixes only repairable diagnostics
 * and records what it did; after maxRounds or maxEdits the remaining defects
 * are returned rather than looping.
 */
export function repairDefinition(definition, { maxRounds = 3, maxEdits = 10 } = {}) {
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || !Number.isInteger(maxEdits) || maxEdits < 1) {
    throw new CompileError(COMPILER_ERRORS.E_PLAN_SCHEMA, 'maxRounds and maxEdits must be positive integers');
  }
  let current = clone(definition);
  const rounds = [];
  let edits = 0;
  let remaining = diagnose(current);

  for (let round = 1; round <= maxRounds && remaining.length > 0; round += 1) {
    const applied = [];
    if (remaining.every((issue) => !issue.repairable)) break;
    if (remaining.some((issue) => issue.path === 'document')) {
      current.document = { ...DEFAULT_DOCUMENT };
      applied.push({ action: 'document.defaults' });
      edits += 1;
    } else if (remaining.some((issue) => issue.path.startsWith('document.'))) {
      current.document = { ...DEFAULT_DOCUMENT, ...current.document };
      for (const field of ['namespace', 'name', 'version']) {
        if (typeof current.document[field] !== 'string' || current.document[field].length === 0) {
          current.document[field] = DEFAULT_DOCUMENT[field];
          applied.push({ action: 'document.default', path: `document.${field}` });
          edits += 1;
        }
      }
      if (remaining.some((issue) => issue.code === COMPILER_ERRORS.E_DEF_BAD_VERSION)) {
        current.document.dsl = '1.1.0';
        applied.push({ action: 'document.dsl', value: '1.1.0' });
        edits += 1;
      }
    }
    if (Array.isArray(current.do)) {
      const seen = new Set();
      const kept = [];
      current.do.forEach((step, index) => {
        if (step === null || typeof step !== 'object' || Array.isArray(step)) {
          applied.push({ action: 'drop', path: `do[${index}]`, reason: 'not-an-object' });
          edits += 1;
          return;
        }
        if (typeof step.id !== 'string' || step.id.length === 0) {
          step.id = `step-${index + 1}`;
          applied.push({ action: 'assign-id', path: `do[${index}]`, id: step.id });
          edits += 1;
        }
        if (seen.has(step.id)) {
          let n = 2;
          while (seen.has(`${step.id}-${n}`)) n += 1;
          const renamed = `${step.id}-${n}`;
          applied.push({ action: 'rename-id', path: `do[${index}]`, from: step.id, to: renamed });
          step.id = renamed;
          edits += 1;
        }
        if (!TASK_KINDS.includes(step.kind)) {
          applied.push({ action: 'drop', path: `do[${index}]`, reason: 'unknown-kind', kind: step.kind });
          edits += 1;
          return;
        }
        if (step.kind === 'call' && (typeof step.tool !== 'string' || step.tool.length === 0)) {
          applied.push({ action: 'drop', path: `do[${index}]`, reason: 'call-without-tool' });
          edits += 1;
          return;
        }
        if (step.kind === 'emit' && (typeof step.event !== 'string' || step.event.length === 0)) {
          applied.push({ action: 'drop', path: `do[${index}]`, reason: 'emit-without-event' });
          edits += 1;
          return;
        }
        if (step.kind === 'set' && !Object.hasOwn(step, 'value')) {
          applied.push({ action: 'drop', path: `do[${index}]`, reason: 'set-without-value' });
          edits += 1;
          return;
        }
        seen.add(step.id);
        kept.push(step);
      });
      current.do = kept;
    }
    rounds.push({ round, applied });
    remaining = diagnose(current);
    if (edits >= maxEdits) break;
  }
  return { ok: remaining.length === 0, definition: current, rounds, remaining, edits };
}

const names = (list, key) => new Set((list ?? []).map((item) => (typeof item === 'string' ? item : item?.[key])));

/** Resolve tool and skill references against a registry. */
export function resolveCapabilities(definition, registry = {}) {
  const reg = registry ?? {};
  const tools = names(reg.tools, 'name');
  const skills = names(reg.skills, 'id');
  const bindings = [];
  const missing = [];
  const steps = Array.isArray(definition?.do) ? definition.do : [];
  for (const step of steps) {
    if (step === null || typeof step !== 'object') continue;
    if (typeof step.tool === 'string' && step.tool.length > 0 && !tools.has(step.tool)) {
      missing.push({ stepId: step.id ?? null, kind: 'tool', name: step.tool, code: COMPILER_ERRORS.E_STEP_UNKNOWN_TOOL });
    }
    if (typeof step.use === 'string' && step.use.length > 0 && !skills.has(step.use)) {
      missing.push({ stepId: step.id ?? null, kind: 'skill', name: step.use, code: COMPILER_ERRORS.E_STEP_UNKNOWN_SKILL });
    }
    bindings.push({
      stepId: step.id ?? null,
      ...(typeof step.tool === 'string' ? { tool: step.tool } : {}),
      ...(typeof step.use === 'string' ? { skill: step.use } : {}),
    });
  }
  return { resolved: missing.length === 0, bindings, missing };
}

/** Directional replanning with a generation cap: the event count is generations - 1. */
export function replan(generation, { reason = 'goal-unsatisfied', maxGenerations = 3 } = {}) {
  if (!Number.isInteger(generation) || generation < 1) {
    throw new CompileError(COMPILER_ERRORS.E_PLAN_SCHEMA, 'generation must be a positive integer');
  }
  if (!Number.isInteger(maxGenerations) || maxGenerations < 1) {
    throw new CompileError(COMPILER_ERRORS.E_PLAN_SCHEMA, 'maxGenerations must be a positive integer');
  }
  if (generation >= maxGenerations) {
    return { ok: false, code: COMPILER_ERRORS.E_REPLAN_CAP, generation, maxGenerations };
  }
  return { ok: true, generation: generation + 1, reason };
}
