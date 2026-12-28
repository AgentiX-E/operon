import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { createToolCallClient } = __skills;
import {
  COMPETITOR_DEFAULT_PRICE_CNY_PER_MILLION_TOKENS, COMPETITOR_RUN_SCHEMA,
  COMPETITOR_SUITE_ERRORS, CompetitorSuiteError, joinSkillLensBfclItems,
  normalizeSkillLensPool, planSkillLensBfcl, runCompetitorSuiteArm,
} from '../dist/index.js';

const codeOf = (fn: () => unknown): string | null => {
  try {
    fn();
  } catch (error) {
    return error instanceof CompetitorSuiteError ? error.code : null;
  }
  return null;
};

const POOL_IDS = [
  'multi_turn_long_context_1',
  'multi_turn_long_context_2',
  'multi_turn_miss_func_1',
  'multi_turn_miss_param_1',
  'multi_turn_miss_param_2',
];

function rawPool(ids: readonly string[] = POOL_IDS): Record<string, unknown> {
  return { ids: [...ids], count: ids.length };
}

function bfclPool(ids: readonly string[] = POOL_IDS) {
  return normalizeSkillLensPool('bfcl', rawPool(ids));
}

const doc = (name: string, properties: Record<string, unknown>, required: string[]) => ({
  name,
  description: `${name} doc`,
  parameters: { type: 'dict', properties, required },
});

const mathDocs = [doc('min_value', { numbers: { type: 'list' } }, ['numbers'])];

interface RawToolCall {
  id: string;
  type: string;
  function: { name: string; arguments?: unknown };
}

interface WireMessage {
  role: string;
  content?: string | null;
  tool_calls?: RawToolCall[];
}

interface ChatRequest {
  model: string;
  max_tokens: number;
  temperature: number;
  tool_choice?: string;
  messages: WireMessage[];
  tools: Array<{ type: string; function: { name: string; parameters: { properties: Record<string, { type: string }> } } }>;
}

function mathItem(id: string, category: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    category,
    question: [[{ role: 'user', content: `min of one and two (${id})` }]],
    involvedClasses: ['MathAPI'],
    initialConfig: {},
    functions: mathDocs,
    groundTruth: [['min_value(numbers=[1, 2])']],
    ...overrides,
  };
}

function reply(res: ServerResponse, body: Record<string, unknown>): void {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    choices: [{ message: { role: 'assistant', ...body }, finish_reason: body.tool_calls ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }));
}

async function withServer<T>(
  handler: (request: ChatRequest, res: ServerResponse, index: number) => void,
  body: (context: { baseUrl: string; requests: ChatRequest[] }) => Promise<T>,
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

function passOrFail(request: ChatRequest, res: ServerResponse): void {
  const last = request.messages.at(-1)!;
  if (last.role !== 'user') {
    reply(res, { content: null, tool_calls: [] });
    return;
  }
  if (last.content?.includes('reject')) {
    res.writeHead(500);
    res.end('boom');
    return;
  }
  reply(res, {
    content: 'call min_value',
    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'min_value', arguments: '{"numbers": [1, 2]}' } }],
  });
}

