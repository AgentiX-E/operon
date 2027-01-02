import test from 'node:test';
import assert from 'node:assert/strict';
import { MODEL_ADVISOR_ERRORS, MODEL_SELECT_ERRORS } from '@agentix-e/operon-specs';
import {
  MODEL_ADVISOR_DEFAULTS, ModelAdvisorError, createNodeModelSelector,
  createOpenAICompatibleModelAdvisor,
} from '../dist/index.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
const expectAdvisor = (fn: () => unknown, pattern: RegExp): void => {
  assert.throws(fn, (error: unknown) => error instanceof ModelAdvisorError
    && codeOf(error) === MODEL_ADVISOR_ERRORS.ADVISOR && pattern.test(error.message));
};
const expectAdvisorReject = async (fn: () => unknown, pattern: RegExp): Promise<void> => {
  await assert.rejects(async () => { await fn(); }, (error: unknown) => error instanceof ModelAdvisorError
    && codeOf(error) === MODEL_ADVISOR_ERRORS.ADVISOR && pattern.test(error.message));
};

const candidates = [
  {
    id: 'local', modelId: 'local-model', available: true,
    costTier: 0, qualityTier: 3, latencyMs: 100, capabilities: ['caption'], remote: false,
  },
  {
    id: 'remote', modelId: 'remote-model', available: true,
    costTier: 1, qualityTier: 4, latencyMs: 200, capabilities: ['caption', 'ocr'], remote: true,
  },
];

const reply = (content: string, extras: Record<string, unknown> = {}) => ({
  status: 200,
  text: async () => JSON.stringify({
    choices: [{ finish_reason: 'stop', message: { content }, ...extras }],
  }),
});

const request = {
  kind: 'vision' as const,
  candidates,
  constraints: { maxCostTier: 1 },
  features: { kind: 'visual', textLength: 10, chunks: 1, images: 2, hasImages: true },
};

test('advisor validates options and request shapes', async () => {
  assert.equal(MODEL_ADVISOR_DEFAULTS.maxTokens, 300);
  assert.equal(MODEL_ADVISOR_DEFAULTS.timeoutMs, 30000);
  for (const [options, pattern] of [
    [null, /options must be an object/],
    [[], /options must be an object/],
    [{ extra: 1, baseUrl: 'https://x.test', apiKey: 'k', model: 'm' }, /unknown field extra/],
    [{ id: '', baseUrl: 'https://x.test', apiKey: 'k', model: 'm' }, /id must be a non-empty string/],
    [{ baseUrl: '', apiKey: 'k', model: 'm' }, /baseUrl must be a non-empty string/],
    [{ baseUrl: 'https://x.test', apiKey: 'k', model: '' }, /model must be a non-empty string/],
    [{ baseUrl: 'https://x.test', apiKey: 7, model: 'm' }, /apiKey must be a string or a resolver function/],
    [{ baseUrl: 'https://x.test', apiKey: '  ', model: 'm' }, /apiKey must not be empty/],
    [{ baseUrl: 'https://x.test', apiKey: 'k', model: 'm', path: 'chat' }, /path must start with/],
    [{ baseUrl: 'https://x.test', apiKey: 'k', model: 'm', path: '/chat#frag' }, /path must start with/],
    [{ baseUrl: 'https://x.test', apiKey: 'k', model: 'm', timeoutMs: 0 }, /timeoutMs must be an integer/],
    [{ baseUrl: 'https://x.test', apiKey: 'k', model: 'm', maxTokens: 0 }, /maxTokens must be an integer/],
    [{ baseUrl: 'https://x.test', apiKey: 'k', model: 'm', fetchImpl: 7 }, /fetchImpl must be a function/],
  ] as Array<[unknown, RegExp]>) {
    expectAdvisor(() => createOpenAICompatibleModelAdvisor(options), pattern);
  }
  const advisor = createOpenAICompatibleModelAdvisor({
    baseUrl: 'https://llm.example.test', apiKey: 'k', model: 'm',
  });
  assert.equal(advisor.id, 'openai-compatible-advisor');
  assert.equal(Object.isFrozen(advisor), true);
  await expectAdvisorReject(() => advisor.advise(null as never), /request must be an object/);
  await expectAdvisorReject(
    () => advisor.advise({ kind: 'vision', candidates: [] } as never),
    /invalid model advisor request/,
  );
});

test('advisor posts temperature 0 JSON and accepts a chosen id with reason', async () => {
  const calls: Array<{ url: string; init: Record<string, unknown> }> = [];
  const advisor = createOpenAICompatibleModelAdvisor({
    id: 'custom-advisor',
    baseUrl: 'https://llm.example.test/v1/',
    path: '/chat/completions',
    apiKey: 'sk-advice',
    model: 'deepseek-chat',
    maxTokens: 128,
    timeoutMs: 1000,
    fetchImpl: async (url: string, init: Record<string, unknown>) => {
      calls.push({ url, init });
      return reply('{"chosenId":"remote","reason":"higher quality"}');
    },
  });
  assert.equal(advisor.id, 'custom-advisor');
  const advice = await advisor.advise(request) as { chosenId: string; reason?: string };
  assert.equal(advice.chosenId, 'remote');
  assert.equal(advice.reason, 'higher quality');
  assert.equal(Object.isFrozen(advice), true);
  assert.equal(calls[0]!.url, 'https://llm.example.test/v1/chat/completions');
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers.authorization, 'Bearer sk-advice');
  const body = JSON.parse(String(calls[0]!.init.body)) as {
    model: string; temperature: number; max_tokens: number;
    messages: Array<{ role: string; content: string }>;
  };
  assert.equal(body.model, 'deepseek-chat');
  assert.equal(body.temperature, 0);
  assert.equal(body.max_tokens, 128);
  const payload = JSON.parse(body.messages[1]!.content) as Record<string, unknown>;
  assert.equal(payload.kind, 'vision');
  assert.deepEqual(payload.constraints, { maxCostTier: 1 });
  assert.equal((payload.candidates as Array<Record<string, unknown>>)[0]!.modelId, 'local-model');
  assert.ok(payload.features !== undefined);
});

