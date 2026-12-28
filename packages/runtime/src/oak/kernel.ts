// The frozen kernel: one content-addressed value, one generation line, one
// read-only execution path.
//
// A kernel is (schema, functions, operators, graph snapshot, workflow
// projection, policy, evaluator, toolchain). Its id is the SHA-256 of the
// canonical JSON of those parts plus its generation and its parent's id, so a
// replay of the same id is byte-for-byte the same computation and a changed
// policy is a different kernel. The id is recomputed on every execution; a
// kernel whose bytes do not match its id is refused with
// E_OAK_KERNEL_DIGEST_MISMATCH rather than executed.
//
// Construction-time iteration happens on the lineage: a judge proposes typed
// patches (sigma quadruples) against the next generation, a deterministic check
// re-validates them, a signed approval opens the gate, and the candidate becomes
// a new frozen generation while the old one stays readable as evidence. The
// judge never writes a kernel: `applyPatch` is the only writer and it refuses an
// unsigned patch.

import { OAK_ERRORS, OakError } from './errors.js';
import { OAK_CONTRACT_VERSION } from './errors.js';
import { canonicalJson, sha256Hex, digestOf, deepFreeze } from './canonical.js';
import { OAK_OPERATORS } from './operators.js';
import { checkDL, assertSemantic, validateQuery, repairQuery, projectToOws, schemaDigest } from './schema.js';
import type { OakDiagnostic, OakQuery, OakRepairChange, OakSchema } from './schema.js';
import { buildGraphSnapshot, graphIndex, gateRows, gateGraph } from './graph.js';
import type { OakGraphIndex, OakGraphSnapshot, OakRow } from './graph.js';
import { checkDsl, composeFunction, executeFunction, trialFunction, FunctionCatalog } from './functions.js';
import type { OakComposeInput, OakFunctionSpec, OakTraceStep, OakTrialOptions } from './functions.js';

export const OAK_MAX_ROUNDS = 5;
export const OAK_SAMPLE_FRACTION = 1 / 5;

export interface OakQueryPatch {
  readonly property: string;
  readonly slot: string;
}

export interface OakPolicy {
  readonly validate?: boolean;
  readonly repair?: boolean;
  readonly gate?: boolean;
  readonly compose?: boolean;
  readonly finalize?: boolean;
  readonly minNights?: number;
  readonly maxRows?: number;
  readonly queryPatches?: readonly OakQueryPatch[];
  readonly requireRelation?: string | null;
}

export interface OakPolicyResolved {
  validate: boolean;
  repair: boolean;
  gate: boolean;
  compose: boolean;
  finalize: boolean;
  minNights: number;
  maxRows: number;
  queryPatches: OakQueryPatch[];
  requireRelation: string | null;
}

export interface OakEvaluatorRecord {
  readonly id: string;
  readonly digest: string;
  readonly rules?: string[];
}

export interface OakKernel {
  readonly contract: string;
  readonly schema: OakSchema;
  readonly functions: readonly OakFunctionSpec[];
  readonly graph: OakGraphSnapshot;
  readonly ows: unknown;
  readonly policy: OakPolicyResolved;
  readonly evaluator: OakEvaluatorRecord;
  readonly toolchain: string;
  readonly generation: number;
  readonly parentRef: string | null;
  readonly frozen: boolean;
  readonly id: string;
}

export interface OakCompileInput {
  readonly schema: OakSchema;
  readonly functions?: readonly OakFunctionSpec[] | FunctionCatalog;
  readonly graph: OakGraphSnapshot;
  readonly policy?: OakPolicy;
  readonly evaluator: { readonly id: string; readonly digest: string; readonly rules?: readonly string[] };
  readonly toolchain?: string;
  readonly generation?: number;
  readonly parentRef?: string | null;
  readonly ows?: unknown;
}

export interface OakSigma {
  readonly u: string;
  readonly a: string;
  readonly delta: Record<string, unknown>;
  readonly rho: number;
  readonly rationale?: string;
  readonly digest: string;
}

export interface OakPatch {
  readonly baseKernelId: string;
  readonly baseGeneration: number;
  readonly nextGeneration: number;
  readonly round: number;
  readonly sampleFraction: number;
  readonly sampled: string[];
  readonly changes: Array<{ unit: string; action: string; delta: Record<string, unknown>; rho: number }>;
  readonly provenance: { judge: string; rounds: number };
  readonly patchId: string;
  readonly approved: boolean;
}

