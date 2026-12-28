import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createApprovalAuthority, createEgressPolicy, createMemoryWhitelistStore, createProviderRegistry,
  createSandboxGateway, createSandboxPortGroup, SandboxError, SANDBOX_ERRORS,
} from '../../dist/sandbox/index.js';

interface FixtureOptions {
  readonly materialize?: ((digest: string) => unknown) | undefined;
  readonly artifacts?: { get(digest: string): unknown } | undefined;
  readonly egress?: { authorize(args?: unknown): unknown } | undefined;
  readonly approvals?: ReturnType<typeof createApprovalAuthority> | undefined;
  readonly claimDir?: string | undefined;
  readonly auditLimit?: number;
  readonly noOptional?: boolean;
}

function build(options: FixtureOptions = {}) {
  let calls = 0;
  const registry = createProviderRegistry();
  registry.register('p', {
    run: async () => {
      calls += 1;
      return {
        exitCode: 0, stdout: 'ok', stderr: '', artifacts: [{ path: 'a', digest: 'd1' }],
        attestation: 'att', sbomDigest: 'sbom',
      };
    },
  });
  registry.freeze();
  const gateway = createSandboxGateway({ registry, providerId: 'p', declaredTier: 'J+D', available: ['J+D'] });
  const store = new Map<string, unknown>([['d1', { bytes: 'AAA' }], ['dnull', null]]);
  const egressArgs: unknown[] = [];
  const optional = options.noOptional
    ? {}
    : {
      materialize: options.materialize ?? ((digest: string) => ({ digest, files: [`pkg/${digest}`] })),
      artifacts: options.artifacts ?? { get: (digest: string) => store.get(digest) },
      egress: options.egress ?? { authorize: (args: unknown) => { egressArgs.push(args); return { allowed: true }; } },
      approvals: options.approvals,
      claimDir: options.claimDir,
      ...(options.auditLimit === undefined ? {} : { auditLimit: options.auditLimit }),
    };
  const group = createSandboxPortGroup({ gateway, registry, ...optional });
  return { group, calls: () => calls, egressArgs };
}

const refusal = (code: string) => (error: unknown) => error instanceof SandboxError && error.code === code;

test('port group validates the optional host ports and the audit limit', () => {
  const approvals = createApprovalAuthority({ secret: 'secret' });
  assert.throws(() => createSandboxPortGroup({
    gateway: { run: async () => ({}) } as never, materialize: 'nope' as never,
  }), TypeError);
  assert.throws(() => createSandboxPortGroup({
    gateway: { run: async () => ({}) } as never, artifacts: {} as never,
  }), TypeError);
  assert.throws(() => createSandboxPortGroup({
    gateway: { run: async () => ({}) } as never, egress: {} as never,
  }), TypeError);
  assert.throws(() => createSandboxPortGroup({
    gateway: { run: async () => ({}) } as never, approvals: {} as never, claimDir: '/tmp/x',
  }), TypeError);
  assert.throws(() => createSandboxPortGroup({
    gateway: { run: async () => ({}) } as never, approvals,
  }), TypeError);
  assert.throws(() => createSandboxPortGroup({
    gateway: { run: async () => ({}) } as never, claimDir: '/tmp/x',
  }), TypeError);
  assert.throws(() => createSandboxPortGroup({
    gateway: { run: async () => ({}) } as never, approvals, claimDir: '   ',
  }), TypeError);
  assert.throws(() => createSandboxPortGroup({
    gateway: { run: async () => ({}) } as never, approvals, claimDir: 7 as never,
  }), TypeError);
  for (const auditLimit of [0, 5000, 1.5]) {
    assert.throws(() => createSandboxPortGroup({
      gateway: { run: async () => ({}) } as never, auditLimit,
    }), TypeError);
  }
  assert.throws(() => createSandboxPortGroup({
    gateway: { run: async () => ({}) } as never, auditLimit: 'x' as never,
  }), TypeError);
});

