// Observability: the read model a console reads and the span attributes a trace
// carries.
//
// Three rules hold here. First, everything projected is read from the same
// values the audit chain and the evaluator use, so a dashboard cannot disagree
// with the evidence. Second, no projection reads a wall clock: durations in
// traces are operator ticks, and timestamps in the audit chain are a logical
// counter. Third, label cardinality is bounded: a metric is keyed by operator
// name, refusal code, repair reason, kernel id and generation -- all finite sets
// -- never by an entity id, a query string or a task description.

import { OAK_ERRORS } from './errors.js';
import { OAK_OPERATORS } from './operators.js';
import { digestOf, codePointCompare } from './canonical.js';
import type { OakKernel, OakVerdict } from './kernel.js';
import type { OakAuditEvent } from './audit.js';

export const OAK_OPERATOR_SET = OAK_OPERATORS;

export interface OakSpanEvent {
  name: string;
  attributes: Record<string, unknown>;
}

export interface OakSpan {
  name: 'oak.execute';
  resource: string | null;
  attributes: Record<string, unknown>;
  events: OakSpanEvent[];
}

export interface OakMetrics {
  executions: number;
  refused: number;
  abstained: number;
  operators: Record<string, number>;
  refusals: Record<string, number>;
  repairs: Record<string, number>;
  generations: Record<string, number>;
  rowsOut: number;
  steps: number;
  labels: {
    operators: readonly string[];
    refusalCodes: string[];
    operatorCardinality: number;
    maxOperatorSet: number;
  };
  bounded: boolean;
}

export interface OakReadModel {
  kernels: Array<{
    id: string;
    generation: number;
    parentRef: string | null;
    frozen: boolean;
    schemaDigest: string;
    graphFingerprint: string;
    functionCount: number;
    operatorSet: number;
  }>;
  byGeneration: Record<number, {
    kernelId: string;
    parentRef: string | null;
    schemaDigest: string;
    graphFingerprint: string;
    functions: string[];
    policy: OakKernel['policy'];
  }>;
  generations: number;
  replans: number;
  audit: { length: number; head: string | null; operations: Record<string, number> };
  metrics: OakMetrics;
  digest: string;
}

export interface OakLineageLike {
  readonly kernels: Map<string, OakKernel>;
  replannedCount?: () => number;
  readonly replans?: readonly unknown[];
}

export interface OakTrailLike {
  readonly events?: readonly OakAuditEvent[];
}

const bump = (map: Record<string, number>, key: string): void => { map[key] = (map[key] ?? 0) + 1; };

/** One span per kernel execution, with attributes as plain values. */
export function spanForVerdict(verdict: Partial<OakVerdict>, { instanceId = null }: { readonly instanceId?: string | null } = {}): OakSpan {
  const trace = verdict.trace ?? [];
  const rows = verdict.rows ?? [];
  const repairs = verdict.repairs ?? [];
  return {
    name: 'oak.execute',
    resource: instanceId,
    attributes: {
      'oak.kernel.id': verdict.kernelId ?? null,
      'oak.kernel.generation': verdict.generation ?? null,
      'oak.result.ok': Boolean(verdict.ok),
      'oak.result.refused': Boolean(verdict.refused),
      'oak.result.abstained': Boolean(verdict.abstained),
      'oak.result.code': verdict.code ?? null,
      'oak.rows.out': rows.length,
      'oak.operators': trace.map((t) => t.operator),
      'oak.operators.steps': trace.length,
      'oak.repairs': repairs.map((r) => r.why),
    },
    events: trace.map((step) => ({
      name: `oak.operator.${step.operator}`,
      attributes: {
        'oak.operator': step.operator,
        'oak.rows.in': step.rowsIn,
        'oak.rows.out': step.rowsOut,
        'oak.digest': step.digest,
        'oak.ticks': step.elapsedTicks,
      },
    })),
  };
}

