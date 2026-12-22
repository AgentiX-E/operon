// DNS guard: pin resolved addresses and refuse any private one.
//
// The egress policy refuses a private *name*; a public name that resolves to a
// private address is the same SSRF with one more hop. This guard resolves once,
// requires every answer to be public and returns the pinned addresses so the
// transport connects to exactly what was checked.

import { isIP } from 'node:net';
import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import { isPrivateAddress, type EgressAuthorizeResult, type EgressAuthorizeArgs } from './egress.js';

export interface PinnedAddress {
  address: string;
  family: number;
}

export interface EgressGuardDecision {
  allowed: boolean;
  via: string;
  host: string;
  port: number;
  method: string;
  pinned: readonly Readonly<PinnedAddress>[];
}

export interface EgressGuardPolicy {
  authorize(args?: EgressAuthorizeArgs): EgressAuthorizeResult;
}

export interface EgressGuardOptions {
  policy?: EgressGuardPolicy;
  resolve?: (host: string) => unknown;
}

export interface EgressGuard {
  authorize(args?: { runId?: string; url?: string; method?: string }): Promise<Readonly<EgressGuardDecision>>;
}

const normalizeAnswers = (host: string, resolved: unknown): PinnedAddress[] => {
  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new SandboxError(SANDBOX_ERRORS.EGRESS_DNS, `dns: ${host} returned nothing`, { host });
  }
  return (resolved as unknown[]).map((entry) => {
    const address = entry && typeof entry === 'object' ? (entry as Record<string, unknown>).address : null;
    const family = typeof address === 'string' ? isIP(address) : 0;
    if (family === 0) {
      throw new SandboxError(SANDBOX_ERRORS.EGRESS_DNS, `dns: ${host} returned an invalid address`, { host });
    }
    return { address: address as string, family };
  });
};

export function createEgressGuard({ policy, resolve }: EgressGuardOptions = {}): EgressGuard {
  if (!policy || typeof policy.authorize !== 'function') {
    throw new TypeError('egress guard requires an egress policy');
  }
  if (typeof resolve !== 'function') throw new TypeError('egress guard requires a resolver');

  return {
    async authorize(args = {}) {
      const decision = policy.authorize(args);
      const bare = decision.host.replace(/^\[|\]$/g, '');
      const literal = isIP(bare);
      const answers = literal === 0
        ? normalizeAnswers(bare, await resolve(bare))
        : [{ address: bare, family: literal }];
      for (const answer of answers) {
        if (isPrivateAddress(answer.address)) {
          throw new SandboxError(
            SANDBOX_ERRORS.EGRESS_PRIVATE_ADDRESS,
            `${bare} resolves to private ${answer.address}`,
            { host: bare, address: answer.address },
          );
        }
      }
      return Object.freeze({
        allowed: true,
        via: decision.via,
        host: decision.host,
        port: decision.port,
        method: decision.method,
        pinned: Object.freeze(answers.map((answer) => Object.freeze({ address: answer.address, family: answer.family }))),
      });
    },
  };
}
