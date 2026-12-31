import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_RUNNER_SCHEMA, COMPOSE_ERRORS, ComposeError, agent as __agent, createAgentRunner,
} from '../../dist/index.js';
import type { ToolLoopCompletion, ToolLoopRequest } from '../../dist/index.js';
const { OPERON_BUILTIN_TOOLS } = __agent;

const TOOL = (name: string) => ({
  type: 'function',
  function: {
    name,
    description: `host tool ${name}`,
    parameters: { type: 'object', properties: {} },
  },
});

const ASK_ARGS = {
  question: 'Which environment should I deploy to?',
  options: [
    { label: 'staging', value: 'staging' },
    { label: 'production', value: 'production', recommended: true },
  ],
};

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;

/** A scripted completion port: each entry is one model reply, in order. */
function scripted(replies: readonly ToolLoopCompletion[]) {
  const requests: ToolLoopRequest[] = [];
  const complete = (request: ToolLoopRequest): ToolLoopCompletion => {
    requests.push(request);
    return replies[Math.min(requests.length - 1, replies.length - 1)]!;
  };
  return { complete, requests };
}

test('createAgentRunner rejects malformed options before a turn starts', () => {
  const base = { complete: () => ({ content: 'ok' }), limits: { maxSteps: 4 } };
  const bad = (options: unknown): string | undefined => {
    try {
      createAgentRunner(options as never);
      return undefined;
    } catch (error) {
      assert.equal(error instanceof ComposeError, true);
      return codeOf(error);
    }
  };

  assert.equal(bad(null), COMPOSE_ERRORS.E_COMPOSE_AGENT_RUN_INPUT);
  assert.equal(bad({ limits: { maxSteps: 4 } }), COMPOSE_ERRORS.E_COMPOSE_AGENT_RUN_INPUT);
  assert.equal(bad({ limits: { maxSteps: 4 }, client: {} }), COMPOSE_ERRORS.E_COMPOSE_AGENT_RUN_INPUT);
  assert.equal(bad({ ...base, ask: 'yes' }), COMPOSE_ERRORS.E_COMPOSE_AGENT_RUN_INPUT);
  assert.equal(bad({ ...base, askContext: 'ctx' }), COMPOSE_ERRORS.E_COMPOSE_AGENT_RUN_INPUT);
  assert.equal(bad({ ...base, tools: {} }), COMPOSE_ERRORS.E_COMPOSE_AGENT_RUN_INPUT);
  assert.equal(bad({ ...base, tools: ['x'] }), COMPOSE_ERRORS.E_COMPOSE_AGENT_RUN_INPUT);
  assert.equal(bad({ ...base, tools: [{ descriptor: {}, run: () => 1 }] }),
    COMPOSE_ERRORS.E_COMPOSE_AGENT_RUN_INPUT);
  assert.equal(bad({ ...base, tools: [{ descriptor: { function: { name: '', description: 'd' } }, run: () => 1 }] }),
    COMPOSE_ERRORS.E_COMPOSE_AGENT_RUN_INPUT);
  assert.equal(bad({ ...base, tools: [{ descriptor: { function: { name: 'x', description: '' } }, run: () => 1 }] }),
    COMPOSE_ERRORS.E_COMPOSE_AGENT_RUN_INPUT);
  assert.equal(bad({ ...base, tools: [{ descriptor: TOOL('x'), run: 'no' }] }),
    COMPOSE_ERRORS.E_COMPOSE_AGENT_RUN_INPUT);
  assert.equal(bad({ ...base, tools: [{ descriptor: TOOL('x'), run: () => 1 }, { descriptor: TOOL('x'), run: () => 1 }] }),
    COMPOSE_ERRORS.E_COMPOSE_AGENT_RUN_INPUT);
  assert.equal(bad({ ...base, tools: [{ descriptor: TOOL('operon_ask_user'), run: () => 1 }] }),
    COMPOSE_ERRORS.E_COMPOSE_AGENT_RUN_INPUT);
  // A complete() port wins over a client object on the same options object.
  assert.equal(bad({ ...base, client: {} }), undefined);
});

test('the offered catalogue is built from the ask port and host tools', () => {
  const complete = () => ({ content: 'no tools' });
  const chatOnly = createAgentRunner({ complete, limits: { maxSteps: 2 } });
  assert.equal(chatOnly.schema, AGENT_RUNNER_SCHEMA);
  assert.deepEqual([...chatOnly.offeredTools], []);
  assert.equal(Object.isFrozen(chatOnly.offeredTools), true);

  const asking = createAgentRunner({ complete, ask: () => 'staging', limits: { maxSteps: 2 } });
  assert.deepEqual([...asking.offeredTools], [...OPERON_BUILTIN_TOOLS]);

  const withTool = createAgentRunner({
    complete,
    ask: () => 'staging',
    tools: [{ descriptor: TOOL('describe_env'), run: () => ({ env: 'staging' }) }],
    limits: { maxSteps: 2 },
  });
  assert.deepEqual(withTool.offeredTools.map((tool) => (tool as { function: { name: string } }).function.name),
    ['operon_ask_user', 'describe_env']);
});

