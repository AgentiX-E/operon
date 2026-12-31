import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ASK_USER_TOOL,
  ASK_USER_TOOL_NAME,
  askUserQuestion,
  askUserRequestFromCall,
  askUserToolArguments,
  isAskUserCall,
  validateAskEnvelope,
  AskError,
} from '../../dist/agent/index.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;

const options = [
  { label: 'note.txt', value: 'note.txt' },
  { label: 'draft.txt', value: 'draft.txt', recommended: true },
];

const call = (args: unknown, name: string = ASK_USER_TOOL_NAME) => ({
  id: 'call-1',
  name,
  arguments: typeof args === 'string' ? args : JSON.stringify(args),
});

test('ASK_USER_TOOL is the frozen product descriptor for a durable question', () => {
  assert.equal(ASK_USER_TOOL_NAME, 'operon_ask_user');
  assert.equal(Object.isFrozen(ASK_USER_TOOL), true);
  const fn = ASK_USER_TOOL.function as Record<string, unknown>;
  assert.equal(fn.name, ASK_USER_TOOL_NAME);
  assert.equal(typeof fn.description, 'string');
  assert.match(fn.description as string, /suspend the task/);
  const parameters = fn.parameters as Record<string, unknown>;
  assert.deepEqual(parameters.required, ['question', 'options']);
  const properties = parameters.properties as Record<string, Record<string, unknown>>;
  assert.equal(properties.question!.type, 'string');
  assert.equal(properties.options!.minItems, 2);
  assert.equal(properties.options!.maxItems, 4);
  assert.equal(properties.metadata!.type, 'object');
  assert.equal(properties.irreversible!.type, 'boolean');
  assert.equal(Object.isFrozen(parameters.properties), true);
});

test('isAskUserCall and askUserToolArguments read the wire call shapes', () => {
  assert.equal(isAskUserCall({ name: ASK_USER_TOOL_NAME }), true);
  assert.equal(isAskUserCall({ name: 'pwd' }), false);
  assert.equal(isAskUserCall(null), false);
  assert.equal(isAskUserCall('operon_ask_user'), false);

  assert.deepEqual(askUserToolArguments(call({ question: 'q' })), { question: 'q' });
  assert.deepEqual(askUserToolArguments({ name: ASK_USER_TOOL_NAME, arguments: { question: 'q' } }), { question: 'q' });
  assert.equal(askUserToolArguments({ name: ASK_USER_TOOL_NAME, arguments: 'not json' }), null);
  assert.equal(askUserToolArguments({ name: ASK_USER_TOOL_NAME, arguments: '[1, 2]' }), null);
  assert.equal(askUserToolArguments({ name: ASK_USER_TOOL_NAME, arguments: 7 }), null);
  assert.equal(askUserToolArguments({ name: ASK_USER_TOOL_NAME }), null);
  assert.equal(askUserToolArguments(null), null);
});

test('askUserQuestion extracts the trimmed question of an AskUser call only', () => {
  assert.equal(askUserQuestion(call({ question: '  which file?  ' })), 'which file?');
  assert.equal(askUserQuestion({ name: 'pwd', arguments: '{"question":"q"}' }), null);
  assert.equal(askUserQuestion(call({ question: '   ' })), null);
  assert.equal(askUserQuestion(call({ question: 42 })), null);
  assert.equal(askUserQuestion({ name: ASK_USER_TOOL_NAME, arguments: 'not json' }), null);
  assert.equal(askUserQuestion(null), null);
});

test('askUserRequestFromCall maps a call to a closed envelope and keeps metadata generic', () => {
  const request = askUserRequestFromCall(call({ question: '  Which file should I move?  ', options }));
  assert.equal(request.title, 'Which file should I move?');
  assert.equal(request.envelope.slots[0], 'answer');
  assert.equal(request.envelope.source, 'operon://agent/ask-tool');
  assert.equal(request.envelope.blocking, false);
  assert.equal(validateAskEnvelope(request.envelope).ok, true);
  assert.equal(Object.isFrozen(request), true);
  assert.equal(Object.prototype.hasOwnProperty.call(request.envelope, 'metadata'), false);

  const withHost = askUserRequestFromCall(
    call({
      question: 'Which file?',
      options,
      slots: ['path'],
      metadata: { raisedBy: 'tool', traceId: 'model' },
      irreversible: true,
    }),
    {
      questionId: 'q-fixed',
      source: 'operon://host/worker',
      generation: 3,
      timeoutTicks: 9,
      defaultPolicy: 'safe-guess-with-assumption',
      actorScope: ['human:1'],
      metadata: { traceId: 'host', ticket: 'T-9' },
    },
  );
  assert.deepEqual(withHost.envelope.slots, ['path']);
  assert.equal(withHost.envelope.questionId, 'q-fixed');
  assert.equal(withHost.envelope.source, 'operon://host/worker');
  assert.equal(withHost.envelope.generation, 3);
  assert.equal(withHost.envelope.timeoutTicks, 9);
  assert.equal(withHost.envelope.defaultPolicy, 'safe-guess-with-assumption');
  assert.equal(withHost.envelope.irreversible, true);
  assert.deepEqual(withHost.envelope.actorScope, ['human:1']);
  assert.deepEqual(withHost.envelope.metadata, { raisedBy: 'tool', traceId: 'host', ticket: 'T-9' });

  const hostOnly = askUserRequestFromCall(call({ question: 'q', options }), { metadata: { ticket: 'T-1' } });
  assert.deepEqual(hostOnly.envelope.metadata, { ticket: 'T-1' });
  const modelOnly = askUserRequestFromCall(call({ question: 'q', options, metadata: { traceId: 't' } }));
  assert.deepEqual(modelOnly.envelope.metadata, { traceId: 't' });

  assert.throws(
    () => askUserRequestFromCall(call({ question: 'q', options }), { metadata: { bad: () => 1 } }),
    (e) => e instanceof AskError && codeOf(e) === 'E_ASK_METADATA_INVALID',
  );
  assert.throws(
    () => askUserRequestFromCall(call({ question: 'q', options, metadata: 'text' })),
    (e) => e instanceof AskError && codeOf(e) === 'E_ASK_METADATA_INVALID',
  );
  assert.throws(
    () => askUserRequestFromCall(call({ question: 'q', options, metadata: { big: 'x'.repeat(2200) } })),
    (e) => e instanceof AskError && codeOf(e) === 'E_ASK_METADATA_INVALID',
  );
});

test('askUserRequestFromCall refuses malformed calls without building half an envelope', () => {
  const isMissing = (e: unknown) => e instanceof AskError && codeOf(e) === 'E_ASK_MISSING_REQUIRED';
  assert.throws(() => askUserRequestFromCall({ name: 'pwd', arguments: '{}' }), isMissing);
  assert.throws(() => askUserRequestFromCall({ name: ASK_USER_TOOL_NAME, arguments: 'not json' }), isMissing);
  assert.throws(() => askUserRequestFromCall(call({ question: '  ' })), isMissing);
  assert.throws(() => askUserRequestFromCall(call({ question: 'which?' })), isMissing, 'options are required');
  assert.throws(() => askUserRequestFromCall(call({ question: 'which?', options: [] })), isMissing);
  assert.throws(() => askUserRequestFromCall(call({ question: 'which?', options: [options[0]] })), isMissing);
  assert.throws(
    () => askUserRequestFromCall(call({ question: 'which?', options, slots: 'path' })),
    isMissing,
  );
});
