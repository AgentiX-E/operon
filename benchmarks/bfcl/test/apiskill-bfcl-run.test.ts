import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_ERRORS, BFCL_ABSTENTION_REVIEW_MESSAGE, BFCL_RUN_SCHEMA, BFCL_TOOL_COMMITMENT_PROMPT, BFCL_TOOL_DISCIPLINE_PROMPT, BFCL_VALUE_FIDELITY_PROMPT, runBfclArm,
} from '../dist/index.js';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { PlannerError, createToolCallClient } = __skills;

const isCode = (code: string) => (error: unknown): boolean =>
  (error as { code?: string }).code === code;
const fn = (name: string, properties: Record<string, unknown>, required: string[] = []) => ({
  name, description: 'test function', parameters: { type: 'dict', properties, required },
});

interface RunItem {
  [key: string]: unknown;
  id: string;
  category: string;
  messages: Array<{ role: string; content: unknown }>;
  functions: unknown[];
  groundTruth?: unknown;
}

function item(id: string, category: string, content: string, extra: Record<string, unknown> = {}): RunItem {
  return {
    id,
    category,
    messages: [{ role: 'user', content }],
    functions: [fn('math.add', { x: { type: 'integer' } }, ['x'])],
    groundTruth: [{ 'math.add': { x: [1] } }],
    ...extra,
  };
}

function reply(res: ServerResponse, calls: unknown[], usage: Record<string, unknown> = {
  prompt_tokens: 10, completion_tokens: 5, total_tokens: 15,
}) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: null, tool_calls: calls }, finish_reason: 'tool_calls' }],
    usage,
  }));
}

const toolCall = (name: string, args: unknown) => ({
  id: `call_${name}`, type: 'function', function: { name, arguments: args },
});

