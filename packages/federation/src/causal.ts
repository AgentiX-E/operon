// Causal timestamps over @agentix-e/db-federation's hybrid logical clock.
//
// A decision stamped on one side of a federation is comparable with one from
// the other side because both carry an HLC: wall time, a logical counter and
// the node id that breaks ties. `observe` advances past a remote stamp, so a
// stamp issued after receiving a record is strictly greater than the record's.

import { HLC, compareHLC, hlcToKey } from '@agentix-e/db-federation';
import type { IHLCTimestamp } from '@agentix-e/db-federation';
import { FederationError, FEDERATION_ERRORS } from './errors.js';
import type { CarriageStamp, CausalClock, CausalClockOptions, HlcStamp } from './types.js';

const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const schema = (message: string, details: Record<string, unknown> = {}): FederationError => new FederationError(FEDERATION_ERRORS.SCHEMA, message, details);

function stampOf(input: unknown, label: string): IHLCTimestamp {
  if (!isPlainObject(input)
    || typeof input.wallTime !== 'bigint'
    || !Number.isInteger(input.logical) || (input.logical as number) < 0
    || typeof input.nodeId !== 'string' || input.nodeId.length === 0) {
    throw schema(`${label} must carry a bigint wallTime, a non-negative integer logical and a nodeId`, {
      stamp: input,
    });
  }
  return input as unknown as IHLCTimestamp;
}

function frozenStamp(stamp: IHLCTimestamp): Readonly<CarriageStamp> {
  return Object.freeze({
    wallTime: stamp.wallTime,
    logical: stamp.logical,
    nodeId: stamp.nodeId,
    key: hlcToKey(stamp),
  });
}

/** Create a causal clock rooted at a node id. */
export function createCausalClock(options: CausalClockOptions = {}): CausalClock {
  const rawOptions: unknown = options;
  if (!isPlainObject(rawOptions)) throw schema('causal clock options must be an object');
  const nodeId = rawOptions.nodeId === undefined ? 'federation-edge' : rawOptions.nodeId;
  const initialWall = rawOptions.initialWall === undefined ? null : rawOptions.initialWall;
  const initialLogical = rawOptions.initialLogical === undefined ? 0 : rawOptions.initialLogical;
  if (typeof nodeId !== 'string' || nodeId.length === 0) {
    throw schema('causal clock nodeId must be a non-empty string', { nodeId });
  }
  if (initialWall !== null && (typeof initialWall !== 'bigint' || initialWall < 0n)) {
    throw schema('initialWall must be null or a non-negative bigint', { initialWall });
  }
  if (!Number.isInteger(initialLogical) || (initialLogical as number) < 0) {
    throw schema('initialLogical must be a non-negative integer', { initialLogical });
  }
  const clock = new HLC(nodeId, initialWall ?? undefined, initialLogical as number);

  return Object.freeze({
    tick(): Readonly<CarriageStamp> {
      return frozenStamp(clock.now());
    },
    observe(remote: HlcStamp): Readonly<CarriageStamp> {
      const observed = stampOf(remote, 'remote stamp');
      clock.observe(observed);
      return frozenStamp(clock.now());
    },
    compare(left: HlcStamp, right: HlcStamp): number {
      return compareHLC(stampOf(left, 'left stamp'), stampOf(right, 'right stamp'));
    },
  });
}
