// Perception envelope builder for one browser tick.
//
// Combines a structural snapshot diff with a keyframe dHash and emits the
// closed `operon.perception/1` envelope. Ticks with no text, control or
// keyframe change (hamming distance below the threshold) are suppressed by
// returning null, so a quiet page never writes memory.

import { PERCEPTION_LIMITS, normalizePerceptionEnvelope } from '@agentix-e/operon-specs';
import type { CanonicalHash, PerceptionEnvelope } from '@agentix-e/operon-specs';
import { dhash, hammingDistance } from './dhash.js';
import type { FrameImage } from './dhash.js';
import { diffSnapshots } from './snapshot-diff.js';
import type { BrowserSnapshot } from './snapshot-diff.js';

export interface EnvelopeBuildInput {
  readonly tick: number;
  readonly previous: BrowserSnapshot | null;
  readonly current: BrowserSnapshot;
  readonly image?: FrameImage | null;
  readonly previousImageDigest?: string | null;
  readonly hash: CanonicalHash;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

/** Build one envelope, or null when the tick produced no observable change. */
export function buildEnvelope(input: EnvelopeBuildInput): PerceptionEnvelope | null {
  if (!isPlainObject(input)) throw new TypeError('envelope build input must be an object');
  if (!Number.isInteger(input.tick) || input.tick < 0) throw new TypeError('envelope build tick must be a non-negative integer');
  if (typeof input.hash !== 'function') throw new TypeError('envelope build needs a hash function');
  const previous = input.previous;
  const current = input.current;
  const diff = diffSnapshots(previous, current);
  const image = input.image ?? null;
  let frameDigest: string | null = null;
  let frameChanged = false;
  let keyframe: { digest: string; bytes: number; changed: boolean } | null = null;
  if (image !== null) {
    frameDigest = dhash(image);
    const previousDigest = input.previousImageDigest ?? null;
    frameChanged = previousDigest === null
      || hammingDistance(previousDigest, frameDigest) >= PERCEPTION_LIMITS.frameThreshold;
    keyframe = {
      digest: frameDigest,
      bytes: image.bytes ?? image.width * image.height,
      changed: frameChanged,
    };
  }
  if (!diff.domChanged && !frameChanged) return null;
  const envelope = normalizePerceptionEnvelope({
    schema: 'operon.perception/1',
    tick: input.tick,
    url: current.url,
    title: current.title,
    visibility: current.visibility,
    text: current.text,
    truncated: false,
    changes: { text: diff.text, controls: diff.controls },
    keyframe,
    signals: {
      domChanged: diff.domChanged,
      frameChanged,
      nodeCount: current.nodeCount,
      htmlBytes: current.htmlBytes,
    },
  }, input.hash);
  return envelope;
}
