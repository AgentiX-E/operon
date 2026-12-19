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
import { hash } from './hash.mjs';

const GENESIS = 'GENESIS';
const MUTATING_VERBS = ['set', 'update', 'delete', 'patch', 'remove', 'rewrite', 'truncate', 'compact'];

export class BehaviorLog {
  constructor() {
    this._records = [];
    this.rejections = [];
  }

  append(record) {
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      this.rejections.push({ field: null, error: BEHAVIOR_ERRORS.FORBIDDEN });
      return { ok: false, error: BEHAVIOR_ERRORS.FORBIDDEN, field: null };
    }
    for (const field of BEHAVIOR_FORBIDDEN_FIELDS) {
      if (Object.hasOwn(record, field)) {
        this.rejections.push({ field, error: BEHAVIOR_ERRORS.FORBIDDEN });
        return { ok: false, error: BEHAVIOR_ERRORS.FORBIDDEN, field };
      }
    }
    for (const field of Object.keys(record)) {
      if (!BEHAVIOR_ALLOWED_FIELDS.includes(field)) {
        this.rejections.push({ field, error: BEHAVIOR_ERRORS.FORBIDDEN });
        return { ok: false, error: BEHAVIOR_ERRORS.FORBIDDEN, field };
      }
    }
    const prev = this.head().digest;
    const lsn = this._records.length + 1;
    const body = { lsn, ...record };
    const digest = hash({ prev, body });
    this._records.push({ ...body, prev, digest });
    return { ok: true, lsn, digest };
  }

  head() {
    return this._records.length
      ? { lsn: this._records.at(-1).lsn, digest: this._records.at(-1).digest }
      : { lsn: 0, digest: GENESIS };
  }

  get length() {
    return this._records.length;
  }

  /** A read-only projection; every record is frozen so a caller cannot rewrite history. */
  read({ afterLsn = 0, kind } = {}) {
    return this._records
      .filter((r) => r.lsn > afterLsn && (!kind || r.kind === kind))
      .map((r) => Object.freeze({ ...r, verdict: r.verdict ? Object.freeze({ ...r.verdict }) : undefined }));
  }

  /** Walk the chain and report the first link that does not hold. */
  verify() {
    let prev = GENESIS;
    for (const record of this._records) {
      if (record.prev !== prev) return { ok: false, at: record.lsn, error: BEHAVIOR_ERRORS.CHAIN };
      const { prev: _p, digest, ...body } = record;
      if (hash({ prev, body }) !== digest) return { ok: false, at: record.lsn, error: BEHAVIOR_ERRORS.CHAIN };
      prev = digest;
    }
    return { ok: true, records: this._records.length };
  }

  /**
   * The negative surface: every mutating verb a caller might reach for is
   * refused by name. No branch succeeds, which is what append-only means.
   */
  attemptMutation(verb, lsn) {
    if (!MUTATING_VERBS.includes(verb)) return { ok: false, error: 'E_UNKNOWN_VERB' };
    return { ok: false, error: BEHAVIOR_ERRORS.FROZEN, verb, lsn };
  }

  /** No method on this class optimises, reflects, trains, or tunes. */
  optimizationConsumers() {
    return Object.getOwnPropertyNames(BehaviorLog.prototype)
      .filter((name) => /^(optimize|reflect|train|tune)/.test(name)).length;
  }
}

/** Redaction happens at capture; a history that can be edited later is not evidence. */
export function redact(record, policy = {}) {
  const fields = policy.fields ?? ['args_digest'];
  const out = { ...record };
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
export function redactionComplete(record, policy = {}) {
  const fields = policy.fields ?? ['args_digest'];
  return fields.every((field) => record[field] === undefined || /^[0-9a-f]{64}$/.test(String(record[field])));
}
