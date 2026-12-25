// Host-side agent delegate over a federation site log.
//
// The browser proposes one closed `{ opId, runId, pc, step, effect }` envelope
// per server-authoritative effect and the gateway forwards it here. On the
// home site the port executes the effect once, appends the outcome as an
// ordinary home entry (qualified by the intent-scoped idempotency key), and
// reports the entry's lsn and digest as the authority receipt. A replay of the
// same operation key returns the committed entry instead of executing again,
// both in-process and after the entry has been replicated to a mirror and the
// mirror has been promoted to home. A mirror refuses delegation outright: only
// the home site owns the authoritative log.

import { FederationError, FEDERATION_ERRORS } from './errors.js';
import { SITE_CONTRACT } from './site.js';
import type { FederationReference, FederationSite } from './types.js';

export interface FederationAgentDelegateRequest {
  readonly opId: string;
  readonly runId: string;
  readonly pc: number;
  readonly step: Readonly<Record<string, unknown>>;
  readonly effect: Readonly<Record<string, unknown>>;
}

export type FederationAgentDelegateValue =
  | null
  | boolean
  | number
  | string
  | readonly FederationAgentDelegateValue[]
  | { readonly [key: string]: FederationAgentDelegateValue };

export type FederationAgentDelegateExecute = (
  request: FederationAgentDelegateRequest, sessionId: string,
) => unknown;

export interface FederationAgentDelegateAuthority {
  readonly position: number;
  readonly digest: string;
}

export type FederationAgentDelegateResult =
  | {
    readonly ok: true;
    readonly value: FederationAgentDelegateValue;
    readonly authority: FederationAgentDelegateAuthority;
  }
  | { readonly ok: false; readonly code: string };

export interface FederationAgentDelegate {
  delegate(
    request: FederationAgentDelegateRequest, sessionId: string,
  ): Promise<FederationAgentDelegateResult> | FederationAgentDelegateResult;
}

export interface FederationAgentDelegateOptions {
  /** Local site whose log owns the authoritative entries and authority. */
  readonly site: FederationSite;
  /** Server-side executor for the delegated effect. Returns a closed receipt. */
  readonly execute: FederationAgentDelegateExecute;
  /** Resolved receipts kept in memory so a replay never re-executes; defaults to 1024. */
  readonly maxCached?: number;
}

export const FEDERATION_DELEGATE_KIND = 'agent.effect';
const DELEGATE_TYPES = Object.freeze(['tool', 'run']);
const HEX = /^[0-9a-f]{64}$/;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;
const configError = (message: string): FederationError => new FederationError(FEDERATION_ERRORS.CONFIG, message);
const refusal = (code: string): FederationAgentDelegateResult => ({ ok: false, code });

/** Normalize an executor value to JSON or report that it cannot be journaled. */
function jsonValueOf(value: unknown): { readonly ok: true; readonly value: FederationAgentDelegateValue } | { readonly ok: false } {
  if (value === undefined) return { ok: true, value: null };
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    return { ok: false };
  }
  if (typeof text !== 'string') return { ok: false };
  return { ok: true, value: JSON.parse(text) as FederationAgentDelegateValue };
}

/**
 * Validate a delegate envelope at the federation boundary. The gateway
 * refuses malformed envelopes first, but a mutually authenticated client can
 * reach the federation listener directly, so the port repeats the closed
 * check and names the first offending field.
 */
