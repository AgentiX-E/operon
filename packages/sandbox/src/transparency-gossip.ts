// Gossip monitoring for split-view (equivocation) detection between checkpoints.
//
// A witness protects observers that ask it, but a malicious log can still show
// different signed checkpoints to different observers. Gossip closes that gap:
// observers exchange signed checkpoints and check that every head they see
// extends the head they already trust. This module compares C2SP signed-note
// checkpoints across sources, accepts an extension only when a Merkle
// consistency proof verifies (or the smaller tree is empty with the canonical
// empty root), and records frozen equivocation evidence when two signed heads
// cannot be reconciled. Signatures are always verified with the trusted log
// keys before any comparison, so unsigned or foreign notes never enter state.

import { SandboxError } from './errors.js';
import { verifyTransparencyConsistency } from './transparency-log.js';
import {
  parseTransparencySignedNote, transparencyNoteKeyId, verifyTransparencyLogSignatures,
  TRANSPARENCY_WITNESS_ERRORS,
} from './transparency-witness.js';

export type TransparencyGossipStatus =
  'accepted' | 'consistent' | 'stale' | 'equivocation' | 'unproven';

export type TransparencyEquivocationReason =
  'root-mismatch' | 'inconsistent-consistency-proof' | 'invalid-empty-root';

export interface TransparencyGossipCheckpoint {
  readonly origin: string;
  readonly treeSize: number;
  readonly rootHash: string;
}

export interface TransparencyGossipProof {
  readonly first: number;
  readonly second: number;
  readonly path: readonly string[];
}

export interface TransparencyGossipObservation {
  readonly source: string;
  readonly note: string;
  readonly proof?: TransparencyGossipProof;
}

export interface TransparencyEquivocationParty {
  readonly source: string;
  readonly treeSize: number;
  readonly rootHash: string;
  readonly note: string;
}

export interface TransparencyEquivocationEvidence {
  readonly origin: string;
  readonly reason: TransparencyEquivocationReason;
  readonly first: TransparencyEquivocationParty;
  readonly second: TransparencyEquivocationParty;
  readonly detectedAt: string;
}

export interface TransparencyGossipResult {
  readonly status: TransparencyGossipStatus;
  readonly checkpoint: TransparencyGossipCheckpoint;
  readonly evidence: TransparencyEquivocationEvidence | null;
}

export interface TransparencyGossipMonitorOptions {
  readonly logs: unknown;
  readonly now?: () => number;
}

export interface TransparencyGossipMonitor {
  observe(observation: TransparencyGossipObservation): TransparencyGossipResult;
  head(origin: string): TransparencyGossipCheckpoint | null;
  evidence(): readonly TransparencyEquivocationEvidence[];
}

interface StoredObservation {
  readonly checkpoint: TransparencyGossipCheckpoint;
  readonly source: string;
  readonly note: string;
}

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const MAX_TIME_MS = 8_640_000_000_000_000;
const MAX_PROOF_NODES = 63;
const EMPTY_ROOT = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const bad = (message: string): SandboxError =>
  new SandboxError(TRANSPARENCY_WITNESS_ERRORS.MALFORMED, message);

function recordOf(
  value: unknown, required: readonly string[], optional: readonly string[], label: string,
): Record<string, unknown> {
  if (!isRecord(value)) throw bad(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) {
      throw bad(`${label} does not accept ${key}`);
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) throw bad(`${label} needs ${key}`);
  }
  return value;
}

