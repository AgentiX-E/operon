// The audit trail: append-only, hash-chained, and verifiable by a third party
// who has only the bytes.
//
// The chain format keeps the node audit domain tag and the 13-element preimage
// over (domain, id, timestamp, operation, actor, resource, result, severity,
// details, traceId, writer, seq, prev) with SHA-256. A compiled-kernel trail and
// a node audit trail are therefore the same shape: either verifier can check
// the other's events and compare heads without a translation layer.
//
// Timestamps here are a logical counter, not a clock, so two runs of the same
// workload produce the same chain.

import { OAK_ERRORS, OakError } from './errors.js';
import { canonicalJson, sha256Hex, digestOf, deepFreeze } from './canonical.js';

export const AUDIT_DOMAIN = 'db-node/audit/chain/v1';
export const GENESIS_DIGEST = '0'.repeat(64);
export const AUDIT_OPERATIONS = Object.freeze([
  'compile', 'validate', 'approve', 'freeze', 'execute', 'refuse', 'repair', 'abstain', 'replan', 'reject',
]);
export const AUDIT_RESULTS = Object.freeze(['success', 'failure', 'denied']);
export const AUDIT_SEVERITIES = Object.freeze(['info', 'warning', 'critical']);

export interface OakAuditSeal {
  readonly writer: string;
  readonly seq: number;
  readonly prev: string;
  readonly hash: string;
}

export interface OakAuditEntry {
  readonly id: string;
  readonly timestamp: number;
  readonly operation: string;
  readonly actor: string;
  readonly resource: string;
  readonly result: string;
  readonly severity: string;
  readonly details?: unknown;
  readonly traceId?: string;
}

export interface OakAuditEvent extends OakAuditEntry {
  readonly chain: OakAuditSeal;
}

export interface OakAuditInput {
  readonly operation: string;
  readonly actor?: string;
  readonly resource?: string;
  readonly result?: string;
  readonly severity?: string;
  readonly details?: unknown;
  readonly traceId?: string | null;
  readonly id?: string | null;
}

export interface OakTrailFailure {
  readonly seq: number;
  readonly reason: string;
  readonly [extra: string]: unknown;
}

export interface OakTrailVerdict {
  readonly ok: boolean;
  readonly checked: number;
  readonly failures: OakTrailFailure[];
  readonly writers: string[];
  readonly head: string;
  readonly anchored: boolean;
}

export interface OakAuditAnchor {
  readonly head: string;
  readonly length: number;
}

/** One array, canonical JSON, SHA-256 hex. */
export function chainPreimage(entry: OakAuditEntry, writer: string, seq: number, prev: string): string {
  return canonicalJson([
    AUDIT_DOMAIN,
    entry.id,
    entry.timestamp,
    entry.operation,
    entry.actor,
    entry.resource,
    entry.result,
    entry.severity,
    entry.details ?? null,
    entry.traceId ?? null,
    writer,
    seq,
    prev,
  ]);
}

export function chainDigest(entry: OakAuditEntry, writer: string, seq: number, prev: string): string {
  return sha256Hex(chainPreimage(entry, writer, seq, prev));
}

export function sealEntry(entry: OakAuditEntry, writer: string, seq: number, prev: string): OakAuditSeal {
  return { writer, seq, prev, hash: chainDigest(entry, writer, seq, prev) };
}

/**
 * Verify a trail against its own hashes and, when an anchor is supplied, against
 * the head a reader saw earlier (a truncated suffix is invisible to the chain
 * alone -- that is what the anchor is for).
 */