/** Aggregate verdicts into bounded-label counts. */
export function projectMetrics(verdicts: readonly Partial<OakVerdict>[]): OakMetrics {
  const operators: Record<string, number> = {};
  const refusals: Record<string, number> = {};
  const repairs: Record<string, number> = {};
  const generations: Record<string, number> = {};
  let executions = 0;
  let refused = 0;
  let abstained = 0;
  let rowsOut = 0;
  let steps = 0;
  for (const verdict of verdicts) {
    executions += 1;
    if (!verdict.ok) { refused += 1; bump(refusals, verdict.code ?? 'unknown'); }
    if (verdict.abstained) abstained += 1;
    for (const change of verdict.repairs ?? []) bump(repairs, change.why ?? 'unknown');
    if (verdict.generation !== undefined) bump(generations, String(verdict.generation));
    for (const step of verdict.trace ?? []) {
      bump(operators, step.operator);
      steps += 1;
      rowsOut += step.rowsOut ?? 0;
    }
  }
  const knownOperators = OAK_OPERATOR_SET as readonly string[];
  const knownErrors = Object.values(OAK_ERRORS) as readonly string[];
  const unknownOperators = Object.keys(operators).filter((name) => !knownOperators.includes(name));
  const unknownRefusals = Object.keys(refusals).filter((code) => code !== 'unknown' && !knownErrors.includes(code));
  return {
    executions,
    refused,
    abstained,
    operators,
    refusals,
    repairs,
    generations,
    rowsOut,
    steps,
    labels: {
      operators: OAK_OPERATOR_SET,
      refusalCodes: unknownRefusals,
      operatorCardinality: Object.keys(operators).length,
      maxOperatorSet: OAK_OPERATOR_SET.length,
    },
    bounded: unknownOperators.length === 0 && unknownRefusals.length === 0
      && Object.keys(operators).length <= OAK_OPERATOR_SET.length,
  };
}

/** The console's read model over a lineage and its trail. */
export function readModel({
  lineage, trail, verdicts = [],
}: {
  readonly lineage: OakLineageLike;
  readonly trail: OakTrailLike | readonly OakAuditEvent[];
  readonly verdicts?: readonly Partial<OakVerdict>[];
}): OakReadModel {
  const kernels = [...lineage.kernels.values()].sort((a, b) => a.generation - b.generation || codePointCompare(a.id, b.id));
  const events: readonly OakAuditEvent[] = Array.isArray(trail) ? trail : (trail as OakTrailLike).events ?? [];
  const operations: Record<string, number> = {};
  for (const event of events) bump(operations, event.operation);
  const metrics = projectMetrics(verdicts);
  const byGeneration: OakReadModel['byGeneration'] = {};
  for (const kernel of kernels) {
    byGeneration[kernel.generation] = {
      kernelId: kernel.id,
      parentRef: kernel.parentRef,
      schemaDigest: digestOf(kernel.schema),
      graphFingerprint: kernel.graph.fingerprint,
      functions: kernel.functions.map((f) => f.name),
      policy: kernel.policy,
    };
  }
  return {
    kernels: kernels.map((k) => ({
      id: k.id,
      generation: k.generation,
      parentRef: k.parentRef,
      frozen: k.frozen,
      schemaDigest: digestOf(k.schema),
      graphFingerprint: k.graph.fingerprint,
      functionCount: k.functions.length,
      operatorSet: OAK_OPERATOR_SET.length,
    })),
    byGeneration,
    generations: kernels.length,
    replans: lineage.replannedCount ? lineage.replannedCount() : (lineage.replans ?? []).length,
    audit: {
      length: events.length,
      head: events.length > 0 ? events[events.length - 1]!.chain.hash : null,
      operations,
    },
    metrics,
    digest: digestOf({
      kernels: kernels.map((k) => k.id),
      metrics: { operators: metrics.operators, refusals: metrics.refusals, repairs: metrics.repairs },
    }),
  };
}

/** A label is safe for a metric when it comes from a closed set, not from data. */
export function labelCardinality(values: readonly string[], allowed?: readonly string[]): { unique: number; stray: string[]; bounded: boolean } {
  const unique = [...new Set(values)].sort(codePointCompare);
  const stray = allowed ? unique.filter((v) => !allowed.includes(v)) : [];
  return { unique: unique.length, stray, bounded: stray.length === 0 };
}
