import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SandboxError, TOOL_GATEWAY_ERRORS, TOOL_GATEWAY_DEFAULTS,
  createSandboxToolkit, createToolGateway, SANDBOX_TOOL_ERRORS,
} from '../../dist/sandbox/index.js';
import type { ToolGatewayPolicyInput, ToolGatewayPolicyDecision } from '../../dist/sandbox/index.js';
import { startServer, loopbackFetcher } from './fixtures/real-egress.ts';

const isCode = (code: string) => (error: unknown): boolean => error instanceof SandboxError && error.code === code;

function realGateway(origin: string, extra: Record<string, unknown> = {}) {
  const toolkit = createSandboxToolkit({
    fetch: loopbackFetcher(),
    apiClient: { baseUrl: `${origin}/`, allowedMethods: ['GET', 'POST'] },
  });
  return { toolkit, gateway: createToolGateway({ toolkit, ...extra }) };
}

test('tool gateway validates options, toolkit shape and limits', () => {
  const toolkit = createSandboxToolkit({ fetch: loopbackFetcher() });
  for (const bad of [null, [], 'x', 5]) {
    assert.throws(() => createToolGateway(bad), isCode(TOOL_GATEWAY_ERRORS.CONFIG));
  }
  assert.throws(() => createToolGateway({ toolkit, unexpected: true }), isCode(TOOL_GATEWAY_ERRORS.CONFIG));
  for (const badToolkit of [
    undefined, null, {}, { names: [], describe: () => [] },
    { names: 'api_call', describe: () => [], execute: async () => ({}) },
    { names: [1], describe: () => [], execute: async () => ({}) },
    { names: [], describe: 1, execute: async () => ({}) },
    { names: [], describe: () => [], execute: 1 },
  ]) {
    assert.throws(() => createToolGateway({ toolkit: badToolkit }), isCode(TOOL_GATEWAY_ERRORS.CONFIG));
  }
  for (const bad of [0, 1.5, 100001, 'many']) {
    assert.throws(() => createToolGateway({ toolkit, maxCallsPerSession: bad }), isCode(TOOL_GATEWAY_ERRORS.CONFIG));
  }
  for (const bad of [0, 4097, 'many']) {
    assert.throws(() => createToolGateway({ toolkit, maxLedgerEntries: bad }), isCode(TOOL_GATEWAY_ERRORS.CONFIG));
  }
  for (const bad of ['allow', 5, {}]) {
    assert.throws(() => createToolGateway({ toolkit, policy: bad }), isCode(TOOL_GATEWAY_ERRORS.CONFIG));
  }
  const gateway = createToolGateway({ toolkit });
  assert.equal(gateway.maxCallsPerSession, TOOL_GATEWAY_DEFAULTS.maxCallsPerSession);
  assert.deepEqual(gateway.names, ['api_call', 'web_search']);
  assert.deepEqual(gateway.describe(), toolkit.describe());
  assert.equal(Object.isFrozen(gateway), true);
  assert.equal(Object.isFrozen(gateway.names), true);
});

test('tool gateway dispatches real api_call over loopback HTTP and records the ledger', async () => {
  let requests = 0;
  const server = await startServer((req, res) => {
    requests += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, method: req.method, url: req.url }));
  });
  try {
    const { gateway } = realGateway(server.origin);
    const ok = await gateway.execute('api_call', { path: 'items', query: { page: 2 } });
    assert.equal(ok.ok, true);
    assert.equal(requests, 1);
    const output = ok.output as Record<string, unknown>;
    assert.equal(output.status, 200);
    assert.equal(output.method, 'GET');
    assert.match(String(output.body), /"url":"\/items\?page=2"/);
    const defaultStats = gateway.stats();
    assert.equal(defaultStats.sessionId, 'default');
    assert.equal(defaultStats.calls, 1);
    assert.equal(defaultStats.denied, 0);
    assert.equal(defaultStats.remaining, TOOL_GATEWAY_DEFAULTS.maxCallsPerSession - 1);
    assert.equal(defaultStats.ledgerEntries, 1);
    const first = gateway.ledger()[0]!;
    assert.equal(first.seq, 1);
    assert.equal(first.tool, 'api_call');
    assert.equal(first.ok, true);
    assert.equal(first.code, null);
    assert.equal(typeof first.durationMs, 'number');
    assert.equal(Object.isFrozen(first), true);
    assert.equal(Object.isFrozen(gateway.ledger()), true);

    const invalid = await gateway.execute('api_call', { path: 'items', unexpected: true });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error?.code, SANDBOX_TOOL_ERRORS.INPUT);
    const unknown = await gateway.execute('nope', {});
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error?.code, SANDBOX_TOOL_ERRORS.UNKNOWN);
    const stats = gateway.stats();
    assert.equal(stats.calls, 3);
    assert.equal(stats.ledgerEntries, 3);
    assert.equal(gateway.ledger()[1]!.code, SANDBOX_TOOL_ERRORS.INPUT);
    assert.equal(gateway.ledger()[2]!.tool, 'nope');
    assert.equal(gateway.ledger()[2]!.code, SANDBOX_TOOL_ERRORS.UNKNOWN);
  } finally {
    await server.close();
  }
});