export interface OakApprovalRecord {
  readonly patchId: string;
  readonly actor: string;
  readonly at: unknown;
  readonly decision: string;
  readonly signature: string;
}

export interface OakPatchRecord {
  readonly from: string;
  readonly to: string;
  readonly generation: number;
  readonly patchId: string;
  readonly approvedBy: string;
  readonly appliedBy: string;
  readonly applied: Array<Record<string, unknown>>;
}

export interface OakAnchor {
  readonly query: OakQuery;
  readonly slots?: Record<string, unknown>;
  readonly expected: readonly string[];
}

export interface OakFinalizerResult {
  rows: OakRow[];
  issues: Array<Record<string, unknown>>;
  changes: Array<Record<string, unknown>>;
  abstained: boolean;
}

export interface OakVerdict {
  readonly ok: boolean;
  readonly refused: boolean;
  readonly code?: string;
  readonly diagnostics: OakDiagnostic[];
  readonly repairs: OakRepairChange[];
  readonly kernelId: string;
  readonly generation: number;
  readonly rows: OakRow[];
  readonly ids?: string[];
  readonly trace: OakTraceStep[];
  readonly skippedPredicates?: number;
  readonly finalizer?: OakFinalizerResult;
  readonly abstained?: boolean;
  readonly contract?: string;
}

const rowId = (row: OakRow): string => String(row.id ?? row.__key);

const frozenKernel = (parts: Omit<OakKernel, 'contract' | 'frozen' | 'id'>): OakKernel => deepFreeze({
  contract: OAK_CONTRACT_VERSION,
  ...parts,
  frozen: true,
  id: computeId(parts),
});

function computeId(parts: Omit<OakKernel, 'contract' | 'frozen' | 'id'>): string {
  return digestOf({
    contract: OAK_CONTRACT_VERSION,
    schema: parts.schema,
    schemaDigest: schemaDigest(parts.schema),
    functions: (parts.functions ?? []).map((f) => ({ name: f.name, digest: f.digest })),
    operatorSet: OAK_OPERATORS,
    graphFingerprint: parts.graph.fingerprint,
    ows: parts.ows,
    policy: parts.policy,
    evaluator: parts.evaluator,
    toolchain: parts.toolchain,
    generation: parts.generation,
    parentRef: parts.parentRef,
  });
}

const normalizeFunctions = (functions: OakCompileInput['functions']): OakFunctionSpec[] => {
  const list = functions instanceof FunctionCatalog ? functions.toJSON() : functions ?? [];
  return [...list].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
};

const evaluatedRecord = (evaluator: OakCompileInput['evaluator']): OakEvaluatorRecord => {
  if (!evaluator || typeof evaluator !== 'object') {
    throw new OakError(OAK_ERRORS.EVALUATOR_VERSION_MISMATCH, 'a kernel needs a pinned evaluator record', {});
  }
  if (typeof evaluator.digest !== 'string' || typeof evaluator.id !== 'string') {
    throw new OakError(OAK_ERRORS.EVALUATOR_VERSION_MISMATCH, 'the evaluator record needs an id and a digest', {});
  }
  // Only the pinned record enters the kernel; the scoring function is host
  // code and never becomes part of a digest.
  return { id: evaluator.id, digest: evaluator.digest, ...(evaluator.rules ? { rules: [...evaluator.rules] } : {}) };
};

/**
 * Compile the parts into a frozen kernel. The semantic schema passes the
 * five-dimension check here: a kernel whose schema contradicts itself is never
 * built.
 */
export function compileKernel(input: OakCompileInput): OakKernel {
  const {
    schema, functions = [], graph, policy = {}, evaluator, toolchain = 'node:oak/1',
    generation = 0, parentRef = null, ows = null,
  } = input;
  assertSemantic(schema);
  if (!graph || typeof graph.fingerprint !== 'string') {
    throw new OakError(OAK_ERRORS.GRAPH_MISSING_FIELD, 'a kernel needs a graph snapshot with a fingerprint', {});
  }
  const gate = gateGraph(graph, schema);
  if (!gate.ok && policy.gate !== false) {
    const first = gate.diagnostics[0]!;
    throw new OakError(first.code, first.message, { diagnostics: gate.diagnostics, instancePath: first.instancePath });
  }
  return frozenKernel({
    schema,
    functions: normalizeFunctions(functions),
    graph,
    ows: ows ?? projectToOws(schema),
    policy: {
      validate: policy.validate !== false,
      repair: policy.repair !== false,
      gate: policy.gate !== false,
      compose: policy.compose !== false,
      finalize: policy.finalize !== false,
      minNights: policy.minNights ?? 2,
      maxRows: policy.maxRows ?? 3,
      queryPatches: [...(policy.queryPatches ?? [])],
      requireRelation: policy.requireRelation ?? null,
    },
    evaluator: evaluatedRecord(evaluator),
    toolchain,
    generation,
    parentRef,
  });
}