test('planSkillLensBfcl selects full pools or stratified round-robin prefixes', () => {
  const pool = bfclPool();
  const full = planSkillLensBfcl(pool);
  assert.equal(full.suite, 'skilllens-bfcl');
  assert.equal(full.benchmark, 'bfcl');
  assert.equal(full.rule, 'pool-order');
  assert.equal(full.limit, null);
  assert.equal(full.poolCount, 5);
  assert.equal(full.poolDigest, pool.digest);
  assert.deepEqual([...full.ids], POOL_IDS);
  assert.deepEqual(full.categoryCounts, {
    multi_turn_long_context: 2, multi_turn_miss_func: 1, multi_turn_miss_param: 2,
  });
  assert.equal(Object.isFrozen(full), true);
  assert.equal(Object.isFrozen(full.ids), true);

  const one = planSkillLensBfcl(pool, 1);
  assert.equal(one.rule, 'stratified-round-robin');
  assert.equal(one.limit, 1);
  assert.deepEqual([...one.ids], ['multi_turn_long_context_1']);
  assert.deepEqual(one.categoryCounts, {
    multi_turn_long_context: 1, multi_turn_miss_func: 0, multi_turn_miss_param: 0,
  });

  const three = planSkillLensBfcl(pool, 3);
  assert.deepEqual([...three.ids], [
    'multi_turn_long_context_1', 'multi_turn_miss_func_1', 'multi_turn_miss_param_1',
  ]);

  // Round two skips the exhausted miss_func queue and keeps pool order inside
  // each category, so the prefix stays balanced across the pool.
  const five = planSkillLensBfcl(pool, 5);
  assert.deepEqual([...five.ids], [
    'multi_turn_long_context_1', 'multi_turn_miss_func_1', 'multi_turn_miss_param_1',
    'multi_turn_long_context_2', 'multi_turn_miss_param_2',
  ]);
  assert.deepEqual(five.categoryCounts, {
    multi_turn_long_context: 2, multi_turn_miss_func: 1, multi_turn_miss_param: 2,
  });

  assert.equal(codeOf(() => planSkillLensBfcl(pool, 0)), COMPETITOR_SUITE_ERRORS.SELECTION);
  assert.equal(codeOf(() => planSkillLensBfcl(pool, -1)), COMPETITOR_SUITE_ERRORS.SELECTION);
  assert.equal(codeOf(() => planSkillLensBfcl(pool, 1.5)), COMPETITOR_SUITE_ERRORS.SELECTION);
  assert.equal(codeOf(() => planSkillLensBfcl(pool, '2')), COMPETITOR_SUITE_ERRORS.SELECTION);
  assert.equal(codeOf(() => planSkillLensBfcl(pool, 6)), COMPETITOR_SUITE_ERRORS.SELECTION);
  assert.equal(codeOf(() => planSkillLensBfcl(pool, null)), null);

  const foreign = normalizeSkillLensPool('alfworld', {
    benchmark: 'alfworld', split: 'test', count: 1,
    items: [{ id: 'test-0000', relative_gamefile: 'x', task_type: 'y' }],
  });
  assert.equal(codeOf(() => planSkillLensBfcl(foreign)), COMPETITOR_SUITE_ERRORS.INPUT);
  assert.equal(
    codeOf(() => planSkillLensBfcl({ ...pool, suite: 'skillopt' } as unknown as typeof pool)),
    COMPETITOR_SUITE_ERRORS.INPUT,
  );
  assert.equal(
    codeOf(() => planSkillLensBfcl(bfclPool(['multi_turn_base_1']))),
    COMPETITOR_SUITE_ERRORS.INPUT,
  );
});

test('joinSkillLensBfclItems binds selected ids to official items and refuses drift', () => {
  const selection = planSkillLensBfcl(bfclPool(), 3);
  const items = [
    mathItem('multi_turn_miss_param_1', 'multi_turn_miss_param'),
    mathItem('extra_dataset_id', 'multi_turn_miss_param'),
    mathItem('multi_turn_long_context_1', 'multi_turn_long_context'),
    mathItem('multi_turn_miss_func_1', 'multi_turn_miss_func'),
  ];
  const joined = joinSkillLensBfclItems(selection, items);
  assert.deepEqual(joined.map((item) => item.id), [
    'multi_turn_long_context_1', 'multi_turn_miss_func_1', 'multi_turn_miss_param_1',
  ]);
  assert.equal(Object.isFrozen(joined), true);

  assert.equal(codeOf(() => joinSkillLensBfclItems(selection, 'x')), COMPETITOR_SUITE_ERRORS.INPUT);
  for (const bad of [null, 5, [], { id: '' }, { id: 7 }]) {
    assert.equal(codeOf(() => joinSkillLensBfclItems(selection, [bad])), COMPETITOR_SUITE_ERRORS.INPUT);
  }
  assert.equal(
    codeOf(() => joinSkillLensBfclItems(selection, [items[2], items[2]])),
    COMPETITOR_SUITE_ERRORS.DUPLICATE,
  );
  assert.equal(
    codeOf(() => joinSkillLensBfclItems(selection, [items[2], items[3]])),
    COMPETITOR_SUITE_ERRORS.JOIN,
  );
  assert.equal(
    codeOf(() => joinSkillLensBfclItems(selection, [
      items[2],
      mathItem('multi_turn_miss_func_1', 'multi_turn_miss_param'),
      items[0],
    ])),
    COMPETITOR_SUITE_ERRORS.JOIN,
  );
});

