// Sandbox tier declarations and admission.
//
// Three combinations exist: J (just-bash only), J+D (docker hardened) and
// J+D+R (runsc). A typo is a RangeError for the operator editing config; a
// policy refusal is a named SandboxError for the orchestrator.

import { SandboxError, SANDBOX_ERRORS } from './errors.js';

export const TIERS = Object.freeze(['J', 'J+D', 'J+D+R'] as const);

export type Tier = (typeof TIERS)[number];

export interface AdmissionResult {
  readonly declaredTier: string;
  readonly effectiveTier: string;
  readonly degraded: boolean;
  readonly profile: string;
}

export interface AdmissionArgs {
  declared: string;
  available: string[];
  profile?: 'production' | 'development';
}

export function assertTier(name: unknown): Tier {
  if (!TIERS.includes(name as Tier)) throw new RangeError(`unknown sandbox tier: ${String(name)}`);
  return name as Tier;
}

/**
 * The isolation ladder configured at the assembly root (`node.sandboxTier`) and
 * the provider combinations this package can run are two names for one axis.
 * The table below is the only mapping between them: a requested isolation tier
 * names the minimum provider combination able to honour it, never more.
 */
export const ISOLATION_TIERS = Object.freeze(['S0', 'S1', 'S2', 'S3', 'S4'] as const);

export type IsolationTier = (typeof ISOLATION_TIERS)[number];

export const ISOLATION_TO_PROVIDER_TIER: Readonly<Record<IsolationTier, Tier>> = Object.freeze({
  S0: 'J', // bare spawn
  S1: 'J', // setpriv + prlimit
  S2: 'J+D', // bwrap with a read-only host root
  S3: 'J+D', // bwrap with a minimal rootfs
  S4: 'J+D+R', // container with a sandboxed runtime
});

export function assertIsolationTier(name: unknown): IsolationTier {
  if (!ISOLATION_TIERS.includes(name as IsolationTier)) {
    throw new RangeError(`unknown isolation tier: ${String(name)}`);
  }
  return name as IsolationTier;
}

export function providerTierForIsolation(tier: unknown): Tier {
  return ISOLATION_TO_PROVIDER_TIER[assertIsolationTier(tier)];
}

export interface IsolationAdmissionResult extends AdmissionResult {
  readonly isolationTier: IsolationTier;
  readonly providerTier: Tier;
}

/**
 * Admission for an isolation tier: map it to the provider combination it needs
 * and then apply the provider admission rules unchanged. A production profile
 * therefore still refuses anything that resolves to `J`, which keeps S0 and S1
 * development-only without a second rule.
 */
export function resolveIsolationAdmission({
  declared,
  available,
  profile = 'production',
}: AdmissionArgs): Readonly<IsolationAdmissionResult> {
  const isolationTier = assertIsolationTier(declared);
  const providerTier = ISOLATION_TO_PROVIDER_TIER[isolationTier];
  const admission = resolveAdmission({ declared: providerTier, available, profile });
  return Object.freeze({ ...admission, isolationTier, providerTier });
}

/**
 * Resolve a declared tier against the tiers this host can actually run.
 * Production refuses J at assembly time, and refuses a resolution that lands
 * on J at resolve time.
 */
export function resolveAdmission({ declared, available, profile = 'production' }: AdmissionArgs): Readonly<AdmissionResult> {
  assertTier(declared);
  if (!Array.isArray(available)) throw new TypeError('available must be an array');
  for (const tier of available) assertTier(tier);
  if (profile === 'production' && declared === 'J') {
    throw new SandboxError(SANDBOX_ERRORS.TIER_NOT_PRODUCTION, 'tier J is not allowed for a production profile', {
      phase: 'assembly', declared,
    });
  }
  let effectiveTier: string | null = null;
  if (available.includes(declared)) effectiveTier = declared;
  else if (available.includes('J')) effectiveTier = 'J';
  if (effectiveTier === null) {
    throw new SandboxError(SANDBOX_ERRORS.UNAVAILABLE, 'no declared or fallback sandbox tier is available', {
      declared, available: [...available],
    });
  }
  if (profile === 'production' && effectiveTier === 'J') {
    throw new SandboxError(SANDBOX_ERRORS.TIER_NOT_PRODUCTION, 'tier J is not allowed for a production profile', {
      phase: 'resolve', declared, effectiveTier,
    });
  }
  return Object.freeze({
    declaredTier: declared,
    effectiveTier,
    degraded: effectiveTier !== declared,
    profile,
  });
}
