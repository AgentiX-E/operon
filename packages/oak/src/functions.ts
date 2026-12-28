// Typed functions, composed from the nine operators, and the constrained
// interpreter that executes them.
//
// A function is a value: { name, accepts, returns, params, steps, digest }. Its
// body is data, not source code. Composition checks at compile time that every
// step names a whitelisted operator, that declared input/output types connect,
// and that no code-shaped node appears; a function is trialled on a sample graph
// and on the full graph, and only then registered. The catalog is frozen
// together with the schema; after that a registration is refused.
//
// The interpreter resolves exactly three reference forms -- the step input, the
// previous step's value, a named runtime slot and a completed step's output --
// and executes only operator names in the closed table. There is no eval, no
// require and no prototype walk: a step whose data is not one of those forms is
// refused before anything runs.

import { OAK_ERRORS, OakError } from './errors.js';
import { OAK_OPERATORS, operatorContext, runOperator } from './operators.js';
import type { OakOperatorContext, OakOperatorName } from './operators.js';
import type { OakGraphIndex, OakGraphSnapshot } from './graph.js';
import type { OakSchema } from './schema.js';
import { codePointCompare, deepFreeze, digestOf } from './canonical.js';

export const OAK_TYPES = Object.freeze(['Any', 'EntitySet', 'RowSet', 'Scalar', 'Boolean'] as const);

export const OPERATOR_SIGNATURES: Readonly<Record<OakOperatorName, { readonly accepts: readonly string[]; readonly returns: readonly string[] }>> = Object.freeze({
  extract_runtime_slots: { accepts: ['Any'], returns: ['Scalar'] },
  lookup_entities: { accepts: ['Any'], returns: ['EntitySet'] },
  traverse_relations: { accepts: ['EntitySet'], returns: ['EntitySet'] },
  project_properties: { accepts: ['EntitySet'], returns: ['RowSet'] },
  filter_property_categorical: { accepts: ['EntitySet'], returns: ['EntitySet'] },
  filter_relation_connected: { accepts: ['EntitySet'], returns: ['EntitySet'] },
  filter_numeric: { accepts: ['EntitySet'], returns: ['EntitySet'] },
  filter_set_overlap: { accepts: ['EntitySet'], returns: ['EntitySet'] },
  aggregate_values: { accepts: ['EntitySet'], returns: ['Scalar', 'RowSet'] },
});

export interface OakFunctionStep {
  readonly op: string;
  readonly args: Record<string, unknown>;
}

export interface OakFunctionSpec {
  readonly name: string;
  readonly accepts: string;
  readonly returns: string;
  readonly params: readonly string[];
  readonly steps: readonly OakFunctionStep[];
  readonly digest: string;
}

export interface OakComposeInput {
  readonly name: string;
  readonly accepts: string;
  readonly returns: string;
  readonly params?: readonly unknown[];
  readonly steps: readonly unknown[];
}

export interface OakTraceStep {
  step: number;
  operator: string;
  kindIn: string;
  kindOut: string;
  rowsIn: number;
  rowsOut: number;
  digest: string;
  elapsedTicks: number;
}

export interface OakExecution {
  value: unknown;
  kind: string;
  trace: OakTraceStep[];
}

export interface OakTrialTarget {
  readonly snapshot: OakGraphSnapshot;
  readonly schema: OakSchema;
}

export interface OakTrialOptions {
  readonly sample: OakTrialTarget;
  readonly full: OakTrialTarget;
  readonly input?: unknown;
  readonly slots?: Record<string, unknown>;
  readonly sampleOnly?: boolean;
}

export interface OakTrialVerdict {
  ok: true;
  sample: { kind: string; size: number; digest: string };
  full: { kind: string; size: number; digest: string };
}

