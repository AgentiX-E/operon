// Causal timestamps over @agentix-e/db-federation's hybrid logical clock.
//
// A decision stamped on one side of a federation is comparable with one from
// the other side because both carry an HLC: wall time, a logical counter and
// the node id that breaks ties. `observe` advances past a remote stamp, so a
// stamp issued after receiving a record is strictly greater than the record's.

import { HLC, compareHLC, hlcToKey } from '@agentix-e/db-federation';
import { FederationError, FEDERATION_ERRORS } from './errors.mjs';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const schema = (message, details = {}) => new FederationError(FEDERATION_ERRORS.SCHEMA, message, details);

function stampOf(input, label) {
  if (!isPlainObject(input)
    || typeof input.wallTime !== 'bigint'
    || !Number.isInteger(input.logical) || input.logical < 0
    || typeof input.nodeId !== 'string' || input.nodeId.length === 0) {
    throw schema(`${label} must carry a bigint wallTime, a non-negative integer logical and a nodeId`, {
      stamp: input,
    });
  }
  return input;
}

function frozenStamp(stamp) {
  return Object.freeze({
    wallTime: stamp.wallTime,
    logical: stamp.logical,
    nodeId: stamp.nodeId,
    key: hlcToKey(stamp),
  });
}

/** Create a causal clock rooted at a node id. */
export function createCausalClock(options = {}) {
  if (!isPlainObject(options)) throw schema('causal clock options must be an object');
  const {
    nodeId = 'federation-edge', initialWall = null, initialLogical = 0,
  } = options;
  if (typeof nodeId !== 'string' || nodeId.length === 0) {
    throw schema('causal clock nodeId must be a non-empty string', { nodeId });
  }
  if (initialWall !== null && (typeof initialWall !== 'bigint' || initialWall < 0n)) {
    throw schema('initialWall must be null or a non-negative bigint', { initialWall });
  }
  if (!Number.isInteger(initialLogical) || initialLogical < 0) {
    throw schema('initialLogical must be a non-negative integer', { initialLogical });
  }
  const clock = new HLC(nodeId, initialWall ?? undefined, initialLogical);

  return Object.freeze({
    tick() {
      return frozenStamp(clock.now());
    },
    observe(remote) {
      const observed = stampOf(remote, 'remote stamp');
      clock.observe(observed);
      return frozenStamp(clock.now());
    },
    compare(left, right) {
      return compareHLC(stampOf(left, 'left stamp'), stampOf(right, 'right stamp'));
    },
  });
}
