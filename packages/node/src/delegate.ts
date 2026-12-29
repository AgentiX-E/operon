// Host-side agent delegate over the digest-chained node journal.
//
// The gateway forwards one closed `{ opId, runId, pc, step, effect }` envelope
// per server-authoritative effect. This port executes the effect once, records
// the outcome in the node journal under an intent-scoped idempotency key, and
// reports the journal position and digest as the authority receipt. A replay
// of the same operation key returns the originally committed value and receipt
// instead of executing again -- including after a restart, when the delegate
// indexes the durable journal before its first execution -- and concurrent
// calls for one key share one in-flight execution. A refusal from the executor
// is never journaled, so a retry after a policy refusal stays a refusal rather
// than replaying a stale success.

import type { JsonValue, Position, StoragePort } from '@agentix-e/operon-specs';
import { NodeError, NODE_ERRORS } from './errors.js';

export interface NodeAgentDelegateRequest {
  readonly opId: string;
  readonly runId: string;
  readonly pc: number;
  readonly step: Readonly<Record<string, unknown>>;
  readonly effect: Readonly<Record<string, unknown>>;
}

export type NodeAgentDelegateExecute = (
  request: NodeAgentDelegateRequest, sessionId: string,
) => unknown;

export interface NodeAgentDelegateAuthority {
  readonly position: number;
  readonly digest: string;
}

export type NodeAgentDelegateResult =
  | { readonly ok: true; readonly value: JsonValue; readonly authority: NodeAgentDelegateAuthority }
  | { readonly ok: false; readonly code: string };

export interface NodeAgentDelegate {
  delegate(
    request: NodeAgentDelegateRequest, sessionId: string,
  ): Promise<NodeAgentDelegateResult> | NodeAgentDelegateResult;
}

export interface NodeAgentDelegateOptions {
  /** Journal the effect records are committed to; append and read are enough. */
  readonly storage: Pick<StoragePort, 'append' | 'read'>;
  /** Server-side executor for the delegated effect. Returns a closed receipt. */
  readonly execute: NodeAgentDelegateExecute;
  /** Epoch carried on every journal append; defaults to 0. */
  readonly epoch?: number;
  /** Resolved receipts kept in memory so a replay never re-executes; defaults to 1024. */
  readonly maxCached?: number;
}

export const NODE_DELEGATE_KIND = 'agent.effect';
const DELEGATE_TYPES = Object.freeze(['tool', 'run']);
const HEX = /^[0-9a-f]{64}$/;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;
const fail = (code: string, message: string): NodeError => new NodeError(code, message);

function configError(message: string): NodeError {
  return fail(NODE_ERRORS.CONFIG, message);
}

/** Normalize an executor value to JSON or report that it cannot be journaled. */
function jsonValueOf(value: unknown): { readonly ok: true; readonly value: JsonValue } | { readonly ok: false } {
  if (value === undefined) return { ok: true, value: null };
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    return { ok: false };
  }
  if (typeof text !== 'string') return { ok: false };
  return { ok: true, value: JSON.parse(text) as JsonValue };
}

/**
 * Validate a delegate envelope at the host boundary. The gateway already
 * refuses malformed envelopes, but the node server can be reached by any
 * mutually authenticated client, so the port repeats the closed check and
 * reports the first offending field instead of trusting its caller.
 */
export function nodeDelegateRequestInvalid(request: unknown): string | null {
  if (!isPlainObject(request)) return 'a delegate request is an object';
  const keys = Object.keys(request).sort();
  const allowed = ['effect', 'opId', 'pc', 'runId', 'step'];
  if (keys.length !== allowed.length || keys.some((key, index) => key !== allowed[index])) {
    return 'a delegate request carries exactly opId, runId, pc, step and effect';
  }
  if (typeof request.opId !== 'string' || !HEX.test(request.opId)) return 'opId is 64 lowercase hex characters';
  if (!isNonEmptyString(request.runId)) return 'runId is a non-empty string';
  if (typeof request.pc !== 'number' || !Number.isInteger(request.pc) || request.pc < 0) {
    return 'pc is a non-negative integer';
  }
  if (!isPlainObject(request.step)) return 'step is an object';
  if (!isPlainObject(request.effect)) return 'effect is an object';
  if (typeof request.effect.type !== 'string' || !DELEGATE_TYPES.includes(request.effect.type)) {
    return `delegated effect type must be one of ${DELEGATE_TYPES.join(', ')}`;
  }
  return null;
}

/**
 * Create a journal-authoritative delegate port for one node host.
 *
 * The executor returns either `{ ok: true, value }` or `{ ok: false, code }`;
 * a thrown error keeps its `code` when it carries one and is otherwise
 * reported as `E_NODE_DELEGATE_FAILED`. Non-JSON values are refused with
 * `E_NODE_DELEGATE_RESULT` before anything is appended, so the journal never
 * holds a value the browser host could not read back.
 */
