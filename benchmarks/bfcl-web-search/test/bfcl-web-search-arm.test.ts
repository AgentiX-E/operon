import test from 'node:test';
import assert from 'node:assert/strict';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_ERRORS } = __skills;
import { resultString } from '../../bfcl/dist/index.js';
import {
  BFCL_AGENTIC_RESPONSE_FORMAT_PROMPT, BFCL_WEB_SEARCH_ARM_SCHEMA, BFCL_WEB_SEARCH_FETCH_DISCIPLINE_PROMPT,
  BFCL_WEB_SEARCH_FINALIZE_NUDGE_PROMPT, BFCL_WEB_SEARCH_GROUNDED_FINALIZE_PROMPT, BFCL_WEB_SEARCH_MAX_STEPS,
  BFCL_WEB_SEARCH_TOOL_ERROR_KINDS, buildBfclGroundedFinalizeMessage, buildBfclWebSearchItems,
  checkAgenticAnswer, createBfclWebSearchPorts, classifyToolError, runBfclWebSearchArm, standardizeAgenticAnswer,
} from '../dist/bfcl-web-search-arm.js';

const zeroToolErrorKinds = {
  unavailable_tool: 0, invalid_arguments: 0, http_status: 0, fetch_error: 0, other: 0,
};

const FUNCTIONS = [
  { name: 'search_engine_query', parameters: { type: 'dict' } },
  { name: 'fetch_url_content', parameters: { type: 'dict' } },
];

function row(id: string, content = 'Who won?') {
  return { id, question: [[{ role: 'user', content }]], involved_classes: ['WebSearchAPI'] };
}

function answer(id: string, groundTruth: string[] = ['Zhang Yiming']) {
  return { id, ground_truth: groundTruth, source: [], num_hops: 1 };
}

function item(overrides: Record<string, unknown> = {}) {
  return {
    id: 'web_search_base_0',
    showSnippet: true,
    question: [{ role: 'system', content: 's' }, { role: 'user', content: 'q' }],
    functions: FUNCTIONS,
    groundTruth: ['42'],
    ...overrides,
  };
}

function fakeClient(
  responses: Array<unknown | ((request: unknown) => unknown)>,
  stats: Record<string, unknown> = { requests: 1 },
) {
  const requests: Array<{
    messages: Array<Record<string, unknown>>;
    tools: Array<Record<string, unknown>>;
    toolChoice?: string;
  }> = [];
  let index = 0;
  return {
    requests,
    async call(request: {
      messages: Array<Record<string, unknown>>;
      tools: Array<Record<string, unknown>>;
      toolChoice?: string;
    }) {
      requests.push(request);
      const next = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (typeof next === 'function') return (next as (r: unknown) => unknown)(request);
      if (next instanceof Error) throw next;
      if (next !== null && typeof next === 'object' && 'throws' in next) throw (next as { throws: unknown }).throws;
      return next;
    },
    stats(): Record<string, unknown> {
      return stats;
    },
  };
}

function fakeExecutor(results: Array<string | null> = []) {
  const calls: string[] = [];
  return {
    calls,
    async handle(callString: string): Promise<string | null> {
      calls.push(callString);
      const next = results[Math.min(calls.length - 1, results.length - 1)];
      return next === undefined ? null : next;
    },
  };
}

test('standardizeAgenticAnswer mirrors upstream normalization', () => {
  assert.equal(standardizeAgenticAnswer('April 1, 2024.'), 'april 1 2024');
  assert.equal(standardizeAgenticAnswer("It's (A/B)-_*^"), 'it"s ab');
  assert.equal(standardizeAgenticAnswer('Zhang Yiming'), 'zhang yiming');
});

test('checkAgenticAnswer applies word-boundary matching to the standardized response', () => {
  assert.deepEqual(checkAgenticAnswer("{'answer': 'Zhang Yiming', 'context': 'Forbes'}", ['Zhang Yiming']), {
    valid: true, errorType: null,
  });
  assert.deepEqual(checkAgenticAnswer('The answer is 78.', ['70', '78']), { valid: true, errorType: null });
  assert.deepEqual(checkAgenticAnswer('It is 1,780', ['78']), { valid: false, errorType: 'agentic:answer_not_found' });
  assert.deepEqual(checkAgenticAnswer(['seven'], ['7', 'seven']), { valid: true, errorType: null });
  assert.deepEqual(checkAgenticAnswer(42, ['42']), { valid: true, errorType: null });
  assert.deepEqual(checkAgenticAnswer(null, ['42']), { valid: false, errorType: 'agentic:answer_not_found' });
  assert.deepEqual(checkAgenticAnswer('uses C++ here', ['C++']), { valid: false, errorType: 'agentic:answer_not_found' });
  assert.deepEqual(checkAgenticAnswer('formula a+b works', ['(a+b)']), { valid: true, errorType: null });
  assert.deepEqual(checkAgenticAnswer('', ['42']), { valid: false, errorType: 'agentic:answer_not_found' });
});

test('checkAgenticAnswer follows Unicode word boundaries for non-ASCII answers', () => {
  assert.deepEqual(checkAgenticAnswer('The musician is Beyoncé', ['Beyoncé']), { valid: true, errorType: null });
  assert.deepEqual(checkAgenticAnswer('The final answer is ČSSR', ['ČSSR']), { valid: true, errorType: null });
  assert.deepEqual(checkAgenticAnswer('The musician is Beyonce', ['Beyoncé']), { valid: false, errorType: 'agentic:answer_not_found' });
});

