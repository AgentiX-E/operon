// Single-host assembly root and the shared assembly contract.
//
// An assembly root resolves the capability bits into a process plan, validates
// the injected StoragePort, and owns a small lifecycle (`created -> ready ->
// closed`). It carries no domain logic: the workflow, agent, sandbox, skills
// and gateway packages are wired by the host, not by this module.

import { STORAGE_METHODS } from '@agentix-e/operon-specs';
import type { StoragePort } from '@agentix-e/operon-specs';
import { NodeError, NODE_ERRORS } from './errors.js';
import {
  CAPABILITY_BITS, capabilityEcho, assertEcho, resolveCapabilities,
} from './capabilities.js';
import type { AssemblyOptions, CapabilityBit, OperonAssembly } from './types.js';

export const CLOCKS = Object.freeze(['logical', 'injected'] as const);
export const SANDBOX_TIERS = Object.freeze(['S0', 'S1', 'S2', 'S3', 'S4'] as const);

type Clock = (typeof CLOCKS)[number];
type SandboxTier = (typeof SANDBOX_TIERS)[number];

const fail = (code: string, message: string, details: Record<string, unknown> = {}): NodeError =>
  new NodeError(code, message, details);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isClock = (value: unknown): value is Clock =>
  typeof value === 'string' && (CLOCKS as readonly string[]).includes(value);

const isSandboxTier = (value: unknown): value is SandboxTier =>
  typeof value === 'string' && (SANDBOX_TIERS as readonly string[]).includes(value);

export function validateStoragePort(storage: unknown): StoragePort {
  if (storage === null || typeof storage !== 'object') {
    throw fail(NODE_ERRORS.STORAGE_PORT, 'storage must be an object implementing StoragePort');
  }
  const record = storage as Record<string, unknown>;
  const missing = STORAGE_METHODS.filter((method) => typeof record[method] !== 'function');
  if (missing.length > 0) {
    throw fail(NODE_ERRORS.STORAGE_PORT, `storage is missing ${missing.join(', ')}`, { missing });
  }
  return storage as StoragePort;
}

export function createAssembly(options: unknown = {}): OperonAssembly {
  if (!isPlainObject(options)) throw fail(NODE_ERRORS.ASSEMBLY_SCHEMA, 'assembly options must be an object');
  const {
    capabilities,
    storage,
    clock = 'logical',
    sandboxTier = 'S0',
    onReady = async (): Promise<void> => {},
    onClose = async (): Promise<void> => {},
  } = options;
  const deployment = resolveCapabilities(capabilities);
  const port = validateStoragePort(storage);
  if (!isClock(clock)) throw fail(NODE_ERRORS.ASSEMBLY_SCHEMA, `clock must be one of ${CLOCKS.join(', ')}`, { clock });
  if (!isSandboxTier(sandboxTier)) {
    throw fail(NODE_ERRORS.ASSEMBLY_SCHEMA, `sandboxTier must be one of ${SANDBOX_TIERS.join(', ')}`, { sandboxTier });
  }
  if (typeof onReady !== 'function') throw fail(NODE_ERRORS.ASSEMBLY_SCHEMA, 'onReady must be a function');
  if (typeof onClose !== 'function') throw fail(NODE_ERRORS.ASSEMBLY_SCHEMA, 'onClose must be a function');
  const readyHook = onReady as NonNullable<AssemblyOptions['onReady']>;
  const closeHook = onClose as NonNullable<AssemblyOptions['onClose']>;

  const echo = capabilityEcho(deployment.bits);
  let lifecycle: 'created' | 'ready' | 'closed' = 'created';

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
    get state(): 'created' | 'ready' | 'closed' {
      return lifecycle;
    },
    async ready(): Promise<Readonly<Record<CapabilityBit, boolean>>> {
      if (lifecycle === 'closed') throw fail(NODE_ERRORS.STOPPED, 'assembly is closed');
      if (lifecycle === 'created') {
        await readyHook({ capabilities: echo, clock, sandboxTier });
        lifecycle = 'ready';
      }
      return echo;
    },
    async close(): Promise<boolean> {
      if (lifecycle === 'closed') return false;
      await closeHook();
      lifecycle = 'closed';
      return true;
    },
    assertEcho(provided: unknown): Readonly<Record<CapabilityBit, boolean>> {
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
