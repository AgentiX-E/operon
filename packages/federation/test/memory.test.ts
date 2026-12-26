import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FEDERATION_CORTEX_DEFAULTS, FEDERATION_ERRORS, FEDERATION_HTTP_ROUTES,
  FEDERATION_MEMORY_DEFAULTS, FEDERATION_MEMORY_KINDS,
  FederationError, createFederationCortexMemoryBackend, createFederationMemory,
  createFederationServer, createSite,
} from '../dist/index.js';
import type {
  FederationMemoryBackend, FederationServerOptions,
} from '../dist/index.js';

const asValue = <T>(value: unknown): T => value as unknown as T;
const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<void> {
  let caught: unknown = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.equal(codeOf(caught), code);
}

/** Minimal deterministic session memory with the ingest/search contract shape. */
function sessionStore() {
  const sessions = new Map<string, string>();
  const ingest = (list: readonly { readonly id: string; readonly turns: readonly { readonly content: string }[] }[]) => {
    let duplicates = 0;
    let replaced = 0;
    const skipped: string[] = [];
    let turns = 0;
    for (const session of list) {
      turns += session.turns.length;
      const text = session.turns.map((turn) => turn.content).join('\n');
      if (text.trim().length === 0) {
        skipped.push(session.id);
        continue;
      }
      const previous = sessions.get(session.id);
      if (previous === undefined) sessions.set(session.id, text);
      else if (previous === text) duplicates += 1;
      else {
        sessions.set(session.id, text);
        replaced += 1;
      }
    }
    return { sessions: list.length, turns, skipped, duplicates, replaced };
  };
  const search = (query: string, options: { readonly limit: number }) => {
    const terms = query.toLowerCase().split(/\s+/).filter((term) => term.length > 0);
    const hits: Array<{ readonly text: string; readonly score?: number }> = [];
    for (const [, text] of sessions) {
      if (terms.some((term) => text.toLowerCase().includes(term))) hits.push({ text });
    }
    return hits.slice(0, options.limit);
  };
  return { ingest, search };
}

test('federation memory validates its site, options and request shapes', async () => {
  assert.deepEqual(FEDERATION_MEMORY_DEFAULTS, {
    defaultLimit: 8, maxLimit: 16, maxTokenChars: 256, maxOwnerChars: 256,
  });
  assert.deepEqual(FEDERATION_MEMORY_KINDS, { ENTRY: 'memory.entry', ERASE: 'memory.erase' });
  assert.equal(FEDERATION_HTTP_ROUTES.length, 10);
  const site = createSite();
  for (const badSite of [undefined, null, [], {}, { read: () => ({}) }]) {
    assert.throws(() => createFederationMemory(badSite), (error: unknown) =>
      codeOf(error) === FEDERATION_ERRORS.CONFIG);
  }
  for (const options of [
    null, 'x', { extra: 1 }, { backend: null }, { backend: {} },
    { backend: { recall: () => ({ items: [] }) } },
    { backend: { recall: () => ({ items: [] }), propose: () => null, erase: 1 } },
  ]) {
    assert.throws(() => createFederationMemory(site, options), (error: unknown) =>
      codeOf(error) === FEDERATION_ERRORS.CONFIG);
  }
  assert.equal(typeof createFederationMemory(site).propose, 'function');
  assert.equal(typeof createFederationMemory(site, {}).recall, 'function');
  const memory = createFederationMemory(site);
  const badPropose: unknown[] = [
    null, [], {}, { owner: 'o' }, { entry: { text: 'x' } }, { owner: '', entry: { text: 'x' } },
    { owner: 'o'.repeat(257), entry: { text: 'x' } }, { owner: 'o', entry: null },
    { owner: 'o', entry: { text: 'x', extra: 1 } }, { owner: 'o', entry: {} },
    { owner: 'o', entry: { id: 5, text: 'x' } }, { owner: 'o', entry: { id: '', text: 'x' } },
    { owner: 'o', entry: { id: 'i'.repeat(257), text: 'x' } },
    { owner: 'o', entry: { text: '' } }, { owner: 'o', entry: { text: 't'.repeat(2001) } },
    { owner: 'o', entry: { text: 'x' }, extra: true },
  ];
  for (const input of badPropose) await rejectsWith(memory.propose(input), FEDERATION_ERRORS.MEMORY_INPUT);
  const badRecall: unknown[] = [
    null, [], {}, { owner: 'o' }, { query: 'x' }, { owner: '', query: 'x' },
    { owner: 'o', query: '' }, { owner: 'o', query: 'q'.repeat(501) },
    { owner: 'o', query: 'x', limit: '1' }, { owner: 'o', query: 'x', limit: 0 },
    { owner: 'o', query: 'x', limit: 17 }, { owner: 'o', query: 'x', limit: 1.5 },
    { owner: 'o', query: 'x', extra: 1 },
  ];
  for (const input of badRecall) await rejectsWith(memory.recall(input), FEDERATION_ERRORS.MEMORY_INPUT);
  const badErase: unknown[] = [
    null, {}, { owner: 'o' }, { token: 't' }, { owner: '', token: 't' },
    { owner: 'o', token: '' }, { owner: 'o', token: 't'.repeat(257) },
    { owner: 'o', token: 't', ids: 'x' }, { owner: 'o', token: 't', ids: [] },
    { owner: 'o', token: 't', ids: Array.from({ length: 17 }, (_, index) => `i${index}`) },
    { owner: 'o', token: 't', ids: ['a', 'a'] }, { owner: 'o', token: 't', ids: [''] },
    { owner: 'o', token: 't', ids: [5] }, { owner: 'o', token: 't', extra: 1 },
  ];
  for (const input of badErase) await rejectsWith(memory.erase(input), FEDERATION_ERRORS.MEMORY_INPUT);
});

