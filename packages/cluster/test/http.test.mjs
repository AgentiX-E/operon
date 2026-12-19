import test from 'node:test';
import assert from 'node:assert/strict';
import { CLUSTER_ERRORS, PROBLEM_CONTENT_TYPE, createCluster, createClusterServer } from '../src/index.mjs';

const token = { authorization: 'Bearer ok' };
const verify = async () => ({ sub: 'u1', tenant: 'acme', scopes: ['read', 'admin'] });

const listen = async (cluster) => {
  const server = createClusterServer({ cluster });
  const address = await server.listen();
  return { server, address };
};

test('createClusterServer requires a cluster with handle()', () => {
  assert.throws(() => createClusterServer({}), TypeError);
  assert.throws(() => createClusterServer(), TypeError);
});

test('real HTTP requests round-trip envelopes, problems and SSE frames', async () => {
  let calls = 0;
  const cluster = createCluster({
    verify,
    position: () => 33,
    ports: {
      workflows: {
        getRun: () => ({ state: 'running' }),
        createRun: () => { calls += 1; return { runId: 'r-1' }; },
      },
      sandbox: {
        stream: () => ({
          sse: [
            { seq: 1, type: 'run.step', data: { n: 1 } },
            { seq: 2, type: 'run.finished', data: { ok: true } },
          ],
        }),
      },
    },
  });
  const { server, address } = await listen(cluster);
  try {
    const read = await fetch(`${address.url}/workflows/runs/r-9`, { headers: token });
    assert.equal(read.status, 200);
    assert.equal(read.headers.get('content-type'), 'application/json');
    const readBody = await read.json();
    assert.deepEqual(readBody.results, [{ state: 'running' }]);
    assert.equal(readBody.applied, 33);

    const write = await fetch(`${address.url}/workflows/ns/name/ref/runs`, {
      method: 'POST',
      headers: { ...token, 'content-type': 'application/json', 'idempotency-key': 'k-http' },
      body: JSON.stringify({ expectedLsn: 1 }),
    });
    assert.equal(write.status, 200);
    assert.deepEqual((await write.json()).results, [{ runId: 'r-1' }]);
    const replay = await fetch(`${address.url}/workflows/ns/name/ref/runs`, {
      method: 'POST',
      headers: { ...token, 'content-type': 'application/json', 'idempotency-key': 'k-http' },
      body: JSON.stringify({ expectedLsn: 1 }),
    });
    assert.equal((await replay.json()).checks.idempotentDuplicate, true);
    assert.equal(calls, 1);

    const emptyBody = await fetch(`${address.url}/workflows/ns/name/ref/runs`, {
      method: 'POST', headers: { ...token },
    });
    assert.equal(emptyBody.status, 400);
    assert.equal((await emptyBody.json()).code, CLUSTER_ERRORS.IDEMPOTENCY_REQUIRED);

    const badJson = await fetch(`${address.url}/workflows/ns/name/ref/runs`, {
      method: 'POST', headers: token, body: '{not json',
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.headers.get('content-type'), PROBLEM_CONTENT_TYPE);
    assert.equal((await badJson.json()).code, CLUSTER_ERRORS.BODY_INVALID);

    const stream = await fetch(`${address.url}/sandbox/stream`, {
      headers: { ...token, 'Last-Event-ID': '1' },
    });
    assert.equal(stream.status, 200);
    assert.equal(stream.headers.get('content-type'), 'text/event-stream');
    const text = await stream.text();
    assert.equal(text.includes('id: 1'), false);
    assert.match(text, /id: 2\nevent: run\.finished/);

    const head = await fetch(`${address.url}/sandbox/stream`, { method: 'HEAD', headers: token });
    assert.equal(head.status, 405);

    const unknown = await fetch(`${address.url}/no-such-route`, { headers: token });
    assert.equal(unknown.status, 404);
    assert.equal((await unknown.json()).code, CLUSTER_ERRORS.ROUTE_UNKNOWN);
  } finally {
    await server.close();
  }
});

test('an unexpected exception in handle becomes an internal problem document', async () => {
  const broken = { handle: async () => { throw new Error('socket exploded'); } };
  const server = createClusterServer({ cluster: broken, port: 0 });
  const address = await server.listen();
  try {
    const response = await fetch(`${address.url}/anything`);
    assert.equal(response.status, 500);
    assert.equal(response.headers.get('content-type'), PROBLEM_CONTENT_TYPE);
    assert.equal((await response.json()).code, CLUSTER_ERRORS.INTERNAL);
  } finally {
    await server.close();
  }
});
