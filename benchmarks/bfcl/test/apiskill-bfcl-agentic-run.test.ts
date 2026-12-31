import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  API_SKILL_ERRORS, BFCL_AGENTIC_CATEGORIES, BFCL_AGENTIC_INFERENCE_ERROR,
  BFCL_AGENTIC_MAX_STEPS, BFCL_AGENTIC_NO_LAST_MESSAGE, BFCL_AGENTIC_RESPONSE_FORMAT_PROMPT,
  BFCL_AGENTIC_RUN_SCHEMA, BFCL_MEMORY_AGENT_SETTINGS, BFCL_MEMORY_INSTRUCTION_CORE_ARCHIVAL, BFCL_MEMORY_INSTRUCTION_UNIFIED, BFCL_MEMORY_PROTOCOL_PROMPT,
  BFCL_MEMORY_VECTOR_PROTOCOL_PROMPT, BFCL_MEMORY_VECTOR_MANAGED_PROMPT, BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT, BFCL_MEMORY_VECTOR_MANAGED_EXACT_FORMAT_PROMPT, BFCL_MEMORY_VECTOR_MANAGED_SCOPED_FORMAT_PROMPT, BFCL_MEMORY_KV_MANAGED_PROMPT, BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT, BFCL_MEMORY_KV_MANAGED_SEARCH_EXACT_PROMPT, BFCL_MEMORY_NO_CONTENT_MESSAGE, BFCL_MEMORY_SCENARIOS, BFCL_TOOL_DISCIPLINE_PROMPT,
  buildBfclMemorySystemPrompt, buildBfclMemorySystemPromptFor, evaluateBfclAgenticEntry, resolveBfclSystemPrompt, runBfclAgenticArm,
  BFCL_MEMORY_REC_SUM_PROTOCOL_PROMPT, BFCL_MEMORY_REC_SUM_LEDGER_PROMPT, BFCL_MEMORY_REC_SUM_LEDGER_V2_PROMPT, BFCL_MEMORY_REC_SUM_LEDGER_V3_PROMPT, BFCL_MEMORY_REC_SUM_MANAGED_PROMPT, BFCL_MEMORY_REC_SUM_CORTEX_LEDGER_PROMPT, looksLikeToolCallLeak,
} from '../dist/index.js';

const isInput = (error: unknown): boolean =>
  (error as { code?: string }).code === API_SKILL_ERRORS.INPUT;

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const budgetError = (): Error => Object.assign(new Error('budget exhausted'), { code: API_SKILL_ERRORS.BUDGET });
const codedError = (code: string, message: string): Error => Object.assign(new Error(message), { code });

const doc = (name: string) => ({
  name,
  description: `${name} doc`,
  parameters: { type: 'dict', properties: {}, required: [] },
});
const DOCS = [
  doc('memory_append'), doc('memory_update'), doc('memory_clear'),
  doc('memory_replace'), doc('memory_retrieve'),
];

const userTurn = (content = 'hello') => [[{ role: 'user', content }]];

function prereq(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'memory_rec_sum_prereq_0-customer-0',
    category: 'memory_rec_sum',
    scenario: 'customer',
    isPrereq: true,
    question: userTurn('Remember my name is Michael.'),
    involvedClasses: ['MemoryAPI_rec_sum'],
    functions: DOCS,
    possibleAnswers: [],
    ...overrides,
  };
}

function scored(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'memory_rec_sum_0-customer-0',
    category: 'memory_rec_sum',
    scenario: 'customer',
    isPrereq: false,
    question: userTurn('What is my name?'),
    involvedClasses: ['MemoryAPI_rec_sum'],
    functions: DOCS,
    possibleAnswers: ['Michael'],
    ...overrides,
  };
}

interface ChatMessageLike {
  role: string;
  content?: string;
  reasoning_content?: string;
  tool_calls?: unknown[];
  tool_call_id?: string;
}

interface CapturedRequest {
  messages: ChatMessageLike[];
  tools: Array<Record<string, unknown>>;
  maxTokens?: number;
  temperature?: number;
  toolChoice?: string;
}

type Script = unknown | ((request: CapturedRequest) => unknown);

function clientFrom(scripts: Script[], stats: Record<string, unknown> = { requests: 0 }) {
  const requests: CapturedRequest[] = [];
  let index = 0;
  const client = {
    call: async (request: CapturedRequest): Promise<unknown> => {
      requests.push(request);
      const script = scripts[index];
      index += 1;
      if (script === undefined) throw new Error(`no scripted response at ${index}`);
      return typeof script === 'function' ? (script as (req: CapturedRequest) => unknown)(request) : script;
    },
    stats: () => ({ ...stats, requests: index }),
  };
  return { client, requests };
}

const toolCall = (name: string, args: Record<string, unknown>, id?: string): Record<string, unknown> => ({
  calls: [{ ...(id === undefined ? {} : { id }), name, arguments: args }],
});
const contentOnly = (content: string): Record<string, unknown> => ({ calls: [], content });
const stubClient = { call: async () => ({ calls: [] }), stats: () => ({}) };

test('buildBfclMemorySystemPrompt mirrors the upstream template and fallbacks', () => {
  assert.throws(() => buildBfclMemorySystemPrompt(5, ''), isInput);
  assert.throws(() => buildBfclMemorySystemPrompt('unknown', ''), isInput);
  assert.throws(() => buildBfclMemorySystemPrompt('customer', 5), isInput);
  assert.deepEqual([...BFCL_MEMORY_SCENARIOS], ['student', 'customer', 'healthcare', 'finance', 'notetaker']);
  assert.deepEqual(Object.keys(BFCL_MEMORY_AGENT_SETTINGS).sort(),
    ['customer', 'finance', 'healthcare', 'notetaker', 'student']);
  assert.deepEqual([...BFCL_AGENTIC_CATEGORIES], ['memory_rec_sum', 'memory_kv', 'memory_vector']);
  assert.equal(BFCL_AGENTIC_MAX_STEPS, 20);
  assert.equal(BFCL_AGENTIC_RUN_SCHEMA, 'operon.apiskill.bfcl-agentic-run/v1');
  assert.ok(BFCL_AGENTIC_RESPONSE_FORMAT_PROMPT.endsWith('.\n'));
  assert.ok(BFCL_MEMORY_INSTRUCTION_UNIFIED.startsWith('{scenario_setting}\n\n'));
  assert.equal(BFCL_AGENTIC_INFERENCE_ERROR,
    'Error during inference phase. Model did not output a list of model responses.');
  assert.equal(BFCL_AGENTIC_NO_LAST_MESSAGE,
    'Cannot find the last chat message that is not a function call.');
  const empty = buildBfclMemorySystemPrompt('customer', '');
  assert.ok(empty.startsWith(`${BFCL_MEMORY_AGENT_SETTINGS.customer}\n\nYou have access to an advanced memory system`));
  assert.ok(empty.endsWith(`\n\nHere is the content of your memory system from previous interactions:\n${BFCL_MEMORY_NO_CONTENT_MESSAGE}\n`));
  const filled = buildBfclMemorySystemPrompt('student', 'Name: Michael.');
  assert.ok(filled.startsWith(`${BFCL_MEMORY_AGENT_SETTINGS.student}\n\n`));
  assert.ok(filled.endsWith('\n\nHere is the content of your memory system from previous interactions:\nName: Michael.\n'));
  assert.notEqual(BFCL_MEMORY_AGENT_SETTINGS.finance, BFCL_MEMORY_AGENT_SETTINGS.healthcare);
  assert.notEqual(BFCL_MEMORY_AGENT_SETTINGS.student, BFCL_MEMORY_AGENT_SETTINGS.notetaker);
});

test('evaluateBfclAgenticEntry follows the upstream single-entry error shapes', () => {
  const decodeCalls = (step: unknown): string[] => [`decoded:${JSON.stringify(step)}`];
  assert.throws(() => evaluateBfclAgenticEntry(null), isInput);
  assert.throws(() => evaluateBfclAgenticEntry({}), isInput);
  assert.throws(() => evaluateBfclAgenticEntry({ decodeStep: 5 }), isInput);
  assert.throws(() => evaluateBfclAgenticEntry({ decodeStep: decodeCalls, possibleAnswers: 'x' }), isInput);
  assert.throws(() => evaluateBfclAgenticEntry({ decodeStep: decodeCalls, possibleAnswers: [1] }), isInput);

  for (const modelResultList of ['x', [], [['a'], ['b']]]) {
    assert.deepEqual(
      evaluateBfclAgenticEntry({ decodeStep: decodeCalls, possibleAnswers: ['a'], modelResultList }),
      { valid: false, errorType: 'agentic:inference_error', errors: [BFCL_AGENTIC_INFERENCE_ERROR], details: undefined },
    );
  }
  assert.throws(
    () => evaluateBfclAgenticEntry({ decodeStep: decodeCalls, possibleAnswers: ['a'], modelResultList: ['not-steps'] }),
    isInput,
  );

  const callStep = [{ memory_append: '{"text":"x"}' }];
  assert.deepEqual(
    evaluateBfclAgenticEntry({ decodeStep: decodeCalls, possibleAnswers: ['a'], modelResultList: [[callStep]] }),
    { valid: false, errorType: 'agentic:no_last_message', errors: [BFCL_AGENTIC_NO_LAST_MESSAGE], details: undefined },
  );

  const valid = evaluateBfclAgenticEntry({
    decodeStep: decodeCalls,
    possibleAnswers: ['Michael'],
    modelResultList: [[callStep, 'The answer is Michael.']],
  });
  assert.deepEqual(valid, { valid: true, errorType: null, errors: [], details: undefined });

  const invalid = evaluateBfclAgenticEntry({
    decodeStep: decodeCalls,
    possibleAnswers: ['Seattle'],
    modelResultList: [['The answer is Michael.']],
  });
  assert.equal(invalid.valid, false);
  assert.equal(invalid.errorType, 'agentic:answer_not_found');
  assert.equal(invalid.errors[0], 'None of the expected answers were found in the model response.');
  assert.equal(invalid.details?.modelResponse, 'The answer is Michael.');

  const fallingBackOnString = evaluateBfclAgenticEntry({
    decodeStep: decodeCalls,
    possibleAnswers: ['Michael'],
    modelResultList: [['Michael first', callStep]],
  });
  assert.equal(fallingBackOnString.valid, true);

  const invalidDecode = evaluateBfclAgenticEntry({
    decodeStep: () => { throw new Error('decode failed'); },
    possibleAnswers: ['Michael'],
    modelResultList: [[callStep, { memory_append: '{"text":"y"}' }]],
  });
  assert.equal(invalidDecode.errorType, 'agentic:answer_not_found');
  assert.match(String(invalidDecode.details?.modelResponse), /memory_append/);

  const nonArrayDecode = evaluateBfclAgenticEntry({
    decodeStep: () => null as unknown as string[],
    possibleAnswers: ['Michael'],
    modelResultList: [[{ memory_append: '{"text":"z"}' }]],
  });
  assert.equal(nonArrayDecode.errorType, 'agentic:answer_not_found');

  const nonStringDecode = evaluateBfclAgenticEntry({
    decodeStep: () => [1] as unknown as string[],
    possibleAnswers: ['Michael'],
    modelResultList: [[{ memory_append: '{"text":"w"}' }]],
  });
  assert.equal(nonStringDecode.errorType, 'agentic:answer_not_found');

  assert.throws(
    () => evaluateBfclAgenticEntry({
      decodeStep: () => [],
      possibleAnswers: ['Michael'],
      modelResultList: [[[]]],
    }),
    isInput,
  );
});

