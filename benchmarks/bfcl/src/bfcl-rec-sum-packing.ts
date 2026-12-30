// Host-managed writer for the BFCL v4 `memory_rec_sum` backend.
//
// The upstream recursive-summarization backend keeps one string of at most
// 10,000 code points and relies on the model to transcribe every user message
// and shorten the string when it grows. Measured runs showed the model doing
// neither reliably: the best protocol arm scored 95/155, and every protocol
// that asked the model to compact the whole string ran out of budget because
// the whole-string rewrites exceeded the 10,000-character cap.
//
// This module mirrors the managed writers that took `memory_kv` and
// `memory_vector` to 145/155 and 149/155: the host owns the string.
//
// - The host appends every user message verbatim to `store.memory` as the
//   turn begins; the model answers from the memory it reads back with
//   `memory_retrieve`.
// - When the append would exceed the cap, the host asks the injected
//   compactor for a fact ledger of at most `targetChars` code points. The
//   compactor receives the whole transcript and the exact character budget.
// - When no compactor is supplied, the compactor fails, or its output does
//   not fit, the host falls back to keeping the newest tail of the transcript
//   (the current user message included) within the cap.
// - Every memory tool call (`memory_append`, `memory_update`,
//   `memory_replace`, `memory_clear`, `memory_retrieve`) is answered with a
//   short status string and never touches the host-owned string: the memory
//   is printed in the system prompt at the start of every episode, so a
//   retrieval round trip would only re-send the same text and inflate the
//   prompt.

import { parseBfclCallString } from './bfcl-call-string.js';
import { isObject } from './support.js';
import { resultString } from './py-runtime.js';

export const BFCL_MANAGED_REC_SUM_LIMIT = 10000;
export const BFCL_MANAGED_REC_SUM_TARGET = 9000;

export const BFCL_MANAGED_REC_SUM_STATUS = 'Memory is maintained by the host and printed in the system prompt; no memory tool call is needed.';

export const BFCL_REC_SUM_COMPACT_INSTRUCTIONS = 'You are compacting a personal-memory transcript into a fact ledger. '
  + 'Preserve every fact the user stated: names, numbers, dates, times, amounts, units, places, labels, '
  + 'preferences, plans, list items, questions asked and later corrections, keeping their exact spellings '
  + 'and values. Merge duplicates and drop greetings, filler and repeated words. Write one fact per line '
  + 'and output only the ledger, no preamble or commentary.';

export interface BfclManagedRecSumStore {
  memory: string;
}

export type BfclRecSumCompactor = (text: string, targetChars: number) => Promise<string>;

export interface BfclManagedRecSumWriterOptions {
  store: BfclManagedRecSumStore;
  compact?: BfclRecSumCompactor | null;
  limit?: number;
  targetChars?: number;
}

export interface BfclManagedRecSumWriter {
  /** Append one user message, compacting the transcript when it would overflow. */
  absorb(text: unknown): Promise<void>;
  /** Intercept one model call string; `null` means "not intercepted". */
  handle(callString: unknown): string | null;
  /** Current host-owned memory string. */
  memory(): string;
}

function pointsLength(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

function tailPoints(text: string, max: number): string {
  if (max <= 0) return '';
  const points = [...text];
  return points.length <= max ? text : points.slice(points.length - max).join('');
}

/** Build the compaction request sent to the compactor model. */
export function buildBfclRecSumCompactPrompt(transcript: string, targetChars: number): string {
  if (typeof transcript !== 'string') throw new TypeError('transcript must be a string');
  if (!Number.isInteger(targetChars) || targetChars < 1) {
    throw new TypeError('targetChars must be a positive integer');
  }
  return `${BFCL_REC_SUM_COMPACT_INSTRUCTIONS}\n`
    + `The ledger must be at most ${targetChars} characters.\n\nTRANSCRIPT:\n${transcript}`;
}

export function createBfclManagedRecSumWriter(
  options: BfclManagedRecSumWriterOptions,
): BfclManagedRecSumWriter {
  if (!isObject(options) || !isObject(options.store)) {
    throw new TypeError('createBfclManagedRecSumWriter needs a store object');
  }
  const store = options.store;
  if (typeof store.memory !== 'string') {
    throw new TypeError('managed rec-sum store must expose a memory string');
  }
  const limit = options.limit === undefined ? BFCL_MANAGED_REC_SUM_LIMIT : options.limit;
  if (!Number.isInteger(limit) || limit < 2) {
    throw new TypeError('limit must be an integer >= 2');
  }
  const targetChars = options.targetChars === undefined
    ? Math.min(BFCL_MANAGED_REC_SUM_TARGET, limit)
    : options.targetChars;
  if (!Number.isInteger(targetChars) || targetChars < 1 || targetChars > limit) {
    throw new TypeError('targetChars must be an integer between 1 and limit');
  }
  const compact = options.compact ?? null;
  if (compact !== null && typeof compact !== 'function') {
    throw new TypeError('compact must be a function or null');
  }

  const fitTail = (current: string, message: string): string => {
    const messagePoints = pointsLength(message);
    if (messagePoints >= limit) return tailPoints(message, limit);
    const room = limit - messagePoints - 1;
    if (room <= 0) return message;
    return `${tailPoints(current, room)}\n${message}`;
  };

  return {
    async absorb(text: unknown): Promise<void> {
      const message = typeof text === 'string' ? text : String(text);
      if (message === '') return;
      const current = store.memory;
      const candidate = current === '' ? message : `${current}\n${message}`;
      if (pointsLength(candidate) <= limit) {
        store.memory = candidate;
        return;
      }
      if (compact !== null) {
        let compacted: string | null = null;
        try {
          compacted = await compact(candidate, targetChars);
        } catch {
          compacted = null;
        }
        if (typeof compacted === 'string') {
          const trimmed = compacted.trim();
          if (trimmed !== '' && pointsLength(trimmed) <= limit) {
            store.memory = trimmed;
            return;
          }
        }
      }
      store.memory = fitTail(current, message);
    },
    handle(callString: unknown): string | null {
      let name: string;
      try {
        name = parseBfclCallString(callString).name;
      } catch {
        return null;
      }
      if (name === 'memory_append' || name === 'memory_update'
        || name === 'memory_replace' || name === 'memory_clear'
        || name === 'memory_retrieve') {
        return resultString({ status: BFCL_MANAGED_REC_SUM_STATUS });
      }
      return null;
    },
    memory(): string {
      return store.memory;
    },
  };
}