test('BFCL_AGENTIC_RESPONSE_FORMAT_PROMPT matches the upstream constant', () => {
  assert.ok(BFCL_AGENTIC_RESPONSE_FORMAT_PROMPT.startsWith('For your final answer to the user, you must respond in this format: '));
  assert.ok(BFCL_AGENTIC_RESPONSE_FORMAT_PROMPT.endsWith('cannot be answered}.\n'));
  assert.equal(BFCL_WEB_SEARCH_MAX_STEPS, 20);
  assert.equal(BFCL_WEB_SEARCH_ARM_SCHEMA, 'operon.benchmark.bfcl-web-search-arm/v2');
});

test('buildBfclWebSearchItems validates its inputs', () => {
  const base = { rows: [row('web_search_0')], answers: [answer('web_search_0')], functions: FUNCTIONS, category: 'web_search_base' };
  assert.throws(() => buildBfclWebSearchItems(null), /needs an options object/);
  assert.throws(() => buildBfclWebSearchItems({ ...base, category: 'web_search_missing' }), /category must be one of/);
  assert.throws(() => buildBfclWebSearchItems({ ...base, category: 7 }), /category must be one of/);
  assert.throws(() => buildBfclWebSearchItems({ ...base, rows: null }), /rows and answers must be arrays/);
  assert.throws(() => buildBfclWebSearchItems({ ...base, answers: null }), /rows and answers must be arrays/);
  assert.throws(() => buildBfclWebSearchItems({ ...base, functions: [] }), /non-empty array of tool documents/);
  assert.throws(() => buildBfclWebSearchItems({ ...base, functions: [null] }), /non-empty array of tool documents/);
  assert.throws(() => buildBfclWebSearchItems({ ...base, functions: [{ name: 1 }] }), /non-empty array of tool documents/);
  assert.throws(() => buildBfclWebSearchItems({ ...base, answers: [null] }), /answer row needs/);
  assert.throws(() => buildBfclWebSearchItems({ ...base, answers: [{ id: 1, ground_truth: ['x'] }] }), /answer row needs/);
  assert.throws(() => buildBfclWebSearchItems({ ...base, answers: [{ id: 'web_search_0', ground_truth: [] }] }), /answer row needs/);
  assert.throws(() => buildBfclWebSearchItems({ ...base, answers: [{ id: 'web_search_0', ground_truth: [1] }] }), /answer row needs/);
  assert.throws(() => buildBfclWebSearchItems({ ...base, rows: [null] }), /row needs an id/);
  assert.throws(() => buildBfclWebSearchItems({ ...base, rows: [{ id: 7 }] }), /row needs an id/);
  assert.throws(() => buildBfclWebSearchItems({ ...base, rows: [{ id: 'other_0' }] }), /row needs an id/);
  assert.throws(() => buildBfclWebSearchItems({ ...base, rows: [{ id: 'web_search_0', question: [] }] }), /question needs a turn list/);
  assert.throws(() => buildBfclWebSearchItems({ ...base, rows: [{ id: 'web_search_0', question: 'x' }] }), /question needs a turn list/);
  assert.throws(() => buildBfclWebSearchItems({ ...base, rows: [{ id: 'web_search_0', question: ['x'] }] }), /question needs a turn list/);
  assert.throws(() => buildBfclWebSearchItems({ ...base, rows: [{ id: 'web_search_0', question: [[null]] }] }), /must be a message/);
  assert.throws(() => buildBfclWebSearchItems({ ...base, fetchDiscipline: 'yes' }), /fetchDiscipline must be a boolean/);
  assert.throws(
    () => buildBfclWebSearchItems({ ...base, rows: [{ id: 'web_search_0', question: [[{ role: 1, content: 'x' }]] }] }),
    /must be a message/,
  );
  assert.throws(
    () => buildBfclWebSearchItems({ ...base, rows: [{ id: 'web_search_0', question: [[{ role: 'user', content: 1 }]] }] }),
    /must be a message/,
  );
  assert.throws(() => buildBfclWebSearchItems({ ...base, rows: [row('web_search_1')] }), /web_search_1: no ground truth answer/);
});

test('buildBfclWebSearchItems mirrors the upstream preprocessing', () => {
  const items = buildBfclWebSearchItems({
    rows: [row('web_search_0'), row('web_search_1', 'Second?')],
    answers: [answer('web_search_0', ['a', 'b']), answer('web_search_1', ['c'])],
    functions: FUNCTIONS,
    category: 'web_search_base',
  });
  assert.equal(items.length, 2);
  assert.deepEqual(items[0], {
    id: 'web_search_base_0',
    showSnippet: true,
    question: [
      { role: 'system', content: BFCL_AGENTIC_RESPONSE_FORMAT_PROMPT },
      { role: 'user', content: 'Who won?' },
    ],
    functions: FUNCTIONS,
    groundTruth: ['a', 'b'],
  });
  const noSnippet = buildBfclWebSearchItems({
    rows: [row('web_search_0')],
    answers: [answer('web_search_0')],
    functions: FUNCTIONS,
    category: 'web_search_no_snippet',
  });
  assert.equal(noSnippet[0]!.showSnippet, false);
  assert.equal(noSnippet[0]!.id, 'web_search_no_snippet_0');
  assert.notEqual(noSnippet[0]!.functions[0], FUNCTIONS[0]);
});

