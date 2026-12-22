// Outbox: the durable side of the agent loop.
//
// interpretStep is pure and never causes a side effect. A step that needs the
// world produces an outbox entry instead: a frozen record keyed by
// `instanceId + taskPointer + attempt + payload digest`. The dispatcher is the
// only component that calls out, it delivers in order, and a failure leaves
// every undelivered entry in place for the next attempt rather than dropping
// or reordering it.

import { hash } from './hash.js';
import type { OutboxEntry } from './types.js';

type OutboxPlan = {
  entries: readonly OutboxEntry[];
  folded: number;
  foldedKeys: readonly string[];
  exhausted: number;
  exhaustedKeys: readonly string[];
};

type PlanOutboxOptions = {
  maxAttempts?: number | undefined;
};

type DispatchOutboxOptions = {
  deliver?: ((entry: Readonly<OutboxEntry>) => unknown) | undefined;
  maxAttempts?: number | undefined;
};

type OutboxDispatchResult = {
  delivered: number;
  folded: number;
  ackedKey: string | null;
  failedKey: string | null;
  attempts: number;
  pending: number;
  exhausted: boolean;
  code: string | null;
};

type OutboxError = Error & {
  code: string;
  details: Record<string, unknown>;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isUnknownArray = (value: unknown): value is unknown[] => Array.isArray(value);

export const OUTBOX_ERRORS = Object.freeze({
  ENTRY_INVALID: 'E_AGENT_OUTBOX_INVALID',
  SINK_CONTRACT: 'E_AGENT_OUTBOX_SINK',
  DELIVERY: 'E_AGENT_OUTBOX_DELIVERY',
  EXHAUSTED: 'E_AGENT_OUTBOX_EXHAUSTED',
});

const fail = (code: string, message: string, details: Record<string, unknown> = {}): OutboxError =>
  Object.assign(new Error(message), { code, details });

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

const positiveInteger = (value: unknown): boolean =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1;

/**
 * Create one frozen outbox entry. The idempotency key is derived from the
 * caller's identity fields and the payload digest, never from a clock or a
 * counter: the same work retried produces the same key and folds, while a
 * different payload under the same identity is a different entry.
 */
export function createOutboxEntry(input: unknown = {}): Readonly<OutboxEntry> {
  if (!isObject(input)) {
    throw fail(OUTBOX_ERRORS.ENTRY_INVALID, 'outbox entry input must be an object');
  }
  const { instanceId, taskPointer, attempt = 0, payload = null } = input;
  if (!isNonEmptyString(instanceId)) throw fail(OUTBOX_ERRORS.ENTRY_INVALID, 'instanceId must be a non-empty string');
  if (!isNonEmptyString(taskPointer)) throw fail(OUTBOX_ERRORS.ENTRY_INVALID, 'taskPointer must be a non-empty string');
  if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 0) {
    throw fail(OUTBOX_ERRORS.ENTRY_INVALID, 'attempt must be a non-negative integer');
  }
  const digest = hash({ instanceId, taskPointer, attempt, payload });
  const payloadDigest = hash(payload).slice(0, 16);
  return Object.freeze({
    instanceId,
    taskPointer,
    attempt,
    payload,
    idempotencyKey: `${instanceId}:${taskPointer}:${attempt}:${payloadDigest}`,
    digest,
  });
}

function assertEntry(entry: unknown): asserts entry is OutboxEntry {
  if (!isObject(entry)
    || !isNonEmptyString(entry.instanceId) || !isNonEmptyString(entry.taskPointer)
    || typeof entry.attempt !== 'number' || !Number.isInteger(entry.attempt) || entry.attempt < 0
    || !isNonEmptyString(entry.idempotencyKey) || !isNonEmptyString(entry.digest)) {
    throw fail(OUTBOX_ERRORS.ENTRY_INVALID, 'outbox entries must be created by createOutboxEntry');
  }
}

/**
 * Derive the dispatch plan without touching the world: valid entries in input
 * order, duplicate keys folded, and entries at or above the attempt cap listed
 * separately so the caller can report them without losing them.
 */
