// Adapter between the product tool-call client and the agent tool loop.

import test from 'node:test';
import assert from 'node:assert/strict';
import { COMPOSE_ERRORS, ComposeError, createToolCallCompleter } from '../../dist/compose/index.js';
import { createToolLoop } from '../../dist/agent/index.js';
import type { ToolLoopMessage } from '../../dist/agent/index.js';

interface FakeCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown> | null;
  readonly valid: boolean;
  readonly error: string | null;
}

interface FakeResponse {
  readonly content: string | Record<string, unknown> | null;
  readonly calls: readonly FakeCall[];
  readonly finishReason: string | null;
}

interface RecordedRequest {
  readonly messages: readonly Record<string, unknown>[];
  readonly tools: readonly unknown[];
  readonly toolChoice: string | undefined;
}

function fakeClient(responses: readonly FakeResponse[]): {
  client: {
    call(request: {
      messages?: readonly Record<string, unknown>[];
      tools?: readonly unknown[];
      toolChoice?: string;
    }): Promise<FakeResponse>;
  };
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  let index = 0;
  return {
    requests,
    client: {
      async call(request) {
        requests.push({
          messages: request.messages ?? [],
          tools: request.tools ?? [],
          toolChoice: request.toolChoice,
        });
        const response = responses[index];
        index += 1;
        if (response === undefined) throw new Error('unexpected request');
        return response;
      },
    },
  };
}

test('createToolCallCompleter refuses a client without call()', () => {
  for (const bad of [null, undefined, {}, { call: 'no' }, []]) {
    assert.throws(() => createToolCallCompleter(bad as never), (error: unknown) => (
      error instanceof ComposeError && error.code === COMPOSE_ERRORS.E_COMPOSE_TOOL_LOOP_INPUT
    ));
  }
});

test('createToolCallCompleter maps messages, tools and both call shapes', async () => {
  const fake = fakeClient([
    {
      content: null,
      calls: [
        { id: 'c1', name: 'get', arguments: { q: 'x' }, valid: true, error: null },
        { id: 'c2', name: 'bad', arguments: null, valid: false, error: 'arguments are not JSON' },
        { id: 'c3', name: 'empty', arguments: null, valid: true, error: null },
        { id: 'c4', name: 'bad2', arguments: null, valid: false, error: null },
      ],
      finishReason: 'tool_calls',
    },
    { content: { facts: ['a'] }, calls: [], finishReason: 'stop' },
  ]);
  const tools = [{ type: 'function', function: { name: 'get' } }];
  const messages: ToolLoopMessage[] = [
    { role: 'system', content: 'be brief' },
    { role: 'user', content: 'go' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'old', name: 'get', arguments: '{"q":"y"}' }] },
    { role: 'tool', content: '{"ok":true}', toolCallId: 'old' },
  ];
  const seenArgs: unknown[] = [];
  const loop = createToolLoop({
    complete: createToolCallCompleter(fake.client as never),
    execute: (call) => { seenArgs.push(call.arguments); return 'r'; },
    tools,
    limits: { maxSteps: 5 },
    guidance: 'none',
  });
  const result = await loop.run({ messages, tools });
  assert.equal(result.endedBy, 'answer');
  assert.equal(result.answer, '{"facts":["a"]}');
  assert.equal(result.invalid, 2);
  assert.equal(result.toolCalls, 4);
  assert.equal(result.rounds, 1);
  assert.deepEqual(fake.requests[0]!.tools, tools);
  assert.equal(fake.requests[0]!.toolChoice, 'auto');
  assert.deepEqual(fake.requests[0]!.messages, [
    { role: 'system', content: 'be brief' },
    { role: 'user', content: 'go' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'old', type: 'function', function: { name: 'get', arguments: '{"q":"y"}' } }],
    },
    { role: 'tool', content: '{"ok":true}', tool_call_id: 'old' },
  ]);
  const second = fake.requests[1]!.messages;
  const assistant = second.find((message) => message.role === 'assistant'
    && Array.isArray(message.tool_calls) && (message.tool_calls as unknown[]).length === 4);
  assert.deepEqual(assistant?.tool_calls, [
    { id: 'c1', type: 'function', function: { name: 'get', arguments: '{"q":"x"}' } },
    { id: 'c2', type: 'function', function: { name: 'bad', arguments: '{}' } },
    { id: 'c3', type: 'function', function: { name: 'empty', arguments: '{}' } },
    { id: 'c4', type: 'function', function: { name: 'bad2', arguments: '{}' } },
  ]);
  const toolMessages = second.filter((message) => message.role === 'tool' && message.tool_call_id !== 'old');
  assert.deepEqual(toolMessages[0], {
    role: 'tool',
    content: '{"ok":true,"content":"r"}',
    tool_call_id: 'c1',
  });
  assert.deepEqual(toolMessages[1], {
    role: 'tool',
    content: JSON.stringify({ ok: false, code: 'E_TOOL_ARGUMENTS_INVALID', message: 'arguments are not JSON' }),
    tool_call_id: 'c2',
  });
  assert.deepEqual(toolMessages[3], {
    role: 'tool',
    content: JSON.stringify({ ok: false, code: 'E_TOOL_ARGUMENTS_INVALID', message: 'tool arguments are invalid' }),
    tool_call_id: 'c4',
  });
  assert.deepEqual(seenArgs, [{ q: 'x' }, {}]);
});

test('createToolCallCompleter keeps string content and null finish reason', async () => {
  const fake = fakeClient([{ content: 'plain', calls: [], finishReason: null }]);
  const completer = createToolCallCompleter(fake.client as never);
  const completion = await completer({
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    toolChoice: 'none',
    step: 0,
    finalizing: true,
  });
  assert.deepEqual(completion, { content: 'plain', calls: [], finishReason: null });
  assert.equal(fake.requests[0]!.toolChoice, 'none');
});
