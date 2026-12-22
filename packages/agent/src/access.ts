// Pre-plan access gate at the agent planning boundary.
//
// The gate decides visibility before a planner is invoked: when the subject
// lacks a required capability, the planner is never called, no workflow is
// generated and a closed denial record lands in a hash-chained ledger. When
// admitted, only the visible projection is serialized into the planning
// prompt, and the draft is checked again step by step so a malicious model or
// injected step cannot name an item outside that projection. Observe mode
// records the same denials without blocking; it is explicit, never a silent
// fallback to allow.

import { createHash } from 'node:crypto';
import {
  ACCESS_DENIAL_SCHEMA, ACCESS_ERRORS, ACCESS_MODES, DenialLedger,
  buildDenialRecord, denialSpan, preplanAccess, projectAccess, selectItem, visiblePrompt,
} from '@agentix-e/operon-specs';
import type {
  AccessDenialRecord, AccessItemKind, AccessProjection, DenialRequirementEntry,
} from '@agentix-e/operon-specs';
import type { PreplanGate, PreplanGateConfig, PreplanPlanInput, PreplanPlanResult } from './types.js';

const canonicalHash = (canonicalJson: string): string => createHash('sha256').update(canonicalJson).digest('hex');
const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

export class AccessGateError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'AccessGateError';
    this.code = 'E_AGENT_ACCESS_CONFIG';
    this.details = details;
  }
}

function visibleCounts(view: AccessProjection): { tools: number; skills: number; resources: number } {
  return {
    tools: view.visible.tools.length,
    skills: view.visible.skills.length,
    resources: view.visible.resources.length,
  };
}

interface SelectionOffender {
  kind: AccessItemKind;
  id: string;
  cause: string;
}

function selectionOffenders(view: AccessProjection, draft: unknown): SelectionOffender[] {
  const steps: readonly unknown[] = isObject(draft) && Array.isArray(draft.steps) ? draft.steps : [];
  const offenders: SelectionOffender[] = [];
  for (const step of steps) {
    if (!isObject(step)) continue;
    for (const [kind, field] of [['tool', 'tool'], ['skill', 'use']] as const) {
      const id = step[field];
      if (typeof id !== 'string' || id.length === 0) continue;
      const selected = selectItem(view, { kind, id });
      if (!selected.ok) offenders.push({ kind, id, cause: selected.cause });
    }
  }
  return offenders;
}

interface SelectionDenialInput {
  task: PreplanPlanInput['task'];
  actor: PreplanPlanInput['actor'];
  trace: Record<string, unknown> | null;
  at: number;
  offenders: SelectionOffender[];
  view: AccessProjection;
}

/**
 * createPreplanGate({ subject, catalog, mappings, decide, mode? })
 * Required inputs: the subject, the opaque catalog, the mapping revision
 * header and an injected decision port. `mode` is `enforce` (default) or
 * `observe`.
 */
export function createPreplanGate(config: PreplanGateConfig): PreplanGate {
  if (!isObject(config)) throw new AccessGateError('config must be an object');
  const mode = config.mode ?? 'enforce';
  if (!ACCESS_MODES.includes(mode)) throw new AccessGateError(`mode must be one of ${ACCESS_MODES.join('/')}`, { mode });
  if (typeof config.decide !== 'function') throw new AccessGateError('decide must be a function');
  if (!isObject(config.mappings)) throw new AccessGateError('mappings must be an object');
  if (!Array.isArray(config.catalog)) throw new AccessGateError('catalog must be an array');
  if (!isObject(config.subject)) throw new AccessGateError('subject must be an object');

  const base = Object.freeze({
    subject: config.subject,
    catalog: config.catalog,
    mappings: config.mappings,
    decide: config.decide,
  });
  const ledger = new DenialLedger(canonicalHash);
  let cached: AccessProjection | null = null;
  const projection = (): AccessProjection => {
    if (cached === null) cached = projectAccess(base, canonicalHash);
    return cached;
  };

  function selectionDenial({ task, actor, trace, at, offenders, view }: SelectionDenialInput): AccessDenialRecord {
    const missing: {
      tools: DenialRequirementEntry[];
      skills: DenialRequirementEntry[];
      resources: DenialRequirementEntry[];
    } = { tools: [], skills: [], resources: [] };
    for (const entry of offenders) missing[`${entry.kind}s`].push({ id: entry.id, code: entry.cause });
    const named = offenders.map((entry) => `${entry.kind}:${entry.id}`).join(', ');
    return buildDenialRecord({
      schema: ACCESS_DENIAL_SCHEMA,
      stage: 'selection',
      code: ACCESS_ERRORS.ITEM_NOT_VISIBLE,
      message: `selection named items outside the visible projection: ${named}; no workflow was generated`,
      subject: base.subject,
      actor,
      task,
      missing,
      excluded: view.excluded,
      visible: visibleCounts(view),
      accessDigest: view.accessDigest,
      mappingsDigest: view.mappingsDigest,
      trace,
      advisory: true,
      writesToSelectRound: false,
      at,
    }, canonicalHash);
  }

  function plan(input: PreplanPlanInput): PreplanPlanResult {
    if (!isObject(input)) throw new AccessGateError('plan input must be an object');
    if (!isObject(input.task)) throw new AccessGateError('plan needs a task object');
    if (!isObject(input.actor)) throw new AccessGateError('plan needs an actor object');
    if (typeof input.planner !== 'function') throw new AccessGateError('plan needs a planner function');
    if (!Number.isInteger(input.at) || input.at < 0) throw new AccessGateError('plan needs a non-negative integer at');

    const trace = input.trace ?? null;
    const view = projection();
    const outcome = preplanAccess({
      ...base,
      requires: input.task.requires,
      task: input.task,
      actor: input.actor,
      trace,
      at: input.at,
    }, canonicalHash);
    const denials: AccessDenialRecord[] = [];
    if (!outcome.admitted) {
      ledger.append(outcome.denial);
      denials.push(outcome.denial);
      if (mode === 'enforce') {
        const refused: PreplanPlanResult = {
          ok: false,
          admitted: false,
          code: outcome.code,
          message: outcome.denial.message,
          missing: outcome.missing,
          denial: outcome.denial,
          span: denialSpan(outcome.denial, canonicalHash),
          plannerInvocations: 0,
          workflowGenerated: false,
        };
        return Object.freeze(refused);
      }
    }

    const prompt = visiblePrompt(view);
    const draft = input.planner(prompt);
    const offenders = selectionOffenders(view, draft);
    if (offenders.length > 0) {
      const denial = selectionDenial({
        task: input.task, actor: input.actor, trace, at: input.at, offenders, view,
      });
      ledger.append(denial);
      denials.push(denial);
      if (mode === 'enforce') {
        const refused: PreplanPlanResult = {
          ok: false,
          admitted: true,
          code: ACCESS_ERRORS.ITEM_NOT_VISIBLE,
          message: denial.message,
          denial,
          span: denialSpan(denial, canonicalHash),
          plannerInvocations: 1,
          workflowGenerated: false,
        };
        return Object.freeze(refused);
      }
    }
    const result: PreplanPlanResult = {
      ok: true,
      admitted: true,
      mode,
      view,
      prompt,
      draft,
      denials: Object.freeze(denials),
      plannerInvocations: 1,
    };
    return Object.freeze(result);
  }

  const gate: PreplanGate = {
    mode,
    ledger,
    projection,
    select: (ref) => selectItem(projection(), ref),
    spanOf: (record) => denialSpan(record, canonicalHash),
    plan,
  };
  return Object.freeze(gate);
}
