// SandboxProvider registry: writable only during startup.
//
// After `freeze()` the provider set is immutable; a late registration is a
// named refusal rather than a deployment whose isolation changed after boot.

import { SandboxError, SANDBOX_ERRORS } from './errors.js';

export interface SandboxProvider {
  run(request: unknown): Promise<Record<string, unknown>>;
}

export interface ProviderRegistry {
  register(id: string, provider: SandboxProvider): string;
  freeze(): string[];
  isFrozen(): boolean;
  list(): string[];
  get(id: string): SandboxProvider;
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
  };
}
