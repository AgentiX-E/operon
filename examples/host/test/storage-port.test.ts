import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gateway as __gateway } from '@agentix-e/operon-runtime';
const { ViewRegistry, LinkageBus, Gateway, createGatewayServer, STREAM_ERRORS, DRAFT_KEY_MAX, DRAFT_VALUE_MAX } = __gateway;
import { createHost, createHostStoragePorts, HOST_ERRORS } from '../dist/index.js';
import { createNodeStorage } from '../../../packages/node/dist/index.js';
import type { Position } from '../../../packages/specs/dist/index.js';

const START = -1 as unknown as Position;

const METHODS = ['append', 'read', 'position', 'fold', 'checkpoint', 'fence', 'mirror', 'view', 'promote'];

const codeOf = (err: unknown): unknown => (err !== null && typeof err === 'object' && 'code' in err
  ? (err as { code?: unknown }).code
  : undefined);
const isCode = (code: string) => (err: unknown): boolean => {
  const actual = codeOf(err);
  const message = err instanceof Error ? err.message : String(err);
  assert.equal(actual, code, `expected ${code}, got ${String(actual)}: ${message}`);
  return true;
};
const reason = (err: unknown): Error => err as Error;

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const draftDigest = (sub: string, tenant: string | null = null): string => sha256(`${sub}\u0000${tenant ?? ''}`);

const tempDir = (label: string): string => mkdtempSync(join(tmpdir(), `operon-${label}-`));
const remove = (dir: string): void => rmSync(dir, { recursive: true, force: true });

const wrapper = (inner: object, overrides: Record<string, unknown> = {}): Record<string, unknown> => {
  const source = inner as Record<string, unknown>;
  const port: Record<string, unknown> = {};
  for (const method of METHODS) port[method] = source[method];
  Object.assign(port, overrides);
  return port;
};

const permits = [{
  id: 'select',
  effect: 'permit',
  subject: { roles: ['operator'] },
  action: { names: ['view.select'] },
  resource: { types: ['view'] },
}] as const;

test('storage port host stores validate their wiring and refuse use before the log is loaded', async () => {
  const inner = createNodeStorage();
  const full = wrapper(inner);

  const badOption = [
    () => createHostStoragePorts(null as never),
    () => createHostStoragePorts({}),
    () => createHostStoragePorts({ port: null }),
    () => createHostStoragePorts({ port: 5 }),
    () => createHostStoragePorts({ port: full, epoch: -1 }),
    () => createHostStoragePorts({ port: full, epoch: 1.5 }),
    () => createHostStoragePorts({ port: full, hostId: '' }),
    () => createHostStoragePorts({ port: full, hostId: 7 }),
    () => createHostStoragePorts({ port: full, ttlMs: 0 }),
    () => createHostStoragePorts({ port: full, clock: 'now' }),
    () => createHostStoragePorts({ port: full, handleBytes: 12 }),
    () => createHostStoragePorts({ port: full, handleBytes: 65 }),
    () => createHostStoragePorts({ port: full, handleSource: 'x' }),
    () => createHostStoragePorts({ port: full, maxDraftEntries: 0 }),
    () => createHostStoragePorts({ port: full, maxDraftEntries: 2.5 }),
    () => createHostStoragePorts({ port: full, readPageSize: 0 }),
    () => createHostStoragePorts({ port: full, readTimeoutMs: 0 }),
  ];
  for (const make of badOption) assert.throws(make, isCode(HOST_ERRORS.INPUT));
  const blank = createHostStoragePorts({ port: createNodeStorage(), handleSource: () => '' });
  await blank.ready;
  assert.throws(() => blank.sessions.issue({ sub: 'u1' }), isCode(HOST_ERRORS.SESSION_STORE));
  const nonString = createHostStoragePorts({ port: createNodeStorage(), handleSource: () => 7 });
  await nonString.ready;
  assert.throws(() => nonString.sessions.issue({ sub: 'u1' }), isCode(HOST_ERRORS.SESSION_STORE));
  for (const method of METHODS) {
    const missing = { ...full };
    delete missing[method];
    assert.throws(() => createHostStoragePorts({ port: missing }), (err: unknown) => {
      assert.equal(codeOf(err), HOST_ERRORS.INPUT);
      assert.match(reason(err).message, new RegExp(`storage port provides ${method}\\(\\)`));
      return true;
    });
  }

  const ports = createHostStoragePorts({ port: inner });
  assert.equal(ports.port, inner);
  assert.equal(ports.hostId.length > 0, true);
  const notReady = (err: unknown): boolean => {
    assert.equal(codeOf(err), HOST_ERRORS.STORAGE);
    assert.match(reason(err).message, /has not finished loading|not ready/);
    return true;
  };
  assert.throws(() => ports.sessions.get('h'), notReady);
  assert.throws(() => ports.sessions.issue({ sub: 'u1' }), notReady);
  assert.throws(() => ports.sessions.revoke('h'), notReady);
  assert.throws(() => ports.decisions.put({ evaluationId: 'e1', effect: 'permit' }), notReady);
  assert.throws(() => ports.decisions.get('e1'), notReady);
  assert.throws(() => ports.drafts.list({ sub: 'u1' }), notReady);
  assert.throws(() => ports.drafts.set({ sub: 'u1' }, 'k', 'v'), notReady);
  assert.throws(() => ports.drafts.delete({ sub: 'u1' }, 'k'), notReady);
  await ports.ready;
  assert.deepEqual(ports.decisions.get('missing'), null);
  assert.deepEqual(ports.sessions.get('missing'), null);
  assert.deepEqual(ports.drafts.list({ sub: 'u1' }), { revision: 0, entries: {}, tombstones: {} });
  await ports.flush();
  await ports.flush();
});