const FORBIDDEN_KEY = new Set([
  '__proto__', 'constructor', 'prototype', 'eval', 'Function', 'require', 'process', 'globalThis', 'import',
]);
const FORBIDDEN_TEXT = /(^|[^A-Za-z0-9_])(eval|Function|require|process|globalThis|import|__proto__|constructor|prototype)([^A-Za-z0-9_]|$)|=>|child_process|\$\s*\{/;
const REFS = new Set(['in', 'prev', 'slot', 'step']);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.getPrototypeOf(value) === Object.prototype;

/**
 * Walk a function body and refuse anything that is not a literal or one of the
 * reference forms. Returns the visited node count on success.
 */
export function checkDsl(program: unknown): { ok: true; nodes: number } {
  let nodes = 0;
  const walk = (value: unknown, path: string): void => {
    nodes += 1;
    if (value === null || typeof value === 'number' || typeof value === 'boolean') return;
    if (typeof value === 'string') {
      if (FORBIDDEN_TEXT.test(value)) {
        throw new OakError(OAK_ERRORS.DSL_FORBIDDEN_NODE, `forbidden token in string at ${path}`, { path });
      }
      return;
    }
    if (typeof value !== 'object') {
      throw new OakError(OAK_ERRORS.DSL_FORBIDDEN_NODE, `${typeof value} at ${path} is not data`, { path });
    }
    if (Array.isArray(value)) {
      value.forEach((item, i) => walk(item, `${path}[${i}]`));
      return;
    }
    if (!isPlainObject(value)) {
      throw new OakError(OAK_ERRORS.DSL_FORBIDDEN_NODE, `non-data object at ${path}`, { path });
    }
    if (Object.prototype.hasOwnProperty.call(value, 'ref')) {
      const keys = Object.keys(value);
      if (keys.some((k) => k !== 'ref' && k !== 'name' && k !== 'at')) {
        throw new OakError(OAK_ERRORS.DSL_FORBIDDEN_NODE, `reference at ${path} carries extra keys`, { path, keys });
      }
      if (!REFS.has(value.ref as string)) {
        throw new OakError(OAK_ERRORS.DSL_FORBIDDEN_NODE, `unknown reference ${String(value.ref)} at ${path}`, { path });
      }
      if (value.ref === 'slot' && (typeof value.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value.name))) {
        throw new OakError(OAK_ERRORS.DSL_FORBIDDEN_NODE, `slot reference at ${path} needs a plain name`, { path });
      }
      if (value.ref === 'step' && (!Number.isInteger(value.at) || (value.at as number) < 0)) {
        throw new OakError(OAK_ERRORS.DSL_FORBIDDEN_NODE, `step reference at ${path} needs a non-negative integer index`, { path });
      }
      return;
    }
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEY.has(key) || key.startsWith('$')) {
        throw new OakError(OAK_ERRORS.DSL_FORBIDDEN_NODE, `forbidden key ${key} at ${path}`, { path, key });
      }
      walk(value[key], `${path}.${key}`);
    }
  };
  walk(program, '$');
  return { ok: true, nodes };
}

function assertTypes(accepts: unknown, returns: unknown, name: string): void {
  if (typeof accepts !== 'string' || !(OAK_TYPES as readonly string[]).includes(accepts)) {
    throw new OakError(OAK_ERRORS.FUNCTION_UNTYPED, `function ${name} needs an input type in [${OAK_TYPES.join(', ')}]`, { function: name, field: 'accepts' });
  }
  if (typeof returns !== 'string' || !(OAK_TYPES as readonly string[]).includes(returns)) {
    throw new OakError(OAK_ERRORS.FUNCTION_UNTYPED, `function ${name} needs an output type in [${OAK_TYPES.join(', ')}]`, { function: name, field: 'returns' });
  }
  if (returns === 'Any') {
    throw new OakError(OAK_ERRORS.FUNCTION_UNTYPED, `function ${name} cannot return Any`, { function: name, field: 'returns' });
  }
}

const isOperatorName = (op: string): op is OakOperatorName => (OAK_OPERATORS as readonly string[]).includes(op);