test('runCompetitorSuiteArm runs a matched slice and reports digest-bound records', async () => {
  await withServer(passOrFail, async ({ baseUrl, requests }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-competitor-suite', timeoutMs: 5000,
      maxRequests: 20, maxTotalTokens: 10000,
    });
    const pool = rawPool(['multi_turn_long_context_1', 'multi_turn_miss_param_1']);
    const items = [
      mathItem('multi_turn_miss_param_1', 'multi_turn_miss_param'),
      mathItem('multi_turn_long_context_1', 'multi_turn_long_context'),
    ];
    const result = await runCompetitorSuiteArm({
      suite: 'skilllens-bfcl', pool, items, client, limit: 2,
      systemPrompt: 'You are precise.', maxTokens: 64, temperature: 0, toolChoice: 'auto',
      maxStepsPerTurn: 2, holdoutPrompt: 'upstream',
    });
    assert.equal(result.schema, COMPETITOR_RUN_SCHEMA);
    assert.equal(result.suite, 'skilllens-bfcl');
    assert.equal(result.status, 'completed');
    assert.equal(result.arm.attempted, 2);
    assert.equal(result.arm.passed, 2);
    assert.equal(result.arm.holdoutPrompt, 'upstream');
    assert.deepEqual(result.records.map((record) => record.taskId), [
      'multi_turn_long_context_1', 'multi_turn_miss_param_1',
    ]);
    const tokens = result.arm.client.totalTokens;
    assert.equal(tokens, 60);
    assert.equal(result.records.every((record) => record.passed && record.score === 1), true);
    const recordTokens = result.records.reduce((sum, record) => sum + (record.tokens ?? 0), 0);
    assert.equal(recordTokens, tokens);
    const expectedCost = (tokens * COMPETITOR_DEFAULT_PRICE_CNY_PER_MILLION_TOKENS) / 1_000_000;
    for (const record of result.records) {
      assert.equal(record.suite, 'skilllens-bfcl');
      assert.ok(Math.abs((record.costCny ?? -1) - expectedCost / 2) < 1e-12);
    }
    assert.equal(result.report!.schema, 'operon.competitor-suites.report/1');
    assert.equal(result.report!.suites.length, 1);
    const summary = result.report!.suites[0]!;
    assert.equal(summary.suite, 'skilllens-bfcl');
    assert.equal(summary.total, 2);
    assert.equal(summary.passed, 2);
    assert.equal(summary.passRate, 1);
    assert.equal(summary.tokens, tokens);
    assert.equal(Object.isFrozen(result), true);
    assert.equal(Object.isFrozen(result.records), true);
    assert.equal(JSON.stringify(result).includes('sk-competitor-suite'), false);
    assert.equal(requests[0]!.messages[0]!.role, 'system');
    assert.equal(requests[0]!.messages[0]!.content, 'You are precise.');
    assert.equal(requests[0]!.max_tokens, 64);
    assert.equal(requests[0]!.tool_choice, 'auto');
  });
});

test('runCompetitorSuiteArm keeps failing items, budget cut-offs and option refusals honest', async () => {
  await withServer(passOrFail, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-mixed', timeoutMs: 5000, maxRequests: 20,
      maxTotalTokens: 10000, maxRetries: 0,
    });
    const pool = rawPool(['multi_turn_long_context_1', 'multi_turn_miss_param_1']);
    const result = await runCompetitorSuiteArm({
      suite: 'skilllens-bfcl', pool, client, pricePerMillionTokensCny: 0, holdoutPrompt: 'describe',
      items: [
        mathItem('multi_turn_long_context_1', 'multi_turn_long_context'),
        mathItem('multi_turn_miss_param_1', 'multi_turn_miss_param', {
          question: [[{ role: 'user', content: 'please reject this' }]],
        }),
      ],
    });
    assert.equal(result.arm.attempted, 2);
    assert.equal(result.arm.passed, 1);
    assert.equal(result.arm.failed, 1);
    assert.equal(result.arm.holdoutPrompt, 'describe');
    assert.deepEqual(result.records.map((record) => record.passed), [true, false]);
    assert.equal(result.records[1]!.score, 0);
    assert.equal(result.records[1]!.costCny, 0);
    assert.equal(result.report!.suites[0]!.passRate, 0.5);
    assert.ok(result.report!.suites[0]!.wilsonLower < 0.5);
  });

  let hits = 0;
  await withServer((request, res) => {
    hits += 1;
    passOrFail(request, res);
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-budget', timeoutMs: 5000,
      maxRequests: 1, maxTotalTokens: 10000,
    });
    const pool = rawPool(['multi_turn_long_context_1', 'multi_turn_miss_param_1']);
    const result = await runCompetitorSuiteArm({
      suite: 'skilllens-bfcl', pool, client,
      items: [
        mathItem('multi_turn_long_context_1', 'multi_turn_long_context'),
        mathItem('multi_turn_miss_param_1', 'multi_turn_miss_param'),
      ],
    });
    assert.equal(hits, 1);
    assert.equal(result.status, 'budget-exhausted');
    assert.equal(result.arm.notRun, 2);
    assert.equal(result.records.length, 0);
    assert.equal(result.report, null);
  });

  const pool = rawPool(['multi_turn_long_context_1']);
  const items = [mathItem('multi_turn_long_context_1', 'multi_turn_long_context')];
  const stub = { call: async () => ({ calls: [] }), stats: () => ({}) };
  const base = { suite: 'skilllens-bfcl', pool, items, client: stub };

  assert.equal(codeOfAsync(await rejection(() => runCompetitorSuiteArm(null))), COMPETITOR_SUITE_ERRORS.INPUT);
  assert.equal(
    codeOfAsync(await rejection(() => runCompetitorSuiteArm({ ...base, nope: 1 }))),
    COMPETITOR_SUITE_ERRORS.INPUT,
  );
  assert.equal(
    codeOfAsync(await rejection(() => runCompetitorSuiteArm({ ...base, suite: 5 }))),
    COMPETITOR_SUITE_ERRORS.UNSUPPORTED,
  );
  assert.equal(
    codeOfAsync(await rejection(() => runCompetitorSuiteArm({ ...base, suite: 'skillopt-x' }))),
    COMPETITOR_SUITE_ERRORS.UNSUPPORTED,
  );
  for (const price of [-1, '2', Number.NaN]) {
    assert.equal(
      codeOfAsync(await rejection(() => runCompetitorSuiteArm({ ...base, pricePerMillionTokensCny: price }))),
      COMPETITOR_SUITE_ERRORS.INPUT,
    );
  }
  const noClient = await rejection(() => runCompetitorSuiteArm({ suite: 'skilllens-bfcl', pool, items }));
  assert.match(String((noClient as Error).message), /call and stats/);
  const missing = await rejection(() => runCompetitorSuiteArm({
    ...base, items: [mathItem('other_id', 'multi_turn_long_context')],
  }));
  assert.equal((missing as CompetitorSuiteError).code, COMPETITOR_SUITE_ERRORS.JOIN);
});

