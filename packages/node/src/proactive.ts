// Server-authoritative proactive consultation over the node journal.
//
// The browser runs the cheap `local-prefilter` branch; this authority runs the
// `remote-recall` branch and commits one closed decision per `opId` to the
// journal, so the receipt position is the monotonic authority every other
// caller compares against. A caller that names its expected authority gets a
// compare-and-swap append: when two callers race on the same expectation
// exactly one commits and the other receives `E_AGENT_HOST_AUTHORITY_STALE`.
// A replay of one `opId` shares the first in-flight promise and then answers
// from the resolved cache, so the journal sees one commit and the memory host
// sees one recall. A memory host that cannot issue a ticket degrades to the
// local branch only; a memory host that refuses or raises is reported as
// `E_REMOTE_DENIED` on the remote branch while the local branch output stays.

import {
  normalizeProactiveDecision, normalizeProactiveRequest, sessionIdProblem,
} from '@agentix-e/operon-specs';
import type { Position, ProactiveDecision, ProactiveRequest, StoragePort } from '@agentix-e/operon-specs';
import { NodeError, NODE_ERRORS } from './errors.js';
import { hash } from './hash.js';
import type { NodeMemoryHost } from './memory.js';

export const NODE_PROACTIVE_DEFAULTS = Object.freeze({
  minConfidence: 0.8,
  minTermCoverage: 0.4,
  requireOpenLoop: true,
  openLoopMarker: 'open loop:',
  maxCached: 256,
  epoch: 0,
  limit: 8,
});

export const NODE_PROACTIVE_KIND = 'proactive.decision';
export const NODE_PROACTIVE_SPOKEN_KIND = 'proactive.spoken';

export const NODE_PROACTIVE_ERRORS = Object.freeze({
  AUTHORITY_STALE: 'E_AGENT_HOST_AUTHORITY_STALE',
  REMOTE_DENIED: 'E_REMOTE_DENIED',
  TICKET_DEGRADED: 'E_NODE_PROACTIVE_TICKET',
} as const);

const HEX = /^[0-9a-f]{64}$/;
const OPEN_LOOP_MARKER = NODE_PROACTIVE_DEFAULTS.openLoopMarker;
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'has', 'are', 'was',
  'will', 'would', 'should', 'could', 'into', 'about', 'your', 'you', 'our', 'their',
  'open', 'loop',
]);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function configError(message: string): NodeError {
  return new NodeError(NODE_ERRORS.CONFIG, message);
}

function inputError(message: string): NodeError {
  return new NodeError(NODE_ERRORS.PROACTIVE_INPUT, message);
}

export interface NodeProactiveLocalBranch {
  readonly branch: 'local-prefilter';
  readonly outcome: 'pass' | 'declined';
  readonly reason: string;
}

export interface NodeProactiveRemoteBranch {
  readonly branch: 'remote-recall';
  readonly outcome: 'recalled' | 'declined' | 'skipped';
  readonly reason: string | null;
  readonly local: number;
  readonly remote: number;
  readonly total: number;
}

export interface NodeProactiveBranches {
  readonly local: NodeProactiveLocalBranch;
  readonly remote: NodeProactiveRemoteBranch;
}

export interface NodeProactiveConsultResult {
  readonly opId: string;
  readonly authority: number;
  readonly digest: string;
  readonly decision: ProactiveDecision;
  readonly branches: NodeProactiveBranches;
  readonly replayed: boolean;
}

export interface NodeProactiveSpokenResult {
  readonly sessionId: string;
  readonly spoken: boolean;
  readonly authority: number;
  readonly digest: string;
  readonly replayed: boolean;
}

export interface NodeProactiveCensus {
  readonly decisions: number;
  readonly speak: number;
  readonly 'already-spoken': number;
  readonly 'low-confidence': number;
  readonly 'gate-declined': number;
  readonly replayed: number;
  readonly 'remote-denied': number;
}