test('runBfclWebSearchArm validates options, items and steps', async () => {
  const client = fakeClient([{ calls: [], content: '42' }]);
  const executor = fakeExecutor();
  const items = [item()];
  await assert.rejects(() => runBfclWebSearchArm(null), /needs an options object/);
  await assert.rejects(() => runBfclWebSearchArm({ client: null, executor, items }), /client with call and stats/);
  await assert.rejects(() => runBfclWebSearchArm({ client: { call: () => null }, executor, items }), /client with call and stats/);
  await assert.rejects(() => runBfclWebSearchArm({ client, executor: null, items }), /tool executor with handle/);
  await assert.rejects(
    () => runBfclWebSearchArm({ client, executor: { handle: async () => null, stats: 7 }, items }),
    /tool executor stats must be a function/,
  );
  await assert.rejects(
    () => runBfclWebSearchArm({ client, executor: fakeExecutor(), items, traceFailures: 1 }),
    /traceFailures must be a boolean/,
  );
  await assert.rejects(
    () => runBfclWebSearchArm({ client, executor: fakeExecutor(), items, finalizeNudge: 'yes' }),
    /finalizeNudge must be a boolean/,
  );
  await assert.rejects(() => runBfclWebSearchArm({ client, executor, items: [] }), /non-empty items array/);
  await assert.rejects(() => runBfclWebSearchArm({ client, executor, items: 'x' }), /non-empty items array/);
  await assert.rejects(() => runBfclWebSearchArm({ client, executor, items: [{ id: 'x' }] }), /each item needs/);
  await assert.rejects(
    () => runBfclWebSearchArm({ client, executor, items: [item(), item({ id: 'b', showSnippet: false })] }),
    /must share showSnippet/,
  );
  await assert.rejects(() => runBfclWebSearchArm({ client, executor, items, maxSteps: 0 }), /maxSteps must be a positive integer/);
  await assert.rejects(() => runBfclWebSearchArm({ client, executor, items, maxSteps: 1.5 }), /maxSteps must be a positive integer/);
  await assert.rejects(() => runBfclWebSearchArm({ client, executor, items, maxSteps: '2' }), /maxSteps must be a positive integer/);
});

test('a search, a fetch and a final answer score as one valid episode', async () => {
  const client = fakeClient([
    {
      content: null,
      reasoningContent: 'thinking',
      calls: [
        { id: 'c1', name: 'search_engine_query', arguments: { keywords: 'answer', max_results: 3 } },
        { name: 'fetch_url_content', arguments: { url: 'https://example.test', mode: 'truncate' } },
      ],
    },
    { content: null, reasoning_content: 'thinking again', calls: [{ name: 'search_engine_query', arguments: {} }] },
    { content: "{'answer': '42', 'context': 'because'}" },
  ]);
  const executor = fakeExecutor([resultString([{ title: 't' }]), resultString({ content: 'page' }), null]);
  const report = await runBfclWebSearchArm({ client, executor, items: [item()] });
  assert.equal(report.schema, BFCL_WEB_SEARCH_ARM_SCHEMA);
  assert.equal(report.status, 'completed');
  assert.equal(report.showSnippet, true);
  assert.equal(report.selected, 1);
  assert.equal(report.attempted, 1);
  assert.equal(report.passed, 1);
  assert.equal(report.failed, 0);
  assert.equal(report.notRun, 0);
  assert.equal(report.accuracy, 1);
  assert.equal(report.coverage, 1);
  assert.equal(report.steps, 3);
  assert.equal(report.toolCalls, 3);
  assert.deepEqual(report.failures, []);
  assert.equal(report.budgetError, null);
  assert.deepEqual(report.client, { requests: 1 });
  assert.equal(report.toolErrors, 1);
  assert.deepEqual(report.toolErrorKinds, { ...zeroToolErrorKinds, unavailable_tool: 1 });
  assert.equal(report.executor, null);
  assert.deepEqual(executor.calls, [
    "search_engine_query(keywords='answer',max_results=3)",
    "fetch_url_content(url='https://example.test',mode='truncate')",
    'search_engine_query()',
  ]);
  const first = client.requests[0]!;
  assert.equal(first.tools, FUNCTIONS);
  assert.deepEqual(first.messages, item().question);
  assert.deepEqual(first.messages[1], { role: 'user', content: 'q' });
  const second = client.requests[1]!;
  assert.equal(second.messages.length, 5);
  const assistant = second.messages[2] as Record<string, unknown>;
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.reasoning_content, 'thinking');
  const toolCalls = assistant.tool_calls as Array<Record<string, unknown>>;
  assert.deepEqual(toolCalls[0], {
    id: 'c1', type: 'function', function: { name: 'search_engine_query', arguments: '{"keywords":"answer","max_results":3}' },
  });
  assert.deepEqual(toolCalls[1], {
    id: 'call_2', type: 'function', function: { name: 'fetch_url_content', arguments: '{"url":"https://example.test","mode":"truncate"}' },
  });
  const toolMessages = second.messages.slice(-2) as Array<Record<string, unknown>>;
  assert.deepEqual(toolMessages[0], { role: 'tool', tool_call_id: 'c1', content: resultString([{ title: 't' }]) });
  assert.deepEqual(toolMessages[1], { role: 'tool', tool_call_id: 'call_2', content: resultString({ content: 'page' }) });

  const third = client.requests[2]!;
  assert.equal(third.messages.length, 7);
  const secondAssistant = third.messages[5] as Record<string, unknown>;
  assert.equal(secondAssistant.role, 'assistant');
  assert.equal(secondAssistant.content, '');
  assert.equal(secondAssistant.reasoning_content, 'thinking again');
  assert.deepEqual(secondAssistant.tool_calls, [
    { id: 'call_1', type: 'function', function: { name: 'search_engine_query', arguments: '{}' } },
  ]);
  const lastTool = third.messages[6] as Record<string, unknown>;
  assert.deepEqual(lastTool, {
    role: 'tool', tool_call_id: 'call_1',
    content: resultString({ error: 'Tool search_engine_query is not available' }),
  });
  assert.deepEqual(third.tools, FUNCTIONS);
});

