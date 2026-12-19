// DNS guard: pin resolved addresses and refuse any private one.
//
// The egress policy refuses a private *name*; a public name that resolves to a
// private address is the same SSRF with one more hop. This guard resolves once,
// requires every answer to be public and returns the pinned addresses so the
// transport connects to exactly what was checked.

import { isIP } from 'node:net';
import { SandboxError, SANDBOX_ERRORS } from './errors.mjs';
import { isPrivateAddress } from './egress.mjs';

const normalizeAnswers = (host, resolved) => {
  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new SandboxError(SANDBOX_ERRORS.EGRESS_DNS, `dns: ${host} returned nothing`, { host });
  }
  return resolved.map((entry) => {
    const address = entry && typeof entry === 'object' ? entry.address : null;
    const family = typeof address === 'string' ? isIP(address) : 0;
    if (family === 0) {
      throw new SandboxError(SANDBOX_ERRORS.EGRESS_DNS, `dns: ${host} returned an invalid address`, { host });
    }
    return { address, family };
  });
};

export function createEgressGuard({ policy, resolve } = {}) {
  if (!policy || typeof policy.authorize !== 'function') {
    throw new TypeError('egress guard requires an egress policy');
  }
  if (typeof resolve !== 'function') throw new TypeError('egress guard requires a resolver');

  return {
    async authorize({ runId, url, method = 'GET' } = {}) {
      const decision = policy.authorize({ runId, url, method });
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
