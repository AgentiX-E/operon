import test from 'node:test';
import assert from 'node:assert/strict';
import { HOST_ERRORS, HostError } from '../dist/errors.js';
import { createRuntimeEffectExecutor } from '../dist/runtime-effect.js';
import type { RuntimeHostTool } from '../dist/runtime-effect.js';
import type { NodeAgentDelegateRequest } from '@agentix-e/operon-node';
import { createOperonRuntime, sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createProviderRegistry } = __sandbox;

interface EngineProvider {
  run(request: unknown): Promise<Record<string, unknown>>;
}

function runtimeWith(provider: EngineProvider) {
  const registry = createProviderRegistry();
  registry.register('p', provider);
  registry.freeze();
  return createOperonRuntime({ sandbox: { registry, providerId: 'p' } });
}

const request = (effect: Record<string, unknown>, overrides: Partial<NodeAgentDelegateRequest> = {}): NodeAgentDelegateRequest => ({
  opId: 'op-1', runId: 'run-1', pc: 0, step: {}, effect, ...overrides,
});

const isHostError = (code: string) => (error: unknown): boolean => (
  error instanceof HostError && error.code === code
);

test('a delegated run effect crosses the runtime sandbox port and returns its JSON receipt', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const runtime = runtimeWith({
    run: async (input) => {
      seen.push(input as Record<string, unknown>);
      const { command } = input as { command: string[] };
      return { exitCode: 0, stdout: new TextEncoder().encode(command.join(' ')), artifacts: [] };
    },
  });
  const execute = createRuntimeEffectExecutor({ runtime });
  const result = await execute(request({ type: 'run', command: ['/bin/echo', 'hi'] }), 'sess-1') as {
    ok: boolean; value: Record<string, unknown>;
  };
  assert.equal(result.ok, true);
  assert.equal(result.value.exitCode, 0);
  assert.equal(result.value.stdout, '/bin/echo hi');
  assert.equal(result.value.providerId, 'p');
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.opId, 'op-1');
  assert.equal(seen[0]!.runtime, 'host');

  const named = await execute(request({
    type: 'run', command: ['/bin/true'], runtime: 'container',
  }, { opId: 'op-2' }), 'sess-1') as { ok: boolean };
  assert.equal(named.ok, true);
  assert.equal(seen[1]!.runtime, 'container');
  assert.equal(seen[1]!.opId, 'op-2');
});

test('a delegated tool effect runs the named host tool with args and session context', async () => {
  const runtime = runtimeWith({ run: async () => ({ exitCode: 0 }) });
  const seen: Array<Record<string, unknown>> = [];
  let quietArgs: unknown;
  const tools: Record<string, RuntimeHostTool> = {
    add: (args, context) => {
      seen.push({ args, context });
      return Number(args.a) + Number(args.b);
    },
    quiet: (args) => {
      quietArgs = args;
      return undefined;
    },
  };
  const execute = createRuntimeEffectExecutor({ runtime, tools });
  const sum = await execute(request({
    type: 'tool', tool: 'add', args: { a: 1, b: 2 },
  }, { pc: 3 }), 'sess-9');
  assert.deepEqual(sum, { ok: true, value: 3 });
  assert.deepEqual(seen, [{
    args: { a: 1, b: 2 },
    context: { sessionId: 'sess-9', runId: 'run-1', opId: 'op-1', pc: 3 },
  }]);

  const quiet = await execute(request({ type: 'tool', tool: 'quiet' }), 'sess-9');
  assert.deepEqual(quiet, { ok: true, value: null });
  assert.deepEqual(quietArgs, {});
});

test('the executor refuses unknown, malformed and unsupported effects with named codes', async () => {
  const runtime = runtimeWith({ run: async () => { throw new Error('provider down'); } });
  const tools: Record<string, RuntimeHostTool> = {
    boom: () => { throw new Error('tool failed'); },
    coded: () => { throw new HostError(HOST_ERRORS.REVIEW, 'review refused'); },
  };
  const execute = createRuntimeEffectExecutor({ runtime, tools });

  assert.deepEqual(await execute(request({ type: 'wait', for: 'evt' }), 's'), {
    ok: false, code: HOST_ERRORS.EFFECT_UNSUPPORTED,
  });
  assert.deepEqual(await execute(request({ type: 'run', command: 'echo' }), 's'), {
    ok: false, code: HOST_ERRORS.EFFECT_INPUT,
  });
  assert.deepEqual(await execute(request({ type: 'run', command: [] }), 's'), {
    ok: false, code: HOST_ERRORS.EFFECT_INPUT,
  });
  assert.deepEqual(await execute(request({ type: 'run', command: ['ok', 2] }), 's'), {
    ok: false, code: HOST_ERRORS.EFFECT_INPUT,
  });
  assert.deepEqual(await execute(request({ type: 'run', command: ['/bin/true'] }), 's'), {
    ok: false, code: 'E_SANDBOX_CRASH',
  });
  assert.deepEqual(await execute(request({ type: 'tool', tool: 'missing' }), 's'), {
    ok: false, code: HOST_ERRORS.TOOL_UNKNOWN,
  });
  assert.deepEqual(await execute(request({ type: 'tool', tool: 'boom', args: [] }), 's'), {
    ok: false, code: HOST_ERRORS.EFFECT_INPUT,
  });
  assert.deepEqual(await execute(request({ type: 'tool', tool: 'boom' }), 's'), {
    ok: false, code: HOST_ERRORS.EFFECT_FAILED,
  });
  assert.deepEqual(await execute(request({ type: 'tool', tool: 'coded' }), 's'), {
    ok: false, code: HOST_ERRORS.REVIEW,
  });
});

test('executor construction validates the runtime port and the tool table', () => {
  const runtime = runtimeWith({ run: async () => ({ exitCode: 0 }) });
  const invalid: unknown[] = [
    null, [], 'options',
    {}, { runtime: null }, { runtime: {} }, { runtime: { sandbox: {} } },
    { runtime, tools: null }, { runtime, tools: [] }, { runtime, tools: { bad: 1 } },
  ];
  for (const candidate of invalid) {
    assert.throws(
      () => createRuntimeEffectExecutor(candidate as never),
      isHostError(HOST_ERRORS.EFFECT_INPUT),
      JSON.stringify(candidate),
    );
  }
});