export function verifyKernelDigest(kernel: OakKernel): string {
  if (!kernel || typeof kernel.id !== 'string') {
    throw new OakError(OAK_ERRORS.KERNEL_DIGEST_MISMATCH, 'not a kernel value', {});
  }
  const expected = computeId(kernel);
  if (expected !== kernel.id) {
    throw new OakError(OAK_ERRORS.KERNEL_DIGEST_MISMATCH, `kernel digest ${kernel.id} does not match its bytes`, { said: kernel.id, computed: expected });
  }
  return expected;
}

/** Any attempt to write a frozen kernel is a named refusal, not a silent clone. */
export function mutateKernel<T>(kernel: OakKernel, mutate: (kernel: OakKernel) => T): T {
  if (kernel?.frozen) {
    throw new OakError(OAK_ERRORS.KERNEL_FROZEN, `kernel ${kernel.id} is frozen; writes happen through a new generation`, { kernelId: kernel.id });
  }
  return mutate(kernel);
}

// ── sigma: the judge's structured feedback ───────────────────────────────

const SIGMA_UNITS = new Set(['S', 'F', 'Q', 'schema', 'function', 'query']);
const SIGMA_ACTIONS = new Set(['add', 'tighten', 'relax', 'rename', 'inject']);

/**
 * sigma = (u, a, delta, rho): which unit is changed, what action is proposed,
 * the delta itself and the measurement that motivated it.
 */
export function parseSigma(raw: unknown): OakSigma {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OakError(OAK_ERRORS.QUERY_INVALID, 'sigma must be an object', { path: '$' });
  }
  const record = raw as Record<string, unknown>;
  const unitRaw = record.u ?? record.unit;
  const action = record.a ?? record.action;
  const delta = record.delta ?? record.d ?? record.change;
  const rho = record.rho ?? record.score;
  if (typeof unitRaw !== 'string' || !SIGMA_UNITS.has(unitRaw)) {
    throw new OakError(OAK_ERRORS.QUERY_INVALID, `sigma.u must name a unit, got ${JSON.stringify(unitRaw)}`, { path: '$.u' });
  }
  if (typeof action !== 'string' || !SIGMA_ACTIONS.has(action)) {
    throw new OakError(OAK_ERRORS.QUERY_INVALID, `sigma.a must name an action, got ${JSON.stringify(action)}`, { path: '$.a' });
  }
  if (!delta || typeof delta !== 'object' || Array.isArray(delta) || typeof (delta as Record<string, unknown>).op !== 'string') {
    throw new OakError(OAK_ERRORS.QUERY_INVALID, 'sigma.delta must be a typed patch operation', { path: '$.delta' });
  }
  checkDsl(delta);
  if (typeof rho !== 'number' || !Number.isFinite(rho) || rho < 0 || rho > 1) {
    throw new OakError(OAK_ERRORS.QUERY_INVALID, 'sigma.rho must be a score in [0,1]', { path: '$.rho' });
  }
  const unit = unitRaw[0]!.toUpperCase();
  const normalized = {
    u: unit,
    a: action,
    delta: JSON.parse(canonicalJson(delta)) as Record<string, unknown>,
    rho,
    ...(record.rationale ? { rationale: String(record.rationale) } : {}),
  };
  return deepFreeze({ ...normalized, digest: digestOf(normalized) });
}

