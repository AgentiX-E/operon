// Leader fencing over the cluster write path.
//
// The decision is made by @agentix-e/db-cluster's FencingTokenGuard: tokens
// are canonical "term/index" coordinates, a repeated token is admitted because
// a retry is not a usurper, and a token behind the highest already accepted is
// refused. The refusal leaves this package as `E_NOT_LEADER`, which maps to a
// 409 problem document instead of a silent write.

import {
  FencingTokenGuard, mintFencingToken, parseFencingToken,
} from '@agentix-e/db-cluster';
import { ClusterError, CLUSTER_ERRORS } from './errors.js';
import type { ClusterFence, ClusterFenceOptions, FencingToken } from './types.js';

export const FENCING_TOKEN_HEADER = 'x-operon-fencing-token';

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function tokenFrom(value: unknown, code: string, label: string): FencingToken {
  if (typeof value === 'string') {
    try {
      return parseFencingToken(value);
    } catch (error) {
      throw new ClusterError(code, `${label}: ${(error as Error).message}`, { token: value });
    }
  }
  if (isPlainObject(value) && Object.keys(value).length === 2 && 'term' in value && 'index' in value) {
    try {
      return mintFencingToken(value.term as number, value.index as number);
    } catch (error) {
      throw new ClusterError(code, `${label}: ${(error as Error).message}`, { token: value });
    }
  }
  throw new ClusterError(code, `${label} must be a "term/index" token`, { token: value });
}

/** Validate and freeze a fencing token presented on the request path. */
export function parseClusterFencingToken(value: unknown): FencingToken {
  return tokenFrom(value, CLUSTER_ERRORS.REQUEST_INVALID, 'fencing token');
}

/**
 * Create the cluster write fence. `initial` seeds the highest accepted token
 * (a "term/index" string or `{ term, index }`); `requireToken` defaults to true
 * so a write without a token is refused unless a host opts out explicitly.
 */
export function createClusterFence(options: ClusterFenceOptions = {}): ClusterFence {
  if (!isPlainObject(options)) {
    throw new ClusterError(CLUSTER_ERRORS.CONFIG, 'fence options must be an object');
  }
  const { initial = null, requireToken = true } = options;
  if (typeof requireToken !== 'boolean') {
    throw new ClusterError(CLUSTER_ERRORS.CONFIG, 'requireToken must be a boolean');
  }
  const seed = initial === null || initial === undefined
    ? null
    : tokenFrom(initial, CLUSTER_ERRORS.CONFIG, 'initial fencing token');
  const guard = new FencingTokenGuard({ initial: seed, requireToken });

  return Object.freeze({
    admit(raw: unknown, context = 'write') {
      const presented = raw === undefined || raw === null || raw === ''
        ? null
        : tokenFrom(raw, CLUSTER_ERRORS.REQUEST_INVALID, 'fencing token');
      const decision = guard.admit(presented ?? undefined, context);
      if (!decision.admitted) {
        throw new ClusterError('E_NOT_LEADER', `fencing refused: ${decision.detail}`, {
          reason: decision.reason,
          token: decision.token,
          highest: decision.highest,
        });
      }
      return Object.freeze({
        admitted: true,
        token: decision.token,
        highest: decision.highest,
      });
    },
    highest() {
      return guard.getHighest() ?? null;
    },
  });
}