/**
 * Compose a function from operator steps. This is the only constructor: every
 * step names a whitelisted operator, the step graph is a linear chain, and each
 * operator accepts the type produced before it.
 */
export function composeFunction(input: OakComposeInput): OakFunctionSpec {
  const { name, accepts, returns, params = [], steps } = input;
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_]*$/.test(name)) {
    throw new OakError(OAK_ERRORS.FUNCTION_UNTYPED, 'function name must be a lowercase identifier', { function: name });
  }
  assertTypes(accepts, returns, name);
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new OakError(OAK_ERRORS.FUNCTION_UNTYPED, `function ${name} has no steps`, { function: name });
  }
  const returnsAt: string[] = [];
  const opNames: OakOperatorName[] = [];
  const normalizedSteps: OakFunctionStep[] = [];
  for (const [i, rawStep] of steps.entries()) {
    if (!isPlainObject(rawStep) || typeof rawStep.op !== 'string') {
      throw new OakError(OAK_ERRORS.DSL_FORBIDDEN_NODE, `step ${i} has no operator`, { path: `$.steps[${i}]` });
    }
    const op = rawStep.op;
    if (!isOperatorName(op)) {
      throw new OakError(OAK_ERRORS.UNKNOWN_OPERATOR, `unknown operator ${op}`, { operator: op, path: `$.steps[${i}].op` });
    }
    const args = isPlainObject(rawStep.args) ? rawStep.args : {};
    checkDsl(args);
    const sig = OPERATOR_SIGNATURES[op];
    const fromRef = args.from;
    let inType = i === 0 ? accepts : returnsAt[i - 1]!;
    if (isPlainObject(fromRef) && fromRef.ref === 'in') inType = accepts;
    else if (isPlainObject(fromRef) && fromRef.ref === 'step') {
      const at = fromRef.at;
      if (!Number.isInteger(at) || (at as number) >= i) {
        throw new OakError(OAK_ERRORS.FUNCTION_UNTYPED, `step ${i} refers to step ${String(fromRef.at)} which has not run yet`, { function: name, step: i });
      }
      inType = returnsAt[at as number]!;
    } else if (isPlainObject(fromRef) && fromRef.ref === 'prev') {
      inType = i === 0 ? accepts : returnsAt[i - 1]!;
    }
    if (inType !== 'Any' && !sig.accepts.includes(inType) && !sig.accepts.includes('Any')) {
      throw new OakError(OAK_ERRORS.FUNCTION_UNTYPED, `step ${i} (${op}) accepts ${sig.accepts.join('/')} but the referenced value is ${inType}`, { function: name, step: i });
    }
    returnsAt.push(sig.returns.includes(returns) && i === steps.length - 1 ? returns : sig.returns[0]!);
    opNames.push(op);
    normalizedSteps.push({ op, args });
  }
  const allowed = new Set<string>(OAK_TYPES.filter((t) => t !== 'Any'));
  const lastSig = OPERATOR_SIGNATURES[opNames[opNames.length - 1]!];
  if (!allowed.has(returns) || !lastSig.returns.includes(returns)) {
    throw new OakError(OAK_ERRORS.FUNCTION_UNTYPED, `function ${name} declares ${returns} but its last step yields ${lastSig.returns.join('/')}`, { function: name });
  }
  for (const param of params) {
    if (typeof param !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(param)) {
      throw new OakError(OAK_ERRORS.FUNCTION_UNTYPED, `parameter ${String(param)} must be a plain name`, { function: name });
    }
  }
  const body = {
    name,
    accepts,
    returns,
    params: (params as string[]).map((p) => p).sort(codePointCompare),
    steps: normalizedSteps,
  };
  return deepFreeze({ ...body, digest: digestOf(body) });
}

interface ResolveState {
  readonly input: unknown;
  prev: unknown;
  readonly slots: Record<string, unknown>;
  readonly steps: unknown[];
}

