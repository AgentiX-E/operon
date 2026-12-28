// The pinned evaluator: a version, a digest, a fixed denominator, and nothing
// that can be tuned after seeing a result.
//
// The evaluator answers one question per instance -- are the returned ids, in
// order, exactly the expected ids -- and classifies the miss. An abstention, a
// refusal, an exception and an empty plan are failures, never dropped rows. The
// denominator is reconciled against the corpus size on every run: a drift throws
// E_OAK_DENOMINATOR_DRIFT instead of quietly changing the percentage.

import { OAK_ERRORS, OakError } from './errors.js';
import { deepFreeze, digestOf } from './canonical.js';

export const EVALUATOR_RULES = Object.freeze([
  'score is 1 only when the verdict is ok, not refused, not abstained, and its ordered ids equal the expected ids',
  'an abstention or refusal is a 0, not a dropped row',
  'the denominator is the corpus size, checked by reconcile()',
  'the evaluator digest is part of the kernel id; a different digest is a different kernel',
]);

export interface OakScorableVerdict {
  readonly ok?: boolean;
  readonly abstained?: boolean;
  readonly code?: string | null;
  readonly ids?: readonly string[];
  readonly rows?: readonly unknown[];
  readonly trace?: readonly unknown[];
}

export interface OakScore {
  readonly score: 0 | 1;
  readonly reason: 'pass' | 'wrong' | 'refused' | 'abstain';
  readonly code: string | null;
  readonly got?: readonly string[];
  readonly want?: readonly string[];
}

export interface OakEvaluator {
  readonly id: string;
  readonly rules: readonly string[];
  readonly digest: string;
  score(instance: { readonly expected: readonly string[] }, verdict: OakScorableVerdict | null | undefined): OakScore;
}

export interface OakScoredRow {
  readonly instanceId: string;
  readonly score: 0 | 1;
  readonly reason: string;
  readonly code?: string | null;
  readonly family?: string;
}

export interface OakEvaluatorSummary {
  total: number;
  passed: number;
  failed: number;
  rate: number;
  percent: number;
  byReason: Record<string, number>;
  byCode: Record<string, number>;
  byFamily: Record<string, { total: number; passed: number }>;
}

export function createEvaluator({ id = 'oak-evaluator/topk@1' }: { id?: string } = {}): OakEvaluator {
  const body = { id, rules: EVALUATOR_RULES };
  const evaluator: OakEvaluator = {
    id,
    rules: EVALUATOR_RULES,
    digest: digestOf(body),
    score(instance, verdict) {
      if (!verdict || !verdict.ok) {
        return { score: 0, reason: 'refused', code: verdict?.code ?? null };
      }
      if (verdict.abstained) return { score: 0, reason: 'abstain', code: null };
      const got = verdict.ids ?? [];
      const want = instance.expected;
      if (got.length === want.length && got.every((v, i) => v === want[i])) {
        return { score: 1, reason: 'pass', code: null };
      }
      return { score: 0, reason: 'wrong', code: null, got, want };
    },
  };
  return deepFreeze(evaluator);
}

/** A run whose denominator is not the corpus size is not a measurement. */
export function reconcile(rows: readonly Pick<OakScoredRow, 'instanceId'>[], expectedTotal: number): { denominator: number; unique: number; ok: true } {
  const ids = new Set<string>();
  for (const row of rows) {
    if (ids.has(row.instanceId)) {
      throw new OakError(OAK_ERRORS.DENOMINATOR_DRIFT, `instance ${row.instanceId} was scored twice`, { instanceId: row.instanceId });
    }
    ids.add(row.instanceId);
  }
  if (rows.length !== expectedTotal) {
    throw new OakError(OAK_ERRORS.DENOMINATOR_DRIFT, `scored ${rows.length} rows against a denominator of ${expectedTotal}`, {
      scored: rows.length, expected: expectedTotal,
    });
  }
  return { denominator: rows.length, unique: ids.size, ok: true };
}

export function assertEvaluatorPinned(
  kernelEvaluator: { readonly digest?: string } | null | undefined,
  evaluator: OakEvaluator,
): string {
  if (!kernelEvaluator || kernelEvaluator.digest !== evaluator.digest) {
    throw new OakError(OAK_ERRORS.EVALUATOR_VERSION_MISMATCH, 'the kernel was frozen against a different evaluator', {
      kernel: kernelEvaluator?.digest ?? null, evaluator: evaluator.digest,
    });
  }
  return evaluator.digest;
}

export function summarize(scored: readonly OakScoredRow[]): OakEvaluatorSummary {
  const total = scored.length;
  const passed = scored.filter((r) => r.score === 1).length;
  const byReason: Record<string, number> = {};
  const byCode: Record<string, number> = {};
  const byFamily: Record<string, { total: number; passed: number }> = {};
  for (const row of scored) {
    byReason[row.reason] = (byReason[row.reason] ?? 0) + 1;
    if (row.code) byCode[row.code] = (byCode[row.code] ?? 0) + 1;
    const family = row.family ?? 'default';
    const fam = byFamily[family] ?? { total: 0, passed: 0 };
    fam.total += 1;
    if (row.score === 1) fam.passed += 1;
    byFamily[family] = fam;
  }
  const rate = total > 0 ? passed / total : 0;
  return {
    total,
    passed,
    failed: total - passed,
    rate,
    percent: Number((rate * 100).toFixed(2)),
    byReason,
    byCode,
    byFamily,
  };
}