test('tool gateway budgets calls per session and bounds the ledger', async () => {
  let requests = 0;
  const server = await startServer((_req, res) => {
    requests += 1;
    res.writeHead(204);
    res.end();
  });
  try {
    const { gateway } = realGateway(server.origin, { maxCallsPerSession: 2, maxLedgerEntries: 2 });
    assert.equal((await gateway.execute('api_call', { path: 'a' }, { sessionId: 's1' })).ok, true);
    assert.equal((await gateway.execute('api_call', { path: 'b' }, { sessionId: 's1' })).ok, true);
    const budget = await gateway.execute('api_call', { path: 'c' }, { sessionId: 's1' });
    assert.equal(budget.ok, false);
    assert.equal(budget.name, 'api_call');
    assert.equal(budget.error?.code, TOOL_GATEWAY_ERRORS.BUDGET);
    assert.equal(budget.error?.details.sessionId, 's1');
    assert.equal(budget.error?.details.limit, 2);
    assert.equal(budget.durationMs, 0);
    assert.equal(requests, 2);
    assert.equal(gateway.stats('s1').calls, 2);
    assert.equal(gateway.stats('s1').denied, 1);
    assert.equal(gateway.stats('s1').remaining, 0);
    assert.equal(gateway.stats('s1').ledgerEntries, 2);
    const bounded = gateway.ledger('s1');
    assert.equal(bounded.length, 2);
    assert.deepEqual(bounded.map((entry) => entry.seq), [2, 3]);
    assert.equal(bounded[1]!.code, TOOL_GATEWAY_ERRORS.BUDGET);
    assert.equal(bounded[1]!.ok, false);

    assert.equal((await gateway.execute('api_call', { path: 'a' }, { sessionId: 's2' })).ok, true);
    assert.equal(gateway.stats('s2').calls, 1);
    assert.equal(gateway.stats('s2').remaining, 1);
    assert.equal(gateway.stats('default').calls, 0);
    assert.equal(gateway.stats('default').denied, 0);
    assert.equal(gateway.stats('default').ledgerEntries, 0);
    assert.deepEqual(gateway.ledger('default'), []);
    assert.deepEqual(gateway.ledger('missing'), []);
    const missing = gateway.stats('missing');
    assert.equal(missing.calls, 0);
    assert.equal(missing.denied, 0);
    assert.equal(missing.remaining, 2);
    assert.equal(missing.ledgerEntries, 0);
  } finally {
    await server.close();
  }
});