test('advisor accepts replies without reason and minimal requests without constraints', async () => {
  let seenPayload = '';
  const advisor = createOpenAICompatibleModelAdvisor({
    baseUrl: 'https://llm.example.test',
    apiKey: () => 'sk-resolved',
    model: 'm',
    fetchImpl: async (_url: string, init: Record<string, unknown>) => {
      seenPayload = (JSON.parse(String(init.body)) as { messages: Array<{ content: string }> }).messages[1]!.content;
      return reply('{"chosenId":"local"}');
    },
  });
  const advice = await advisor.advise({ kind: 'distill', candidates });
  assert.deepEqual(advice, { chosenId: 'local' });
  const payload = JSON.parse(seenPayload) as Record<string, unknown>;
  assert.equal('constraints' in payload, false);
  assert.equal('features' in payload, false);
});

test('advisor rejects malformed advice shapes and invalid content', async () => {
  const advisorFor = (content: string) => createOpenAICompatibleModelAdvisor({
    baseUrl: 'https://llm.example.test',
    apiKey: 'k',
    model: 'm',
    fetchImpl: async () => reply(content),
  });
  for (const [content, pattern] of [
    ['no json', /not a JSON object/],
    ['{ bad }', /not valid JSON/],
    ['[1]', /not a JSON object/],
    ['{"chosenId":"local","extra":1}', /unknown field extra/],
    ['{"chosenId":""}', /needs a chosenId/],
    ['{"chosenId":"local","reason":7}', /reason must be a non-empty string/],
    ['{"chosenId":"local","reason":"   "}', /reason must be a non-empty string/],
  ] as Array<[string, RegExp]>) {
    await expectAdvisorReject(() => advisorFor(content).advise(request), pattern);
  }
});

test('advisor redacts secrets and maps transport, timeout and envelope failures', async () => {
  const failing = createOpenAICompatibleModelAdvisor({
    baseUrl: 'https://llm.example.test',
    apiKey: 'sk-top-secret',
    model: 'm',
    fetchImpl: async () => { throw new Error('denied sk-top-secret'); },
  });
  await expectAdvisorReject(() => failing.advise(request), /request failed: denied \*\*\*/);

  const emptyResolver = createOpenAICompatibleModelAdvisor({
    baseUrl: 'https://llm.example.test',
    apiKey: () => '',
    model: 'm',
    fetchImpl: async () => reply('{"chosenId":"local"}'),
  });
  await expectAdvisorReject(() => emptyResolver.advise(request), /resolver returned no key/);

  const slow = createOpenAICompatibleModelAdvisor({
    baseUrl: 'https://llm.example.test',
    apiKey: 'k',
    model: 'm',
    timeoutMs: 10,
    fetchImpl: async () => new Promise(() => {}),
  });
  await expectAdvisorReject(() => slow.advise(request), /timed out after 10ms/);

  const envelopeFor = (response: { status: number; text(): Promise<string> }) => createOpenAICompatibleModelAdvisor({
    baseUrl: 'https://llm.example.test',
    apiKey: 'k',
    model: 'm',
    fetchImpl: async () => response,
  });
  await expectAdvisorReject(
    () => envelopeFor({ status: 429, text: async () => '{}' }).advise(request),
    /returned HTTP 429/,
  );
  await expectAdvisorReject(
    () => envelopeFor({ status: 200, text: async () => 'nope' }).advise(request),
    /returned invalid JSON/,
  );
  await expectAdvisorReject(
    () => envelopeFor({ status: 200, text: async () => '{"choices":[]}' }).advise(request),
    /has no choices/,
  );
  await expectAdvisorReject(
    () => envelopeFor({ status: 200, text: async () => '{"choices":[null]}' }).advise(request),
    /has no choices/,
  );
  await expectAdvisorReject(
    () => envelopeFor({
      status: 200,
      text: async () => JSON.stringify({
        choices: [{ finish_reason: 'length', message: { content: '{"chosenId":"local"}' } }],
      }),
    }).advise(request),
    /was truncated/,
  );
  await expectAdvisorReject(
    () => envelopeFor({
      status: 200,
      text: async () => JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 1 } }] }),
    }).advise(request),
    /has no text content/,
  );
});

test('node model selector wrapper creates a working selector', async () => {
  const selector = createNodeModelSelector({});
  const plan = await selector.select(request);
  assert.equal(plan.source, 'heuristic');
  assert.equal(plan.chosenId, 'remote');
  assert.equal(selector.stats().calls, 1);
  assert.throws(
    () => createNodeModelSelector('bad' as never),
    (error: unknown) => codeOf(error) === MODEL_SELECT_ERRORS.REQUEST,
  );
});
