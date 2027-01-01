import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_ERRORS, BFCL_MULTI_TURN_RUN_SCHEMA, BFCL_MULTI_TURN_MAX_STEPS,
  BFCL_MULTI_TURN_MISSED_PROMPT, BFCL_MULTI_TURN_COMPLETION_GUARD_MODES,
  BFCL_MULTI_TURN_TOOL_TURN_GUARD_MODES, BFCL_MULTI_TURN_TOOL_FIDELITY_MODES,
  BFCL_MULTI_TURN_TOOL_CHOICE_POLICIES, BFCL_MULTI_TURN_TOOL_CLAIMS_MODES,
  BFCL_MULTI_TURN_COMPLETION_NUDGE_PROMPT, PyFloat,
  BFCL_MULTI_TURN_DISCIPLINE_PROMPT, BFCL_MULTI_TURN_DISCIPLINE_FIELDS_PROMPT,
  BFCL_MULTI_TURN_DISCIPLINE_STATE_PROMPT, BFCL_MULTI_TURN_PROMPT_PRESETS,
  BFCL_TOOL_DISCIPLINE_PROMPT, BFCL_TOOL_DISCIPLINE_STRICT_PROMPT,
  createBfclWorld, decodeBfclModelStep, pyRepr,
  resolveBfclMultiTurnSystemPrompt, runBfclMultiTurnArm, isBfclClarifyingQuestion,
  BFCL_MULTI_TURN_ABSTAIN_TOOL_NAME, BFCL_MULTI_TURN_ABSTAIN_TOOL,
  isBfclAbstainCall, bfclAbstainQuestion,
} from '../dist/index.js';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { createToolCallClient, toolCallArgumentText } = __skills;
import { agent as __agent } from '@agentix-e/operon-runtime';
const { AGENT_TOOL_TURN_GUIDANCE, ASK_USER_TOOL, ASK_USER_TOOL_NAME } = __agent;

const isInput = (error: unknown): boolean =>
  (error as { code?: string }).code === API_SKILL_ERRORS.INPUT;

const doc = (name: string, properties: Record<string, unknown> = {}, required: string[] = []) => ({
  name, description: `${name} doc`, parameters: { type: 'dict', properties, required },
});

interface MultiTurnItem {
  id?: unknown;
  category?: unknown;
  question?: unknown;
  involvedClasses?: unknown;
  initialConfig?: unknown;
  functions?: unknown;
  groundTruth?: unknown;
  missedFunction?: unknown;
}

interface RawToolCall {
  id: string;
  type: string;
  function: { name: string; arguments?: unknown };
}

interface ReplyMessage {
  content?: string | null;
  reasoning_content?: string;
  tool_calls?: RawToolCall[];
}

interface WireMessage {
  role: string;
  content?: string | null;
  reasoning_content?: string;
  tool_call_id?: string;
  tool_calls?: RawToolCall[];
}

interface ToolDoc {
  type: string;
  function: {
    name: string;
    description: string;
    parameters: { type: string; properties: Record<string, { type: string }>; required: string[] };
  };
}

interface ChatRequest {
  model: string;
  max_tokens: number;
  temperature: number;
  tool_choice: string;
  messages: WireMessage[];
  tools: ToolDoc[];
}

const filesScenario = {
  root: {
    '/': {
      type: 'directory',
      contents: {
        'note.txt': { type: 'file', content: 'hello' },
        docs: { type: 'directory', contents: {} },
      },
    },
  },
};

const filesDocs = [
  doc('mkdir', { dir_name: { type: 'string' } }, ['dir_name']),
  doc('pwd'),
];
const mathDocs = [
  doc('min_value', { numbers: { type: 'list' } }, ['numbers']),
  doc('max_value', { numbers: { type: 'list' } }, ['numbers']),
  doc('sum_values', { numbers: { type: 'list' } }, ['numbers']),
];

function filesItem(overrides: Record<string, unknown> = {}): MultiTurnItem {
  return {
    id: 'multi_turn_base_1',
    category: 'multi_turn_base',
    question: [
      [{ role: 'user', content: 'create a directory named docs2' }],
      [{ role: 'user', content: 'show the current working directory' }],
    ],
    involvedClasses: ['GorillaFileSystem'],
    initialConfig: { GorillaFileSystem: filesScenario },
    functions: filesDocs,
    groundTruth: [["mkdir('docs2')"], ['pwd()']],
    ...overrides,
  };
}

function mathItem(overrides: Record<string, unknown> = {}): MultiTurnItem {
  return {
    id: 'multi_turn_base_math',
    category: 'multi_turn_base',
    question: [[{ role: 'user', content: 'min of one and two' }]],
    involvedClasses: ['MathAPI'],
    initialConfig: {},
    functions: mathDocs,
    groundTruth: [['min_value(numbers=[1, 2])']],
    ...overrides,
  };
}

const stubClient = { call: async () => ({ calls: [] }), stats: () => ({}) };

function reply(
  res: ServerResponse,
  message: ReplyMessage,
  usage: Record<string, unknown> = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    choices: [{ message: { role: 'assistant', ...message }, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
    usage,
  }));
}

const toolCall = (id: string, name: string, args: unknown): RawToolCall => ({
  id, type: 'function', function: { name, arguments: args },
});

