import test from 'node:test';
import assert from 'node:assert/strict';
import { gateway as __gateway } from '@agentix-e/operon-runtime';
const { Gateway, ViewRegistry, LinkageBus, DELEGATE_ERRORS, createGatewayServer } = __gateway;
type AgentDelegateRequest = __gateway.AgentDelegateRequest;
type AgentDelegatePort = __gateway.AgentDelegatePort;

import { BROWSER_ERRORS } from '@agentix-e/operon-specs';
import { createBrowserAgentRuntime } from '../dist/index.js';
import type { BrowserAgentRuntime } from '../dist/index.js';

const PROGRAM = {
  dsl: 'gateway-e2e',
  digest: 'gateway-e2e-1',
  instructions: [
    { pc: 0, id: 's0', kind: 'set', value: 'local-before' },
    { pc: 1, id: 's1', kind: 'call', tool: 'add', args: { a: 1, b: 2 } },
    { pc: 2, id: 's2', kind: 'set', value: 'local-after' },
  ],
};

function assembly(port: AgentDelegatePort) {
  const views = new ViewRegistry();
  views.register({ viewId: 'run.state', project: () => ({ ok: true }) });
  const gateway = new Gateway({
    views,
    bus: new LinkageBus({ capacity: 8 }),
    agentDelegate: port,
  });
  gateway.openSession('sess-live');
  return gateway;
}

test('a browser runtime delegates through a real gateway HTTP listener and rebases on server authority', { timeout: 20000 }, async () => {
  const received: Array<{ request: AgentDelegateRequest; session: string }> = [];
  const results = new Map<string, unknown>();
  let position = 0;
  const port: AgentDelegatePort = {
    delegate: (request, session) => {
      received.push({ request, session });
      const cached = results.get(request.opId);
      if (cached !== undefined) return cached;
      position += 4;
      const result = {
        ok: true,
        value: { sum: (request.effect.args as { a: number; b: number }).a + (request.effect.args as { b: number }).b },
        authority: { position, digest: `server-${position}` },
      };
      results.set(request.opId, result);
      return result;
    },
  };
  const server = createGatewayServer({ gateway: assembly(port), host: '127.0.0.1', port: 0 });
  const address = await server.listen();
  try {
    const runtime = createBrowserAgentRuntime({
      runId: 'run-gateway',
      program: PROGRAM,
      transport: { endpoint: `${address.url}/gateway/agent/delegate`, session: 'sess-live' },
    });
    const outcome = await runtime.run();
    assert.equal(outcome.ok, true);
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.counts.delegated, 1);
    assert.equal(outcome.counts.commits, 3);
    assert.equal(received.length, 1);
    assert.equal(received[0]!.session, 'sess-live');
    assert.equal(received[0]!.request.runId, 'run-gateway');
    assert.equal(received[0]!.request.effect.type, 'tool');
    assert.equal(outcome.trace[1]!.value && (outcome.trace[1]!.value as { sum: number }).sum, 3);
    assert.deepEqual(outcome.trace[1]!.authority, { position: 4, digest: 'server-4' });
    assert.equal(outcome.journal.position, 5);

    const replay = await runtime.run();
    assert.equal(replay.ok, true);
    assert.equal(received.length, 1, 'a replay within the same runtime must not reach the server again');
    assert.deepEqual(replay.journal, outcome.journal);
  } finally {
    await server.closeNow();
  }
});

test('gateway refusals and remote delegate codes surface in the browser host outcome', { timeout: 20000 }, async () => {
  const port: AgentDelegatePort = {
    delegate: (request) => (
      request.runId === 'refuse'
        ? { ok: false, code: 'E_REMOTE_DENIED' }
        : { ok: true, value: { ok: true }, authority: { position: 1, digest: 'srv-1' } }
    ),
  };
  const server = createGatewayServer({ gateway: assembly(port), host: '127.0.0.1', port: 0 });
  const address = await server.listen();
  const makeRuntime = (session: string, runId = 'run'): BrowserAgentRuntime => createBrowserAgentRuntime({
    runId,
    program: { dsl: 'p', digest: 'p', instructions: [{ pc: 0, id: 's0', kind: 'call', tool: 'add', args: {} }] },
    transport: { endpoint: `${address.url}/gateway/agent/delegate`, session },
  });
  try {
    const refused = await makeRuntime('sess-live', 'refuse').run();
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'E_REMOTE_DENIED');
    assert.equal(refused.counts.commits, 0);

    const unknownSession = await makeRuntime('sess-gone').run();
    assert.equal(unknownSession.ok, false);
    assert.equal(unknownSession.code, BROWSER_ERRORS.AGENT_TRANSPORT);

    const unwiredGateway = new Gateway({ views: new ViewRegistry(), bus: new LinkageBus({ capacity: 8 }) });
    unwiredGateway.openSession('sess-live');
    const bare = createGatewayServer({ gateway: unwiredGateway, host: '127.0.0.1', port: 0 });
    const bareAddress = await bare.listen();
    try {
      const response = await fetch(`${bareAddress.url}/gateway/agent/delegate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-operon-session': 'sess-live' },
        body: JSON.stringify({ opId: 'c'.repeat(64), runId: 'r', pc: 0, step: {}, effect: {} }),
      });
      assert.equal(response.status, 501);
      assert.equal(((await response.json()) as { code: string }).code, DELEGATE_ERRORS.UNWIRED);
    } finally {
      await bare.closeNow();
    }
  } finally {
    await server.closeNow();
  }
});