export function federationDelegateRequestInvalid(request: unknown): string | null {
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
 * Create a home-log-authoritative delegate port for one federation site.
 *
 * The executor returns `{ ok: true, value }` or `{ ok: false, code }`; a
 * thrown error keeps its `code` when it carries one and is otherwise reported
 * as `E_FEDERATION_DELEGATE_FAILED`. A refusal is never appended, so a retry
 * after a policy refusal stays a refusal rather than replaying a stale
 * success. Non-JSON values are refused before the append.
 */
export function createFederationAgentDelegate(options: FederationAgentDelegateOptions): FederationAgentDelegate {
  const raw: unknown = options;
  if (!isPlainObject(raw)) throw configError('federation agent delegate options must be an object');
  const rawSite: unknown = raw.site;
  if (!isPlainObject(rawSite) || !SITE_CONTRACT.every((method) => typeof rawSite[method] === 'function')) {
    throw configError('federation agent delegate needs a site implementing the site contract');
  }
  const site = rawSite as unknown as FederationSite;
  const execute = raw.execute;
  if (typeof execute !== 'function') throw configError('federation agent delegate needs an execute function');
  const rawMaxCached = raw.maxCached;
  if (rawMaxCached !== undefined && (typeof rawMaxCached !== 'number' || !Number.isInteger(rawMaxCached) || rawMaxCached < 0)) {
    throw configError('federation agent delegate maxCached must be a non-negative integer');
  }
  const maxCached = (rawMaxCached ?? 1024) as number;
  const runEffect = execute as FederationAgentDelegateExecute;
  const inFlight = new Map<string, Promise<FederationAgentDelegateResult>>();
  const resolved = new Map<string, FederationAgentDelegateResult>();

  /**
   * Recover the committed entry for an intent-scoped replay. Returns null when
   * no entry names the operation; an entry that names it without a value is
   * reported as a malformed record rather than silently re-executing.
   */
  function replayFromLog(opId: string): { readonly value: FederationAgentDelegateValue; readonly authority: FederationAgentDelegateAuthority } | 'malformed' | null {
    for (const entry of site.entries()) {
      const content = entry.content;
      if (!isPlainObject(content) || content.kind !== FEDERATION_DELEGATE_KIND || content.opId !== opId) continue;
      if (!('value' in content)) return 'malformed';
      return {
        value: content.value as FederationAgentDelegateValue,
        authority: { position: entry.reference.lsn, digest: entry.reference.digest },
      };
    }
    return null;
  }

  async function run(request: FederationAgentDelegateRequest, sessionId: string): Promise<FederationAgentDelegateResult> {
    const replayed = replayFromLog(request.opId);
    if (replayed === 'malformed') return refusal(FEDERATION_ERRORS.DELEGATE_RECORD);
    if (replayed !== null) return { ok: true, value: replayed.value, authority: replayed.authority };

    let outcome: unknown;
    try {
      outcome = await runEffect(request, sessionId);
    } catch (error) {
      const code = (error as { code?: unknown } | null | undefined)?.code;
      return refusal(typeof code === 'string' && code.length > 0 ? code : FEDERATION_ERRORS.DELEGATE_FAILED);
    }
    if (!isPlainObject(outcome) || typeof outcome.ok !== 'boolean') return refusal(FEDERATION_ERRORS.DELEGATE_RESULT);
    if (outcome.ok === false) {
      return refusal(isNonEmptyString(outcome.code) ? outcome.code : FEDERATION_ERRORS.DELEGATE_FAILED);
    }
    const normalized = jsonValueOf(outcome.value);
    if (!normalized.ok) return refusal(FEDERATION_ERRORS.DELEGATE_RESULT);

    const content: FederationAgentDelegateValue = {
      kind: FEDERATION_DELEGATE_KIND,
      opId: request.opId,
      runId: request.runId,
      pc: request.pc,
      effectType: request.effect.type as string,
      idempotency: { key: `${FEDERATION_DELEGATE_KIND}:${request.opId}`, scope: 'intent' },
      value: normalized.value,
    };
    let reference: Readonly<FederationReference>;
    try {
      reference = site.append(content);
    } catch (error) {
      const code = (error as { code?: unknown } | null | undefined)?.code;
      return refusal(typeof code === 'string' && code.length > 0 ? code : FEDERATION_ERRORS.DELEGATE_FAILED);
    }
    return {
      ok: true,
      value: normalized.value,
      authority: { position: reference.lsn, digest: reference.digest },
    };
  }

  function remember(opId: string, result: FederationAgentDelegateResult): void {
    if (maxCached === 0) return;
    if (resolved.size >= maxCached) resolved.delete(resolved.keys().next().value as string);
    resolved.set(opId, result);
  }

  return Object.freeze({
    delegate: async (request: FederationAgentDelegateRequest, sessionId: string): Promise<FederationAgentDelegateResult> => {
      if (federationDelegateRequestInvalid(request) !== null) return refusal(FEDERATION_ERRORS.DELEGATE_INPUT);
      if (!isNonEmptyString(sessionId)) return refusal(FEDERATION_ERRORS.DELEGATE_INPUT);
      if (site.read().role !== 'home') return refusal(FEDERATION_ERRORS.NOT_HOME);
      const cached = resolved.get(request.opId);
      if (cached !== undefined) return cached;
      const pending = inFlight.get(request.opId);
      if (pending !== undefined) return pending;
      const task = run(request, sessionId);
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
