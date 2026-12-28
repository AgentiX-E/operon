import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createApprovalAuthority, scriptedChannel, queuedChannel, SandboxError, SANDBOX_ERRORS,
} from '../../dist/sandbox/index.js';

const isCode = (code: string) => (err: unknown): boolean => err instanceof SandboxError && err.code === code;

test('approval tokens validate inputs and mint a frozen signed token', () => {
  assert.throws(() => createApprovalAuthority({}), TypeError);
  assert.throws(() => createApprovalAuthority({ secret: '' }), TypeError);
  const authority = createApprovalAuthority({ secret: 'top-secret' });
  const token = authority.mint({ interruptId: 'i1', commandDigest: 'd1', expiresAtTick: 10, nonce: 'n1' });
  assert.equal(Object.isFrozen(token), true);
  assert.match(token.signature, /^[0-9a-f]{64}$/);
  for (const bad of [
    {},
    { interruptId: '', commandDigest: 'd', expiresAtTick: 1, nonce: 'n' },
    { interruptId: 'i', commandDigest: '', expiresAtTick: 1, nonce: 'n' },
    { interruptId: 'i', commandDigest: 'd', expiresAtTick: -1, nonce: 'n' },
    { interruptId: 'i', commandDigest: 'd', expiresAtTick: 1.5, nonce: 'n' },
    { interruptId: 'i', commandDigest: 'd', expiresAtTick: 1, nonce: '' },
  ]) {
    assert.throws(() => authority.mint(bad), TypeError, JSON.stringify(bad));
  }
});