test('run records the committed result for runStatus and replay without re-execution', async () => {
  const fixture = build();
  const result = await fixture.group.run({ body: { opId: 'op-1', command: ['echo', 'hi'] } });
  assert.equal(result.exitCode, 0);
  assert.equal(fixture.calls(), 1);

  const status = fixture.group.runStatus({ params: { opId: 'op-1' } });
  assert.deepEqual(status, { opId: 'op-1', state: 'completed', result });

  const replayed = fixture.group.replay({ body: { opId: 'op-1' } });
  assert.deepEqual(replayed, { opId: 'op-1', replayed: true, state: 'completed', result });
  assert.equal(fixture.calls(), 1, 'replay never re-executes the provider');

  assert.throws(() => fixture.group.runStatus({}), refusal(SANDBOX_ERRORS.REQUEST_INVALID));
  assert.throws(() => fixture.group.runStatus({ params: {} }), refusal(SANDBOX_ERRORS.REQUEST_INVALID));
  assert.throws(() => fixture.group.runStatus({ params: { opId: '' } }), refusal(SANDBOX_ERRORS.REQUEST_INVALID));
  assert.throws(() => fixture.group.runStatus({ params: { opId: 'op-x' } }), refusal(SANDBOX_ERRORS.RUN_UNKNOWN));

  assert.throws(() => fixture.group.replay({}), refusal(SANDBOX_ERRORS.REQUEST_INVALID));
  assert.throws(() => fixture.group.replay({ body: [] }), refusal(SANDBOX_ERRORS.REQUEST_INVALID));
  assert.throws(() => fixture.group.replay({ body: {} }), refusal(SANDBOX_ERRORS.REQUEST_INVALID));
  assert.throws(() => fixture.group.replay({ body: { opId: '' } }), refusal(SANDBOX_ERRORS.REQUEST_INVALID));
  assert.throws(() => fixture.group.replay({ body: { opId: 7 } }), refusal(SANDBOX_ERRORS.REQUEST_INVALID));
  assert.throws(() => fixture.group.replay({ body: { opId: 'op-1', extra: 1 } }), refusal(SANDBOX_ERRORS.REQUEST_INVALID));
  assert.throws(() => fixture.group.replay({ body: { opId: 'op-x' } }), refusal(SANDBOX_ERRORS.RUN_UNKNOWN));
});

test('hostedRun admits only host-runtime commands with no network', async () => {
  const fixture = build();
  const hosted = await fixture.group.hostedRun({ body: { opId: 'op-h', command: ['echo', 'host'] } });
  assert.equal(hosted.exitCode, 0);
  assert.equal(fixture.group.runStatus({ params: { opId: 'op-h' } }).state, 'completed');

  await assert.rejects(
    fixture.group.hostedRun({ body: { opId: 'op-h2', command: ['x'], runtime: 'bwrap' } }),
    refusal(SANDBOX_ERRORS.HOSTED_FORBIDDEN),
  );
  await assert.rejects(
    fixture.group.hostedRun({ body: { opId: 'op-h3', command: ['x'], network: 'egress' } }),
    refusal(SANDBOX_ERRORS.HOSTED_FORBIDDEN),
  );
  await assert.rejects(
    fixture.group.hostedRun({ body: { opId: 'op-h4', command: [] } }),
    refusal(SANDBOX_ERRORS.REQUEST_INVALID),
  );
});

test('materialize, artifact and egress check answer from the injected ports', async () => {
  const fixture = build();
  assert.deepEqual(fixture.group.materialize({ body: { digest: 'sha256:abc' } }), {
    materialized: true, digest: 'sha256:abc', result: { digest: 'sha256:abc', files: ['pkg/sha256:abc'] },
  });
  assert.deepEqual(fixture.group.artifact({ params: { digest: 'd1' } }), { digest: 'd1', artifact: { bytes: 'AAA' } });
  assert.throws(() => fixture.group.artifact({ params: { digest: 'dnull' } }), refusal(SANDBOX_ERRORS.ARTIFACT_UNKNOWN));
  assert.throws(() => fixture.group.artifact({ params: { digest: 'missing' } }), refusal(SANDBOX_ERRORS.ARTIFACT_UNKNOWN));
  assert.throws(() => fixture.group.artifact({ params: {} }), refusal(SANDBOX_ERRORS.REQUEST_INVALID));

  assert.deepEqual(fixture.group.egressCheck({ body: { runId: 'r1', url: 'https://example.com' } }), {
    decision: { allowed: true },
  });
  assert.deepEqual(fixture.group.egressCheck({
    body: { runId: 'r1', url: 'https://example.com', method: 'POST', tenant: 't1' },
  }), { decision: { allowed: true } });
  assert.deepEqual(fixture.egressArgs, [
    { runId: 'r1', url: 'https://example.com' },
    { runId: 'r1', url: 'https://example.com', method: 'POST', tenant: 't1' },
  ]);

  for (const body of [null, [], {}, { runId: '', url: 'https://example.com' }, { runId: 'r', url: '' },
    { runId: 'r', url: 'https://example.com', extra: 1 }]) {
    assert.throws(() => fixture.group.egressCheck({ body }), refusal(SANDBOX_ERRORS.REQUEST_INVALID));
  }
  for (const body of [null, [], {}, { digest: '' }, { digest: 7 }, { digest: 'd', extra: 1 }]) {
    assert.throws(() => fixture.group.materialize({ body }), refusal(SANDBOX_ERRORS.REQUEST_INVALID));
  }

  const undefinedResult = build({ materialize: () => undefined });
  assert.deepEqual(undefinedResult.group.materialize({ body: { digest: 'd' } }), {
    materialized: true, digest: 'd', result: null,
  });
});