/** A patch is a proposal, not a write. */
export function proposePatch(
  kernel: OakKernel,
  sigmas: readonly unknown[],
  { round, sampleKeys = [], judge = 'judge:deterministic' }: { readonly round: number; readonly sampleKeys?: readonly string[]; readonly judge?: string },
): OakPatch {
  verifyKernelDigest(kernel);
  if (!Number.isInteger(round) || round < 1 || round > OAK_MAX_ROUNDS) {
    throw new OakError(OAK_ERRORS.GENERATION_CAP, `round ${round} is outside 1..${OAK_MAX_ROUNDS}`, { round, cap: OAK_MAX_ROUNDS });
  }
  if (!Array.isArray(sigmas) || sigmas.length === 0) {
    throw new OakError(OAK_ERRORS.QUERY_INVALID, 'a patch needs at least one sigma', {});
  }
  const parsed = sigmas.map((s) => {
    if (s && typeof s === 'object' && typeof (s as { digest?: unknown }).digest === 'string'
      && typeof (s as { u?: unknown }).u === 'string') {
      return s as OakSigma;
    }
    return parseSigma(s);
  });
  const sampled = [...new Set(sampleKeys)].sort();
  const body = {
    baseKernelId: kernel.id,
    baseGeneration: kernel.generation,
    nextGeneration: kernel.generation + 1,
    round,
    sampleFraction: OAK_SAMPLE_FRACTION,
    sampled,
    changes: parsed.map((s) => ({ unit: s.u, action: s.a, delta: s.delta, rho: s.rho })),
    provenance: { judge, rounds: round },
  };
  return deepFreeze({ ...body, patchId: digestOf(body), approved: false });
}

/** Sign the patch bytes. A real deployment signs the same bytes with a held key. */
export function signApproval(
  patch: Pick<OakPatch, 'patchId'>,
  { actor, at = null, decision = 'approve' }: { readonly actor: string; readonly at?: unknown; readonly decision?: string },
): OakApprovalRecord {
  if (typeof actor !== 'string' || actor.length === 0) {
    throw new OakError(OAK_ERRORS.PATCH_NOT_SIGNED, 'an approval needs an actor', {});
  }
  const signature = sha256Hex(canonicalJson([patch.patchId, actor, at, decision]));
  return { patchId: patch.patchId, actor, at, decision, signature };
}

type MutableSchema = {
  id: string;
  properties?: Array<Record<string, unknown>>;
  restrictions?: unknown[];
};

type MutablePolicy = {
  queryPatches?: OakQueryPatch[];
} & Record<string, unknown>;

function applyChangesToParts(kernel: OakKernel, patch: OakPatch): {
  schema: OakSchema;
  functions: OakFunctionSpec[];
  policy: OakPolicy;
  applied: Array<Record<string, unknown>>;
} {
  const schema = JSON.parse(JSON.stringify(kernel.schema)) as MutableSchema;
  let functions = JSON.parse(JSON.stringify(kernel.functions)) as OakFunctionSpec[];
  const policy = JSON.parse(JSON.stringify(kernel.policy)) as MutablePolicy;
  const applied: Array<Record<string, unknown>> = [];
  for (const change of patch.changes) {
    const delta = change.delta;
    if (change.unit === 'S') {
      if (delta.op === 'setProperty') {
        const prop = (schema.properties ?? []).find((p) => p.id === delta.property);
        if (!prop) throw new OakError(OAK_ERRORS.UNKNOWN_PROPERTY, `patch names unknown property ${String(delta.property)}`, { property: delta.property });
        prop[delta.field as string] = delta.value;
        applied.push({ unit: 'S', op: delta.op, property: delta.property, field: delta.field });
      } else if (delta.op === 'addRestriction') {
        schema.restrictions = [...(schema.restrictions ?? []), delta.restriction];
        applied.push({ unit: 'S', op: delta.op });
      } else {
        throw new OakError(OAK_ERRORS.DSL_FORBIDDEN_NODE, `unknown schema patch op ${String(delta.op)}`, { op: delta.op });
      }
    } else if (change.unit === 'F') {
      if (delta.op === 'addFunction') {
        const spec = composeFunction(delta.spec as OakComposeInput);
        if (functions.some((f) => f.name === spec.name)) {
          throw new OakError(OAK_ERRORS.FUNCTION_DUPLICATE, `patch would duplicate ${spec.name}`, { function: spec.name });
        }
        functions = [...functions, spec];
        applied.push({ unit: 'F', op: delta.op, function: spec.name, digest: spec.digest });
      } else if (delta.op === 'replaceFunction') {
        const spec = composeFunction(delta.spec as OakComposeInput);
        const at = functions.findIndex((f) => f.name === spec.name);
        if (at < 0) throw new OakError(OAK_ERRORS.FUNCTION_UNKNOWN, `patch replaces unknown function ${spec.name}`, { function: spec.name });
        functions = functions.map((f, i) => (i === at ? spec : f));
        applied.push({ unit: 'F', op: delta.op, function: spec.name, digest: spec.digest });
      } else {
        throw new OakError(OAK_ERRORS.DSL_FORBIDDEN_NODE, `unknown function patch op ${String(delta.op)}`, { op: delta.op });
      }
    } else if (change.unit === 'Q') {
      if (delta.op === 'injectSlotFilter') {
        (policy.queryPatches as OakQueryPatch[]).push({ property: String(delta.property), slot: String(delta.slot) });
        applied.push({ unit: 'Q', op: delta.op, property: delta.property, slot: delta.slot });
      } else {
        throw new OakError(OAK_ERRORS.DSL_FORBIDDEN_NODE, `unknown query patch op ${String(delta.op)}`, { op: delta.op });
      }
    } else {
      throw new OakError(OAK_ERRORS.DSL_FORBIDDEN_NODE, `unknown patch unit ${change.unit}`, { unit: change.unit });
    }
  }
  return {
    schema: schema as unknown as OakSchema,
    functions,
    policy: policy as unknown as OakPolicy,
    applied,
  };
}

