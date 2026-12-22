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
import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import { canonical } from './hash.js';

export interface ApprovalToken {
  interruptId: string;
  commandDigest: string;
  expiresAtTick: number;
  nonce: string;
  signature: string;
}

export interface MintArgs {
  interruptId?: string;
  commandDigest?: string;
  expiresAtTick?: number;
  nonce?: string;
}

export interface RedeemArgs {
  token?: unknown;
  commandDigest?: string;
  nowTick?: number;
  claimDir?: string;
}

export interface RedeemReceipt {
  ok: boolean;
  interruptId: string;
  nonce: string;
}

export interface ApprovalAuthority {
  mint(args?: MintArgs): Readonly<ApprovalToken>;
  redeem(args?: RedeemArgs): RedeemReceipt;
}

export function createApprovalAuthority({ secret }: { secret?: unknown } = {}): ApprovalAuthority {
  if (typeof secret !== 'string' || secret === '') throw new TypeError('approval authority requires a secret string');
  const key = secret;
  const sign = (payload: Record<string, unknown>): string => createHmac('sha256', key).update(canonical(payload)).digest('hex');

  return {
    mint(args = {}) {
      const { interruptId, commandDigest, expiresAtTick, nonce } = args;
      if (typeof interruptId !== 'string' || interruptId === '') throw new TypeError('interruptId must be a non-empty string');
      if (typeof commandDigest !== 'string' || commandDigest === '') throw new TypeError('commandDigest must be a non-empty string');
      if (typeof expiresAtTick !== 'number' || !Number.isInteger(expiresAtTick) || expiresAtTick < 0) {
        throw new TypeError('expiresAtTick must be a non-negative integer');
      }
      if (typeof nonce !== 'string' || nonce === '') throw new TypeError('nonce must be a non-empty string');
      const payload = { interruptId, commandDigest, expiresAtTick, nonce };
      return Object.freeze({ ...payload, signature: sign(payload) });
    },

    redeem(args = {}) {
      const { token, commandDigest, nowTick, claimDir } = args;
      if (token === null || typeof token !== 'object') {
        throw new SandboxError(SANDBOX_ERRORS.APPROVAL_FORGED, 'approval token is missing');
      }
      const record = token as Record<string, unknown>;
      const expected = sign({
        interruptId: record.interruptId,
        commandDigest: record.commandDigest,
        expiresAtTick: record.expiresAtTick,
        nonce: record.nonce,
      });
      const provided = typeof record.signature === 'string' ? record.signature : '';
      const a = Buffer.from(provided, 'utf8');
      const b = Buffer.from(expected, 'utf8');
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        throw new SandboxError(SANDBOX_ERRORS.APPROVAL_FORGED, 'approval token signature does not verify');
      }
      if (record.commandDigest !== commandDigest) {
        throw new SandboxError(SANDBOX_ERRORS.APPROVAL_MISMATCH, 'approval token is bound to a different command');
      }
      if (!((nowTick as number) < (record.expiresAtTick as number))) {
        throw new SandboxError(SANDBOX_ERRORS.APPROVAL_EXPIRED, 'approval token has expired');
      }
      const dir = claimDir as string;
      mkdirSync(dir, { recursive: true });
      const claimPath = join(dir, `${record.nonce as string}.claim`);
      try {
        const fd = openSync(claimPath, 'wx');
        closeSync(fd);
      } catch (err) {
        if ((err as { code?: string }).code === 'EEXIST') {
          throw new SandboxError(SANDBOX_ERRORS.APPROVAL_REPLAY, 'approval token was already redeemed');
        }
        throw err;
      }
      return { ok: true, interruptId: record.interruptId as string, nonce: record.nonce as string };
    },
  };
}