test('a wrong or missing final answer fails with answer_not_found', async () => {
  const client = fakeClient([{ calls: [], content: "{'answer': '41'}" }, { calls: [], content: null }]);
  const report = await runBfclWebSearchArm({
    client,
    executor: fakeExecutor(),
    items: [item({ id: 'a' }), item({ id: 'b' })],
  });
  assert.equal(report.failed, 2);
  assert.equal(report.passed, 0);
  assert.equal(report.accuracy, 0);
  assert.deepEqual(report.failures, [
    {
      id: 'a', errorType: 'agentic:answer_not_found', endedBy: 'answer',
      errors: ['None of the expected answers were found in the model response.'],
      steps: 1, toolCalls: 0, toolErrors: 0, toolErrorKinds: zeroToolErrorKinds,
      repeatCalls: 0, answerPreview: "{'answer': '41'}", lastToolError: null, trace: null,
    },
    {
      id: 'b', errorType: 'agentic:answer_not_found', endedBy: 'answer',
      errors: ['None of the expected answers were found in the model response.'],
      steps: 1, toolCalls: 0, toolErrors: 0, toolErrorKinds: zeroToolErrorKinds,
      repeatCalls: 0, answerPreview: '', lastToolError: null, trace: null,
    },
  ]);
});

test('the step limit fails an item after more than maxSteps executed steps', async () => {
  const call = { calls: [{ name: 'fetch_url_content', arguments: { url: 'https://x.test' } }], content: null };
  const client = fakeClient([call, call, { calls: [], content: '42' }]);
  const report = await runBfclWebSearchArm({
    client, executor: fakeExecutor([resultString({ content: 'c' })]), items: [item()], maxSteps: 1,
  });
  assert.equal(report.failed, 1);
  assert.equal(report.steps, 2);
  assert.equal(report.toolCalls, 2);
  assert.deepEqual(report.failures, [
    {
      id: 'web_search_base_0', errorType: 'agentic:step_limit', endedBy: 'step_limit',
      errors: ['model was forced to quit after 1 steps'],
      steps: 2, toolCalls: 2, toolErrors: 0, toolErrorKinds: zeroToolErrorKinds,
      repeatCalls: 1, answerPreview: null, lastToolError: null, trace: null,
    },
  ]);
});

test('budget exhaustion stops the arm and leaves the remaining items not-run', async () => {
  const budget = Object.assign(new Error('budget spent'), { code: API_SKILL_ERRORS.BUDGET });
  const client = fakeClient([{ calls: [], content: '42' }, budget, { calls: [], content: '42' }]);
  const report = await runBfclWebSearchArm({
    client, executor: fakeExecutor(), items: [item({ id: 'a' }), item({ id: 'b' }), item({ id: 'c' })],
  });
  assert.equal(report.status, 'budget-exhausted');
  assert.equal(report.budgetError, 'budget spent');
  assert.equal(report.attempted, 1);
  assert.equal(report.passed, 1);
  assert.equal(report.notRun, 2);
  assert.equal(report.accuracy, 1);
  assert.equal(report.coverage, 1 / 3);

  const first = await runBfclWebSearchArm({ client: fakeClient([budget]), executor: fakeExecutor(), items: [item()] });
  assert.equal(first.attempted, 0);
  assert.equal(first.accuracy, null);
  assert.equal(first.coverage, 0);
  assert.equal(first.notRun, 1);
});

test('transport failures fail the item without aborting the run', async () => {
  const client = fakeClient([new Error('boom'), { throws: 'not-an-error-object' }]);
  const report = await runBfclWebSearchArm({
    client, executor: fakeExecutor(), items: [item({ id: 'a' }), item({ id: 'b' })],
  });
  assert.equal(report.status, 'completed');
  assert.equal(report.failed, 2);
  assert.deepEqual(report.failures, [
    {
      id: 'a', errorType: 'tool_call:request_error', endedBy: 'request_error', errors: ['boom'],
      steps: 0, toolCalls: 0, toolErrors: 0, toolErrorKinds: zeroToolErrorKinds,
      repeatCalls: 0, answerPreview: null, lastToolError: null, trace: null,
    },
    {
      id: 'b', errorType: 'tool_call:request_error', endedBy: 'request_error', errors: ['not-an-error-object'],
      steps: 0, toolCalls: 0, toolErrors: 0, toolErrorKinds: zeroToolErrorKinds,
      repeatCalls: 0, answerPreview: null, lastToolError: null, trace: null,
    },
  ]);

  const budgetLike = Object.assign(new Error('other'), { code: 'E_OTHER' });
  const other = await runBfclWebSearchArm({ client: fakeClient([budgetLike]), executor: fakeExecutor(), items: [item()] });
  assert.equal(other.failures[0]!.errorType, 'tool_call:request_error');
});

test('a call without a name or arguments degrades to an empty call and an unavailable-tool result', async () => {
  const client = fakeClient([{ calls: [{}] }, { calls: [], content: '42' }]);
  const executor = fakeExecutor();
  const report = await runBfclWebSearchArm({ client, executor, items: [item()] });
  assert.equal(report.passed, 1);
  assert.deepEqual(executor.calls, ['()']);
  const tool = client.requests[1]!.messages.at(-1) as Record<string, unknown>;
  assert.deepEqual(tool, { role: 'tool', tool_call_id: 'call_1', content: resultString({ error: 'Tool  is not available' }) });
  const assistant = client.requests[1]!.messages[2] as Record<string, unknown>;
  assert.deepEqual(assistant.tool_calls, [
    { id: 'call_1', type: 'function', function: { name: '', arguments: '{}' } },
  ]);
});