/**
 * Apply a proposed patch as a new generation. Four gates, in order: base
 * kernel, signed approval, deterministic re-validation of the resulting schema
 * and functions, and -- when an anchor set is supplied -- a regression check
 * that an already-right answer did not change.
 */
export function applyPatch({
  kernel, patch, approvals = [], trial = null, anchor = null, lineage = null, actor = 'compiler',
}: {
  readonly kernel: OakKernel;
  readonly patch: OakPatch;
  readonly approvals?: readonly OakApprovalRecord[];
  readonly trial?: OakTrialOptions | null;
  readonly anchor?: OakAnchor | null;
  readonly lineage?: KernelLineage | null;
  readonly actor?: string;
}): { kernel: OakKernel; record: OakPatchRecord } {
  verifyKernelDigest(kernel);
  if (patch.baseKernelId !== kernel.id) {
    throw new OakError(OAK_ERRORS.KERNEL_DIGEST_MISMATCH, 'patch was proposed against a different kernel', { patch: patch.patchId, base: patch.baseKernelId, kernel: kernel.id });
  }
  if (patch.nextGeneration > OAK_MAX_ROUNDS + 1) {
    throw new OakError(OAK_ERRORS.GENERATION_CAP, `generation ${patch.nextGeneration} exceeds the cap`, { nextGeneration: patch.nextGeneration });
  }
  const accepted = approvals.find((a) => a?.patchId === patch.patchId && a.decision === 'approve'
    && a.signature === sha256Hex(canonicalJson([patch.patchId, a.actor, a.at, a.decision])));
  if (!accepted) {
    throw new OakError(OAK_ERRORS.PATCH_NOT_SIGNED, 'a patch without a valid approval is refused', { patch: patch.patchId });
  }
  const parts = applyChangesToParts(kernel, patch);
  const dl = checkDL(parts.schema);
  if (!dl.ok) {
    const first = dl.diagnostics[0]!;
    throw new OakError(first.code, `patched schema is inconsistent: ${first.message}`, { diagnostics: dl.diagnostics });
  }
  if (trial) {
    for (const spec of parts.functions) {
      if (kernel.functions.some((f) => f.name === spec.name && f.digest === spec.digest)) continue;
      trialFunction(spec, trial);
    }
  }
  const candidate = compileKernel({
    schema: parts.schema,
    functions: parts.functions,
    graph: kernel.graph,
    policy: parts.policy,
    evaluator: kernel.evaluator,
    toolchain: kernel.toolchain,
    generation: patch.nextGeneration,
    parentRef: kernel.id,
  });
  if (anchor) {
    const verdict = executeKernel(candidate, anchor.query, { slots: anchor.slots ?? {} });
    const ids = verdict.rows.map(rowId).sort();
    const want = [...anchor.expected].sort();
    if (JSON.stringify(ids) !== JSON.stringify(want)) {
      throw new OakError(OAK_ERRORS.TRIAL_FAILED, 'anchor regression: the patch changed an answer that was already right', {
        expected: want, got: ids, generation: candidate.generation,
      });
    }
  }
  const record: OakPatchRecord = deepFreeze({
    from: kernel.id,
    to: candidate.id,
    generation: candidate.generation,
    patchId: patch.patchId,
    approvedBy: accepted.actor,
    appliedBy: actor,
    applied: parts.applied,
  });
  if (lineage) lineage.record(record);
  return { kernel: candidate, record };
}

