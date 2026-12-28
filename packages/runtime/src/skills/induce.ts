// Trajectory induction: majority vote over successful traces, ordered by mean
// relative position. A single trace is a single sample and is never enough --
// the threshold is ceil(k / 2), so k = 1 admits every step of that one trace,
// and the caller is expected to gate the result before registration.

import { isObject } from './apiskill/internal.js';

interface TraceStep {
  tool?: string;
  op?: string;
  [key: string]: unknown;
}

interface Trace {
  steps?: readonly TraceStep[];
  satisfied?: boolean;
  context?: string;
  [key: string]: unknown;
}

type TraceInput = Trace | null | undefined;

interface PositionStats {
  count: number;
  sum: number;
  first: number;
}

interface AggregateStats {
  presence: number;
  sum: number;
  count: number;
  firstSeen: number;
}

interface AdmittedEntry {
  op: string;
  presence: number;
  meanPosition: number;
}

interface InducedSkill {
  k: number;
  threshold: number;
  admitted: string[];
  steps: Array<{ op: string }>;
  statistics: AdmittedEntry[];
}

export function toolOf(step: unknown): string | null {
  if (!isObject(step)) return null;
  return typeof step.tool === 'string' && step.tool.length > 0 ? step.tool
    : (typeof step.op === 'string' && step.op.length > 0 ? step.op : null);
}

/**
 * @param {Array<{ steps?: Array<{tool?: string, op?: string}>, satisfied?: boolean, context?: string }>} traces
 * @param {{ minTraces?: number }} [options]
 */
export function induceSkill(
  traces: readonly TraceInput[],
  { minTraces = 1 }: { minTraces?: number } = {},
): InducedSkill {
  if (!Array.isArray(traces)) throw new TypeError('traces must be an array');
  if (!Number.isInteger(minTraces) || minTraces < 1) throw new TypeError('minTraces must be a positive integer');
  const usable = traces.filter((t): t is Trace => t !== null && t !== undefined && t.satisfied !== false);
  const k = usable.length;
  const threshold = k === 0 ? 0 : Math.ceil(k / 2);
  const stats = new Map<string, AggregateStats>();
  for (const trace of usable) {
    const steps: readonly TraceStep[] = Array.isArray(trace.steps) ? trace.steps : [];
    const positions = new Map<string, PositionStats>();
    steps.forEach((step, index) => {
      const tool = toolOf(step);
      if (tool === null) return;
      let entry = positions.get(tool);
      if (entry === undefined) {
        entry = { count: 0, sum: 0, first: index };
        positions.set(tool, entry);
      }
      entry.count += 1;
      entry.sum += steps.length <= 1 ? 0 : index / (steps.length - 1);
    });
    for (const [tool, entry] of positions) {
      const agg = stats.get(tool) ?? { presence: 0, sum: 0, count: 0, firstSeen: entry.first };
      agg.presence += 1;
      agg.sum += entry.sum / entry.count;
      agg.count += 1;
      stats.set(tool, agg);
    }
  }
  const admitted: AdmittedEntry[] = [...stats.entries()]
    .filter(([, agg]) => k > 0 && agg.presence >= threshold)
    .map(([tool, agg]) => ({ op: tool, presence: agg.presence, meanPosition: agg.sum / agg.count }))
    .sort((a, b) => a.meanPosition - b.meanPosition || a.op.localeCompare(b.op));
  return {
    k,
    threshold,
    admitted: admitted.map((a) => a.op),
    steps: admitted.map((a) => ({ op: a.op })),
    statistics: admitted,
  };
}

/**
 * Context-scoped variants: one induced skill per trace.context. Conditional
 * steps (only valid in one context) stay in that context's variant instead of
 * being voted into the unconditioned procedure.
 */
export function induceVariants(
  traces: readonly TraceInput[],
  { minPerContext = 1 }: { minPerContext?: number } = {},
): Array<InducedSkill & { context: string }> {
  if (!Array.isArray(traces)) throw new TypeError('traces must be an array');
  const groups = new Map<string, TraceInput[]>();
  for (const trace of traces) {
    const context = typeof trace?.context === 'string' && trace.context.length > 0 ? trace.context : 'default';
    let group = groups.get(context);
    if (group === undefined) {
      group = [];
      groups.set(context, group);
    }
    group.push(trace);
  }
  const variants: Array<InducedSkill & { context: string }> = [];
  for (const [context, group] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (group.length < minPerContext) continue;
    const induced = induceSkill(group);
    variants.push({ context, ...induced });
  }
  return variants;
}
