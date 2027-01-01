// Tool-turn loop: the product loop that applies the four deterministic agent
// policies together. Every case drives a scripted completer and a recording
// tool executor; observability cases attach a real hook registry and telemetry
// recorder.

import test from 'node:test';
import assert from 'node:assert/strict';
import type { TelemetryMetric, TelemetryPort, TelemetryRecord } from '@agentix-e/operon-specs';
import {
  AGENT_TOOL_TURN_GUIDANCE, FINALIZE_ANSWER_GUIDANCE, TOOL_LOOP_ERRORS, TOOL_LOOP_SCHEMA,
  ToolLoopError, createToolLoop,
} from '../../dist/agent/index.js';
import type {
  ToolLoopCall, ToolLoopCompletion, ToolLoopRequest, ToolLoopRunInput, ToolLoopErrorCode,
} from '../../dist/agent/index.js';
import { createObservability, createPipelineHooks } from '../../dist/observability/index.js';

function loopError(fn: () => unknown, code: ToolLoopErrorCode = TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT): void {
  assert.throws(fn, (error: unknown) => error instanceof ToolLoopError && error.code === code);
}

function call(id: string, name: string, args: unknown, extra: Record<string, unknown> = {}): ToolLoopCall {
  return {
    id,
    name,
    arguments: typeof args === 'string' ? args : JSON.stringify(args),
    ...extra,
  };
}

interface Scripted {
  readonly complete: (request: ToolLoopRequest) => ToolLoopCompletion;
  readonly requests: ToolLoopRequest[];
  readonly seen: Record<string, unknown>;
}

function scripted(steps: readonly ToolLoopCompletion[], seen: Record<string, unknown> = {}): Scripted {
  const requests: ToolLoopRequest[] = [];
  let index = 0;
  return {
    requests,
    seen,
    complete(request: ToolLoopRequest): ToolLoopCompletion {
      requests.push(request);
      const step = steps[index];
      index += 1;
      if (step === undefined) throw new Error('unexpected completion request');
      return step;
    },
  };
}

const echo = (value: unknown) => value;

test('tool loop validates options and input before any request', async () => {
  const base = {
    complete: () => ({ content: 'ok' }),
    execute: echo,
    limits: { maxSteps: 3 },
  };
  loopError(() => createToolLoop(null as never));
  loopError(() => createToolLoop({ ...base, complete: 'nope' } as never));
  loopError(() => createToolLoop({ ...base, execute: 'nope' } as never));
  loopError(() => createToolLoop({ ...base, tools: 'nope' } as never));
  loopError(() => createToolLoop({ ...base, limits: { maxSteps: 0 } } as never));
  loopError(() => createToolLoop({ ...base, limits: null } as never));
  loopError(() => createToolLoop({ ...base, turnPolicy: 'always' } as never));
  loopError(() => createToolLoop({ ...base, guard: 'yes' } as never));
  loopError(() => createToolLoop({ ...base, guard: { repeatableTools: 'x' } } as never));
  loopError(() => createToolLoop({ ...base, fidelity: 'yes' } as never));
  loopError(() => createToolLoop({ ...base, fidelity: { minLength: 0 } } as never));
  loopError(() => createToolLoop({ ...base, guidance: 'prepend' } as never));
  loopError(() => createToolLoop({ ...base, observability: { emit: () => {} } } as never));

  const loop = createToolLoop({
    ...base,
    guard: false,
    fidelity: false,
    guidance: 'none',
    turnPolicy: 'inherit',
    tools: [],
    observability: null,
  } as never);
  const badInputs: unknown[] = [
    null,
    { messages: [] },
    { messages: [42] },
    { messages: [{ role: 'wizard', content: 'x' }] },
    { messages: [{ role: 'user', content: 7 }] },
    { messages: [{ role: 'tool', content: 'x' }] },
    { messages: [{ role: 'user', content: 'x', toolCallId: 5 }] },
    { messages: [{ role: 'assistant', content: 'x', toolCalls: 'no' }] },
    { messages: [{ role: 'assistant', content: 'x', toolCalls: [{ id: '', name: 'a', arguments: '{}' }] }] },
    { messages: [{ role: 'assistant', content: 'x', toolCalls: [{ id: '1', name: '', arguments: '{}' }] }] },
    { messages: [{ role: 'assistant', content: 'x', toolCalls: [{ id: '1', name: 'a', arguments: {} }] }] },
    { messages: [{ role: 'assistant', content: 'x', toolCalls: [{ id: '1', name: 'a', arguments: '{}', invalidReason: 7 }] }] },
    { messages: [{ role: 'assistant', content: 'x', toolCalls: [7] }] },
    { messages: [{ role: 'user', content: 'x' }], tools: 'no' },
  ];
  for (const input of badInputs) {
    await assert.rejects(() => loop.run(input as never),
      (error: unknown) => error instanceof ToolLoopError && error.code === TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT);
  }
  assert.equal(loop.schema, TOOL_LOOP_SCHEMA);
});