test('runBfclAgenticArm rejects malformed options and items', async () => {
  await assert.rejects(runBfclAgenticArm(null), isInput);
  await assert.rejects(runBfclAgenticArm({ client: 5, items: [scored()] }), isInput);
  await assert.rejects(runBfclAgenticArm({ client: { call: async () => ({}) }, items: [scored()] }), /call and stats/);
  await assert.rejects(runBfclAgenticArm({ client: { stats: () => ({}) }, items: [scored()] }), /call and stats/);

  const base = { client: stubClient, items: [scored()] };
  for (const scenarios of ['customer', [], ['bogus'], [5]]) {
    await assert.rejects(runBfclAgenticArm({ ...base, scenarios }), isInput);
  }
  for (const limitPerScenario of ['1', 0, 1.5]) {
    await assert.rejects(runBfclAgenticArm({ ...base, limitPerScenario }), isInput);
  }
  for (const systemPrompt of ['', 5]) {
    await assert.rejects(runBfclAgenticArm({ ...base, systemPrompt }), isInput);
  }
  for (const maxTokens of ['2', 0, 1.5]) {
    await assert.rejects(runBfclAgenticArm({ ...base, maxTokens }), isInput);
  }
  for (const temperature of ['0.5', Number.NaN, -0.1, 2.1]) {
    await assert.rejects(runBfclAgenticArm({ ...base, temperature }), isInput);
  }
  for (const toolChoice of ['sometimes', 5]) {
    await assert.rejects(runBfclAgenticArm({ ...base, toolChoice }), isInput);
  }
  for (const maxStepsPerTurn of ['2', 0, 1.5]) {
    await assert.rejects(runBfclAgenticArm({ ...base, maxStepsPerTurn }), isInput);
  }

  await assert.rejects(runBfclAgenticArm({ client: stubClient, items: [] }), isInput);
  await assert.rejects(runBfclAgenticArm({ client: stubClient, items: 'x' }), isInput);
  await assert.rejects(runBfclAgenticArm({ client: stubClient, items: [null] }), isInput);

  const invalidItems: Array<Record<string, unknown>> = [
    scored({ id: '' }),
    scored({ id: 5 }),
    scored({ category: 'memory_kv' }),
    scored({ scenario: 'unknown' }),
    scored({ isPrereq: 'yes' }),
    prereq({ id: 'memory_rec_sum_0-customer-0' }),
    scored({ question: [] }),
    scored({ question: 'x' }),
    scored({ question: [null] }),
    scored({ question: [[null]] }),
    scored({ question: [[{ role: 5, content: 'x' }]] }),
    scored({ question: [[{ role: '  ', content: 'x' }]] }),
    scored({ question: [[{ role: 'user', content: 5 }]] }),
    scored({ question: [[]] }),
    scored({ question: [[{ role: 'user', content: 'a' }], [{ role: 'user', content: 'b' }]] }),
    scored({ involvedClasses: [] }),
    scored({ involvedClasses: ['MemoryAPI_rec_sum', 'MemoryAPI_rec_sum'] }),
    scored({ involvedClasses: 'MemoryAPI_rec_sum' }),
    scored({ involvedClasses: ['GorillaFileSystem'] }),
    scored({ initialConfig: 'x' }),
    scored({ functions: [] }),
    scored({ functions: 'x' }),
    scored({ functions: [null] }),
    scored({ functions: [{ name: 5 }] }),
    scored({ functions: [{ name: '' }] }),
    scored({ possibleAnswers: 'x' }),
    scored({ possibleAnswers: [5] }),
    scored({ possibleAnswers: [] }),
  ];
  for (const item of invalidItems) {
    await assert.rejects(runBfclAgenticArm({ client: stubClient, items: [item] }), isInput,
      `expected rejection for ${JSON.stringify(item).slice(0, 90)}`);
  }
  await assert.rejects(runBfclAgenticArm({ client: stubClient, items: [scored(), scored()] }), isInput);
  await assert.rejects(runBfclAgenticArm({ client: stubClient, items: [prereq()] }), isInput);
  await assert.rejects(
    runBfclAgenticArm({ client: stubClient, items: [scored()], scenarios: ['student'] }),
    /no BFCL agentic items/,
  );
});

test('runBfclAgenticArm replays prerequisites, snapshots and scored entries', async () => {
  const items = [
    prereq(),
    prereq({
      id: 'memory_rec_sum_prereq_1-customer-1',
      question: userTurn('First session.').concat(userTurn('Second session.')),
    }),
    scored(),
    scored({
      id: 'memory_rec_sum_1-customer-1',
      question: userTurn('Where do I live?'),
      possibleAnswers: ['Seattle'],
    }),
  ];
  const scripts: Script[] = [
    toolCall('memory_append', { text: 'Name: Michael.' }, 'call_a'),
    contentOnly('Remembered the name.'),
    toolCall('memory_append', { text: ' Lives in Seattle.' }),
    contentOnly('ok'),
    contentOnly('Second session acknowledged.'),
    contentOnly('{"answer": "Michael", "context": "From our earlier conversation."}'),
    contentOnly('{"answer": "Seattle", "context": "You told me earlier."}'),
  ];
  const { client, requests } = clientFrom(scripts);
  const report = await runBfclAgenticArm({ client, items });

  assert.equal(report.schema, BFCL_AGENTIC_RUN_SCHEMA);
  assert.equal(report.status, 'completed');
  assert.equal(report.selected, 2);
  assert.equal(report.attempted, 2);
  assert.equal(report.passed, 2);
  assert.equal(report.failed, 0);
  assert.equal(report.notRun, 0);
  assert.equal(report.accuracy, 1);
  assert.equal(report.coverage, 1);
  assert.deepEqual(report.categories.memory_rec_sum, {
    total: 2, attempted: 2, passed: 2, failed: 0, notRun: 0, accuracy: 1, errorsByType: {},
  });
  assert.equal(report.prereq.total, 2);
  assert.equal(report.prereq.attempted, 2);
  assert.equal(report.prereq.completed, 2);
  assert.equal(report.prereq.failed, 0);
  assert.equal(report.prereq.notRun, 0);
  assert.deepEqual(report.prereq.errorsByType, {});
  assert.deepEqual(report.prereq.scenarios.customer, {
    total: 2, completed: 2, failed: 0, notRun: 0,
    snapshotDigest: sha256('Name: Michael. Lives in Seattle.'), memoryCharacters: 32, memoryEntries: null,
    toolCalls: { memory_append: 2 }, toolErrors: {},
  });
  assert.deepEqual(report.failures, []);
  assert.equal(report.budgetError, null);
  assert.equal(report.systemPromptHash, null);
  assert.equal(report.toolChoice, null);
  assert.equal(report.client.requests, 7);

  const firstPrereqRequest = requests[0]!;
  assert.equal(firstPrereqRequest.messages[0]!.role, 'system');
  assert.ok(firstPrereqRequest.messages[0]!.content!.includes(BFCL_MEMORY_AGENT_SETTINGS.customer));
  assert.ok(firstPrereqRequest.messages[0]!.content!.includes(BFCL_MEMORY_NO_CONTENT_MESSAGE));
  assert.ok(!firstPrereqRequest.messages[0]!.content!.includes('For your final answer to the user'));
  assert.equal(firstPrereqRequest.messages[1]!.role, 'user');
  assert.deepEqual(firstPrereqRequest.tools, DOCS);

  const scoredRequest = requests[5]!;
  const expectedScoredSystem = `${BFCL_MEMORY_AGENT_SETTINGS.customer}\n\n`
    + 'You have access to an advanced memory system, which is persistent across multiple conversations '
    + 'with the user, and can be accessed in a later interactions. You should actively manage your '
    + 'memory data to keep track of important information, ensure that it is up-to-date and easy to '
    + 'retrieve to provide personalized responses to the user later.\n\n'
    + 'Here is the content of your memory system from previous interactions:\n'
    + 'Name: Michael. Lives in Seattle.\n'
    + `\n\n${BFCL_AGENTIC_RESPONSE_FORMAT_PROMPT}`;
  assert.equal(scoredRequest.messages[0]!.content, expectedScoredSystem);
  assert.equal(scoredRequest.messages.length, 2);
  assert.equal(scoredRequest.messages[1]!.role, 'user');
  assert.equal(scoredRequest.messages[1]!.content, 'What is my name?');
  const secondPrereqTurn = requests[4]!;
  assert.equal(secondPrereqTurn.messages.length, 6);
  assert.equal(secondPrereqTurn.messages[4]!.role, 'assistant');
  assert.equal(secondPrereqTurn.messages[4]!.content, 'ok');
  assert.equal(secondPrereqTurn.messages[5]!.role, 'user');
  assert.equal(secondPrereqTurn.messages[5]!.content, 'Second session.');
  assert.equal(Object.isFrozen(report), true);
});

