// The cluster layer validates the SHAPE of expectedLsn and nothing else.
//
// The authoritative comparison happens inside commitCAS at commit time. An
// early compare here would read the current LSN at arrival and reject or admit
// against a value that another writer can move before the commit lands; there
// would then be two CAS implementations with a write window between them.

import { ClusterError, CLUSTER_ERRORS } from './errors.js';

export function readExpectedLsn(body: unknown): number | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  if (!('expectedLsn' in body)) return null;
  const value = (body as { expectedLsn: unknown }).expectedLsn;
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new ClusterError(CLUSTER_ERRORS.CAS_FORMAT, 'expectedLsn must be a non-negative integer', { value });
  }
  return value as number;
}