test('tool gateway rejects malformed call options before touching the session', async () => {
  const server = await startServer((_req, res) => {
    res.writeHead(204);
    res.end();
  });
  try {
    const { gateway } = realGateway(server.origin);
    for (const bad of [null, 's1', [], { sessionId: 's1', extra: 1 }, { sessionId: 5 }, { sessionId: 'bad id' },
      { sessionId: 'x'.repeat(129) }]) {
      const result = await gateway.execute('api_call', { path: 'x' }, bad as never);
      assert.equal(result.ok, false);
      assert.equal(result.name, 'api_call');
      assert.equal(result.error?.code, TOOL_GATEWAY_ERRORS.INPUT);
    }
    const nonStringTool = await gateway.execute(5 as never, {}, { sessionId: 'valid' });
    assert.equal(nonStringTool.ok, false);
    assert.equal(nonStringTool.error?.code, SANDBOX_TOOL_ERRORS.UNKNOWN);
    assert.equal(nonStringTool.name, '5');
    const nonStringWithBadOptions = await gateway.execute(5 as never, {}, { sessionId: 'bad id' });
    assert.equal(nonStringWithBadOptions.error?.code, TOOL_GATEWAY_ERRORS.INPUT);
    assert.equal(nonStringWithBadOptions.name, '');
    assert.equal(gateway.stats('default').calls, 0);
    assert.equal(gateway.ledger('default').length, 0);
    assert.equal(gateway.stats('valid').calls, 1);
    assert.equal((await gateway.execute('api_call', {}, { sessionId: 'valid' })).ok, false);
    const emptyOptions = await gateway.execute('api_call', { path: 'x' }, {});
    assert.equal(emptyOptions.ok, true);
    assert.equal(gateway.stats('default').calls, 1);
  } finally {
    await server.close();
  }
});

test('tool gateway policy fails closed and supports allow decisions with optional reasons', async () => {
  let requests = 0;
  const server = await startServer((_req, res) => {
    requests += 1;
    res.writeHead(204);
    res.end();
  });
  try {
    const seen: ToolGatewayPolicyInput[] = [];
    const decisions: Array<() => ToolGatewayPolicyDecision | Promise<ToolGatewayPolicyDecision>> = [];
    let nextDecision: () => ToolGatewayPolicyDecision | Promise<ToolGatewayPolicyDecision> = () => true;
    const { gateway } = realGateway(server.origin, {
      policy: async (input: ToolGatewayPolicyInput) => {
        seen.push(input);
        if (decisions.length > 0) return decisions.shift()!();
        return nextDecision();
      },
    });
    nextDecision = () => true;
    assert.equal((await gateway.execute('api_call', { path: 'a' }, { sessionId: 'p1' })).ok, true);
    assert.deepEqual(seen[0], { tool: 'api_call', input: { path: 'a' }, sessionId: 'p1' });

    nextDecision = () => ({ allow: true });
    assert.equal((await gateway.execute('api_call', { path: 'b' }, { sessionId: 'p1' })).ok, true);
    nextDecision = () => ({ allow: true, reason: 'ignored when allowed' });
    assert.equal((await gateway.execute('api_call', { path: 'c' }, { sessionId: 'p1' })).ok, true);

    nextDecision = () => false;
    const generic = await gateway.execute('api_call', { path: 'd' }, { sessionId: 'p1' });
    assert.equal(generic.ok, false);
    assert.equal(generic.error?.code, TOOL_GATEWAY_ERRORS.DENIED);
    assert.equal(generic.error?.message, 'tool call was denied by host policy');
    assert.deepEqual(generic.error?.details, {});

    nextDecision = () => ({ allow: false, reason: '  blocked by host  ' });
    const reasoned = await gateway.execute('api_call', { path: 'e' }, { sessionId: 'p1' });
    assert.equal(reasoned.error?.code, TOOL_GATEWAY_ERRORS.DENIED);
    assert.equal(reasoned.error?.message, 'tool call was denied by host policy: blocked by host');
    assert.deepEqual(reasoned.error?.details, { reason: 'blocked by host' });

    for (const decision of [
      { allow: false }, { allow: false, reason: 5 }, { allow: false, reason: '   ' },
      { allow: false, reason: 'x'.repeat(201) }, { allow: false, reason: 'bad\u0001' },
      'yes', 1, null,
    ]) {
      nextDecision = () => decision as ToolGatewayPolicyDecision;
      const denied = await gateway.execute('api_call', { path: 'f' }, { sessionId: 'p1' });
      assert.equal(denied.error?.code, TOOL_GATEWAY_ERRORS.DENIED);
      assert.equal(denied.error?.message, 'tool call was denied by host policy');
      assert.deepEqual(denied.error?.details, {});
    }
    decisions.push(() => { throw new Error('policy exploded'); });
    const thrown = await gateway.execute('api_call', { path: 'g' }, { sessionId: 'p1' });
    assert.equal(thrown.error?.code, TOOL_GATEWAY_ERRORS.DENIED);
    assert.equal(requests, 3);
    assert.equal(gateway.stats('p1').calls, 3);
    assert.equal(gateway.stats('p1').denied, 11);
    assert.equal(gateway.ledger('p1').length, 14);
    assert.equal(gateway.ledger('p1')[3]!.code, TOOL_GATEWAY_ERRORS.DENIED);
  } finally {
    await server.close();
  }
});