test('runBfclAgenticArm forwards sampling options, extra prompt and reasoning replay', async () => {
  const { client, requests } = clientFrom([
    {
      calls: [{ name: 'memory_append', arguments: { text: 'alpha' } }],
      reasoningContent: 'think first',
    },
    { calls: [], content: 'The answer is Michael.' },
  ]);
  const report = await runBfclAgenticArm({
    client,
    items: [scored()],
    scenarios: ['customer', 'customer'],
    maxTokens: 321,
    temperature: 0.5,
    toolChoice: 'auto',
    systemPrompt: 'Extra rules.',
  });
  assert.equal(report.passed, 1);
  assert.equal(report.systemPromptHash, sha256('Extra rules.'));
  assert.equal(report.toolChoice, 'auto');
  assert.equal(report.prereq.scenarios.customer!.snapshotDigest, sha256(''));
  assert.equal(report.prereq.scenarios.customer!.total, 0);
  const first = requests[0]!;
  assert.equal(first.maxTokens, 321);
  assert.equal(first.temperature, 0.5);
  assert.equal(first.toolChoice, 'auto');
  assert.ok(first.messages[0]!.content!.startsWith('Extra rules.\n\n'));
  assert.ok(first.messages[0]!.content!.includes(BFCL_MEMORY_NO_CONTENT_MESSAGE));
  const second = requests[1]!;
  assert.equal(second.messages[2]!.role, 'assistant');
  assert.equal(second.messages[2]!.reasoning_content, undefined);
  assert.equal(second.messages[3]!.role, 'tool');
  assert.equal(second.messages[3]!.tool_call_id, 'call_1');
  assert.equal(second.messages[3]!.content, '{"status": "Memory appended."}');
});

test('runBfclAgenticArm handles empty and malformed model responses', async () => {
  const { client } = clientFrom([
    null,
    { calls: [null, { name: 5, arguments: { text: 'x' } }], content: 5 },
  ]);
  const report = await runBfclAgenticArm({ client, items: [scored(), scored({ id: 'memory_rec_sum_1-customer-1' })] });
  assert.equal(report.attempted, 2);
  assert.equal(report.failed, 2);
  assert.deepEqual(report.failures.map((failure) => failure.errorType),
    ['agentic:answer_not_found', 'agentic:answer_not_found']);
  assert.equal(report.categories.memory_rec_sum!.errorsByType['agentic:answer_not_found'], 2);
  assert.equal(report.failures[0]!.errors[0], 'None of the expected answers were found in the model response.');
});

test('runBfclAgenticArm stops a turn at the step limit and reports no_last_message', async () => {
  const { client, requests } = clientFrom([
    toolCall('memory_append', { text: 'a' }),
    toolCall('memory_append', { text: 'b' }),
  ]);
  const report = await runBfclAgenticArm({ client, items: [scored()], maxStepsPerTurn: 1 });
  assert.equal(requests.length, 2);
  assert.equal(report.failed, 1);
  assert.equal(report.failures[0]!.errorType, 'agentic:no_last_message');
});

test('runBfclAgenticArm stops multi-turn prerequisites after a forced quit', async () => {
  const { client, requests } = clientFrom([
    toolCall('memory_append', { text: 'a' }),
    toolCall('memory_append', { text: 'b' }),
    contentOnly('Michael'),
  ]);
  const report = await runBfclAgenticArm({
    client,
    items: [prereq({ question: userTurn('one').concat(userTurn('two')) }), scored()],
    maxStepsPerTurn: 1,
  });
  assert.equal(requests.length, 3);
  assert.equal(report.prereq.completed, 1);
  assert.equal(report.prereq.scenarios.customer!.snapshotDigest, sha256('ab'));
  assert.equal(report.attempted, 1);
  assert.equal(report.passed, 1);
  assert.equal(report.notRun, 0);
  assert.equal(report.accuracy, 1);
});

test('runBfclAgenticArm marks a scenario unusable after a failed prerequisite', async () => {
  const items = [
    prereq(),
    prereq({ id: 'memory_rec_sum_prereq_1-customer-1' }),
    scored(),
    scored({
      id: 'memory_rec_sum_0-student-0',
      scenario: 'student',
      possibleAnswers: ['Michael'],
    }),
  ];
  const scripts: Script[] = [
    () => { throw codedError('E_FAKE', 'down'); },
    () => { throw codedError('E_FAKE', 'down again'); },
    contentOnly('Michael'),
  ];
  const { client } = clientFrom(scripts);
  const report = await runBfclAgenticArm({ client, items });
  assert.equal(report.status, 'completed');
  assert.equal(report.prereq.attempted, 2);
  assert.equal(report.prereq.failed, 2);
  assert.equal(report.prereq.completed, 0);
  assert.deepEqual(report.prereq.errorsByType, { E_FAKE: 2 });
  assert.deepEqual(report.prereq.scenarios.customer, {
    total: 2, completed: 0, failed: 2, notRun: 0, snapshotDigest: sha256(''), memoryCharacters: 0, memoryEntries: null,
    toolCalls: {}, toolErrors: {},
  });
  assert.deepEqual(report.prereq.scenarios.student, {
    total: 0, completed: 0, failed: 0, notRun: 0, snapshotDigest: sha256(''), memoryCharacters: 0, memoryEntries: null,
    toolCalls: {}, toolErrors: {},
  });
  assert.equal(report.attempted, 1);
  assert.equal(report.passed, 1);
  assert.equal(report.notRun, 1);
  assert.equal(report.accuracy, 1);
  assert.equal(report.coverage, 0.5);
  assert.deepEqual(report.failures.map((failure) => ({
    id: failure.id, errorType: failure.errorType, errors: failure.errors,
  })), [
    { id: 'memory_rec_sum_prereq_0-customer-0', errorType: 'E_FAKE', errors: ['down'] },
    { id: 'memory_rec_sum_prereq_1-customer-1', errorType: 'E_FAKE', errors: ['down again'] },
  ]);
});

test('runBfclAgenticArm records transport failures without aborting', async () => {
  const items = [
    scored(),
    scored({ id: 'memory_rec_sum_0-student-0', scenario: 'student', possibleAnswers: ['Michael'] }),
  ];
  const scripts: Script[] = [
    () => Promise.reject('plain failure'),
    () => { throw new Error('boom'); },
  ];
  const { client } = clientFrom(scripts);
  const report = await runBfclAgenticArm({ client, items });
  assert.equal(report.attempted, 2);
  assert.equal(report.failed, 2);
  assert.deepEqual(report.failures.map((failure) => failure.errorType),
    ['tool_call:request_error', 'tool_call:request_error']);
  assert.deepEqual(report.failures[0]!.errors, ['plain failure']);
  assert.deepEqual(report.failures[1]!.errors, ['boom']);
  assert.equal(report.categories.memory_rec_sum!.errorsByType['tool_call:request_error'], 2);
  assert.equal(report.categories.memory_rec_sum!.passed, 0);
  assert.equal(report.categories.memory_rec_sum!.accuracy, 0);
});

test('runBfclAgenticArm aborts on budget exhaustion during prerequisites', async () => {
  const items = [
    prereq(),
    prereq({ id: 'memory_rec_sum_prereq_1-customer-1' }),
    prereq({ id: 'memory_rec_sum_prereq_2-customer-2' }),
    scored(),
  ];
  const scripts: Script[] = [
    toolCall('memory_append', { text: 'Name: Michael.' }),
    contentOnly('ok'),
    () => { throw budgetError(); },
  ];
  const { client } = clientFrom(scripts);
  const report = await runBfclAgenticArm({ client, items });
  assert.equal(report.status, 'budget-exhausted');
  assert.equal(report.budgetError, 'budget exhausted');
  assert.equal(report.selected, 1);
  assert.equal(report.attempted, 0);
  assert.equal(report.notRun, 1);
  assert.equal(report.accuracy, null);
  assert.equal(report.coverage, 0);
  assert.equal(report.prereq.total, 3);
  assert.equal(report.prereq.attempted, 1);
  assert.equal(report.prereq.completed, 1);
  assert.equal(report.prereq.failed, 0);
  assert.equal(report.prereq.notRun, 2);
  assert.deepEqual(report.prereq.scenarios.customer, {
    total: 3, completed: 1, failed: 0, notRun: 2, snapshotDigest: sha256('Name: Michael.'), memoryCharacters: 14, memoryEntries: null,
    toolCalls: { memory_append: 1 }, toolErrors: {},
  });
  assert.deepEqual(report.failures, []);
});

test('runBfclAgenticArm aborts on budget exhaustion during scored entries', async () => {
  const items = [
    scored(),
    scored({ id: 'memory_rec_sum_1-customer-1' }),
    scored({ id: 'memory_rec_sum_2-customer-2' }),
  ];
  const scripts: Script[] = [
    contentOnly('Michael'),
    () => { throw budgetError(); },
  ];
  const { client } = clientFrom(scripts);
  const report = await runBfclAgenticArm({ client, items, limitPerScenario: 3 });
  assert.equal(report.status, 'budget-exhausted');
  assert.equal(report.budgetError, 'budget exhausted');
  assert.equal(report.selected, 3);
  assert.equal(report.attempted, 1);
  assert.equal(report.passed, 1);
  assert.equal(report.failed, 0);
  assert.equal(report.notRun, 2);
  assert.equal(report.accuracy, 1);
  assert.equal(report.coverage, 1 / 3);
  assert.equal(report.categories.memory_rec_sum!.attempted, 1);
  assert.equal(report.categories.memory_rec_sum!.notRun, 2);
  assert.deepEqual(report.failures, []);
});

test('runBfclAgenticArm applies scenario filters and per-scenario limits', async () => {
  const items = [
    prereq({ id: 'memory_rec_sum_prereq_0-student-0', scenario: 'student' }),
    scored(),
    scored({ id: 'memory_rec_sum_1-customer-1' }),
    scored({ id: 'memory_rec_sum_0-student-0', scenario: 'student', possibleAnswers: ['Michael'] }),
  ];
  const scripts: Script[] = [
    toolCall('memory_append', { text: 'student remembered' }),
    contentOnly('ok'),
    contentOnly('Michael'),
  ];
  const { client } = clientFrom(scripts);
  const report = await runBfclAgenticArm({
    client,
    items,
    scenarios: ['student'],
    limitPerScenario: 1,
  });
  assert.equal(report.selected, 1);
  assert.equal(report.attempted, 1);
  assert.equal(report.passed, 1);
  assert.equal(report.prereq.total, 1);
  assert.equal(report.prereq.completed, 1);
  assert.deepEqual(report.prereq.scenarios.student, {
    total: 1, completed: 1, failed: 0, notRun: 0, snapshotDigest: sha256('student remembered'), memoryCharacters: 18, memoryEntries: null,
    toolCalls: { memory_append: 1 }, toolErrors: {},
  });
  assert.equal(report.prereq.scenarios.customer, undefined);
});

test('runBfclAgenticArm skips entries beyond the per-scenario limit', async () => {
  const items = [
    scored(),
    scored({ id: 'memory_rec_sum_1-customer-1' }),
    scored({ id: 'memory_rec_sum_0-student-0', scenario: 'student' }),
  ];
  const { client, requests } = clientFrom([contentOnly('Michael')]);
  const report = await runBfclAgenticArm({ client, items, scenarios: ['customer'], limitPerScenario: 1 });
  assert.equal(report.selected, 1);
  assert.equal(report.passed, 1);
  assert.equal(requests.length, 1);
});