async function rejection(promise: () => Promise<unknown>): Promise<unknown> {
  try {
    await promise();
  } catch (error) {
    return error;
  }
  throw new Error('expected rejection');
}

function codeOfAsync(error: unknown): string | null {
  return error instanceof CompetitorSuiteError ? error.code : null;
}

test('runCompetitorSuiteArm forwards the completion guard to the shared multi-turn arm', async () => {
  const pool = rawPool(['multi_turn_long_context_1']);
  const item = mathItem('multi_turn_long_context_1', 'multi_turn_long_context');
  const userText = 'min of one and two (multi_turn_long_context_1)';

  let offHits = 0;
  const offResult = await withServer((_request, res) => {
    offHits += 1;
    reply(res, { content: 'no call' });
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-guard-off', timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 10000,
    });
    return runCompetitorSuiteArm({ suite: 'skilllens-bfcl', pool, items: [item], client });
  });
  assert.equal(offHits, 1);
  assert.equal(offResult.arm.completionGuard, 'off');
  assert.equal(offResult.arm.completionNudges, 0);
  assert.equal(offResult.arm.failed, 1);

  const seen: ChatRequest[] = [];
  const nudged = await withServer((request, res, index) => {
    seen.push(request);
    if (index === 0) {
      reply(res, { content: 'no call' });
    } else if (index === 1) {
      reply(res, {
        tool_calls: [{
          id: 'c1', type: 'function',
          function: { name: 'min_value', arguments: '{"numbers": [1, 2]}' },
        }],
      });
    } else {
      reply(res, { content: 'done' });
    }
  }, async ({ baseUrl }) => {
    const client = createToolCallClient({
      model: 'test-model', baseUrl, apiKey: 'sk-guard-on', timeoutMs: 5000,
      maxRequests: 10, maxTotalTokens: 10000,
    });
    return runCompetitorSuiteArm({
      suite: 'skilllens-bfcl', pool, items: [item], client, completionGuard: 'nudge',
    });
  });
  assert.equal(seen.length, 3);
  assert.equal(seen[1]!.messages.at(-1)!.role, 'user');
  assert.notEqual(seen[1]!.messages.at(-1)!.content, userText);
  assert.equal(
    seen[2]!.messages.some((message) => message.content === seen[1]!.messages.at(-1)!.content),
    false,
  );
  assert.equal(nudged.arm.completionGuard, 'nudge');
  assert.equal(nudged.arm.completionNudges, 1);
  assert.equal(nudged.arm.passed, 1);
  assert.equal(nudged.report!.suites[0]!.passRate, 1);
});