async function withServer<T>(
  handler: (request: ChatRequest, res: ServerResponse, index: number) => void | Promise<void>,
  body: (context: { baseUrl: string; requests: ChatRequest[] }) => Promise<T> | T,
): Promise<T> {
  const requests: ChatRequest[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const parsed = JSON.parse(raw) as ChatRequest;
    requests.push(parsed);
    handler(parsed, res, requests.length - 1);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    return await body({ baseUrl, requests });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('runBfclMultiTurnArm validates options, items and the frozen report contract', async () => {
  for (const options of [undefined, null, 5]) {
    await assert.rejects(runBfclMultiTurnArm(options), isInput);
  }
  for (const client of [undefined, null, {}, { call() {} }, { stats() {} }, { call() {}, stats: 5 }]) {
    await assert.rejects(runBfclMultiTurnArm({ client, items: [filesItem()] }), /call and stats/);
  }
  for (const items of [undefined, 'x', [], [null]]) {
    await assert.rejects(runBfclMultiTurnArm({ client: stubClient, items }), isInput);
  }
  await assert.rejects(runBfclMultiTurnArm({ client: stubClient, items: [filesItem({ id: '' })] }),
    /non-empty id/);
  await assert.rejects(runBfclMultiTurnArm({ client: stubClient, items: [filesItem({ id: 5 })] }),
    /non-empty id/);
  await assert.rejects(
    runBfclMultiTurnArm({ client: stubClient, items: [filesItem(), filesItem()] }),
    /duplicate BFCL multi-turn item id multi_turn_base_1/,
  );
  await assert.rejects(runBfclMultiTurnArm({ client: stubClient, items: [filesItem({ category: 'qa' })] }),
    /unknown BFCL multi-turn category qa/);
  for (const question of [undefined, 'x', [], [null], [[null]], [[{ role: '', content: 'x' }]], [[{ role: 5, content: 'x' }]], [[{ role: 'user', content: 5 }]]]) {
    await assert.rejects(runBfclMultiTurnArm({ client: stubClient, items: [filesItem({ question })] }), isInput);
  }
  for (const involvedClasses of [undefined, 'x', [], [5], ['Nope']]) {
    await assert.rejects(
      runBfclMultiTurnArm({ client: stubClient, items: [filesItem({ involvedClasses })] }),
      isInput,
    );
  }
  await assert.rejects(
    runBfclMultiTurnArm({ client: stubClient, items: [filesItem({ initialConfig: 'x' })] }),
    /initialConfig must be an object/,
  );
  for (const functions of [undefined, 'x', [], [null], [{}], [{ name: '' }]]) {
    await assert.rejects(runBfclMultiTurnArm({ client: stubClient, items: [filesItem({ functions })] }),
      /functions array/);
  }
  for (const groundTruth of [undefined, 'x', [], [['pwd()']], [null], [[1], []], [['pwd()'], [5]]]) {
    await assert.rejects(
      runBfclMultiTurnArm({ client: stubClient, items: [filesItem({ groundTruth })] }),
      /groundTruth/,
    );
  }
  for (const missedFunction of ['x', { x: [doc('pwd')] }, { '': [doc('pwd')] }, { 2: [doc('pwd')] }, { '-1': [doc('pwd')] }, { 999999999999999999999: [doc('pwd')] }, { 0: [] }, { 0: [null] }]) {
    await assert.rejects(
      runBfclMultiTurnArm({ client: stubClient, items: [filesItem({ missedFunction })] }),
      /missedFunction/,
    );
  }
  for (const categories of ['x', [], ['qa']]) {
    await assert.rejects(
      runBfclMultiTurnArm({ client: stubClient, items: [filesItem()], categories }),
      isInput,
    );
  }
  await assert.rejects(
    runBfclMultiTurnArm({ client: stubClient, items: [filesItem()], categories: ['multi_turn_miss_param'] }),
    /no BFCL multi-turn items match/,
  );
  for (const limitPerCategory of [0, 1.5, '2']) {
    await assert.rejects(
      runBfclMultiTurnArm({ client: stubClient, items: [filesItem()], limitPerCategory }),
      /limitPerCategory/,
    );
  }
  for (const systemPrompt of ['', 5]) {
    await assert.rejects(
      runBfclMultiTurnArm({ client: stubClient, items: [filesItem()], systemPrompt }),
      /systemPrompt/,
    );
  }
  for (const maxTokens of [0, 1.5, -1]) {
    await assert.rejects(
      runBfclMultiTurnArm({ client: stubClient, items: [filesItem()], maxTokens }),
      /maxTokens/,
    );
  }
  for (const temperature of [-1, 3, '0', Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      runBfclMultiTurnArm({ client: stubClient, items: [filesItem()], temperature }),
      /temperature/,
    );
  }
  await assert.rejects(
    runBfclMultiTurnArm({ client: stubClient, items: [filesItem()], toolChoice: 'bad' }),
    /toolChoice/,
  );
  for (const maxStepsPerTurn of [0, 1.5, -1]) {
    await assert.rejects(
      runBfclMultiTurnArm({ client: stubClient, items: [filesItem()], maxStepsPerTurn }),
      /maxStepsPerTurn/,
    );
  }
  assert.equal(BFCL_MULTI_TURN_MAX_STEPS, 20);
  assert.equal(BFCL_MULTI_TURN_MISSED_PROMPT, 'I have updated some more functions you can choose from. What about now?');

  // A client that answers without a calls array records an empty assistant step,
  // which the upstream checker sees as an empty model turn.
  const emptyReport = await runBfclMultiTurnArm({ client: stubClient, items: [mathItem({ id: 'm0' })] });
  assert.equal(emptyReport.attempted, 1);
  assert.equal(emptyReport.failed, 1);
  assert.equal(emptyReport.systemPromptHash, null);
  assert.equal(emptyReport.toolChoice, null);
  assert.equal(emptyReport.failures[0]!.errorType, 'multi_turn:empty_turn_model_response');
  assert.equal(emptyReport.categories.multi_turn_base!.errorsByType['multi_turn:empty_turn_model_response'], 1);

  const nullClient = { call: async () => null, stats: () => ({ requests: 1 }) };
  const nullReport = await runBfclMultiTurnArm({ client: nullClient, items: [mathItem({ id: 'm1' })] });
  assert.equal(nullReport.failures[0]!.errorType, 'multi_turn:empty_turn_model_response');

  const malformedClient = {
    call: async () => ({ calls: [null, { name: 5 }], content: 5 }),
    stats: () => ({ requests: 1 }),
  };
  const malformedReport = await runBfclMultiTurnArm({ client: malformedClient, items: [mathItem({ id: 'm2' })] });
  assert.equal(malformedReport.failures[0]!.errorType, 'multi_turn:empty_turn_model_response');
});

test('runBfclMultiTurnArm feeds third-party client calls back with fallback ids and argument text', async () => {
  let step = 0;
  const seen: WireMessage[][] = [];
  const client = {
    call: async (request: ChatRequest) => {
      step += 1;
      seen.push(request.messages);
      if (step === 1) return { calls: [{ name: 'pwd', arguments: {} }], reasoning_content: 'third-party plan' };
      if (step === 2) return { calls: [{ id: '', name: 'pwd', arguments: {} }] };
      return { calls: [], content: 'done' };
    },
    stats: () => ({ requests: step }),
  };
  const report = await runBfclMultiTurnArm({
    client,
    items: [filesItem({
      id: 'custom',
      question: [[{ role: 'user', content: 'pwd twice' }]],
      groundTruth: [['pwd()']],
    })],
  });
  assert.equal(report.passed, 1);
  assert.equal(report.client.requests, 3);
  assert.equal(seen[1]![1]!.reasoning_content, 'third-party plan');
  assert.equal(seen[2]![1]!.reasoning_content, 'third-party plan');
  assert.equal('reasoning_content' in seen[2]![3]!, false);

  // Default initialConfig (none supplied) and per-category caps.
  const statelessItem = mathItem({ id: 'noconfig' });
  delete statelessItem.initialConfig;
  let statelessStep = 0;
  const statelessClient = {
    call: async () => {
      statelessStep += 1;
      if (statelessStep === 1) {
        return { calls: [{ name: 'min_value', arguments: { numbers: [1, 2] } }] };
      }
      return { calls: [], content: 'done' };
    },
    stats: () => ({ requests: statelessStep }),
  };
  const capped = await runBfclMultiTurnArm({
    client: statelessClient,
    items: [statelessItem, mathItem({ id: 'capped-out' })],
    limitPerCategory: 1,
  });
  assert.equal(capped.selected, 1);
  assert.equal(capped.passed, 1);
  assert.equal(capped.attempted, 1);
});

test('runBfclMultiTurnArm drives a real conversation, executes tools and scores with upstream decoding', async () => {
  const oracleWorld = createBfclWorld({
    involvedClasses: ['GorillaFileSystem'],
    initialConfig: { GorillaFileSystem: filesScenario },
  });
  const expectedMkdir = oracleWorld.execute(["mkdir('docs2')"])[0];
  const expectedPwd = oracleWorld.execute(['pwd()'])[0];

  await withServer((request, res, index) => {
    if (index === 0) {
      assert.equal(request.messages.length, 1);
      assert.equal(request.messages[0]!.role, 'user');
      assert.equal(request.tools.map((tool) => tool.function.name).join(','), 'mkdir,pwd');
      assert.equal(request.tools[0]!.function.parameters.properties.dir_name!.type, 'string');
      reply(res, {
        content: 'Calling mkdir.',
        reasoning_content: 'think mkdir',
        tool_calls: [toolCall('call_mkdir', 'mkdir', '{"dir_name": "docs2"}')],
      });
    } else if (index === 1) {
      assert.equal(request.messages.length, 3);
      assert.equal(request.messages[1]!.role, 'assistant');
      assert.equal(request.messages[1]!.content, 'Calling mkdir.');
      assert.equal(request.messages[1]!.reasoning_content, 'think mkdir');
      assert.equal(request.messages[1]!.tool_calls![0]!.id, 'call_mkdir');
      assert.equal(request.messages[1]!.tool_calls![0]!.function.arguments, '{"dir_name": "docs2"}');
      assert.deepEqual(request.messages[2], {
        role: 'tool', tool_call_id: 'call_mkdir', content: expectedMkdir,
      });
      reply(res, { content: 'Directory created.', reasoning_content: 'mkdir done' });
    } else if (index === 2) {
      assert.equal(request.messages.at(-3)!.role, 'tool');
      assert.equal(request.messages.at(-2)!.content, 'Directory created.');
      assert.equal(request.messages.at(-2)!.reasoning_content, 'mkdir done');
      assert.equal(request.messages.at(-1)!.role, 'user');
      assert.equal(request.messages.at(-1)!.content, 'show the current working directory');
      reply(res, { tool_calls: [toolCall('call_pwd', 'pwd', '{}')] });
    } else {
      const last = request.messages.at(-1)!;
      assert.equal(last.role, 'tool');
      assert.equal(last.tool_call_id, 'call_pwd');
      assert.equal(last.content, expectedPwd);
      assert.equal('reasoning_content' in request.messages.at(-2)!, false);
      reply(res, { content: null, tool_calls: [] });
    }
  }, async ({ baseUrl, requests }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-multiturn-secret', timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 1000,
    });
    const report = await runBfclMultiTurnArm({
      client, items: [filesItem(), mathItem({ id: 'ignored', category: 'multi_turn_miss_param' })],
      categories: ['multi_turn_base'], limitPerCategory: 1,
    });
    assert.equal(report.schema, BFCL_MULTI_TURN_RUN_SCHEMA);
    assert.equal(report.status, 'completed');
    assert.equal(report.selected, 1);
    assert.equal(report.attempted, 1);
    assert.equal(report.passed, 1);
    assert.equal(report.failed, 0);
    assert.equal(report.notRun, 0);
    assert.equal(report.accuracy, 1);
    assert.equal(report.coverage, 1);
    assert.equal(report.budgetError, null);
    assert.deepEqual(report.failures, []);
    assert.deepEqual(Object.keys(report.categories), ['multi_turn_base']);
    assert.equal(report.categories.multi_turn_base!.total, 1);
    assert.equal(report.categories.multi_turn_base!.accuracy, 1);
    assert.equal(report.client.requests, 4);
    assert.equal(report.client.totalTokens, 60);
    assert.equal(requests.length, 4);
    assert.equal(Object.isFrozen(report), true);
    assert.equal(JSON.stringify(report).includes('sk-multiturn-secret'), false);
    assert.equal(requests.every((body) => body.model === 'test-model'), true);
  });
});

