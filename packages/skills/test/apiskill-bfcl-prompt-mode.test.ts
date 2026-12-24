import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  API_SKILL_ERRORS, BFCL_PROMPT_MODE_PROTOCOL, BFCL_PROMPT_MODE_SCHEMA,
  parseBfclPromptModeCalls, renderBfclPromptModeSystem, runBfclPromptArm,
} from '../dist/index.js';

const isCode = (code: string) => (error: unknown): boolean =>
  (error as { code?: string }).code === code;

const fn = (name: string, properties: Record<string, unknown>, required: string[] = []) => ({
  name, description: 'test function', parameters: { type: 'dict', properties, required },
});

const item = (id: string, category: string, content: string, extra: Record<string, unknown> = {}) => ({
  id,
  category,
  messages: [{ role: 'user', content }],
  functions: [fn('math_add', { x: { type: 'integer' } }, ['x'])],
  groundTruth: [{ math_add: { x: [1] } }],
  ...extra,
});

function stats(requests: number) {
  return {
    schema: 'operon.apiskill.chat-stats/v1', provider: 'deepseek', model: 'deepseek-chat',
    requests, retries: 0, rateLimited: 0, promptTokens: 10, completionTokens: 5, totalTokens: 15,
    maxRequests: 10, maxTotalTokens: 1000, remainingRequests: 10 - requests, remainingTokens: 985,
  };
}

function chatClient(
  replies: unknown[],
  recorded: Array<{ messages: unknown; options: unknown }> = [],
  requests = replies.length,
) {
  let index = 0;
  return {
    recorded,
    client: {
      chat: async (messages: unknown, options: unknown) => {
        recorded.push({ messages, options });
        const next = replies[Math.min(index, replies.length - 1)];
        index += 1;
        if (next instanceof Error) throw next;
        return next;
      },
      stats: () => stats(requests),
    },
  };
}

test('renderBfclPromptModeSystem embeds the protocol, the definitions and an optional system prompt', () => {
  const functions = [fn('math_add', { x: { type: 'integer' } }, ['x'])];
  const bare = renderBfclPromptModeSystem(functions);
  assert.ok(bare.startsWith(BFCL_PROMPT_MODE_PROTOCOL));
  assert.ok(bare.endsWith(`Available functions:\n${JSON.stringify(functions)}`));
  const prefixed = renderBfclPromptModeSystem(functions, 'Follow the rules.');
  assert.ok(prefixed.startsWith('Follow the rules.\n\n'));
  assert.ok(prefixed.endsWith(JSON.stringify(functions)));
  assert.throws(() => renderBfclPromptModeSystem('x'), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => renderBfclPromptModeSystem(functions, 5), isCode(API_SKILL_ERRORS.INPUT));
});

test('parseBfclPromptModeCalls decodes JSON arrays, fenced blocks and prose-wrapped replies', () => {
  const calls = parseBfclPromptModeCalls('[{"name":"math_add","arguments":{"x":1}}]');
  assert.deepEqual(calls, [{ name: 'math_add', arguments: { x: 1 }, valid: true, error: null }]);
  assert.deepEqual(parseBfclPromptModeCalls('[]'), []);
  assert.deepEqual(parseBfclPromptModeCalls('```json\n[{"name":"math_add","arguments":{}}]\n```'),
    [{ name: 'math_add', arguments: {}, valid: true, error: null }]);
  assert.deepEqual(parseBfclPromptModeCalls('```json\n[{"name":"math_add","arguments":{"x":2}}]'),
    [{ name: 'math_add', arguments: { x: 2 }, valid: true, error: null }]);
  assert.deepEqual(parseBfclPromptModeCalls('```[{"name":"f","arguments":{}}]```'),
    [{ name: 'f', arguments: {}, valid: true, error: null }]);
  assert.deepEqual(parseBfclPromptModeCalls('```\nReading: [{"name":"f","arguments":{}}]\n```'),
    [{ name: 'f', arguments: {}, valid: true, error: null }]);
  assert.deepEqual(parseBfclPromptModeCalls('Here you go: [{"name":"f","arguments":{"a":1}}] — done.'),
    [{ name: 'f', arguments: { a: 1 }, valid: true, error: null }]);
  assert.deepEqual(parseBfclPromptModeCalls('[{"name":" math_add ","arguments":{}}]'),
    [{ name: 'math_add', arguments: {}, valid: true, error: null }]);
});

