import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SKILLS_AI_MODES, createDemoModelRouter, createDemoVisionHost, createDemoSkillSteward, describeVisualFrames,
} from '../dist/index.js';

test('describeVisualFrames summarizes frames through the product visual extractor', () => {
  assert.deepEqual([...SKILLS_AI_MODES], ['local', 'remote']);
  const summary = describeVisualFrames([
    { caption: 'first frame', labels: ['a'] },
    { annotation: { schema: 'operon.vision.annotation/1', providerId: 'p', capabilities: ['caption'], caption: 'first frame' } },
    'third frame',
  ]);
  assert.deepEqual([...summary.lines], ['first frame\na', 'first frame', 'third frame']);
  assert.equal(summary.first, 'first frame\na');
  const record = summary.resource as { kind: string; chunks: unknown[] };
  assert.equal(record.kind, 'visual');
  assert.equal(record.chunks.length, 4);
  assert.throws(
    () => describeVisualFrames([]),
    (error: unknown) => (error as { code?: string }).code === 'E_INGEST_EMPTY',
  );
});

test('createDemoModelRouter runs the heuristic path without credentials', async () => {
  const defaultRouter = await createDemoModelRouter();
  assert.equal((defaultRouter.binding as { chosenId: string }).chosenId, 'local-vision');
  const partialBase = await createDemoModelRouter({ OPERON_MODEL_BASE_URL: 'https://gateway.example.test' });
  assert.equal((partialBase.binding as { chosenId: string }).chosenId, 'local-vision');
  const partialKey = await createDemoModelRouter({
    OPERON_MODEL_BASE_URL: 'https://gateway.example.test',
    OPERON_MODEL_API_KEY: 'sk-demo',
  });
  assert.equal((partialKey.binding as { chosenId: string }).chosenId, 'local-vision');
  const router = await createDemoModelRouter({});
  const binding = router.binding as {
    slot: string; chosenId: string; modelId: string; plan: Record<string, unknown>;
  };
  assert.equal(binding.slot, 'vision');
  assert.equal(binding.chosenId, 'local-vision');
  assert.equal(binding.modelId, 'florence-2-base-ft');
  assert.equal(binding.plan.source, 'heuristic');
  assert.equal((router.features as { hasImages: boolean }).hasImages, true);
  assert.equal((router.heuristic as { chosenId: string }).chosenId, 'local-vision');
});

test('createDemoModelRouter wires the OpenAI-compatible advisor when gateway env is present', async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async () => {
    requests += 1;
    throw new Error('gateway offline');
  }) as typeof fetch;
  try {
    const router = await createDemoModelRouter({
      OPERON_MODEL_BASE_URL: 'https://gateway.example.test',
      OPERON_MODEL_API_KEY: 'sk-demo',
      OPERON_MODEL: 'deepseek-chat',
    });
    const binding = router.binding as { chosenId: string; plan: Record<string, unknown> };
    assert.equal(binding.chosenId, 'local-vision');
    assert.equal(binding.plan.source, 'heuristic');
    assert.equal(requests, 1);
    assert.equal((router.selector as { stats(): { advisorCalls: number; fallbacks: number } }).stats().fallbacks, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('createDemoVisionHost constructs a provider and selector pair', () => {
  const host = createDemoVisionHost({
    baseUrl: 'https://llm.example.test',
    apiKey: 'sk-demo',
    model: 'vision-m',
  });
  assert.equal((host.provider as { id: string }).id, 'openai-compatible-vision');
  assert.equal((host.registry as { list(): unknown[] }).list().length, 1);
  assert.equal(typeof (host.selector as { select: unknown }).select, 'function');
});


test('createDemoSkillSteward wires the switch and dispatcher over the demo wiki', () => {
  const disabled = createDemoSkillSteward();
  const offSteward = disabled.steward as {
    consider(input: Record<string, unknown>): { action: string };
    setEnabled(value: boolean): Record<string, unknown>;
  };
  assert.equal(offSteward.consider({ query: 'sample' }).action, 'disabled');
  const enabled = createDemoSkillSteward({ env: { OPERON_PROACTIVE_SKILLS: 'on' }, now: () => 5 });
  const steward = enabled.steward as {
    consider(input: Record<string, unknown>): { action: string; suggestion: { name: string } | null };
  };
  const suggested = steward.consider({ query: 'sample' });
  assert.equal(suggested.action, 'suggest');
  assert.equal(suggested.suggestion?.name, 'sample');
  assert.equal((disabled.wiki as { nodes: Map<string, unknown> }).nodes.size, 1);
  assert.equal(typeof (disabled.dispatcher as { retrieve: unknown }).retrieve, 'function');
  assert.equal(offSteward.setEnabled(true).enabled, true);
});