test('runBfclMultiTurnArm handles holdout functions, multi-step turns and request options', async () => {
  const item = filesItem({
    id: 'multi_turn_miss_func_1',
    category: 'multi_turn_miss_func',
    question: [
      [{ role: 'user', content: 'where am I?' }],
      [],
    ],
    functions: [doc('pwd')],
    missedFunction: { 1: [doc('mkdir', { dir_name: { type: 'string' } }, ['dir_name'])] },
    groundTruth: [['pwd()'], ["mkdir('extra')"]],
  });
  const toolResults: WireMessage[] = [];
  await withServer((request, res, index) => {
    if (index === 0) {
      assert.equal(request.messages.length, 2);
      assert.deepEqual(request.messages[0], { role: 'system', content: 'You are a filesystem agent.' });
      assert.equal(request.messages[1]!.content, 'where am I?');
      assert.equal(request.tools.map((tool) => tool.function.name).join(','), 'pwd');
      assert.equal(request.max_tokens, 77);
      assert.equal(request.temperature, 0.1);
      assert.equal(request.tool_choice, 'required');
      reply(res, { tool_calls: [toolCall('c1', 'pwd', '{}')] });
    } else if (index === 1) {
      toolResults.push(request.messages.at(-1)!);
      reply(res, { tool_calls: [toolCall('c2', 'pwd', '{}')] });
    } else if (index === 2) {
      assert.equal(request.messages.at(-1)!.tool_call_id, 'c2');
      reply(res, { content: 'turn one complete' });
    } else if (index === 3) {
      assert.equal(request.messages.at(-2)!.role, 'assistant');
      assert.equal(request.messages.at(-2)!.content, 'turn one complete');
      assert.deepEqual(request.messages.at(-1), {
        role: 'user', content: BFCL_MULTI_TURN_MISSED_PROMPT,
      });
      assert.equal(request.tools.map((tool) => tool.function.name).join(','), 'pwd,mkdir');
      reply(res, { tool_calls: [toolCall('c3', 'mkdir', '{"dir_name": "extra"}')] });
    } else {
      toolResults.push(request.messages.at(-1)!);
      reply(res, { content: 'done' });
    }
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-holdout', timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 1000,
    });
    const report = await runBfclMultiTurnArm({
      client, items: [item], systemPrompt: 'You are a filesystem agent.',
      maxTokens: 77, temperature: 0.1, toolChoice: 'required',
    });
    assert.equal(report.passed, 1);
    assert.equal(report.accuracy, 1);
    assert.equal(report.holdoutPrompt, 'upstream');
    assert.equal(report.toolChoice, 'required');
    assert.equal(report.systemPromptHash, createHash('sha256').update('You are a filesystem agent.').digest('hex'));
    assert.equal(report.client.requests, 5);
    assert.equal(toolResults.length, 2);
    assert.equal(toolResults[0]!.tool_call_id, 'c1');
    assert.equal(toolResults[1]!.tool_call_id, 'c3');
    assert.match(toolResults[1]!.content!, /^None$/);
  });
});

test('runBfclMultiTurnArm first_step_required forces a tool call on the first request of every turn', async () => {
  assert.deepEqual(BFCL_MULTI_TURN_TOOL_CHOICE_POLICIES, ['off', 'first_step_required']);
  const item = filesItem({
    id: 'multi_turn_base_policy',
    question: [
      [{ role: 'user', content: 'create a directory named docs2' }],
      [{ role: 'user', content: 'show the current working directory' }],
    ],
    groundTruth: [["mkdir('docs2')"], ['pwd()']],
  });
  const scenario = (res: ServerResponse, index: number) => {
    if (index === 0) reply(res, { tool_calls: [toolCall('c1', 'mkdir', '{"dir_name": "docs2"}')] });
    else if (index === 1) reply(res, { content: 'created' });
    else if (index === 2) reply(res, { tool_calls: [toolCall('c2', 'pwd', '{}')] });
    else reply(res, { content: 'done' });
  };
  const run = (toolChoicePolicy: 'off' | 'first_step_required') => withServer(
    (_request, res, index) => scenario(res, index),
    async ({ baseUrl, requests }) => {
      const client = createToolCallClient({
        model: 'test-model', baseUrl, apiKey: `sk-policy-${toolChoicePolicy}`, timeoutMs: 5000,
        maxRequests: 10, maxTotalTokens: 1000,
      });
      return { report: await runBfclMultiTurnArm({ client, items: [item], toolChoicePolicy }), requests };
    },
  );
  const off = await run('off');
  assert.equal(off.report.toolChoicePolicy, 'off');
  assert.equal(off.report.passed, 1);
  assert.deepEqual(off.requests.map((request) => request.tool_choice), ['auto', 'auto', 'auto', 'auto']);

  const on = await run('first_step_required');
  assert.equal(on.report.toolChoicePolicy, 'first_step_required');
  assert.equal(on.report.passed, 1);
  assert.deepEqual(on.requests.map((request) => request.tool_choice), ['required', 'auto', 'required', 'auto']);

  for (const toolChoicePolicy of ['auto', 5]) {
    await assert.rejects(
      () => runBfclMultiTurnArm({ client: stubClient, items: [item], toolChoicePolicy }),
      isInput,
    );
  }
});

test('runBfclMultiTurnArm names newly available holdout functions in describe mode', async () => {
  const item = filesItem({
    id: 'multi_turn_miss_func_1',
    category: 'multi_turn_miss_func',
    question: [[{ role: 'user', content: 'where am I?' }], []],
    functions: [doc('pwd')],
    missedFunction: { 1: [doc('mkdir', { dir_name: { type: 'string' } }, ['dir_name'])] },
    groundTruth: [['pwd()'], ["mkdir('extra')"]],
  });
  const holdoutPrompts: string[] = [];
  await withServer((request, res, index) => {
    if (index === 0) reply(res, { tool_calls: [toolCall('c1', 'pwd', '{}')] });
    else if (index === 1) reply(res, { content: 'turn one complete' });
    else if (index === 2) {
      holdoutPrompts.push(String(request.messages.at(-1)!.content));
      assert.equal(request.tools.map((tool) => tool.function.name).join(','), 'pwd,mkdir');
      reply(res, { tool_calls: [toolCall('c2', 'mkdir', '{"dir_name": "extra"}')] });
    } else reply(res, { content: 'done' });
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-describe', timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 1000,
    });
    const report = await runBfclMultiTurnArm({ client, items: [item], holdoutPrompt: 'describe' });
    assert.equal(report.passed, 1);
    assert.equal(report.holdoutPrompt, 'describe');
    await assert.rejects(
      () => runBfclMultiTurnArm({ client: stubClient, items: [item], holdoutPrompt: 'guess' }),
      isInput,
    );
  });
  assert.deepEqual(holdoutPrompts, [`${BFCL_MULTI_TURN_MISSED_PROMPT} Newly available functions: mkdir.`]);
});