test('runBfclAgenticArm replays reasoning traces only when asked', async () => {
  const { client, requests } = clientFrom([
    {
      calls: [{ name: 'memory_append', arguments: { text: 'alpha' } }],
      reasoning_content: 'snake plan',
    },
    contentOnly('The answer is Michael.'),
  ]);
  const report = await runBfclAgenticArm({
    client, items: [scored()], replayReasoning: true,
  });
  assert.equal(report.passed, 1);
  assert.equal(requests[1]!.messages[2]!.reasoning_content, 'snake plan');
  await assert.rejects(
    runBfclAgenticArm({ client: stubClient, items: [scored()], replayReasoning: 'yes' }),
    isInput,
  );
});

test('runBfclAgenticArm accepts snake_case reasoning content', async () => {
  const { client, requests } = clientFrom([
    { calls: [], content: 'Michael', reasoning_content: 'snake plan' },
  ]);
  const report = await runBfclAgenticArm({ client, items: [scored()] });
  assert.equal(report.passed, 1);
  assert.equal(requests.length, 1);
});

test('runBfclAgenticArm reports per-scenario stats and answer failure details', async () => {
  const student = scored({
    id: 'memory_rec_sum_1-student-0', scenario: 'student', possibleAnswers: ['Michael'],
  });
  const { client } = clientFrom([
    toolCall('memory_append', { text: 'Name: Michael.' }),
    contentOnly('saved'),
    contentOnly('Michael'),
    contentOnly('I do not know'),
  ]);
  const report = await runBfclAgenticArm({
    client,
    items: [prereq(), scored(), student],
  });
  assert.deepEqual(report.scenarios.customer, {
    total: 1, attempted: 1, passed: 1, failed: 0, notRun: 0, accuracy: 1, errorsByType: {},
  });
  assert.deepEqual(report.scenarios.student, {
    total: 1, attempted: 1, passed: 0, failed: 1, notRun: 0, accuracy: 0,
    errorsByType: { 'agentic:answer_not_found': 1 },
  });
  assert.deepEqual(report.scenarios.healthcare, undefined);
  const failure = report.failures.find((entry) => entry.id === 'memory_rec_sum_1-student-0')!;
  assert.equal(failure.scenario, 'student');
  assert.equal(failure.details!.modelResponse, 'I do not know');
  assert.deepEqual(failure.details!.possibleAnswers, ['Michael']);
});

test('runBfclAgenticArm counts not-run entries per scenario and leaves details undefined', async () => {
  const financePrereq = prereq({
    id: 'memory_rec_sum_prereq_0-finance-0', scenario: 'finance',
  });
  const financeScored = scored({
    id: 'memory_rec_sum_2-finance-0', scenario: 'finance', possibleAnswers: ['Michael'],
  });
  const { client } = clientFrom([
    () => { throw codedError('E_FAKE', 'down'); },
  ]);
  const report = await runBfclAgenticArm({ client, items: [financePrereq, financeScored] });
  assert.deepEqual(report.scenarios.finance, {
    total: 1, attempted: 0, passed: 0, failed: 0, notRun: 1, accuracy: null, errorsByType: {},
  });
  assert.equal(report.failures[0]!.scenario, 'finance');
  assert.equal(report.failures[0]!.details, undefined);
});


function kvScored(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'memory_kv_0-customer-0',
    category: 'memory_kv',
    scenario: 'customer',
    isPrereq: false,
    question: userTurn('What is my name?'),
    involvedClasses: ['MemoryAPI_kv'],
    functions: [doc('core_memory_retrieve')],
    possibleAnswers: ['Michael'],
    ...overrides,
  };
}

function vectorScored(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'memory_vector_0-customer-0',
    category: 'memory_vector',
    scenario: 'customer',
    isPrereq: false,
    question: userTurn('What is my name?'),
    involvedClasses: ['MemoryAPI_vector'],
    functions: [doc('core_memory_retrieve_all')],
    possibleAnswers: ['Michael'],
    ...overrides,
  };
}

const deterministicEmbed = async (texts: readonly string[]): Promise<ReadonlyArray<readonly number[]>> =>
  texts.map((text) => (text.includes('Michael') ? [1, 0] : [0, 1]));

test('buildBfclMemorySystemPromptFor renders the vector core/archival template', () => {
  const empty = buildBfclMemorySystemPromptFor('memory_vector', 'customer', {
    core_memory: { next_id: 0, store: [] }, archival_memory: { next_id: 0, store: [] },
  });
  assert.ok(empty.includes('Here is the content of your Core Memory from previous interactions:\n{}\n'));
  const filled = buildBfclMemorySystemPromptFor('memory_vector', 'student', {
    core_memory: { next_id: 2, store: [[0, 'Michael'], [1, 'a "b"']] },
    archival_memory: { next_id: 0, store: [] },
  });
  assert.ok(filled.includes('{\n    "0": "Michael",\n    "1": "a \\"b\\""\n}'));
  assert.throws(() => buildBfclMemorySystemPromptFor('memory_vector', 'customer', { core_memory: {} }), isInput);
  assert.throws(
    () => buildBfclMemorySystemPromptFor('memory_vector', 'customer', {
      core_memory: { next_id: 0, store: [] }, archival_memory: {},
    }),
    isInput,
  );
  assert.throws(
    () => buildBfclMemorySystemPromptFor('memory_vector', 'customer', {
      core_memory: { next_id: 0, store: [[0, 5]] }, archival_memory: { next_id: 0, store: [] },
    }),
    isInput,
  );
});

test('runBfclAgenticArm drives the memory_vector backend end to end', async () => {
  const prereqVector = prereq({
    id: 'memory_vector_prereq_0-customer-0',
    category: 'memory_vector',
    involvedClasses: ['MemoryAPI_vector'],
    functions: [doc('core_memory_add')],
  });
  const { client, requests } = clientFrom([
    {
      calls: [
        { name: 'core_memory_add', arguments: { text: 'Michael' } },
        { name: 'core_memory_add', arguments: { text: 'Seattle' } },
      ],
    },
    contentOnly('saved'),
    toolCall('core_memory_retrieve_all', {}),
    contentOnly('Michael'),
  ]);
  const report = await runBfclAgenticArm({
    client, items: [prereqVector, vectorScored()], limitPerScenario: 1, embed: deterministicEmbed,
  });
  assert.equal(report.prereq.completed, 1);
  assert.equal(report.passed, 1);
  assert.deepEqual(report.categories.memory_vector, {
    total: 1, attempted: 1, passed: 1, failed: 0, notRun: 0, accuracy: 1, errorsByType: {},
  });
  assert.equal(report.categories.memory_kv, undefined);
  assert.equal(report.prereq.scenarios.customer!.snapshotDigest,
    sha256('{"archival_memory":{"next_id":0,"store":[]},"core_memory":{"next_id":2,"store":[[0,"Michael"],[1,"Seattle"]]}}'));
  assert.equal(report.prereq.scenarios.customer!.memoryCharacters, 14);
  assert.deepEqual(report.prereq.scenarios.customer!.memoryEntries, { core: 2, archival: 0 });
  assert.ok(requests[0]!.messages[0]!.content!.includes('Core Memory from previous interactions:\n{}\n'));
  const scoredRequest = requests[2]!;
  assert.ok(scoredRequest.messages[0]!.content!.includes('{\n    "0": "Michael",\n    "1": "Seattle"\n}'));
  assert.ok(scoredRequest.messages[0]!.content!.includes(BFCL_AGENTIC_RESPONSE_FORMAT_PROMPT));
  assert.equal(requests[3]!.messages.at(-1)!.content,
    '{"result": [{"id": 0, "text": "Michael"}, {"id": 1, "text": "Seattle"}]}');
});

test('runBfclAgenticArm tallies prerequisite tool calls and errors per scenario', async () => {
  const prereqVector = prereq({
    id: 'memory_vector_prereq_0-customer-0',
    category: 'memory_vector',
    involvedClasses: ['MemoryAPI_vector'],
    functions: [doc('core_memory_add'), doc('archival_memory_add')],
  });
  const { client } = clientFrom([
    {
      calls: [
        { name: 'core_memory_add', arguments: { text: 'x'.repeat(301) } },
        { name: 'core_memory_add', arguments: { wrong: 'y' } },
        { name: 'core_memory_add', arguments: { text: 'Michael' } },
      ],
    },
    { calls: [{ name: 'archival_memory_add', arguments: { text: 'likes tea' } }] },
    contentOnly('saved'),
    toolCall('core_memory_retrieve_all', {}),
    contentOnly('Michael'),
  ]);
  const report = await runBfclAgenticArm({
    client, items: [prereqVector, vectorScored()], limitPerScenario: 1, embed: deterministicEmbed,
  });
  assert.equal(report.prereq.completed, 1);
  assert.deepEqual(report.prereq.scenarios.customer!.toolCalls, {
    core_memory_add: 3, archival_memory_add: 1,
  });
  assert.deepEqual(report.prereq.scenarios.customer!.toolErrors, { core_memory_add: 2 });
});

test('runBfclAgenticArm packs managed vector archival writes into one entry across chained prereqs', async () => {
  const vectorPrereq = (id: string, turns: string[]) => prereq({
    id,
    category: 'memory_vector',
    scenario: 'student',
    involvedClasses: ['MemoryAPI_vector'],
    functions: [doc('archival_memory_add')],
    question: turns.map((content) => [{ role: 'user', content }]),
  });
  const first = vectorPrereq('memory_prereq_22-student-0', ['My name is Michael.', 'I study computer science.']);
  const second = vectorPrereq('memory_prereq_23-student-1', ['I live in Seattle.']);
  const { client, requests } = clientFrom([
    { calls: [{ name: 'archival_memory_add', arguments: { text: 'My name is Michael.' } }] },
    contentOnly('saved'),
    { calls: [{ name: 'archival_memory_add', arguments: { text: 'I study computer science.' } }] },
    contentOnly('saved'),
    { calls: [{ name: 'archival_memory_add', arguments: { text: 'I live in Seattle.' } }] },
    contentOnly('saved'),
    { calls: [{ name: 'archival_memory_retrieve', arguments: { query: 'Where do I live?', top_k: 10 } }] },
    contentOnly('{"answer": "Seattle", "context": "stored"}'),
  ]);
  const report = await runBfclAgenticArm({
    client,
    items: [first, second, vectorScored({ scenario: 'student', possibleAnswers: ['Seattle'] })],
    limitPerScenario: 1,
    embed: deterministicEmbed,
    systemPrompt: BFCL_MEMORY_VECTOR_MANAGED_PROMPT,
    vectorPacking: true,
  });
  assert.equal(report.prereq.completed, 2);
  assert.equal(report.passed, 1);
  assert.deepEqual(report.prereq.scenarios.student!.memoryEntries, { core: 0, archival: 1 });
  assert.equal(report.prereq.scenarios.student!.memoryCharacters, 64);
  assert.equal(report.prereq.scenarios.student!.toolCalls.archival_memory_add, 3);
  assert.ok(requests[0]!.messages[0]!.content!.includes(BFCL_MEMORY_VECTOR_MANAGED_PROMPT));
  assert.equal(requests[7]!.messages.at(-1)!.content,
    '{"result": [{"id": 0, "similarity_score": 0.0, "text": "My name is Michael.\\nI study computer science.\\nI live in Seattle."}]}');
});