test('a runner runs a host tool and the built-in ask tool in one turn', async () => {
  const done = { content: 'Deployed to staging.' };
  const turn = scripted([
    {
      calls: [
        { id: 'c1', name: 'describe_env', arguments: '{"cluster":"eu"}' },
        { id: 'c2', name: 'operon_ask_user', arguments: JSON.stringify(ASK_ARGS) },
      ],
    },
    done,
  ]);
  const seen: Array<{ request: unknown; context: unknown }> = [];
  const runner = createAgentRunner({
    complete: turn.complete,
    ask: (request) => {
      seen.push({ request, context: null });
      return { questionId: (request as { envelope: { questionId: string } }).envelope.questionId, value: 'staging' };
    },
    askContext: { source: 'operon://host/runner' },
    tools: [{
      descriptor: TOOL('describe_env'),
      run: (args, context) => {
        seen.push({ request: args, context });
        return { env: 'staging', cluster: args.cluster };
      },
    }],
    limits: { maxSteps: 4 },
  });

  const result = await runner.run({ messages: [{ role: 'user', content: 'Deploy the service.' }] });
  assert.equal(result.endedBy, 'answer');
  assert.equal(result.answer, 'Deployed to staging.');
  assert.equal(result.toolCalls, 2);
  assert.equal(result.failed, 0);

  // Both calls ran: the host tool with its parsed arguments and loop context,
  // then the ask tool through the host port with the product envelope.
  assert.equal(seen.length, 2);
  const hostCall = seen[0]!;
  assert.deepEqual(hostCall.request, { cluster: 'eu' });
  assert.equal((hostCall.context as { callId: string }).callId, 'c1');
  assert.equal((hostCall.context as { step: number }).step, 0);
  const askCall = seen[1]!.request as { title: string; envelope: Record<string, unknown> };
  assert.equal(askCall.title, ASK_ARGS.question);
  assert.equal(askCall.envelope.source, 'operon://host/runner');

  // The first request offered the catalogue and left the choice to the model.
  const first = turn.requests[0]!;
  assert.equal(first.toolChoice, 'auto');
  assert.deepEqual((first.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name),
    ['operon_ask_user', 'describe_env']);

  // The tool results reached the model as one tool message per call.
  const toolMessages = turn.requests[1]!.messages.filter((message) => message.role === 'tool');
  assert.equal(toolMessages.length, 2);
  assert.match(toolMessages[0]!.content, /staging/);
  assert.match(toolMessages[1]!.content, /"asked":true/);

  const stats = runner.stats();
  assert.equal(stats.runs, 1);
  assert.equal(stats.toolCalls, 2);
  assert.equal(stats.failed, 0);
});

test('a call the runner does not offer is refused back to the model', async () => {
  const turn = scripted([
    {
      calls: [
        { id: 'c1', name: 'operon_ask_user', arguments: JSON.stringify(ASK_ARGS) },
        { id: 'c2', name: 'delete_everything', arguments: '{}' },
      ],
    },
    { content: 'I could not do that.' },
  ]);
  const runner = createAgentRunner({ complete: turn.complete, limits: { maxSteps: 4 } });
  const result = await runner.run({ messages: [{ role: 'user', content: 'Clean up.' }] });
  assert.equal(result.failed, 2);
  assert.equal(result.endedBy, 'answer');
  const toolMessages = turn.requests[1]!.messages.filter((message) => message.role === 'tool');
  for (const message of toolMessages) {
    assert.match(message.content, new RegExp(COMPOSE_ERRORS.E_COMPOSE_AGENT_TOOL_UNKNOWN));
  }
  // With no ask port, the built-in ask tool was never advertised.
  assert.deepEqual([...turn.requests[0]!.tools], []);
});

test('a runner forwards every loop policy option it is given', async () => {
  const turn = scripted([{ content: 'drawled' }]);
  const runner = createAgentRunner({
    complete: turn.complete,
    ask: () => 'staging',
    askContext: { source: 'operon://host/policy' },
    tools: [{ descriptor: TOOL('describe_env'), run: () => ({ env: 'staging' }) }],
    limits: { maxSteps: 3, reserveSteps: 1 },
    turnPolicy: 'first_step_required',
    guard: false,
    fidelity: false,
    guidance: 'none',
    observability: null,
    ids: { runId: 'run-1', traceId: 'trace-1', spanId: 'span-1' },
  });
  const result = await runner.run({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(result.answer, 'drawled');
  // A required first turn and `guidance: none` both show up on the request.
  assert.equal(turn.requests[0]!.toolChoice, 'required');
  assert.equal(turn.requests[0]!.messages[0]!.role, 'user');
});

test('a runner accepts an OpenAI-compatible client and rejects a bad run input', async () => {
  const calls: unknown[] = [];
  const client = {
    call: async (request: unknown) => {
      calls.push(request);
      return { content: 'answered', calls: [], finishReason: 'stop' };
    },
  };
  const runner = createAgentRunner({ client, limits: { maxSteps: 3 } });
  const result = await runner.run({ messages: [{ role: 'user', content: 'Hello.' }] });
  assert.equal(result.answer, 'answered');
  assert.equal(calls.length, 1);

  await assert.rejects(
    async () => runner.run({ messages: null } as never),
    (error: unknown) => error instanceof ComposeError
      && (error as ComposeError).code === COMPOSE_ERRORS.E_COMPOSE_AGENT_RUN_INPUT,
  );
});