test('runBfclMultiTurnArm completion guard nudges an early stop once per turn', async () => {
  assert.deepEqual(BFCL_MULTI_TURN_COMPLETION_GUARD_MODES, ['off', 'nudge', 'clarify']);
  const item = filesItem({
    id: 'multi_turn_base_nudge',
    question: [[{ role: 'user', content: 'create docs2 and docs3' }]],
    groundTruth: [["mkdir('docs2')", "mkdir('docs3')"]],
  });

  // off: the first no-call answer ends the turn, so the second directory is never created.
  let offHits = 0;
  const offReport = await withServer((_request, res, index) => {
    offHits += 1;
    if (index === 0) reply(res, { tool_calls: [toolCall('c1', 'mkdir', '{"dir_name": "docs2"}')] });
    else reply(res, { content: 'finished' });
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-guard-off', timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 1000,
    });
    return runBfclMultiTurnArm({ client, items: [item] });
  });
  assert.equal(offHits, 2);
  assert.equal(offReport.passed, 0);
  assert.equal(offReport.failed, 1);
  assert.equal(offReport.failures[0]!.errorType, 'multi_turn:instance_state_mismatch');
  assert.equal(offReport.completionGuard, 'off');
  assert.equal(offReport.completionNudges, 0);

  // nudge: one ephemeral re-ask rescues the chain, and the guard message never stays in history.
  const requests: ChatRequest[] = [];
  const nudgeReport = await withServer((request, res, index) => {
    requests.push(request);
    if (index === 0) reply(res, { tool_calls: [toolCall('c1', 'mkdir', '{"dir_name": "docs2"}')] });
    else if (index === 1) reply(res, { content: 'finished' });
    else if (index === 2) reply(res, { tool_calls: [toolCall('c2', 'mkdir', '{"dir_name": "docs3"}')] });
    else reply(res, { content: 'done' });
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-guard-on', timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 1000,
    });
    return runBfclMultiTurnArm({ client, items: [item], completionGuard: 'nudge' });
  });
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[2]!.messages.at(-1), {
    role: 'user', content: BFCL_MULTI_TURN_COMPLETION_NUDGE_PROMPT,
  });
  assert.equal(requests[2]!.messages.at(-2)!.role, 'tool');
  assert.equal(
    requests[3]!.messages.some((message) => message.content === BFCL_MULTI_TURN_COMPLETION_NUDGE_PROMPT),
    false,
  );
  assert.equal(nudgeReport.passed, 1);
  assert.equal(nudgeReport.failed, 0);
  assert.equal(nudgeReport.completionGuard, 'nudge');
  assert.equal(nudgeReport.completionNudges, 1);

  // A second no-call answer in the same turn is accepted: the guard fires at most once per turn.
  let limitedHits = 0;
  const limitedReport = await withServer((_request, res, index) => {
    limitedHits += 1;
    if (index === 0) reply(res, { tool_calls: [toolCall('c1', 'mkdir', '{"dir_name": "docs2"}')] });
    else reply(res, { content: 'no more calls' });
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-guard-once', timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 1000,
    });
    return runBfclMultiTurnArm({ client, items: [item], completionGuard: 'nudge' });
  });
  assert.equal(limitedHits, 3);
  assert.equal(limitedReport.failed, 1);
  assert.equal(limitedReport.completionNudges, 1);

  for (const completionGuard of ['always', 5]) {
    await assert.rejects(
      () => runBfclMultiTurnArm({ client: stubClient, items: [item], completionGuard }),
      isInput,
    );
  }
});

test('runBfclMultiTurnArm action-claim nudge re-asks once when prose claims an uncalled action', async () => {
  assert.deepEqual(BFCL_MULTI_TURN_TOOL_CLAIMS_MODES, ['off', 'nudge']);
  const touchDoc = doc('touch', { file_name: { type: 'string' } }, ['file_name']);
  const item = filesItem({
    id: 'multi_turn_base_claim',
    question: [[{ role: 'user', content: 'create the directory docs2' }]],
    groundTruth: [["mkdir('docs2')"]],
  });
  const holdoutItem = filesItem({
    id: 'multi_turn_base_claim_holdout',
    question: [[{ role: 'user', content: 'create the directory docs2' }]],
    groundTruth: [["mkdir('docs2')"]],
    functions: [doc('mkdir', { dir_name: { type: 'string' } }, ['dir_name'])],
    missedFunction: { '0': [touchDoc] },
  });

  // off: the prose reply ends the turn, the directory is never created and nothing is audited.
  let offHits = 0;
  const offReport = await withServer((_request, res, index) => {
    offHits += 1;
    if (index === 0) reply(res, { content: 'I have touched note2.txt.' });
    else reply(res, { content: 'done' });
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-claim-off', timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 1000,
    });
    return runBfclMultiTurnArm({ client, items: [item] });
  });
  assert.equal(offHits, 1);
  assert.equal(offReport.toolClaims, 'off');
  assert.equal(offReport.claimNudges, 0);
  assert.equal(offReport.unsupportedClaims, 0);
  assert.equal(offReport.failed, 1);
  assert.equal(offReport.failures[0]!.errorType, 'multi_turn:empty_turn_model_response');

  // nudge: one ephemeral corrective message turns the claim into the real call, and the
  // nudge text never enters the conversation history of the following request.
  const requests: ChatRequest[] = [];
  const nudgeReport = await withServer((request, res, index) => {
    requests.push(request);
    if (index === 0) reply(res, { content: 'I have touched note2.txt.' });
    else if (index === 1) reply(res, { tool_calls: [toolCall('c1', 'mkdir', '{"dir_name": "docs2"}')] });
    else reply(res, { content: 'done' });
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-claim-on', timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 1000,
    });
    return runBfclMultiTurnArm({ client, items: [holdoutItem], toolClaims: 'nudge' });
  });
  assert.equal(requests.length, 3);
  const nudgeMessage = requests[1]!.messages.at(-1)!;
  assert.equal(nudgeMessage.role, 'user');
  assert.match(String(nudgeMessage.content), /but no call to touch succeeded in this run/);
  assert.equal(requests[1]!.messages.some((m) => m.role === 'assistant'), false);
  assert.equal(requests[2]!.messages.some((m) => String(m.content).includes('but no call to touch')), false);
  assert.equal(nudgeReport.passed, 1);
  assert.equal(nudgeReport.failed, 0);
  assert.equal(nudgeReport.toolClaims, 'nudge');
  assert.equal(nudgeReport.claimNudges, 1);
  assert.equal(nudgeReport.unsupportedClaims, 1);

  // A claim backed by a successful call is accepted with no nudge at all.
  let supportedHits = 0;
  const supportedReport = await withServer((_request, res, index) => {
    supportedHits += 1;
    if (index === 0) reply(res, { tool_calls: [toolCall('c1', 'touch', '{"file_name": "note2.txt"}')] });
    else reply(res, { content: 'I have touched note2.txt.' });
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-claim-ok', timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 1000,
    });
    return runBfclMultiTurnArm({
      client,
      items: [filesItem({
        id: 'multi_turn_base_claim_supported',
        question: [[{ role: 'user', content: 'create note2.txt' }]],
        functions: [touchDoc],
        groundTruth: [["touch('note2.txt')"]],
      })],
      toolClaims: 'nudge',
    });
  });
  assert.equal(supportedHits, 2);
  assert.equal(supportedReport.claimNudges, 0);
  assert.equal(supportedReport.unsupportedClaims, 0);

  // A second no-call prose reply in the same turn is accepted: one nudge per turn.
  let limitedHits = 0;
  const limitedReport = await withServer((_request, res) => {
    limitedHits += 1;
    reply(res, { content: 'I have touched note2.txt.' });
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-claim-once', timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 1000,
    });
    return runBfclMultiTurnArm({ client, items: [holdoutItem], toolClaims: 'nudge' });
  });
  assert.equal(limitedHits, 2);
  assert.equal(limitedReport.claimNudges, 1);
  assert.equal(limitedReport.failed, 1);

  for (const toolClaims of ['always', 5, null]) {
    await assert.rejects(
      () => runBfclMultiTurnArm({ client: stubClient, items: [item], toolClaims }),
      isInput,
    );
  }
});

