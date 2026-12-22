// Immutable references and decision parity.
//
// A reference is the only thing that crosses a data-center boundary: epoch,
// lsn, content digest and a digest over those three fields. It carries no log
// bytes, so the mirror folds its own tree from the same references the home
// used. Decision parity hashes a frozen decision value so two DCs running the
// same policy can prove they agreed without shipping logs.

import { FederationError, FEDERATION_ERRORS } from './errors.js';
import { hash } from './hash.js';
import type { DecisionParity, FederationReference, ReferenceInput } from './types.js';

const HEX64 = /^[0-9a-f]{64}$/;
const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = (message: string, details: Record<string, unknown> = {}): FederationError => new FederationError(FEDERATION_ERRORS.REFERENCE_INVALID, message, details);
const positiveInteger = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1;

export function createReference(input: ReferenceInput): Readonly<FederationReference> {
  const raw: unknown = input;
  if (!isPlainObject(raw)) throw invalid('reference input must be an object');
  const { epoch, lsn, content } = raw;
  if (!positiveInteger(epoch)) throw invalid('epoch must be a positive integer', { epoch });
  if (!positiveInteger(lsn)) throw invalid('lsn must be a positive integer', { lsn });
  if (content === undefined) throw invalid('content must be defined');
  const contentDigest = hash(content);
  const digest = hash({ epoch, lsn, contentDigest });
  return Object.freeze({ epoch, lsn, contentDigest, digest });
}

export function verifyReference(reference: unknown): Readonly<FederationReference> {
  if (!isPlainObject(reference)) throw invalid('reference must be an object');
  const keys = Object.keys(reference).sort().join(',');
  if (keys !== 'contentDigest,digest,epoch,lsn') {
    throw invalid('reference must carry exactly epoch, lsn, contentDigest and digest');
  }
  const epoch = reference.epoch;
  if (!positiveInteger(epoch)) throw invalid('epoch must be a positive integer', { epoch });
  const lsn = reference.lsn;
  if (!positiveInteger(lsn)) throw invalid('lsn must be a positive integer', { lsn });
  const contentDigest = reference.contentDigest;
  if (typeof contentDigest !== 'string' || !HEX64.test(contentDigest)) {
    throw invalid('contentDigest must be a 64-character lowercase hex digest', { field: 'contentDigest' });
  }
  const digest = reference.digest;
  if (typeof digest !== 'string' || !HEX64.test(digest)) {
    throw invalid('digest must be a 64-character lowercase hex digest', { field: 'digest' });
  }
  const recomputed = hash({ epoch, lsn, contentDigest });
  if (recomputed !== digest) throw invalid('reference digest does not match its fields');
  return Object.freeze({ epoch, lsn, contentDigest, digest });
}

export function decisionDigest(decision: unknown): string {
  return hash(decision);
}

export function assertParity(left: unknown, right: unknown): Readonly<DecisionParity> {
  const leftDigest = decisionDigest(left);
  const rightDigest = decisionDigest(right);
  if (leftDigest !== rightDigest) {
    throw new FederationError(FEDERATION_ERRORS.PARITY, 'decision digests diverge across data centers', {
      left: leftDigest,
      right: rightDigest,
    });
  }
  return Object.freeze({ agree: true, left: leftDigest, right: rightDigest });
}