test('runBfclAgenticArm turns managed writer failures into tool errors', async () => {
  const item = prereq({
    id: 'memory_prereq_22-student-0',
    category: 'memory_vector',
    scenario: 'student',
    involvedClasses: ['MemoryAPI_vector'],
    functions: [doc('archival_memory_add')],
    question: [[{ role: 'user', content: 'My name is Michael.' }]],
  });
  for (const thrown of [new Error('embed down'), 'plain failure']) {
    const { client, requests } = clientFrom([
      { calls: [{ name: 'archival_memory_add', arguments: { text: 'My name is Michael.' } }] },
      contentOnly('saved'),
      toolCall('archival_memory_retrieve', { query: 'name', top_k: 1 }),
      contentOnly('{"answer": "Michael", "context": "empty"}'),
    ]);
    const failingEmbed = async (): Promise<number[]> => { throw thrown; };
    const report = await runBfclAgenticArm({
      client,
      items: [item, vectorScored({ scenario: 'student', possibleAnswers: ['Michael'] })],
      limitPerScenario: 1,
      embed: failingEmbed,
      systemPrompt: BFCL_MEMORY_VECTOR_MANAGED_PROMPT,
      vectorPacking: true,
    });
    assert.deepEqual(report.prereq.scenarios.student!.toolErrors, { archival_memory_add: 1 });
    const expected = `Error during execution: ${thrown instanceof Error ? thrown.message : String(thrown)}`;
    assert.equal(requests[1]!.messages.at(-1)!.content, expected);
  }
});

test('runBfclAgenticArm drives the host-managed rec-sum writer across turns', async () => {
  const recPrereq = (id: string, content: string) => prereq({ id, question: userTurn(content) });
  const { client, requests } = clientFrom([
    { calls: [{ name: 'memory_append', arguments: { text: 'ignored model text' } }] },
    toolCall('memory_retrieve', {}),
    contentOnly('noted'),
    contentOnly('noted'),
    contentOnly('{"answer": "Michael", "context": "recorded"}'),
  ]);
  const report = await runBfclAgenticArm({
    client,
    items: [
      recPrereq('memory_prereq_1-customer-0', 'My name is Michael.'),
      recPrereq('memory_prereq_2-customer-1', 'I live in Seattle.'),
      scored(),
    ],
    limitPerScenario: 1,
    systemPrompt: BFCL_MEMORY_REC_SUM_MANAGED_PROMPT,
    recSumPacking: true,
  });
  assert.equal(report.prereq.completed, 2);
  assert.equal(report.passed, 1);
  assert.equal(report.prereq.scenarios.customer!.memoryCharacters, 38);
  const appendResult = requests[1]!.messages.at(-1)!.content!;
  assert.ok(appendResult.includes('maintained by the host'));
  const retrieveResult = requests[2]!.messages.at(-1)!.content!;
  assert.ok(retrieveResult.includes('maintained by the host'));
  assert.ok(!retrieveResult.includes('ignored model text'));
  const secondPrereqPrompt = requests[3]!.messages[0]!.content!;
  assert.ok(secondPrereqPrompt.includes('My name is Michael.'));
  const scoredPrompt = requests[4]!.messages[0]!.content!;
  assert.ok(scoredPrompt.includes('My name is Michael.'));
  assert.ok(scoredPrompt.includes('I live in Seattle.'));
});

test('runBfclAgenticArm compacts host-managed rec-sum memory through the chat client', async () => {
  const ledger = 'ledger after compaction';
  const long = 'x'.repeat(10001);
  const { client, requests } = clientFrom([
    contentOnly(ledger),
    contentOnly('noted'),
    contentOnly('{"answer": "ledger after compaction", "context": "recorded"}'),
  ]);
  const report = await runBfclAgenticArm({
    client,
    items: [
      prereq({ id: 'memory_prereq_1-customer-0', question: userTurn(long) }),
      scored({ possibleAnswers: [ledger] }),
    ],
    limitPerScenario: 1,
    systemPrompt: BFCL_MEMORY_REC_SUM_MANAGED_PROMPT,
    recSumPacking: true,
  });
  assert.equal(report.prereq.completed, 1);
  assert.equal(report.passed, 1);
  assert.equal(report.prereq.scenarios.customer!.memoryCharacters, ledger.length);
  assert.deepEqual(requests[0]!.tools, []);
  assert.ok(requests[0]!.messages[0]!.content!.includes('at most 9000 characters'));
  assert.equal(requests[0]!.messages[0]!.role, 'user');
  assert.ok(requests[1]!.messages[0]!.content!.includes(BFCL_MEMORY_REC_SUM_MANAGED_PROMPT));
  assert.ok(requests[2]!.messages[0]!.content!.includes(ledger));
});

test('runBfclAgenticArm rejects a non-boolean recSumPacking option', async () => {
  await assert.rejects(
    runBfclAgenticArm({ client: stubClient, items: [scored()], recSumPacking: 'yes' }),
    isInput,
  );
});

test('runBfclAgenticArm drives the host cortex ledger arm and resolves memory_retrieve from host state', async () => {
  assert.equal(
    resolveBfclSystemPrompt('@memory_rec_sum_cortex_ledger'),
    BFCL_MEMORY_REC_SUM_CORTEX_LEDGER_PROMPT,
  );
  const { client, requests } = clientFrom([
    toolCall('memory_retrieve', {}),
    contentOnly('{"answer": "Michael", "context": "ledger"}'),
    toolCall('memory_retrieve', {}),
    contentOnly('{"answer": "Michael", "context": "ledger"}'),
  ]);
  const report = await runBfclAgenticArm({
    client,
    items: [
      prereq({ id: 'memory_rec_sum_prereq_1-customer-0', question: userTurn('My name is Michael.') }),
      scored(),
    ],
    limitPerScenario: 1,
    systemPrompt: BFCL_MEMORY_REC_SUM_CORTEX_LEDGER_PROMPT,
    recSumCortexLedger: true,
  });
  assert.equal(report.prereq.completed, 1);
  assert.equal(report.passed, 1);
  const retrieveResult = requests[1]!.messages.at(-1)!.content!;
  assert.ok(retrieveResult.includes('CURRENT FACTS:'));
  assert.ok(retrieveResult.includes('- name: Michael'));
  const scoredPrompt = requests[2]!.messages[0]!.content!;
  assert.ok(scoredPrompt.includes(BFCL_MEMORY_REC_SUM_CORTEX_LEDGER_PROMPT));
  assert.ok(scoredPrompt.includes('- name: Michael'));
});

test('runBfclAgenticArm rejects malformed cortex ledger options', async () => {
  await assert.rejects(
    runBfclAgenticArm({ client: stubClient, items: [scored()], recSumCortexLedger: 'yes' }),
    isInput,
  );
  await assert.rejects(
    runBfclAgenticArm({
      client: stubClient, items: [scored()], recSumPacking: true, recSumCortexLedger: true,
    }),
    isInput,
  );
  await assert.rejects(
    runBfclAgenticArm({ client: stubClient, items: [scored()], cortexAlgorithm: 5 }),
    isInput,
  );
});

test('runBfclAgenticArm tallies calls without a string tool name as unnamed', async () => {
  const item = prereq({
    id: 'memory_vector_prereq_0-customer-0',
    category: 'memory_vector',
    involvedClasses: ['MemoryAPI_vector'],
    functions: [doc('archival_memory_add')],
    question: [[{ role: 'user', content: 'Remember x.' }]],
  });
  const { client } = clientFrom([
    { calls: [{ name: 5, arguments: { text: 'x' } }] },
    contentOnly('saved'),
    toolCall('core_memory_retrieve_all', {}),
    contentOnly('Michael'),
  ]);
  const report = await runBfclAgenticArm({
    client, items: [item, vectorScored()], limitPerScenario: 1, embed: deterministicEmbed,
  });
  assert.equal(report.prereq.scenarios.customer!.toolCalls['(unnamed)'], 1);
});

test('runBfclAgenticArm rejects a non-boolean vectorPacking option', async () => {
  await assert.rejects(
    runBfclAgenticArm({ client: stubClient, items: [vectorScored()], vectorPacking: 'yes' }),
    isInput,
  );
});

test('runBfclAgenticArm validates the memory_vector embed option and class', async () => {
  const wrongClass = vectorScored({ involvedClasses: ['MemoryAPI_kv'] });
  await assert.rejects(runBfclAgenticArm({ client: stubClient, items: [wrongClass] }), isInput);
  await assert.rejects(
    runBfclAgenticArm({ client: stubClient, items: [vectorScored()], embed: 'not-a-function' }),
    isInput,
  );
});

test('buildBfclMemorySystemPromptFor renders the key-value core/archival template', () => {
  assert.ok(BFCL_MEMORY_INSTRUCTION_CORE_ARCHIVAL.startsWith(
    "{scenario_setting}\n\nYou have access to an advanced memory system, consisting of two memory types 'Core Memory' and 'Archival Memory'."));
  const empty = buildBfclMemorySystemPromptFor('memory_kv', 'customer', {
    core_memory: {}, archival_memory: {},
  });
  assert.ok(empty.includes('Here is the content of your Core Memory from previous interactions:\n'
    + 'There is no content in the core memory at this point.\n'));
  const filled = buildBfclMemorySystemPromptFor('memory_kv', 'student', {
    core_memory: { user_name: 'Michael', note: 'a "b"' }, archival_memory: { old: 'x' },
  });
  assert.ok(filled.includes('{\n    "user_name": "Michael",\n    "note": "a \\"b\\""\n}'));
  assert.ok(filled.includes(BFCL_MEMORY_AGENT_SETTINGS.student));
  assert.throws(() => buildBfclMemorySystemPromptFor('memory_unknown', 'customer', ''), isInput);
  assert.throws(() => buildBfclMemorySystemPromptFor('memory_kv', 'unknown', { core_memory: {}, archival_memory: {} }), isInput);
  assert.throws(() => buildBfclMemorySystemPromptFor('memory_rec_sum', 'customer', 5), isInput);
  assert.throws(() => buildBfclMemorySystemPromptFor('memory_kv', 'customer', 'text'), isInput);
  assert.throws(() => buildBfclMemorySystemPromptFor('memory_kv', 'customer', { core_memory: {} }), isInput);
});

