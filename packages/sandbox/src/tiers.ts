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