test('unwired optional ports keep their named codes', () => {
  const fixture = build({ noOptional: true });
  assert.throws(() => fixture.group.materialize({ body: { digest: 'd' } }),
    refusal(SANDBOX_ERRORS.MATERIALIZER_UNWIRED));
  assert.throws(() => fixture.group.artifact({ params: { digest: 'd' } }),
    refusal(SANDBOX_ERRORS.ARTIFACT_STORE_UNWIRED));
  assert.throws(() => fixture.group.egressCheck({ body: { runId: 'r', url: 'https://example.com' } }),
    refusal(SANDBOX_ERRORS.EGRESS_UNWIRED));
  assert.throws(() => fixture.group.approve({ params: { interruptId: 'i' }, body: {} }),
    refusal(SANDBOX_ERRORS.APPROVAL_UNWIRED));
});

test('egress check through a real policy keeps the policy refusal codes', () => {
  const policy = createEgressPolicy({ store: createMemoryWhitelistStore() });
  const fixture = build({ egress: policy });
  assert.throws(() => fixture.group.egressCheck({ body: { runId: 'r', url: 'http://127.0.0.1/x' } }),
    refusal(SANDBOX_ERRORS.EGRESS_PRIVATE_ADDRESS));
  assert.throws(() => fixture.group.egressCheck({ body: { runId: 'r', url: 'https://example.com/x' } }),
    refusal(SANDBOX_ERRORS.EGRESS_ASK_UNAVAILABLE));
});

test('approve redeems a one-time token for the addressed interrupt', () => {
  const approvals = createApprovalAuthority({ secret: 'secret' });
  const claimDir = mkdtempSync(join(tmpdir(), 'operon-sandbox-claims-'));
  const fixture = build({ approvals, claimDir });
  const mint = (interruptId: string, nonce: string) => approvals.mint({
    interruptId, commandDigest: 'cmd', expiresAtTick: 5, nonce,
  });
  const token = mint('int-1', 'n1');
  const receipt = fixture.group.approve({ params: { interruptId: 'int-1' }, body: { token, commandDigest: 'cmd', nowTick: 1 } });
  assert.deepEqual(receipt, { ok: true, interruptId: 'int-1', nonce: 'n1' });
  assert.throws(() => fixture.group.approve({
    params: { interruptId: 'int-1' }, body: { token, commandDigest: 'cmd', nowTick: 1 },
  }), refusal(SANDBOX_ERRORS.APPROVAL_REPLAY));

  const other = mint('int-2', 'n2');
  assert.throws(() => fixture.group.approve({
    params: { interruptId: 'int-1' }, body: { token: other, commandDigest: 'cmd', nowTick: 1 },
  }), refusal(SANDBOX_ERRORS.APPROVAL_MISMATCH));
  const wrongCommand = mint('int-3', 'n3');
  assert.throws(() => fixture.group.approve({
    params: { interruptId: 'int-3' }, body: { token: wrongCommand, commandDigest: 'other', nowTick: 1 },
  }), refusal(SANDBOX_ERRORS.APPROVAL_MISMATCH));
  const expired = mint('int-4', 'n4');
  assert.throws(() => fixture.group.approve({
    params: { interruptId: 'int-4' }, body: { token: expired, commandDigest: 'cmd', nowTick: 9 },
  }), refusal(SANDBOX_ERRORS.APPROVAL_EXPIRED));
  const forged = { ...mint('int-5', 'n5'), signature: '00' };
  assert.throws(() => fixture.group.approve({
    params: { interruptId: 'int-5' }, body: { token: forged, commandDigest: 'cmd', nowTick: 1 },
  }), refusal(SANDBOX_ERRORS.APPROVAL_FORGED));

  assert.throws(() => fixture.group.approve({ params: {}, body: { token, commandDigest: 'cmd', nowTick: 1 } }),
    refusal(SANDBOX_ERRORS.REQUEST_INVALID));
  for (const body of [null, [], {}, { token: 'x', commandDigest: 'cmd', nowTick: 1 },
    { token, commandDigest: '', nowTick: 1 }, { token, commandDigest: 'cmd', nowTick: '1' },
    { token, commandDigest: 'cmd', nowTick: 1.5 }, { token, commandDigest: 'cmd', nowTick: -1 },
    { token, commandDigest: 'cmd', nowTick: 1, extra: 1 }]) {
    assert.throws(() => fixture.group.approve({ params: { interruptId: 'int-1' }, body }),
      refusal(SANDBOX_ERRORS.REQUEST_INVALID));
  }
});