/** The generation line. Old generations stay addressable as evidence. */
export class KernelLineage {
  readonly id: string;
  readonly kernels = new Map<string, OakKernel>();
  readonly replans: OakPatchRecord[] = [];

  constructor({ id = 'oak-lineage' }: { id?: string } = {}) {
    this.id = id;
  }

  adopt(kernel: OakKernel): OakKernel {
    verifyKernelDigest(kernel);
    this.kernels.set(kernel.id, kernel);
    return kernel;
  }

  record(entry: OakPatchRecord): OakPatchRecord {
    this.replans.push(deepFreeze(entry));
    return entry;
  }

  get(id: string): OakKernel {
    const kernel = this.kernels.get(id);
    if (!kernel) throw new OakError(OAK_ERRORS.KERNEL_DIGEST_MISMATCH, `no kernel ${id} in the lineage`, { kernelId: id });
    return kernel;
  }

  generations(): OakKernel[] {
    return [...this.kernels.values()].sort((a, b) => a.generation - b.generation);
  }

  replannedCount(): number {
    return this.replans.length;
  }
}

// ── planning and finalising ──────────────────────────────────────────────

const filterSteps = (query: OakQuery): Array<{ op: string; args: Record<string, unknown> }> => {
  const steps: Array<{ op: string; args: Record<string, unknown> }> = [];
  for (const filter of query.filters ?? []) {
    if (filter.kind === 'eq') steps.push({ op: 'filter_property_categorical', args: { from: { ref: 'prev' }, property: filter.property, equals: filter.value } });
    else if (filter.kind === 'neq') steps.push({ op: 'filter_property_categorical', args: { from: { ref: 'prev' }, property: filter.property, notIn: [filter.value] } });
    else if (filter.kind === 'inSet') steps.push({ op: 'filter_set_overlap', args: { from: { ref: 'prev' }, property: filter.property, values: filter.value, mode: 'any' } });
    else if (filter.kind === 'numeric') {
      steps.push({ op: 'filter_numeric', args: { from: { ref: 'prev' }, property: filter.property, op: filter.op ?? 'gte', value: filter.value } });
    }
  }
  return steps;
};

/** Compile a query into an operator plan. */
export function planQuery(kernel: OakKernel, query: OakQuery): { spec: OakFunctionSpec; skippedPredicates: number; joined: number } {
  const target = (kernel.schema.classes ?? []).find((c) => c.id === query.target);
  const steps: Array<{ op: string; args: Record<string, unknown> }> = [{ op: 'lookup_entities', args: { type: query.target } }];
  const related = Array.isArray(query.related) ? query.related : [];
  if (kernel.policy.compose !== false) {
    for (const join of related) {
      const filter = (join.filters ?? [])[0];
      steps.push({
        op: 'lookup_entities',
        args: filter
          ? { type: join.target, property: filter.property, value: filter.value }
          : { type: join.target },
      });
      const lookupAt = steps.length - 1;
      steps.push({
        op: 'filter_relation_connected',
        args: { from: { ref: 'step', at: 0 }, to: { ref: 'step', at: lookupAt }, relation: join.property },
      });
    }
  }
  steps.push(...filterSteps(query));
  const properties = query.select && query.select.length > 0
    ? query.select
    : (kernel.schema.properties ?? [])
      .filter((p) => p.domain === target?.id && p.kind === 'datatype')
      .map((p) => p.id);
  steps.push({ op: 'project_properties', args: { from: { ref: 'prev' }, properties } });
  const spec = composeFunction({ name: 'oak_query_plan', accepts: 'Any', returns: 'RowSet', steps });
  return { spec, skippedPredicates: 0, joined: kernel.policy.compose !== false ? related.length : 0 };
}

export function effectiveQuery(kernel: OakKernel, query: OakQuery): { query: OakQuery; changes: OakRepairChange[] } {
  const next = JSON.parse(JSON.stringify(query)) as {
    filters?: Array<{ property: string; kind: string; value: unknown }>;
    params?: Record<string, unknown>;
  };
  const changes: OakRepairChange[] = [];
  for (const patch of kernel.policy.queryPatches) {
    const already = (next.filters ?? []).some((f) => f.property === patch.property);
    const value = next.params?.[patch.slot];
    if (already || value === undefined) continue;
    next.filters = [...(next.filters ?? []), { property: patch.property, kind: 'eq', value }];
    changes.push({ path: '$.filters', why: 'slot-filter', property: patch.property, from: { slot: patch.slot }, to: value });
  }
  return { query: next as unknown as OakQuery, changes };
}

