import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import {
  SandboxError, SANDBOX_ERRORS, hash,
  generatePermitKeyPair, createPermitSigner, createPermitHolderProofSigner,
  PERMIT_BUDGET_SCHEMA_VERSION, validatePermitBudgetState,
  createMemoryPermitBudgetStore, createFilePermitBudgetStore, createPermitBudgetGate,
  createEgressPolicy, createMemoryWhitelistStore,
  PERMIT_ERRORS, SPEND_LEDGER_SCHEMA_VERSION, PERMIT_LEDGER_SCHEMA_VERSION,
} from '../../dist/sandbox/index.js';
import type {
  PermitReceipt, PermitBudgetState, PermitBudgetGate, PermitBudgetChargeInput,
} from '../../dist/sandbox/index.js';

const isCode = (code: string) => (error: unknown): boolean => error instanceof SandboxError && error.code === code;
const BAD = PERMIT_ERRORS.MALFORMED;
const MISMATCH = PERMIT_ERRORS.MISMATCH;
const REPLAY = PERMIT_ERRORS.REPLAY;
const BUDGET = PERMIT_ERRORS.BUDGET;
const T0 = Date.parse('2026-12-27T00:00:00.000Z');
const T_HOUR = '2026-12-27T01:00:00.000Z';
const DIGEST = `sha256:${'a'.repeat(64)}`;

const authorityKeys = generatePermitKeyPair();
const holderKeys = generatePermitKeyPair();

function issueReceipt(overrides: Record<string, unknown> = {}): PermitReceipt {
  return createPermitSigner({
    keyId: 'root-authority', privateKey: authorityKeys.privateKey, now: () => T0,
  }).issue({
    id: 'pr_budget_root', holder: 'budget-holder', host: 'api.example.test',
    methods: ['POST', 'GET'], argumentDigest: DIGEST, expiresAt: T_HOUR, ...overrides,
  } as never);
}

function demandOf(overrides: Record<string, unknown> = {}) {
  return {
    host: 'api.example.test', port: 443, method: 'POST', argumentDigest: DIGEST, ...overrides,
  };
}

function emptyBudgetState(): PermitBudgetState {
  return {
    schemaVersion: PERMIT_BUDGET_SCHEMA_VERSION,
    permits: { schemaVersion: PERMIT_LEDGER_SCHEMA_VERSION, uses: {}, tombstones: {} } as never,
    spend: { schemaVersion: SPEND_LEDGER_SCHEMA_VERSION, capabilities: {}, operations: {} } as never,
  };
}

function makeGate(overrides: Record<string, unknown> = {}): PermitBudgetGate {
  return createPermitBudgetGate({
    trustedKeys: { 'root-authority': authorityKeys.publicKey },
    now: () => T0,
    ...overrides,
  } as never);
}