test('runBfclMultiTurnArm clarify guard accepts a clarifying question and nudges plain prose', async () => {
  assert.deepEqual(BFCL_MULTI_TURN_COMPLETION_GUARD_MODES, ['off', 'nudge', 'clarify']);
  assert.equal(isBfclClarifyingQuestion('Which file do you mean?'), true);
  assert.equal(isBfclClarifyingQuestion('Finished.'), false);
  assert.equal(isBfclClarifyingQuestion(null), false);

  // A no-call reply phrased as a question is accepted as the episode's clarifying
  // turn: the server sees the next user turn immediately and no nudge is sent.
  const clarifyItem = filesItem({
    id: 'multi_turn_miss_param_clarify',
    category: 'multi_turn_miss_param',
    question: [
      [{ role: 'user', content: 'create a new directory' }],
      [{ role: 'user', content: 'call it docs2' }],
    ],
    groundTruth: [[], ["mkdir('docs2')"]],
  });
  const clarifyRequests: ChatRequest[] = [];
  const clarifyReport = await withServer((request, res, index) => {
    clarifyRequests.push(request);
    if (index === 0) reply(res, { content: 'What name should the directory have?' });
    else if (index === 1) reply(res, { tool_calls: [toolCall('c1', 'mkdir', '{"dir_name": "docs2"}')] });
    else reply(res, { content: 'done' });
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-clarify-accept', timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 1000,
    });
    return runBfclMultiTurnArm({ client, items: [clarifyItem], completionGuard: 'clarify' });
  });
  // Four requests: the question turn, the call on the answer turn, the final
  // prose reply (nudged once) and its accepted repeat; no nudge on the question.
  assert.equal(clarifyRequests.length, 4);
  const nudgeRequests = clarifyRequests.filter((request) => request.messages.some(
    (message) => message.content === BFCL_MULTI_TURN_COMPLETION_NUDGE_PROMPT,
  ));
  assert.equal(nudgeRequests.length, 1);
  const clarifySecondTurn = clarifyRequests[1]!.messages.at(-1)!;
  assert.equal(clarifySecondTurn.role, 'user');
  assert.equal(clarifySecondTurn.content, 'call it docs2');
  assert.equal(clarifyRequests[1]!.messages.some(
    (message) => message.content === BFCL_MULTI_TURN_COMPLETION_NUDGE_PROMPT), false);
  assert.equal(clarifyReport.passed, 1);
  assert.equal(clarifyReport.completionGuard, 'clarify');
  assert.equal(clarifyReport.completionNudges, 1);
  assert.equal(clarifyReport.clarifyAccepted, 1);

  // Plain prose with no call is not a clarification: the guard nudges exactly once.
  const proseItem = filesItem({
    id: 'multi_turn_base_clarify_prose',
    question: [[{ role: 'user', content: 'create a directory named docs2' }]],
    groundTruth: [["mkdir('docs2')"]],
  });
  const proseRequests: ChatRequest[] = [];
  const proseReport = await withServer((request, res, index) => {
    proseRequests.push(request);
    if (index === 0) reply(res, { content: 'Sure, I can do that.' });
    else if (index === 1) reply(res, { tool_calls: [toolCall('c1', 'mkdir', '{"dir_name": "docs2"}')] });
    else reply(res, { content: 'done' });
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-clarify-nudge', timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 1000,
    });
    return runBfclMultiTurnArm({ client, items: [proseItem], completionGuard: 'clarify' });
  });
  assert.equal(proseRequests.length, 3);
  assert.deepEqual(proseRequests[1]!.messages.at(-1), {
    role: 'user', content: BFCL_MULTI_TURN_COMPLETION_NUDGE_PROMPT,
  });
  assert.equal(proseReport.passed, 1);
  assert.equal(proseReport.completionNudges, 1);
  assert.equal(proseReport.clarifyAccepted, 0);

  // `clarify` is a valid mode for the option validator; unknown modes still throw.
  assert.equal(
    (await runBfclMultiTurnArm({ client: stubClient, items: [proseItem], completionGuard: 'clarify' }))
      .completionGuard,
    'clarify',
  );
});

test('runBfclMultiTurnArm tool turn guard blocks an identical repeat through the product guard', async () => {
  assert.deepEqual(BFCL_MULTI_TURN_TOOL_TURN_GUARD_MODES, ['off', 'enforce', 'turn']);
  const item = filesItem({
    id: 'multi_turn_base_turn_guard',
    question: [[{ role: 'user', content: 'create a directory named docs2' }]],
    groundTruth: [["mkdir('docs2')"]],
  });
  const scenario = (res: ServerResponse, index: number) => {
    if (index === 0) reply(res, { tool_calls: [toolCall('c1', 'mkdir', '{"dir_name": "docs2"}')] });
    else if (index === 1) reply(res, { tool_calls: [toolCall('c2', 'mkdir', '{"dir_name": "docs2"}')] });
    else reply(res, { content: 'created' });
  };

  const off = await withServer((_request, res, index) => scenario(res, index), async ({ baseUrl, requests }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-turn-off', timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 1000,
    });
    return { report: await runBfclMultiTurnArm({ client, items: [item] }), requests };
  });
  assert.equal(off.report.toolTurnGuard, 'off');
  assert.equal(off.report.guardBlocked, 0);
  assert.equal(off.requests.length, 3);

  const on = await withServer((_request, res, index) => scenario(res, index), async ({ baseUrl, requests }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-turn-on', timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 1000,
    });
    return { report: await runBfclMultiTurnArm({ client, items: [item], toolTurnGuard: 'enforce' }), requests };
  });
  assert.equal(on.report.toolTurnGuard, 'enforce');
  assert.equal(on.report.guardBlocked, 1);
  const blockedMessage = on.requests[2]!.messages.at(-1);
  assert.equal(blockedMessage!.role, 'tool');
  assert.match(String(blockedMessage!.content), /Tool mkdir already succeeded with these exact arguments/);

  // A failed call is recorded too: its verbatim retry is blocked as a repeat.
  const failing = filesItem({
    id: 'multi_turn_base_turn_guard_fail',
    question: [[{ role: 'user', content: 'create the docs directory' }]],
    groundTruth: [["mkdir('docs')"]],
  });
  const failScenario = (res: ServerResponse, index: number) => {
    if (index === 0) reply(res, { tool_calls: [toolCall('c1', 'mkdir', '{}')] });
    else if (index === 1) reply(res, { tool_calls: [toolCall('c2', 'mkdir', '{}')] });
    else reply(res, { content: 'done' });
  };
  const failed = await withServer((_request, res, index) => failScenario(res, index), async ({ baseUrl, requests }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-turn-fail', timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 1000,
    });
    return { report: await runBfclMultiTurnArm({ client, items: [failing], toolTurnGuard: 'enforce' }), requests };
  });
  assert.equal(failed.report.guardBlocked, 1);
  assert.match(String(failed.requests[2]!.messages.at(-1)!.content), /Tool mkdir already failed with these exact arguments/);

  for (const toolTurnGuard of ['on', 5]) {
    await assert.rejects(
      () => runBfclMultiTurnArm({ client: stubClient, items: [item], toolTurnGuard }),
      isInput,
    );
  }
});

test('runBfclMultiTurnArm tool turn guard turn mode resets the guard at every user turn', async () => {
  const item = filesItem({
    id: 'multi_turn_base_turn_scope',
    question: [
      [{ role: 'user', content: 'show the current directory' }],
      [{ role: 'user', content: 'show the current directory again' }],
    ],
    groundTruth: [['pwd()'], ['pwd()']],
  });
  const scenario = (res: ServerResponse, index: number) => {
    if (index === 0) reply(res, { tool_calls: [toolCall('c1', 'pwd', '{}')] });
    else if (index === 1) reply(res, { content: 'first done' });
    else if (index === 2) reply(res, { tool_calls: [toolCall('c2', 'pwd', '{}')] });
    else reply(res, { content: 'second done' });
  };
  const run = (toolTurnGuard: 'enforce' | 'turn') => withServer(
    (_request, res, index) => scenario(res, index),
    async ({ baseUrl, requests }) => {
      const client = createToolCallClient({
        model: 'test-model', baseUrl, apiKey: `sk-turn-${toolTurnGuard}`, timeoutMs: 5000,
        maxRequests: 10, maxTotalTokens: 1000,
      });
      return { report: await runBfclMultiTurnArm({ client, items: [item], toolTurnGuard }), requests };
    },
  );
  const whole = await run('enforce');
  assert.equal(whole.report.guardBlocked, 1);
  assert.match(String(whole.requests[3]!.messages.at(-1)!.content), /already succeeded/);
  const perTurn = await run('turn');
  assert.equal(perTurn.report.guardBlocked, 0);
  assert.equal(perTurn.report.toolTurnGuard, 'turn');
  assert.equal(perTurn.requests.length, 4);
  assert.equal(perTurn.report.passed, 1);
  for (const message of [whole, perTurn]) assert.equal(message.report.toolTurnGuard === 'turn', message === perTurn);
});