test('audit projects the append-only chain, supports since and serves SSE frames', async () => {
  const empty = build();
  assert.deepEqual(empty.group.audit({}), { head: 0, entries: [] });
  assert.deepEqual(empty.group.stream({}), { sse: [] });

  const fixture = build();
  await fixture.group.run({ body: { opId: 'op-1', command: ['a'] } });
  await fixture.group.run({ body: { opId: 'op-2', command: ['b'] } });
  const all = fixture.group.audit({});
  assert.equal(all.head, 2);
  const entries = all.entries as Array<Record<string, unknown>>;
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.op, 'sandbox.run');
  assert.equal(entries[0]!.opId, 'op-1');
  assert.match(entries[0]!.digest as string, /^[0-9a-f]{64}$/);

  assert.deepEqual(fixture.group.audit({ query: {} }), all);
  const after = fixture.group.audit({ query: { since: '1' } }).entries as Array<Record<string, unknown>>;
  assert.deepEqual(after.map((entry) => entry.seq), [2]);
  assert.throws(() => fixture.group.audit({ query: { since: 'abc' } }), refusal(SANDBOX_ERRORS.REQUEST_INVALID));
  assert.throws(() => fixture.group.audit({ query: { since: '-1' } }), refusal(SANDBOX_ERRORS.REQUEST_INVALID));

  const stream = fixture.group.stream({});
  const frames = stream.sse as Array<Record<string, unknown>>;
  assert.deepEqual(frames.map((frame) => frame.seq), [1, 2]);
  assert.equal(frames[0]!.type, 'sandbox.audit');
  assert.deepEqual(frames[1]!.data, { seq: 2, op: 'sandbox.run', opId: 'op-2', digest: entries[1]!.digest, head: 2 });
});

test('the audit ring and the run ledger stay bounded', async () => {
  const fixture = build({ auditLimit: 2 });
  await fixture.group.run({ body: { opId: 'op-1', command: ['a'] } });
  await fixture.group.run({ body: { opId: 'op-2', command: ['b'] } });
  await fixture.group.run({ body: { opId: 'op-3', command: ['c'] } });
  const audit = fixture.group.audit({});
  assert.equal(audit.head, 3);
  assert.deepEqual((audit.entries as Array<Record<string, unknown>>).map((entry) => entry.seq), [2, 3]);
  // Replays append to the same ring and evict the oldest entry.
  fixture.group.replay({ body: { opId: 'op-3' } });
  const afterReplay = fixture.group.audit({});
  assert.equal(afterReplay.head, 4);
  assert.deepEqual(
    (afterReplay.entries as Array<Record<string, unknown>>).map((entry) => entry.seq), [3, 4],
  );

  let calls = 0;
  const registry = createProviderRegistry();
  registry.register('p', { run: async () => { calls += 1; return { exitCode: 0 }; } });
  registry.freeze();
  const gateway = createSandboxGateway({ registry, providerId: 'p', declaredTier: 'J+D', available: ['J+D'] });
  const group = createSandboxPortGroup({ gateway, auditLimit: 1 });
  for (let index = 0; index < 1025; index += 1) {
    await group.run({ body: { opId: `op-${index}`, command: ['x'] } });
  }
  assert.equal(calls, 1025);
  assert.throws(() => group.runStatus({ params: { opId: 'op-0' } }), refusal(SANDBOX_ERRORS.RUN_UNKNOWN));
  assert.equal(group.runStatus({ params: { opId: 'op-1024' } }).opId, 'op-1024');
});
