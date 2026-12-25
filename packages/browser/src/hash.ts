// Canonical JSON digests for browser observations and trace entries.

import { createHash } from 'node:crypto';
import { canonicalAskJson } from '@agentix-e/operon-specs';

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function digestValue(value: unknown): string {
  return sha256Hex(canonicalAskJson(value));
}

/** Genesis link of a fresh browser trace chain. */
export const BROWSER_TRACE_GENESIS = sha256Hex('');