/**
 * The deterministic finaliser: normalise, drop what the policy forbids, clamp
 * the runtime slots the policy floors, apply the budget and pick a
 * deterministic top-k. A result it cannot rescue is an abstention, not a pass.
 */
export function finalizeResult(kernel: OakKernel, query: OakQuery, rows: readonly OakRow[], slots: Record<string, unknown>): OakFinalizerResult {
  const issues: Array<Record<string, unknown>> = [];
  const changes: Array<Record<string, unknown>> = [];
  const select = query.select ?? [];
  const minNights = kernel.policy.minNights;
  const requested = Number(slots.nights);
  const nights = Number.isFinite(requested) ? Math.max(requested, minNights) : minNights;
  if (Number.isFinite(requested) && requested < minNights) {
    changes.push({ why: 'min-nights-clamp', from: requested, to: minNights });
  }
  const seen = new Set<string>();
  const kept: OakRow[] = [];
  for (const row of [...rows].sort((a, b) => {
    const left = String(a.__key ?? '');
    const right = String(b.__key ?? '');
    return left < right ? -1 : 1;
  })) {
    const key = String(row.__key ?? '');
    if (seen.has(key)) { changes.push({ why: 'dedupe', key }); continue; }
    seen.add(key);
    const missing = select.filter((name) => row[name] === undefined || row[name] === null || row[name] === '');
    if (missing.length > 0) {
      issues.push({ code: OAK_ERRORS.GRAPH_MISSING_FIELD, key, fields: missing });
      changes.push({ why: 'drop-missing-field', key, fields: missing });
      continue;
    }
    const stayMin = Number(row.minNights ?? 1);
    if (Number.isFinite(stayMin) && nights < stayMin) {
      changes.push({ why: 'policy-min-stay', key, nights, requires: stayMin });
      continue;
    }
    const rate = Number(row.nightlyRate);
    if (!Number.isFinite(rate)) {
      issues.push({ code: OAK_ERRORS.QUERY_INVALID, key, why: 'nightlyRate is not numeric' });
      changes.push({ why: 'drop-non-numeric', key });
      continue;
    }
    const cost = rate * nights;
    if (slots.budget !== undefined && cost > Number(slots.budget)) {
      changes.push({ why: 'budget-downgrade', key, cost });
      continue;
    }
    kept.push({ ...row, nights, cost });
  }
  // Stable sort by cost only: `kept` is already in ascending key order, so
  // equal-cost ties keep their key order without a second comparator branch.
  kept.sort((a, b) => Number(a.cost) - Number(b.cost));
  const cap = Number.isInteger(slots.k) ? (slots.k as number) : kernel.policy.maxRows;
  const rows2 = kept.slice(0, cap);
  if (kept.length > rows2.length) changes.push({ why: 'top-k', from: kept.length, to: rows2.length });
  return { rows: rows2, issues, changes, abstained: rows2.length === 0 };
}

/**
 * The selector a kernel without a finaliser has: cost is nightlyRate times the
 * requested nights, no policy floor, no budget, no stay minimum. Exported so an
 * ablation reads as "the same plan without the finaliser".
 */
export function naiveSelect(rows: readonly OakRow[], slots: Record<string, unknown> = {}): OakFinalizerResult {
  const nights = Number(slots.nights ?? 1);
  const k = Number.isInteger(slots.k) ? (slots.k as number) : rows.length;
  const costed: OakRow[] = rows.map((row) => ({
    ...row, nights, cost: Number(row.nightlyRate) * nights,
  }));
  costed.sort((a, b) => {
    const costDelta = Number(a.cost) - Number(b.cost);
    if (costDelta !== 0) return costDelta;
    const left = String(a.__key ?? '');
    const right = String(b.__key ?? '');
    return left < right ? -1 : left > right ? 1 : 0;
  });
  const kept = costed.slice(0, k);
  return { rows: kept, issues: [], changes: [], abstained: kept.length === 0 };
}

/**
 * Execute a query against a frozen kernel. Returns a verdict, never throws for a
 * refused query: a refusal is structured evidence and is counted as a failure by
 * any evaluator, not as a pass.
 */
