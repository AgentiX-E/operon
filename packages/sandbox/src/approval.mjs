// One-time approval tokens.
//
// Redemption order is fixed:
//   1. verify signature      -> E_APPROVAL_FORGED (forged tokens learn nothing)
//   2. bind command digest   -> E_APPROVAL_MISMATCH
//   3. expiry check          -> E_APPROVAL_EXPIRED (expired tokens burn no nonce)
//   4. atomic O_EXCL claim   -> E_APPROVAL_REPLAY
// Checking expiry before the claim is what keeps expired tokens from exhausting
// nonces; verifying the signature before comparing digests avoids leaking a
// mismatch for a token the verifier never issued.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { SandboxError, SANDBOX_ERRORS } from './errors.mjs';
import { canonical } from './hash.mjs';

export function createApprovalAuthority({ secret } = {}) {
  if (typeof secret !== 'string' || secret === '') throw new TypeError('approval authority requires a secret string');
  const sign = (payload) => createHmac('sha256', secret).update(canonical(payload)).digest('hex');

  return {
    mint({ interruptId, commandDigest, expiresAtTick, nonce } = {}) {
      if (typeof interruptId !== 'string' || interruptId === '') throw new TypeError('interruptId must be a non-empty string');
      if (typeof commandDigest !== 'string' || commandDigest === '') throw new TypeError('commandDigest must be a non-empty string');
      if (!Number.isInteger(expiresAtTick) || expiresAtTick < 0) throw new TypeError('expiresAtTick must be a non-negative integer');
      if (typeof nonce !== 'string' || nonce === '') throw new TypeError('nonce must be a non-empty string');
      const payload = { interruptId, commandDigest, expiresAtTick, nonce };
      return Object.freeze({ ...payload, signature: sign(payload) });
    },

    redeem({ token, commandDigest, nowTick, claimDir } = {}) {
      if (token === null || typeof token !== 'object') {
        throw new SandboxError(SANDBOX_ERRORS.APPROVAL_FORGED, 'approval token is missing');
      }
      const expected = sign({
        interruptId: token.interruptId,
        commandDigest: token.commandDigest,
        expiresAtTick: token.expiresAtTick,
        nonce: token.nonce,
      });
      const provided = typeof token.signature === 'string' ? token.signature : '';
      const a = Buffer.from(provided, 'utf8');
      const b = Buffer.from(expected, 'utf8');
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        throw new SandboxError(SANDBOX_ERRORS.APPROVAL_FORGED, 'approval token signature does not verify');
      }
      if (token.commandDigest !== commandDigest) {
        throw new SandboxError(SANDBOX_ERRORS.APPROVAL_MISMATCH, 'approval token is bound to a different command');
      }
      if (!(nowTick < token.expiresAtTick)) {
        throw new SandboxError(SANDBOX_ERRORS.APPROVAL_EXPIRED, 'approval token has expired');
      }
      mkdirSync(claimDir, { recursive: true });
      const claimPath = join(claimDir, `${token.nonce}.claim`);
      try {
        const fd = openSync(claimPath, 'wx');
        closeSync(fd);
      } catch (err) {
        if (err.code === 'EEXIST') throw new SandboxError(SANDBOX_ERRORS.APPROVAL_REPLAY, 'approval token was already redeemed');
        throw err;
      }
      return { ok: true, interruptId: token.interruptId, nonce: token.nonce };
    },
  };
}