function integerOf(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw bad(`${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function sourceOf(value: unknown): string {
  if (typeof value !== 'string') throw bad('gossip observation source must be a string');
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes === 0 || bytes > 256 || /[\u0000-\u001F\u007F]/.test(value)) {
    throw bad('gossip observation source must be 1..256 printable bytes');
  }
  return value;
}

function validatedLogs(value: unknown): Readonly<Record<string, string | readonly string[]>> {
  if (!isRecord(value)) throw bad('gossip log keys must be an object');
  const origins = Object.keys(value);
  if (origins.length === 0) throw bad('gossip log keys must name at least one origin');
  const result: Record<string, string | readonly string[]> = {};
  for (const origin of origins) {
    const entry = value[origin];
    if (typeof entry === 'string') {
      transparencyNoteKeyId('log', origin, entry);
      result[origin] = entry;
    } else if (Array.isArray(entry) && entry.length > 0) {
      const keys: string[] = [];
      for (const pem of entry) {
        transparencyNoteKeyId('log', origin, pem);
        keys.push(pem as string);
      }
      result[origin] = Object.freeze(keys);
    } else {
      throw bad(`gossip log keys for ${origin} must be a PEM string or a non-empty array`);
    }
  }
  return Object.freeze(result);
}

function proofOf(value: unknown): TransparencyGossipProof {
  const record = recordOf(
    value, ['first', 'second', 'path'], [], 'transparency gossip consistency proof',
  );
  const first = integerOf(record.first, 0, MAX_SAFE, 'gossip consistency proof first');
  const second = integerOf(record.second, 0, MAX_SAFE, 'gossip consistency proof second');
  if (!Array.isArray(record.path) || record.path.length > MAX_PROOF_NODES) {
    throw bad(`gossip consistency proof path must be an array of at most ${MAX_PROOF_NODES} nodes`);
  }
  const path: string[] = [];
  for (const node of record.path) {
    if (typeof node !== 'string' || node.length === 0 || !BASE64.test(node)) {
      throw bad('gossip consistency proof nodes must be canonical base64');
    }
    const buffer = Buffer.from(node, 'base64');
    if (buffer.toString('base64') !== node || buffer.length !== 32) {
      throw bad('gossip consistency proof nodes must be canonical base64 of 32 bytes');
    }
    path.push(buffer.toString('hex'));
  }
  return Object.freeze({ first, second, path: Object.freeze(path) });
}

function viewOf(checkpoint: {
  readonly origin: string; readonly treeSize: number; readonly rootHash: string;
}): TransparencyGossipCheckpoint {
  return Object.freeze({
    origin: checkpoint.origin, treeSize: checkpoint.treeSize, rootHash: checkpoint.rootHash,
  });
}

function partyOf(entry: StoredObservation): TransparencyEquivocationParty {
  return Object.freeze({
    source: entry.source,
    treeSize: entry.checkpoint.treeSize,
    rootHash: entry.checkpoint.rootHash,
    note: entry.note,
  });
}

function resultOf(
  status: TransparencyGossipStatus,
  checkpoint: TransparencyGossipCheckpoint,
  evidence: TransparencyEquivocationEvidence | null,
): TransparencyGossipResult {
  return Object.freeze({ status, checkpoint, evidence });
}

/**
 * Create a gossip monitor that keeps the highest proven-consistent head per log
 * and records equivocation evidence when a second signed head cannot extend it.
 */
export function createTransparencyGossipMonitor(
  options: TransparencyGossipMonitorOptions,
): TransparencyGossipMonitor {
  const record = recordOf(options, ['logs'], ['now'], 'transparency gossip monitor options');
  const logs = validatedLogs(record.logs);
  const clock = record.now === undefined
    ? Date.now : record.now;
  if (typeof clock !== 'function') throw bad('gossip monitor now must be a function');
  const heads = new Map<string, StoredObservation>();
  const evidenceList: TransparencyEquivocationEvidence[] = [];

  const detectedAtOf = (): string => {
    const milliseconds = (clock as () => number)();
    if (typeof milliseconds !== 'number' || !Number.isInteger(milliseconds)
      || milliseconds < 0 || milliseconds > MAX_TIME_MS) {
      throw bad('gossip monitor clock must return epoch milliseconds within the Date range');
    }
    return new Date(milliseconds).toISOString();
  };

  const recordEvidence = (
    origin: string, reason: TransparencyEquivocationReason,
    first: StoredObservation, second: StoredObservation,
  ): TransparencyEquivocationEvidence => {
    const existing = evidenceList.find((item) => item.reason === reason
      && item.origin === origin
      && item.first.treeSize === first.checkpoint.treeSize
      && item.first.rootHash === first.checkpoint.rootHash
      && item.first.source === first.source
      && item.second.treeSize === second.checkpoint.treeSize
      && item.second.rootHash === second.checkpoint.rootHash
      && item.second.source === second.source);
    if (existing !== undefined) return existing;
    const evidence = Object.freeze({
      origin,
      reason,
      first: partyOf(first),
      second: partyOf(second),
      detectedAt: detectedAtOf(),
    });
    evidenceList.push(evidence);
    return evidence;
  };

  const observe = (observation: TransparencyGossipObservation): TransparencyGossipResult => {
    const recordObs = recordOf(
      observation, ['source', 'note'], ['proof'], 'transparency gossip observation',
    );
    const source = sourceOf(recordObs.source);
    const parsed = parseTransparencySignedNote(recordObs.note);
    verifyTransparencyLogSignatures(parsed, logs);
    const checkpoint = viewOf(parsed.checkpoint);
    const incoming: StoredObservation = Object.freeze({
      checkpoint, source, note: recordObs.note as string,
    });
    const headEntry = heads.get(checkpoint.origin);
    if (headEntry === undefined) {
      heads.set(checkpoint.origin, incoming);
      return resultOf('accepted', checkpoint, null);
    }
    const head = headEntry.checkpoint;
    if (head.treeSize === checkpoint.treeSize && head.rootHash === checkpoint.rootHash) {
      return resultOf('consistent', checkpoint, null);
    }
    if (head.treeSize === checkpoint.treeSize) {
      const evidence = recordEvidence(
        checkpoint.origin, 'root-mismatch', headEntry, incoming,
      );
      return resultOf('equivocation', checkpoint, evidence);
    }
    if (recordObs.proof === undefined) return resultOf('unproven', checkpoint, null);
    const proof = proofOf(recordObs.proof);
    const incomingIsLarger = checkpoint.treeSize > head.treeSize;
    const smallerEntry = incomingIsLarger ? headEntry : incoming;
    const largerEntry = incomingIsLarger ? incoming : headEntry;
    const smaller = smallerEntry.checkpoint;
    const larger = largerEntry.checkpoint;
    if (proof.first !== smaller.treeSize || proof.second !== larger.treeSize) {
      throw bad('gossip consistency proof range does not match the compared checkpoints');
    }
    if (smaller.treeSize === 0) {
      if (proof.path.length !== 0) {
        throw bad('gossip consistency proof from the empty tree must be empty');
      }
      if (smaller.rootHash !== EMPTY_ROOT) {
        const evidence = recordEvidence(
          checkpoint.origin, 'invalid-empty-root', smallerEntry, largerEntry,
        );
        return resultOf('equivocation', checkpoint, evidence);
      }
    } else {
      try {
        verifyTransparencyConsistency({
          first: smaller.treeSize,
          second: larger.treeSize,
          firstRootHash: smaller.rootHash,
          secondRootHash: larger.rootHash,
          path: proof.path,
        });
      } catch {
        const evidence = recordEvidence(
          checkpoint.origin, 'inconsistent-consistency-proof', smallerEntry, largerEntry,
        );
        return resultOf('equivocation', checkpoint, evidence);
      }
    }
    if (incomingIsLarger) {
      heads.set(checkpoint.origin, incoming);
      return resultOf('consistent', checkpoint, null);
    }
    return resultOf('stale', checkpoint, null);
  };

  const head = (origin: string): TransparencyGossipCheckpoint | null => {
    if (typeof origin !== 'string') throw bad('gossip head origin must be a string');
    const entry = heads.get(origin);
    return entry === undefined ? null : viewOf(entry.checkpoint);
  };

  const evidence = (): readonly TransparencyEquivocationEvidence[] =>
    Object.freeze([...evidenceList]);

  return Object.freeze({ observe, head, evidence });
}
