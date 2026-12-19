// Single-host assembly root and the shared assembly contract.
//
// An assembly root resolves the capability bits into a process plan, validates
// the injected StoragePort, and owns a small lifecycle (`created -> ready ->
// closed`). It carries no domain logic: the workflow, agent, sandbox, skills
// and gateway packages are wired by the host, not by this module.

import { STORAGE_METHODS } from '@agentix-e/operon-specs';
import { NodeError, NODE_ERRORS } from './errors.mjs';
import {
  CAPABILITY_BITS, capabilityEcho, assertEcho, resolveCapabilities,
} from './capabilities.mjs';

export const CLOCKS = Object.freeze(['logical', 'injected']);
export const SANDBOX_TIERS = Object.freeze(['S0', 'S1', 'S2', 'S3', 'S4']);

const fail = (code, message, details = {}) => new NodeError(code, message, details);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function validateStoragePort(storage) {
  if (storage === null || typeof storage !== 'object') {
    throw fail(NODE_ERRORS.STORAGE_PORT, 'storage must be an object implementing StoragePort');
  }
  const missing = STORAGE_METHODS.filter((method) => typeof storage[method] !== 'function');
  if (missing.length > 0) {
    throw fail(NODE_ERRORS.STORAGE_PORT, `storage is missing ${missing.join(', ')}`, { missing });
  }
  return storage;
}

export function createAssembly(options = {}) {
  if (!isPlainObject(options)) throw fail(NODE_ERRORS.ASSEMBLY_SCHEMA, 'assembly options must be an object');
  const {
    capabilities,
    storage,
    clock = 'logical',
    sandboxTier = 'S0',
    onReady = async () => {},
    onClose = async () => {},
  } = options;
  const deployment = resolveCapabilities(capabilities);
  const port = validateStoragePort(storage);
  if (!CLOCKS.includes(clock)) throw fail(NODE_ERRORS.ASSEMBLY_SCHEMA, `clock must be one of ${CLOCKS.join(', ')}`, { clock });
  if (!SANDBOX_TIERS.includes(sandboxTier)) {
    throw fail(NODE_ERRORS.ASSEMBLY_SCHEMA, `sandboxTier must be one of ${SANDBOX_TIERS.join(', ')}`, { sandboxTier });
  }
  if (typeof onReady !== 'function') throw fail(NODE_ERRORS.ASSEMBLY_SCHEMA, 'onReady must be a function');
  if (typeof onClose !== 'function') throw fail(NODE_ERRORS.ASSEMBLY_SCHEMA, 'onClose must be a function');

  const echo = capabilityEcho(deployment.bits);
  let lifecycle = 'created';

  return Object.freeze({
    capabilities: echo,
    deployment: Object.freeze({
      bits: deployment.bits,
      processes: deployment.processes,
      count: deployment.count,
    }),
    storage: port,
    clock,
    sandboxTier,
    get state() {
      return lifecycle;
    },
    async ready() {
      if (lifecycle === 'closed') throw fail(NODE_ERRORS.STOPPED, 'assembly is closed');
      if (lifecycle === 'created') {
        await onReady({ capabilities: echo, clock, sandboxTier });
        lifecycle = 'ready';
      }
      return echo;
    },
    async close() {
      if (lifecycle === 'closed') return false;
      await onClose();
      lifecycle = 'closed';
      return true;
    },
    assertEcho(provided) {
      const validated = assertEcho(provided);
      for (const bit of CAPABILITY_BITS) {
        if (validated[bit] !== echo[bit]) {
          throw fail(NODE_ERRORS.CAPABILITY_MISSING, `capability ${bit} echo mismatch`, {
            bit,
            expected: echo[bit],
            actual: validated[bit],
          });
        }
      }
      return validated;
    },
  });
}
