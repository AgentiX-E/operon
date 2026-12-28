import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AgentConfigError, BehaviorLog, EFFECT_ERRORS, createAgent, executeEffect, isOakKernelPort, projectOakTools,
} from '../../dist/agent/index.js';
import type { OakKernelPort, OakKernelToolResult } from '@agentix-e/operon-specs';

const TOOL = Object.freeze({
  name: 'cheap_stays',
  accepts: 'Any',
  returns: 'RowSet',
  params: Object.freeze(['limit']),
  kernelId: 'k-1',
  generation: 2,
});

interface RecordedCall { name: string; input: unknown; options: unknown }

function makePort(
  execute: (name: string, input: unknown, options?: { readonly slots?: Record<string, unknown> }) => OakKernelToolResult,
  calls: RecordedCall[] = [],
): OakKernelPort {
  return {
    contract: 'operon.oak.port/1',
    list: () => [TOOL],
    execute(name, input, options) {
      calls.push({ name, input, options });
      return execute(name, input, options);
    },
  } as OakKernelPort;
}

const sandbox = { run: async () => ({ exitCode: 0, stdoutBytes: new Uint8Array(), stderrBytes: new Uint8Array() }) };
const workflow = { start: async () => ({ runId: 'r', position: 0, digest: 'd' }), inspect: async () => ({}) };

test('isOakKernelPort accepts only the port contract with list and execute', () => {
  const valid = makePort(() => ({ ok: true }));
  assert.equal(isOakKernelPort(valid), true);
  assert.equal(isOakKernelPort(null), false);
  assert.equal(isOakKernelPort('port'), false);
  assert.equal(isOakKernelPort({}), false);
  assert.equal(isOakKernelPort({ contract: 'nope', list: () => [], execute: () => ({ ok: true }) }), false);
  assert.equal(isOakKernelPort({ contract: 'operon.oak.port/1', list: () => [] }), false);
  assert.equal(isOakKernelPort({ contract: 'operon.oak.port/1', execute: () => ({ ok: true }) }), false);
});

test('projectOakTools freezes a copy of every descriptor and refuses a non-port', () => {
  const tools = projectOakTools(makePort(() => ({ ok: true })));
  assert.deepEqual(tools, [TOOL]);
  assert.equal(Object.isFrozen(tools), true);
  assert.equal(Object.isFrozen(tools[0]), true);
  assert.equal(Object.isFrozen(tools[0]!.params), true);
  assert.notEqual(tools[0]!.params, TOOL.params);
  assert.throws(
    () => projectOakTools({ contract: 'nope' } as unknown as OakKernelPort),
    (error: unknown) => error instanceof TypeError,
  );
});

test('createAgent validates the injected oak port and exposes its tools', () => {
  const calls: RecordedCall[] = [];
  const port = makePort(() => ({ ok: true, value: 1 }), calls);
  const agent = createAgent({ workflow, sandbox, history: new BehaviorLog(), oak: port });
  assert.equal(agent.oak, port);
  assert.deepEqual(agent.oakTools(), [TOOL]);
  assert.equal(Object.isFrozen(agent.oakTools()), true);

  const plain = createAgent({ workflow, sandbox, history: new BehaviorLog() });
  assert.equal(plain.oak, null);
  assert.deepEqual(plain.oakTools(), []);
  assert.equal(Object.isFrozen(plain.oakTools()), true);

  assert.throws(
    () => createAgent({ workflow, sandbox, history: new BehaviorLog(), oak: { contract: 'nope' } }),
    (error: unknown) => error instanceof AgentConfigError && /oak/.test(error.message),
  );
});