test('redemption checks signature, command digest, expiry and claim in that order', () => {
  const authority = createApprovalAuthority({ secret: 'top-secret' });
  const dir = mkdtempSync(join(tmpdir(), 'operon-claim-'));
  try {
    const claimDir = join(dir, 'claims');
    const token = authority.mint({ interruptId: 'i1', commandDigest: 'd1', expiresAtTick: 10, nonce: 'n1' });

    // 1. Forged tokens fail before anything else.
    assert.throws(() => authority.redeem({ token: null, commandDigest: 'd1', nowTick: 0, claimDir }), isCode(SANDBOX_ERRORS.APPROVAL_FORGED));
    assert.throws(() => authority.redeem({ token: { ...token, signature: undefined }, commandDigest: 'd1', nowTick: 0, claimDir }), isCode(SANDBOX_ERRORS.APPROVAL_FORGED));
    assert.throws(() => authority.redeem({ token: { ...token, signature: 'deadbeef' }, commandDigest: 'd1', nowTick: 0, claimDir }), isCode(SANDBOX_ERRORS.APPROVAL_FORGED));
    assert.throws(() => authority.redeem({ token: { ...token, expiresAtTick: 999 }, commandDigest: 'd1', nowTick: 0, claimDir }), isCode(SANDBOX_ERRORS.APPROVAL_FORGED));

    // 2. A valid token for another command is a mismatch and consumes nothing.
    assert.throws(() => authority.redeem({ token, commandDigest: 'different', nowTick: 0, claimDir }), isCode(SANDBOX_ERRORS.APPROVAL_MISMATCH));
    assert.equal(existsSync(join(claimDir, 'n1.claim')), false);

    // 3. Expired tokens burn no nonce.
    const expired = authority.mint({ interruptId: 'i2', commandDigest: 'd2', expiresAtTick: 5, nonce: 'shared' });
    assert.throws(() => authority.redeem({ token: expired, commandDigest: 'd2', nowTick: 5, claimDir }), isCode(SANDBOX_ERRORS.APPROVAL_EXPIRED));
    assert.equal(existsSync(join(claimDir, 'shared.claim')), false);
    const fresh = authority.mint({ interruptId: 'i2', commandDigest: 'd2', expiresAtTick: 50, nonce: 'shared' });

    // 4. Claim is atomic and one-shot.
    const redeemed = authority.redeem({ token: fresh, commandDigest: 'd2', nowTick: 49, claimDir });
    assert.deepEqual(redeemed, { ok: true, interruptId: 'i2', nonce: 'shared' });
    assert.equal(existsSync(join(claimDir, 'shared.claim')), true);
    assert.throws(() => authority.redeem({ token: fresh, commandDigest: 'd2', nowTick: 49, claimDir }), isCode(SANDBOX_ERRORS.APPROVAL_REPLAY));

    // A different secret signs different signatures.
    const other = createApprovalAuthority({ secret: 'other-secret' });
    const otherToken = other.mint({ interruptId: 'i1', commandDigest: 'd1', expiresAtTick: 10, nonce: 'n9' });
    assert.throws(() => authority.redeem({ token: otherToken, commandDigest: 'd1', nowTick: 0, claimDir }), isCode(SANDBOX_ERRORS.APPROVAL_FORGED));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scripted channel consumes answers once and refuses to over-ask', () => {
  const channel = scriptedChannel(['allow-once', 'deny']);
  assert.equal(channel.remaining(), 2);
  assert.equal(channel.ask(), 'allow-once');
  assert.equal(channel.remaining(), 1);
  assert.equal(channel.ask(), 'deny');
  assert.throws(() => channel.ask(), isCode(SANDBOX_ERRORS.HITL_EXHAUSTED));
});

test('queued channel really waits, resolves answers, times out and closes', async () => {
  const live = queuedChannel();
  const answerPromise = live.ask();
  assert.deepEqual(live.pending(), ['hitl-1']);
  assert.equal(live.answer('missing', 'x'), false);
  assert.equal(live.answer('hitl-1', { decision: 'allow-once' }), true);
  assert.deepEqual(await answerPromise, { decision: 'allow-once' });
  assert.deepEqual(live.pending(), []);
  assert.equal(live.answer('hitl-1', 'again'), false);

  const timeout = queuedChannel({ timeoutMs: 10 });
  await assert.rejects(timeout.ask(), isCode(SANDBOX_ERRORS.HITL_TIMEOUT));
  assert.deepEqual(timeout.pending(), []);

  const withTimer = queuedChannel({ timeoutMs: 5000 });
  const withoutTimer = queuedChannel();
  const p1 = withTimer.ask();
  const p2 = withoutTimer.ask();
  withTimer.close();
  withoutTimer.close();
  await assert.rejects(p1, isCode(SANDBOX_ERRORS.HITL_CLOSED));
  await assert.rejects(p2, isCode(SANDBOX_ERRORS.HITL_CLOSED));
  assert.deepEqual(withTimer.pending(), []);
});

test('unexpected claim path failure surfaces the raw filesystem error', () => {
  const authority = createApprovalAuthority({ secret: 'top-secret' });
  const dir = mkdtempSync(join(tmpdir(), 'operon-claim-'));
  try {
    // A nonce whose claim filename exceeds NAME_MAX fails with ENAMETOOLONG,
    // which must surface untouched rather than masquerade as a replay.
    const token = authority.mint({ interruptId: 'i1', commandDigest: 'd1', expiresAtTick: 10, nonce: 'x'.repeat(300) });
    assert.throws(
      () => authority.redeem({ token, commandDigest: 'd1', nowTick: 0, claimDir: dir }),
      (err) => !(err instanceof SandboxError) && (err as { code?: string }).code === 'ENAMETOOLONG',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('queued channel answers clear a live timeout timer', async () => {
  const timed = queuedChannel({ timeoutMs: 60_000 });
  const pending = timed.ask();
  assert.deepEqual(timed.pending(), ['hitl-1']);
  assert.equal(timed.answer('hitl-1', { decision: 'allow-until' }), true);
  assert.deepEqual(await pending, { decision: 'allow-until' });
  assert.deepEqual(timed.pending(), []);
});