test('a response without a call array or string content is scored as an empty answer', async () => {
  const client = fakeClient([{ calls: 'not-an-array', content: 7 }]);
  const report = await runBfclWebSearchArm({ client, executor: fakeExecutor(), items: [item()] });
  assert.equal(report.failed, 1);
  assert.equal(report.steps, 1);
  assert.deepEqual(report.failures, [
    {
      id: 'web_search_base_0', errorType: 'agentic:answer_not_found', endedBy: 'answer',
      errors: ['None of the expected answers were found in the model response.'],
      steps: 1, toolCalls: 0, toolErrors: 0, toolErrorKinds: zeroToolErrorKinds,
      repeatCalls: 0, answerPreview: '', lastToolError: null, trace: null,
    },
  ]);
  const assistant = client.requests[0]!.messages.length;
  assert.equal(assistant, 2);
});

test('assistant messages omit reasoning when the provider returns none', async () => {
  const client = fakeClient([{ calls: [{ name: 'fetch_url_content', arguments: { url: 'https://x.test' } }] }, { content: '42' }]);
  const report = await runBfclWebSearchArm({ client, executor: fakeExecutor([resultString({ content: 'c' })]), items: [item()] });
  assert.equal(report.passed, 1);
  const second = client.requests[1]!;
  const firstAssistant = second.messages[2] as Record<string, unknown>;
  assert.equal(firstAssistant.role, 'assistant');
  assert.equal('reasoning_content' in firstAssistant, false);
  assert.equal((second.messages[3] as Record<string, unknown>).role, 'tool');
});

test('classifyToolError buckets every BFCL tool error shape', () => {
  assert.equal(classifyToolError('Tool search_engine_query is not available'), 'unavailable_tool');
  assert.equal(classifyToolError('invalid search_engine_query arguments'), 'invalid_arguments');
  assert.equal(classifyToolError('Invalid URL or mode in fetch_url_content'), 'invalid_arguments');
  assert.equal(classifyToolError('An error occurred while fetching https://x.test: HTTP status 403'), 'http_status');
  assert.equal(classifyToolError('An error occurred while fetching https://x.test: socket closed'), 'fetch_error');
  assert.equal(classifyToolError('search backend quota exceeded'), 'other');
  assert.equal(classifyToolError('Tool x is not available now'), 'other');
});

test('tool errors are classified and counted per item and across the arm', async () => {
  const call = { calls: [{ name: 'search_engine_query', arguments: { keywords: 'x' } }] };
  const client = fakeClient([
    {
      calls: [
        { id: 'c1', name: 'search_engine_query', arguments: { keywords: 'a' } },
        { id: 'c2', name: 'fetch_url_content', arguments: { url: 'https://x.test' } },
      ],
    },
    { calls: [{ name: 'search_engine_query', arguments: { keywords: 'b' } }] },
    { content: '42' },
  ]);
  const executor = {
    calls: [] as string[],
    async handle(callString: string): Promise<string | null> {
      this.calls.push(callString);
      if (this.calls.length === 1) return resultString({ error: 'An error occurred while fetching https://x.test: HTTP status 403' });
      if (this.calls.length === 2) return null;
      return resultString({ error: 'Invalid URL or mode in fetch_url_content' });
    },
    stats() {
      return { errors: 3 };
    },
  };
  const report = await runBfclWebSearchArm({ client, executor, items: [item()] });
  assert.equal(report.passed, 1);
  assert.equal(report.steps, 3);
  assert.equal(report.toolCalls, 3);
  assert.equal(report.toolErrors, 3);
  assert.deepEqual(report.toolErrorKinds, { ...zeroToolErrorKinds, http_status: 1, unavailable_tool: 1, invalid_arguments: 1 });
  assert.deepEqual(report.executor, { errors: 3 });

  const failedClient = fakeClient([call, { content: '41' }]);
  const failedExecutor = {
    async handle(): Promise<string | null> {
      return resultString({ error: 'An error occurred while fetching https://y.test: socket closed' });
    },
    stats() {
      return { errors: 1 };
    },
  };
  const failed = await runBfclWebSearchArm({ client: failedClient, executor: failedExecutor, items: [item()] });
  assert.equal(failed.failed, 1);
  assert.equal(failed.toolErrors, 1);
  assert.deepEqual(failed.toolErrorKinds, { ...zeroToolErrorKinds, fetch_error: 1 });
  assert.deepEqual(failed.failures[0], {
    id: 'web_search_base_0',
    errorType: 'agentic:answer_not_found',
    endedBy: 'answer',
    errors: ['None of the expected answers were found in the model response.'],
    steps: 2,
    toolCalls: 1,
    toolErrors: 1,
    toolErrorKinds: { ...zeroToolErrorKinds, fetch_error: 1 },
    repeatCalls: 0,
    answerPreview: '41',
    lastToolError: 'An error occurred while fetching https://y.test: socket closed',
    trace: null,
  });
});

test('non-error tool payloads and malformed objects are not counted as tool errors', async () => {
  const shapes = [
    resultString({ content: 'page' }),
    '{"status": 200}',
    '{"error": 5}',
    '{not json',
    'plain text result',
    '[{"error": "in array"}]',
  ];
  for (const shape of shapes) {
    const client = fakeClient([
      { calls: [{ name: 'fetch_url_content', arguments: { url: 'https://x.test' } }] },
      { content: '42' },
    ]);
    const executor = fakeExecutor([shape]);
    const report = await runBfclWebSearchArm({ client, executor, items: [item()] });
    assert.equal(report.toolErrors, 0, shape);
    assert.deepEqual(report.toolErrorKinds, zeroToolErrorKinds, shape);
    assert.equal(report.passed, 1, shape);
  }
});