test('site-log memory stores, ranks, erases and follows replication and promotion', async () => {
  const home = createSite({ epoch: 1 });
  const mirror = createSite({ epoch: 1, role: 'mirror' });
  const homeMemory = createFederationMemory(home);
  const mirrorMemory = createFederationMemory(mirror);

  const first = await homeMemory.propose({ owner: 'tenant-a', entry: { text: 'alpha beta' } });
  assert.equal(first.admitted, true);
  assert.equal(first.reason, 'stored');
  assert.match(first.id ?? '', /^mem-[0-9a-f]{16}$/);
  assert.equal(Object.isFrozen(first), true);
  const duplicateText = await homeMemory.propose({ owner: 'tenant-a', entry: { text: 'alpha beta' } });
  assert.deepEqual(duplicateText, { admitted: false, id: first.id, reason: 'duplicate' });
  const explicit = await homeMemory.propose({ owner: 'tenant-a', entry: { id: 'gamma', text: 'gamma delta' } });
  assert.deepEqual(explicit, { admitted: true, id: 'gamma', reason: 'stored' });
  const duplicateId = await homeMemory.propose({ owner: 'tenant-a', entry: { id: 'gamma', text: 'other text' } });
  assert.deepEqual(duplicateId, { admitted: false, id: 'gamma', reason: 'duplicate' });
  const otherOwner = await homeMemory.propose({ owner: 'tenant-b', entry: { text: 'alpha beta' } });
  assert.equal(otherOwner.admitted, true);
  assert.notEqual(otherOwner.id, first.id);
  await homeMemory.propose({ owner: 'tenant-a', entry: { id: 'a-2', text: 'alpha only' } });
  await homeMemory.propose({ owner: 'tenant-a', entry: { id: 'z-9', text: 'alpha zulu' } });
  await homeMemory.propose({ owner: 'tenant-a', entry: { id: 'y-1', text: 'zeta one' } });
  await homeMemory.propose({ owner: 'tenant-a', entry: { id: 'y-2', text: 'zeta two' } });

  const ranked = await homeMemory.recall({ owner: 'tenant-a', query: 'alpha beta' });
  assert.deepEqual(ranked.items.map((item) => item.text), ['alpha beta', 'alpha only', 'alpha zulu']);
  assert.ok(ranked.items[0]!.score > ranked.items[1]!.score);
  assert.ok(ranked.items[1]!.score > ranked.items[2]!.score);
  assert.ok(ranked.items[2]!.score > 0);
  assert.deepEqual(ranked.items[0], {
    id: first.id, text: 'alpha beta', score: ranked.items[0]!.score, state: 'active',
  });
  assert.equal(Object.isFrozen(ranked.items[0]), true);
  const limited = await homeMemory.recall({ owner: 'tenant-a', query: 'alpha', limit: 1 });
  assert.equal(limited.items.length, 1);
  const ascending = await homeMemory.recall({ owner: 'tenant-a', query: 'zeta' });
  assert.deepEqual(ascending.items.map((item) => item.id), ['y-1', 'y-2']);
  // Equal scores order by id ascending; the one-term entry ranks first.
  const tied = await homeMemory.recall({ owner: 'tenant-a', query: 'alpha' });
  assert.deepEqual(tied.items.map((item) => item.id), ['a-2', first.id, 'z-9'].sort());
  const isolated = await homeMemory.recall({ owner: 'tenant-b', query: 'alpha' });
  assert.deepEqual(isolated.items.map((item) => item.id), [otherOwner.id]);
  const miss = await homeMemory.recall({ owner: 'tenant-a', query: 'zzz' });
  assert.deepEqual(miss.items, []);

  // Malformed memory rows never break the fold.
  home.append('not-an-object');
  home.append({ kind: 'other' });
  home.append({ kind: FEDERATION_MEMORY_KINDS.ENTRY, id: 5, text: 'x', owner: 'tenant-a' });
  home.append({ kind: FEDERATION_MEMORY_KINDS.ERASE, owner: 5, token: 't' });
  home.append({ kind: FEDERATION_MEMORY_KINDS.ERASE, owner: 'tenant-a', token: 7 });
  home.append({ kind: FEDERATION_MEMORY_KINDS.ERASE, owner: 'tenant-z', token: 'bad-ids', ids: ['x', 5] });
  const survived = await homeMemory.recall({ owner: 'tenant-a', query: 'alpha' });
  assert.equal(survived.items.length, 3);

  const erased = await homeMemory.erase({ owner: 'tenant-a', token: 'erase-1', ids: ['gamma'] });
  assert.deepEqual(erased, { erased: 1, replayed: false });
  const replayed = await homeMemory.erase({ owner: 'tenant-a', token: 'erase-1', ids: ['gamma'] });
  assert.deepEqual(replayed, { erased: 0, replayed: true });
  const afterErase = await homeMemory.recall({ owner: 'tenant-a', query: 'gamma' });
  assert.deepEqual(afterErase.items, []);
  const eraseAll = await homeMemory.erase({ owner: 'tenant-a', token: 'erase-all' });
  assert.deepEqual(eraseAll, { erased: 5, replayed: false });
  assert.deepEqual((await homeMemory.recall({ owner: 'tenant-a', query: 'alpha' })).items, []);
  // A re-proposed entry after an erasure is stored and visible again.
  const again = await homeMemory.propose({ owner: 'tenant-a', entry: { text: 'alpha again' } });
  assert.equal(again.admitted, true);
  assert.equal((await homeMemory.recall({ owner: 'tenant-a', query: 'alpha' })).items.length, 1);

  // Replicate every home entry to the mirror in commit order.
  for (const entry of home.entries()) mirror.accept(entry.reference, entry.content);
  assert.equal(mirror.entries().length, home.entries().length);
  assert.equal((await mirrorMemory.recall({ owner: 'tenant-a', query: 'alpha' })).items.length, 1);
  await rejectsWith(mirrorMemory.propose({ owner: 'tenant-a', entry: { text: 'nope' } }), FEDERATION_ERRORS.NOT_HOME);
  await rejectsWith(mirrorMemory.erase({ owner: 'tenant-a', token: 'mirror-erase' }), FEDERATION_ERRORS.NOT_HOME);

  // Promotion: the mirror becomes home and writes; the old home is fenced.
  mirror.assumeHome(2);
  home.assumeMirror(2);
  const promoted = await mirrorMemory.propose({ owner: 'tenant-a', entry: { text: 'after promotion' } });
  assert.equal(promoted.admitted, true);
  await rejectsWith(homeMemory.propose({ owner: 'tenant-a', entry: { text: 'stale' } }), FEDERATION_ERRORS.EPOCH_FENCED);
});