export function planOutbox(entries: unknown, { maxAttempts = 5 }: PlanOutboxOptions = {}): Readonly<OutboxPlan> {
  if (!isUnknownArray(entries)) throw fail(OUTBOX_ERRORS.ENTRY_INVALID, 'entries must be an array');
  if (!positiveInteger(maxAttempts)) throw fail(OUTBOX_ERRORS.ENTRY_INVALID, 'maxAttempts must be a positive integer');
  const seen = new Set<string>();
  const list: OutboxEntry[] = [];
  const foldedKeys: string[] = [];
  const exhaustedKeys: string[] = [];
  for (const entry of entries) {
    assertEntry(entry);
    if (seen.has(entry.idempotencyKey)) {
      foldedKeys.push(entry.idempotencyKey);
      continue;
    }
    seen.add(entry.idempotencyKey);
    if (entry.attempt >= maxAttempts) exhaustedKeys.push(entry.idempotencyKey);
    else list.push(entry);
  }
  return Object.freeze({
    entries: Object.freeze(list),
    folded: foldedKeys.length,
    foldedKeys: Object.freeze(foldedKeys),
    exhausted: exhaustedKeys.length,
    exhaustedKeys: Object.freeze(exhaustedKeys),
  });
}

const frozenResult = <T extends object>(fields: T): Readonly<T> => Object.freeze(fields);

/**
 * Deliver planned entries in order through the injected sink. The first
 * failure stops delivery; the failing entry and everything after it stays
 * pending. The sink receives the frozen entry, so it cannot rewrite the key it
 * was asked to deliver under.
 */
export async function dispatchOutbox(
  entries: unknown,
  { deliver, maxAttempts = 5 }: DispatchOutboxOptions = {},
): Promise<Readonly<OutboxDispatchResult>> {
  if (!isUnknownArray(entries)) throw fail(OUTBOX_ERRORS.ENTRY_INVALID, 'entries must be an array');
  if (!positiveInteger(maxAttempts)) throw fail(OUTBOX_ERRORS.ENTRY_INVALID, 'maxAttempts must be a positive integer');
  if (typeof deliver !== 'function') throw fail(OUTBOX_ERRORS.SINK_CONTRACT, 'deliver must be a function');
  const plan = planOutbox(entries, { maxAttempts });
  const byKey = new Map<string, OutboxEntry>();
  for (const entry of entries) {
    assertEntry(entry);
    byKey.set(entry.idempotencyKey, entry);
  }

  const totalUnique = plan.entries.length + plan.exhausted;
  if (plan.exhausted > 0) {
    const key = plan.exhaustedKeys[0];
    if (key !== undefined) {
      const entry = byKey.get(key);
      if (entry !== undefined) {
        return frozenResult({
          delivered: 0,
          folded: plan.folded,
          ackedKey: null,
          failedKey: key,
          attempts: entry.attempt + 1,
          pending: totalUnique,
          exhausted: true,
          code: OUTBOX_ERRORS.EXHAUSTED,
        });
      }
    }
  }

  let delivered = 0;
  let ackedKey: string | null = null;
  for (const entry of plan.entries) {
    try {
      await deliver(entry);
    } catch (err) {
      const attempts = entry.attempt + 1;
      const code = isObject(err) && isNonEmptyString(err.code) ? err.code : OUTBOX_ERRORS.DELIVERY;
      return frozenResult({
        delivered,
        folded: plan.folded,
        ackedKey,
        failedKey: entry.idempotencyKey,
        attempts,
        pending: totalUnique - delivered,
        exhausted: attempts >= maxAttempts,
        code,
      });
    }
    delivered += 1;
    ackedKey = entry.idempotencyKey;
  }
  return frozenResult({
    delivered,
    folded: plan.folded,
    ackedKey,
    failedKey: null,
    attempts: 0,
    pending: 0,
    exhausted: false,
    code: null,
  });
}
