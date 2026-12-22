// Sandbox gateway: validate the request, resolve admission, run the provider.
//
// The result is a candidate payload, not a fact: it carries no `applied` and
// no `digest`. Whether it becomes an execution fact is decided by the agent's
// commit path, which journals the effect.

import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import { validateRunRequest } from './request.js';
import { assertTier, resolveAdmission } from './tiers.js';
import type { ProviderRegistry } from './registry.js';

export interface SandboxGatewayOptions {
  registry?: ProviderRegistry;
  providerId?: string;
  declaredTier?: string;
  available?: string[];
  profile?: 'production' | 'development';
  enabled?: boolean;
  clock?: () => unknown;
}

export interface SandboxGatewayResult {
  exitCode: number;
  stdoutBytes: Uint8Array;
  stderrBytes: Uint8Array;
  artifacts: unknown;
  sbomDigest: unknown;
  attestation: unknown;
  providerId: string | undefined;
  checks: {
    effectiveTier: string;
    degraded: boolean;
    providerId: string | undefined;
  };
  timings: unknown;
}

export interface SandboxGateway {
  run(request: unknown): Promise<SandboxGatewayResult>;
}

const toBytes = (value: unknown): Uint8Array => {
  if (value === undefined || value === null) return new Uint8Array(0);
  return Buffer.from(value as Uint8Array);
};

export function createSandboxGateway({
  registry,
  providerId,
  declaredTier = 'J',
  available = ['J'],
  profile = 'production',
  enabled = true,
  clock = () => ({ queueTick: 0, runTick: 0 }),
}: SandboxGatewayOptions = {}): SandboxGateway {
  if (!registry) throw new TypeError('sandbox gateway requires a provider registry');
  assertTier(declaredTier);

  return {
    async run(request) {
      if (!enabled) throw new SandboxError(SANDBOX_ERRORS.DISABLED, 'sandbox is disabled');
      const validated = validateRunRequest(request);
      const admission = resolveAdmission({ declared: declaredTier, available, profile });
      const provider = registry.get(providerId as string);
      let result: Record<string, unknown>;
      try {
        result = await provider.run(validated);
      } catch (err) {
        if (err instanceof SandboxError) throw err;
        throw new SandboxError(SANDBOX_ERRORS.CRASH, `sandbox provider failed: ${(err as Error).message}`, { providerId });
      }
      return {
        exitCode: typeof result.exitCode === 'number' ? result.exitCode : 1,
        stdoutBytes: toBytes(result.stdout),
        stderrBytes: toBytes(result.stderr),
        artifacts: result.artifacts ?? [],
        sbomDigest: (result.sbomDigest as string | undefined) ?? '',
        attestation: (result.attestation as string | undefined) ?? '',
        providerId,
        checks: {
          effectiveTier: admission.effectiveTier,
          degraded: admission.degraded,
          providerId,
        },
        timings: clock(),
      };
    },
  };
}