test('parseBfclPromptModeCalls reports malformed replies and malformed entries as invalid calls', () => {
  for (const raw of [undefined, null, 5, {}, '', '   ', '']) {
    const calls = parseBfclPromptModeCalls(raw);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.valid, false);
    assert.equal(calls[0]!.name, '');
    assert.ok(typeof calls[0]!.error === 'string' && calls[0]!.error.length > 0);
  }
  assert.match(parseBfclPromptModeCalls('no calls today')[0]!.error!, /no JSON call array/);
  assert.match(parseBfclPromptModeCalls('[not json')[0]!.error!, /no JSON call array/);
  assert.match(parseBfclPromptModeCalls('[{"name":"f","arguments":}]')[0]!.error!, /not valid JSON/);
  const mixed = parseBfclPromptModeCalls(
    '[{"name":"f","arguments":{"a":1}},{"name":"","arguments":{}},{"name":"g","arguments":[1]},5,"x"]',
  );
  assert.equal(mixed.length, 5);
  assert.equal(mixed[0]!.valid, true);
  assert.deepEqual(mixed.slice(1).map((call) => call.valid), [false, false, false, false]);
  assert.ok(mixed.slice(1).every((call) => /non-empty string name/.test(call.error!)));
});

test('runBfclPromptArm validates its client, options and item contract before any request', async () => {
  const client = chatClient([{ content: '[]' }]).client;
  const valid = item('a', 'simple_python', 'hello');
  for (const options of [undefined, null, 5]) {
    await assert.rejects(runBfclPromptArm(options), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const badClient of [undefined, null, {}, { chat() {} }, { stats() {} }, { chat() {}, stats: 5 }]) {
    await assert.rejects(runBfclPromptArm({ client: badClient, items: [valid] }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const items of [undefined, 'x', [], [null]]) {
    await assert.rejects(runBfclPromptArm({ client, items }), isCode(API_SKILL_ERRORS.INPUT));
  }
  await assert.rejects(runBfclPromptArm({ client, items: [item('', 'simple_python', 'x')] }), /non-empty id/);
  await assert.rejects(runBfclPromptArm({ client, items: [item('a', 'qa', 'x')] }), /unknown BFCL category qa/);
  await assert.rejects(runBfclPromptArm({ client, items: [valid], categories: ['qa'] }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(runBfclPromptArm({ client, items: [valid], categories: ['parallel'] }), /no BFCL items match/);
  for (const limitPerCategory of [0, 1.5, '2']) {
    await assert.rejects(runBfclPromptArm({ client, items: [valid], limitPerCategory, categories: ['simple_python'] }),
      /limitPerCategory/);
  }
  for (const systemPrompt of ['', 5]) {
    await assert.rejects(runBfclPromptArm({ client, items: [valid], systemPrompt, categories: ['simple_python'] }),
      /systemPrompt/);
  }
  for (const maxTokens of [0, 1.5, '2']) {
    await assert.rejects(runBfclPromptArm({ client, items: [valid], maxTokens, categories: ['simple_python'] }),
      /maxTokens/);
  }
  for (const temperature of [-1, 3, 'x']) {
    await assert.rejects(runBfclPromptArm({ client, items: [valid], temperature, categories: ['simple_python'] }),
      /temperature/);
  }
  await assert.rejects(runBfclPromptArm({ client, items: [valid], convertDots: 'x', categories: ['simple_python'] }),
    /convertDots/);
});

test('runBfclPromptArm scores a JSON-protocol reply and records the rendered system prompt', async () => {
  const recorded: Array<{ messages: unknown; options: unknown }> = [];
  const { client } = chatClient(
    [{ content: '[{"name":"math_add","arguments":{"x":1}}]' }], recorded,
  );
  const report = await runBfclPromptArm({
    client,
    items: [item('a', 'simple_python', 'add one'), item('b', 'simple_python', 'add one', {
      groundTruth: [{ 'math_add': { x: [2] } }],
    })],
    categories: ['simple_python'],
    limitPerCategory: 1,
    systemPrompt: 'Answer carefully.',
    maxTokens: 64,
    temperature: 0.25,
  });
  assert.equal(report.schema, BFCL_PROMPT_MODE_SCHEMA);
  assert.equal(report.status, 'completed');
  assert.equal(report.selected, 1);
  assert.equal(report.attempted, 1);
  assert.equal(report.passed, 1);
  assert.equal(report.accuracy, 1);
  assert.equal(report.coverage, 1);
  assert.equal(report.systemPromptHash, createHash('sha256').update('Answer carefully.').digest('hex'));
  assert.equal(report.protocolHash, createHash('sha256').update(BFCL_PROMPT_MODE_PROTOCOL).digest('hex'));
  assert.deepEqual(report.client, stats(1));
  assert.ok(Object.isFrozen(report));
  assert.ok(Object.isFrozen(report.categories));
  const sent = recorded[0]!;
  const messages = sent.messages as Array<{ role: string; content: string }>;
  assert.equal(messages[0]!.role, 'system');
  assert.ok(messages[0]!.content.startsWith('Answer carefully.\n\n'));
  assert.ok(messages[0]!.content.includes(JSON.stringify(item('a', 'simple_python', 'x').functions)));
  assert.deepEqual(messages.slice(1), [{ role: 'user', content: 'add one' }]);
  assert.deepEqual(sent.options, { maxTokens: 64, temperature: 0.25 });
});

test('runBfclPromptArm reports failures for unparsed replies, scope errors and non-object replies', async () => {
  const { client } = chatClient([
    { content: '[]' },
    { content: 'not json' },
    'plain text',
    new Error('boom'),
  ], [], 4);
  const report = await runBfclPromptArm({
    client,
    items: [
      item('a', 'simple_python', 'add one'),
      item('b', 'simple_python', 'add one'),
      item('c', 'simple_python', 'add one'),
      item('d', 'simple_python', 'add one'),
    ],
  });
  assert.equal(report.systemPromptHash, null);
  assert.equal(report.status, 'completed');
  assert.equal(report.attempted, 4);
  assert.equal(report.passed, 0);
  assert.equal(report.failed, 4);
  const types = report.failures.map((failure) => failure.errorType);
  assert.equal(types[0], 'simple_function_checker:wrong_count');
  assert.equal(types[1], 'tool_call:malformed_arguments');
  assert.equal(types[2], 'tool_call:malformed_arguments');
  assert.equal(types[3], 'tool_call:request_error');
  assert.deepEqual(Object.keys(report.categories.simple_python!.errorsByType).length, 3);
});

test('runBfclPromptArm stops on a budget error and leaves remaining items not-run', async () => {
  const budget = Object.assign(new Error('budget reached'), { code: API_SKILL_ERRORS.BUDGET });
  const { client } = chatClient([{ content: '[{"name":"math_add","arguments":{"x":1}}]' }, budget], [], 2);
  const report = await runBfclPromptArm({
    client,
    items: [item('a', 'simple_python', 'one'), item('b', 'simple_python', 'two'), item('c', 'simple_python', 'three')],
  });
  assert.equal(report.status, 'budget-exhausted');
  assert.equal(report.budgetError, 'budget reached');
  assert.equal(report.attempted, 1);
  assert.equal(report.passed, 1);
  assert.equal(report.notRun, 2);
  assert.equal(report.coverage, 1 / 3);
  assert.equal(report.categories.simple_python!.notRun, 2);
});

test('runBfclPromptArm leaves an untouched category null and a fully aborted run without accuracy', async () => {
  const budget = Object.assign(new Error('budget reached'), { code: API_SKILL_ERRORS.BUDGET });
  const { client } = chatClient([budget], [], 1);
  const report = await runBfclPromptArm({
    client,
    items: [
      item('a', 'simple_python', 'one'),
      item('p', 'parallel', 'two', { functions: [fn('math_add', { x: { type: 'integer' } }, ['x'])] }),
    ],
  });
  assert.equal(report.attempted, 0);
  assert.equal(report.accuracy, null);
  assert.equal(report.notRun, 2);
  assert.equal(report.categories.simple_python!.accuracy, null);
  assert.equal(report.categories.parallel!.accuracy, null);
});

test('runBfclPromptArm keeps a coded error type and handles relevance items without ground truth', async () => {
  const coded = Object.assign(new Error('coded'), { code: 'llm:transport_error' });
  const { client } = chatClient([coded, { content: '[{"name":"math_add","arguments":{"x":1}}]' }], [], 2);
  const relevance = item('r', 'live_relevance', 'is this relevant?', { functions: [] });
  delete (relevance as Record<string, unknown>).groundTruth;
  const report = await runBfclPromptArm({
    client,
    items: [item('a', 'simple_python', 'one'), relevance],
    convertDots: false,
  });
  assert.equal(report.failures[0]!.errorType, 'llm:transport_error');
  assert.equal(report.passed, 1);
  assert.equal(report.categories.live_relevance!.total, 1);
});

test('runBfclPromptArm converts dotted function names to underscores when convertDots applies', async () => {
  const dotted = [fn('math.gcd', { x: { type: 'integer' } }, ['x'])];
  const itemWithDot = {
    id: 'dot', category: 'simple_python', messages: [{ role: 'user', content: 'gcd' }],
    functions: dotted, groundTruth: [{ 'math.gcd': { x: [1] } }],
  };
  const { client } = chatClient([{ content: '[{"name":"math.gcd","arguments":{"x":1}}]' }], [], 1);
  const converted = await runBfclPromptArm({ client, items: [itemWithDot] });
  assert.equal(converted.passed, 1);
  const literal = await runBfclPromptArm({ client, items: [itemWithDot], convertDots: true });
  assert.equal(literal.passed, 1);
  const underscored = {
    id: 'under', category: 'simple_python', messages: [{ role: 'user', content: 'gcd' }],
    functions: dotted, groundTruth: [{ math_gcd: { x: [1] } }],
  };
  const strict = await runBfclPromptArm({ client, items: [underscored], convertDots: false });
  assert.equal(strict.passed, 1);
});