export interface NodeProactiveAuthority {
  decide(input: unknown): Promise<NodeProactiveConsultResult>;
  markSpoken(input: unknown): Promise<NodeProactiveSpokenResult>;
  authority(): Promise<number>;
  census(): NodeProactiveCensus;
}

export interface NodeProactiveAuthorityOptions {
  /** Journal the decisions commit to; append and position are enough. */
  readonly storage: Pick<StoragePort, 'append' | 'position'>;
  /** Durable far-side memory host used for the remote recall branch. */
  readonly memory?: NodeMemoryHost | null;
  readonly epoch?: number;
  readonly maxCached?: number;
  readonly minConfidence?: number;
  readonly minTermCoverage?: number;
  readonly requireOpenLoop?: boolean;
  readonly limit?: number;
}

/** First offending field of a `POST /node/proactive/consult` body, or null. */
export function nodeProactiveConsultInvalid(input: unknown): string | null {
  if (!isPlainObject(input)) return 'a consult body is an object with opId and request';
  const keys = Object.keys(input).filter((key) => !['opId', 'request', 'expectedAuthority'].includes(key));
  if (keys.length > 0) return `consult body has unknown fields: ${keys.sort().join(', ')}`;
  if (typeof input.opId !== 'string' || !HEX.test(input.opId)) return 'opId is 64 lowercase hex characters';
  if (input.expectedAuthority !== undefined
    && (typeof input.expectedAuthority !== 'number' || !Number.isInteger(input.expectedAuthority)
      || input.expectedAuthority < 0)) {
    return 'expectedAuthority is a non-negative integer';
  }
  if (input.request === undefined) return 'consult body needs a request';
  return null;
}

/** First offending field of a `POST /node/proactive/spoken` body, or null. */
export function nodeProactiveSpokenInvalid(input: unknown): string | null {
  if (!isPlainObject(input)) return 'a spoken body is an object';
  const keys = Object.keys(input).filter(
    (key) => !['sessionId', 'envelopeDigest', 'loopDigest', 'expectedAuthority'].includes(key),
  );
  if (keys.length > 0) return `spoken body has unknown fields: ${keys.sort().join(', ')}`;
  if (input.sessionId !== undefined && sessionIdProblem(input.sessionId) !== null) {
    return 'spoken sessionId is invalid';
  }
  if (typeof input.envelopeDigest !== 'string' || !HEX.test(input.envelopeDigest)) {
    return 'envelopeDigest is 64 lowercase hex characters';
  }
  if (input.loopDigest !== undefined && (typeof input.loopDigest !== 'string' || !HEX.test(input.loopDigest))) {
    return 'loopDigest is 64 lowercase hex characters';
  }
  if (input.expectedAuthority !== undefined
    && (typeof input.expectedAuthority !== 'number' || !Number.isInteger(input.expectedAuthority)
      || input.expectedAuthority < 0)) {
    return 'expectedAuthority is a non-negative integer';
  }
  return null;
}

function wordCoverage(message: string, haystack: string, requireMarker: boolean): number {
  const lower = message.toLowerCase();
  const at = lower.indexOf(OPEN_LOOP_MARKER);
  if (requireMarker && at < 0) return -1;
  const target = at >= 0 ? lower.slice(at + OPEN_LOOP_MARKER.length) : lower;
  const terms = new Set(
    target.split(/[^a-z0-9]+/).filter((term) => term.length >= 3 && !STOP_WORDS.has(term)),
  );
  if (terms.size === 0) return 0;
  let hits = 0;
  for (const term of terms) if (haystack.includes(term)) hits += 1;
  return hits / terms.size;
}

function observationTerms(envelope: ProactiveRequest['envelope']): string {
  const controls = envelope.changes.controls
    .map((control) => `${control.name} ${control.value ?? ''}`)
    .join(' ');
  return `${envelope.text} ${controls}`.toLowerCase();
}

function configValue(value: unknown, fallback: number, min: number, max: number, what: string): number {
  const chosen = value === undefined ? fallback : value;
  if (typeof chosen !== 'number' || !Number.isFinite(chosen) || chosen < min || chosen > max) {
    throw configError(`node proactive ${what} must be a number in [${min}, ${max}]`);
  }
  return chosen;
}

