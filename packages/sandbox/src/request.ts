// The eleven-field closed SandboxRunRequest.
//
// Every provider receives the same shape; unknown fields are refused rather
// than quietly carried, so a request cannot gain a capability by accident.

import { SandboxError, SANDBOX_ERRORS } from './errors.js';

export const RUN_REQUEST_FIELDS = Object.freeze([
  'opId', 'skillDigest', 'runtime', 'intent', 'capabilities', 'command',
  'stdinBytes', 'mounts', 'limits', 'network', 'closureEpoch',
] as const);

export function validateRunRequest(request: unknown): Readonly<Record<string, unknown>> {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'sandbox request must be an object');
  }
  const record = request as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(RUN_REQUEST_FIELDS as readonly string[]).includes(key)) {
      throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, `unknown sandbox request field ${key}`, { field: key });
    }
  }
  if (typeof record.opId !== 'string' || record.opId === '') {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'opId must be a non-empty string');
  }
  const command = record.command;
  if (!Array.isArray(command) || command.length === 0
    || !(command as unknown[]).every((arg) => typeof arg === 'string')) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'command must be a non-empty array of strings');
  }
  return Object.freeze({
    opId: record.opId,
    skillDigest: record.skillDigest ?? null,
    runtime: record.runtime ?? 'host',
    intent: record.intent ?? null,
    capabilities: Object.freeze([...((record.capabilities as unknown[] | undefined) ?? [])]),
    command: Object.freeze([...(command as string[])]),
    stdinBytes: record.stdinBytes ?? null,
    mounts: Object.freeze([...((record.mounts as unknown[] | undefined) ?? [])]),
    limits: Object.freeze({ ...((record.limits as Record<string, unknown> | undefined) ?? {}) }),
    network: record.network ?? 'none',
    closureEpoch: record.closureEpoch ?? 0,
  });
}