export function createNodeAgentDelegate(options: NodeAgentDelegateOptions): NodeAgentDelegate {
  const raw: unknown = options;
  if (!isPlainObject(raw)) throw configError('node agent delegate options must be an object');
  const storage = raw.storage as Partial<StoragePort> | undefined;
  if (!isPlainObject(storage) || typeof storage.append !== 'function' || typeof storage.read !== 'function') {
    throw configError('node agent delegate needs a storage with append() and read()');
  }
  const execute = raw.execute;
  if (typeof execute !== 'function') throw configError('node agent delegate needs an execute function');
  const rawEpoch = raw.epoch;
  if (rawEpoch !== undefined && (typeof rawEpoch !== 'number' || !Number.isInteger(rawEpoch) || rawEpoch < 0)) {
    throw configError('node agent delegate epoch must be a non-negative integer');
  }
  const epoch = (rawEpoch ?? 0) as number;
  const rawMaxCached = raw.maxCached;
  if (rawMaxCached !== undefined && (typeof rawMaxCached !== 'number' || !Number.isInteger(rawMaxCached) || rawMaxCached < 0)) {
    throw configError('node agent delegate maxCached must be a non-negative integer');
  }
  const maxCached = (rawMaxCached ?? 1024) as number;
  const runEffect = execute as NodeAgentDelegateExecute;
  const journal = storage as Pick<StoragePort, 'append' | 'read'>;
  const inFlight = new Map<string, Promise<NodeAgentDelegateResult>>();
  const resolved = new Map<string, NodeAgentDelegateResult>();
  const durable = new Map<string, NodeAgentDelegateResult>();
  let indexed = false;

  /**
   * Recover every committed effect receipt from the journal once, so a replay
   * after a restart answers from durable state without touching the executor.
   * A read failure leaves the index unloaded and is reported by the caller.
   */
  async function indexJournal(): Promise<void> {
    if (indexed) return;
    const all = await journal.read({ after: -1 as Position });
    for (const record of all.records) {
      const body = record.body;
      if (!isPlainObject(body) || body.kind !== NODE_DELEGATE_KIND) continue;
      if (typeof body.opId !== 'string' || !('value' in body)) continue;
      if (durable.has(body.opId)) continue;
      durable.set(body.opId, {
        ok: true,
        value: body.value as JsonValue,
        authority: { position: record.position, digest: record.digest },
      });
    }
    indexed = true;
  }

  /**
   * Recover the committed value of an intent-scoped replay from the journal.
   * Returns null when the committed record is not an agent effect record; a
   * journal read failure propagates to the HTTP adapter, which answers 502.
   */
  async function replayValue(position: number): Promise<JsonValue | null> {
    const result = await journal.read({ after: (position - 1) as Position, limit: 1 });
    const body = result.records[0]?.body;
    if (!isPlainObject(body) || body.kind !== NODE_DELEGATE_KIND || !('value' in body)) return null;
    return body.value as JsonValue;
  }

  async function run(request: NodeAgentDelegateRequest, sessionId: string): Promise<NodeAgentDelegateResult> {
    let outcome: unknown;
    try {
      outcome = await runEffect(request, sessionId);
    } catch (error) {
      const code = (error as { code?: unknown } | null | undefined)?.code;
      return { ok: false, code: typeof code === 'string' && code.length > 0 ? code : NODE_ERRORS.DELEGATE_FAILED };
    }
    if (!isPlainObject(outcome) || typeof outcome.ok !== 'boolean') {
      return { ok: false, code: NODE_ERRORS.DELEGATE_RESULT };
    }
    if (outcome.ok === false) {
      const code = outcome.code;
      return { ok: false, code: isNonEmptyString(code) ? code : NODE_ERRORS.DELEGATE_FAILED };
    }
    const normalized = jsonValueOf(outcome.value);
    if (!normalized.ok) return { ok: false, code: NODE_ERRORS.DELEGATE_RESULT };
    const body: JsonValue = {
      kind: NODE_DELEGATE_KIND,
      opId: request.opId,
      runId: request.runId,
      pc: request.pc,
      effectType: request.effect.type as string,
      value: normalized.value,
    };
    let receipt;
    try {
      receipt = await journal.append({
        epoch,
        expectedPosition: null,
        idempotency: { key: `${NODE_DELEGATE_KIND}:${request.opId}`, scope: 'intent' },
        body,
      });
    } catch {
      return { ok: false, code: NODE_ERRORS.DELEGATE_STORAGE };
    }
    if (receipt.replayed) {
      const original = await replayValue(receipt.position);
      if (original === null) return { ok: false, code: NODE_ERRORS.DELEGATE_RECORD };
      return {
        ok: true,
        value: original,
        authority: { position: receipt.position, digest: receipt.digest },
      };
    }
    return {
      ok: true,
      value: normalized.value,
      authority: { position: receipt.position, digest: receipt.digest },
    };
  }

  function remember(opId: string, result: NodeAgentDelegateResult): void {
    if (maxCached === 0) return;
    if (resolved.size >= maxCached) resolved.delete(resolved.keys().next().value as string);
    resolved.set(opId, result);
  }

  return Object.freeze({
    delegate: async (request: NodeAgentDelegateRequest, sessionId: string): Promise<NodeAgentDelegateResult> => {
      if (nodeDelegateRequestInvalid(request) !== null) {
        return { ok: false, code: NODE_ERRORS.DELEGATE_INPUT };
      }
      if (!isNonEmptyString(sessionId)) return { ok: false, code: NODE_ERRORS.DELEGATE_INPUT };
      const cached = resolved.get(request.opId);
      if (cached !== undefined) return cached;
      const pending = inFlight.get(request.opId);
      if (pending !== undefined) return pending;
      const task = (async (): Promise<NodeAgentDelegateResult> => {
        try {
          await indexJournal();
        } catch {
          return { ok: false, code: NODE_ERRORS.DELEGATE_STORAGE };
        }
        const known = durable.get(request.opId);
        if (known !== undefined) return known;
        const result = await run(request, sessionId);
        if (result.ok) durable.set(request.opId, result);
        return result;
      })();
      inFlight.set(request.opId, task);
      try {
        const result = await task;
        if (result.ok) remember(request.opId, result);
        return result;
      } finally {
        inFlight.delete(request.opId);
      }
    },
  });
}
