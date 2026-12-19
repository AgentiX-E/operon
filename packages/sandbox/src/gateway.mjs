// Sandbox gateway: validate the request, resolve admission, run the provider.
//
// The result is a candidate payload, not a fact: it carries no `applied` and
// no `digest`. Whether it becomes an execution fact is decided by the agent's
// commit path, which journals the effect.

import { SandboxError, SANDBOX_ERRORS } from './errors.mjs';
import { validateRunRequest } from './request.mjs';
import { assertTier, resolveAdmission } from './tiers.mjs';

const toBytes = (value) => {
  if (value === undefined || value === null) return new Uint8Array(0);
  return Buffer.from(value);
};

export function createSandboxGateway({
  registry,
  providerId,
  declaredTier = 'J',
  available = ['J'],
  profile = 'production',
  enabled = true,
  clock = () => ({ queueTick: 0, runTick: 0 }),
} = {}) {
  if (!registry) throw new TypeError('sandbox gateway requires a provider registry');
  assertTier(declaredTier);

  return {
    async run(request) {
      if (!enabled) throw new SandboxError(SANDBOX_ERRORS.DISABLED, 'sandbox is disabled');
      const validated = validateRunRequest(request);
      const admission = resolveAdmission({ declared: declaredTier, available, profile });
      const provider = registry.get(providerId);
      let result;
      try {
        result = await provider.run(validated);
      } catch (err) {
        if (err instanceof SandboxError) throw err;
        throw new SandboxError(SANDBOX_ERRORS.CRASH, `sandbox provider failed: ${err.message}`, { providerId });
      }
      return {
        exitCode: typeof result.exitCode === 'number' ? result.exitCode : 1,
        stdoutBytes: toBytes(result.stdout),
        stderrBytes: toBytes(result.stderr),
        artifacts: result.artifacts ?? [],
        sbomDigest: result.sbomDigest ?? '',
        attestation: result.attestation ?? '',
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