export function verifyTrail(events: readonly OakAuditEvent[], { anchor = null }: { readonly anchor?: OakAuditAnchor | null } = {}): OakTrailVerdict {
  const failures: OakTrailFailure[] = [];
  let prev = GENESIS_DIGEST;
  let writer: string | null = null;
  const writers = new Set<string>();
  for (const [index, rawEntry] of events.entries()) {
    const chain = (rawEntry as { chain?: OakAuditSeal }).chain;
    if (!chain) {
      failures.push({ seq: index, reason: 'unchained', entryId: rawEntry.id ?? null });
      continue;
    }
    if (chain.seq !== index) failures.push({ seq: index, reason: 'seq-mismatch', said: chain.seq, expected: index });
    if (chain.prev !== prev) failures.push({ seq: index, reason: 'prev-mismatch', said: chain.prev, expected: prev });
    if (writer === null) writer = chain.writer;
    else if (chain.writer !== writer) failures.push({ seq: index, reason: 'writer-changed', said: chain.writer, expected: writer });
    writers.add(chain.writer);
    const recomputed = chainDigest(rawEntry, chain.writer, chain.seq, chain.prev);
    if (recomputed !== chain.hash) failures.push({ seq: index, reason: 'hash-mismatch', said: chain.hash, computed: recomputed });
    prev = chain.hash;
  }
  const last = events.length > 0 ? events[events.length - 1]!.chain ?? null : null;
  const head = last === null ? GENESIS_DIGEST : last.hash;
  let anchored = false;
  if (anchor) {
    anchored = events.length === anchor.length && (events.length === 0 || head === anchor.head);
    if (!anchored) {
      failures.push({
        seq: events.length, reason: 'anchor-mismatch', said: anchor.head,
        expected: head,
        length: { said: events.length, expected: anchor.length },
      });
    }
  }
  const ok = failures.length === 0;
  return {
    ok,
    checked: events.length,
    failures,
    writers: [...writers].sort(),
    head,
    anchored,
  };
}

/** One writer, one monotonically numbered chain. */
export class AuditTrail {
  readonly writer: string;
  clock: number;
  readonly events: OakAuditEvent[] = [];
  seq = 0;

  constructor({ writer = 'oak', clock = 0 }: { readonly writer?: string; readonly clock?: number } = {}) {
    this.writer = writer;
    this.clock = clock;
  }

  append({
    operation, actor = 'compiler', resource = 'kernel', result = 'success', severity = 'info',
    details = null, traceId = null, id = null,
  }: OakAuditInput): OakAuditEvent {
    if (!AUDIT_OPERATIONS.includes(operation)) {
      throw new OakError(OAK_ERRORS.REQUEST_INVALID, `unknown audit operation ${operation}`, { operation });
    }
    if (!AUDIT_RESULTS.includes(result)) {
      throw new OakError(OAK_ERRORS.REQUEST_INVALID, `unknown audit result ${result}`, { result });
    }
    if (!AUDIT_SEVERITIES.includes(severity)) {
      throw new OakError(OAK_ERRORS.REQUEST_INVALID, `unknown audit severity ${severity}`, { severity });
    }
    this.clock += 1;
    const base: OakAuditEntry = {
      id: id ?? `evt-${String(this.seq + 1).padStart(5, '0')}`,
      timestamp: this.clock,
      operation, actor, resource, result, severity,
      ...(details !== null ? { details } : {}),
      ...(traceId !== null ? { traceId } : {}),
    };
    const prev = this.events.length > 0 ? this.events[this.events.length - 1]!.chain.hash : GENESIS_DIGEST;
    const entry: OakAuditEvent = { ...base, chain: sealEntry(base, this.writer, this.seq, prev) };
    this.seq += 1;
    const sealed = deepFreeze(entry);
    this.events.push(sealed);
    return sealed;
  }

  anchor(): OakAuditAnchor {
    return deepFreeze({
      head: this.events.length > 0 ? this.events[this.events.length - 1]!.chain.hash : GENESIS_DIGEST,
      length: this.events.length,
    });
  }

  verify(options: { readonly anchor?: OakAuditAnchor | null } = {}): OakTrailVerdict {
    return verifyTrail(this.events, options);
  }

  head(): string {
    return this.events.length > 0 ? this.events[this.events.length - 1]!.chain.hash : GENESIS_DIGEST;
  }