test('failure digests truncate long answers and tool errors to 200 characters', async () => {
  const longError = `An error occurred while fetching https://x.test: ${'e'.repeat(300)}`;
  const longAnswer = 'a'.repeat(250);
  const client = fakeClient([
    { calls: [{ name: 'fetch_url_content', arguments: { url: 'https://x.test' } }] },
    { content: longAnswer },
  ]);
  const executor = fakeExecutor([resultString({ error: longError })]);
  const report = await runBfclWebSearchArm({ client, executor, items: [item()] });
  assert.equal(report.failed, 1);
  const entry = report.failures[0]!;
  assert.equal(entry.answerPreview, `${'a'.repeat(200)}…`);
  assert.equal(entry.lastToolError, `${longError.slice(0, 200)}…`);
  assert.equal(entry.toolErrors, 1);
  assert.equal(entry.toolErrorKinds.fetch_error, 1);
  assert.equal(BFCL_WEB_SEARCH_TOOL_ERROR_KINDS.length, 5);
});

test('fetchDiscipline inserts the guidance system message after the response-format prompt', () => {
  const base = {
    rows: [row('web_search_0', 'When was X founded?')],
    answers: [answer('web_search_0')],
    functions: FUNCTIONS,
    category: 'web_search_base',
  };
  const off = buildBfclWebSearchItems(base)[0]!;
  assert.equal(off.question.length, 2);
  assert.equal(off.question[0]!.role, 'system');
  assert.equal(off.question[0]!.content, BFCL_AGENTIC_RESPONSE_FORMAT_PROMPT);
  assert.equal(off.question[1]!.role, 'user');

  const on = buildBfclWebSearchItems({ ...base, fetchDiscipline: true })[0]!;
  assert.equal(on.question.length, 3);
  assert.deepEqual(on.question[0], { role: 'system', content: BFCL_AGENTIC_RESPONSE_FORMAT_PROMPT });
  assert.deepEqual(on.question[1], { role: 'system', content: BFCL_WEB_SEARCH_FETCH_DISCIPLINE_PROMPT });
  assert.deepEqual(on.question[2], { role: 'user', content: 'When was X founded?' });
  assert.ok(BFCL_WEB_SEARCH_FETCH_DISCIPLINE_PROMPT.includes('HTTP 403'));
  assert.equal(buildBfclWebSearchItems({ ...base, fetchDiscipline: false })[0]!.question.length, 2);
});

test('repeatCalls counts identical tool calls within one item and reports them on failures', async () => {
  const fetch = { name: 'fetch_url_content', arguments: { url: 'https://w.test' } };
  const search = { name: 'search_engine_query', arguments: { keywords: 'x' } };
  const client = fakeClient([
    { calls: [fetch, fetch, search] },
    { calls: [{ name: 'fetch_url_content', arguments: { url: 'https://w.test', mode: 'markdown' } }] },
    { content: 'wrong' },
  ]);
  const executor = fakeExecutor([resultString({ error: 'An error occurred while fetching https://w.test: HTTP status 429' })]);
  const report = await runBfclWebSearchArm({ client, executor, items: [item()] });
  assert.equal(report.failed, 1);
  const entry = report.failures[0]!;
  assert.equal(entry.repeatCalls, 1);
  assert.equal(entry.toolCalls, 4);
  assert.equal(entry.trace, null);

  const passing = await runBfclWebSearchArm({
    client: fakeClient([{ calls: [fetch, fetch] }, { content: '42' }]),
    executor: fakeExecutor([resultString({ content: 'p' })]),
    items: [item()],
  });
  assert.equal(passing.passed, 1);
  assert.deepEqual(passing.failures, []);
});

test('traceFailures records ordered tool calls with step numbers and truncated arguments', async () => {
  const longUrl = `https://w.test/${'a'.repeat(200)}`;
  const client = fakeClient([
    { calls: [{ name: 'search_engine_query', arguments: { keywords: 'k' } }] },
    {
      calls: [
        { name: 'fetch_url_content', arguments: { url: longUrl } },
        { name: 'fetch_url_content', arguments: { url: 'https://e.test' } },
      ],
    },
    { content: 'wrong' },
  ]);
  const report = await runBfclWebSearchArm({
    client, executor: fakeExecutor([resultString({ content: 'r' })]), items: [item()], traceFailures: true,
  });
  assert.equal(report.traceFailures, true);
  const trace = report.failures[0]!.trace!;
  assert.equal(trace.length, 3);
  assert.deepEqual(trace[0], { step: 1, tool: 'search_engine_query', args: '{"keywords":"k"}' });
  assert.equal(trace[1]!.step, 2);
  assert.equal(trace[1]!.tool, 'fetch_url_content');
  assert.equal(trace[1]!.args.length, 121);
  assert.ok(trace[1]!.args.endsWith('…'));
  assert.deepEqual(trace[2], { step: 2, tool: 'fetch_url_content', args: '{"url":"https://e.test"}' });
  assert.equal(report.failures[0]!.repeatCalls, 0);

  const defaulted = await runBfclWebSearchArm({ client: fakeClient([{ content: 'wrong' }]), executor: fakeExecutor(), items: [item()] });
  assert.equal(defaulted.traceFailures, false);
  assert.equal(defaulted.failures[0]!.trace, null);
});

test('traceFailures still reports when the step limit ends the item and caps entries at 64', async () => {
  const calls = Array.from({ length: 70 }, (_, index) => ({ name: 'search_engine_query', arguments: { keywords: `q${index}` } }));
  const client = fakeClient([{ calls }, { calls }, { content: '42' }]);
  const report = await runBfclWebSearchArm({
    client, executor: fakeExecutor([resultString({ content: 'r' })]), items: [item()], maxSteps: 1, traceFailures: true,
  });
  assert.equal(report.failures[0]!.errorType, 'agentic:step_limit');
  const trace = report.failures[0]!.trace!;
  assert.equal(trace.length, 64);
  assert.equal(trace[63]!.args, '{"keywords":"q63"}');
  assert.equal(report.failures[0]!.repeatCalls, 70);

  const requestFailure = await runBfclWebSearchArm({
    client: fakeClient([new Error('boom')]), executor: fakeExecutor(), items: [item()], traceFailures: true,
  });
  assert.equal(requestFailure.failures[0]!.trace, null);
});