test('tool loop validates completions and answers a plain question', async () => {
  const badCompletions: unknown[] = [
    null,
    { content: 5 },
    { finishReason: 5 },
    { calls: 'x' },
    { calls: [7] },
    { calls: [{ id: '', name: 'a', arguments: '{}' }] },
  ];
  for (const completion of badCompletions) {
    const loop = createToolLoop({
      complete: () => completion as ToolLoopCompletion,
      execute: echo,
      limits: { maxSteps: 2 },
      guidance: 'none',
      guard: false,
      fidelity: false,
    });
    await assert.rejects(() => loop.run({ messages: [{ role: 'user', content: 'hi' }] }),
      (error: unknown) => error instanceof ToolLoopError && error.code === TOOL_LOOP_ERRORS.E_TOOL_LOOP_OUTPUT);
  }

  const script = scripted([{ content: 'hello there', finishReason: 'stop' }]);
  const loop = createToolLoop({
    complete: script.complete,
    execute: echo,
    limits: { maxSteps: 2 },
    guidance: 'none',
  });
  const result = await loop.run({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(result.answer, 'hello there');
  assert.equal(result.endedBy, 'answer');
  assert.equal(result.finishReason, 'stop');
  assert.equal(result.steps, 1);
  assert.equal(result.toolCalls, 0);
  assert.equal(result.rounds, 0);
  assert.equal(result.schema, TOOL_LOOP_SCHEMA);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.messages), true);
  assert.equal(Object.isFrozen(result.messages[0]), true);
  assert.equal(script.requests[0]!.toolChoice, 'none');
  assert.deepEqual(script.requests[0]!.tools, []);
  assert.equal(script.requests[0]!.finalizing, false);
  assert.equal(script.requests[0]!.step, 0);
  assert.deepEqual(script.requests[0]!.messages, [{ role: 'user', content: 'hi' }]);
  assert.deepEqual(result.messages, [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello there' },
  ]);
  assert.deepEqual(loop.stats(), {
    runs: 1, requests: 1, toolCalls: 0, rounds: 0, blocked: 0, invalid: 0, failed: 0, repaired: 0,
    claimNudges: 0, unsupportedClaims: 0,
  });
});

