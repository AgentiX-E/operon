// Sandbox cluster port group: the `sandbox.*` operations the cluster route
// table names, backed by the gateway and the isolation-tier admission rules.
//
// Cluster routes look handlers up by `sandbox.<operation>` in the injected
// `ports` object, so the assembly root composes this group into the cluster.
// The handlers return plain JSON values; refusals are thrown SandboxError
// instances whose codes the cluster transport maps to HTTP statuses.

import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import { runResultToJson } from './gateway.js';
import type { SandboxGateway } from './gateway.js';
import type { ProviderRegistry } from './registry.js';
import {
  ISOLATION_TIERS, TIERS, resolveIsolationAdmission,
} from './tiers.js';
import type { IsolationAdmissionResult } from './tiers.js';

export interface SandboxPortContext {
  readonly body?: unknown;
}

export interface SandboxPortGroupOptions {
  readonly gateway: SandboxGateway;
  readonly registry?: ProviderRegistry | undefined;
  readonly declaredTier?: string;
  readonly available?: readonly string[];
  readonly profile?: 'production' | 'development';
}

export interface SandboxPortGroup {
  health(): Record<string, unknown>;
  capabilities(): Record<string, unknown>;
  providers(): Record<string, unknown>;
  resolve(context: SandboxPortContext): Record<string, unknown>;
  run(context: SandboxPortContext): Promise<Record<string, unknown>>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const admissionView = (admission: IsolationAdmissionResult): Record<string, unknown> => ({
  declaredTier: admission.declaredTier,
  effectiveTier: admission.effectiveTier,
  degraded: admission.degraded,
  profile: admission.profile,
  isolationTier: admission.isolationTier,
  providerTier: admission.providerTier,
});

export function createSandboxPortGroup(options: SandboxPortGroupOptions): SandboxPortGroup {
  if (!isObject(options)) throw new TypeError('sandbox port group options must be an object');
  const { gateway, registry, declaredTier = 'S3', available = ['J+D'], profile = 'production' } = options;
  if (!isObject(gateway) || typeof gateway.run !== 'function') {
    throw new TypeError('sandbox port group requires a gateway with run()');
  }
  const tiers = [...TIERS];
  const isolationTiers = [...ISOLATION_TIERS];
  // Admission is resolved once at composition time: a group whose declared
  // tier cannot be honoured is a wiring error, not a per-request refusal.
  const admission = resolveIsolationAdmission({ declared: declaredTier, available: [...available], profile });
  const providerList = (): string[] => (registry === undefined ? [] : registry.list());

  return {
    health: () => ({ ok: true, status: 'ok', tiers, isolationTiers }),
    capabilities: () => ({
      ...admissionView(admission),
      tiers,
      isolationTiers,
      providers: providerList(),
    }),
    providers: () => ({ providers: providerList() }),
    resolve: (context) => {
      const body = context.body;
      if (!isObject(body) || typeof body.isolationTier !== 'string' || body.isolationTier.length === 0) {
        throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'resolve needs an isolationTier string');
      }
      try {
        return admissionView(resolveIsolationAdmission({
          declared: body.isolationTier, available: [...available], profile,
        }));
      } catch (error) {
        // An unknown tier is a caller mistake on the wire, not an internal
        // fault: translate the RangeError into the request refusal the
        // transport already knows how to render.
        if (error instanceof RangeError) {
          throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, error.message);
        }
        throw error;
      }
    },
    run: async (context) => runResultToJson(await gateway.run(context.body)),
  };
}