function configInteger(value: unknown, fallback: number, min: number, max: number, what: string): number {
  const chosen = value === undefined ? fallback : value;
  if (typeof chosen !== 'number' || !Number.isInteger(chosen) || chosen < min || chosen > max) {
    throw configError(`node proactive ${what} must be an integer in [${min}, ${max}]`);
  }
  return chosen;
}

function storageConflict(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === 'E_STORAGE_POSITION_CONFLICT';
}

/**
 * Create the node's proactive authority. Options are closed and validated
 * eagerly; every settled decision commits one journal record, so the receipt
 * position is the monotonic authority value.
 */
export function createNodeProactiveAuthority(options: unknown): NodeProactiveAuthority {
  if (!isPlainObject(options)) throw configError('node proactive authority needs an options object');
  const allowed = [
    'storage', 'memory', 'epoch', 'maxCached', 'minConfidence', 'minTermCoverage', 'requireOpenLoop', 'limit',
  ];
  const unknown = Object.keys(options).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw configError(`node proactive authority options have unknown fields: ${unknown.join(', ')}`);
  }
  const rawStorage = options.storage as Partial<Pick<StoragePort, 'append' | 'position'>> | undefined;
  if (!isPlainObject(rawStorage) || typeof rawStorage.append !== 'function'
    || typeof rawStorage.position !== 'function') {
    throw configError('node proactive authority needs a storage with append() and position()');
  }
  const storage = rawStorage as Pick<StoragePort, 'append' | 'position'>;
  let memory: NodeMemoryHost | null = null;
  if (options.memory !== undefined && options.memory !== null) {
    const candidate = options.memory as Partial<NodeMemoryHost>;
    if (!isPlainObject(candidate) || !isPlainObject(candidate.provider)
      || typeof candidate.provider.recall !== 'function' || typeof candidate.issueTicket !== 'function') {
      throw configError('node proactive memory must provide provider.recall and issueTicket');
    }
    memory = candidate as NodeMemoryHost;
  }
  const epoch = configInteger(options.epoch, NODE_PROACTIVE_DEFAULTS.epoch, 0, Number.MAX_SAFE_INTEGER, 'epoch');
  const maxCached = configInteger(options.maxCached, NODE_PROACTIVE_DEFAULTS.maxCached, 0, 100000, 'maxCached');
  const minConfidence = configValue(
    options.minConfidence, NODE_PROACTIVE_DEFAULTS.minConfidence, 0, 1, 'minConfidence',
  );
  const minTermCoverage = configValue(
    options.minTermCoverage, NODE_PROACTIVE_DEFAULTS.minTermCoverage, 0, 1, 'minTermCoverage',
  );
  const requireOpenLoop = options.requireOpenLoop === undefined
    ? NODE_PROACTIVE_DEFAULTS.requireOpenLoop : options.requireOpenLoop;
  if (typeof requireOpenLoop !== 'boolean') throw configError('node proactive requireOpenLoop must be a boolean');
  const limit = configInteger(options.limit, NODE_PROACTIVE_DEFAULTS.limit, 1, 64, 'limit');

  const resolved = new Map<string, NodeProactiveConsultResult>();
  const inFlight = new Map<string, Promise<NodeProactiveConsultResult>>();
  const spoken = new Set<string>();
  const counts = {
    decisions: 0, speak: 0, 'already-spoken': 0, 'low-confidence': 0, 'gate-declined': 0,
    replayed: 0, 'remote-denied': 0,
  };

  const remember = (opId: string, result: NodeProactiveConsultResult): void => {
    if (maxCached === 0) return;
    resolved.set(opId, result);
    while (resolved.size > maxCached) {
      const oldest = resolved.keys().next().value;
      if (oldest === undefined) break;
      resolved.delete(oldest);
    }
  };

  const appendRecord = async (
    expectedAuthority: number | undefined,
    idempotencyKey: string,
    body: unknown,
  ) => {
    try {
      return await storage.append({
        epoch,
        expectedPosition: expectedAuthority === undefined ? null : expectedAuthority as Position,
        idempotency: { key: idempotencyKey, scope: 'intent' as const },
        body,
      });
    } catch (error) {
      if (storageConflict(error)) {
        throw new NodeError(
          NODE_PROACTIVE_ERRORS.AUTHORITY_STALE,
          'the proactive authority moved past the expected position',
        );
      }
      const code = (error as { code?: unknown } | null | undefined)?.code;
      if (typeof code === 'string') throw error;
      throw new NodeError(NODE_ERRORS.PROACTIVE_FAILED, 'the storage append failed');
    }
  };

  const consult = async (
    opId: string,
    request: ProactiveRequest,
    expectedAuthority: number | undefined,
  ): Promise<NodeProactiveConsultResult> => {
    const sessionId = request.sessionId ?? 'default';
    const envelopeDigest = request.envelope.digest;
    const loopDigest = hash({ envelopeDigest, message: request.message });
    const key = `${sessionId}\u0000${envelopeDigest}\u0000${loopDigest}`;
    const zero = Object.freeze({ local: 0, remote: 0, total: 0 });

    let status: ProactiveDecision['status'];
    let localBranch: NodeProactiveLocalBranch;
    let remoteBranch: NodeProactiveRemoteBranch = Object.freeze({
      branch: 'remote-recall' as const, outcome: 'skipped' as const, reason: null, local: 0, remote: 0, total: 0,
    });
    let recalled: Readonly<{ local: number; remote: number; total: number }> = zero;

    if (spoken.has(key)) {
      status = 'already-spoken';
      localBranch = Object.freeze({ branch: 'local-prefilter' as const, outcome: 'declined' as const, reason: 'already-spoken' });
    } else if (request.envelope.visibility !== 'full' || request.confidence < minConfidence) {
      status = 'low-confidence';
      localBranch = Object.freeze({ branch: 'local-prefilter' as const, outcome: 'declined' as const, reason: 'low-confidence' });
    } else {
      const coverage = wordCoverage(request.message, observationTerms(request.envelope), requireOpenLoop as boolean);
      if (coverage < 0 || coverage < minTermCoverage) {
        status = 'gate-declined';
        localBranch = Object.freeze({ branch: 'local-prefilter' as const, outcome: 'declined' as const, reason: 'term-coverage' });
      } else {
        localBranch = Object.freeze({ branch: 'local-prefilter' as const, outcome: 'pass' as const, reason: 'admissible' });
        status = 'speak';
        if (memory !== null) {
          remoteBranch = await remoteRecall(memory, request, sessionId, limit);
          recalled = Object.freeze({
            local: remoteBranch.local, remote: remoteBranch.remote, total: remoteBranch.total,
          });
          if (remoteBranch.outcome === 'declined') counts['remote-denied'] += 1;
        }
        spoken.add(key);
      }
    }

    const decision = normalizeProactiveDecision({
      schema: 'operon.proactive.decision/1',
      status,
      envelopeDigest,
      recalled,
      loopDigest,
      ...(status === 'speak' ? { message: request.message } : {}),
    });
    const receipt = await appendRecord(expectedAuthority, `proactive:${opId}`, {
      kind: NODE_PROACTIVE_KIND,
      opId,
      sessionId,
      decision,
    });
    counts.decisions += 1;
    counts[status] += 1;
    const result: NodeProactiveConsultResult = Object.freeze({
      opId,
      authority: receipt.position,
      digest: receipt.digest,
      decision,
      branches: Object.freeze({ local: localBranch, remote: remoteBranch }),
      replayed: receipt.replayed,
    });
    remember(opId, result);
    return result;
  };

  const decide = async (input: unknown): Promise<NodeProactiveConsultResult> => {
    const invalid = nodeProactiveConsultInvalid(input);
    if (invalid !== null) throw inputError(invalid);
    const body = input as { opId: string; request: unknown; expectedAuthority?: number };
    let request: ProactiveRequest;
    try {
      request = normalizeProactiveRequest(body.request, hash);
    } catch (error) {
      throw inputError(error instanceof Error ? error.message : 'malformed proactive request');
    }
    const cached = resolved.get(body.opId);
    if (cached !== undefined) {
      counts.replayed += 1;
      return Object.freeze({ ...cached, replayed: true });
    }
    const pending = inFlight.get(body.opId);
    if (pending !== undefined) {
      counts.replayed += 1;
      const shared = await pending;
      return Object.freeze({ ...shared, replayed: true });
    }
    const run = consult(body.opId, request, body.expectedAuthority);
    inFlight.set(body.opId, run);
    try {
      return await run;
    } finally {
      inFlight.delete(body.opId);
    }
  };

  const markSpoken = async (input: unknown): Promise<NodeProactiveSpokenResult> => {
    const invalid = nodeProactiveSpokenInvalid(input);
    if (invalid !== null) throw inputError(invalid);
    const body = input as {
      sessionId?: string; envelopeDigest: string; loopDigest?: string; expectedAuthority?: number;
    };
    const sessionId = body.sessionId ?? 'default';
    const loopDigest = body.loopDigest ?? hash({ envelopeDigest: body.envelopeDigest, message: '' });
    const key = `${sessionId}\u0000${body.envelopeDigest}\u0000${loopDigest}`;
    const receipt = await appendRecord(
      body.expectedAuthority,
      `proactive.spoken:${key}`,
      { kind: NODE_PROACTIVE_SPOKEN_KIND, sessionId, envelopeDigest: body.envelopeDigest, loopDigest },
    );
    const fresh = !spoken.has(key) && !receipt.replayed;
    spoken.add(key);
    return Object.freeze({
      sessionId, spoken: fresh, authority: receipt.position, digest: receipt.digest, replayed: receipt.replayed,
    });
  };

  const authority = async (): Promise<number> => {
    const report = await storage.position();
    return report.position;
  };

  const census = (): NodeProactiveCensus => Object.freeze({ ...counts });

  return Object.freeze({ decide, markSpoken, authority, census });
}