test('tool loop appends the tool guidance to the system message exactly once', async () => {
  const run = async (messages: ToolLoopRunInput['messages'], guidance?: 'append' | 'none') => {
    const script = scripted([{ content: 'ok' }]);
    const loop = createToolLoop({
      complete: script.complete,
      execute: echo,
      limits: { maxSteps: 2 },
      ...(guidance === undefined ? {} : { guidance }),
    });
    await loop.run({ messages });
    return script.requests[0]!.messages;
  };
  const noSystem = await run([{ role: 'user', content: 'hi' }]);
  assert.deepEqual(noSystem[0], { role: 'system', content: AGENT_TOOL_TURN_GUIDANCE });
  assert.deepEqual(noSystem[1], { role: 'user', content: 'hi' });

  const withSystem = await run([{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' }]);
  assert.equal(withSystem[0]!.content, `be brief\n\n${AGENT_TOOL_TURN_GUIDANCE}`);

  const already = await run([{ role: 'system', content: AGENT_TOOL_TURN_GUIDANCE }, { role: 'user', content: 'hi' }]);
  assert.equal(already[0]!.content, AGENT_TOOL_TURN_GUIDANCE);

  const emptySystem = await run([{ role: 'system', content: '' }, { role: 'user', content: 'hi' }]);
  assert.equal(emptySystem[0]!.content, AGENT_TOOL_TURN_GUIDANCE);

  const noGuidance = await run([{ role: 'user', content: 'hi' }], 'none');
  assert.equal(noGuidance.length, 1);
  assert.equal(noGuidance[0]!.role, 'user');
});

test('tool loop applies the turn policy only when tools are offered', async () => {
  const tools = [{ type: 'function', function: { name: 'lookup' } }];
  const script = scripted([
    { calls: [call('c1', 'lookup', { q: 'a' })] },
    { content: 'done' },
  ]);
  const loop = createToolLoop({
    complete: script.complete,
    execute: (input) => ({ echoed: input.arguments }),
    tools,
    limits: { maxSteps: 4, reserveSteps: 2 },
    turnPolicy: 'first_step_required',
  });
  const result = await loop.run({ messages: [{ role: 'user', content: 'find a' }] });
  assert.equal(result.endedBy, 'answer');
  assert.equal(script.requests[0]!.toolChoice, 'required');
  assert.equal(script.requests[1]!.toolChoice, 'auto');
  assert.equal(script.requests[0]!.step, 0);
  assert.equal(script.requests[1]!.step, 1);
  assert.ok(script.requests[0]!.messages.some((message) => message.role === 'system'));

  const noTools = scripted([{ content: 'plain answer' }]);
  const chatOnly = createToolLoop({
    complete: noTools.complete,
    execute: echo,
    tools: [],
    limits: { maxSteps: 2 },
    turnPolicy: 'first_step_required',
    guidance: 'none',
  });
  await chatOnly.run({ messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(noTools.requests[0]!.toolChoice, 'none');
});

test('tool loop executes calls in order, reports results and stops on the answer', async () => {
  const script = scripted([
    { content: 'looking', calls: [call('c1', 'get', { q: 'jam' }), call('c2', 'count', '{"n":2}')] },
    { content: 'found it' },
  ]);
  const executed: unknown[] = [];
  const loop = createToolLoop({
    complete: script.complete,
    execute: async (input, context) => {
      executed.push({ input, context });
      return input.name === 'get' ? { value: 'apricot jam' } : 2;
    },
    tools: [{ type: 'function', function: { name: 'get' } }, { type: 'function', function: { name: 'count' } }],
    limits: { maxSteps: 4 },
    guidance: 'none',
  });
  const result = await loop.run({ messages: [{ role: 'user', content: 'qty of jam?' }] });
  assert.equal(result.answer, 'found it');
  assert.equal(result.toolCalls, 2);
  assert.equal(result.rounds, 1);
  assert.equal(result.steps, 2);
  assert.equal(result.failed, 0);
  assert.deepEqual(executed, [
    { input: { id: 'c1', name: 'get', arguments: { q: 'jam' } }, context: { step: 0, index: 0, callId: 'c1' } },
    { input: { id: 'c2', name: 'count', arguments: { n: 2 } }, context: { step: 0, index: 1, callId: 'c2' } },
  ]);
  const toolMessages = script.requests[1]!.messages.filter((message) => message.role === 'tool');
  assert.deepEqual(toolMessages, [
    { role: 'tool', toolCallId: 'c1', content: '{"ok":true,"content":{"value":"apricot jam"}}' },
    { role: 'tool', toolCallId: 'c2', content: '{"ok":true,"content":2}' },
  ]);
  const assistant = script.requests[1]!.messages.find((message) => message.role === 'assistant');
  assert.equal(assistant?.toolCalls?.length, 2);
  assert.equal(assistant?.content, 'looking');
  const undefinedResult = scripted([{ calls: [call('u1', 'noop', {})] }, { content: 'ok' }]);
  const loop2 = createToolLoop({
    complete: undefinedResult.complete, execute: () => undefined, limits: { maxSteps: 3 }, guidance: 'none',
  });
  await loop2.run({ messages: [{ role: 'user', content: 'go' }] });
  assert.equal(undefinedResult.requests[1]!.messages.at(-1)?.content, '{"ok":true,"content":null}');
});

test('tool loop reports invalid arguments to the model without executing them', async () => {
  const script = scripted([
    {
      calls: [
        call('bad-json', 'get', '{not json'),
        call('bad-type', 'get', '[1,2]'),
        call('refused', 'get', '{}', { invalidReason: 'provider rejected arguments' }),
        call('forgiven', 'get', '{}', { invalidReason: '' }),
      ],
    },
    { content: 'recovered' },
  ]);
  const executed: string[] = [];
  const loop = createToolLoop({
    complete: script.complete,
    execute: (input) => { executed.push(input.id); return 'ok'; },
    limits: { maxSteps: 3 },
    guidance: 'none',
  });
  const result = await loop.run({ messages: [{ role: 'user', content: 'go' }] });
  assert.equal(result.invalid, 3);
  assert.equal(result.toolCalls, 4);
  assert.equal(result.rounds, 1);
  assert.deepEqual(executed, ['forgiven']);
  const toolMessages = script.requests[1]!.messages.filter((message) => message.role === 'tool');
  assert.deepEqual(toolMessages.map((message) => message.toolCallId), ['bad-json', 'bad-type', 'refused', 'forgiven']);
  assert.equal(toolMessages[0]!.content, JSON.stringify({
    ok: false, code: 'E_TOOL_ARGUMENTS_INVALID', message: 'arguments are not valid JSON',
  }));
  assert.equal(toolMessages[1]!.content, JSON.stringify({
    ok: false, code: 'E_TOOL_ARGUMENTS_INVALID', message: 'arguments must be a JSON object',
  }));
  assert.equal(toolMessages[2]!.content, JSON.stringify({
    ok: false, code: 'E_TOOL_ARGUMENTS_INVALID', message: 'provider rejected arguments',
  }));
  assert.equal(result.endedBy, 'answer');
});

test('tool loop blocks identical repeats, records failures and honours repeatable tools', async () => {
  const script = scripted([
    { calls: [call('a1', 'write', { p: 'x' })] },
    { calls: [call('a2', 'write', { p: 'x' })] },
    { calls: [call('a3', 'boom', { p: 'y' })] },
    { calls: [call('a4', 'boom', { p: 'y' })] },
    { content: 'done' },
  ]);
  const executed: string[] = [];
  const loop = createToolLoop({
    complete: script.complete,
    execute: (input) => {
      executed.push(input.id);
      if (input.name === 'boom') {
        const failure = new Error('tool exploded') as Error & { code?: string };
        failure.code = 'E_TOOL_BOOM';
        throw failure;
      }
      return 'written';
    },
    limits: { maxSteps: 6 },
    guidance: 'none',
  });
  const result = await loop.run({ messages: [{ role: 'user', content: 'go' }] });
  assert.deepEqual(executed, ['a1', 'a3']);
  assert.equal(result.blocked, 2);
  assert.equal(result.failed, 1);
  assert.equal(result.rounds, 4);
  assert.equal(result.toolCalls, 4);
  const third = script.requests[2]!.messages.at(-1);
  assert.equal(third?.content, JSON.stringify({
    ok: false,
    code: 'repeat_success',
    message: 'Tool write already succeeded with these exact arguments; its result is already in the conversation. Use that result instead of calling it again.',
  }));
  const fourth = script.requests[3]!.messages.at(-1);
  assert.equal(fourth?.content, JSON.stringify({
    ok: false,
    code: 'E_TOOL_BOOM',
    message: 'tool exploded',
  }));
  const fifth = script.requests[4]!.messages.at(-1);
  assert.equal(fifth?.content, JSON.stringify({
    ok: false,
    code: 'repeat_failure',
    message: 'Tool boom already failed with these exact arguments. Change the arguments or choose another tool instead of repeating the same call.',
  }));

  const repeatable = scripted([
    { calls: [call('r1', 'read', { p: 'x' })] },
    { calls: [call('r2', 'read', { p: 'x' })] },
    { content: 'done' },
  ]);
  const allowed: string[] = [];
  const loop2 = createToolLoop({
    complete: repeatable.complete,
    execute: (input) => { allowed.push(input.id); return 'v'; },
    limits: { maxSteps: 4 },
    guidance: 'none',
    guard: { repeatableTools: ['read'] },
  });
  const result2 = await loop2.run({ messages: [{ role: 'user', content: 'go' }] });
  assert.deepEqual(allowed, ['r1', 'r2']);
  assert.equal(result2.blocked, 0);

  const shapeless = scripted([
    { calls: [call('f1', 'odd', {})] },
    { content: 'fine' },
  ]);
  const loop3 = createToolLoop({
    complete: shapeless.complete,
    execute: () => { throw 'not an error object'; },
    limits: { maxSteps: 3 },
    guidance: 'none',
  });
  const result3 = await loop3.run({ messages: [{ role: 'user', content: 'go' }] });
  assert.equal(result3.failed, 1);
  assert.equal(shapeless.requests[1]!.messages.at(-1)?.content, JSON.stringify({
    ok: false, code: 'E_TOOL_FAILED', message: 'tool execution failed',
  }));
});

test('tool loop repairs re-quoted values through the ledger recursively', async () => {
  const body = 'First line of the note\nsecond line of the note';
  const script = scripted([
    { calls: [call('g1', 'load', {})] },
    { calls: [call('g2', 'save', { body: 'first line of the note second line of the note', meta: { tags: ['x', 4, null, { deep: 'FIRST  LINE of the note SECOND line of the note' }] }, count: 3 })] },
    { content: 'saved' },
  ]);
  const received: unknown[] = [];
  const loop = createToolLoop({
    complete: script.complete,
    execute: (input) => {
      received.push(input.arguments);
      return input.name === 'load' ? { body } : 'saved';
    },
    limits: { maxSteps: 5 },
    guidance: 'none',
  });
  const result = await loop.run({ messages: [{ role: 'user', content: 'copy it' }] });
  assert.equal(result.repaired, 2);
  assert.deepEqual(received[1], {
    body,
    meta: { tags: ['x', 4, null, { deep: body }] },
    count: 3,
  });

  const off = scripted([
    { calls: [call('g1', 'load', {})] },
    { calls: [call('g2', 'save', { body: 'first line of the note second line of the note' })] },
    { content: 'saved' },
  ]);
  const missed: unknown[] = [];
  const loop2 = createToolLoop({
    complete: off.complete,
    execute: (input) => {
      missed.push(input.arguments);
      return input.name === 'load' ? { body } : 'saved';
    },
    limits: { maxSteps: 5 },
    guidance: 'none',
    fidelity: false,
  });
  const result2 = await loop2.run({ messages: [{ role: 'user', content: 'copy it' }] });
  assert.equal(result2.repaired, 0);
  assert.equal((missed[1] as { body: string }).body, 'first line of the note second line of the note');
});

test('tool loop reserves the final round for a tool-free answer', async () => {
  const tools = [{ type: 'function', function: { name: 'lookup' } }];
  const script = scripted([
    { calls: [call('c1', 'lookup', { q: 'a' })] },
    { content: 'final answer' },
  ]);
  const loop = createToolLoop({
    complete: script.complete,
    execute: () => 'partial evidence',
    tools,
    limits: { maxSteps: 2, reserveSteps: 1 },
    turnPolicy: 'first_step_required',
  });
  const result = await loop.run({ messages: [{ role: 'user', content: 'why?' }] });
  assert.equal(result.endedBy, 'budget_finalize');
  assert.equal(result.answer, 'final answer');
  assert.equal(result.steps, 2);
  assert.equal(result.rounds, 1);
  assert.equal(script.requests[1]!.finalizing, true);
  assert.equal(script.requests[1]!.toolChoice, 'none');
  assert.deepEqual(script.requests[1]!.tools, []);
  const last = script.requests[1]!.messages.at(-1);
  assert.deepEqual(last, { role: 'user', content: FINALIZE_ANSWER_GUIDANCE });

  const refused = scripted([
    { calls: [call('c1', 'lookup', { q: 'a' })] },
    { calls: [call('c2', 'lookup', { q: 'b' })] },
  ]);
  const executed: string[] = [];
  const loop2 = createToolLoop({
    complete: refused.complete,
    execute: (input) => { executed.push(input.id); return 'v'; },
    tools,
    limits: { maxSteps: 2, reserveSteps: 1 },
  });
  const result2 = await loop2.run({ messages: [{ role: 'user', content: 'why?' }] });
  assert.equal(result2.endedBy, 'finalize_refused');
  assert.equal(result2.answer, '');
  assert.deepEqual(executed, ['c1']);

  const emptyFinal = scripted([
    { calls: [call('c1', 'lookup', { q: 'a' })] },
    { content: '   ' },
  ]);
  const loop3 = createToolLoop({
    complete: emptyFinal.complete,
    execute: () => 'v',
    tools,
    limits: { maxSteps: 2, reserveSteps: 1 },
  });
  assert.equal((await loop3.run({ messages: [{ role: 'user', content: 'why?' }] })).endedBy, 'finalize_refused');

  const immediate = scripted([{ content: 'straight answer' }]);
  const loop4 = createToolLoop({
    complete: immediate.complete,
    execute: () => 'v',
    tools,
    limits: { maxSteps: 1, reserveSteps: 1 },
    turnPolicy: 'first_step_required',
    guidance: 'none',
  });
  const result4 = await loop4.run({ messages: [{ role: 'user', content: 'why?' }] });
  assert.equal(result4.endedBy, 'budget_finalize');
  assert.equal(immediate.requests.length, 1);
  assert.equal(immediate.requests[0]!.finalizing, true);
  assert.equal(immediate.requests[0]!.toolChoice, 'none');
  assert.deepEqual(immediate.requests[0]!.tools, []);
});

test('tool loop stops with an empty ending when the model answers nothing', async () => {
  const script = scripted([{ content: '   ' }]);
  const loop = createToolLoop({
    complete: script.complete,
    execute: echo,
    limits: { maxSteps: 2 },
    guidance: 'none',
  });
  const result = await loop.run({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(result.endedBy, 'empty');
  assert.equal(result.answer, '   ');
  assert.equal(result.finishReason, null);
});

test('tool loop honours the observability facade: veto, events and tool metrics', async () => {
  const records: TelemetryRecord[] = [];
  const port: TelemetryPort = {
    contract: 'operon.telemetry.port/1',
    emit(list) { records.push(...list); },
  };
  const hooks = createPipelineHooks();
  const observed: string[] = [];
  hooks.observe('*', (event) => { observed.push(event.node); });
  hooks.intercept('agent.tool.before', (event) => (
    event.attributes['operon.tool.name'] === 'blocked'
      ? { allow: false, code: 'E_HOOK_DENIED', reason: 'policy says no' }
      : undefined
  ));
  const obs = createObservability({ hooks, telemetry: port });
  const script = scripted([
    { calls: [call('b1', 'blocked', {})] },
    { calls: [call('b2', 'harmless', {})] },
    { calls: [call('b3', 'explodes', {})] },
    { content: 'done' },
  ]);
  const loop = createToolLoop({
    complete: script.complete,
    execute: (input) => {
      if (input.name === 'explodes') throw new Error('kaboom');
      return 'fine';
    },
    limits: { maxSteps: 5 },
    guidance: 'none',
    observability: obs,
    ids: { runId: 'run-7', traceId: 'a'.repeat(32) },
  });
  const result = await loop.run({ messages: [{ role: 'user', content: 'go' }] });
  assert.equal(result.blocked, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.toolCalls, 3);
  assert.equal(script.requests[1]!.messages.at(-1)?.content, JSON.stringify({
    ok: false, code: 'E_HOOK_DENIED', message: 'policy says no',
  }));
  const metrics = records.filter((record): record is TelemetryMetric => record.kind === 'metric'
    && record.name === 'operon.tool.calls');
  assert.equal(metrics.length, 2);
  assert.deepEqual(metrics.map((metric) => metric.attributes['operon.outcome']), ['ok', 'error']);
  assert.deepEqual(metrics.map((metric) => metric.attributes['operon.tool.source']), ['gateway', 'gateway']);
  const durations = records.filter((record) => record.kind === 'metric' && record.name === 'operon.tool.duration');
  assert.equal(durations.length, 2);
  assert.deepEqual(observed, [
    'agent.tool.before', 'agent.tool.before', 'agent.tool.after', 'agent.tool.before', 'agent.tool.after',
  ]);
  assert.equal(hooks.stats().denied, 1);
});

test('tool loop accumulates stats across runs and accepts per-run tool overrides', async () => {
  const script = scripted([
    { calls: [call('c1', 'lookup', { q: 'a' })] },
    { content: 'first' },
    { content: 'second' },
  ]);
  const tools = [{ type: 'function', function: { name: 'lookup' } }];
  const override = [{ type: 'function', function: { name: 'other' } }];
  const loop = createToolLoop({
    complete: script.complete,
    execute: () => 'v',
    tools,
    limits: { maxSteps: 3 },
    guidance: 'none',
  });
  const first = await loop.run({ messages: [{ role: 'user', content: 'one' }] });
  const second = await loop.run({ messages: [{ role: 'user', content: 'two' }], tools: override });
  assert.equal(first.answer, 'first');
  assert.equal(second.answer, 'second');
  assert.deepEqual(script.requests[0]!.tools, tools);
  assert.deepEqual(script.requests[2]!.tools, override);
  assert.deepEqual(loop.stats(), {
    runs: 2, requests: 3, toolCalls: 1, rounds: 1, blocked: 0, invalid: 0, failed: 0, repaired: 0,
    claimNudges: 0, unsupportedClaims: 0,
  });
  assert.equal(Object.isFrozen(loop.stats()), true);
});

test('tool loop propagates completer failures and accepts frozen input messages', async () => {
  const loop = createToolLoop({
    complete: () => { throw new Error('transport down'); },
    execute: echo,
    limits: { maxSteps: 2 },
    guidance: 'none',
  });
  await assert.rejects(() => loop.run({ messages: [{ role: 'user', content: 'hi' }] }), /transport down/);

  const script = scripted([{ content: 'ok' }]);
  const accepting = createToolLoop({
    complete: script.complete,
    execute: echo,
    limits: { maxSteps: 2 },
    guidance: 'none',
  });
  const input = Object.freeze([
    Object.freeze({ role: 'user' as const, content: 'hi' }),
    Object.freeze({
      role: 'assistant' as const,
      content: '',
      toolCalls: Object.freeze([Object.freeze({ id: 'c0', name: 'get', arguments: '{}' })]),
    }),
    Object.freeze({ role: 'tool' as const, content: '{"ok":true}', toolCallId: 'c0' }),
  ]);
  const result = await accepting.run({ messages: input });
  assert.equal(result.answer, 'ok');
  assert.equal(script.requests[0]!.messages[1]!.toolCalls?.[0]!.id, 'c0');
  assert.equal(script.requests[0]!.messages[2]!.toolCallId, 'c0');
});

// ── Action-claim audit ───────────────────────────────────────────────────

test('tool loop validates the claims option', () => {
  const base = { complete: () => ({ content: 'ok' }), execute: echo, limits: { maxSteps: 3 } };
  loopError(() => createToolLoop({ ...base, claims: 'yes' } as never));
  loopError(() => createToolLoop({ ...base, claims: { nudge: 'yes' } } as never));
  loopError(() => createToolLoop({ ...base, claims: { maxNudges: -1 } } as never));
  loopError(() => createToolLoop({ ...base, claims: { maxNudges: 9 } } as never));
  loopError(() => createToolLoop({ ...base, claims: { maxNudges: 1.5 } } as never));
  loopError(() => createToolLoop({ ...base, claims: { maxNudges: '2' } } as never));
  const observeOnly = createToolLoop({ ...base, guidance: 'none', claims: { nudge: false, maxNudges: 2 } });
  assert.equal(observeOnly.schema, TOOL_LOOP_SCHEMA);
  const noNudge = createToolLoop({ ...base, guidance: 'none', claims: { maxNudges: 3 } });
  assert.equal(noNudge.schema, TOOL_LOOP_SCHEMA);
});

test('tool loop audits final answers by default without changing the transcript', async () => {
  const script = scripted([{ content: 'I have sent the message.' }]);
  const loop = createToolLoop({
    complete: script.complete, execute: echo, limits: { maxSteps: 3 }, guidance: 'none',
    guard: false, fidelity: false,
    tools: [{ type: 'function', function: { name: 'send_message' } }, { name: 'other' }, 'send_mail', 7],
  });
  const result = await loop.run({ messages: [{ role: 'user', content: 'send it' }] });
  assert.equal(result.claimNudges, 0);
  assert.equal(result.unsupportedClaims, 1);
  assert.equal(result.endedBy, 'answer');
  assert.equal(result.steps, 1);
  assert.equal(script.requests.length, 1);
  assert.equal(loop.stats().unsupportedClaims, 1);
  assert.equal(loop.stats().claimNudges, 0);
});

test('tool loop nudges once on an unsupported claim and accepts the corrected answer', async () => {
  const script = scripted([
    { content: 'Done — the report has been archived.' },
    { content: 'I could not archive the report because archiving is unavailable.' },
  ]);
  const loop = createToolLoop({
    complete: script.complete, execute: echo, limits: { maxSteps: 4 }, guidance: 'none',
    guard: false, fidelity: false, claims: { nudge: true },
    tools: [{ name: 'archive_report' }],
  });
  const result = await loop.run({ messages: [{ role: 'user', content: 'archive it' }] });
  assert.equal(result.claimNudges, 1);
  assert.equal(result.unsupportedClaims, 1);
  assert.equal(result.steps, 2);
  assert.equal(result.endedBy, 'answer');
  assert.equal(script.requests.length, 2);
  const nudged = script.requests[1]!.messages;
  assert.equal(nudged[nudged.length - 1]!.role, 'user');
  assert.match(nudged[nudged.length - 1]!.content, /archive_report/);
  assert.equal(result.messages[1]!.content, 'Done — the report has been archived.');
  assert.equal(result.messages[2]!.role, 'user');
});

test('tool loop respects maxNudges zero while still observing claims', async () => {
  const script = scripted([{ content: 'I archived the report.' }]);
  const loop = createToolLoop({
    complete: script.complete, execute: echo, limits: { maxSteps: 3 }, guidance: 'none',
    guard: false, fidelity: false, claims: { nudge: true, maxNudges: 0 }, tools: ['archive_report'],
  });
  const result = await loop.run({ messages: [{ role: 'user', content: 'go' }] });
  assert.equal(result.claimNudges, 0);
  assert.equal(result.unsupportedClaims, 1);
  assert.equal(result.steps, 1);
});

test('tool loop supports claims backed by a successful call and not by a failed one', async () => {
  const okScript = scripted([
    { calls: [call('c1', 'send_message', { text: 'hi' })], content: '' },
    { content: 'I have sent the message.' },
  ]);
  const okLoop = createToolLoop({
    complete: okScript.complete, execute: echo, limits: { maxSteps: 4 }, guidance: 'none',
    guard: false, fidelity: false, claims: { nudge: true }, tools: [{ name: 'send_message' }],
  });
  const okResult = await okLoop.run({ messages: [{ role: 'user', content: 'send' }] });
  assert.equal(okResult.unsupportedClaims, 0);
  assert.equal(okResult.claimNudges, 0);

  const badScript = scripted([
    { calls: [call('c1', 'send_message', { text: 'hi' })], content: '' },
    { content: 'I have sent the message.' },
    { content: 'The send failed.' },
  ]);
  const badLoop = createToolLoop({
    complete: badScript.complete, execute: () => { throw new Error('smtp down'); }, limits: { maxSteps: 4 },
    guidance: 'none', guard: false, fidelity: false, claims: { nudge: true }, tools: [{ name: 'send_message' }],
  });
  const badResult = await badLoop.run({ messages: [{ role: 'user', content: 'send' }] });
  assert.equal(badResult.unsupportedClaims, 1);
  assert.equal(badResult.claimNudges, 1);
  assert.equal(badResult.failed, 1);
});

test('tool loop skips the claim audit when disabled or when no tool name is resolvable', async () => {
  const script = scripted([{ content: 'I have sent the message.' }]);
  const disabled = createToolLoop({
    complete: script.complete, execute: echo, limits: { maxSteps: 3 }, guidance: 'none',
    guard: false, fidelity: false, claims: false, tools: [{ name: 'send_message' }],
  });
  const a = await disabled.run({ messages: [{ role: 'user', content: 'go' }] });
  assert.equal(a.unsupportedClaims, 0);

  const bare = scripted([{ content: 'I have sent the message.' }]);
  const noTools = createToolLoop({
    complete: bare.complete, execute: echo, limits: { maxSteps: 3 }, guidance: 'none',
    guard: false, fidelity: false, tools: [' ', { function: 5 }, { unknown: true }],
  });
  const b = await noTools.run({ messages: [{ role: 'user', content: 'go' }] });
  assert.equal(b.unsupportedClaims, 0);
  assert.equal(b.claimNudges, 0);
});