test('runBfclMultiTurnArm tool fidelity repairs a reproducibly re-quoted argument before dispatch', async () => {
  assert.deepEqual(BFCL_MULTI_TURN_TOOL_FIDELITY_MODES, ['off', 'enforce']);
  const item = filesItem({
    id: 'multi_turn_base_fidelity',
    question: [[{ role: 'user', content: 'copy the note content into copy.txt' }]],
    initialConfig: {
      GorillaFileSystem: {
        root: {
          '/': {
            type: 'directory',
            contents: {
              'note.txt': { type: 'file', content: 'alpha beta\n gamma delta\n epsilon zeta' },
            },
          },
        },
      },
    },
    functions: [
      doc('cat', { file_name: { type: 'string' } }, ['file_name']),
      doc('touch', { file_name: { type: 'string' } }, ['file_name']),
      doc('echo', { content: { type: 'string' }, file_name: { type: 'string' } }, ['content', 'file_name']),
    ],
    groundTruth: [['touch(\'copy.txt\')', "echo('alpha beta\\n gamma delta\\n epsilon zeta', 'copy.txt')"]],
  });
  const scenario = (res: ServerResponse, index: number) => {
    if (index === 0) reply(res, { tool_calls: [toolCall('c1', 'cat', '{"file_name":"note.txt"}')] });
    else if (index === 1) reply(res, { tool_calls: [toolCall('c2', 'touch', '{"file_name":"copy.txt"}')] });
    else if (index === 2) {
      reply(res, {
        tool_calls: [toolCall('c3', 'echo', '{"content":"epsilon zeta alpha beta gamma delta","file_name":"copy.txt"}')],
      });
    } else reply(res, { content: 'done' });
  };
  const run = (toolFidelity: 'off' | 'enforce') => withServer(
    (_request, res, index) => scenario(res, index),
    async ({ baseUrl, requests }) => {
      const client = createToolCallClient({
        model: 'test-model', baseUrl, apiKey: `sk-fidelity-${toolFidelity}`, timeoutMs: 5000,
        maxRequests: 10, maxTotalTokens: 1000,
      });
      return { report: await runBfclMultiTurnArm({ client, items: [item], toolFidelity }), requests };
    },
  );
  const off = await run('off');
  assert.equal(off.report.toolFidelity, 'off');
  assert.equal(off.report.fidelityRepairs, 0);
  assert.equal(off.report.fidelityObserved, 0);
  assert.equal(off.report.fidelityRecorded, 0);
  assert.equal(off.report.passed, 0, 'the re-quoted value is written verbatim and misses the expected state');
  assert.equal(off.requests.length, 4);

  const on = await run('enforce');
  assert.equal(on.report.toolFidelity, 'enforce');
  assert.equal(on.report.fidelityRepairs, 1);
  assert.ok(on.report.fidelityObserved >= 1, 'the ledger observed executed tool results');
  assert.ok(on.report.fidelityRecorded >= 1, 'the ledger recorded at least one candidate value');
  assert.equal(on.report.passed, 1);

  for (const toolFidelity of ['on', 5]) {
    await assert.rejects(
      () => runBfclMultiTurnArm({ client: stubClient, items: [item], toolFidelity }),
      isInput,
    );
  }
});

test('runBfclMultiTurnArm reports upstream checker failures with exact error types', async () => {
  // instance_state_mismatch: model creates another directory than ground truth.
  const stateReport = await withServer((request, res) => {
    if (request.messages.some((message) => message.role === 'tool')) reply(res, { content: 'done' });
    else reply(res, { tool_calls: [toolCall('c1', 'mkdir', '{"dir_name": "other"}')] });
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-fail', timeoutMs: 5000, maxRequests: 5,
      maxTotalTokens: 1000,
    });
    return runBfclMultiTurnArm({
      client, items: [filesItem({ question: [[{ role: 'user', content: 'mkdir docs2' }]], groundTruth: [["mkdir('docs2')"]] })],
    });
  });
  assert.equal(stateReport.failed, 1);
  assert.equal(stateReport.failures[0]!.errorType, 'multi_turn:instance_state_mismatch');
  // State-mismatch failures carry the evaluator diagnostics for attribution.
  const stateDetails = stateReport.failures[0]!.details!;
  const rootDiff = (stateDetails.differences as Record<string, { model: unknown; groundTruth: unknown }>).root!;
  assert.match(JSON.stringify(rootDiff.model), /"other"/);
  assert.match(JSON.stringify(rootDiff.groundTruth), /"docs2"/);

  // execution_response_mismatch: stateless MathAPI state matches but the result string differs.
  const responseReport = await withServer((request, res) => {
    if (request.messages.some((message) => message.role === 'tool')) reply(res, { content: 'done' });
    else reply(res, { tool_calls: [toolCall('c1', 'max_value', '{"numbers": [1, 2]}')] });
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-fail', timeoutMs: 5000, maxRequests: 5,
      maxTotalTokens: 1000,
    });
    return runBfclMultiTurnArm({ client, items: [mathItem()] });
  });
  assert.equal(responseReport.failed, 1);
  assert.equal(responseReport.failures[0]!.errorType, 'multi_turn:execution_response_mismatch');
  assert.equal((responseReport.failures[0]!.details!.missingItems as unknown[]).length > 0, true);

  // force_terminated: a runaway turn exceeds maxStepsPerTurn and never reaches turn two.
  let runawayRequests = 0;
  const forcedReport = await withServer((_request, res) => {
    runawayRequests += 1;
    reply(res, { tool_calls: [toolCall(`c${runawayRequests}`, 'pwd', '{}')] });
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-fail', timeoutMs: 5000, maxRequests: 10,
      maxTotalTokens: 1000,
    });
    return runBfclMultiTurnArm({
      client, items: [filesItem()], maxStepsPerTurn: 1,
    });
  });
  assert.equal(runawayRequests, 2);
  assert.equal(forcedReport.failed, 1);
  assert.equal(forcedReport.failures[0]!.errorType, 'multi_turn:force_terminated');
  // Checker failures without diagnostics omit the details key entirely.
  assert.equal('details' in forcedReport.failures[0]!, false);
});

test('runBfclMultiTurnArm skips undecodable steps and keeps tool history valid', async () => {
  const seen: ChatRequest[] = [];
  await withServer((request, res, index) => {
    seen.push(request);
    if (index === 0) {
      reply(res, { tool_calls: [toolCall('call_bad', 'pwd', '{not json')] });
    } else if (index === 1) {
      reply(res, { tool_calls: [toolCall('call_good', 'pwd', '{}')] });
    } else {
      reply(res, { content: 'ok' });
    }
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-decode', timeoutMs: 5000, maxRequests: 10,
      maxTotalTokens: 1000,
    });
    const report = await runBfclMultiTurnArm({ client, items: [filesItem()] });
    assert.equal(report.failed, 1);
    assert.equal(report.failures[0]!.errorType, 'multi_turn:empty_turn_model_response');
  });
  assert.equal(seen.length, 3);
  assert.equal(seen[1]!.messages.length, 4);
  assert.equal(seen[1]!.messages[1]!.role, 'assistant');
  assert.equal(seen[1]!.messages[1]!.tool_calls![0]!.id, 'call_bad');
  assert.deepEqual(seen[1]!.messages[2], {
    role: 'tool', tool_call_id: 'call_bad',
    content: 'Error during execution: invalid function call arguments',
  });
  assert.equal(seen[1]!.messages[3]!.role, 'user');
});