test('federation memory surfaces backend failures as named refusals', async () => {
  const site = createSite();
  const failing: FederationMemoryBackend = {
    recall: () => { throw new Error('recall down'); },
    propose: () => { throw new Error('propose down'); },
    erase: () => { throw new Error('erase down'); },
  };
  const broken = createFederationMemory(site, { backend: failing });
  await rejectsWith(broken.propose({ owner: 'o', entry: { text: 'x' } }), FEDERATION_ERRORS.MEMORY_FAILED);
  await rejectsWith(broken.recall({ owner: 'o', query: 'x' }), FEDERATION_ERRORS.MEMORY_FAILED);
  await rejectsWith(broken.erase({ owner: 'o', token: 't' }), FEDERATION_ERRORS.MEMORY_FAILED);
  const noErase = createFederationMemory(site, {
    backend: { recall: () => ({ items: [] }), propose: () => ({ admitted: true, id: null, reason: 'stored' }) },
  });
  await rejectsWith(noErase.erase({ owner: 'o', token: 't' }), FEDERATION_ERRORS.MEMORY_ERASE_UNSUPPORTED);
  const thrown = createFederationMemory(site, {
    backend: {
      recall: () => { throw new FederationError(FEDERATION_ERRORS.PARITY, 'parity'); },
      propose: () => ({ admitted: true, id: null, reason: 'stored' }),
      erase: () => { throw new FederationError(FEDERATION_ERRORS.SEQUENCE, 'sequence'); },
    },
  });
  await rejectsWith(thrown.recall({ owner: 'o', query: 'x' }), FEDERATION_ERRORS.PARITY);
  await rejectsWith(thrown.erase({ owner: 'o', token: 't' }), FEDERATION_ERRORS.SEQUENCE);
  const badDecision = createFederationMemory(site, {
    backend: { recall: () => ({ items: [] }), propose: () => asValue({ admitted: 'yes', id: null, reason: 'x' }) },
  });
  await rejectsWith(badDecision.propose({ owner: 'o', entry: { text: 'x' } }), FEDERATION_ERRORS.MEMORY_BACKEND);
  for (const recall of [null, {}, { items: 'x' }, { items: [null] }, { items: [{ id: 1, text: 'a', score: 1, state: 'active' }] }, { items: [{ id: 'a', text: 1, score: 1, state: 'active' }] }, { items: [{ id: 'a', text: 'a', score: '1', state: 'active' }] }, { items: [{ id: 'a', text: 'a', score: Number.NaN, state: 'active' }] }, { items: [{ id: 'a', text: 'a', score: 1, state: 'archived' }] }]) {
    const facade = createFederationMemory(site, {
      backend: { recall: () => asValue(recall), propose: () => ({ admitted: true, id: null, reason: 'stored' }) },
    });
    await rejectsWith(facade.recall({ owner: 'o', query: 'x' }), FEDERATION_ERRORS.MEMORY_BACKEND);
  }
  for (const outcome of [null, {}, { erased: -1, replayed: false }, { erased: 1.5, replayed: false }, { erased: 1, replayed: 'no' }]) {
    const facade = createFederationMemory(site, {
      backend: {
        recall: () => ({ items: [] }),
        propose: () => ({ admitted: true, id: null, reason: 'stored' }),
        erase: () => asValue(outcome),
      },
    });
    await rejectsWith(facade.erase({ owner: 'o', token: 't' }), FEDERATION_ERRORS.MEMORY_BACKEND);
  }
});

