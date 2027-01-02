import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NODE_ERRORS, NODE_SESSION_PATHS, createNodeServer, createNodeSessionHost, createNodeStorage,
} from '../dist/index.js';

const post = async (url: string, body: unknown, raw = false) => {
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: raw ? body as string : JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() as Record<string, unknown> };
};

const memoryHost = () => ({
  provider: {
    recall: async (request: { context: Record<string, unknown> }) => ({
      items: [{ id: 'm', text: JSON.stringify(request.context) }],
    }),
    propose: async () => ({ admitted: true }),
  },
  issueTicket: async () => ({ schema: 'operon.memory.ticket/1', token: 't' }),
});

const wiredServer = async () => {
  const server = createNodeServer({
    storage: createNodeStorage(),
    session: createNodeSessionHost({ memory: memoryHost() as never }),
  });
  return { server, address: await server.listen() };
};

test('turn and recall routes persist turns and pass session context into memory', async () => {
  const { server, address } = await wiredServer();
  try {
    const turn = await post(`${address.url}${NODE_SESSION_PATHS.turn}`, {
      sessionId: 'session-http', role: 'user', text: 'hello',
    });
    assert.equal(turn.status, 200);
    assert.equal((turn.json.turn as { ordinal: number }).ordinal, 0);

    const recall = await post(`${address.url}${NODE_SESSION_PATHS.recall}`, {
      sessionId: 'session-http', query: 'hello', scope: 'session',
    });
    assert.equal(recall.status, 200);
    const result = recall.json.result as { context: Record<string, unknown>; recalled: { items: unknown[] } };
    assert.deepEqual(result.context, { sessionId: 'session-http', scope: 'session', beforeTurn: 1 });
    assert.equal(result.recalled.items.length, 1);
  } finally {
    await server.close();
  }
});

test('summary route reports turn counts and refuses missing session ids', async () => {
  const { server, address } = await wiredServer();
  try {
    await post(`${address.url}${NODE_SESSION_PATHS.turn}`, {
      sessionId: 'session-summary', role: 'user', text: 'hello',
    });
    const summaryResponse = await fetch(
      `${address.url}${NODE_SESSION_PATHS.summary}?sessionId=session-summary`,
    );
    assert.equal(summaryResponse.status, 200);
    const summary = await summaryResponse.json() as { ok: boolean; summary: { turns: number } };
    assert.equal(summary.ok, true);
    assert.equal(summary.summary.turns, 1);

    const emptySummary = await fetch(`${address.url}${NODE_SESSION_PATHS.summary}`);
    assert.equal(emptySummary.status, 400);
    assert.equal((await emptySummary.json() as { code: string }).code, NODE_ERRORS.SESSION_INPUT);
  } finally {
    await server.close();
  }
});

test('turn route rejects malformed json and missing fields with SESSION_INPUT', async () => {
  const { server, address } = await wiredServer();
  try {
    const badJson = await post(`${address.url}${NODE_SESSION_PATHS.turn}`, '{nope', true);
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.code, NODE_ERRORS.SESSION_INPUT);

    const badTurn = await post(`${address.url}${NODE_SESSION_PATHS.turn}`, { sessionId: 's' });
    assert.equal(badTurn.status, 400);
    assert.equal(badTurn.json.code, NODE_ERRORS.SESSION_INPUT);
  } finally {
    await server.close();
  }
});

test('recall and summary routes validate their inputs', async () => {
  const { server, address } = await wiredServer();
  try {
    const badRecall = await post(`${address.url}${NODE_SESSION_PATHS.recall}`, { sessionId: 's' });
    assert.equal(badRecall.status, 400);
    assert.equal(badRecall.json.code, NODE_ERRORS.SESSION_INPUT);

    const badSummary = await fetch(`${address.url}${NODE_SESSION_PATHS.summary}?sessionId=bad%20id`);
    assert.equal(badSummary.status, 400);
    assert.equal((await badSummary.json() as { code: string }).code, NODE_ERRORS.SESSION_INPUT);
  } finally {
    await server.close();
  }
});

test('session routes refuse wrong methods with 405', async () => {
  const { server, address } = await wiredServer();
  try {
    assert.equal((await fetch(`${address.url}${NODE_SESSION_PATHS.turn}`)).status, 405);
    assert.equal((await fetch(`${address.url}${NODE_SESSION_PATHS.recall}`)).status, 405);
    assert.equal((await post(`${address.url}${NODE_SESSION_PATHS.summary}`, {})).status, 405);
  } finally {
    await server.close();
  }
});

test('an unwired server answers 501 for all session routes', async () => {
  const unwired = createNodeServer({ storage: createNodeStorage() });
  const unwiredAddress = await unwired.listen();
  try {
    const turn = await post(`${unwiredAddress.url}${NODE_SESSION_PATHS.turn}`, { sessionId: 's' });
    assert.equal(turn.status, 501);
    assert.equal(turn.json.code, NODE_ERRORS.SESSION_UNWIRED);
    const recall = await post(`${unwiredAddress.url}${NODE_SESSION_PATHS.recall}`, { sessionId: 's' });
    assert.equal(recall.status, 501);
    assert.equal(recall.json.code, NODE_ERRORS.SESSION_UNWIRED);
    const summary = await fetch(`${unwiredAddress.url}${NODE_SESSION_PATHS.summary}?sessionId=s`);
    assert.equal(summary.status, 501);
    assert.equal((await fetch(`${unwiredAddress.url}${NODE_SESSION_PATHS.summary}`)).status, 501);
  } finally {
    await unwired.close();
  }
});

test('a failing host maps to 502 SESSION_FAILED and a malformed host shape is refused at construction', async () => {
  const storage = createNodeStorage();
  assert.throws(
    () => createNodeServer({ storage, session: { turn: () => null } }),
    (error) => (error as { code?: string }).code === NODE_ERRORS.CONFIG,
  );
  const failing = createNodeServer({
    storage,
    session: {
      turn: () => Promise.reject(new Error('boom')),
      recall: () => Promise.reject(new Error('boom')),
      summary: () => { throw new Error('boom'); },
    },
  });
  const failingAddress = await failing.listen();
  try {
    const turn = await post(`${failingAddress.url}${NODE_SESSION_PATHS.turn}`, {
      sessionId: 's', role: 'user', text: 'x',
    });
    assert.equal(turn.status, 502);
    assert.equal(turn.json.code, NODE_ERRORS.SESSION_FAILED);
    const recall = await post(`${failingAddress.url}${NODE_SESSION_PATHS.recall}`, {
      sessionId: 's', query: 'q',
    });
    assert.equal(recall.status, 502);
    assert.equal(recall.json.code, NODE_ERRORS.SESSION_FAILED);
    const summary = await fetch(`${failingAddress.url}${NODE_SESSION_PATHS.summary}?sessionId=s`);
    assert.equal(summary.status, 502);
  } finally {
    await failing.close();
  }
});