test('runBfclMultiTurnArm stops at the client budget, isolates failures and selects categories', async () => {
  let hits = 0;
  const budgetReport = await withServer((_request, res) => {
    hits += 1;
    reply(res, { tool_calls: [toolCall('c1', 'pwd', '{}')] });
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-budget', timeoutMs: 5000, maxRequests: 1,
      maxTotalTokens: 1000,
    });
    return runBfclMultiTurnArm({
      client, items: [filesItem({ id: 'one' }), filesItem({ id: 'two' })],
    });
  });
  assert.equal(hits, 1);
  assert.equal(budgetReport.status, 'budget-exhausted');
  assert.equal(budgetReport.selected, 2);
  assert.equal(budgetReport.attempted, 0);
  assert.equal(budgetReport.notRun, 2);
  assert.equal(budgetReport.accuracy, null);
  assert.equal(budgetReport.coverage, 0);
  assert.match(budgetReport.budgetError!, /request budget of 1 is exhausted/);
  assert.equal(budgetReport.categories.multi_turn_base!.accuracy, null);
  assert.equal(budgetReport.categories.multi_turn_base!.notRun, 2);

  let calls = 0;
  const httpReport = await withServer((_request, res) => {
    calls += 1;
    res.writeHead(500);
    res.end('boom');
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-http', timeoutMs: 5000, maxRequests: 5,
      maxTotalTokens: 1000, maxRetries: 0,
    });
    return runBfclMultiTurnArm({
      client,
      items: [
        filesItem({ id: 'a', category: 'multi_turn_base' }),
        mathItem({ id: 'b', category: 'multi_turn_miss_param' }),
      ],
      limitPerCategory: 1,
    });
  });
  assert.equal(calls, 2);
  assert.equal(httpReport.status, 'completed');
  assert.equal(httpReport.selected, 2);
  assert.equal(httpReport.attempted, 2);
  assert.equal(httpReport.failed, 2);
  assert.deepEqual(Object.keys(httpReport.categories), ['multi_turn_base', 'multi_turn_miss_param']);
  assert.equal(httpReport.failures[0]!.errorType, API_SKILL_ERRORS.PLANNER_HTTP);
  assert.equal(httpReport.failures[0]!.id, 'a');
  assert.equal(httpReport.failures[1]!.id, 'b');
  assert.equal(httpReport.categories.multi_turn_miss_param!.errorsByType[API_SKILL_ERRORS.PLANNER_HTTP], 1);

  const thrownCases: Array<[unknown, string]> = [
    [new Error('plain failure'), 'tool_call:request_error'],
    ['boom', 'tool_call:request_error'],
    [Object.assign(new Error('coded'), { code: 'E_CUSTOM' }), 'E_CUSTOM'],
  ];
  for (const [thrown, expected] of thrownCases) {
    const failing = await runBfclMultiTurnArm({
      client: { call: async () => { throw thrown; }, stats: () => ({ requests: 1 }) },
      items: [mathItem({ id: 'f1' }), mathItem({ id: 'f2' })],
    });
    assert.equal(failing.failed, 2);
    assert.equal(failing.failures[0]!.errorType, expected);
    assert.equal(failing.failures[0]!.errors[0], thrown instanceof Error ? thrown.message : thrown);
    assert.equal(failing.categories.multi_turn_base!.errorsByType[expected], 2);
  }
});

test('decodeBfclModelStep mirrors upstream convert_to_function_call value rendering', () => {
  assert.deepEqual(decodeBfclModelStep([]), []);
  assert.deepEqual(decodeBfclModelStep([{ pwd: '{}' }]), ['pwd()']);
  assert.deepEqual(
    decodeBfclModelStep([{ logarithm: '{"value": 36.0, "base": 6.0, "precision": 4}' }]),
    ['logarithm(value=36.0,base=6.0,precision=4)'],
  );
  assert.deepEqual(
    decodeBfclModelStep([{ fn: '{"flag": true, "none": null, "items": [1, 2.0], "cfg": {"a": 1}, "s": "O\'Reilly"}' }]),
    [`fn(flag=True,none=None,items=[1, 2.0],cfg={'a': 1},s=${pyRepr("O'Reilly")})`],
  );
  assert.deepEqual(decodeBfclModelStep([{ f: { x: new PyFloat(2) } }]), ['f(x=2.0)']);
  assert.deepEqual(decodeBfclModelStep([{ a: '{"x": 1}', b: '{"y": 2}' }]), ['a(x=1)', 'b(y=2)']);
  assert.throws(() => decodeBfclModelStep('assistant text'), isInput);
  assert.throws(() => decodeBfclModelStep([null]), isInput);
  assert.throws(() => decodeBfclModelStep(['x']), isInput);
  assert.throws(() => decodeBfclModelStep([{ f: null }]), /decode to an object/);
  assert.throws(() => decodeBfclModelStep([{ f: '[]' }]), /decode to an object/);
  assert.throws(() => decodeBfclModelStep([{ f: '{broken' }]));

  assert.equal(toolCallArgumentText(null), null);
  assert.equal(toolCallArgumentText({ name: 'f', arguments: null }), null);
  assert.equal(toolCallArgumentText({ name: 'f', arguments: { x: 1 } }), '{"x":1}');
});

test('toolCallArgumentText keeps the raw provider JSON alongside the parsed call shape', async () => {
  await withServer((_request, res, index) => {
    if (index === 0) {
      reply(res, {
        tool_calls: [
          toolCall('call_float', 'f', '{"x": 1.0}'),
          toolCall('call_bad', 'g', '{bad'),
          { id: 'call_broken', type: 'function', function: { name: 'h' } },
        ],
      });
    }
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-raw', timeoutMs: 5000, maxRequests: 3,
    });
    const response = await client.call({ messages: [{ role: 'user', content: 'hi' }], tools: [] });
    const [floatCall, badCall, brokenCall] = response.calls;
    assert.equal(floatCall!.arguments!.x, 1);
    assert.equal(toolCallArgumentText(floatCall), '{"x": 1.0}');
    assert.equal(badCall!.valid, false);
    assert.equal(toolCallArgumentText(badCall), '{bad');
    assert.equal(toolCallArgumentText(brokenCall), null);
  });
});

test('runBfclMultiTurnArm records per-item outcomes, token deltas and tolerant stats counters', async () => {
  await withServer((_request, res, index) => {
    const phase = index % 4;
    if (phase === 0) {
      reply(res, { tool_calls: [toolCall('call_mkdir', 'mkdir', '{"dir_name": "docs2"}')] });
    } else if (phase === 1) {
      reply(res, { content: 'Directory created.' });
    } else if (phase === 2) {
      reply(res, { tool_calls: [toolCall('call_pwd', 'pwd', '{}')] });
    } else {
      reply(res, { content: null, tool_calls: [] });
    }
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-items', timeoutMs: 5000, maxRequests: 10,
      maxTotalTokens: 10000,
    });
    const report = await runBfclMultiTurnArm({
      client,
      items: [filesItem({ id: 'first' }), filesItem({ id: 'second' })],
    });
    assert.equal(report.passed, 2);
    assert.deepEqual(report.items, [
      { id: 'first', category: 'multi_turn_base', status: 'passed', tokens: 60 },
      { id: 'second', category: 'multi_turn_base', status: 'passed', tokens: 60 },
    ]);
    assert.equal(report.client.totalTokens, 120);
    assert.equal(Object.isFrozen(report.items), true);
    assert.equal(Object.isFrozen(report.items[0]), true);
  });

  const budgetReport = await runBfclMultiTurnArm({
    client: { call: async () => { throw Object.assign(new Error('budget exhausted'), { code: API_SKILL_ERRORS.BUDGET }); }, stats: () => ({}) },
    items: [filesItem({ id: 'b1' }), filesItem({ id: 'b2' })],
  });
  assert.equal(budgetReport.status, 'budget-exhausted');
  assert.deepEqual(budgetReport.items, [
    { id: 'b1', category: 'multi_turn_base', status: 'not-run', tokens: 0 },
    { id: 'b2', category: 'multi_turn_base', status: 'not-run', tokens: 0 },
  ]);

  const tolerant: Array<[unknown, string]> = [
    [{ call: async () => { throw new Error('boom'); }, stats: () => ({}) }, 'failed'],
    [{ call: async () => ({ calls: [] }), stats: () => null }, 'failed'],
    [{ call: async () => ({ calls: [] }), stats: () => ({ totalTokens: -5 }) }, 'failed'],
    [{ call: async () => ({ calls: [] }), stats: () => ({ totalTokens: Number.NaN }) }, 'failed'],
  ];
  for (const [client, status] of tolerant) {
    const report = await runBfclMultiTurnArm({ client, items: [mathItem({ id: 't1' })] });
    assert.deepEqual(report.items, [
      { id: 't1', category: 'multi_turn_base', status, tokens: 0 },
    ]);
  }
});