test('the cortex federation backend validates options and isolates owners', async () => {
  assert.deepEqual(FEDERATION_CORTEX_DEFAULTS, { idPrefix: 'cortex', maxPrefixChars: 64 });
  for (const options of [
    null, [], 'x', { extra: 1 }, { cortex: null }, { cortex: {} },
    { cortex: sessionStore(), idPrefix: '' }, { cortex: sessionStore(), idPrefix: 'p'.repeat(65) },
    { cortex: sessionStore(), idPrefix: 5 }, { cortex: sessionStore(), now: 'no' },
  ]) {
    assert.throws(() => createFederationCortexMemoryBackend(options), (error: unknown) =>
      codeOf(error) === FEDERATION_ERRORS.CONFIG);
  }
  const store = sessionStore();
  const shared = createFederationCortexMemoryBackend({ cortex: store, now: () => 7 });
  const stored = await shared.propose({ owner: 'o1', entry: { id: null, text: 'alpha beta' } });
  assert.equal(stored.admitted, true);
  assert.match(stored.id ?? '', /^cortex-[0-9a-f]{16}$/);
  assert.deepEqual(await shared.propose({ owner: 'o1', entry: { id: stored.id, text: 'alpha beta' } }),
    { admitted: false, id: stored.id, reason: 'duplicate' });
  assert.deepEqual(await shared.propose({ owner: 'o1', entry: { id: stored.id, text: 'gamma' } }),
    { admitted: false, id: stored.id, reason: 'replaced' });
  assert.deepEqual(await shared.propose({ owner: 'o1', entry: { id: 'empty', text: '  ' } }),
    { admitted: false, id: 'empty', reason: 'rejected' });
  assert.deepEqual(await shared.recall({ owner: 'o1', query: 'gamma', limit: 4 }),
    { items: [{ id: 'cortex:0', text: 'gamma', score: 0, state: 'active' }] });
  assert.equal(shared.erase, undefined);

  const seen: string[] = [];
  const factory = createFederationCortexMemoryBackend({
    cortex: (owner: string) => {
      seen.push(owner);
      return sessionStore();
    },
  });
  await factory.propose({ owner: 'o1', entry: { id: null, text: 'first owner' } });
  await factory.propose({ owner: 'o1', entry: { id: 's', text: 'first owner' } });
  await factory.propose({ owner: 'o1', entry: { id: 's', text: 'changed' } });
  await factory.propose({ owner: 'o2', entry: { id: 's', text: 'other owner' } });
  assert.deepEqual(seen, ['o1', 'o2']);
  const o2 = await factory.recall({ owner: 'o2', query: 'owner', limit: 4 });
  assert.deepEqual(o2.items.map((item) => item.text), ['other owner']);
  const o1 = await factory.recall({ owner: 'o1', query: 'changed', limit: 4 });
  assert.deepEqual(o1.items.map((item) => item.text), ['changed']);

  const broken = createFederationCortexMemoryBackend({ cortex: () => ({}) as never });
  let brokenError: unknown = null;
  try {
    await broken.recall({ owner: 'o', query: 'x', limit: 1 });
  } catch (error) {
    brokenError = error;
  }
  assert.equal(codeOf(brokenError), FEDERATION_ERRORS.MEMORY_BACKEND);

  // Injected through the memory facade, the cortex backend has no erasure.
  const facade = createFederationMemory(createSite(), { backend: shared });
  await rejectsWith(facade.erase({ owner: 'o1', token: 't' }), FEDERATION_ERRORS.MEMORY_ERASE_UNSUPPORTED);
});

