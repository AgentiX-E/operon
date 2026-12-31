import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ASK_USER_TOOL,
  ASK_USER_TOOL_NAME,
  AskError,
  OPERON_BUILTIN_TOOLS,
  OPERON_BUILTIN_TOOL_NAMES,
  createAskUserToolExecutor,
  validateAskEnvelope,
} from '../../dist/agent/index.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;

const call = (args: unknown = {
  question: 'Which file should I write?',
  options: [
    { label: 'note.txt', value: 'note.txt' },
    { label: 'draft.txt', value: 'draft.txt', recommended: true },
  ],
  metadata: { trace: 'tr-1' },
}) => ({ id: 'call-1', name: ASK_USER_TOOL_NAME, arguments: args as Record<string, unknown> });

test('the built-in catalog is the frozen product tool list', () => {
  assert.equal(Object.isFrozen(OPERON_BUILTIN_TOOL_NAMES), true);
  assert.equal(Object.isFrozen(OPERON_BUILTIN_TOOLS), true);
  assert.deepEqual([...OPERON_BUILTIN_TOOL_NAMES], [ASK_USER_TOOL_NAME]);
  assert.equal(OPERON_BUILTIN_TOOLS.length, 1);
  assert.equal(OPERON_BUILTIN_TOOLS[0], ASK_USER_TOOL);
});

test('the AskUser executor maps a model call to one closed envelope and returns the answer', async () => {
  const requests: unknown[] = [];
  const calls: unknown[] = [];
  const execute = createAskUserToolExecutor({
    ask: async (request, rawCall) => {
      requests.push(request);
      calls.push(rawCall);
      return { optionValue: 'draft.txt', value: 'draft.txt' };
    },
    context: { source: 'operon://host/assistant', metadata: { host: 'assistant' } },
  });
  const result = await execute(call());
  assert.equal(requests.length, 1);
  assert.deepEqual(calls, [call()]);
  const request = requests[0] as { title: string; envelope: Record<string, unknown> };
  assert.equal(request.title, 'Which file should I write?');
  assert.equal(request.envelope.source, 'operon://host/assistant');
  assert.deepEqual(request.envelope.metadata, { trace: 'tr-1', host: 'assistant' });
  assert.equal(validateAskEnvelope(request.envelope).ok, true);
  assert.equal(result.asked, true);
  assert.equal(result.questionId, request.envelope.questionId);
  assert.deepEqual(result.answer, { optionValue: 'draft.txt', value: 'draft.txt' });
  assert.equal(Object.isFrozen(result), true);
});

test('the executor defaults its envelope source and accepts a synchronous ask port', async () => {
  const execute = createAskUserToolExecutor({ ask: () => 'note.txt' });
  const result = await execute(call({ question: 'Which file?', options: [
    { label: 'a', value: 'a' }, { label: 'b', value: 'b' },
  ] }));
  assert.equal(result.answer, 'note.txt');
});

test('the executor refuses a missing port and a call naming another tool before raising a question', async () => {
  for (const bad of [null, undefined, {}, { ask: 'x' }]) {
    assert.throws(
      () => createAskUserToolExecutor(bad as never),
      (error: unknown) => error instanceof AskError && codeOf(error) === 'E_ASK_MISSING_REQUIRED',
    );
  }
  let asked = 0;
  const execute = createAskUserToolExecutor({ ask: () => { asked += 1; return 'x'; } });
  await assert.rejects(execute({ id: 'call-2', name: 'get_weather', arguments: {} }), (error: unknown) => {
    return error instanceof AskError && codeOf(error) === 'E_ASK_MISSING_REQUIRED';
  });
  assert.equal(asked, 0);
});

test('the executor refuses a port that resolves without an answer and propagates a port failure', async () => {
  const silent = createAskUserToolExecutor({ ask: () => undefined });
  await assert.rejects(silent(call()), (error: unknown) => {
    return error instanceof AskError && codeOf(error) === 'E_ASK_MISSING_REQUIRED';
  });
  const failing = createAskUserToolExecutor({ ask: () => { throw new Error('user went away'); } });
  await assert.rejects(failing(call()), /user went away/);
});