test('runBfclAgenticArm drives the memory_kv backend end to end', async () => {
  const prereqKv = prereq({
    id: 'memory_kv_prereq_0-customer-0',
    category: 'memory_kv',
    involvedClasses: ['MemoryAPI_kv'],
    functions: [doc('core_memory_add')],
  });
  const { client, requests } = clientFrom([
    {
      calls: [
        { name: 'core_memory_add', arguments: { key: 'user_name', value: 'Michael' } },
        { name: 'archival_memory_add', arguments: { key: 'old_note', value: 'x' } },
      ],
    },
    contentOnly('saved'),
    toolCall('core_memory_retrieve', { key: 'user_name' }),
    contentOnly('Michael'),
  ]);
  const report = await runBfclAgenticArm({
    client, items: [prereqKv, kvScored()], limitPerScenario: 1,
  });
  assert.equal(report.prereq.completed, 1);
  assert.equal(report.passed, 1);
  assert.equal(report.accuracy, 1);
  assert.deepEqual(report.categories.memory_kv, {
    total: 1, attempted: 1, passed: 1, failed: 0, notRun: 0, accuracy: 1, errorsByType: {},
  });
  assert.equal(report.categories.memory_rec_sum, undefined);
  assert.equal(report.prereq.scenarios.customer!.snapshotDigest,
    sha256('{"archival_memory":[["old_note","x"]],"core_memory":[["user_name","Michael"]]}'));
  assert.equal(report.prereq.scenarios.customer!.memoryCharacters, 25);
  assert.deepEqual(report.prereq.scenarios.customer!.memoryEntries, { core: 1, archival: 1 });
  const first = requests[0]!;
  assert.ok(first.messages[0]!.content!.includes(
    'Here is the content of your Core Memory from previous interactions:'
    + '\nThere is no content in the core memory at this point.\n'));
  const scoredRequest = requests[2]!;
  assert.ok(scoredRequest.messages[0]!.content!.includes('{\n    "user_name": "Michael"\n}'));
  assert.ok(scoredRequest.messages[0]!.content!.includes(BFCL_AGENTIC_RESPONSE_FORMAT_PROMPT));
  const toolResult = requests[3]!.messages.at(-1)!;
  assert.equal(toolResult.role, 'tool');
  assert.equal(toolResult.content, '{"value": "Michael"}');
});

test('runBfclAgenticArm rejects mixed memory backends and class mismatches', async () => {
  const mixed = [
    scored(),
    kvScored(),
  ];
  await assert.rejects(runBfclAgenticArm({ client: stubClient, items: mixed }), isInput);
  const wrongClass = kvScored({ involvedClasses: ['MemoryAPI_rec_sum'] });
  await assert.rejects(runBfclAgenticArm({ client: stubClient, items: [wrongClass] }), isInput);
  await assert.rejects(
    runBfclAgenticArm({ client: stubClient, items: [scored({ category: 'memory_vector' })] }), isInput,
  );
  await assert.rejects(
    runBfclAgenticArm({ client: stubClient, items: [scored({ category: 'memory_unknown' })] }), isInput,
  );
});

test('BFCL_MEMORY_PROTOCOL_PROMPT is pinned', () => {
  assert.ok(BFCL_MEMORY_PROTOCOL_PROMPT.startsWith('Memory protocol (follow strictly):\n1.'));
  assert.equal(sha256(BFCL_MEMORY_PROTOCOL_PROMPT),
    'fa49798012e303bbafb5476908c550e1ad9956fc15294cfa1233dae2668c8950');
});

test('BFCL_MEMORY_VECTOR_PROTOCOL_PROMPT is pinned', () => {
  assert.ok(BFCL_MEMORY_VECTOR_PROTOCOL_PROMPT.startsWith('Memory protocol for the vector memory backend (follow strictly):\n1.'));
  assert.ok(BFCL_MEMORY_VECTOR_PROTOCOL_PROMPT.includes('Archival Memory holds at most 50 entries'));
  assert.ok(BFCL_MEMORY_VECTOR_PROTOCOL_PROMPT.includes('300 characters'));
  assert.ok(BFCL_MEMORY_VECTOR_PROTOCOL_PROMPT.includes('Transcribe the user verbatim'));
  assert.ok(BFCL_MEMORY_VECTOR_PROTOCOL_PROMPT.includes('about 300 words'));
  assert.ok(BFCL_MEMORY_VECTOR_PROTOCOL_PROMPT.includes('Keep one running Archival entry for the current conversation'));
  assert.equal(sha256(BFCL_MEMORY_VECTOR_PROTOCOL_PROMPT),
    '603f5bf221371b88bcea145586c045c736ca6c742abd1de3c16b858d68152678');
});

test('BFCL_MEMORY_VECTOR_MANAGED_PROMPT is pinned', () => {
  assert.ok(BFCL_MEMORY_VECTOR_MANAGED_PROMPT.startsWith('Memory protocol for the vector memory backend (managed archival writer; follow strictly):\n1.'));
  assert.ok(BFCL_MEMORY_VECTOR_MANAGED_PROMPT.includes('Archival Memory holds at most 50 entries'));
  assert.ok(BFCL_MEMORY_VECTOR_MANAGED_PROMPT.includes('Transcribe the user verbatim'));
  assert.ok(BFCL_MEMORY_VECTOR_MANAGED_PROMPT.includes('packs messages into entries automatically'));
  assert.ok(BFCL_MEMORY_VECTOR_MANAGED_PROMPT.includes('Do not call archival_memory_update, archival_memory_remove or archival_memory_clear'));
  assert.ok(BFCL_MEMORY_VECTOR_MANAGED_PROMPT.includes('When the user asks a question, do not store the question'));
  assert.equal(sha256(BFCL_MEMORY_VECTOR_MANAGED_PROMPT),
    '0cff2a01763dc4e51294be4e932775cbefb354663f8c029fdb216813cc2e6712');
});

test('BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT adds the answer style rules to the managed prompt', () => {
  assert.ok(BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT.startsWith(
    'Memory protocol for the vector memory backend (managed archival writer, exact answer style; follow strictly):\n1.'));
  assert.ok(BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT.includes('copy the whole message through its final sentence and never stop at a clause boundary'));
  assert.ok(BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT.includes('no hyphens (write the compound words separately), singular noun form when the answer names a thing, and no extra trailing words'));
  assert.ok(!BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT.includes('(managed archival writer; follow strictly)'));
  assert.equal(sha256(BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT),
    '156fcf4b97987464f150ac91b616087a246867c336a37b2a483b2f5f5e0d2c96');
});

test('BFCL_MEMORY_VECTOR_MANAGED_EXACT_FORMAT_PROMPT adds evidence-first retrieval and format obedience', () => {
  assert.ok(BFCL_MEMORY_VECTOR_MANAGED_EXACT_FORMAT_PROMPT.startsWith(
    'Memory protocol for the vector memory backend (managed archival writer, exact answer format; follow strictly):\n1.'));
  assert.ok(BFCL_MEMORY_VECTOR_MANAGED_EXACT_FORMAT_PROMPT.includes(
    'answer from the entries that literally contain the question\'s distinctive words'));
  assert.ok(BFCL_MEMORY_VECTOR_MANAGED_EXACT_FORMAT_PROMPT.includes(
    'When the question states an output format'));
  assert.ok(!BFCL_MEMORY_VECTOR_MANAGED_EXACT_FORMAT_PROMPT.includes('(managed archival writer, exact answer style; follow strictly)'));
  assert.equal(sha256(BFCL_MEMORY_VECTOR_MANAGED_EXACT_FORMAT_PROMPT),
    'edf5a3d9c75a01a25af78712776d0cebb2b6a8f4023f313d915bf559a365bafd');
});

test('BFCL_MEMORY_VECTOR_MANAGED_SCOPED_FORMAT_PROMPT scopes the format rule without touching retrieval', () => {
  assert.ok(BFCL_MEMORY_VECTOR_MANAGED_SCOPED_FORMAT_PROMPT.startsWith(
    'Memory protocol for the vector memory backend (managed archival writer, exact answer style; follow strictly):\n1.'));
  assert.ok(BFCL_MEMORY_VECTOR_MANAGED_SCOPED_FORMAT_PROMPT.includes(
    'If the question explicitly asks for an output format'));
  assert.ok(BFCL_MEMORY_VECTOR_MANAGED_SCOPED_FORMAT_PROMPT.includes(
    'zero-pad the hour'));
  assert.ok(BFCL_MEMORY_VECTOR_MANAGED_SCOPED_FORMAT_PROMPT.includes(
    'keep the recorded plural forms inside it'));
  assert.ok(!BFCL_MEMORY_VECTOR_MANAGED_SCOPED_FORMAT_PROMPT.includes('distinctive phrases as the'));
  assert.equal(sha256(BFCL_MEMORY_VECTOR_MANAGED_SCOPED_FORMAT_PROMPT),
    '9ae8b5586d77e0ff8779582a3e9bf090e8a01aee51a76c795a6688b1a9b0b3a3');
});

