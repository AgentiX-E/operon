// Planning, compilation, diagnosis, bounded repair, and capability resolution.
//
// A planner is a pure port: it proposes steps, and this module turns the draft
// into a definition, reports every structural defect with a path, applies only
// bounded deterministic repairs, and resolves tool/skill references against a
// registry. Nothing here calls a model, reads a clock, or mutates its input.

import { TASK_KINDS } from '@agentix-e/operon-specs';
import { hash } from './hash.js';
import type { CompiledProgram, Definition, Diagnostic } from './types.js';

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
} as const);

export class CompileError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'CompileError';
    this.code = code;
    this.details = details;
  }
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const DEFAULT_DOCUMENT = Object.freeze({ dsl: '1.1.0', namespace: 'operon.agent', name: 'plan', version: '1' });

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

type TaskKind = (typeof TASK_KINDS)[number];

const isTaskKind = (value: unknown): value is TaskKind => (
  typeof value === 'string' && TASK_KINDS.some((kind) => kind === value)
);

interface DocumentOverrides {
  dsl?: string | undefined;
  namespace?: string | undefined;
  name?: string | undefined;
  version?: string | undefined;
}

/** Turn a planner draft { goal, steps } into a normalized OWS-shaped definition. */
export function planToDefinition(draft: unknown, overrides: DocumentOverrides = {}): Definition {
  if (!isObject(draft)) {
    throw new CompileError(COMPILER_ERRORS.E_PLAN_SCHEMA, 'draft must be an object with goal and steps');
  }
  if (typeof draft.goal !== 'string' || draft.goal.trim().length === 0) {
    throw new CompileError(COMPILER_ERRORS.E_PLAN_SCHEMA, 'draft.goal must be a non-empty string');
  }
  if (!Array.isArray(draft.steps)) {
    throw new CompileError(COMPILER_ERRORS.E_PLAN_SCHEMA, 'draft.steps must be an array');
  }
  const steps = draft.steps.map((step: unknown, index: number): Record<string, unknown> => {
    if (!isObject(step)) {
      throw new CompileError(COMPILER_ERRORS.E_PLAN_SCHEMA, `draft.steps[${index}] must be an object`);
    }
    const out: Record<string, unknown> = { id: step.id ?? `step-${index + 1}`, kind: step.kind ?? 'call' };
    for (const key of ['tool', 'args', 'event', 'value', 'use', 'command', 'runtime', 'opId', 'skillDigest', 'limits'] as const) {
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
    input: (draft.input ?? { goal: draft.goal }) as Record<string, unknown>,
    do: steps,
  };
}

/** List every structural defect. Each entry names code, path, message and repairability. */
export function diagnose(definition: unknown): Diagnostic[] {
  const issues: Diagnostic[] = [];
  if (!isObject(definition)) {
    return [{ code: COMPILER_ERRORS.E_DEF_SCHEMA, path: '$', message: 'definition must be an object', repairable: false }];
  }
  const document = definition.document;
  if (!isObject(document)) {
    issues.push({ code: COMPILER_ERRORS.E_DEF_SCHEMA, path: 'document', message: 'document must be an object', repairable: true });
  } else {
    for (const field of ['namespace', 'name', 'version'] as const) {
      const value = document[field];
      if (typeof value !== 'string' || value.length === 0) {
        issues.push({ code: COMPILER_ERRORS.E_DEF_SCHEMA, path: `document.${field}`, message: `document.${field} is required`, repairable: true });
      }
    }
    if (document.dsl !== '1.1.0') {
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
  const seen = new Set<string>();
  const steps: readonly unknown[] = definition.do;
  steps.forEach((step: unknown, index: number) => {
    const path = `do[${index}]`;
    if (!isObject(step)) {
      issues.push({ code: COMPILER_ERRORS.E_DEF_SCHEMA, path, message: 'step must be an object', repairable: true });
      return;
    }
    const id = step.id;
    if (typeof id !== 'string' || id.length === 0) {
      issues.push({ code: COMPILER_ERRORS.E_DEF_MISSING_FIELD, path: `${path}.id`, message: 'step needs an id', repairable: true });
    } else if (seen.has(id)) {
      issues.push({ code: COMPILER_ERRORS.E_DEF_DUP_ID, path: `${path}.id`, message: `duplicate step id ${id}`, repairable: true });
    } else {
      seen.add(id);
    }
    const kind = step.kind;
    if (!isTaskKind(kind)) {
      issues.push({ code: COMPILER_ERRORS.E_DEF_UNKNOWN_KIND, path: `${path}.kind`, message: `unknown task kind ${kind as string}`, repairable: true });
      return;
    }
    const tool = step.tool;
    if (kind === 'call' && (typeof tool !== 'string' || tool.length === 0)) {
      issues.push({ code: COMPILER_ERRORS.E_DEF_MISSING_FIELD, path: `${path}.tool`, message: 'call needs a tool', repairable: true });
    }
    const event = step.event;
    if (kind === 'emit' && (typeof event !== 'string' || event.length === 0)) {
      issues.push({ code: COMPILER_ERRORS.E_DEF_MISSING_FIELD, path: `${path}.event`, message: 'emit needs an event', repairable: true });
    }
    if (kind === 'set' && !Object.hasOwn(step, 'value')) {
      issues.push({ code: COMPILER_ERRORS.E_DEF_MISSING_FIELD, path: `${path}.value`, message: 'set needs a value', repairable: true });
    }
  });
  return issues;
}

type CompileResult =
  | { ok: false; diagnostics: Diagnostic[] }
  | { ok: true; program: CompiledProgram };

/** Compile a clean definition into a flat instruction list bound by a digest. */
export function compileDraft(definition: unknown): CompileResult {
  const issues = diagnose(definition);
  if (issues.length > 0) return { ok: false, diagnostics: issues };
  const def = definition as Definition;
  const program: CompiledProgram = {
    dsl: def.document.dsl,
    digest: hash(def),
    instructions: def.do.map((step, pc) => {
      const instruction: CompiledProgram['instructions'][number] = Object.freeze({
        pc,
        id: step.id as string,
        kind: step.kind as string,
        ...clone(step),
      });
      return instruction;
    }),
  };
  return { ok: true, program: Object.freeze({ ...program, instructions: Object.freeze(program.instructions) }) };
}

interface RepairOptions {
  maxRounds?: number | undefined;
  maxEdits?: number | undefined;
}

type RepairApplied = Record<string, unknown>;

interface RepairRound {
  round: number;
  applied: RepairApplied[];
}

interface RepairResult {
  ok: boolean;
  definition: Definition;
  rounds: RepairRound[];
  remaining: Diagnostic[];
  edits: number;
}

/**
 * Bounded, deterministic repair. Each round fixes only repairable diagnostics
 * and records what it did; after maxRounds or maxEdits the remaining defects
 * are returned rather than looping.
 */
export function repairDefinition(
  definition: unknown,
  { maxRounds = 3, maxEdits = 10 }: RepairOptions = {},
): RepairResult {
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || !Number.isInteger(maxEdits) || maxEdits < 1) {
    throw new CompileError(COMPILER_ERRORS.E_PLAN_SCHEMA, 'maxRounds and maxEdits must be positive integers');
  }
  let current = clone(definition) as Definition;
  const rounds: RepairRound[] = [];
  let edits = 0;
  let remaining = diagnose(current);

  for (let round = 1; round <= maxRounds && remaining.length > 0; round += 1) {
    const applied: RepairApplied[] = [];
    if (remaining.every((issue) => !issue.repairable)) break;
    if (remaining.some((issue) => issue.path === 'document')) {
      current.document = { ...DEFAULT_DOCUMENT };
      applied.push({ action: 'document.defaults' });
      edits += 1;
    } else if (remaining.some((issue) => issue.path.startsWith('document.'))) {
      current.document = { ...DEFAULT_DOCUMENT, ...current.document };
      for (const field of ['namespace', 'name', 'version'] as const) {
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
      const seen = new Set<string>();
      const kept: Array<Record<string, unknown>> = [];
      const steps: readonly unknown[] = current.do;
      steps.forEach((rawStep: unknown, index: number) => {
        const path = `do[${index}]`;
        if (!isObject(rawStep)) {
          applied.push({ action: 'drop', path, reason: 'not-an-object' });
          edits += 1;
          return;
        }
        const step = rawStep;
        if (typeof step.id !== 'string' || step.id.length === 0) {
          const assigned = `step-${index + 1}`;
          step.id = assigned;
          applied.push({ action: 'assign-id', path, id: assigned });
          edits += 1;
        }
        let id = step.id as string;
        if (seen.has(id)) {
          let n = 2;
          while (seen.has(`${id}-${n}`)) n += 1;
          const renamed = `${id}-${n}`;
          applied.push({ action: 'rename-id', path, from: id, to: renamed });
          step.id = renamed;
          id = renamed;
          edits += 1;
        }
        const kind = step.kind;
        if (!isTaskKind(kind)) {
          applied.push({ action: 'drop', path, reason: 'unknown-kind', kind });
          edits += 1;
          return;
        }
        const tool = step.tool;
        if (kind === 'call' && (typeof tool !== 'string' || tool.length === 0)) {
          applied.push({ action: 'drop', path, reason: 'call-without-tool' });
          edits += 1;
          return;
        }
        const event = step.event;
        if (kind === 'emit' && (typeof event !== 'string' || event.length === 0)) {
          applied.push({ action: 'drop', path, reason: 'emit-without-event' });
          edits += 1;
          return;
        }
        if (kind === 'set' && !Object.hasOwn(step, 'value')) {
          applied.push({ action: 'drop', path, reason: 'set-without-value' });
          edits += 1;
          return;
        }
        seen.add(id);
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

const names = (list: unknown, key: string): Set<unknown> => {
  const items = (list ?? []) as ReadonlyArray<unknown>;
  return new Set(items.map((item) => (
    typeof item === 'string' ? item : (item as Record<string, unknown> | null | undefined)?.[key]
  )));
};

interface CapabilityBinding {
  stepId: unknown;
  tool?: string;
  skill?: string;
}

interface CapabilityMissing {
  stepId: unknown;
  kind: 'tool' | 'skill';
  name: string;
  code: string;
}

interface CapabilityResolution {
  resolved: boolean;
  bindings: CapabilityBinding[];
  missing: CapabilityMissing[];
}

/** Resolve tool and skill references against a registry. */
export function resolveCapabilities(
  definition: unknown,
  registry: Record<string, unknown> | null = {},
): CapabilityResolution {
  const reg = registry ?? {};
  const tools = names(reg.tools, 'name');
  const skills = names(reg.skills, 'id');
  const bindings: CapabilityBinding[] = [];
  const missing: CapabilityMissing[] = [];
  const doValue = definition !== null && definition !== undefined
    ? (definition as { do?: unknown }).do
    : undefined;
  const steps: readonly unknown[] = Array.isArray(doValue) ? doValue : [];
  for (const rawStep of steps) {
    if (rawStep === null || typeof rawStep !== 'object') continue;
    const step = rawStep as Record<string, unknown>;
    const tool = step.tool;
    const use = step.use;
    if (typeof tool === 'string' && tool.length > 0 && !tools.has(tool)) {
      missing.push({ stepId: step.id ?? null, kind: 'tool', name: tool, code: COMPILER_ERRORS.E_STEP_UNKNOWN_TOOL });
    }
    if (typeof use === 'string' && use.length > 0 && !skills.has(use)) {
      missing.push({ stepId: step.id ?? null, kind: 'skill', name: use, code: COMPILER_ERRORS.E_STEP_UNKNOWN_SKILL });
    }
    bindings.push({
      stepId: step.id ?? null,
      ...(typeof tool === 'string' ? { tool } : {}),
      ...(typeof use === 'string' ? { skill: use } : {}),
    });
  }
  return { resolved: missing.length === 0, bindings, missing };
}

interface ReplanOptions {
  reason?: string | undefined;
  maxGenerations?: number | undefined;
}

type ReplanResult =
  | { ok: false; code: string; generation: number; maxGenerations: number }
  | { ok: true; generation: number; reason: string };

/** Directional replanning with a generation cap: the event count is generations - 1. */
export function replan(
  generation: number,
  { reason = 'goal-unsatisfied', maxGenerations = 3 }: ReplanOptions = {},
): ReplanResult {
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