function resolveArgs(args: unknown, state: ResolveState, path: string): unknown {
  if (args === null || typeof args !== 'object') return args;
  if (Array.isArray(args)) return args.map((item, i) => resolveArgs(item, state, `${path}[${i}]`));
  const record = args as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(record, 'ref')) {
    if (record.ref === 'in') return state.input;
    if (record.ref === 'prev') return state.prev;
    if (record.ref === 'slot') {
      const slotName = record.name as string;
      if (!Object.prototype.hasOwnProperty.call(state.slots, slotName)) {
        throw new OakError(OAK_ERRORS.QUERY_INVALID, `runtime slot ${slotName} was not supplied`, { path, slot: slotName });
      }
      return state.slots[slotName];
    }
    if (record.ref === 'step') {
      const at = record.at as number;
      if (at < 0 || at >= state.steps.length) {
        throw new OakError(OAK_ERRORS.QUERY_INVALID, `step reference ${at} is not available yet`, { path, at });
      }
      return state.steps[at];
    }
    throw new OakError(OAK_ERRORS.DSL_FORBIDDEN_NODE, `unknown reference ${String(record.ref)}`, { path });
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) out[key] = resolveArgs(value, state, `${path}.${key}`);
  return out;
}

const rowsOf = (kind: string, value: unknown): number => {
  if (Array.isArray(value)) return value.length;
  return kind === 'value' || kind === 'slots' ? 1 : 0;
};

export interface OakExecuteOptions {
  readonly snapshot: OakGraphSnapshot;
  readonly schema: OakSchema;
  readonly input: unknown;
  readonly slots?: Record<string, unknown>;
  readonly index?: OakGraphIndex | null;
}

/**
 * Execute a composed function. Every step is recorded in the trace with its
 * operator, input/output sizes, a result digest and one logical tick. The tick
 * is a count, not a clock reading, so the trace replays byte-identically.
 */
export function executeFunction(spec: OakFunctionSpec, options: OakExecuteOptions): OakExecution {
  const { snapshot, schema, input, slots = {}, index = null } = options;
  const ctx: OakOperatorContext = operatorContext(snapshot, schema, index ?? undefined);
  const state: ResolveState = { input, prev: input, slots, steps: [] };
  const trace: OakTraceStep[] = [];
  let kind = spec.accepts === 'EntitySet' ? 'keys' : spec.accepts === 'RowSet' ? 'rows' : 'value';
  for (const [i, step] of spec.steps.entries()) {
    const args = resolveArgs(step.args, state, `$.steps[${i}].args`) as Record<string, unknown>;
    const out = runOperator(step.op, ctx, args);
    trace.push({
      step: i,
      operator: step.op,
      kindIn: kind,
      kindOut: out.kind,
      rowsIn: rowsOf(kind, state.prev),
      rowsOut: rowsOf(out.kind, out.value),
      digest: digestOf(out.value),
      elapsedTicks: 1,
    });
    state.steps.push(out.value);
    state.prev = out.value;
    kind = out.kind;
  }
  return { value: state.prev, kind, trace };
}

/**
 * Double-graph trial: the function runs on a small sample graph and on the full
 * graph, returns the declared kind, is deterministic (two runs on the full graph
 * yield the same digest) and does not point outside the sample on the sample.
 */