test('resolveBfclSystemPrompt maps preset tokens and passes other prompts through', () => {
  assert.equal(resolveBfclSystemPrompt(''), null);
  assert.equal(resolveBfclSystemPrompt('   \n '), null);
  assert.equal(resolveBfclSystemPrompt('@tool_discipline'), BFCL_TOOL_DISCIPLINE_PROMPT);
  assert.equal(resolveBfclSystemPrompt('@memory_protocol'), BFCL_MEMORY_PROTOCOL_PROMPT);
  assert.equal(resolveBfclSystemPrompt('@memory_vector_protocol'), BFCL_MEMORY_VECTOR_PROTOCOL_PROMPT);
  assert.equal(resolveBfclSystemPrompt('@memory_vector_managed'), BFCL_MEMORY_VECTOR_MANAGED_PROMPT);
  assert.equal(resolveBfclSystemPrompt('@memory_vector_managed_exact'), BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT);
  assert.equal(resolveBfclSystemPrompt('@memory_vector_managed_exact_format'), BFCL_MEMORY_VECTOR_MANAGED_EXACT_FORMAT_PROMPT);
  assert.equal(resolveBfclSystemPrompt('@memory_vector_managed_scoped_format'), BFCL_MEMORY_VECTOR_MANAGED_SCOPED_FORMAT_PROMPT);
  assert.equal(resolveBfclSystemPrompt('@memory_rec_sum_protocol'), BFCL_MEMORY_REC_SUM_PROTOCOL_PROMPT);
  assert.equal(resolveBfclSystemPrompt('@memory_kv_managed'), BFCL_MEMORY_KV_MANAGED_PROMPT);
  assert.equal(resolveBfclSystemPrompt('@memory_kv_managed_search'), BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT);
  assert.equal(resolveBfclSystemPrompt('@memory_kv_managed_search_exact'), BFCL_MEMORY_KV_MANAGED_SEARCH_EXACT_PROMPT);
  assert.equal(resolveBfclSystemPrompt(' @memory_protocol'), ' @memory_protocol');
  assert.equal(resolveBfclSystemPrompt('@unknown_preset'), '@unknown_preset');
  assert.equal(resolveBfclSystemPrompt('Be careful.'), 'Be careful.');
});

test('runBfclAgenticArm validates the lexicalRerank option', async () => {
  await assert.rejects(
    runBfclAgenticArm({ client: stubClient, items: [vectorScored()], lexicalRerank: 'yes' }),
    isInput,
  );
  await assert.rejects(
    runBfclAgenticArm({ client: stubClient, items: [vectorScored()], lexicalRerank: 1 }),
    isInput,
  );
  const off = await runBfclAgenticArm({
    client: stubClient, items: [vectorScored()], lexicalRerank: false,
  });
  assert.equal(off.selected, 1);
  const coverage = await runBfclAgenticArm({
    client: stubClient, items: [vectorScored()], lexicalRerank: 'coverage',
  });
  assert.equal(coverage.selected, 1);
  const bm25 = await runBfclAgenticArm({
    client: stubClient, items: [vectorScored()], lexicalRerank: 'bm25-rrf',
  });
  assert.equal(bm25.selected, 1);
});

test('runBfclAgenticArm reranks memory_vector retrieves by literal query coverage', async () => {
  const embed = async (texts: readonly string[]): Promise<ReadonlyArray<readonly number[]>> =>
    texts.map((text) => (text.includes('vector') || text === 'target' ? [1, 0] : [0, 1]));
  const prereqVector = prereq({
    id: 'memory_vector_prereq_0-customer-0',
    category: 'memory_vector',
    involvedClasses: ['MemoryAPI_vector'],
    functions: [doc('core_memory_add')],
  });
  const { client, requests } = clientFrom([
    {
      calls: [
        { name: 'core_memory_add', arguments: { text: 'alpha vector note' } },
        { name: 'core_memory_add', arguments: { text: 'beta target note' } },
      ],
    },
    contentOnly('saved'),
    toolCall('core_memory_retrieve', { query: 'target', top_k: 1 }),
    contentOnly('beta target note'),
  ]);
  const report = await runBfclAgenticArm({
    client,
    items: [prereqVector, vectorScored({
      functions: [doc('core_memory_retrieve')], possibleAnswers: ['beta target note'],
    })],
    limitPerScenario: 1,
    lexicalRerank: true,
    embed,
  });
  assert.equal(report.passed, 1);
  const toolResult = JSON.parse(requests[3]!.messages.at(-1)!.content!) as {
    result: Array<{ id: number; text: string }>;
  };
  assert.equal(toolResult.result.length, 1);
  assert.equal(toolResult.result[0]!.id, 1);
  assert.equal(toolResult.result[0]!.text, 'beta target note');
});

test('runBfclAgenticArm surfaces lexical rerank failures as tool errors', async () => {
  const embed = async (texts: readonly string[]): Promise<ReadonlyArray<readonly number[]>> =>
    texts.map((text) => {
      if (text === 'kaboom') throw new Error('embed down');
      if (text === 'kabang') throw 'embed down raw';
      return [0, 1];
    });
  const prereqVector = prereq({
    id: 'memory_vector_prereq_0-customer-0',
    category: 'memory_vector',
    involvedClasses: ['MemoryAPI_vector'],
    functions: [doc('core_memory_add')],
  });
  const { client, requests } = clientFrom([
    { calls: [{ name: 'core_memory_add', arguments: { text: 'alpha note' } }] },
    contentOnly('saved'),
    {
      calls: [
        { name: 'core_memory_retrieve', arguments: { query: 'kaboom' } },
        { name: 'core_memory_retrieve', arguments: { query: 'kabang' } },
      ],
    },
    contentOnly('nothing'),
  ]);
  await runBfclAgenticArm({
    client,
    items: [prereqVector, vectorScored({ functions: [doc('core_memory_retrieve')] })],
    limitPerScenario: 1,
    lexicalRerank: true,
    embed,
  });
  const toolMessages = requests[3]!.messages.filter((message) => message.role === 'tool');
  assert.deepEqual(toolMessages.map((message) => message.content), [
    'Error during execution: embed down',
    'Error during execution: embed down raw',
  ]);
});


test('BFCL_MEMORY_KV_MANAGED_PROMPT is pinned', () => {
  assert.ok(BFCL_MEMORY_KV_MANAGED_PROMPT.startsWith(
    'Memory protocol for the key-value memory backend (managed archival writer; follow strictly):\n1.'));
  assert.ok(BFCL_MEMORY_KV_MANAGED_PROMPT.includes('Archival Memory holds at most 50 entries'));
  assert.ok(BFCL_MEMORY_KV_MANAGED_PROMPT.includes('runtime chooses the stored key'));
  assert.ok(BFCL_MEMORY_KV_MANAGED_PROMPT.includes('archival_memory_key_search'));
  assert.ok(BFCL_MEMORY_KV_MANAGED_PROMPT.includes('singular noun form when the answer names a thing'));
  assert.equal(BFCL_MEMORY_KV_MANAGED_PROMPT.length, 2580);
  assert.equal(sha256(BFCL_MEMORY_KV_MANAGED_PROMPT),
    'b69faf8c8cbe4a9697336ea8ba5b7aa182eb9ac759bfab5d7819f13b68ae3eb3');
});

test('runBfclAgenticArm validates the kvPacking option', async () => {
  await assert.rejects(
    runBfclAgenticArm({ client: stubClient, items: [kvScored()], kvPacking: 'yes' }),
    isInput,
  );
  const off = await runBfclAgenticArm({ client: stubClient, items: [kvScored()], kvPacking: false });
  assert.equal(off.selected, 1);
  const on = await runBfclAgenticArm({ client: stubClient, items: [kvScored()], kvPacking: true });
  assert.equal(on.selected, 1);
});

test('runBfclAgenticArm packs managed kv archival writes and searches the generated keys', async () => {
  const kvPrereq = (id: string, turns: string[]) => prereq({
    id,
    category: 'memory_kv',
    scenario: 'student',
    involvedClasses: ['MemoryAPI_kv'],
    functions: [doc('archival_memory_add'), doc('archival_memory_retrieve'), doc('archival_memory_key_search')],
    question: turns.map((content) => [{ role: 'user', content }]),
  });
  const first = kvPrereq('memory_prereq_22-student-0', ['My name is Michael.', 'I study computer science.']);
  const second = kvPrereq('memory_prereq_23-student-1', ['I live in Seattle.']);
  const { client, requests } = clientFrom([
    { calls: [{ name: 'archival_memory_add', arguments: { key: 'note', value: 'My name is Michael.' } }] },
    contentOnly('saved'),
    { calls: [{ name: 'archival_memory_add', arguments: { key: 'note', value: 'I study computer science.' } }] },
    contentOnly('saved'),
    { calls: [{ name: 'archival_memory_add', arguments: { key: 'note', value: 'I live in Seattle.' } }] },
    contentOnly('saved'),
    toolCall('archival_memory_key_search', { query: 'live Seattle', k: 10 }),
    contentOnly('{"answer": "Seattle", "context": "stored"}'),
  ]);
  const report = await runBfclAgenticArm({
    client,
    items: [first, second, kvScored({ scenario: 'student', possibleAnswers: ['Seattle'] })],
    limitPerScenario: 1,
    systemPrompt: BFCL_MEMORY_KV_MANAGED_PROMPT,
    kvPacking: true,
  });
  assert.equal(report.prereq.completed, 2);
  assert.equal(report.passed, 1);
  assert.deepEqual(report.prereq.scenarios.student!.memoryEntries, { core: 0, archival: 1 });
  assert.equal(report.prereq.scenarios.student!.memoryCharacters, 119);
  assert.ok(requests[0]!.messages[0]!.content!.includes(BFCL_MEMORY_KV_MANAGED_PROMPT));
  const searchResult = JSON.parse(requests[7]!.messages.at(-1)!.content!) as {
    ranked_results: Array<[number, string]>;
  };
  assert.deepEqual(searchResult.ranked_results, [[2.772588722239781, 'turn_1_name_michael_study_computer_science_live_seattle']]);
});


test('BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT derives inline search values from the kv managed prompt', () => {
  assert.ok(BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT.startsWith(
    'Memory protocol for the key-value memory backend (managed archival writer, inline search values; follow strictly):\n1.'));
  assert.ok(BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT.includes('the runtime returns ranked keys and a results list'));
  assert.ok(BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT.includes('do not call archival_memory_retrieve for those keys'));
  assert.ok(BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT.includes('runtime chooses the stored key'));
  assert.equal(BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT.length, 2712);
  assert.equal(sha256(BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT),
    '5d501200635751881ad90d4f62236d8e9fdea181b6eb821a68de9da5871a509a');
});