test('runBfclArm validates its client, options and item contract before any request', async () => {
  const client = { call: async () => ({}), stats: () => ({}) };
  const valid = item('a', 'simple_python', 'hello');
  for (const options of [undefined, null, 5]) {
    await assert.rejects(runBfclArm(options), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const badClient of [undefined, null, {}, { call() {} }, { stats() {} }, { call() {}, stats: 5 }]) {
    await assert.rejects(runBfclArm({ client: badClient, items: [valid] }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const items of [undefined, 'x', [], [null]]) {
    await assert.rejects(runBfclArm({ client, items }), isCode(API_SKILL_ERRORS.INPUT));
  }
  await assert.rejects(runBfclArm({ client, items: [item('', 'simple_python', 'x')] }),
    /non-empty id/);
  await assert.rejects(runBfclArm({ client, items: [valid, item('a', 'simple_python', 'y')] }),
    /duplicate BFCL item id a/);
  await assert.rejects(runBfclArm({ client, items: [item('a', 'qa', 'x')] }),
    /unknown BFCL category qa/);
  for (const messages of [undefined, 'x', [], [null], [{ role: '', content: 'x' }], [{ role: 'user', content: 5 }]]) {
    await assert.rejects(runBfclArm({ client, items: [item('a', 'simple_python', 'x', { messages })] }),
      isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const functions of [undefined, 'x']) {
    await assert.rejects(runBfclArm({ client, items: [item('a', 'simple_python', 'x', { functions })] }),
      /functions array/);
  }
  await assert.rejects(runBfclArm({ client, items: [item('a', 'simple_python', 'x', { functions: [] })] }),
    /functions array/);
  await assert.rejects(runBfclArm({ client, items: [item('a', 'simple_python', 'x', { groundTruth: undefined })] }),
    /groundTruth array/);
  await assert.rejects(runBfclArm({ client, items: [item('a', 'multiple', 'x', { groundTruth: [] })] }),
    /groundTruth array/);
  for (const category of ['irrelevance', 'live_relevance', 'live_irrelevance']) {
    const noTruth = item('a', category, 'x');
    delete noTruth.groundTruth;
    const scored = await runBfclArm({ client, items: [noTruth] });
    assert.equal(scored.status, 'completed');
    assert.equal(scored.categories[category]!.total, 1);
    assert.equal(scored.passed + scored.failed, 1);
  }
  for (const category of ['irrelevance', 'live_relevance', 'live_irrelevance']) {
    const noFunctions = item('a', category, 'x', { functions: [] });
    delete noFunctions.groundTruth;
    const scored = await runBfclArm({ client, items: [noFunctions] });
    assert.equal(scored.status, 'completed');
    assert.equal(scored.systemPromptHash, null);
    assert.equal(scored.toolChoice, null);
    assert.equal(scored.categories[category]!.total, 1);
  }
  for (const categories of ['x', [], ['qa']]) {
    await assert.rejects(runBfclArm({ client, items: [valid], categories }),
      isCode(API_SKILL_ERRORS.INPUT));
  }
  await assert.rejects(runBfclArm({ client, items: [valid], categories: ['parallel'] }),
    /no BFCL items match/);
  for (const limitPerCategory of [0, 1.5, '2']) {
    await assert.rejects(runBfclArm({ client, items: [valid], limitPerCategory }),
      /limitPerCategory/);
  }
  assert.equal(BFCL_TOOL_DISCIPLINE_PROMPT.startsWith('You are a precise function-calling assistant.'), true);
  for (const systemPrompt of ['', 5]) {
    await assert.rejects(runBfclArm({ client, items: [valid], systemPrompt }), /systemPrompt/);
  }
  for (const maxTokens of [0, 1.5, -1]) {
    await assert.rejects(runBfclArm({ client, items: [valid], maxTokens }), /maxTokens/);
  }
  for (const temperature of [-1, 3, '0', Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(runBfclArm({ client, items: [valid], temperature }), /temperature/);
  }
  await assert.rejects(runBfclArm({ client, items: [valid], toolChoice: 'bad' }), /toolChoice/);
  await assert.rejects(runBfclArm({ client, items: [valid], convertDots: 'yes' }), /convertDots/);
});

interface ObservedBody {
  model: string;
  max_tokens: number;
  temperature: number;
  tool_choice: string;
  messages: Array<{ role: string; content: unknown }>;
  tools: Array<{
    function: {
      name: string;
      parameters: { properties: Record<string, { type: string }> };
    };
  }>;
}

interface ObservedRequest {
  headers: IncomingHttpHeaders;
  body: ObservedBody;
}

test('runBfclArm drives a real HTTP tool-call client, scores items and keeps secrets out', async () => {
  const seen: ObservedRequest[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as ObservedBody;
    seen.push({ headers: req.headers, body });
    const prompt = body.messages.at(-1)!.content;
    if (prompt === 'http500') {
      res.writeHead(500);
      res.end('boom');
    } else if (prompt === 'none') {
      reply(res, []);
    } else if (prompt === 'wrong') {
      reply(res, [toolCall('other', '{"x":1}')]);
    } else {
      reply(res, [toolCall('math_add', '{"x":1}')]);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-secret-value', maxRequests: 8, maxTotalTokens: 1000,
      timeoutMs: 5000, maxRetries: 0,
    });
    const items = [
      item('good', 'simple_python', 'good'),
      item('wrong', 'simple_python', 'wrong'),
      item('wrong2', 'simple_python', 'wrong'),
      item('rel', 'live_relevance', 'good', { groundTruth: undefined }),
      item('irr', 'live_irrelevance', 'none', { groundTruth: undefined }),
      item('irr-fail', 'irrelevance', 'good', { groundTruth: undefined }),
      item('http', 'multiple', 'http500'),
      item('skipped', 'simple_python', 'good'),
    ];
    const report = await runBfclArm({
      client, items, categories: ['simple_python', 'live_relevance', 'live_irrelevance', 'irrelevance', 'multiple'],
      limitPerCategory: 3, systemPrompt: 'Call the right tool.', maxTokens: 77, temperature: 0.2, toolChoice: 'required',
    });
    assert.equal(report.schema, BFCL_RUN_SCHEMA);
    assert.equal(report.status, 'completed');
    assert.equal(report.selected, 7);
    assert.equal(report.attempted, 7);
    assert.equal(report.passed, 3);
    assert.equal(report.failed, 4);
    assert.equal(report.notRun, 0);
    assert.equal(report.accuracy, 3 / 7);
    assert.equal(report.coverage, 1);
    assert.equal(report.budgetError, null);
    assert.equal(report.toolChoice, 'required');
    assert.equal(report.systemPromptHash, createHash('sha256').update('Call the right tool.').digest('hex'));
    assert.equal(report.categories.simple_python!.total, 3);
    assert.equal(report.categories.simple_python!.attempted, 3);
    assert.equal(report.categories.simple_python!.passed, 1);
    assert.equal(report.categories.simple_python!.failed, 2);
    assert.equal(report.categories.simple_python!.accuracy, 1 / 3);
    assert.deepEqual(report.categories.simple_python!.errorsByType, {
      'simple_function_checker:wrong_func_name': 2,
    });
    assert.equal(report.categories.live_relevance!.passed, 1);
    assert.equal(report.categories.live_irrelevance!.passed, 1);
    assert.equal(report.categories.irrelevance!.failed, 1);
    assert.deepEqual(report.categories.irrelevance!.errorsByType, { 'irrelevance_error:decoder_success': 1 });
    assert.equal(report.categories.multiple!.failed, 1);
    assert.deepEqual(report.categories.multiple!.errorsByType, { E_APISKILL_PLANNER_HTTP: 1 });
    assert.equal(report.failures.length, 4);
    assert.equal(report.failures[0]!.id, 'wrong');
    assert.equal(report.client.requests, 7);
    assert.equal(report.client.totalTokens, 90);
    assert.equal(Object.isFrozen(report), true);
    assert.equal(JSON.stringify(report).includes('sk-secret-value'), false);
    assert.equal(Object.keys(report.categories).length, 5);
    assert.equal(seen.length, 7);
    const first = seen[0]!;
    assert.equal(first.headers.authorization, 'Bearer sk-secret-value');
    assert.equal(first.body.model, 'test-model');
    assert.equal(first.body.max_tokens, 77);
    assert.equal(first.body.temperature, 0.2);
    assert.equal(first.body.tool_choice, 'required');
    assert.equal(first.body.messages[0]!.role, 'system');
    assert.equal(first.body.messages[0]!.content, 'Call the right tool.');
    assert.equal(first.body.tools[0]!.function.name, 'math_add');
    assert.equal(first.body.tools[0]!.function.parameters.properties.x!.type, 'integer');
    assert.equal(JSON.stringify(first.body).includes('sk-secret-value'), false);

    const defaultClient = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-second-secret', maxRequests: 4, maxTotalTokens: 1000,
      timeoutMs: 5000,
    });
    const plainFunctions = [fn('math_add', { x: { type: 'integer' } }, ['x'])];
    const plainTruth = [{ math_add: { x: [1] } }];
    const defaults = await runBfclArm({
      client: defaultClient,
      items: [
        item('one', 'simple_python', 'good', { functions: plainFunctions, groundTruth: plainTruth }),
        item('two', 'live_simple', 'good', { functions: plainFunctions, groundTruth: plainTruth }),
      ],
      convertDots: false,
    });
    assert.equal(defaults.accuracy, 1);
    assert.equal(defaults.categories.simple_python!.passed, 1);
    assert.equal(defaults.categories.live_simple!.passed, 1);
    assert.equal(defaults.client.requests, 2);
    const observed = seen.at(-1)!;
    assert.equal(observed.body.messages.length, 1);
    assert.equal(observed.body.messages[0]!.role, 'user');
    assert.equal(observed.body.max_tokens, 1024);
    assert.equal(observed.body.temperature, 0);
    assert.equal(observed.body.tool_choice, 'auto');
    assert.equal(observed.headers.authorization, 'Bearer sk-second-secret');
    assert.equal(JSON.stringify(defaults).includes('sk-second-secret'), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('runBfclArm stops at the client budget and marks remaining items not-run', async () => {
  let hits = 0;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    hits += 1;
    reply(res, [toolCall('math_add', '{"x":1}')]);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-test', timeoutMs: 5000, maxRequests: 1, maxTotalTokens: 1000,
    });
    const report = await runBfclArm({
      client,
      items: [
        item('one', 'simple_python', 'good'),
        item('two', 'simple_python', 'good'),
        item('three', 'simple_python', 'good'),
      ],
    });
    assert.equal(report.status, 'budget-exhausted');
    assert.equal(report.selected, 3);
    assert.equal(report.attempted, 1);
    assert.equal(report.passed, 1);
    assert.equal(report.failed, 0);
    assert.equal(report.notRun, 2);
    assert.equal(report.coverage, 1 / 3);
    assert.equal(report.categories.simple_python!.notRun, 2);
    assert.match(report.budgetError!, /request budget of 1 is exhausted/);
    assert.equal(hits, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('runBfclArm isolates non-budget client failures and handles missing response calls', async () => {
  const budgetClient = {
    call: async () => { throw new PlannerError(API_SKILL_ERRORS.BUDGET, 'first budget'); },
    stats: () => ({ requests: 0 }),
  };
  const budgetFirst = await runBfclArm({ client: budgetClient, items: [item('a', 'simple_python', 'x')] });
  assert.equal(budgetFirst.status, 'budget-exhausted');
  assert.equal(budgetFirst.attempted, 0);
  assert.equal(budgetFirst.accuracy, null);
  assert.equal(budgetFirst.coverage, 0);
  assert.equal(budgetFirst.categories.simple_python!.accuracy, null);

  let callIndex = 0;
  const oddClient = {
    call: async () => {
      callIndex += 1;
      if (callIndex === 1) throw new Error('plain failure');
      if (callIndex === 2) throw 'string failure';
      if (callIndex === 3) return {};
      return null;
    },
    stats: () => ({ requests: callIndex }),
  };
  const odd = await runBfclArm({
    client: oddClient,
    items: [item('a', 'simple_python', '1'), item('b', 'simple_python', '2'),
      item('c', 'simple_python', '3'), item('d', 'simple_python', '4')],
  });
  assert.equal(odd.status, 'completed');
  assert.equal(odd.attempted, 4);
  assert.equal(odd.failed, 4);
  assert.equal(odd.categories.simple_python!.passed, 0);
  assert.deepEqual(odd.failures.map((failure) => failure.errorType), [
    'tool_call:request_error', 'tool_call:request_error',
    'simple_function_checker:wrong_count', 'simple_function_checker:wrong_count',
  ]);
  assert.deepEqual(odd.failures[0]!.errors, ['plain failure']);
  assert.deepEqual(odd.failures[1]!.errors, ['string failure']);
  assert.deepEqual(odd.failures[2]!.errors, ['Wrong number of functions.']);
  assert.equal(odd.client.requests, 4);
});


test('runBfclArm schema repair feeds violations back once and scores the corrected call', async () => {
  const plain = { call: async () => ({}), stats: () => ({}) };
  await assert.rejects(
    runBfclArm({ client: plain, items: [item('a', 'simple_python', 'x')], schemaRepair: 'yes' }),
    /schemaRepair must be a boolean/,
  );
  type Message = { role: string; content: string };
  const run = async (responses: unknown[], items: RunItem[], schemaRepair = true) => {
    const seen: Message[][] = [];
    let index = 0;
    const client = {
      call: async (request: { messages: Message[] }) => {
        seen.push(request.messages);
        const response = responses[index] ?? {};
        index += 1;
        return response;
      },
      stats: () => ({ requests: index }),
    };
    const report = await runBfclArm({ client, items, schemaRepair });
    return { report, seen };
  };
  const fixed = await run([
    { calls: [{ name: 'math_add', arguments: { x: 'oops' } }] },
    { calls: [{ name: 'math_add', arguments: { x: 1 } }] },
    { calls: [{ name: 'math_add', arguments: { x: 1 } }] },
  ], [item('repaired', 'simple_python', 'fix me'), item('clean', 'simple_python', 'already valid')]);
  assert.equal(fixed.report.schemaRepair, true);
  assert.equal(fixed.report.repaired, 1);
  assert.equal(fixed.report.passed, 2);
  assert.equal(fixed.report.accuracy, 1);
  assert.equal(fixed.seen.length, 3);
  assert.equal(fixed.seen[1]!.length, 2);
  assert.equal(fixed.seen[1]![0]!.role, 'user');
  assert.equal(fixed.seen[1]![1]!.role, 'user');
  assert.ok(fixed.seen[1]![1]!.content.includes('parameter \'x\' must be integer (got string)'));
  assert.ok(fixed.seen[1]![1]!.content.includes('Previous calls:\n[{"name":"math_add","arguments":{"x":"oops"}}]'));
  assert.equal(fixed.seen[2]!.length, 1);

  const empty = await run([
    { calls: [{ name: 'other', arguments: {} }] },
    {},
  ], [item('empty', 'simple_python', 'x')]);
  assert.equal(empty.seen.length, 2);
  assert.equal(empty.report.repaired, 1);
  assert.equal(empty.report.passed, 0);
  assert.equal(empty.report.failed, 1);
  assert.deepEqual(empty.report.categories.simple_python!.errorsByType, { 'simple_function_checker:wrong_count': 1 });

  const off = await run([{ calls: [{ name: 'math_add', arguments: { x: 'bad' } }] }], [item('a', 'simple_python', 'x')], false);
  assert.equal(off.report.schemaRepair, false);
  assert.equal(off.report.repaired, 0);
  assert.equal(off.seen.length, 1);
  assert.equal(off.report.failed, 1);
});

test('value fidelity preset extends the tool-discipline prompt with a verbatim-copy clause', () => {
  assert.equal(BFCL_VALUE_FIDELITY_PROMPT.startsWith(BFCL_TOOL_DISCIPLINE_PROMPT), true);
  assert.match(BFCL_VALUE_FIDELITY_PROMPT, /Copy string argument values from the user's message verbatim/);
  assert.notEqual(BFCL_VALUE_FIDELITY_PROMPT, BFCL_TOOL_DISCIPLINE_PROMPT);
});

test('tool commitment preset asks for a call whenever a function can plausibly serve the request', () => {
  assert.match(BFCL_TOOL_COMMITMENT_PROMPT, /instead of answering from memory/);
  assert.match(BFCL_TOOL_COMMITMENT_PROMPT, /clearly unrelated to every available function/);
  assert.notEqual(BFCL_TOOL_COMMITMENT_PROMPT, BFCL_TOOL_DISCIPLINE_PROMPT);
});

test('abstention review gives a tool-free response one follow-up turn', async () => {
  const seen: unknown[] = [];
  const client = {
    async call(request: unknown) {
      seen.push(request);
      return seen.length === 1 ? { calls: [] } : { calls: [{ name: 'math_add', arguments: { x: 1, y: 2 } }] };
    },
    stats: () => ({ requests: seen.length }),
  };
  const item = {
    id: 'a',
    category: 'live_simple',
    messages: [{ role: 'user', content: 'add 1 and 2' }],
    functions: [{ name: 'math_add', parameters: { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' } } } }],
    groundTruth: [{ math_add: { x: [1], y: [2] } }],
  };
  const on = await runBfclArm({ client, items: [item], abstentionReview: true });
  assert.equal(seen.length, 2);
  assert.equal((seen[1] as { messages: Array<{ role: string; content: string }> }).messages.at(-1)!.content, BFCL_ABSTENTION_REVIEW_MESSAGE);
  assert.equal(on.abstentionReview, true);
  assert.equal(on.reviewed, 1);
  assert.equal(on.passed, 1);

  const direct: unknown[] = [];
  const directClient = {
    async call(request: unknown) { direct.push(request); return { calls: [{ name: 'math_add', arguments: { x: 1, y: 2 } }] }; },
    stats: () => ({ requests: direct.length }),
  };
  const off = await runBfclArm({ client: directClient, items: [item], abstentionReview: true });
  assert.equal(direct.length, 1);
  assert.equal(off.reviewed, 0);
  assert.equal(off.passed, 1);

  const disabled = await runBfclArm({ client, items: [item] });
  assert.equal(disabled.abstentionReview, false);
  assert.equal(disabled.reviewed, 0);

  await assert.rejects(() => runBfclArm({ client, items: [item], abstentionReview: 'yes' }), /abstentionReview must be a boolean/);
});
