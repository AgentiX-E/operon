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
  ACCESS_DENIAL_SCHEMA, ACCESS_ERRORS, ACCESS_MODES, AccessError, DenialLedger,
  buildDenialRecord, checkParameterProvenance, denialSpan, normalizeAccessMappingRevision,
  preplanAccess, projectAccess, selectItem, visiblePrompt,
} from '@agentix-e/operon-specs';
import type {
  AccessDenialRecord, AccessItemKind, AccessMappings, AccessProjection, DenialRequirementEntry,
  ParameterProvenanceFailure,
} from '@agentix-e/operon-specs';
import { canonical } from './hash.js';
import type {
  PreplanCallInput, PreplanCallResult, PreplanGate, PreplanGateConfig, PreplanMappingStore,
  PreplanPlanInput, PreplanPlanResult,
} from './types.js';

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
  const hasMappings = config.mappings !== undefined;
  const hasStore = config.mappingStore !== undefined;
  if (!hasMappings && !hasStore) throw new AccessGateError('config needs mappings or a mapping store');
  if (hasMappings && hasStore) throw new AccessGateError('config accepts mappings or a mapping store, not both');
  if (hasMappings && !isObject(config.mappings)) throw new AccessGateError('mappings must be an object');
  let mappingStore: PreplanMappingStore | null = null;
  if (hasStore) {
    const candidate: unknown = config.mappingStore;
    if (!isObject(candidate)) throw new AccessGateError('mapping store must be an object');
    for (const key of Object.keys(candidate)) {
      if (key !== 'load') throw new AccessGateError(`mapping store carries unknown field ${key}`, { field: key });
    }
    if (typeof candidate.load !== 'function') throw new AccessGateError('mapping store needs a load function');
    mappingStore = candidate as unknown as PreplanMappingStore;
  }
  if (!Array.isArray(config.catalog)) throw new AccessGateError('catalog must be an array');
  if (!isObject(config.subject)) throw new AccessGateError('subject must be an object');

  const base = Object.freeze({
    subject: config.subject,
    catalog: config.catalog,
    decide: config.decide,
  });
  const staticMappings = hasMappings ? config.mappings as AccessMappings : null;
  const ledger = new DenialLedger(canonicalHash);
  let cached: AccessProjection | null = null;
  let cachedHeader: string | null = null;

  function currentMappings(): AccessMappings {
    if (mappingStore === null) return staticMappings as AccessMappings;
    let loaded: unknown;
    try {
      loaded = mappingStore.load();
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      throw new AccessError(ACCESS_ERRORS.MAPPING_INVALID,
        `mapping store is unavailable: ${cause}`, { cause });
    }
    return normalizeAccessMappingRevision(loaded as AccessMappings);
  }

  function projectionOf(mappings: AccessMappings): AccessProjection {
    if (mappingStore === null) {
      if (cached === null) cached = projectAccess({ ...base, mappings }, canonicalHash);
      return cached;
    }
    const header = [
      mappings.id, mappings.revision, mappings.mappingsDigest, mappings.policiesDigest,
      mappings.assignmentsDigest, mappings.tenant ?? '',
    ].join('\u0000');
    if (cached !== null && cachedHeader === header) return cached;
    cached = projectAccess({ ...base, mappings }, canonicalHash);
    cachedHeader = header;
    return cached;
  }

  const projection = (): AccessProjection => projectionOf(currentMappings());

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

  function mappingRefusal(
    input: PreplanPlanInput, trace: Record<string, unknown> | null, cause: string,
  ): PreplanPlanResult {
    const code = ACCESS_ERRORS.MAPPING_INVALID;
    const digest = canonicalHash(canonical({ schema: 'operon.access.failure/1', code }));
    const denial = buildDenialRecord({
      schema: ACCESS_DENIAL_SCHEMA,
      stage: 'pre-workflow',
      code,
      message: `access mappings are unavailable or malformed: ${cause}; no workflow was generated`,
      subject: base.subject,
      actor: input.actor,
      task: input.task,
      missing: { tools: [], skills: [], resources: [] },
      excluded: [],
      visible: { tools: 0, skills: 0, resources: 0 },
      accessDigest: digest,
      mappingsDigest: digest,
      trace,
      advisory: true,
      writesToSelectRound: false,
      at: input.at,
    }, canonicalHash);
    ledger.append(denial);
    return Object.freeze({
      ok: false,
      admitted: false,
      code,
      message: denial.message,
      missing: denial.missing,
      denial,
      span: denialSpan(denial, canonicalHash),
      plannerInvocations: 0,
      workflowGenerated: false,
    });
  }

  function plan(input: PreplanPlanInput): PreplanPlanResult {
    if (!isObject(input)) throw new AccessGateError('plan input must be an object');
    if (!isObject(input.task)) throw new AccessGateError('plan needs a task object');
    if (!isObject(input.actor)) throw new AccessGateError('plan needs an actor object');
    if (typeof input.planner !== 'function') throw new AccessGateError('plan needs a planner function');
    if (!Number.isInteger(input.at) || input.at < 0) throw new AccessGateError('plan needs a non-negative integer at');

    const trace = input.trace ?? null;
    let view: AccessProjection;
    let outcome: ReturnType<typeof preplanAccess>;
    try {
      const mappings = currentMappings();
      view = projectionOf(mappings);
      outcome = preplanAccess({
        ...base,
        mappings,
        requires: input.task.requires,
        task: input.task,
        actor: input.actor,
        trace,
        at: input.at,
      }, canonicalHash);
    } catch (error) {
      if (error instanceof AccessError && error.code === ACCESS_ERRORS.MAPPING_INVALID) {
        return mappingRefusal(input, trace, error.message);
      }
      throw error;
    }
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

  function emptyMissing(): {
    tools: DenialRequirementEntry[];
    skills: DenialRequirementEntry[];
    resources: DenialRequirementEntry[];
  } {
    return { tools: [], skills: [], resources: [] };
  }

  function invocationDenial(
    input: PreplanCallInput,
    view: AccessProjection | null,
    trace: Record<string, unknown> | null,
    code: string,
    message: string,
    missing: {
      tools: DenialRequirementEntry[];
      skills: DenialRequirementEntry[];
      resources: DenialRequirementEntry[];
    },
  ): AccessDenialRecord {
    const digest = view === null
      ? canonicalHash(canonical({ schema: 'operon.access.failure/1', code }))
      : null;
    return buildDenialRecord({
      schema: ACCESS_DENIAL_SCHEMA,
      stage: 'invocation',
      code,
      message,
      subject: base.subject,
      actor: input.actor,
      task: input.task,
      missing,
      excluded: view === null ? [] : view.excluded,
      visible: view === null ? { tools: 0, skills: 0, resources: 0 } : visibleCounts(view),
      accessDigest: view === null ? digest as string : view.accessDigest,
      mappingsDigest: view === null ? digest as string : view.mappingsDigest,
      trace,
      advisory: true,
      writesToSelectRound: false,
      at: input.at,
    }, canonicalHash);
  }

  function authorizeCall(input: PreplanCallInput): PreplanCallResult {
    if (!isObject(input)) throw new AccessGateError('call input must be an object');
    if (typeof input.tool !== 'string' || input.tool.length === 0) {
      throw new AccessGateError('call input needs a non-empty tool');
    }
    if (!isObject(input.args)) throw new AccessGateError('call args must be an object');
    if (input.evidence !== undefined && !isObject(input.evidence)) {
      throw new AccessGateError('call evidence must be an object');
    }
    if (!isObject(input.actor)) throw new AccessGateError('call input needs an actor object');
    if (!isObject(input.task)) throw new AccessGateError('call input needs a task object');
    if (!Number.isInteger(input.at) || input.at < 0) {
      throw new AccessGateError('call input needs a non-negative integer at');
    }
    const trace = input.trace ?? null;
    let view: AccessProjection;
    try {
      const mappings = currentMappings();
      view = projectionOf(mappings);
    } catch (error) {
      if (error instanceof AccessError && error.code === ACCESS_ERRORS.MAPPING_INVALID) {
        const denial = invocationDenial(input, null, trace, ACCESS_ERRORS.MAPPING_INVALID,
          `access mappings are unavailable or malformed: ${error.message}; invocation refused`, emptyMissing());
        ledger.append(denial);
        return Object.freeze({
          ok: false,
          allowed: false,
          mode,
          tool: input.tool,
          code: ACCESS_ERRORS.MAPPING_INVALID,
          message: denial.message,
          denial,
          span: denialSpan(denial, canonicalHash),
          checked: 0,
          sensitiveChecked: 0,
          failures: Object.freeze([]),
        });
      }
      throw error;
    }
    const selected = selectItem(view, { kind: 'tool', id: input.tool });
    if (!selected.ok) {
      const message = `tool ${input.tool} is not visible to the subject (${selected.cause}); invocation refused`;
      const missing = emptyMissing();
      missing.tools.push({ id: input.tool, code: selected.cause });
      const denial = invocationDenial(input, view, trace, ACCESS_ERRORS.ITEM_NOT_VISIBLE, message, missing);
      ledger.append(denial);
      if (mode === 'enforce') {
        return Object.freeze({
          ok: false,
          allowed: false,
          mode,
          tool: input.tool,
          code: ACCESS_ERRORS.ITEM_NOT_VISIBLE,
          message,
          denial,
          span: denialSpan(denial, canonicalHash),
          checked: 0,
          sensitiveChecked: 0,
          failures: Object.freeze([]),
        });
      }
      return Object.freeze({
        ok: true,
        allowed: true,
        mode,
        tool: input.tool,
        checked: 0,
        sensitiveChecked: 0,
        denials: Object.freeze([denial]),
      });
    }
    const verdict = checkParameterProvenance(selected.item, input.args, input.evidence ?? {});
    if (!verdict.ok) {
      const code = verdict.failures.some((entry) => entry.reason === 'unknown_parameter')
        ? ACCESS_ERRORS.PROVENANCE_UNKNOWN_PARAMETER
        : ACCESS_ERRORS.PROVENANCE_MISMATCH;
      const message = `tool ${input.tool} parameter provenance failed: `
        + `${verdict.failures.map((entry) => `${entry.parameter}:${entry.reason}`).join(', ')}; invocation refused`;
      const missing = emptyMissing();
      missing.tools.push(...verdict.failures.map((entry) => ({
        id: `${input.tool}#${entry.parameter}`, code,
      })));
      const denial = invocationDenial(input, view, trace, code, message, missing);
      ledger.append(denial);
      if (mode === 'enforce') {
        return Object.freeze({
          ok: false,
          allowed: false,
          mode,
          tool: input.tool,
          code,
          message,
          denial,
          span: denialSpan(denial, canonicalHash),
          checked: verdict.checked,
          sensitiveChecked: verdict.sensitiveChecked,
          failures: verdict.failures as readonly ParameterProvenanceFailure[],
        });
      }
      return Object.freeze({
        ok: true,
        allowed: true,
        mode,
        tool: input.tool,
        checked: verdict.checked,
        sensitiveChecked: verdict.sensitiveChecked,
        denials: Object.freeze([denial]),
      });
    }
    return Object.freeze({
      ok: true,
      allowed: true,
      mode,
      tool: input.tool,
      checked: verdict.checked,
      sensitiveChecked: verdict.sensitiveChecked,
      denials: Object.freeze([]),
    });
  }

  const gate: PreplanGate = {
    mode,
    ledger,
    projection,
    select: (ref) => selectItem(projection(), ref),
    spanOf: (record) => denialSpan(record, canonicalHash),
    plan,
    authorizeCall,
  };
  return Object.freeze(gate);
}