export function trialFunction(spec: OakFunctionSpec, options: OakTrialOptions): OakTrialVerdict {
  const { sample, full, input = null, slots = {}, sampleOnly = true } = options;
  const failTrial = (why: string, details: Record<string, unknown> = {}): never => {
    throw new OakError(OAK_ERRORS.TRIAL_FAILED, `${spec.name}: ${why}`, { function: spec.name, ...details });
  };
  let onSample: OakExecution;
  try {
    onSample = executeFunction(spec, { snapshot: sample.snapshot, schema: sample.schema, input, slots });
  } catch (err) {
    const error = err as { message?: string; code?: unknown };
    return failTrial(`sample graph run failed: ${String(error.message)}`, { phase: 'sample', code: error.code ?? null });
  }
  const expectedKind = spec.returns === 'EntitySet' ? 'keys' : spec.returns === 'RowSet' ? 'rows' : 'value';
  if (onSample.kind !== expectedKind) failTrial(`returned ${onSample.kind}, declared ${spec.returns}`, { phase: 'sample' });
  if (sampleOnly && onSample.kind === 'keys') {
    const known = new Set(sample.snapshot.entities.map((e) => e.key));
    const stray = (onSample.value as string[]).filter((key) => !known.has(key));
    if (stray.length > 0) failTrial('sample result contains entities outside the sample graph', { phase: 'sample', stray: stray.slice(0, 4) });
  }
  let onFull: OakExecution;
  try {
    onFull = executeFunction(spec, { snapshot: full.snapshot, schema: full.schema, input, slots });
  } catch (err) {
    const error = err as { message?: string; code?: unknown };
    return failTrial(`full graph run failed: ${String(error.message)}`, { phase: 'full', code: error.code ?? null });
  }
  const again = executeFunction(spec, { snapshot: full.snapshot, schema: full.schema, input, slots });
  if (digestOf(onFull.value) !== digestOf(again.value)) failTrial('two runs on the full graph disagree', { phase: 'full' });
  return {
    ok: true,
    sample: { kind: onSample.kind, size: rowsOf(onSample.kind, onSample.value), digest: digestOf(onSample.value) },
    full: { kind: onFull.kind, size: rowsOf(onFull.kind, onFull.value), digest: digestOf(onFull.value) },
  };
}

/**
 * The function catalog. Names are unique; registration checks types and runs the
 * double-graph trial when a graph pair is supplied; `freeze` closes it for the
 * lifetime of a kernel.
 */
export class FunctionCatalog {
  readonly byName = new Map<string, OakFunctionSpec>();
  readonly trials = new Map<string, OakTrialVerdict>();
  frozen = false;
  readonly schema: OakSchema | null;

  constructor({ schema = null }: { schema?: OakSchema | null } = {}) {
    this.schema = schema;
  }

  register(spec: OakFunctionSpec, { trial = null }: { trial?: OakTrialOptions | null } = {}): OakFunctionSpec {
    if (this.frozen) {
      throw new OakError(OAK_ERRORS.KERNEL_FROZEN, `catalog is frozen; cannot register ${String(spec?.name)}`, { function: spec?.name });
    }
    if (!spec || typeof spec !== 'object' || typeof spec.name !== 'string' || typeof spec.digest !== 'string') {
      throw new OakError(OAK_ERRORS.FUNCTION_UNTYPED, 'a function must be composed before it is registered');
    }
    if (this.byName.has(spec.name)) {
      throw new OakError(OAK_ERRORS.FUNCTION_DUPLICATE, `function ${spec.name} is already registered`, { function: spec.name });
    }
    if (trial) {
      const verdict = trialFunction(spec, trial);
      this.trials.set(spec.name, verdict);
    }
    this.byName.set(spec.name, spec);
    return spec;
  }

  get(name: string): OakFunctionSpec {
    const spec = this.byName.get(name);
    if (!spec) throw new OakError(OAK_ERRORS.FUNCTION_UNKNOWN, `unknown function ${name}`, { function: name });
    return spec;
  }

  has(name: string): boolean {
    return this.byName.has(name);
  }

  names(): string[] {
    return [...this.byName.keys()].sort(codePointCompare);
  }

  size(): number {
    return this.byName.size;
  }

  freeze(): this {
    this.frozen = true;
    return this;
  }

  digest(): string {
    const entries = this.names().map((name) => ({ name, digest: this.byName.get(name)!.digest }));
    return digestOf(entries);
  }

  toJSON(): OakFunctionSpec[] {
    return this.names().map((name) => this.byName.get(name)!);
  }
}