test('federation HTTP exposes memory routes over a real loopback listener', async () => {
  const site = createSite({ epoch: 1 });
  const server = createFederationServer({ site });
  const address = await server.listen();
  const post = (path: string, body: unknown, raw = false) => fetch(`${address.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: raw ? String(body) : JSON.stringify(body),
  }).then(async (response) => ({ status: response.status, body: await response.json() as Record<string, unknown> }));
  try {
    const proposal = await post('/federation/memory/propose', { owner: 'o1', entry: { id: 'm1', text: 'wire memory' } });
    assert.equal(proposal.status, 200);
    assert.deepEqual(proposal.body, { ok: true, admitted: true, id: 'm1', reason: 'stored' });
    const recall = await post('/federation/memory/recall', { owner: 'o1', query: 'wire' });
    assert.equal(recall.status, 200);
    const recallItems = recall.body.items as Array<{ id: string; text: string; score: number; state: string }>;
    assert.equal(recall.body.ok, true);
    assert.equal(recallItems.length, 1);
    assert.equal(recallItems[0]!.id, 'm1');
    assert.equal(recallItems[0]!.text, 'wire memory');
    assert.equal(recallItems[0]!.state, 'active');
    assert.ok(recallItems[0]!.score > 0);
    const erase = await post('/federation/memory/erase', { owner: 'o1', token: 'e1' });
    assert.equal(erase.status, 200);
    assert.deepEqual(erase.body, { ok: true, erased: 1, replayed: false });

    const badJson = await post('/federation/memory/propose', '{broken', true);
    assert.equal(badJson.status, 400);
    assert.equal(badJson.body.code, FEDERATION_ERRORS.MEMORY_INPUT);
    const badShape = await post('/federation/memory/recall', { owner: 'o1', query: '' });
    assert.equal(badShape.status, 400);
    assert.equal(badShape.body.code, FEDERATION_ERRORS.MEMORY_INPUT);
    const emptyBody = await post('/federation/memory/erase', '');
    assert.equal(emptyBody.status, 400);
    assert.equal(emptyBody.body.code, FEDERATION_ERRORS.MEMORY_INPUT);
    const wrongMethod = await fetch(`${address.url}/federation/memory/recall`);
    assert.equal(wrongMethod.status, 405);
    assert.equal((await wrongMethod.json() as { code: string }).code, FEDERATION_ERRORS.METHOD_NOT_ALLOWED);

    // An injected cortex backend answers through the same routes.
    const cortex = createFederationCortexMemoryBackend({ cortex: sessionStore() });
    const injectedSite = createSite({ epoch: 1 });
    const injected = createFederationServer({ site: injectedSite, memory: { backend: cortex } });
    const injectedAddress = await injected.listen();
    try {
      const stored = await fetch(`${injectedAddress.url}/federation/memory/propose`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ owner: 'o1', entry: { text: 'cortex wire' } }),
      });
      assert.equal(stored.status, 200);
      assert.equal((await stored.json() as { admitted: boolean }).admitted, true);
      const recalled = await fetch(`${injectedAddress.url}/federation/memory/recall`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ owner: 'o1', query: 'cortex' }),
      });
      assert.equal(recalled.status, 200);
      assert.equal((await recalled.json() as { items: Array<{ text: string }> }).items[0]?.text, 'cortex wire');
      const erased = await fetch(`${injectedAddress.url}/federation/memory/erase`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ owner: 'o1', token: 't' }),
      });
      assert.equal(erased.status, 501);
      assert.equal((await erased.json() as { code: string }).code, FEDERATION_ERRORS.MEMORY_ERASE_UNSUPPORTED);
    } finally {
      await injected.closeNow();
    }
    assert.throws(() => createFederationServer(asValue<FederationServerOptions>({ site: injectedSite, memory: null })),
      (error: unknown) => codeOf(error) === FEDERATION_ERRORS.CONFIG);

    // A mirror serves memory reads from its replicated log and refuses writes.
    const mirror = createSite({ epoch: 1, role: 'mirror' });
    const mirrored = createFederationServer({ site: mirror });
    const mirroredAddress = await mirrored.listen();
    try {
      for (const entry of site.entries()) {
        mirror.accept(entry.reference, entry.content);
      }
      const read = await fetch(`${mirroredAddress.url}/federation/memory/recall`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ owner: 'o1', query: 'wire' }),
      });
      assert.equal(read.status, 200);
      const write = await fetch(`${mirroredAddress.url}/federation/memory/propose`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ owner: 'o1', entry: { text: 'mirror write' } }),
      });
      assert.equal(write.status, 409);
      assert.equal((await write.json() as { code: string }).code, FEDERATION_ERRORS.NOT_HOME);
    } finally {
      await mirrored.closeNow();
    }
  } finally {
    await server.closeNow();
  }
});

test('federation memory hybrid recall fuses an injected embedder with BM25', async () => {
  const site = createSite({ epoch: 1 });
  const backend: FederationMemoryBackend = {
    recall: () => ({ items: [] }),
    propose: () => ({ admitted: true, id: 'b', reason: 'stored' }),
  };
  for (const options of [
    { embedder: {} },
    { embedder: 'x' },
    { backend, embedder: { embed: async () => [] } },
  ]) {
    assert.throws(
      () => createFederationMemory(site, options),
      (error: unknown) => codeOf(error) === FEDERATION_ERRORS.CONFIG,
    );
  }
  assert.equal(typeof createFederationMemory(site, { backend, embedder: null }).recall, 'function');
  assert.equal(typeof createFederationMemory(site, { embedder: null }).recall, 'function');
  let calls = 0;
  const embedder = {
    async embed(texts: readonly string[]) {
      calls += 1;
      return texts.map((text) => (text.includes('dinner') || text === 'meal' ? [1, 0] : [0.6, 0.8]));
    },
  };
  const memory = createFederationMemory(site, { embedder });
  await memory.propose({ owner: 'o1', entry: { id: 'meal', text: 'we had dinner together' } });
  await memory.propose({ owner: 'o1', entry: { id: 'party', text: 'the dance was loud' } });
  const recalled = await memory.recall({ owner: 'o1', query: 'meal' });
  assert.equal(recalled.items[0]!.id, 'meal');
  assert.equal(recalled.items.some((item) => item.id === 'party'), true);
  assert.equal(calls, 1);
  await memory.recall({ owner: 'o1', query: 'meal' });
  assert.equal(calls, 1);
  const broken = createFederationMemory(site, {
    embedder: { embed: async () => { throw new Error('down'); } },
  });
  await rejectsWith(broken.recall({ owner: 'o1', query: 'meal' }), FEDERATION_ERRORS.MEMORY_FAILED);
});