export function executeKernel(
  kernel: OakKernel,
  query: OakQuery,
  { slots = {}, applyFinalizer = null }: { readonly slots?: Record<string, unknown>; readonly applyFinalizer?: boolean | null } = {},
): OakVerdict {
  const kernelId = verifyKernelDigest(kernel);
  if (!kernel.frozen) {
    throw new OakError(OAK_ERRORS.KERNEL_FROZEN, 'only a frozen kernel executes', { kernelId });
  }
  let working: OakQuery = query;
  const repairs: OakRepairChange[] = [];
  const validation = kernel.policy.validate === false ? { ok: true, diagnostics: [] } : validateQuery(kernel.schema, query);
  if (!validation.ok) {
    if (!kernel.policy.repair) {
      return {
        ok: false, refused: true, code: validation.diagnostics[0]!.code, diagnostics: validation.diagnostics,
        repairs, kernelId, generation: kernel.generation, rows: [], trace: [],
      };
    }
    const repaired = repairQuery(kernel.schema, query);
    repairs.push(...repaired.changes);
    if (!repaired.ok) {
      return {
        ok: false, refused: true, code: repaired.remaining[0]!.code, diagnostics: repaired.remaining,
        repairs, kernelId, generation: kernel.generation, rows: [], trace: [],
      };
    }
    working = repaired.query;
  }
  const injected = effectiveQuery(kernel, working);
  working = injected.query;
  repairs.push(...injected.changes);
  let exec: ReturnType<typeof executeFunction>;
  try {
    const plan = planQuery(kernel, working);
    exec = executeFunction(plan.spec, {
      snapshot: kernel.graph, schema: kernel.schema, input: null, slots, index: graphIndex(kernel.graph),
    });
  } catch (err) {
    const code = err instanceof OakError ? err.code : OAK_ERRORS.QUERY_INVALID;
    return {
      ok: false, refused: true, code, diagnostics: [], repairs,
      kernelId, generation: kernel.generation, rows: [], trace: [],
    };
  }
  const plan = { skippedPredicates: 0 };
  let rows: OakRow[] = exec.value as OakRow[];
  let gateVerdict = null;
  if (kernel.policy.gate) {
    const required = working.select ?? [];
    gateVerdict = gateRows(kernel.graph, kernel.schema, rows, { required, relation: kernel.policy.requireRelation });
    if (!gateVerdict.ok) {
      return {
        ok: false, refused: true, code: gateVerdict.diagnostics[0]!.code, diagnostics: gateVerdict.diagnostics,
        repairs, trace: exec.trace, kernelId, generation: kernel.generation, rows: [],
      };
    }
  }
  const useFinalizer = applyFinalizer === null ? kernel.policy.finalize : applyFinalizer;
  const finalizer = useFinalizer
    ? finalizeResult(kernel, working, rows, slots)
    : naiveSelect(rows, slots);
  rows = finalizer.rows;
  return {
    ok: true,
    refused: false,
    kernelId,
    generation: kernel.generation,
    rows,
    ids: rows.map(rowId),
    repairs,
    trace: exec.trace,
    skippedPredicates: plan.skippedPredicates,
    diagnostics: gateVerdict ? gateVerdict.diagnostics : [],
    finalizer,
    abstained: finalizer.abstained,
    contract: kernel.contract,
  };
}

/** Compile a kernel from a corpus in one call. */
export function kernelFromCorpus(input: {
  readonly schema: OakSchema;
  readonly records: readonly Record<string, unknown>[];
  readonly functions?: readonly OakFunctionSpec[];
  readonly policy?: OakPolicy;
  readonly evaluator: OakCompileInput['evaluator'];
  readonly deriveRules?: readonly { readonly from?: string; readonly property: string; readonly relation: string }[];
  readonly chunkSize?: number;
  readonly toolchain?: string;
}): OakKernel {
  const { schema, records, functions = [], policy = {}, evaluator, deriveRules = [], chunkSize = 4, toolchain } = input;
  const graph: OakGraphSnapshot = buildGraphSnapshot({ schema, records, chunkSize, deriveRules });
  const catalog = new FunctionCatalog({ schema });
  for (const spec of functions) catalog.register(spec);
  return compileKernel({
    schema, functions: catalog.toJSON(), graph, policy, evaluator,
    ...(toolchain !== undefined ? { toolchain } : {}),
  });
}

export type { OakGraphIndex };
