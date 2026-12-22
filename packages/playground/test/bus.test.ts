import test from 'node:test';
import assert from 'node:assert/strict';
import { PLAYGROUND_ERRORS, createTransport, createSelectionClient, SELECTION_ACTION, SELECTION_PATH } from '../dist/index.js';
import { startServer } from './server.ts';

const code = (expected: string) => (error: unknown): boolean => {
  const failure = error as { code?: unknown; message?: string } | null | undefined;
  assert.equal(failure?.code, expected, `expected ${expected}, got ${failure?.code}: ${failure?.message}`);
  return true;
};
const bad = (value: unknown): never => value as never;

test('a selection is published through the action path and remembered locally', async () => {
  const server = await startServer(() => ({ status: 202, body: { forwarded: true, opId: 'op-1' } }));
  try {
    assert.equal(SELECTION_ACTION, 'view.select');
    assert.equal(SELECTION_PATH, '/gateway/actions');
    const transport = createTransport({ baseUrl: server.url, session: 'sess-1' });
    const client = createSelectionClient({ transport, session: 'sess-1' });
    assert.equal(client.currentSelection('v-1'), null);
    const receipt = await client.select({ viewId: 'v-1', selection: { node: 'do.0' } });
    assert.equal(receipt.viewId, 'v-1');
    assert.deepEqual(receipt.selection, { node: 'do.0' });
    assert.match(receipt.digest, /^[0-9a-f]{8}$/);
    assert.equal((receipt.response as { forwarded?: unknown }).forwarded, true);
    assert.deepEqual(client.currentSelection('v-1'), receipt);
    const sent = server.requests[0]!;
    assert.equal(sent.path, '/gateway/actions');
    assert.equal(sent.headers['x-operon-session'], 'sess-1');
    const sentBody = sent.body as Record<string, unknown>;
    assert.deepEqual(sentBody, {
      actionId: 'view.select',
      resource: { type: 'view', id: 'v-1' },
      args: { viewId: 'v-1', selection: { node: 'do.0' } },
    });
    for (const key of ['decision', 'effect', 'policy', 'policies', 'obligations']) {
      assert.equal(key in sentBody, false);
    }
  } finally {
    await server.close();
  }
});

test('a publisher cannot retract what it published', async () => {
  const transport = createTransport({ baseUrl: 'http://127.0.0.1:1', session: 'sess-1', fetchImpl: async () => { throw new Error('unused'); } });
  const client = createSelectionClient({ transport, session: 'sess-1' });
  await assert.rejects(client.select({ viewId: 'v-1', selection: bad(null) }), code(PLAYGROUND_ERRORS.BUS));
  await assert.rejects(client.select({ viewId: 'v-1', selection: {} }), code(PLAYGROUND_ERRORS.BUS));
  await assert.rejects(client.select({ viewId: 'v-1', selection: bad([]) }), code(PLAYGROUND_ERRORS.BUS));
  await assert.rejects(client.select({ viewId: '', selection: { a: 1 } }), code(PLAYGROUND_ERRORS.BUS));
});

test('selection client configuration is validated', () => {
  assert.throws(() => createSelectionClient(bad({ transport: null, session: 's' })), code(PLAYGROUND_ERRORS.CONFIG));
  assert.throws(() => createSelectionClient(bad(null)), code(PLAYGROUND_ERRORS.CONFIG));
  const transport = createTransport({ baseUrl: 'http://x.test', fetchImpl: async () => new Response('{}') });
  assert.throws(() => createSelectionClient({ transport, session: 'Bearer x' }), code(PLAYGROUND_ERRORS.TOKEN));
  assert.throws(() => createSelectionClient({ transport, session: 's', actionId: '' }), code(PLAYGROUND_ERRORS.CONFIG));
  const custom = createSelectionClient({ transport, session: 's', actionId: 'custom.select' });
  assert.equal(typeof custom.select, 'function');
});