test('sessions carried by a storage port keep handles opaque, expire, revoke and survive a reload', async () => {
  const dir = tempDir('port-sessions');
  const file = join(dir, 'host.json');
  try {
    let at = 10_000;
    let clockValue = at;
    const handles = ['handle-one', 'handle-one', 'handle-two'];
    const storage = createNodeStorage({ file });
    const ports = createHostStoragePorts({
      port: storage,
      ttlMs: 60_000,
      clock: () => clockValue,
      handleSource: () => handles.shift() ?? 'handle-spare',
      hostId: 'host-a',
    });
    await ports.ready;

    const first = ports.sessions.issue({
      sub: 'u1', roles: ['operator', 'operator', 'viewer'], tenant: 't1', email: 'u@example.com', department: 'ops',
    }, { ttlMs: 5_000 });
    assert.equal(first.handle, 'handle-one');
    assert.equal(first.expiresAt, 15_000);
    const subject = ports.sessions.get(first.handle);
    assert.deepEqual(subject, {
      sub: 'u1', roles: ['operator', 'viewer'], tenant: 't1', email: 'u@example.com', department: 'ops',
    });
    assert.equal(Object.isFrozen(subject), true);

    // The same handle is drawn twice; the store redraws until it finds an unused digest.
    const second = ports.sessions.issue({ sub: 'u2' });
    assert.equal(second.handle, 'handle-two');
    assert.equal(ports.sessions.get('handle-one')?.sub, 'u1');
    assert.equal(ports.sessions.get(second.handle)?.sub, 'u2');

    assert.deepEqual(Object.keys(ports.sessions.get('handle-two') ?? {}).sort(), ['department', 'email', 'roles', 'sub', 'tenant']);
    await ports.flush();
    const issuedLog = await storage.read({ after: START });
    assert.equal(issuedLog.records.length, 2);
    const firstBody = issuedLog.records[0]!.body as Record<string, unknown>;
    assert.equal(firstBody.kind, 'host.session.issued');
    assert.equal(firstBody.digest, sha256('handle-one'));
    assert.equal(JSON.stringify(issuedLog.records).includes('handle-one'), false);
    assert.equal(JSON.stringify(issuedLog.records).includes('handle-two'), false, 'the log never carries a raw handle');

    // Expiry is checked against the injected clock.
    clockValue = 15_001;
    assert.equal(ports.sessions.get(first.handle), null);
    assert.equal(ports.sessions.get(second.handle)?.sub, 'u2');
    assert.equal(ports.sessions.revoke(first.handle), false, 'an expired session is not live');
    assert.equal(ports.sessions.revoke('unknown-handle'), false);
    assert.equal(ports.sessions.revoke(second.handle), true);
    assert.equal(ports.sessions.get(second.handle), null);
    assert.equal(ports.sessions.revoke(second.handle), false);
    await ports.flush();

    // Malformed inputs and an unusable clock keep their named refusals.
    assert.throws(() => ports.sessions.issue(null), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => ports.sessions.issue({ sub: '' }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => ports.sessions.issue({ sub: 'u', roles: 'admin' }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => ports.sessions.issue({ sub: 'u', roles: [''] }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => ports.sessions.issue({ sub: 'u', tenant: 7 }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => ports.sessions.issue({ sub: 'u' }, { ttlMs: -1 }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => ports.sessions.issue({ sub: 'u' }, { ttlMs: '60' }), isCode(HOST_ERRORS.INPUT));
    assert.equal(ports.sessions.get(''), null);
    assert.equal(ports.sessions.get(7), null);
    assert.equal(ports.sessions.revoke(''), false);
    assert.equal(ports.sessions.revoke(7), false);
    clockValue = Number.NaN;
    assert.throws(() => ports.sessions.issue({ sub: 'u3' }), isCode(HOST_ERRORS.SESSION_STORE));
    assert.throws(() => ports.sessions.get(second.handle), isCode(HOST_ERRORS.SESSION_STORE));
    assert.throws(() => ports.sessions.revoke(second.handle), isCode(HOST_ERRORS.SESSION_STORE));
    clockValue = at + 10_000;

    // A fresh instance rebuilds expiry and revocation from the committed log.
    const reopened = createHostStoragePorts({
      port: createNodeStorage({ file }), ttlMs: 60_000, clock: () => 12_000, hostId: 'host-b',
    });
    await reopened.ready;
    assert.equal(reopened.sessions.get(first.handle)?.sub, 'u1');
    assert.equal(reopened.sessions.get(second.handle), null);
    assert.equal(reopened.sessions.revoke(second.handle), false);
    assert.equal(reopened.sessions.issue({ sub: 'u3' }).expiresAt, 72_000);
    await reopened.flush();
  } finally {
    remove(dir);
  }
});

test('decisions recorded through the storage port are frozen copies that replay in write order', async () => {
  const dir = tempDir('port-decisions');
  const file = join(dir, 'host.json');
  try {
    const storage = createNodeStorage({ file });
    const ports = createHostStoragePorts({ port: storage, hostId: 'host-a' });
    await ports.ready;
    assert.equal(ports.decisions.get(''), null);
    assert.equal(ports.decisions.get(7), null);

    const input = { evaluationId: 'ev-1', effect: 'permit', action: 'view.select', reason: null, actorScope: 'u1' };
    const stored = ports.decisions.put(input);
    assert.equal(Object.isFrozen(stored), true);
    input.action = 'mutated-after-put';
    assert.equal(ports.decisions.get('ev-1')?.action, 'view.select', 'the store copies on write');
    const loaded = ports.decisions.get('ev-1');
    assert.equal(Object.isFrozen(loaded), true);
    assert.equal(loaded?.effect, 'permit');

    ports.decisions.put({ evaluationId: 'ev-1', effect: 'deny', reason: 'second' });
    assert.equal(ports.decisions.get('ev-1')?.effect, 'deny');
    await ports.flush();
    const log = await storage.read({ after: START });
    assert.equal(log.records.length, 2);
    assert.equal((log.records[0]!.body as Record<string, unknown>).kind, 'host.decision.recorded');

    for (const bad of [null, {}, { evaluationId: '', effect: 'permit' }, { evaluationId: 'e', effect: '' }, { evaluationId: 5, effect: 'permit' }]) {
      assert.throws(() => ports.decisions.put(bad), isCode(HOST_ERRORS.INPUT));
    }

    const reopened = createHostStoragePorts({ port: createNodeStorage({ file }), hostId: 'host-b' });
    await reopened.ready;
    assert.equal(reopened.decisions.get('ev-1')?.effect, 'deny');
    assert.equal(reopened.decisions.get('ev-1')?.reason, 'second');
  } finally {
    remove(dir);
  }
});

test('draft buckets carried by a storage port keep per-user isolation, revisions, tombstones and caps', async () => {
  const dir = tempDir('port-drafts');
  const file = join(dir, 'host.json');
  try {
    const storage = createNodeStorage({ file });
    const ports = createHostStoragePorts({ port: storage, maxDraftEntries: 2, hostId: 'host-a' });
    await ports.ready;

    const alice = { sub: 'alice', tenant: 't1' };
    const bob = { sub: 'alice', tenant: null };
    const empty = ports.drafts.list(alice);
    assert.deepEqual(empty, { revision: 0, entries: {}, tombstones: {} });
    assert.equal(Object.isFrozen(empty), true);
    assert.equal(Object.isFrozen(empty.entries), true);

    assert.equal(ports.drafts.set(alice, 'draft-a', 'first'), true);
    assert.equal(ports.drafts.set(alice, 'draft-a', 'second'), true);
    assert.equal(ports.drafts.set(alice, 'draft-b', 'other'), true);
    assert.equal(ports.drafts.set(alice, 'draft-c', 'over-cap'), false, 'a new key over the cap is refused');
    assert.equal(ports.drafts.set(alice, 'draft-a', 'updated-over-cap'), true, 'overwriting a live key is allowed');
    assert.deepEqual(ports.drafts.list(alice), {
      revision: 4,
      entries: { 'draft-a': 'updated-over-cap', 'draft-b': 'other' },
      tombstones: {},
    });
    assert.equal(ports.drafts.set(bob, 'draft-a', 'other-tenant'), true);

    assert.equal(ports.drafts.delete(alice, 'draft-a'), true);
    assert.equal(ports.drafts.delete(alice, 'draft-a'), false);
    assert.equal(ports.drafts.delete(bob, 'missing'), false);
    assert.equal(ports.drafts.delete({ sub: 'nobody' }, 'draft-a'), false);
    assert.deepEqual(ports.drafts.list(alice), {
      revision: 5, entries: { 'draft-b': 'other' }, tombstones: { 'draft-a': 5 },
    });

    assert.equal(ports.drafts.set(alice, 'draft-a', 'revived'), true);
    assert.deepEqual(ports.drafts.list(alice).tombstones, {});
    assert.equal(ports.drafts.delete(alice, 'draft-b'), true);
    assert.deepEqual(ports.drafts.list(alice), {
      revision: 7, entries: { 'draft-a': 'revived' }, tombstones: { 'draft-b': 7 },
    });
    await ports.flush();

    const log = await storage.read({ after: START });
    const serialized = JSON.stringify(log.records);
    assert.equal(serialized.includes('alice'), false, 'the log carries only subject digests');
    assert.equal(serialized.includes('t1'), false);
    assert.equal(serialized.includes('host.draft.written'), true);
    assert.equal(serialized.includes('host.draft.deleted'), true);
    assert.equal((log.records[0]!.body as Record<string, unknown>).digest, draftDigest('alice', 't1'));
    assert.equal(log.records.length, 8, 'refused sets and deletes never append a record');

    // A one-entry cap prunes the oldest tombstone once two are recorded.
    const prunedFile = join(dir, 'pruned.json');
    const prunedStorage = createNodeStorage({ file: prunedFile });
    const pruned = createHostStoragePorts({ port: prunedStorage, maxDraftEntries: 1, hostId: 'pruned' });
    await pruned.ready;
    const solo = { sub: 'solo', tenant: null };
    assert.equal(pruned.drafts.set(solo, 'a', '1'), true);
    assert.equal(pruned.drafts.delete(solo, 'a'), true);
    assert.equal(pruned.drafts.set(solo, 'b', '2'), true);
    assert.equal(pruned.drafts.delete(solo, 'b'), true);
    const trimmed = pruned.drafts.list(solo);
    assert.deepEqual(trimmed, { revision: 4, entries: {}, tombstones: { b: 4 } });
    await pruned.flush();
    const replay = createHostStoragePorts({
      port: createNodeStorage({ file: prunedFile }), maxDraftEntries: 1, hostId: 'replay',
    });
    await replay.ready;
    assert.deepEqual(replay.drafts.list(solo), trimmed);

    const reopened = createHostStoragePorts({ port: createNodeStorage({ file }), maxDraftEntries: 2, hostId: 'host-b' });
    await reopened.ready;
    assert.deepEqual(reopened.drafts.list(alice), ports.drafts.list(alice));
    assert.deepEqual(reopened.drafts.list(bob), { revision: 1, entries: { 'draft-a': 'other-tenant' }, tombstones: {} });

    for (const badSubject of [null, 7, {}, { sub: '' }, { sub: 'u', tenant: 7 }]) {
      assert.throws(() => reopened.drafts.list(badSubject), isCode(HOST_ERRORS.INPUT));
      assert.throws(() => reopened.drafts.set(badSubject, 'k', 'v'), isCode(HOST_ERRORS.INPUT));
      assert.throws(() => reopened.drafts.delete(badSubject, 'k'), isCode(HOST_ERRORS.INPUT));
    }
    for (const badKey of [null, '', 5, 'has space', 'a'.repeat(DRAFT_KEY_MAX + 1)]) {
      assert.throws(() => reopened.drafts.set(alice, badKey, 'v'), isCode(HOST_ERRORS.INPUT));
      assert.throws(() => reopened.drafts.delete(alice, badKey), isCode(HOST_ERRORS.INPUT));
    }
    for (const badValue of [null, 5, 'v'.repeat(DRAFT_VALUE_MAX + 1)]) {
      assert.throws(() => reopened.drafts.set(alice, 'key', badValue), isCode(HOST_ERRORS.INPUT));
    }
    assert.equal(reopened.drafts.set(alice, 'key', 'v'), true);
    await reopened.flush();
  } finally {
    remove(dir);
  }
});

test('an assembled host can take its three stores from one storage port and survives a restart', async () => {
  const dir = tempDir('port-host');
  const file = join(dir, 'host.json');
  try {
    const storage = createNodeStorage({ file });
    const host = createHost({
      storage,
      policies: permits,
      views: new ViewRegistry(),
      bus: new LinkageBus(),
      dispatch: (payload) => ({ performed: true, actionId: payload.actionId }),
      sessionTtlMs: 120_000,
    });
    assert.equal(host.storage?.port, storage);
    assert.equal(host.sessions, host.storage?.sessions);
    assert.equal(host.decisions, host.storage?.decisions);
    assert.equal(host.drafts, host.storage?.drafts);
    assert.throws(() => host.openSession({ sub: 'u1', roles: ['operator'] }), (err: unknown) => {
      assert.equal(codeOf(err), HOST_ERRORS.STORAGE);
      return true;
    });
    await host.ready;

    const issued = host.openSession({ sub: 'u1', roles: ['operator'], tenant: 't1' });
    const draft = host.gateway.handle({
      method: 'POST',
      path: '/gateway/drafts',
      headers: { 'x-operon-session': issued.handle },
      body: { op: 'set', key: 'note', value: 'hello' },
    });
    assert.equal(draft.status, 200);
    const listed = host.gateway.handle({
      method: 'POST',
      path: '/gateway/drafts',
      headers: { 'x-operon-session': issued.handle },
      body: { op: 'list' },
    });
    assert.deepEqual(listed.body, { revision: 1, entries: { note: 'hello' }, tombstones: {} });
    const acted = host.gateway.handle({
      method: 'POST',
      path: '/gateway/actions',
      headers: { 'x-operon-session': issued.handle },
      body: { actionId: 'view.select', resource: { type: 'view', id: 'run.plan' } },
    });
    assert.equal(acted.status, 202);
    const evaluationId = acted.body.evaluationId as string;
    assert.equal(host.decisions.get(evaluationId)?.action, 'view.select');
    await host.flush();

    const restarted = createHost({
      storage: createNodeStorage({ file }),
      policies: permits,
      views: new ViewRegistry(),
      bus: new LinkageBus(),
      dispatch: () => ({ performed: true }),
      sessionTtlMs: 120_000,
    });
    await restarted.ready;
    assert.equal(restarted.sessions.get(issued.handle)?.sub, 'u1');
    assert.deepEqual(restarted.drafts.list({ sub: 'u1', tenant: 't1' }), {
      revision: 1, entries: { note: 'hello' }, tombstones: {},
    });
    assert.equal(restarted.decisions.get(evaluationId)?.effect, 'permit');
    await restarted.flush();

    // Wiring conflicts are refused loudly.
    const base = { policies: [], views: new ViewRegistry(), bus: new LinkageBus() };
    assert.throws(() => createHost({ ...base, dir, storage }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => createHost({
      ...base, storage, sessions: host.sessions, decisions: host.decisions, drafts: host.drafts,
    }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => createHost({ ...base }), isCode(HOST_ERRORS.INPUT));
    const missing = wrapper(storage);
    delete missing.fold;
    assert.throws(() => createHost({ ...base, storage: missing }), (err: unknown) => {
      assert.equal(codeOf(err), HOST_ERRORS.INPUT);
      assert.match(reason(err).message, /storage port provides fold\(\)/);
      return true;
    });

    // A file-backed host keeps the uniform ready/flush surface.
    const fileHost = createHost({ ...base, dir });
    await fileHost.ready;
    await fileHost.flush();
    assert.equal(fileHost.storage, null);
  } finally {
    remove(dir);
  }
});

test('the gateway HTTP edge commits a storage-port write before it answers the request', async () => {
  const dir = tempDir('port-http');
  const file = join(dir, 'host.json');
  try {
    const storage = createNodeStorage({ file });
    const host = createHost({
      storage,
      policies: permits,
      views: new ViewRegistry(),
      bus: new LinkageBus(),
      dispatch: () => ({ performed: true }),
    });
    await host.ready;
    const issued = host.openSession({ sub: 'u1', roles: ['operator'], tenant: 't1' });
    const server = createGatewayServer({ gateway: host.gateway });
    const bound = await server.listen();
    try {
      const response = await fetch(`${bound.url}/gateway/drafts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-operon-session': issued.handle },
        body: JSON.stringify({ op: 'set', key: 'committed', value: 'before-answer' }),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { key: 'committed', stored: true });
      // The response is already on the wire; a separate storage instance on the
      // same file must see the committed record without any extra flush.
      const observer = createHostStoragePorts({ port: createNodeStorage({ file }), hostId: 'observer' });
      await observer.ready;
      assert.deepEqual(observer.drafts.list({ sub: 'u1', tenant: 't1' }), {
        revision: 1, entries: { committed: 'before-answer' }, tombstones: {},
      });
      assert.equal(observer.sessions.get(issued.handle)?.sub, 'u1');

      const acted = await fetch(`${bound.url}/gateway/actions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-operon-session': issued.handle },
        body: JSON.stringify({ actionId: 'view.select', resource: { type: 'view', id: 'run.plan' } }),
      });
      assert.equal(acted.status, 202);
      const body = await acted.json() as { evaluationId: string };
      const observer2 = createHostStoragePorts({ port: createNodeStorage({ file }), hostId: 'observer-2' });
      await observer2.ready;
      assert.equal(observer2.decisions.get(body.evaluationId)?.action, 'view.select');

      // A read route answers without waiting on any write queue.
      const stream = await fetch(`${bound.url}/gateway/snapshot/run.plan`, {
        headers: { 'x-operon-session': issued.handle },
      });
      assert.equal(stream.status, 404);
    } finally {
      await server.close();
    }
  } finally {
    remove(dir);
  }
});

test('a failed commit seals the storage-port stores, surfaces the sink error and reloads from the log', async () => {
  const dir = tempDir('port-seal');
  const file = join(dir, 'host.json');
  try {
    const inner = createNodeStorage({ file });
    const appends: Array<Record<string, unknown>> = [];
    let failNext = false;
    const flaky = wrapper(inner, {
      append: async (request: unknown) => {
        appends.push(request as Record<string, unknown>);
        if (failNext) {
          failNext = false;
          const error = new Error('fenced by a newer epoch') as Error & { code: string; details: Record<string, unknown> };
          error.code = 'E_STORAGE_EPOCH_FENCED';
          error.details = { epoch: 0 };
          throw error;
        }
        return inner.append(request as Parameters<typeof inner.append>[0]);
      },
    });
    const ports = createHostStoragePorts({ port: flaky, hostId: 'host-a', ttlMs: 60_000, clock: () => 1_000 });
    await ports.ready;

    const issued = ports.sessions.issue({ sub: 'u1' });
    await ports.flush();
    assert.equal(appends.length, 1);
    const request = appends[0]!;
    assert.equal(request.epoch, 0);
    assert.equal(request.expectedPosition, null);
    assert.deepEqual(request.idempotency, { key: 'host-a:1', scope: 'content' });
    assert.equal((request.body as Record<string, unknown>).kind, 'host.session.issued');

    failNext = true;
    ports.drafts.set({ sub: 'u1' }, 'lost', 'uncommitted');
    ports.drafts.set({ sub: 'u1' }, 'skipped', 'queued-behind-failure');
    assert.deepEqual(ports.drafts.list({ sub: 'u1' }).entries, {
      lost: 'uncommitted', skipped: 'queued-behind-failure',
    }, 'read-your-writes while queued');
    await assert.rejects(ports.flush(), isCode('E_STORAGE_EPOCH_FENCED'));
    const sealed = (err: unknown): boolean => {
      assert.equal(codeOf(err), HOST_ERRORS.STORAGE);
      assert.match(reason(err).message, /sealed/);
      return true;
    };
    assert.throws(() => ports.sessions.get(issued.handle), sealed);
    assert.throws(() => ports.drafts.list({ sub: 'u1' }), sealed);
    assert.throws(() => ports.decisions.put({ evaluationId: 'e1', effect: 'permit' }), sealed);
    await assert.rejects(ports.flush(), isCode('E_STORAGE_EPOCH_FENCED'));

    await ports.reload();
    assert.equal(ports.sessions.get(issued.handle)?.sub, 'u1');
    assert.deepEqual(ports.drafts.list({ sub: 'u1' }), { revision: 0, entries: {}, tombstones: {} });
    ports.drafts.set({ sub: 'u1' }, 'kept', 'after-reload');
    await ports.flush();
    assert.equal(appends.length, 3);
    assert.deepEqual(appends[2]!.idempotency, { key: 'host-a:2', scope: 'content' });
    assert.equal(ports.drafts.list({ sub: 'u1' }).entries.kept, 'after-reload');

    // An explicit epoch is carried by every append.
    const explicit = createNodeStorage({ file: join(dir, 'epoch.json') });
    const seen: Array<Record<string, unknown>> = [];
    const observed = wrapper(explicit, {
      append: async (request: unknown) => {
        seen.push(request as Record<string, unknown>);
        return explicit.append(request as Parameters<typeof explicit.append>[0]);
      },
    });
    const fixed = createHostStoragePorts({ port: observed, epoch: 4, hostId: 'host-e' });
    await fixed.ready;
    fixed.decisions.put({ evaluationId: 'e1', effect: 'permit' });
    await fixed.flush();
    assert.equal(seen[0]!.epoch, 4);
  } finally {
    remove(dir);
  }
});

test('a storage port host answers 500 and stays sealed when the commit fails behind HTTP', async () => {
  const dir = tempDir('port-http-seal');
  const file = join(dir, 'host.json');
  try {
    const inner = createNodeStorage({ file });
    let fail = false;
    const flaky = wrapper(inner, {
      append: async (request: unknown) => {
        if (fail) {
          const error = new Error('write refused') as Error & { code: string };
          error.code = 'E_STORAGE_READ_ONLY';
          throw error;
        }
        return inner.append(request as Parameters<typeof inner.append>[0]);
      },
    });
    const host = createHost({
      storage: flaky,
      policies: permits,
      views: new ViewRegistry(),
      bus: new LinkageBus(),
      dispatch: () => ({ performed: true }),
    });
    await host.ready;
    const issued = host.openSession({ sub: 'u1', roles: ['operator'], tenant: 't1' });
    await host.flush();
    fail = true;
    const server = createGatewayServer({ gateway: host.gateway });
    const bound = await server.listen();
    try {
      const response = await fetch(`${bound.url}/gateway/drafts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-operon-session': issued.handle },
        body: JSON.stringify({ op: 'set', key: 'k', value: 'v' }),
      });
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), { code: STREAM_ERRORS.INTERNAL });
      const state = await (await fetch(`${bound.url}/gateway/drafts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-operon-session': issued.handle },
        body: JSON.stringify({ op: 'list' }),
      })).json();
      assert.deepEqual(state, { code: STREAM_ERRORS.INTERNAL });
      assert.throws(() => host.storage?.drafts.list({ sub: 'u1', tenant: 't1' }), isCode(HOST_ERRORS.STORAGE));
    } finally {
      await server.close();
    }
  } finally {
    remove(dir);
  }
});

test('gateway settle defaults to a resolved promise, validates its hook and propagates a refusal', async () => {
  const views = new ViewRegistry();
  const bus = new LinkageBus();
  assert.throws(() => new Gateway({ views, bus, settle: 5 }), (err: unknown) => codeOf(err) === STREAM_ERRORS.CONFIG);
  const plain = new Gateway({ views, bus });
  await plain.settle();
  let called = 0;
  const hooked = new Gateway({ views, bus, settle: async () => { called += 1; } });
  await hooked.settle();
  assert.equal(called, 1);
  const failing = new Gateway({ views, bus, settle: () => Promise.reject(new Error('commit failed')) });
  await assert.rejects(failing.settle(), /commit failed/);
});

test('a storage port refuses logs with malformed records and unreadable pages', async () => {
  const dir = tempDir('port-malformed');
  try {
    const rejectBad = async (
      label: string,
      records: Array<unknown>,
      options: Record<string, unknown> = {},
    ): Promise<void> => {
      const file = join(dir, `${label}.json`);
      const storage = createNodeStorage({ file });
      for (const body of records) await storage.append({ epoch: 0, expectedPosition: null, body: body as never });
      const ports = createHostStoragePorts({ port: storage, ...options });
      await assert.rejects(ports.ready, (err: unknown) => {
        assert.equal(codeOf(err), HOST_ERRORS.STORAGE, `${label}: ${String(codeOf(err))}`);
        return true;
      });
      const after = (err: unknown): boolean => {
        assert.equal(codeOf(err), HOST_ERRORS.STORAGE);
        return true;
      };
      assert.throws(() => ports.sessions.get('h'), after);
      assert.throws(() => ports.drafts.list({ sub: 'u1' }), after);
      assert.throws(() => ports.decisions.get('e'), after);
      await assert.rejects(ports.flush(), isCode(HOST_ERRORS.STORAGE));
      await assert.rejects(ports.reload(), isCode(HOST_ERRORS.STORAGE));
    };

    const goodDigest = sha256('handle');
    const goodSubject = { sub: 'u1', roles: [], tenant: null, email: null, department: null };
    const goodDraftDigest = digestHex('draft-subject');
    const malformed: Array<[string, unknown[], Record<string, unknown>?]> = [
      ['null-body', [null]],
      ['array-body', [[]]],
      ['missing-kind', [{ hello: 'world' }]],
      ['unknown-kind', [{ kind: 'host.teleported' }]],
      ['session-bad-digest', [{ kind: 'host.session.issued', digest: 'not-hex', subject: goodSubject, createdAt: 1, expiresAt: 2 }]],
      ['session-bad-subject-null', [{ kind: 'host.session.issued', digest: goodDigest, subject: null, createdAt: 1, expiresAt: 2 }]],
      ['session-bad-sub-role', [{ kind: 'host.session.issued', digest: goodDigest, subject: { ...goodSubject, roles: [''] }, createdAt: 1, expiresAt: 2 }]],
      ['session-bad-tenant', [{ kind: 'host.session.issued', digest: goodDigest, subject: { ...goodSubject, tenant: 9 }, createdAt: 1, expiresAt: 2 }]],
      ['session-bad-time', [{ kind: 'host.session.issued', digest: goodDigest, subject: goodSubject, createdAt: 1, expiresAt: '2' }]],
      ['session-bad-expiry', [{ kind: 'host.session.issued', digest: goodDigest, subject: goodSubject, createdAt: 5, expiresAt: 5 }]],
      ['session-duplicate', [
        { kind: 'host.session.issued', digest: goodDigest, subject: goodSubject, createdAt: 1, expiresAt: 2 },
        { kind: 'host.session.issued', digest: goodDigest, subject: goodSubject, createdAt: 1, expiresAt: 2 },
      ]],
      ['session-revoke-unknown', [{ kind: 'host.session.revoked', digest: goodDigest, revokedAt: 3 }]],
      ['session-revoke-bad-time', [
        { kind: 'host.session.issued', digest: goodDigest, subject: goodSubject, createdAt: 1, expiresAt: 9 },
        { kind: 'host.session.revoked', digest: 'bad', revokedAt: 3 },
      ]],
      ['session-revoke-twice', [
        { kind: 'host.session.issued', digest: goodDigest, subject: goodSubject, createdAt: 1, expiresAt: 9 },
        { kind: 'host.session.revoked', digest: goodDigest, revokedAt: 3 },
        { kind: 'host.session.revoked', digest: goodDigest, revokedAt: 4 },
      ]],
      ['decision-not-object', [{ kind: 'host.decision.recorded', decision: [] }]],
      ['decision-missing-id', [{ kind: 'host.decision.recorded', decision: { effect: 'permit' } }]],
      ['decision-missing-effect', [{ kind: 'host.decision.recorded', decision: { evaluationId: 'e1', effect: '' } }]],
      ['draft-bad-digest', [{ kind: 'host.draft.written', digest: 'zz', key: 'k', value: 'v', rev: 1 }]],
      ['draft-bad-key', [{ kind: 'host.draft.written', digest: goodDraftDigest, key: 'has space', value: 'v', rev: 1 }]],
      ['draft-bad-value', [{ kind: 'host.draft.written', digest: goodDraftDigest, key: 'k', value: 5, rev: 1 }]],
      ['draft-bad-rev', [{ kind: 'host.draft.written', digest: goodDraftDigest, key: 'k', value: 'v', rev: 2 }]],
      ['draft-bad-rev-type', [{ kind: 'host.draft.written', digest: goodDraftDigest, key: 'k', value: 'v', rev: 0 }]],
      ['draft-delete-bad-digest', [{ kind: 'host.draft.deleted', digest: 'zz', key: 'k', rev: 1 }]],
      ['draft-delete-bad-key', [{ kind: 'host.draft.deleted', digest: goodDraftDigest, key: 'has space', rev: 1 }]],
      ['draft-delete-bad-rev-type', [{ kind: 'host.draft.deleted', digest: goodDraftDigest, key: 'k', rev: '1' }]],
      ['draft-cap', [
        { kind: 'host.draft.written', digest: goodDraftDigest, key: 'a', value: 'v', rev: 1 },
        { kind: 'host.draft.written', digest: goodDraftDigest, key: 'b', value: 'v', rev: 2 },
      ], { maxDraftEntries: 1 }],
      ['draft-delete-unknown', [{ kind: 'host.draft.deleted', digest: goodDraftDigest, key: 'k', rev: 1 }]],
      ['draft-delete-bad-rev', [
        { kind: 'host.draft.written', digest: goodDraftDigest, key: 'k', value: 'v', rev: 1 },
        { kind: 'host.draft.deleted', digest: goodDraftDigest, key: 'k', rev: 3 },
      ]],
    ];
    for (const [label, records, options] of malformed) await rejectBad(label, records, options ?? {});
  } finally {
    remove(dir);
  }
});

const digestHex = (value: string): string => sha256(value);

test('a storage port pages through the log, waits out a pending barrier and validates its reads', async () => {
  const dir = tempDir('port-pages');
  try {
    const file = join(dir, 'paged.json');
    const inner = createNodeStorage({ file });
    for (let index = 0; index < 5; index += 1) {
      await inner.append({
        epoch: 0, expectedPosition: null, body: { kind: 'host.decision.recorded', decision: { evaluationId: `e${index}`, effect: 'permit' } },
      });
    }
    const reads: unknown[] = [];
    const paged = wrapper(inner, {
      read: async (req: unknown) => {
        reads.push(req);
        return inner.read(req as Parameters<typeof inner.read>[0]);
      },
    });
    const ports = createHostStoragePorts({ port: paged, hostId: 'paged', readPageSize: 2 });
    await ports.ready;
    assert.equal(reads.length >= 3, true, 'a page size smaller than the log takes several reads');
    for (let index = 0; index < 5; index += 1) assert.equal(ports.decisions.get(`e${index}`)?.effect, 'permit');

    // A pending barrier is retried before the page is accepted.
    const pendingFile = join(dir, 'pending.json');
    const pendingInner = createNodeStorage({ file: pendingFile });
    await pendingInner.append({
      epoch: 0, expectedPosition: null, body: { kind: 'host.decision.recorded', decision: { evaluationId: 'pe', effect: 'permit' } },
    });
    let pendingOnce = true;
    const delayed = wrapper(pendingInner, {
      read: async (req: unknown) => {
        if (pendingOnce) {
          pendingOnce = false;
          return { records: [], position: 1 as never, appliedPosition: 0 as never, barrier: 'pending' };
        }
        return pendingInner.read(req as Parameters<typeof pendingInner.read>[0]);
      },
    });
    const waited = createHostStoragePorts({ port: delayed, hostId: 'waited', readPageSize: 2 });
    await waited.ready;
    assert.equal(waited.decisions.get('pe')?.effect, 'permit');

    // A barrier that never settles times out with a named refusal.
    const stuck = wrapper(pendingInner, {
      read: async () => ({ records: [], position: 1 as never, appliedPosition: 0 as never, barrier: 'pending' as const }),
    });
    const timedOut = createHostStoragePorts({ port: stuck, hostId: 'stuck', readTimeoutMs: 1 });
    await assert.rejects(timedOut.ready, (err: unknown) => {
      assert.equal(codeOf(err), HOST_ERRORS.STORAGE);
      assert.match(reason(err).message, /stayed pending/);
      return true;
    });

    const malformedPages: Array<Record<string, unknown>> = [
      { read: async () => null },
      { read: async () => ({ records: 'x', position: 0, appliedPosition: 0, barrier: 'satisfied' }) },
      { read: async () => ({ records: [null], position: 1, appliedPosition: 1, barrier: 'satisfied' }) },
      { read: async () => ({ records: [{ position: '1', digest: 'x', body: {} }], position: 1, appliedPosition: 1, barrier: 'satisfied' }) },
      { read: async () => ({ records: [{ position: 1, digest: 'x' }], position: 1, appliedPosition: 1, barrier: 'satisfied' }) },
      { read: async () => ({ records: [{ position: 5, digest: 'x', body: {} }], position: 1, appliedPosition: 1, barrier: 'satisfied' }) },
      { read: async () => ({ records: [{ position: 2, digest: 'x', body: {} }, { position: 2, digest: 'x', body: {} }], position: 2, appliedPosition: 2, barrier: 'satisfied' }) },
      { read: async () => ({ records: [{ position: 0, digest: 'x', body: {} }], position: 1, appliedPosition: 1, barrier: 'satisfied' }) },
      { read: async () => ({ records: [], position: '1', appliedPosition: 0, barrier: 'satisfied' }) },
      { read: async () => ({ records: [], position: 0, appliedPosition: 0, barrier: 'weird' }) },
      { position: async () => ({ position: 0, committedPosition: 0, appliedPosition: 0, epoch: -1 }) },
      { position: async () => ({ position: 0, committedPosition: 0, appliedPosition: 0, epoch: '0' }) },
    ];
    for (let index = 0; index < malformedPages.length; index += 1) {
      const port = wrapper(inner, malformedPages[index]!);
      const broken = createHostStoragePorts({ port, hostId: `broken-${index}`, readTimeoutMs: 1 });
      await assert.rejects(broken.ready, isCode(HOST_ERRORS.STORAGE));
    }

    const thrown = wrapper(inner, {
      read: async () => { throw new Error('read exploded'); },
    });
    const failedRead = createHostStoragePorts({ port: thrown, hostId: 'thrown' });
    await assert.rejects(failedRead.ready, (err: unknown) => {
      assert.equal(reason(err).message, 'read exploded');
      return true;
    });
    const thrownPosition = wrapper(inner, {
      position: async () => { throw new Error('position exploded'); },
    });
    const failedPosition = createHostStoragePorts({ port: thrownPosition, hostId: 'thrown-pos' });
    await assert.rejects(failedPosition.ready, (err: unknown) => {
      assert.equal(reason(err).message, 'position exploded');
      return true;
    });
  } finally {
    remove(dir);
  }
});