test('executeEffect routes tool effects through the injected kernel port', async () => {
  const calls: RecordedCall[] = [];
  const port = makePort((_name, _input, options) => ({
    ok: true, kind: 'rows', value: [{ name: 'Loft', nights: Number(options?.slots?.nights ?? 1) }],
  }), calls);
  const agent = createAgent({ workflow, sandbox, history: new BehaviorLog(), oak: port });
  const executed = await agent.executeEffect({
    type: 'tool', tool: 'cheap_stays', args: { city: 'Shanghai' }, slots: { nights: 2 },
  });
  assert.equal(executed.ok, true);
  assert.equal(executed.kind, 'oak');
  assert.deepEqual(executed.tool, { ok: true, kind: 'rows', value: [{ name: 'Loft', nights: 2 }] });
  assert.deepEqual(calls, [{
    name: 'cheap_stays', input: { city: 'Shanghai' }, options: { slots: { nights: 2 } },
  }]);

  const defaults = await agent.executeEffect({ type: 'tool', tool: 'cheap_stays' });
  assert.equal(defaults.ok, true);
  assert.deepEqual(calls[1], { name: 'cheap_stays', input: {}, options: undefined });

  const unnamed = await agent.executeEffect({ type: 'tool', tool: '' });
  assert.deepEqual(unnamed, {
    ok: false, kind: 'oak', code: EFFECT_ERRORS.E_EFFECT_INVALID,
    message: 'tool effect requires a non-empty tool name',
  });
  const nameless = await agent.executeEffect({ type: 'tool', args: {} });
  assert.equal(nameless.code, EFFECT_ERRORS.E_EFFECT_INVALID);
});

test('executeEffect maps kernel tool refusals and thrown port errors to named results', async () => {
  const coded = createAgent({
    workflow, sandbox, history: new BehaviorLog(),
    oak: makePort(() => ({ ok: false, code: 'E_OAK_TOOL_UNKNOWN', message: 'no such kernel function' })),
  });
  const refusal = await coded.executeEffect({ type: 'tool', tool: 'nope' });
  assert.equal(refusal.ok, false);
  assert.equal(refusal.kind, 'oak');
  assert.equal(refusal.code, 'E_OAK_TOOL_UNKNOWN');
  assert.equal(refusal.message, 'no such kernel function');
  assert.deepEqual(refusal.tool, { ok: false, code: 'E_OAK_TOOL_UNKNOWN', message: 'no such kernel function' });

  const bare = createAgent({
    workflow, sandbox, history: new BehaviorLog(),
    oak: makePort(() => ({ ok: false })),
  });
  const generic = await bare.executeEffect({ type: 'tool', tool: 'x' });
  assert.equal(generic.code, EFFECT_ERRORS.E_OAK_TOOL_FAILED);
  assert.equal(generic.message, 'kernel tool failed');
  assert.deepEqual(generic.tool, { ok: false });

  const nulled = createAgent({
    workflow, sandbox, history: new BehaviorLog(),
    oak: makePort(() => null as unknown as OakKernelToolResult),
  });
  const missing = await nulled.executeEffect({ type: 'tool', tool: 'x' });
  assert.equal(missing.code, EFFECT_ERRORS.E_OAK_TOOL_FAILED);
  assert.equal(missing.message, 'kernel tool failed');
  assert.equal('tool' in missing, false);

  const thrownCoded = createAgent({
    workflow, sandbox, history: new BehaviorLog(),
    oak: makePort(() => { throw Object.assign(new Error('interpreter crashed'), { code: 'E_OAK_CRASH' }); }),
  });
  const crashed = await thrownCoded.executeEffect({ type: 'tool', tool: 'x' });
  assert.deepEqual(crashed, {
    ok: false, kind: 'oak', code: 'E_OAK_CRASH', message: 'interpreter crashed',
  });

  const thrownBare = createAgent({
    workflow, sandbox, history: new BehaviorLog(),
    oak: makePort(() => { throw {}; }),
  });
  const bareCrash = await thrownBare.executeEffect({ type: 'tool', tool: 'x' });
  assert.deepEqual(bareCrash, {
    ok: false, kind: 'oak', code: EFFECT_ERRORS.E_OAK_TOOL_FAILED, message: 'kernel port failed',
  });
});

test('executeEffect stays executable without an agent wrapper when ports are passed directly', async () => {
  const result = await executeEffect(
    { sandbox: sandbox as never, workflow: workflow as never, oak: makePort(() => ({ ok: true, value: 7 })) },
    { type: 'tool', tool: 'cheap_stays', args: {} },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.tool, { ok: true, value: 7 });
  const withoutOak = await executeEffect(
    { sandbox: sandbox as never, workflow: workflow as never },
    { type: 'tool', tool: 'cheap_stays' },
  );
  assert.equal(withoutOak.code, EFFECT_ERRORS.E_EFFECT_UNSUPPORTED);
  const nullOak = await executeEffect(
    { sandbox: sandbox as never, workflow: workflow as never, oak: null as never },
    { type: 'tool', tool: 'cheap_stays' },
  );
  assert.equal(nullOak.code, EFFECT_ERRORS.E_EFFECT_UNSUPPORTED);
});