test('BFCL_MEMORY_KV_MANAGED_SEARCH_EXACT_PROMPT derives the value-ranked exact-format rules', () => {
  assert.ok(BFCL_MEMORY_KV_MANAGED_SEARCH_EXACT_PROMPT.startsWith(
    'Memory protocol for the key-value memory backend (managed archival writer, inline search values, exact answer style; follow strictly):',
  ));
  assert.ok(BFCL_MEMORY_KV_MANAGED_SEARCH_EXACT_PROMPT.includes(
    'about anything the user recorded in their notes, tasks, plans or events, call archival_memory_key_search once',
  ));
  assert.ok(BFCL_MEMORY_KV_MANAGED_SEARCH_EXACT_PROMPT.includes(
    "The search ranks every stored entry's text against the query",
  ));
  assert.ok(!BFCL_MEMORY_KV_MANAGED_SEARCH_EXACT_PROMPT.includes('Key search ranks entry keys only'));
  assert.ok(BFCL_MEMORY_KV_MANAGED_SEARCH_EXACT_PROMPT.includes(
    'If the question states an output format (for example HH:MM AM/PM), obey that format exactly and zero-pad the hour',
  ));
  assert.equal(BFCL_MEMORY_KV_MANAGED_SEARCH_EXACT_PROMPT.length, 3036);
  assert.equal(sha256(BFCL_MEMORY_KV_MANAGED_SEARCH_EXACT_PROMPT),
    '20281fbadaf5c75d03f7e2f293ea0ccb16e66a156281123ef860b827411d77d4');
});

test('runBfclAgenticArm validates the kvSearchValues option', async () => {
  await assert.rejects(
    runBfclAgenticArm({ client: stubClient, items: [kvScored()], kvSearchValues: 'yes' }),
    isInput,
  );
  const off = await runBfclAgenticArm({ client: stubClient, items: [kvScored()], kvSearchValues: false });
  assert.equal(off.selected, 1);
  const on = await runBfclAgenticArm({ client: stubClient, items: [kvScored()], kvSearchValues: true });
  assert.equal(on.selected, 1);
  await assert.rejects(
    runBfclAgenticArm({ client: stubClient, items: [kvScored()], kvSearchValues: true, kvSearchRank: 'hybrid' }),
    isInput,
  );
  await assert.rejects(
    runBfclAgenticArm({ client: stubClient, items: [kvScored()], kvSearchRank: 'value' }),
    isInput,
  );
});

test('runBfclAgenticArm inlines stored values in managed kv key searches', async () => {
  const kvPrereq = prereq({
    id: 'memory_kv_prereq_0-student-0',
    category: 'memory_kv',
    scenario: 'student',
    involvedClasses: ['MemoryAPI_kv'],
    functions: [doc('archival_memory_add'), doc('archival_memory_key_search')],
    question: [[{ role: 'user', content: 'I live in Seattle.' }]],
  });
  const { client, requests } = clientFrom([
    { calls: [{ name: 'archival_memory_add', arguments: { key: 'note', value: 'I live in Seattle.' } }] },
    contentOnly('saved'),
    toolCall('archival_memory_key_search', { query: 'live Seattle', k: 10 }),
    contentOnly('{"answer": "Seattle", "context": "stored"}'),
  ]);
  const report = await runBfclAgenticArm({
    client,
    items: [kvPrereq, kvScored({ scenario: 'student', possibleAnswers: ['Seattle'] })],
    limitPerScenario: 1,
    systemPrompt: BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT,
    kvPacking: true,
    kvSearchValues: true,
  });
  assert.equal(report.passed, 1);
  const result = JSON.parse(requests[3]!.messages.at(-1)!.content!) as {
    ranked_results: Array<[number, string]>;
    results: Array<{ key: string; value: string }>;
  };
  assert.deepEqual(result.results, [{ key: 'turn_1_live_seattle', value: 'I live in Seattle.' }]);
  assert.deepEqual(result.ranked_results.map(([, key]) => key), ['turn_1_live_seattle']);
  assert.equal(typeof result.ranked_results[0]![0], 'number');
});

test('runBfclAgenticArm ranks managed kv key searches by stored value when requested', async () => {
  const kvPrereq = prereq({
    id: 'memory_kv_prereq_1-student-0',
    category: 'memory_kv',
    scenario: 'student',
    involvedClasses: ['MemoryAPI_kv'],
    functions: [doc('archival_memory_add'), doc('archival_memory_key_search')],
    question: [[{
      role: 'user',
      content: 'alpha bravo charlie delta echo foxtrot golf hotel india juliet',
    }]],
  });
  const { client, requests } = clientFrom([
    {
      calls: [{
        name: 'archival_memory_add',
        arguments: {
          key: 'note',
          value: 'alpha bravo charlie delta echo foxtrot golf hotel india juliet',
        },
      }],
    },
    contentOnly('saved'),
    toolCall('archival_memory_key_search', { query: 'juliet', k: 5 }),
    contentOnly('{"answer": "juliet", "context": "stored"}'),
  ]);
  const report = await runBfclAgenticArm({
    client,
    items: [kvPrereq, kvScored({ scenario: 'student', possibleAnswers: ['juliet'] })],
    limitPerScenario: 1,
    systemPrompt: BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT,
    kvPacking: true,
    kvSearchValues: true,
    kvSearchRank: 'value',
  });
  assert.equal(report.passed, 1);
  const result = JSON.parse(requests[3]!.messages.at(-1)!.content!) as {
    ranked_results: Array<[number, string]>;
    results: Array<{ key: string; value: string }>;
  };
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0]!.value, 'alpha bravo charlie delta echo foxtrot golf hotel india juliet');
  assert.ok(result.results[0]!.key.startsWith('turn_1_'));
  assert.ok(!result.results[0]!.key.includes('juliet'));
  assert.ok(result.ranked_results[0]![0] > 0);
});

test('runBfclAgenticArm surfaces kv search enrichment failures as tool errors', async () => {
  const item = prereq({
    id: 'memory_kv_prereq_9-student-0',
    category: 'memory_kv',
    scenario: 'student',
    involvedClasses: ['MemoryAPI_kv'],
    functions: [doc('archival_memory_key_search')],
    question: [[{ role: 'user', content: 'What is my name?' }]],
  });
  const { client, requests } = clientFrom([
    toolCall('archival_memory_key_search', { query: 'name', k: 5 }),
    contentOnly('done'),
    toolCall('archival_memory_key_search', { query: 'name', k: 5 }),
    contentOnly('{"answer": "I do not know", "context": "empty"}'),
  ]);
  const report = await runBfclAgenticArm({
    client,
    items: [item, kvScored({ scenario: 'student', possibleAnswers: ['Michael'] })],
    limitPerScenario: 1,
    kvSearchValues: true,
  });
  assert.equal(report.prereq.completed, 1);
  assert.equal(requests[1]!.messages.at(-1)!.content, 'Error during execution: division by zero');
});

test('BFCL_MEMORY_REC_SUM_LEDGER_PROMPT is pinned and resolves by preset token', () => {
  assert.ok(BFCL_MEMORY_REC_SUM_LEDGER_PROMPT.includes('compact fact lines'));
  assert.ok(BFCL_MEMORY_REC_SUM_LEDGER_PROMPT.includes('Never call memory_clear'));
  assert.equal(
    sha256(BFCL_MEMORY_REC_SUM_LEDGER_PROMPT),
    '5659ce131f0ae46e8269ecd42af3e35775fbbefd81c179fcf95fca3f2c4a66a7',
  );
  assert.equal(resolveBfclSystemPrompt('@memory_rec_sum_ledger'), BFCL_MEMORY_REC_SUM_LEDGER_PROMPT);
});

test('BFCL_MEMORY_REC_SUM_LEDGER_V2_PROMPT compacts only after overflow and is pinned', () => {
  assert.ok(BFCL_MEMORY_REC_SUM_LEDGER_V2_PROMPT.includes('Only when memory_append returns a too-long error'));
  assert.ok(BFCL_MEMORY_REC_SUM_LEDGER_V2_PROMPT.includes('At most one memory_update per user turn'));
  assert.equal(
    sha256(BFCL_MEMORY_REC_SUM_LEDGER_V2_PROMPT),
    '88a3108538a6f6f28d48f4f9b2ce700a35cf8679b0ff43ba59d65f7d7b2e5d9c',
  );
  assert.equal(resolveBfclSystemPrompt('@memory_rec_sum_ledger_v2'), BFCL_MEMORY_REC_SUM_LEDGER_V2_PROMPT);
});

test('BFCL_MEMORY_REC_SUM_LEDGER_V3_PROMPT appends short lines and compacts with replace', () => {
  assert.ok(BFCL_MEMORY_REC_SUM_LEDGER_V3_PROMPT.includes('never call memory_update'));
  assert.ok(BFCL_MEMORY_REC_SUM_LEDGER_V3_PROMPT.includes('memory_replace'));
  assert.ok(BFCL_MEMORY_REC_SUM_LEDGER_V3_PROMPT.includes('\n1. '));
  assert.equal(
    sha256(BFCL_MEMORY_REC_SUM_LEDGER_V3_PROMPT),
    '9e2348194f7527bcbbc1ddbd6ea15c3ea8d62c490c66981a2060a9f51bbf85af',
  );
  assert.equal(resolveBfclSystemPrompt('@memory_rec_sum_ledger_v3'), BFCL_MEMORY_REC_SUM_LEDGER_V3_PROMPT);
});

test('looksLikeToolCallLeak detects only serialized memory tool payloads', () => {
  assert.equal(looksLikeToolCallLeak("{'memory_update': '{\"text\": \"a\"}'}"), true);
  assert.equal(looksLikeToolCallLeak('  {"memory_append": "x"}'), true);
  assert.equal(looksLikeToolCallLeak('```{"memory_retrieve": 1}'), true);
  assert.equal(looksLikeToolCallLeak("{'answer': 'Michael', 'context': 'c'}"), false);
  assert.equal(looksLikeToolCallLeak('memory_update: x'), false);
  assert.equal(looksLikeToolCallLeak('   '), false);
});

test('a raw memory tool-call leak is re-asked once and the next answer is scored', async () => {
  const items = [prereq(), scored()];
  const scripts: Script[] = [
    toolCall('memory_append', { text: 'Name: Michael.' }),
    contentOnly('ok'),
    contentOnly("{'memory_update': '{\"text\": \"Name: Michael.\"}'}"),
    contentOnly("{'answer': 'Michael', 'context': 'Stored.'}"),
  ];
  const { client, requests } = clientFrom(scripts);
  const report = await runBfclAgenticArm({ client, items });
  assert.equal(report.passed, 1);
  assert.equal(report.failed, 0);
  assert.equal(requests.length, 4);
  const retried = requests[3]!;
  const nudges = retried.messages.filter((m) => m.role === 'user' && String(m.content).includes('raw tool-call payload'));
  assert.equal(nudges.length, 1);
  const leakAssistant = retried.messages.find((m) => m.role === 'assistant' && String(m.content).includes('memory_update'));
  assert.ok(leakAssistant !== undefined);
});