test('finalizeNudge inserts one user reminder two tool rounds before the step limit', async () => {
  const call = { calls: [{ name: 'search_engine_query', arguments: { keywords: 'x' } }] };
  const client = fakeClient([call, call, call, call]);
  const report = await runBfclWebSearchArm({
    client, executor: fakeExecutor([resultString({ content: 'r' })]), items: [item()], maxSteps: 3, finalizeNudge: true,
  });
  assert.equal(report.finalizeNudge, true);
  assert.equal(report.failures[0]!.errorType, 'agentic:step_limit');
  assert.equal(client.requests.length, 4);
  const nudge = { role: 'user', content: BFCL_WEB_SEARCH_FINALIZE_NUDGE_PROMPT };
  const nudgeCount = (messages: Array<Record<string, unknown>>) =>
    messages.filter((m) => m.content === BFCL_WEB_SEARCH_FINALIZE_NUDGE_PROMPT).length;
  assert.deepEqual(client.requests[1]!.messages.at(-1), nudge);
  assert.equal(nudgeCount(client.requests[0]!.messages), 0);
  for (const request of client.requests.slice(1)) assert.equal(nudgeCount(request.messages), 1);
  assert.ok(BFCL_WEB_SEARCH_FINALIZE_NUDGE_PROMPT.includes('2 tool rounds left'));

  const off = fakeClient([call, call, call, call]);
  const offReport = await runBfclWebSearchArm({
    client: off, executor: fakeExecutor([resultString({ content: 'r' })]), items: [item()], maxSteps: 3,
  });
  assert.equal(offReport.finalizeNudge, false);
  assert.ok(off.requests[1]!.messages.every((m) => m.content !== BFCL_WEB_SEARCH_FINALIZE_NUDGE_PROMPT));
});

test('finalizeNudge lets an item that answers after the reminder pass and never fires below three steps', async () => {
  const call = { calls: [{ name: 'search_engine_query', arguments: { keywords: 'x' } }] };
  const client = fakeClient([call, call, { content: '42' }]);
  const report = await runBfclWebSearchArm({
    client, executor: fakeExecutor([resultString({ content: 'r' })]), items: [item()], maxSteps: 3, finalizeNudge: true,
  });
  assert.equal(report.passed, 1);
  assert.equal(report.steps, 3);
  assert.deepEqual(client.requests[1]!.messages.at(-1), { role: 'user', content: BFCL_WEB_SEARCH_FINALIZE_NUDGE_PROMPT });

  const short = fakeClient([call, { content: '42' }]);
  const shortReport = await runBfclWebSearchArm({
    client: short, executor: fakeExecutor([resultString({ content: 'r' })]), items: [item()], maxSteps: 2, finalizeNudge: true,
  });
  assert.equal(shortReport.passed, 1);
  assert.equal(short.requests[1]!.messages.length, 4);
});

test('BFCL web_search ports satisfy the agent contract and refuse command execution', async () => {
  const ports = createBfclWebSearchPorts('bfcl-1');
  assert.deepEqual(await ports.workflow.start(), { runId: 'bfcl-1', position: 0, digest: 'GENESIS' });
  assert.deepEqual(await ports.workflow.inspect(), { runId: 'bfcl-1', state: 'running' });
  await assert.rejects(ports.sandbox.run(), /not part of the BFCL web_search protocol/);
});


test('budgetFinalize sends one tool-free final request at the step limit', async () => {
  const call = { calls: [{ name: 'fetch_url_content', arguments: { url: 'https://x.test' } }] };
  const client = fakeClient([call, { calls: [], content: "{'answer': '42', 'context': 'c'}" }]);
  const report = await runBfclWebSearchArm({
    client, executor: fakeExecutor([resultString({ content: 'c' })]), items: [item()],
    maxSteps: 1, budgetFinalize: true,
  });
  assert.equal(report.passed, 1);
  assert.equal(report.finalized, 1);
  assert.equal(report.finalizeRefused, 0);
  assert.equal(report.budgetFinalize, true);
  assert.equal(report.firstStepRequired, false);
  assert.equal(client.requests.length, 2);
  assert.deepEqual(client.requests[1]!.tools, []);
  const last = client.requests[1]!.messages.at(-1) as Record<string, unknown>;
  assert.equal(last.role, 'user');
  assert.match(String(last.content), /No tool rounds remain/);
});

test('budgetFinalize records a refusal when the final request has no content', async () => {
  const call = { calls: [{ name: 'fetch_url_content', arguments: { url: 'https://x.test' } }] };
  const client = fakeClient([call, { calls: [], content: '   ' }]);
  const report = await runBfclWebSearchArm({
    client, executor: fakeExecutor([resultString({ content: 'c' })]), items: [item()],
    maxSteps: 1, budgetFinalize: true,
  });
  assert.equal(report.failed, 1);
  assert.equal(report.finalizeRefused, 1);
  assert.deepEqual(report.failures[0], {
    id: 'web_search_base_0',
    errorType: 'agentic:finalize_refused',
    endedBy: 'finalize_refused',
    errors: ['budget finalization returned no final answer'],
    steps: 2,
    toolCalls: 1,
    toolErrors: 0,
    toolErrorKinds: zeroToolErrorKinds,
    repeatCalls: 0,
    answerPreview: null,
    lastToolError: null,
    trace: null,
  });
});

