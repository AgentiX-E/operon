// The eleven-field closed SandboxRunRequest.
//
// Every provider receives the same shape; unknown fields are refused rather
// than quietly carried, so a request cannot gain a capability by accident.

import { SandboxError, SANDBOX_ERRORS } from './errors.mjs';

export const RUN_REQUEST_FIELDS = Object.freeze([
  'opId', 'skillDigest', 'runtime', 'intent', 'capabilities', 'command',
  'stdinBytes', 'mounts', 'limits', 'network', 'closureEpoch',
]);

export function validateRunRequest(request) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'sandbox request must be an object');
  }
  for (const key of Object.keys(request)) {
    if (!RUN_REQUEST_FIELDS.includes(key)) {
      throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, `unknown sandbox request field ${key}`, { field: key });
    }
  }
  if (typeof request.opId !== 'string' || request.opId === '') {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'opId must be a non-empty string');
  }
  if (!Array.isArray(request.command) || request.command.length === 0
    || !request.command.every((arg) => typeof arg === 'string')) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'command must be a non-empty array of strings');
  }
  return Object.freeze({
    opId: request.opId,
    skillDigest: request.skillDigest ?? null,
    runtime: request.runtime ?? 'host',
    intent: request.intent ?? null,
    capabilities: Object.freeze([...(request.capabilities ?? [])]),
    command: Object.freeze([...request.command]),
    stdinBytes: request.stdinBytes ?? null,
    mounts: Object.freeze([...(request.mounts ?? [])]),
    limits: Object.freeze({ ...(request.limits ?? {}) }),
    network: request.network ?? 'none',
    closureEpoch: request.closureEpoch ?? 0,
  });
}