  toJSON(): OakAuditEvent[] {
    return this.events;
  }
}

export interface OakBundleKernel {
  readonly id: string;
  readonly generation: number;
  readonly parentRef: string | null;
  readonly schemaDigest: string;
  readonly graph: { readonly fingerprint: string };
  readonly functions: readonly { readonly digest: string }[];
}

export interface OakBundleVerdict {
  readonly kernelId?: string;
  readonly generation?: number;
  readonly ok?: boolean;
  readonly refused?: boolean;
  readonly code?: string | null;
  readonly ids?: readonly string[];
  readonly trace?: ReadonlyArray<{ readonly operator: string; readonly rowsIn: number; readonly rowsOut: number; readonly digest: string }>;
}

export interface OakBundle {
  readonly trail: OakAuditEvent[];
  readonly head: string;
  readonly length: number;
  readonly kernels: Array<{
    id: string;
    generation: number;
    parentRef: string | null;
    schemaDigest: string;
    graphFingerprint: string;
    functions: string[];
  }>;
  readonly verdicts: Array<{
    kernelId: string | undefined;
    generation: number | undefined;
    ok: boolean | undefined;
    refused: boolean | undefined;
    code: string | null;
    ids: string[];
    trace: Array<{ operator: string; rowsIn: number; rowsOut: number; digest: string }>;
  }>;
  readonly evaluator: { id: string; digest: string } | null;
  readonly anchors: Array<Record<string, unknown>>;
  readonly bundleId: string;
}

export interface OakBundleInput {
  readonly trail: AuditTrail;
  readonly kernels?: readonly OakBundleKernel[];
  readonly verdicts?: readonly OakBundleVerdict[];
  readonly evaluator?: { readonly id: string; readonly digest: string } | null;
  readonly anchors?: readonly Record<string, unknown>[];
}

/**
 * An evidence bundle a third party can re-check without this repository: the
 * events, the anchor, the kernel ids, the verdicts and the evaluator digest.
 * The bundle's own id is the digest of its body.
 */
export function buildBundle({
  trail, kernels = [], verdicts = [], evaluator = null, anchors = [],
}: OakBundleInput): OakBundle {
  const body = {
    trail: trail.toJSON(),
    head: trail.head(),
    length: trail.events.length,
    kernels: kernels.map((k) => ({
      id: k.id,
      generation: k.generation,
      parentRef: k.parentRef,
      schemaDigest: k.schemaDigest,
      graphFingerprint: k.graph.fingerprint,
      functions: k.functions.map((f) => f.digest),
    })),
    verdicts: verdicts.map((v) => ({
      kernelId: v.kernelId,
      generation: v.generation,
      ok: v.ok,
      refused: v.refused,
      code: v.code ?? null,
      ids: [...(v.ids ?? [])],
      trace: (v.trace ?? []).map((t) => ({
        operator: t.operator, rowsIn: t.rowsIn, rowsOut: t.rowsOut, digest: t.digest,
      })),
    })),
    evaluator: evaluator ? { id: evaluator.id, digest: evaluator.digest } : null,
    anchors: anchors.map((a) => ({ ...a })),
  };
  return deepFreeze({ ...body, bundleId: digestOf(body) });
}

export function verifyBundle(
  bundle: OakBundle,
  { anchor = null }: { readonly anchor?: OakAuditAnchor | null } = {},
): { ok: boolean; bundleId: string | null; recomputed: string; trail: OakTrailVerdict } {
  const { bundleId, ...body } = bundle;
  const recomputed = digestOf(body);
  const trailVerdict = verifyTrail(body.trail, { anchor: anchor ?? { head: body.head, length: body.length } });
  const ok = recomputed === bundleId && trailVerdict.ok && body.trail.length === body.length;
  return { ok, bundleId: bundleId === recomputed ? bundleId : null, recomputed, trail: trailVerdict };
}