test('tool gateway budget is checked before policy and denied calls never consume budget', async () => {
  const server = await startServer((_req, res) => {
    res.writeHead(204);
    res.end();
  });
  try {
    let policyCalls = 0;
    const { gateway } = realGateway(server.origin, {
      maxCallsPerSession: 1,
      policy: () => {
        policyCalls += 1;
        return true;
      },
    });
    assert.equal((await gateway.execute('api_call', { path: 'a' }, { sessionId: 'b1' })).ok, true);
    assert.equal(policyCalls, 1);
    const blocked = await gateway.execute('api_call', { path: 'b' }, { sessionId: 'b1' });
    assert.equal(blocked.error?.code, TOOL_GATEWAY_ERRORS.BUDGET);
    assert.equal(policyCalls, 1);
  } finally {
    await server.close();
  }
});

test('tool gateway executeEffect accepts agent tool effects and refuses malformed ones', async () => {
  let requests = 0;
  const server = await startServer((req, res) => {
    requests += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ method: req.method, url: req.url }));
  });
  try {
    const { gateway } = realGateway(server.origin);
    const ok = await gateway.executeEffect({
      type: 'tool', tool: 'api_call', args: { path: 'items', method: 'GET' },
    }, { sessionId: 'fx' });
    assert.equal(ok.ok, true);
    assert.equal(requests, 1);
    assert.equal(gateway.stats('fx').calls, 1);
    assert.equal(gateway.ledger('fx')[0]!.tool, 'api_call');

    const noArgs = await gateway.executeEffect({ type: 'tool', tool: 'api_call' }, { sessionId: 'fx' });
    assert.equal(noArgs.ok, false);
    assert.equal(noArgs.error?.code, SANDBOX_TOOL_ERRORS.INPUT);
    assert.equal(gateway.stats('fx').calls, 2);

    const before = gateway.stats('fx').calls;
    for (const bad of [
      null, [], 'x', { type: 'run', tool: 'api_call' }, { type: 'tool' }, { type: 'tool', tool: '' },
      { type: 'tool', tool: 5 }, { type: 'tool', tool: 'x'.repeat(129) }, { type: 'tool', tool: 'api\ncall' },
      { type: 'tool', tool: 'api_call', args: [] }, { type: 'tool', tool: 'api_call', extra: 1 },
    ]) {
      const refused = await gateway.executeEffect(bad);
      assert.equal(refused.ok, false);
      assert.equal(refused.error?.code, TOOL_GATEWAY_ERRORS.INPUT);
    }
    assert.equal(gateway.stats('fx').calls, before);
    const badOptions = await gateway.executeEffect(
      { type: 'tool', tool: 'api_call', args: { path: 'x' } }, { sessionId: 'bad id' },
    );
    assert.equal(badOptions.error?.code, TOOL_GATEWAY_ERRORS.INPUT);
    assert.equal(badOptions.name, 'api_call');
  } finally {
    await server.close();
  }
});

test('tool gateway contains a hostile toolkit that throws instead of returning', async () => {
  const errors: Array<Error | string> = [new Error('transport blew up'), 'string blow up'];
  const toolkit = {
    names: [],
    describe: () => [],
    execute: async () => {
      throw errors.shift();
    },
  };
  const gateway = createToolGateway({ toolkit });
  const first = await gateway.execute('api_call', {});
  assert.equal(first.ok, false);
  assert.equal(first.error?.code, TOOL_GATEWAY_ERRORS.EXECUTION);
  assert.match(first.error?.message ?? '', /transport blew up/);
  assert.equal(gateway.ledger()[0]!.code, TOOL_GATEWAY_ERRORS.EXECUTION);
  const second = await gateway.execute('api_call', {});
  assert.equal(second.error?.code, TOOL_GATEWAY_ERRORS.EXECUTION);
  assert.match(second.error?.message ?? '', /string blow up/);
  assert.equal(gateway.stats().calls, 2);
});
