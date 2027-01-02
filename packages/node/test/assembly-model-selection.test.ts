import test from 'node:test';
import assert from 'node:assert/strict';
import { MODEL_SELECT_SCHEMA, MODEL_SELECT_ERRORS } from '@agentix-e/operon-specs';
import { skills as __skills } from '@agentix-e/operon-runtime';
import {
  createNodeModelSelector, createOpenAICompatibleModelAdvisor,
} from '../dist/index.js';

const candidates = [
  {
    id: 'local-a', modelId: 'local-model-a', available: true,
    costTier: 0, qualityTier: 4, latencyMs: 100, capabilities: ['caption'], remote: false,
  },
  {
    id: 'local-b', modelId: 'local-model-b', available: true,
    costTier: 0, qualityTier: 3, latencyMs: 80, capabilities: ['caption'], remote: false,
  },
  {
    id: 'remote', modelId: 'remote-model', available: true,
    costTier: 2, qualityTier: 5, latencyMs: 200, capabilities: ['caption', 'ocr'], remote: true,
  },
];

const request = {
  kind: 'vision',
  candidates,
  constraints: { offline: true },
  features: { kind: 'visual', textLength: 100, chunks: 2, images: 3, hasImages: true },
};

const reply = (content: string) => ({
  status: 200,
  text: async () => JSON.stringify({
    choices: [{ finish_reason: 'stop', message: { content } }],
  }),
});

test('node selector matches the runtime default path field by field without an advisor', async () => {
  const nodeSelector = createNodeModelSelector({});
  const runtimeSelector = __skills.createModelSelector({});
  const viaNode = await nodeSelector.select(request);
  const viaRuntime = await runtimeSelector.select(request);
  assert.deepEqual(viaNode, viaRuntime);
  assert.equal(viaNode.schema, MODEL_SELECT_SCHEMA);
  assert.equal(viaNode.kind, 'vision');
  assert.equal(viaNode.chosenId, 'local-a');
  assert.deepEqual(viaNode.fallbackIds, ['local-b']);
  assert.equal(viaNode.source, 'heuristic');
  assert.equal(viaNode.advisorId, undefined);
  assert.equal(JSON.stringify(viaNode), JSON.stringify(viaRuntime));
  assert.deepEqual(nodeSelector.stats(), {
    calls: 1, hits: 0, misses: 1, advisorCalls: 0, fallbacks: 0,
  });
});

test('node selector performs zero network calls when no advisor is configured', async () => {
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('network must not be touched');
  }) as typeof fetch;
  try {
    const selector = createNodeModelSelector({});
    const plan = await selector.select(request);
    assert.equal(plan.source, 'heuristic');
    assert.equal(fetchCalls, 0);
    assert.equal(selector.stats().advisorCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('node advisor drives the selector over a replayed gateway exchange', async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const advisor = createOpenAICompatibleModelAdvisor({
    baseUrl: 'https://gateway.example.test',
    apiKey: 'sk-test',
    model: 'deepseek-chat',
    fetchImpl: async (_url: string, init: Record<string, unknown>) => {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return reply('{"chosenId":"local-b","reason":"cheaper fast local"}');
    },
  });
  const selector = createNodeModelSelector({ advisor });
  const plan = await selector.select(request);
  assert.equal(plan.source, 'llm');
  assert.equal(plan.advisorId, 'openai-compatible-advisor');
  assert.equal(plan.chosenId, 'local-b');
  assert.deepEqual(plan.fallbackIds, ['local-a']);
  assert.equal(plan.reason, 'cheaper fast local');
  assert.equal(plan.confidence, 0.5);
  assert.equal(bodies.length, 1);
  const payload = JSON.parse(
    (bodies[0]!.messages as Array<{ role: string; content: string }>)[1]!.content,
  ) as { candidates: Array<{ id: string }> };
  assert.deepEqual(payload.candidates.map((candidate) => candidate.id), ['local-a', 'local-b']);
  assert.deepEqual(selector.stats(), {
    calls: 1, hits: 0, misses: 1, advisorCalls: 1, fallbacks: 0,
  });
});

test('advisor hits are cached by request hash while advisor choices are replayed deterministically', async () => {
  let advisorCalls = 0;
  const advisor = createOpenAICompatibleModelAdvisor({
    baseUrl: 'https://gateway.example.test',
    apiKey: 'sk-test',
    model: 'deepseek-chat',
    fetchImpl: async () => {
      advisorCalls += 1;
      return reply('{"chosenId":"local-b"}');
    },
  });
  const selector = createNodeModelSelector({ advisor });
  const first = await selector.select(request);
  const second = await selector.select(request);
  assert.deepEqual(first, second);
  assert.equal(advisorCalls, 1);
  assert.deepEqual(selector.stats(), {
    calls: 2, hits: 1, misses: 1, advisorCalls: 1, fallbacks: 0,
  });
});

test('advisor failures and invalid choices fall back to the heuristic plan', async () => {
  const cases: Array<[string, () => Promise<{ status: number; text(): Promise<string> }>, RegExp]> = [
    ['advisor-invalid-plan', async () => reply('{"chosenId":"not-a-candidate"}'), /heuristic:/],
    ['advisor-error', async () => { throw new Error('gateway down'); }, /heuristic:/],
    ['advisor-timeout', async () => new Promise(() => {}), /heuristic:/],
  ];
  for (const [label, fetchImpl, reason] of cases) {
    const advisor = createOpenAICompatibleModelAdvisor({
      baseUrl: 'https://gateway.example.test',
      apiKey: 'sk-test',
      model: 'deepseek-chat',
      timeoutMs: 15,
      fetchImpl,
    });
    const selector = createNodeModelSelector({ advisor, advisorTimeoutMs: 10 });
    const plan = await selector.select({ ...request, features: { ...request.features, textLength: label.length } });
    assert.equal(plan.source, 'heuristic');
    assert.equal(plan.fallback, label);
    assert.match(plan.reason, reason);
    assert.equal(selector.stats().fallbacks, 1);
  }
});

test('node model selector surfaces request errors with structured details', async () => {
  const selector = createNodeModelSelector({});
  await assert.rejects(
    () => selector.select({ kind: 'vision', candidates: [] }),
    (error: unknown) => (error as { code?: string }).code === MODEL_SELECT_ERRORS.REQUEST
      && (error as { detail?: string }).detail === 'empty-candidates',
  );
  await assert.rejects(
    () => selector.select({ kind: 'vision', candidates, constraints: { offline: true, minQualityTier: 5 } }),
    (error: unknown) => (error as { detail?: string }).detail === 'no-eligible-candidate',
  );
  const bindingSelector = createNodeModelSelector({});
  const binding = await __skills.selectModelBinding(bindingSelector, {
    name: 'vision',
    request: { ...request, candidates, constraints: {} },
  });
  assert.equal(binding.slot, 'vision');
  assert.equal(binding.chosenId, 'remote');
  assert.equal(binding.modelId, 'remote-model');
});
