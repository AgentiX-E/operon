import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NODE_ERRORS, NODE_SESSION_DEFAULTS, NODE_SESSION_PATHS, createNodeSessionHost,
  nodeSessionRecallRequestInvalid, nodeSessionTurnRequestInvalid,
} from '../dist/index.js';

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

const recordingMemory = () => {
  const requests: Record<string, unknown>[] = [];
  const memory = {
    provider: {
      recall: async (request: Record<string, unknown>) => {
        requests.push(request);
        return { items: [{ id: 'm1', text: 'remembered' }] };
      },
    },
    issueTicket: async () => ({ schema: 'operon.memory.ticket/1', token: 't' }),
  };
  return { memory, requests };
};

test('session host validators and options are closed', async () => {
  assert.deepEqual(NODE_SESSION_PATHS, {
    turn: '/node/session/turn', recall: '/node/session/recall', summary: '/node/session/summary',
  });
  assert.deepEqual(NODE_SESSION_DEFAULTS, { limit: 8 });
  assert.equal(nodeSessionTurnRequestInvalid({ sessionId: 's', role: 'user', text: 'hi' }), null);
  assert.equal(typeof nodeSessionTurnRequestInvalid(null), 'string');
  assert.equal(typeof nodeSessionTurnRequestInvalid({ role: 'user', text: 'hi' }), 'string');
  assert.equal(typeof nodeSessionTurnRequestInvalid({ sessionId: 's', role: 'user' }), 'string');
  assert.equal(typeof nodeSessionTurnRequestInvalid({ sessionId: 's', text: 'hi' }), 'string');
  const digest = 'a'.repeat(64);
  assert.equal(nodeSessionRecallRequestInvalid({ sessionId: 's', query: 'q' }), null);
  assert.equal(nodeSessionRecallRequestInvalid({
    sessionId: 's', query: 'q', scope: 'session', limit: 4, ticket: null,
  }), null);
  assert.equal(nodeSessionRecallRequestInvalid({
    sessionId: 's', query: 'q', ticket: { schema: 'operon.memory.ticket/1', token: 't' },
  }), null);
  assert.equal(typeof nodeSessionRecallRequestInvalid(null), 'string');
  assert.equal(typeof nodeSessionRecallRequestInvalid({ sessionId: 's', query: 'q', extra: 1 }), 'string');
  assert.equal(typeof nodeSessionRecallRequestInvalid({ query: 'q' }), 'string');
  assert.equal(typeof nodeSessionRecallRequestInvalid({ sessionId: 's', query: '  ' }), 'string');
  assert.equal(typeof nodeSessionRecallRequestInvalid({ sessionId: 's', query: 'x'.repeat(513) }), 'string');
  assert.equal(typeof nodeSessionRecallRequestInvalid({ sessionId: 's', query: 'q', scope: 'global' }), 'string');
  assert.equal(typeof nodeSessionRecallRequestInvalid({ sessionId: 's', query: 'q', limit: 0 }), 'string');
  assert.equal(typeof nodeSessionRecallRequestInvalid({ sessionId: 's', query: 'q', limit: 65 }), 'string');
  assert.equal(typeof nodeSessionRecallRequestInvalid({ sessionId: 's', query: 'q', limit: 1.5 }), 'string');
  for (const ticket of [5, {}, { schema: 'bad', token: 't' }, { schema: 'operon.memory.ticket/1', token: ' ' },
    { schema: 'operon.memory.ticket/1', token: 't', extra: digest }]) {
    assert.equal(typeof nodeSessionRecallRequestInvalid({ sessionId: 's', query: 'q', ticket }), 'string');
  }
  const config = (error: unknown): boolean => {
    assert.equal(codeOf(error), NODE_ERRORS.CONFIG);
    return true;
  };
  assert.throws(() => createNodeSessionHost(null), config);
  assert.throws(() => createNodeSessionHost({ extra: 1 }), config);
  assert.throws(() => createNodeSessionHost({ ledger: { append: () => null } }), config);
  assert.throws(() => createNodeSessionHost({ memory: { provider: {} } }), config);
  assert.throws(() => createNodeSessionHost({ memory: 7 }), config);
});

