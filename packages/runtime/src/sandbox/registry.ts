// SandboxProvider registry: writable only during startup.
//
// After `freeze()` the provider set is immutable; a late registration is a
// named refusal rather than a deployment whose isolation changed after boot.

import { SandboxError, SANDBOX_ERRORS } from './errors.js';

export type SandboxProviderFilesystem = 'memory' | 'overlay' | 'rootfs';

/** What a provider promises before a run starts; absent means no promises. */
export interface SandboxProviderDescription {
  readonly providerId: string;
  readonly capabilities: readonly string[];
  readonly filesystem: SandboxProviderFilesystem;
  readonly envBinding: boolean;
  readonly network: boolean;
}

export interface SandboxProvider {
  run(request: unknown): Promise<Record<string, unknown>>;
  describe?(): SandboxProviderDescription;
}

export interface ProviderRegistry {
  register(id: string, provider: SandboxProvider): string;
  freeze(): string[];
  isFrozen(): boolean;
  list(): string[];
  get(id: string): SandboxProvider;
  /** The provider's validated description, or null when it declares none. */
  describe(id: string): SandboxProviderDescription | null;
}

const FILESYSTEMS: readonly string[] = ['memory', 'overlay', 'rootfs'];

function normalizeDescription(value: unknown, id: string): SandboxProviderDescription {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new SandboxError(SANDBOX_ERRORS.ENV_INVALID, `provider ${id} returned a malformed description`);
  }
  const record = value as Record<string, unknown>;
  if (typeof record.providerId !== 'string' || record.providerId.length === 0
    || !Array.isArray(record.capabilities)
    || !(record.capabilities as unknown[]).every((entry) => typeof entry === 'string')
    || typeof record.filesystem !== 'string' || !FILESYSTEMS.includes(record.filesystem)
    || typeof record.envBinding !== 'boolean' || typeof record.network !== 'boolean') {
    throw new SandboxError(SANDBOX_ERRORS.ENV_INVALID, `provider ${id} returned a malformed description`, { id });
  }
  return Object.freeze({
    providerId: record.providerId,
    capabilities: Object.freeze([...(record.capabilities as string[])]),
    filesystem: record.filesystem as SandboxProviderFilesystem,
    envBinding: record.envBinding,
    network: record.network,
  });
}

export function createProviderRegistry(): ProviderRegistry {
  const providers = new Map<string, SandboxProvider>();
  let frozen = false;

  return {
    register(id, provider) {
      if (frozen) {
        throw new SandboxError(SANDBOX_ERRORS.REGISTRY_FROZEN, `provider registry is frozen; cannot register ${id}`);
      }
      if (typeof id !== 'string' || id === '') throw new TypeError('provider id must be a non-empty string');
      if (provider === null || typeof provider !== 'object' || typeof provider.run !== 'function') {
        throw new TypeError('provider must implement run(request)');
      }
      providers.set(id, provider);
      return id;
    },
    freeze() {
      frozen = true;
      return [...providers.keys()].sort();
    },
    isFrozen() {
      return frozen;
    },
    list() {
      return [...providers.keys()].sort();
    },
    get(id) {
      const provider = providers.get(id);
      if (provider === undefined) {
        throw new SandboxError(SANDBOX_ERRORS.PROVIDER_UNKNOWN, `unknown sandbox provider ${id}`, { id });
      }
      return provider;
    },
    describe(id) {
      const provider = this.get(id);
      if (typeof provider.describe !== 'function') return null;
      return normalizeDescription(provider.describe(), id);
    },
  };
}
