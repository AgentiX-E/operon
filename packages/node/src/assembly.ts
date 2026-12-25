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
import type {
  AssemblyOptions, CapabilityBit, OperonAssembly, SandboxAdmissionOptions, SandboxTierAdmission,
} from './types.js';

export const CLOCKS = Object.freeze(['logical', 'injected'] as const);
export const SANDBOX_TIERS = Object.freeze(['S0', 'S1', 'S2', 'S3', 'S4'] as const);
const ADMISSION_PROFILES = Object.freeze(['production', 'development'] as const);

type Clock = (typeof CLOCKS)[number];
type SandboxTier = (typeof SANDBOX_TIERS)[number];
type AdmissionProfile = (typeof ADMISSION_PROFILES)[number];

const fail = (code: string, message: string, details: Record<string, unknown> = {}): NodeError =>
  new NodeError(code, message, details);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isClock = (value: unknown): value is Clock =>
  typeof value === 'string' && (CLOCKS as readonly string[]).includes(value);

const isSandboxTier = (value: unknown): value is SandboxTier =>
  typeof value === 'string' && (SANDBOX_TIERS as readonly string[]).includes(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

/**
 * Run the injected admission once at assembly time. The node package never
 * imports the private sandbox package: the host passes `resolve` (for example
 * `resolveIsolationAdmission`) and the assembly turns a refusal into one named
 * `E_NODE_SANDBOX_TIER` error whose `details.cause` keeps the port's code.
 */
function admitSandboxTier(tier: SandboxTier, input: unknown): Readonly<SandboxTierAdmission> | null {
  if (input === undefined) return null;
  if (!isPlainObject(input)) {
    throw fail(NODE_ERRORS.ASSEMBLY_SCHEMA, 'sandboxAdmission must be an object');
  }
  const { resolve: resolveTier, available, profile = 'production' } = input;
  if (typeof resolveTier !== 'function') {
    throw fail(NODE_ERRORS.ASSEMBLY_SCHEMA, 'sandboxAdmission.resolve must be a function');
  }
  if (!Array.isArray(available) || available.some((entry) => typeof entry !== 'string')) {
    throw fail(NODE_ERRORS.ASSEMBLY_SCHEMA, 'sandboxAdmission.available must be an array of tier names');
  }
  if (typeof profile !== 'string' || !(ADMISSION_PROFILES as readonly string[]).includes(profile)) {
    throw fail(
      NODE_ERRORS.ASSEMBLY_SCHEMA,
      `sandboxAdmission.profile must be one of ${ADMISSION_PROFILES.join(', ')}`,
      { profile },
    );
  }
  const tiers = [...(available as string[])];
  const admissionProfile = profile as AdmissionProfile;
  let admitted: unknown;
  try {
    admitted = (resolveTier as SandboxAdmissionOptions['resolve'])({
      declared: tier, available: tiers, profile: admissionProfile,
    });
  } catch (error) {
    const record = error as { code?: unknown } | null | undefined;
    const cause = typeof record?.code === 'string' ? record.code : null;
    const message = error instanceof Error ? error.message : String(error);
    throw fail(NODE_ERRORS.SANDBOX_TIER, `sandbox tier ${tier} is not admissible: ${message}`, {
      declared: tier, available: tiers, profile: admissionProfile, cause,
    });
  }
  if (!isPlainObject(admitted)) {
    throw fail(NODE_ERRORS.SANDBOX_TIER, 'sandbox admission must return an object', { declared: tier });
  }
  const {
    declaredTier, effectiveTier, degraded, profile: admittedProfile, isolationTier, providerTier,
  } = admitted;
  if (!isNonEmptyString(declaredTier) || !isNonEmptyString(effectiveTier)
    || typeof degraded !== 'boolean' || !isNonEmptyString(admittedProfile)
    || !isNonEmptyString(providerTier) || !isSandboxTier(isolationTier)
    || degraded !== (effectiveTier !== declaredTier)) {
    throw fail(NODE_ERRORS.SANDBOX_TIER, 'sandbox admission returned a malformed or inconsistent result', {
      declared: tier, admitted,
    });
  }
  return Object.freeze({
    declaredTier, effectiveTier, degraded, profile: admittedProfile, isolationTier, providerTier,
  });
}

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
    sandboxAdmission,
    onReady = async (): Promise<void> => {},
    onClose = async (): Promise<void> => {},
  } = options;
  const deployment = resolveCapabilities(capabilities);
  const port = validateStoragePort(storage);
  if (!isClock(clock)) throw fail(NODE_ERRORS.ASSEMBLY_SCHEMA, `clock must be one of ${CLOCKS.join(', ')}`, { clock });
  if (!isSandboxTier(sandboxTier)) {
    throw fail(NODE_ERRORS.ASSEMBLY_SCHEMA, `sandboxTier must be one of ${SANDBOX_TIERS.join(', ')}`, { sandboxTier });
  }
  const admission = admitSandboxTier(sandboxTier, sandboxAdmission);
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
    sandboxAdmission: admission,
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