test('resolveBfclMultiTurnSystemPrompt maps preset tokens and passes text verbatim', () => {
  assert.equal(resolveBfclMultiTurnSystemPrompt(''), null);
  assert.equal(resolveBfclMultiTurnSystemPrompt('   '), null);
  assert.equal(resolveBfclMultiTurnSystemPrompt('@tool_discipline'), BFCL_TOOL_DISCIPLINE_PROMPT);
  assert.equal(resolveBfclMultiTurnSystemPrompt('@tool_discipline_strict'), BFCL_TOOL_DISCIPLINE_STRICT_PROMPT);
  assert.equal(resolveBfclMultiTurnSystemPrompt('@multi_turn_discipline'), BFCL_MULTI_TURN_DISCIPLINE_PROMPT);
  assert.equal(resolveBfclMultiTurnSystemPrompt('@multi_turn_discipline_fields'), BFCL_MULTI_TURN_DISCIPLINE_FIELDS_PROMPT);
  assert.equal(BFCL_MULTI_TURN_DISCIPLINE_FIELDS_PROMPT.startsWith(BFCL_MULTI_TURN_DISCIPLINE_PROMPT), true);
  assert.equal(BFCL_MULTI_TURN_DISCIPLINE_FIELDS_PROMPT === BFCL_MULTI_TURN_DISCIPLINE_PROMPT, false);
  assert.equal(resolveBfclMultiTurnSystemPrompt('@multi_turn_discipline_state'), BFCL_MULTI_TURN_DISCIPLINE_STATE_PROMPT);
  assert.equal(BFCL_MULTI_TURN_DISCIPLINE_STATE_PROMPT.startsWith(BFCL_MULTI_TURN_DISCIPLINE_FIELDS_PROMPT), true);
  assert.equal(BFCL_MULTI_TURN_DISCIPLINE_STATE_PROMPT === BFCL_MULTI_TURN_DISCIPLINE_FIELDS_PROMPT, false);
  assert.equal(resolveBfclMultiTurnSystemPrompt('@operon_tool_turn'), AGENT_TOOL_TURN_GUIDANCE);
  assert.equal(Object.isFrozen(BFCL_MULTI_TURN_PROMPT_PRESETS), true);
  assert.deepEqual(Object.keys(BFCL_MULTI_TURN_PROMPT_PRESETS).sort(), [
    '@multi_turn_discipline', '@multi_turn_discipline_fields', '@multi_turn_discipline_state', '@operon_tool_turn',
    '@tool_discipline', '@tool_discipline_strict',
  ]);
  assert.equal(resolveBfclMultiTurnSystemPrompt(' @tool_discipline'), ' @tool_discipline');
  assert.equal(resolveBfclMultiTurnSystemPrompt('be precise'), 'be precise');
  assert.throws(() => resolveBfclMultiTurnSystemPrompt(5), isInput);
});

test('runBfclMultiTurnArm abstain tool lets a forced first step ask instead of guessing', async () => {
  assert.equal(BFCL_MULTI_TURN_ABSTAIN_TOOL_NAME, 'operon_ask_user');
  assert.equal(BFCL_MULTI_TURN_ABSTAIN_TOOL_NAME, ASK_USER_TOOL_NAME);
  assert.equal(BFCL_MULTI_TURN_ABSTAIN_TOOL, ASK_USER_TOOL, 'the harness reuses the product descriptor');
  assert.equal(Object.isFrozen(BFCL_MULTI_TURN_ABSTAIN_TOOL), true);
  assert.equal(isBfclAbstainCall({ name: 'operon_ask_user' }), true);
  assert.equal(isBfclAbstainCall({ name: 'pwd' }), false);
  assert.equal(isBfclAbstainCall(null), false);
  assert.equal(bfclAbstainQuestion({ name: 'operon_ask_user', arguments: '{"question":"  which file?  "}' }), 'which file?');
  for (const bad of [null, { name: 'operon_ask_user' }, { name: 'operon_ask_user', arguments: 'not json' },
    { name: 'operon_ask_user', arguments: '{}' }, { name: 'operon_ask_user', arguments: '{"question":"   "}' }]) {
    assert.equal(bfclAbstainQuestion(bad), null);
  }

  const item = filesItem({
    id: 'multi_turn_miss_param_abstain',
    category: 'multi_turn_miss_param',
    question: [
      [{ role: 'user', content: 'move one of the files to temp' }],
      [{ role: 'user', content: 'the specific file is note.txt' }],
    ],
    groundTruth: [[], ['pwd()']],
  });

  const run = (abstainTool: boolean) => withServer((request, res, index) => {
    if (index === 0) reply(res, { tool_calls: [toolCall('c1', 'operon_ask_user', '{"question":"Which file should I move?"}')] });
    else if (index === 1) reply(res, { tool_calls: [toolCall('c2', 'pwd', '{}')] });
    else reply(res, { content: 'done' });
    void request;
  }, async ({ baseUrl, requests }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: `sk-abstain-${abstainTool}`, timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 1000,
    });
    return {
      report: await runBfclMultiTurnArm({
        client, items: [item], toolChoicePolicy: 'first_step_required', abstainTool,
      }),
      requests,
    };
  });

  const off = await run(false);
  assert.equal(off.report.abstainTool, false);
  assert.equal(off.report.abstainCalls, 0);
  assert.equal(off.requests[0]!.tools.some((tool) => tool.function.name === 'operon_ask_user'), false);

  const on = await run(true);
  assert.equal(on.report.abstainTool, true);
  assert.equal(on.report.abstainCalls, 1);
  assert.equal(on.report.passed, 1);
  assert.equal(on.report.accuracy, 1);
  assert.equal(on.requests[0]!.tools.some((tool) => tool.function.name === 'operon_ask_user'), true);
  assert.equal(on.requests[0]!.tool_choice, 'required');
  assert.equal(on.requests[1]!.tool_choice, 'required');
  const assistant = on.requests[1]!.messages.at(-2)!;
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.content, 'Which file should I move?');
  assert.equal(assistant.tool_calls, undefined);
  const last = on.requests[0]!.messages.at(-1)!;
  assert.deepEqual(last, { role: 'user', content: 'move one of the files to temp' });

  const mixed = filesItem({
    id: 'multi_turn_base_mixed_abstain',
    question: [[{ role: 'user', content: 'show the current working directory' }]],
    groundTruth: [['pwd()']],
  });
  const mixedRequestTools: string[][] = [];
  const mixedReport = await withServer((request, res, index) => {
    mixedRequestTools.push(request.tools.map((tool) => tool.function.name));
    if (index === 0) {
      reply(res, {
        tool_calls: [
          toolCall('c1', 'operon_ask_user', '{"question":"are you sure?"}'),
          toolCall('c2', 'pwd', '{}'),
        ],
      });
    } else reply(res, { content: 'done' });
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-abstain-mixed', timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 1000,
    });
    return runBfclMultiTurnArm({ client, items: [mixed], abstainTool: true });
  });
  assert.equal(mixedReport.passed, 1);
  assert.equal(mixedReport.abstainCalls, 1);
  assert.equal(mixedRequestTools.length, 2);

  const fallback = (content: string | null) => withServer((request, res, index) => {
    if (index === 0) {
      reply(res, content === null
        ? { tool_calls: [toolCall('c1', 'operon_ask_user', '{}')] }
        : { content, tool_calls: [toolCall('c1', 'operon_ask_user', '{}')] });
    } else reply(res, { content: 'done' });
    void request;
  }, async ({ baseUrl, requests }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-abstain-fallback', timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 1000,
    });
    const report = await runBfclMultiTurnArm({
      client,
      items: [filesItem({
        id: 'abstain_fallback',
        question: [
          [{ role: 'user', content: 'which file?' }],
          [{ role: 'user', content: 'never mind' }],
        ],
        groundTruth: [[], []],
      })],
      abstainTool: true,
    });
    return { report, requests };
  });
  const withText = await fallback('Which file should I move?');
  assert.equal(withText.report.passed, 1);
  assert.equal(withText.requests[1]!.messages.at(-2)!.content, 'Which file should I move?');
  const withoutText = await fallback(null);
  assert.equal(withoutText.report.passed, 1);
  assert.equal(withoutText.requests[1]!.messages.at(-2)!.content, '');

  for (const abstainTool of ['true', 1, null]) {
    await assert.rejects(
      () => runBfclMultiTurnArm({ client: stubClient, items: [item], abstainTool }),
      isInput,
    );
  }
});