async function remoteRecall(
  memory: NodeMemoryHost,
  request: ProactiveRequest,
  sessionId: string,
  limit: number,
): Promise<NodeProactiveRemoteBranch> {
  const base = { branch: 'remote-recall' as const, local: 0, remote: 0, total: 0 };
  let ticket: { readonly schema: 'operon.memory.ticket/1'; readonly token: string } | null = null;
  try {
    ticket = await memory.issueTicket({ query: request.query ?? request.message });
  } catch {
    return Object.freeze({ ...base, outcome: 'skipped' as const, reason: NODE_PROACTIVE_ERRORS.TICKET_DEGRADED });
  }
  let recalled: unknown;
  try {
    recalled = await memory.provider.recall({
      contract: 'operon.memory.provider',
      schema: 'operon.memory.request/1',
      scope: 'remote',
      query: request.query ?? request.message,
      limit,
      ticket,
      owner: null,
      deviceId: null,
      context: { sessionId, scope: 'session' },
    });
  } catch {
    return Object.freeze({ ...base, outcome: 'declined' as const, reason: NODE_PROACTIVE_ERRORS.REMOTE_DENIED });
  }
  if (!isPlainObject(recalled) || !Array.isArray(recalled.items)) {
    return Object.freeze({ ...base, outcome: 'declined' as const, reason: NODE_PROACTIVE_ERRORS.REMOTE_DENIED });
  }
  let local = 0;
  let remote = 0;
  for (const item of recalled.items as readonly unknown[]) {
    if (isPlainObject(item) && item.origin === 'local') local += 1;
    else remote += 1;
  }
  return Object.freeze({
    branch: 'remote-recall' as const,
    outcome: 'recalled' as const,
    reason: null,
    local,
    remote,
    total: local + remote,
  });
}
