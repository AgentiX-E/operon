import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePerceptionEnvelope } from '@agentix-e/operon-specs';
import {
  NODE_ERRORS, NODE_PROACTIVE_PATHS, createNodeProactiveAuthority, createNodeServer,
  createNodeStorage, hash,
} from '../dist/index.js';

const envelope = normalizePerceptionEnvelope({
  schema: 'operon.perception/1', tick: 1, url: 'https://example.test/app', title: 'App',
  visibility: 'full', text: 'deploy status ready', truncated: false,
  changes: {
    text: { added: ['deploy status ready'], removed: [], updated: [] },
    controls: [{ ref: 'c1', name: 'deploy' }],
  },
  keyframe: null,
  signals: { domChanged: true, frameChanged: false, nodeCount: 5, htmlBytes: 128 },
}, hash);

const opId = (n: number): string => n.toString(16).padStart(64, '0');
const consultBody = (n: number, extra: Record<string, unknown> = {}): string => JSON.stringify({
  opId: opId(n),
  request: {
    schema: 'operon.proactive.request/1',
    envelope,
    message: 'open loop: deploy status ready',
    confidence: 0.9,
  },
  ...extra,
});

const post = async (url: string, body: string, headers: Record<string, string> = {}) => {
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body,
  });
  return { status: response.status, json: await response.json() as Record<string, unknown> };
};

test('http routes mount the proactive authority with closed errors', async () => {
  assert.deepEqual(NODE_PROACTIVE_PATHS, {
    consult: '/node/proactive/consult', spoken: '/node/proactive/spoken',
  });
  const storage = createNodeStorage();
  const proactive = createNodeProactiveAuthority({ storage, maxCached: 8 });
  const server = createNodeServer({ storage, proactive });
  const address = await server.listen();
  try {
    const ok = await post(`${address.url}${NODE_PROACTIVE_PATHS.consult}`, consultBody(1));
    assert.equal(ok.status, 200);
    const result = ok.json.result as { authority: number; decision: { status: string }; replayed: boolean };
    assert.equal(result.decision.status, 'speak');
    assert.equal(result.authority, 1);
    assert.equal(result.replayed, false);

    const replay = await post(`${address.url}${NODE_PROACTIVE_PATHS.consult}`, consultBody(1));
    assert.equal((replay.json.result as { replayed: boolean }).replayed, true);

    const stale = await post(
      `${address.url}${NODE_PROACTIVE_PATHS.consult}`, consultBody(2, { expectedAuthority: 99 }),
    );
    assert.equal(stale.status, 409);
    assert.equal(stale.json.code, 'E_AGENT_HOST_AUTHORITY_STALE');

    const badJson = await post(`${address.url}${NODE_PROACTIVE_PATHS.consult}`, '{nope');
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.code, NODE_ERRORS.PROACTIVE_INPUT);

    const badShape = await post(`${address.url}${NODE_PROACTIVE_PATHS.consult}`, JSON.stringify({ opId: 'x' }));
    assert.equal(badShape.status, 400);
    assert.equal(badShape.json.code, NODE_ERRORS.PROACTIVE_INPUT);

    const malformedRequest = await post(
      `${address.url}${NODE_PROACTIVE_PATHS.consult}`, JSON.stringify({ opId: opId(3), request: {} }),
    );
    assert.equal(malformedRequest.status, 400);
    assert.equal(malformedRequest.json.code, NODE_ERRORS.PROACTIVE_INPUT);

    const spoken = await post(
      `${address.url}${NODE_PROACTIVE_PATHS.spoken}`, JSON.stringify({ envelopeDigest: 'a'.repeat(64) }),
    );
    assert.equal(spoken.status, 200);
    assert.equal((spoken.json.result as { spoken: boolean }).spoken, true);

    const wrongMethod = await fetch(`${address.url}${NODE_PROACTIVE_PATHS.consult}`);
    assert.equal(wrongMethod.status, 405);
    const wrongSpoken = await fetch(`${address.url}${NODE_PROACTIVE_PATHS.spoken}`);
    assert.equal(wrongSpoken.status, 405);
  } finally {
    await server.close();
  }
});

test('unwired proactive routes refuse with 501 and invalid authorities fail construction', async () => {
  const storage = createNodeStorage();
  assert.throws(
    () => createNodeServer({ storage, proactive: { decide: () => null } }),
    (error) => (error as { code?: string }).code === NODE_ERRORS.CONFIG,
  );
  const server = createNodeServer({ storage });
  const address = await server.listen();
  try {
    const consult = await post(`${address.url}${NODE_PROACTIVE_PATHS.consult}`, consultBody(1));
    assert.equal(consult.status, 501);
    assert.equal(consult.json.code, NODE_ERRORS.PROACTIVE_UNWIRED);
    const spoken = await post(
      `${address.url}${NODE_PROACTIVE_PATHS.spoken}`, JSON.stringify({ envelopeDigest: 'a'.repeat(64) }),
    );
    assert.equal(spoken.status, 501);
  } finally {
    await server.close();
  }
});

test('a raising proactive authority answers 502 without leaking internals', async () => {
  const storage = createNodeStorage();
  const server = createNodeServer({
    storage,
    proactive: {
      decide: () => Promise.reject(new Error('boom')),
      markSpoken: () => Promise.reject(new Error('boom')),
    },
  });
  const address = await server.listen();
  try {
    const consult = await post(`${address.url}${NODE_PROACTIVE_PATHS.consult}`, consultBody(1));
    assert.equal(consult.status, 502);
    assert.equal(consult.json.code, NODE_ERRORS.PROACTIVE_FAILED);
    assert.equal(consult.json.message, 'the proactive authority raised');
  } finally {
    await server.close();
  }
});
