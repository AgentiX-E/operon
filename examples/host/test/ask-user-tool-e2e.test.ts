// One host raising a durable question from a model tool turn over real HTTP.
//
// The test pins the built-in AskUser path end to end: the host offers the
// product catalog (`OPERON_BUILTIN_TOOLS`) to the model, the model calls
// `operon_ask_user`, the host executor turns the call into one closed AskUser
// envelope and asks its own port, and the answer comes back to the model as
// the tool result of the next request. A descriptor without this bridge is a
// tool the model can name and never use, so the assertions cover both the
// offered list and the answered round.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { agent as __agent, skills as __skills } from '@agentix-e/operon-runtime';
import { createToolCallCompleter } from '@agentix-e/operon-runtime';

const CANARY_API_KEY = 'sk-canary-ask-tool-0123456789abcdef';

interface ChatRequest {
  readonly authorization: string | undefined;
  readonly body: Record<string, unknown>;
}

async function startLlm(responses: readonly Record<string, unknown>[]): Promise<{
  url: string;
  requests: ChatRequest[];
  close(): Promise<void>;
}> {
  const requests: ChatRequest[] = [];
  const server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += String(chunk); });
    request.on('end', () => {
      requests.push({
        authorization: request.headers.authorization,
        body: JSON.parse(raw) as Record<string, unknown>,
      });
      const payload = responses[Math.min(requests.length - 1, responses.length - 1)] ?? {};
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

const usage = { prompt_tokens: 18, completion_tokens: 7, total_tokens: 25 };

test('a model question becomes one closed AskUser envelope and its answer returns as the tool result', async () => {
  const askCall = {
    question: 'Which file should I write the result to?',
    options: [
      { label: 'note.txt', value: 'note.txt' },
      { label: 'draft.txt', value: 'draft.txt', recommended: true },
    ],
    metadata: { trace: 'tr-290' },
  };
  const llm = await startLlm([
    {
      choices: [{
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'call_ask_1',
            type: 'function',
            function: { name: 'operon_ask_user', arguments: JSON.stringify(askCall) },
          }],
        },
        finish_reason: 'tool_calls',
      }],
      usage,
    },
    {
      choices: [{ message: { role: 'assistant', content: 'Wrote draft.txt.' }, finish_reason: 'stop' }],
      usage,
    },
  ]);
  try {
    const client = __skills.createToolCallClient({
      provider: 'deepseek',
      model: 'deepseek-chat',
      baseUrl: llm.url,
      path: '/chat/completions',
      apiKey: CANARY_API_KEY,
      timeoutMs: 2000,
      maxRetries: 0,
      maxTokens: 256,
    });
    const seen: unknown[] = [];
    const askUser = __agent.createAskUserToolExecutor({
      ask: (request) => {
        seen.push(request);
        return { optionValue: 'draft.txt', value: 'draft.txt', actor: 'session:owner' };
      },
      context: { source: 'operon://host/ask-e2e' },
    });
    const loop = __agent.createToolLoop({
      complete: createToolCallCompleter(client),
      execute: (call, context) => askUser(call, context),
      tools: [...__agent.OPERON_BUILTIN_TOOLS],
      limits: { maxSteps: 4 },
    });
    const result = await loop.run({ messages: [{ role: 'user', content: 'Save the summary somewhere.' }] });

    assert.equal(result.endedBy, 'answer');
    assert.equal(result.answer, 'Wrote draft.txt.');
    assert.equal(result.toolCalls, 1);
    assert.equal(result.rounds, 1);
    assert.equal(result.failed, 0);

    // The offered list is the product catalog: the question tool is reachable.
    assert.equal(llm.requests.length, 2);
    const offered = (llm.requests[0]!.body.tools as Array<Record<string, unknown>>);
    assert.equal(offered.length, 1);
    assert.deepEqual(offered.map((tool) => (tool.function as Record<string, unknown>).name), ['operon_ask_user']);
    assert.equal(llm.requests[0]!.body.tool_choice, 'auto');

    // One closed envelope reached the host port.
    assert.equal(seen.length, 1);
    const request = seen[0] as { title: string; envelope: Record<string, unknown> };
    assert.equal(request.title, askCall.question);
    assert.equal(request.envelope.source, 'operon://host/ask-e2e');
    assert.deepEqual(request.envelope.metadata, { trace: 'tr-290' });
    assert.equal(__agent.validateAskEnvelope(request.envelope).ok, true);
    assert.deepEqual(request.envelope.slots, ['answer']);
    assert.equal(request.envelope.blocking, false);

    // The answer is the tool result the model reads on the second round.
    const secondMessages = llm.requests[1]!.body.messages as Array<Record<string, unknown>>;
    const toolMessage = secondMessages.find((message) => message.role === 'tool');
    assert.ok(toolMessage);
    assert.equal(toolMessage.tool_call_id, 'call_ask_1');
    const content = JSON.parse(String(toolMessage.content)) as {
      ok: boolean;
      content: { asked: boolean; questionId: string; answer: Record<string, unknown> };
    };
    assert.equal(content.ok, true);
    assert.equal(content.content.asked, true);
    assert.equal(content.content.questionId, request.envelope.questionId);
    assert.deepEqual(content.content.answer, { optionValue: 'draft.txt', value: 'draft.txt', actor: 'session:owner' });
    assert.equal(JSON.stringify(result).includes(CANARY_API_KEY), false);
  } finally {
    await llm.close();
  }
});