test('firstStepRequired forces a tool call on the first request only', async () => {
  const client = fakeClient([
    { calls: [{ name: 'fetch_url_content', arguments: { url: 'https://x.test' } }] },
    { calls: [], content: '42' },
  ]);
  const report = await runBfclWebSearchArm({
    client, executor: fakeExecutor([resultString({ content: 'c' })]), items: [item()],
    firstStepRequired: true,
  });
  assert.equal(report.passed, 1);
  assert.equal(report.firstStepRequired, true);
  assert.equal(client.requests[0]!.toolChoice, 'required');
  assert.equal('toolChoice' in client.requests[1]!, false);
});

test('budgetFinalize and firstStepRequired reject non-boolean options', async () => {
  for (const value of ['true', 1, null]) {
    await assert.rejects(
      runBfclWebSearchArm({ client: fakeClient([]), executor: fakeExecutor(), items: [item()], budgetFinalize: value }),
      /budgetFinalize must be a boolean/,
    );
    await assert.rejects(
      runBfclWebSearchArm({ client: fakeClient([]), executor: fakeExecutor(), items: [item()], firstStepRequired: value }),
      /firstStepRequired must be a boolean/,
    );
  }
});


test('groundedFinalize validates its boolean option and composes the finalization message', async () => {
  for (const value of ['true', 1, null]) {
    await assert.rejects(
      runBfclWebSearchArm({
        client: fakeClient([]), executor: fakeExecutor(), items: [item()], groundedFinalize: value,
      }),
      /groundedFinalize must be a boolean/,
    );
  }
  const empty = buildBfclGroundedFinalizeMessage('', null);
  assert.ok(empty.startsWith(BFCL_WEB_SEARCH_GROUNDED_FINALIZE_PROMPT));
  assert.ok(empty.includes('EVIDENCE LEDGER\n(no evidence was collected)'));
  assert.ok(empty.includes('DRAFT ANSWER\n(no draft answer yet)'));
  const withDraft = buildBfclGroundedFinalizeMessage('[1] excerpt', "  {'answer': 'x'}  ");
  assert.ok(withDraft.includes('EVIDENCE LEDGER\n[1] excerpt'));
  assert.ok(withDraft.includes("DRAFT ANSWER\n{'answer': 'x'}"));
  const report = await runBfclWebSearchArm({
    client: fakeClient([{ calls: [], content: '42' }]), executor: fakeExecutor(), items: [item()],
  });
  assert.equal(report.groundedFinalize, false);
  assert.equal(report.verified, 0);
});

test('groundedFinalize verifies the draft against the evidence ledger and scores the verified answer', async () => {
  const client = fakeClient([
    { content: null, calls: [{ id: 'c1', name: 'search_engine_query', arguments: { keywords: 'answer' } }] },
    { content: "{'answer': 'wrong', 'context': 'draft'}" },
    { content: "{'answer': 'Zhang Yiming', 'context': 'from ledger'}" },
  ]);
  const executor = fakeExecutor([
    resultString([{ title: 'Ans', href: 'https://a.test', body: 'Zhang Yiming leads' }]),
  ]);
  const report = await runBfclWebSearchArm({
    client, executor, items: [item({ groundTruth: ['Zhang Yiming'] })], groundedFinalize: true,
  });
  assert.equal(report.passed, 1);
  assert.equal(report.failed, 0);
  assert.equal(report.groundedFinalize, true);
  assert.equal(report.verified, 1);
  assert.equal(client.requests.length, 3);
  assert.deepEqual(client.requests[2]!.tools, []);
  const verify = client.requests[2]!.messages.at(-1) as Record<string, unknown>;
  assert.equal(verify.role, 'user');
  assert.match(String(verify.content), /EVIDENCE LEDGER\n\[1\] Ans — https:\/\/a\.test — Zhang Yiming leads/);
  assert.match(String(verify.content), /DRAFT ANSWER\n\{'answer': 'wrong'/);
});

test('groundedFinalize keeps the draft when the verification request returns no content', async () => {
  const client = fakeClient([
    { content: null, calls: [{ id: 'c1', name: 'fetch_url_content', arguments: { url: 'https://x.test' } }] },
    { content: "{'answer': '42', 'context': 'c'}" },
    { content: '   ' },
  ]);
  const report = await runBfclWebSearchArm({
    client, executor: fakeExecutor([resultString({ content: 'page' })]), items: [item()],
    groundedFinalize: true,
  });
  assert.equal(report.passed, 1);
  assert.equal(report.verified, 1);
  assert.equal(client.requests.length, 3);
});

test('groundedFinalize replaces the budget finalize guidance with the evidence ledger message', async () => {
  const call = { calls: [{ name: 'fetch_url_content', arguments: { url: 'https://x.test' } }] };
  const client = fakeClient([call, { calls: [], content: "{'answer': '42', 'context': 'c'}" }]);
  const report = await runBfclWebSearchArm({
    client, executor: fakeExecutor([resultString({ content: 'page about 42' })]), items: [item()],
    maxSteps: 1, budgetFinalize: true, groundedFinalize: true,
  });
  assert.equal(report.passed, 1);
  assert.equal(report.finalized, 1);
  assert.equal(report.verified, 1);
  assert.equal(client.requests.length, 2);
  const last = client.requests[1]!.messages.at(-1) as Record<string, unknown>;
  assert.match(String(last.content), /EVIDENCE LEDGER\n\[1\] https:\/\/x\.test — page about 42/);
  assert.match(String(last.content), /\(no draft answer yet\)/);
});