test('turn appends ordered turns and summary reports ledger state', async () => {
  const host = createNodeSessionHost();
  const first = await host.turn({ sessionId: 'session-1', role: 'user', text: 'hello' }) as {
    ordinal: number; digest: string; at: number;
  };
  assert.equal(first.ordinal, 0);
  assert.match(first.digest, /^[0-9a-f]{64}$/);
  const second = await host.turn({
    sessionId: 'session-1', role: 'assistant', text: 'hi there', ordinal: 1, at: 42,
    origin: 'node', meta: { agentId: 'a1' }, skillRef: { skillId: 'sk', op: 'read' },
  }) as { ordinal: number; at: number };
  assert.equal(second.ordinal, 1);
  assert.equal(second.at, 42);
  const summary = host.summary('session-1') as Record<string, unknown>;
  assert.equal(summary.turns, 2);
  assert.equal(summary.pending, 2);
  assert.equal(summary.nextOrdinal, 2);
  assert.equal(summary.lastAt, 42);
  const unknown = host.summary('session-unknown') as Record<string, unknown>;
  assert.deepEqual(unknown, {
    sessionId: 'session-unknown', turns: 0, pending: 0, nextOrdinal: 0, lastDigest: null, lastAt: null,
  });
  const input = (error: unknown): boolean => {
    assert.equal(codeOf(error), NODE_ERRORS.SESSION_INPUT);
    return true;
  };
  await assert.rejects(host.turn(null), input);
  await assert.rejects(host.turn({ sessionId: 'session-1', role: 'ghost', text: 'x' }), input);
  assert.throws(() => host.summary('bad id'), input);
  assert.throws(() => host.summary('user@example.com'), input);
});

test('session recall carries the closed context before the next turn', async () => {
  const { memory, requests } = recordingMemory();
  const host = createNodeSessionHost({ memory: memory as never });
  await host.turn({ sessionId: 'session-2', role: 'user', text: 'first' });
  const recalled = await host.recall({ sessionId: 'session-2', query: 'first' }) as {
    sessionId: string; context: Record<string, unknown>; recalled: { items: unknown[] };
  };
  assert.equal(recalled.sessionId, 'session-2');
  assert.deepEqual(recalled.context, { sessionId: 'session-2', scope: 'all', beforeTurn: 1 });
  assert.equal(recalled.recalled.items.length, 1);
  const request = requests[0] as Record<string, unknown>;
  assert.equal(request.contract, 'operon.memory.provider');
  assert.equal(request.scope, 'remote');
  assert.equal(request.query, 'first');
  assert.equal(request.limit, 8);
  assert.equal(request.ticket, null);
  assert.equal(request.owner, null);
  assert.equal(request.deviceId, null);
  assert.deepEqual(request.context, { sessionId: 'session-2', scope: 'all', beforeTurn: 1 });

  await host.recall({
    sessionId: 'session-2', query: 'second', scope: 'cross-session', limit: 3,
    ticket: { schema: 'operon.memory.ticket/1', token: 't' },
  });
  const second = requests[1] as Record<string, unknown>;
  assert.deepEqual(second.context, { sessionId: 'session-2', scope: 'cross-session', beforeTurn: 1 });
  assert.equal(second.limit, 3);
  assert.deepEqual(second.ticket, { schema: 'operon.memory.ticket/1', token: 't' });

  await host.recall({ sessionId: 'session-unknown', query: 'fresh' });
  assert.deepEqual((requests[2] as Record<string, unknown>).context, {
    sessionId: 'session-unknown', scope: 'all', beforeTurn: 0,
  });

  const input = (error: unknown): boolean => {
    assert.equal(codeOf(error), NODE_ERRORS.SESSION_INPUT);
    return true;
  };
  await assert.rejects(host.recall(null), input);
  await assert.rejects(host.recall({ sessionId: 'session-2', query: 'x', scope: 'global' }), input);
  await assert.rejects(host.recall({ sessionId: 'bad id', query: 'x' }), input);

  const memoryless = createNodeSessionHost();
  await assert.rejects(
    memoryless.recall({ sessionId: 'session-2', query: 'x' }),
    (error) => codeOf(error) === NODE_ERRORS.SESSION_FAILED,
  );
});

test('session recall maps provider failures and malformed results to the failed code', async () => {
  const closed = (error: unknown): boolean => {
    assert.equal(codeOf(error), NODE_ERRORS.SESSION_FAILED);
    return true;
  };
  const raising = createNodeSessionHost({
    memory: { provider: { recall: async () => { throw new Error('down'); } } } as never,
  });
  await assert.rejects(raising.recall({ sessionId: 's1', query: 'q' }), closed);
  const malformed = createNodeSessionHost({
    memory: { provider: { recall: async () => 'nope' } } as never,
  });
  await assert.rejects(malformed.recall({ sessionId: 's1', query: 'q' }), closed);
});

test('an injected ledger is shared with the host', async () => {
  const { createSessionLedger } = (await import('@agentix-e/operon-runtime')).agent;
  const ledger = createSessionLedger();
  const host = createNodeSessionHost({ ledger });
  await host.turn({ sessionId: 'session-3', role: 'user', text: 'shared' });
  assert.equal(ledger.summary('session-3').turns, 1);
});
