// Sandbox gateway: validate the request, resolve admission, run the provider.
//
// The result is a candidate payload, not a fact: it carries no `applied` and
// no `digest`. Whether it becomes an execution fact is decided by the agent's
// commit path, which journals the effect.

import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import { validateRunRequest } from './request.js';
import { assertTier, resolveAdmission, resolveProviderAdmission } from './tiers.js';
import type { ProviderCandidate, ProviderAdmissionResult } from './tiers.js';
import type { ProviderRegistry } from './registry.js';

export interface SandboxGatewayOptions {
  registry?: ProviderRegistry;
  providerId?: string;
  /** Candidate providers with their tiers; when present the gateway resolves the provider per admission. */
  providers?: readonly ProviderCandidate[];
  declaredTier?: string;
  available?: string[];
  profile?: 'production' | 'development';
  enabled?: boolean;
  clock?: () => unknown;
}

export interface SandboxGatewayChecks {
  effectiveTier: string;
  degraded: boolean;
  providerId: string;
  'degrade.decision'?: string;
  'degrade.missing'?: string | null;
  'degrade.suggestedTier'?: string;
}

export interface SandboxGatewayResult {
  exitCode: number;
  stdoutBytes: Uint8Array;
  stderrBytes: Uint8Array;
  artifacts: ReadonlyArray<{ path: string; digest: string }>;
  sbomDigest: string;
  attestation: string;
  providerId: string;
  checks: SandboxGatewayChecks;
  timings: unknown;
}

export interface SandboxGateway {
  run(request: unknown): Promise<SandboxGatewayResult>;
}

/**
 * The JSON form of a gateway result. Bytes travel twice: decoded text for
 * humans and base64 for callers that must reconstruct the exact octets, so a
 * transport never has to guess an encoding.
 */
export function runResultToJson(result: SandboxGatewayResult): Record<string, unknown> {
  return {
    exitCode: result.exitCode,
    stdout: Buffer.from(result.stdoutBytes).toString('utf8'),
    stderr: Buffer.from(result.stderrBytes).toString('utf8'),
    stdoutBytes: Buffer.from(result.stdoutBytes).toString('base64'),
    stderrBytes: Buffer.from(result.stderrBytes).toString('base64'),
    artifacts: result.artifacts,
    sbomDigest: result.sbomDigest,
    attestation: result.attestation,
    providerId: result.providerId,
    checks: result.checks,
    timings: result.timings as Record<string, unknown>,
  };
}

const toBytes = (value: unknown): Uint8Array => {
  if (value === undefined || value === null) return new Uint8Array(0);
  return Buffer.from(value as Uint8Array);
};

function normalizeArtifacts(value: unknown): ReadonlyArray<{ path: string; digest: string }> {
  if (!Array.isArray(value)) return Object.freeze([]);
  return Object.freeze(value.map((entry) => {
    const record = (entry ?? {}) as Record<string, unknown>;
    return Object.freeze({
      path: typeof record.path === 'string' ? record.path : '',
      digest: typeof record.digest === 'string' ? record.digest : '',
    });
  }));
}

export function createSandboxGateway({
  registry,
  providerId,
  providers,
  declaredTier = 'J+D',
  available = ['J+D'],
  profile = 'production',
  enabled = true,
  clock = () => ({ queueTick: 0, runTick: 0 }),
}: SandboxGatewayOptions = {}): SandboxGateway {
  if (!registry) throw new TypeError('sandbox gateway requires a provider registry');
  if (typeof providerId !== 'string' || providerId.length === 0) {
    if (providers === undefined) throw new TypeError('sandbox gateway requires a providerId');
  }
  assertTier(declaredTier);
  // Admission is checked at assembly time as well as at resolve time: a
  // production gateway declared as J is a configuration error, not a request
  // that fails on every call.
  resolveAdmission({ declared: declaredTier, available, profile });
  const selection: ProviderAdmissionResult | null = providers === undefined
    ? null
    : resolveProviderAdmission({
      declared: declaredTier, available, profile, providers,
    });
  if (selection !== null && !registry.list().includes(selection.providerId)) {
    throw new SandboxError(SANDBOX_ERRORS.PROVIDER_UNKNOWN, `admitted provider ${selection.providerId} is not registered`, {
      id: selection.providerId,
    });
  }

  return {
    async run(request) {
      if (!enabled) throw new SandboxError(SANDBOX_ERRORS.DISABLED, 'sandbox is disabled');
      const validated = validateRunRequest(request);
      let effectiveProviderId: string;
      let checks: SandboxGatewayChecks;
      if (selection === null) {
        const admission = resolveAdmission({ declared: declaredTier, available, profile });
        effectiveProviderId = providerId as string;
        checks = {
          effectiveTier: admission.effectiveTier,
          degraded: admission.degraded,
          providerId: effectiveProviderId,
        };
      } else {
        effectiveProviderId = selection.providerId;
        if (selection.providerTier !== 'M' && (validated.capabilities as string[]).includes('python-runtime')) {
          throw new SandboxError(
            SANDBOX_ERRORS.CAPABILITY_MISSING,
            'python-runtime requires a Monty provider; the admitted provider cannot execute Python semantics',
            {
              missing: 'python-runtime',
              suggestedTier: 'J+D',
              reason: 'monty-unavailable',
              providerId: selection.providerId,
              providerTier: selection.providerTier,
            },
          );
        }
        checks = {
          effectiveTier: selection.effectiveTier,
          degraded: selection.degraded,
          providerId: effectiveProviderId,
        };
        if (selection.degraded) {
          checks['degrade.decision'] = 'development-fallback';
          checks['degrade.missing'] = null;
          checks['degrade.suggestedTier'] = selection.declaredTier;
        }
      }
      const provider = registry.get(effectiveProviderId);
      if (validated.environment !== null) {
        const description = registry.describe(effectiveProviderId);
        if (description === null || !description.envBinding || description.filesystem !== 'rootfs') {
          throw new SandboxError(
            SANDBOX_ERRORS.ENV_UNSUPPORTED,
            `sandbox provider ${effectiveProviderId} cannot bind an environment`,
            {
              providerId: effectiveProviderId,
              filesystem: description === null ? null : description.filesystem,
              envBinding: description === null ? false : description.envBinding,
            },
          );
        }
      }
      let result: Record<string, unknown>;
      try {
        result = await provider.run(validated);
      } catch (err) {
        if (err instanceof SandboxError) throw err;
        throw new SandboxError(SANDBOX_ERRORS.CRASH, `sandbox provider failed: ${(err as Error).message}`, { providerId: effectiveProviderId });
      }
      return {
        exitCode: typeof result.exitCode === 'number' ? result.exitCode : 1,
        stdoutBytes: toBytes(result.stdout),
        stderrBytes: toBytes(result.stderr),
        artifacts: normalizeArtifacts(result.artifacts),
        sbomDigest: typeof result.sbomDigest === 'string' ? result.sbomDigest : '',
        attestation: typeof result.attestation === 'string' ? result.attestation : '',
        providerId: effectiveProviderId,
        checks,
        timings: clock(),
      };
    },
  };
}