test('permit budget state validates both ledgers and persists through memory and file stores', () => {
  assert.equal(PERMIT_BUDGET_SCHEMA_VERSION, 1);
  const empty = emptyBudgetState();
  assert.deepEqual(validatePermitBudgetState(empty), empty);

  for (const bad of [
    null, [], 'x', { ...empty, schemaVersion: 2 },
    { ...empty, permits: null }, { ...empty, spend: null },
    { ...empty, permits: { schemaVersion: 1, uses: { '7bad': 1 }, tombstones: {} } },
    { ...empty, spend: { schemaVersion: SPEND_LEDGER_SCHEMA_VERSION, capabilities: { '7bad': {} }, operations: {} } },
  ]) {
    assert.throws(() => validatePermitBudgetState(bad), isCode(BAD), JSON.stringify(bad));
    assert.throws(() => createMemoryPermitBudgetStore(bad), isCode(BAD));
  }

  const store = createMemoryPermitBudgetStore();
  const read = store.read();
  read.permits.uses.changed = 1;
  assert.deepEqual(store.read().permits.uses, {});
  const updated = store.update((state) => ({
    ...state,
    permits: { ...state.permits, uses: { pr_a: 1 } },
  }));
  assert.deepEqual(updated.permits.uses, { pr_a: 1 });
  updated.permits.uses.pr_a = 9;
  assert.deepEqual(store.read().permits.uses, { pr_a: 1 });
  assert.throws(() => store.update((state) => ({ ...state, schemaVersion: 9 }) as never), isCode(BAD));
  assert.deepEqual(createMemoryPermitBudgetStore(empty).read(), empty);

  const dir = mkdtempSync(join(tmpdir(), 'operon-permit-budget-'));
  try {
    for (const bad of [
      null, [], {}, { path: '' }, { path: 'x', lockFile: '' }, { path: 'x', lockStaleMs: 0 },
      { path: 'x', lockTimeoutMs: -1 }, { path: 'x', now: 5 },
    ]) {
      assert.throws(() => createFilePermitBudgetStore(bad as never), isCode(BAD), JSON.stringify(bad));
    }
    const path = join(dir, 'budget.json');
    const fileStore = createFilePermitBudgetStore({ path });
    assert.deepEqual(fileStore.read(), empty);
    fileStore.update((state) => ({ ...state, permits: { ...state.permits, uses: { pr_file: 2 } } }));
    assert.deepEqual(createFilePermitBudgetStore({ path }).read().permits.uses, { pr_file: 2 });
    assert.deepEqual(readdirSync(dir), ['budget.json']);

    writeFileSync(path, '{broken');
    assert.throws(() => fileStore.read(), isCode(BAD));
    writeFileSync(path, JSON.stringify({ schemaVersion: 1 }));
    assert.throws(() => fileStore.read(), isCode(BAD));
    writeFileSync(path, JSON.stringify({ ...empty, spend: { schemaVersion: SPEND_LEDGER_SCHEMA_VERSION } }));
    assert.throws(() => fileStore.read(), isCode(BAD));

    const badClock = createFilePermitBudgetStore({ path: join(dir, 'clock.json'), now: () => Number.NaN });
    assert.throws(() => badClock.update((state) => state), isCode(BAD));
    assert.equal(existsSync(join(dir, 'clock.json.lock')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('permit budget gate validates options and joins verification with reservation', () => {
  assert.throws(() => createPermitBudgetGate(null as never), isCode(BAD));
  assert.throws(() => createPermitBudgetGate({} as never), isCode(BAD));
  assert.throws(() => makeGate({ store: null }), isCode(BAD));
  assert.throws(() => makeGate({ store: {} }), isCode(BAD));
  assert.throws(() => makeGate({ trustedKeys: {} }), isCode(BAD));
  assert.throws(() => makeGate({ now: 5 }), isCode(BAD));
  assert.throws(() => makeGate({ maxEntries: 0 }), isCode(BAD));
  assert.throws(() => makeGate({ maxCapabilities: 0 }), isCode(BAD));
  assert.throws(() => makeGate({ maxOperations: 0 }), isCode(BAD));
  assert.throws(() => makeGate({ holderKeys: null }), isCode(BAD));
  assert.throws(() => makeGate({ requireHolderProof: true }), isCode(BAD));
  assert.throws(() => makeGate({ proofMaxAgeMs: 0 }), isCode(BAD));
  assert.throws(() => makeGate({ maxDepth: -1 }), isCode(BAD));

  const gate = makeGate({ maxEntries: 16, maxCapabilities: 4, maxOperations: 16 });
  const before = gate.digest();
  const cap = gate.registerCapability({ capabilityId: 'cap_api', total: 10 });
  assert.equal(cap.total, 10);
  assert.equal(cap.revocationMode, 'direct');
  assert.notEqual(gate.digest(), before);
  assert.equal(gate.registerCapability({ capabilityId: 'cap_child', total: 3, parentId: 'cap_api' }).parentId, 'cap_api');
  assert.throws(() => gate.registerCapability({ capabilityId: 'cap_api', total: 11 }), isCode(MISMATCH));

  const receipt = issueReceipt({ id: 'pr_gate_one', operationKey: 'op_fixed', maxUses: 2 });
  const charged = gate.charge({
    chain: receipt,
    demand: demandOf({ operationKey: 'op_fixed' }),
    capabilityId: 'cap_api',
    amount: 4,
  });
  assert.equal(Object.isFrozen(charged), true);
  assert.equal(Object.isFrozen(charged.permit), true);
  assert.deepEqual({ ...charged.permit, tombstonedIds: [...charged.permit.tombstonedIds] }, {
    leafId: 'pr_gate_one', issuer: 'root-authority', expiresAt: T_HOUR,
    revocationMode: 'direct', operationKey: 'op_fixed', remaining: 1, tombstonedIds: [],
  });
  assert.equal(charged.reservation.capabilityId, 'cap_api');
  assert.equal(charged.reservation.remaining, 3);
  assert.equal(gate.capability('cap_api')?.reserved, 4);
  assert.equal(gate.capability('cap_api')?.remaining, 3);
  assert.equal(gate.capability('cap_missing'), null);
  assert.equal(gate.operation('cap_api', 'op_fixed')?.state, 'reserved');
  assert.equal(gate.operation('cap_api', 'op_missing'), null);
  assert.throws(() => gate.capability('7bad'), isCode(BAD));
  assert.throws(() => gate.operation('cap_api', 'bad key'), isCode(BAD));

  const committed = gate.commit({
    capabilityId: 'cap_api', operationKey: 'op_fixed', token: charged.reservation.token, outcome: 'executed',
  });
  assert.equal(committed.state, 'executed');
  assert.equal(gate.capability('cap_api')?.consumed, 4);
  assert.equal(gate.capability('cap_api')?.remaining, 3);
  assert.equal(gate.reconcile({
    capabilityId: 'cap_api', operationKey: 'op_fixed', outcome: 'executed',
  }).state, 'executed');

  // The bound operation key is a single spend: the second charge replays.
  assert.throws(() => gate.charge({
    chain: receipt,
    demand: demandOf({ operationKey: 'op_fixed' }),
    capabilityId: 'cap_api',
    amount: 2,
  }), isCode(REPLAY));
  assert.equal(gate.capability('cap_api')?.reserved, 0);

  const multi = issueReceipt({ id: 'pr_gate_multi', maxUses: 2 });
  const second = gate.charge({
    chain: multi, demand: demandOf({ operationKey: 'op_m1' }), capabilityId: 'cap_api', amount: 1,
  });
  assert.equal(second.permit.remaining, 1);
  assert.deepEqual([...second.permit.tombstonedIds], []);
  const third = gate.charge({
    chain: multi, demand: demandOf({ operationKey: 'op_m2' }), capabilityId: 'cap_api', amount: 1,
  });
  assert.equal(third.permit.remaining, 0);
  assert.deepEqual([...third.permit.tombstonedIds], ['pr_gate_multi']);
  assert.equal(third.permit.operationKey, 'op_m2');
  assert.equal(gate.isPermitTombstoned('pr_gate_multi'), true);
  assert.equal(gate.isPermitTombstoned('pr_gate_one'), false);
  assert.throws(() => gate.charge({
    chain: multi, demand: demandOf({ operationKey: 'op_m3' }), capabilityId: 'cap_api', amount: 1,
  }), isCode(REPLAY));
  assert.equal(gate.capability('cap_api')?.reserved, 2);

  assert.equal(gate.revokeCapability({ capabilityId: 'cap_child', mode: 'direct' }).revoked, 'direct');
  assert.throws(() => gate.revokeCapability({ capabilityId: 'cap_child', mode: 'cascade' }), isCode(MISMATCH));
});

test('permit budget charge binds revocation mode and operation key and rolls back failures atomically', () => {
  const gate = makeGate();
  gate.registerCapability({ capabilityId: 'cap_direct', total: 12 });
  gate.registerCapability({ capabilityId: 'cap_cascade', total: 12, revocationMode: 'cascade' });
  const cascadeReceipt = issueReceipt({ id: 'pr_cascade', revocationMode: 'cascade', maxUses: 3 });
  const charge = (overrides: Record<string, unknown> = {}) => gate.charge({
    chain: cascadeReceipt,
    demand: demandOf(),
    capabilityId: 'cap_cascade',
    amount: 4,
    ...overrides,
  } as PermitBudgetChargeInput);

  assert.throws(() => gate.charge(null as never), isCode(BAD));
  assert.throws(() => charge({ demand: null }), isCode(BAD));
  assert.throws(() => charge({ capabilityId: 'cap_missing' }), isCode(MISMATCH));
  assert.throws(() => charge({ capabilityId: 'cap_direct' }), isCode(MISMATCH));
  assert.throws(() => charge({ capabilityId: 5 }), isCode(BAD));
  assert.throws(() => charge({ amount: 0 }), isCode(BAD));
  assert.throws(() => charge({ demand: demandOf({ argumentDigest: `sha256:${'b'.repeat(64)}` }) }),
    isCode(MISMATCH));
  assert.throws(() => charge({ chain: { ...cascadeReceipt, signature: 'bad+sig' } }), isCode(BAD));
  // Failed charges must not consume the permit or reserve budget.
  assert.equal(gate.capability('cap_cascade')?.reserved, 0);
  assert.equal(gate.capability('cap_cascade')?.consumed, 0);

  const first = charge();
  assert.equal(first.permit.operationKey, 'pr_cascade');
  assert.equal(first.permit.remaining, 2);
  assert.equal(first.reservation.remaining, 8);
  assert.equal(gate.operation('cap_cascade', 'pr_cascade')?.state, 'reserved');
});

test('permit budget exhaustion rolls back permit consumption and holder proofs forward', () => {
  const gate = makeGate();
  gate.registerCapability({ capabilityId: 'cap_cascade', total: 5, revocationMode: 'cascade' });
  const receipt = issueReceipt({ id: 'pr_rollback', revocationMode: 'cascade', maxUses: 3 });
  assert.throws(() => gate.charge({
    chain: receipt, demand: demandOf(), capabilityId: 'cap_cascade', amount: 6,
  }), isCode(BUDGET));
  assert.equal(gate.capability('cap_cascade')?.reserved, 0);
  const ok = gate.charge({
    chain: receipt, demand: demandOf(), capabilityId: 'cap_cascade', amount: 5,
  });
  assert.equal(ok.permit.remaining, 2);
  assert.equal(ok.reservation.remaining, 0);
  assert.equal(gate.operation('cap_cascade', 'pr_rollback')?.amount, 5);
  assert.throws(() => gate.charge({
    chain: receipt, demand: demandOf(), capabilityId: 'cap_cascade', amount: 1,
  }), isCode(REPLAY));

  const proofSigner = createPermitHolderProofSigner({
    keyId: 'budget-holder', privateKey: holderKeys.privateKey, now: () => T0,
  });
  const proofGate = makeGate({
    holderKeys: { 'budget-holder': holderKeys.publicKey },
    requireHolderProof: true,
    proofMaxAgeMs: 60_000,
    maxDepth: 4,
  });
  proofGate.registerCapability({ capabilityId: 'cap_proof', total: 5 });
  const proven = issueReceipt({ id: 'pr_proven', maxUses: 2 });
  const proof = proofSigner.prove({
    receipt: proven, host: 'api.example.test', port: 443, method: 'POST', argumentDigest: DIGEST,
  });
  assert.throws(() => proofGate.charge({
    chain: proven, demand: demandOf(), capabilityId: 'cap_proof', amount: 1,
  }), isCode(MISMATCH));
  const charged = proofGate.charge({
    chain: proven, demand: demandOf(), proof, capabilityId: 'cap_proof', amount: 1,
  });
  assert.equal(typeof charged.permit.holderProofDigest, 'string');
  assert.match(charged.permit.holderProofDigest ?? '', /^sha256:[0-9a-f]{64}$/);
  assert.equal(proofGate.capability('cap_proof')?.reserved, 1);
});

test('permit budget gate defaults its clock and uses the wall clock for ledgers', () => {
  const gate = createPermitBudgetGate({
    trustedKeys: { 'root-authority': authorityKeys.publicKey },
    holderKeys: { 'budget-holder': holderKeys.publicKey },
  } as never);
  const nowMs = Date.now();
  const receipt = createPermitSigner({
    keyId: 'root-authority', privateKey: authorityKeys.privateKey,
  }).issue({
    id: 'pr_wall', holder: 'budget-holder', host: 'api.example.test', methods: ['POST'],
    argumentDigest: DIGEST, expiresAt: new Date(nowMs + 3_600_000).toISOString(),
  });
  gate.registerCapability({ capabilityId: 'cap_wall', total: 10 });
  const charged = gate.charge({
    chain: receipt, demand: demandOf(), capabilityId: 'cap_wall', amount: 3,
  });
  assert.equal(charged.reservation.remaining, 7);
  assert.equal(Number.isNaN(Date.parse(gate.operation('cap_wall', 'pr_wall')?.createdAt ?? '')), false);
  assert.match(gate.digest(), /^[0-9a-f]{64}$/);
  assert.equal(hash(emptyBudgetState()).length, 64);
});

test('egress policy charges a permit budget gate and forwards epoch, proof and operation key', () => {
  const store = createMemoryWhitelistStore();
  const gate = makeGate();
  gate.registerCapability({ capabilityId: 'cap_egress', total: 10, revocationMode: 'cascade' });
  const policy = createEgressPolicy({
    store, now: () => T0, epoch: 'e1',
    permits: { budget: { gate, capabilityId: 'cap_egress', amount: 3 } },
  });
  const permit = issueReceipt({
    id: 'pr_egress_budget', epoch: 'e1', revocationMode: 'cascade',
    operationKey: 'op_egress', maxUses: 2,
  });
  const call = (overrides: Record<string, unknown> = {}) => policy.authorize({
    runId: 'run-budget', url: 'https://api.example.test/orders', method: 'POST',
    argumentDigest: DIGEST, permit, operationKey: 'op_egress', ...overrides,
  } as never);
  assert.throws(() => call({ operationKey: 'op_other' }), isCode(MISMATCH));
  assert.throws(() => call({ operationKey: undefined }), isCode(MISMATCH));
  const first = call();
  assert.deepEqual(first, {
    allowed: true, via: 'permit', host: 'api.example.test', port: 443, method: 'POST',
    rule: { expiresAt: T_HOUR, grantedBy: 'permit:root-authority' },
  });
  assert.equal(gate.capability('cap_egress')?.reserved, 3);
  assert.equal(gate.operation('cap_egress', 'op_egress')?.amount, 3);
  // A bound receipt always spends under its signed operation key, so the same
  // receipt and key cannot charge twice even while uses remain.
  assert.throws(() => call(), isCode(REPLAY));
  assert.equal(gate.capability('cap_egress')?.reserved, 3);

  const unbound = issueReceipt({ id: 'pr_egress_unbound', epoch: 'e1', revocationMode: 'cascade' });
  assert.equal(policy.authorize({
    runId: 'run-budget', url: 'https://api.example.test/orders', method: 'POST',
    argumentDigest: DIGEST, permit: unbound, operationKey: 'op_second',
  } as never).allowed, true);
  assert.equal(gate.capability('cap_egress')?.reserved, 6);
  assert.equal(gate.operation('cap_egress', 'op_second')?.amount, 3);
  assert.throws(() => policy.authorize({
    runId: 'run-budget', url: 'https://api.example.test/orders', method: 'POST',
    argumentDigest: DIGEST, permit: unbound, operationKey: 'op_third',
  } as never), isCode(REPLAY));

  const noEpoch = createEgressPolicy({
    store, now: () => T0,
    permits: { budget: { gate, capabilityId: 'cap_egress', amount: 1 } },
  });
  assert.throws(() => noEpoch.authorize({
    runId: 'run-epoch', url: 'https://api.example.test/orders', method: 'POST',
    argumentDigest: DIGEST, permit, operationKey: 'op_egress',
  } as never), isCode(MISMATCH));

  const proofSigner = createPermitHolderProofSigner({
    keyId: 'budget-holder', privateKey: holderKeys.privateKey, now: () => T0,
  });
  const proofGate = makeGate({
    holderKeys: { 'budget-holder': holderKeys.publicKey }, requireHolderProof: true,
  });
  proofGate.registerCapability({ capabilityId: 'cap_proof_egress', total: 5 });
  const proofPolicy = createEgressPolicy({
    store, now: () => T0,
    permits: { budget: { gate: proofGate, capabilityId: 'cap_proof_egress', amount: 2 } },
  });
  const proven = issueReceipt({ id: 'pr_proof_egress' });
  const proof = proofSigner.prove({
    receipt: proven, host: 'api.example.test', port: 443, method: 'POST', argumentDigest: DIGEST,
  });
  assert.throws(() => proofPolicy.authorize({
    runId: 'run-proof', url: 'https://api.example.test/orders', method: 'POST',
    argumentDigest: DIGEST, permit: proven,
  } as never), isCode(MISMATCH));
  assert.equal(proofPolicy.authorize({
    runId: 'run-proof', url: 'https://api.example.test/orders', method: 'POST',
    argumentDigest: DIGEST, permit: proven, proof,
  } as never).via, 'permit');
  assert.equal(proofGate.capability('cap_proof_egress')?.reserved, 2);

  for (const budget of [
    null, [], 'x',
    { gate: null, capabilityId: 'cap_egress', amount: 1 },
    { gate: {}, capabilityId: 'cap_egress', amount: 1 },
    { gate, capabilityId: '7bad', amount: 1 },
    { gate, capabilityId: 5, amount: 1 },
    { gate, capabilityId: 'cap_egress', amount: 0 },
    { gate, capabilityId: 'cap_egress', amount: 1.5 },
    { gate, capabilityId: 'cap_egress', amount: '1' },
  ]) {
    assert.throws(() => createEgressPolicy({ store, permits: { budget: budget as never } }), isCode(BAD),
      JSON.stringify(budget));
  }
  for (const extra of [
    { trustedKeys: { 'root-authority': authorityKeys.publicKey } },
    { holderKeys: { 'budget-holder': holderKeys.publicKey } },
    { requireHolderProof: true }, { proofMaxAgeMs: 1000 }, { maxDepth: 1 },
    { ledger: { consume: () => ({}) } }, { maxEntries: 2 },
  ]) {
    assert.throws(() => createEgressPolicy({
      store, permits: { budget: { gate, capabilityId: 'cap_egress', amount: 1 }, ...extra },
    } as never), isCode(BAD), JSON.stringify(extra));
  }
});

const DIST_INDEX = new URL('../../dist/sandbox/index.js', import.meta.url).href;

function spawnNode(script: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { err += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, out, err }));
  });
}

test('permit budget file store shares one atomic permit and spend domain across processes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-permit-budget-proc-'));
  try {
    const path = join(dir, 'shared.json');
    const script = join(dir, 'charge.mjs');
    writeFileSync(script, [
      `import { createFilePermitBudgetStore, createPermitBudgetGate } from ${JSON.stringify(DIST_INDEX)};`,
      'const [budgetPath, worker, config] = process.argv.slice(2);',
      'const parsed = JSON.parse(config);',
      'const store = createFilePermitBudgetStore({ path: budgetPath, lockTimeoutMs: 5000 });',
      'const gate = createPermitBudgetGate({',
      '  trustedKeys: parsed.trustedKeys, store, now: () => Date.parse("2026-12-27T00:00:00.000Z"),',
      '});',
      'try {',
      '  const charged = gate.charge({',
      '    chain: parsed.receipt,',
      '    demand: { host: "api.example.test", port: 443, method: "POST",',
      '      argumentDigest: parsed.digest, operationKey: `op_${worker}` },',
      '    capabilityId: "cap_shared", amount: 3,',
      '  });',
      '  console.log(JSON.stringify({ ok: true, remaining: charged.reservation.remaining }));',
      '} catch (error) {',
      '  console.log(JSON.stringify({ ok: false, code: error && error.code ? error.code : String(error) }));',
      '}',
    ].join('\n'));
    const receipt = issueReceipt({ id: 'pr_shared_budget', maxUses: 5, operationKey: null });
    const config = JSON.stringify({
      trustedKeys: { 'root-authority': authorityKeys.publicKey }, receipt, digest: DIGEST,
    });
    const snapshot = createFilePermitBudgetStore({ path });
    createPermitBudgetGate({
      trustedKeys: { 'root-authority': authorityKeys.publicKey }, store: snapshot, now: () => T0,
    }).registerCapability({ capabilityId: 'cap_shared', total: 10 });

    const results = await Promise.all([
      spawnNode(script, [path, '0', config]),
      spawnNode(script, [path, '1', config]),
      spawnNode(script, [path, '2', config]),
      spawnNode(script, [path, '3', config]),
    ]);
    for (const result of results) assert.equal(result.code, 0, `${result.out} ${result.err}`);
    const parsed = results.map((result) => JSON.parse(result.out) as {
      ok: boolean; code?: string; remaining?: number;
    }).sort((left, right) => Number(right.ok) - Number(left.ok));
    assert.deepEqual(parsed.slice(0, 3).map((entry) => entry.ok), [true, true, true]);
    assert.deepEqual(parsed.slice(3).map((entry) => entry.code), [BUDGET]);
    assert.deepEqual(parsed.slice(0, 3).map((entry) => entry.remaining).sort((a, b) => Number(a) - Number(b)),
      [1, 4, 7]);

    const state = snapshot.read();
    assert.equal(state.spend.capabilities.cap_shared?.reserved, 9);
    assert.equal(state.spend.capabilities.cap_shared?.consumed, 0);
    // The refused fourth charge rolled its permit use back: exactly three uses.
    assert.equal(state.permits.uses.pr_shared_budget, 3);
    assert.deepEqual(readdirSync(dir).sort(), ['charge.mjs', 'shared.json']);
    assert.equal(readFileSync(path, 'utf8').includes('tokenDigest'), true);
    assert.equal(SANDBOX_ERRORS.APPROVAL_REVOKED, 'E_APPROVAL_REVOKED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
