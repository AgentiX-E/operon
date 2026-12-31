// The behaviour history: append-only, hash-chained, and not an optimiser.
//
// A run writes what it did. Nothing reads that log back to change behaviour on
// its own initiative: there is no reflection field, no prompt update, no
// automatic skill generation. The seven forbidden fields are named
// individually so a refusal can say which one, and the allowed set is closed
// so an unlisted field is not a loophole.

import {
  BEHAVIOR_ALLOWED_FIELDS,
  BEHAVIOR_ERRORS,
  BEHAVIOR_FORBIDDEN_FIELDS,
} from '@agentix-e/operon-specs';
import { hash } from './hash.js';

const GENESIS = 'GENESIS';
const MUTATING_VERBS: readonly string[] = ['set', 'update', 'delete', 'patch', 'remove', 'rewrite', 'truncate', 'compact'];

interface StoredBehaviorRecord {
  lsn: number;
  prev: string;
  digest: string;
  [key: string]: unknown;
}

interface BehaviorRejection {
  field: string | null;
  error: string;
}

type AppendResult =
  | { ok: true; lsn: number; digest: string }
  | { ok: false; error: string; field: string | null };

interface BehaviorHead {
  lsn: number;
  digest: string;
}

interface ReadOptions {
  afterLsn?: number;
  kind?: string;
}

interface VerifyResultOk {
  ok: true;
  records: number;
}

interface VerifyResultBroken {
  ok: false;
  at: number;
  error: string;
}

type VerifyResult = VerifyResultOk | VerifyResultBroken;

interface MutationAttemptResult {
  ok: false;
  error: string;
  verb?: unknown;
  lsn?: unknown;
}

interface RedactPolicy {
  fields?: readonly string[];
}

export class BehaviorLog {
  _records: StoredBehaviorRecord[];
  rejections: BehaviorRejection[];

  constructor() {
    this._records = [];
    this.rejections = [];
  }

  append(record: unknown): AppendResult {
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      this.rejections.push({ field: null, error: BEHAVIOR_ERRORS.FORBIDDEN });
      return { ok: false, error: BEHAVIOR_ERRORS.FORBIDDEN, field: null };
    }
    const entry = record as Record<string, unknown>;
    for (const field of BEHAVIOR_FORBIDDEN_FIELDS) {
      if (Object.hasOwn(entry, field)) {
        this.rejections.push({ field, error: BEHAVIOR_ERRORS.FORBIDDEN });
        return { ok: false, error: BEHAVIOR_ERRORS.FORBIDDEN, field };
      }
    }
    for (const field of Object.keys(entry)) {
      if (!BEHAVIOR_ALLOWED_FIELDS.some((allowed) => allowed === field)) {
        this.rejections.push({ field, error: BEHAVIOR_ERRORS.FORBIDDEN });
        return { ok: false, error: BEHAVIOR_ERRORS.FORBIDDEN, field };
      }
    }
    if (!redactionComplete(entry)) {
      this.rejections.push({ field: 'args_digest', error: BEHAVIOR_ERRORS.REDACTION });
      return { ok: false, error: BEHAVIOR_ERRORS.REDACTION, field: 'args_digest' };
    }
    const prev = this.head().digest;
    const lsn = this._records.length + 1;
    const body = { lsn, ...entry };
    const digest = hash({ prev, body });
    this._records.push({ lsn, ...entry, prev, digest });
    return { ok: true, lsn, digest };
  }

  head(): BehaviorHead {
    const last = this._records.at(-1);
    return last !== undefined
      ? { lsn: last.lsn, digest: last.digest }
      : { lsn: 0, digest: GENESIS };
  }

  get length(): number {
    return this._records.length;
  }

  /** A read-only projection; every record is frozen so a caller cannot rewrite history. */
  read({ afterLsn = 0, kind }: ReadOptions = {}): ReadonlyArray<StoredBehaviorRecord> {
    return this._records
      .filter((r) => r.lsn > afterLsn && (!kind || r.kind === kind))
      .map((r) => Object.freeze({
        ...r,
        verdict: r.verdict ? Object.freeze({ ...(r.verdict as Record<string, unknown>) }) : undefined,
      }));
  }

  /** Walk the chain and report the first link that does not hold. */
  verify(): VerifyResult {
    let prev = GENESIS;
    for (const record of this._records) {
      const { prev: recordPrev, digest, ...body } = record;
      if (recordPrev !== prev) return { ok: false, at: record.lsn, error: BEHAVIOR_ERRORS.CHAIN };
      if (hash({ prev, body }) !== digest) return { ok: false, at: record.lsn, error: BEHAVIOR_ERRORS.CHAIN };
      prev = digest;
    }
    return { ok: true, records: this._records.length };
  }

  /**
   * The negative surface: every mutating verb a caller might reach for is
   * refused by name. No branch succeeds, which is what append-only means.
   */
  attemptMutation(verb: unknown, lsn?: unknown): MutationAttemptResult {
    if (!MUTATING_VERBS.some((known) => known === verb)) return { ok: false, error: 'E_UNKNOWN_VERB' };
    return { ok: false, error: BEHAVIOR_ERRORS.FROZEN, verb, lsn };
  }

  /** No method on this class optimises, reflects, trains, or tunes. */
  optimizationConsumers(): number {
    return Object.getOwnPropertyNames(BehaviorLog.prototype)
      .filter((name) => /^(optimize|reflect|train|tune)/.test(name)).length;
  }
}

/** Redaction happens at capture; a history that can be edited later is not evidence. */
export function redact(record: Record<string, unknown>, policy: RedactPolicy = {}): Record<string, unknown> {
  const fields = policy.fields ?? ['args_digest'];
  const out: Record<string, unknown> = { ...record };
  let applied = 0;
  for (const field of fields) {
    if (out[field] === undefined) continue;
    out[field] = hash(out[field]);
    applied += 1;
  }
  if (applied) out.redacted = applied;
  return out;
}

/** True when every field the policy would redact already carries a digest. */
export function redactionComplete(record: Record<string, unknown>, policy: RedactPolicy = {}): boolean {
  const fields = policy.fields ?? ['args_digest'];
  return fields.every((field) => record[field] === undefined || /^[0-9a-f]{64}$/.test(String(record[field])));
}
