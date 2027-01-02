import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SKILLS_AI_MODES, createDemoModelRouter, createDemoVisionHost, createDemoSkillSteward, describeVisualFrames,
  createDemoSkill2Skills, createDemoResource2Skill,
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


test('createDemoSkill2Skills wires deterministic and model-backed rewriters', async () => {
  const demo = createDemoSkill2Skills();
  assert.equal(demo.rewriter.id, 'deterministic');
  const doc = [
    '---', 'name: demo-skill', 'description: demo', '---', '',
    '1. Fetch the orders from the API', '2. Report the summary', '',
  ].join('\n');
  assert.equal(demo.tools.validate({ text: doc }).ok, true);
  const extended = await demo.tools.extend({ text: doc, instruction: 'Add steps: verify' });
  assert.equal(extended.text.includes('3. verify'), true);
  assert.equal(extended.rewritten, true);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({
    status: 200,
    text: async () => JSON.stringify({
      choices: [{
        finish_reason: 'stop',
        message: {
          content: JSON.stringify({ schema: 'operon.skill.rewrite/1', skillName: 'demo-skill', text: doc }),
        },
      }],
    }),
  })) as unknown as typeof fetch;
  try {
    const remote = createDemoSkill2Skills({
      env: {
        OPERON_MODEL_BASE_URL: 'https://llm.example.test',
        OPERON_MODEL_API_KEY: 'sk-demo',
        OPERON_MODEL: 'deepseek-chat',
      },
    });
    assert.equal(remote.rewriter.id, 'openai-compatible-skill-rewriter');
    const rewritten = await remote.tools.optimize({ text: `${doc}\n\n` });
    assert.equal(rewritten.rewritten, true);
    assert.equal(rewritten.text, doc);
  } finally {
    globalThis.fetch = originalFetch;
  }
  const partial = createDemoSkill2Skills({ env: { OPERON_MODEL_BASE_URL: 'https://llm.example.test' } });
  assert.equal(partial.rewriter.id, 'deterministic');
});

test('createDemoResource2Skill wires deterministic and model-backed distill providers', async () => {
  const demo = createDemoResource2Skill();
  assert.equal((demo.provider as { id: string }).id, 'deterministic-distill');
  assert.equal((demo.registry as { list(): unknown[] }).list().length, 1);
  assert.equal(demo.tools.stages.length, 13);
  const result = await demo.tools.importResource({
    resource: {
      kind: 'article',
      source: 'https://example.test/demo',
      title: 'Demo guide',
      text: 'Fetch the demo data from the API.\n\nReport the demo summary.\n',
    },
    platform: 'p',
    category: 'c',
    approve: true,
    actor: 'bob',
    lift: { withSkill: 1, without: 0 },
  });
  assert.equal(result.ok, true, String(result.detail));
  assert.equal((demo.wiki as { list(): unknown[] }).list().length, 1);

  const calls: Array<{ url: string; init: Record<string, unknown> }> = [];
  const remote = createDemoResource2Skill({
    env: {
      OPERON_MODEL_BASE_URL: 'https://llm.example.test',
      OPERON_MODEL_API_KEY: 'sk-demo',
      OPERON_MODEL: 'deepseek-chat',
    },
    fetchImpl: async (url: string, init: Record<string, unknown>) => {
      calls.push({ url, init });
      return {
        status: 200,
        text: async () => JSON.stringify({
          choices: [{
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                schema: 'operon.skill.distill/1',
                name: 'demo-guide',
                description: 'Fetch demo data',
                whenToUse: 'Use for demo data questions.',
                kind: 'reference',
                steps: [
                  { description: 'Fetch the demo data from the API', evidence: ['paragraph:0'] },
                  { description: 'Report the demo summary', evidence: ['paragraph:1'] },
                ],
              }),
            },
          }],
        }),
      };
    },
  });
  assert.equal((remote.provider as { id: string }).id, 'openai-compatible-distill');
  const remoteResult = await remote.tools.importResource({
    resource: {
      kind: 'article',
      source: 'https://example.test/remote',
      title: 'Remote guide',
      text: 'Fetch the demo data from the API.\n\nReport the demo summary.\n',
    },
    platform: 'p',
    category: 'c',
    approve: true,
    actor: 'bob',
    lift: { withSkill: 1, without: 0 },
  });
  assert.equal(remoteResult.ok, true, String(remoteResult.detail));
  assert.equal(remoteResult.providerId, 'openai-compatible-distill');
  assert.equal(calls.length, 1);
  const remoteHeaders = calls[0]!.init.headers as Record<string, string>;
  assert.equal(remoteHeaders.authorization, 'Bearer sk-demo');
  const remoteDefaultFetch = createDemoResource2Skill({
    env: {
      OPERON_MODEL_BASE_URL: 'https://llm.example.test',
      OPERON_MODEL_API_KEY: 'sk-demo',
      OPERON_MODEL: 'deepseek-chat',
    },
  });
  assert.equal((remoteDefaultFetch.provider as { id: string }).id, 'openai-compatible-distill');
  const partial = createDemoResource2Skill({ env: { OPERON_MODEL_BASE_URL: 'https://llm.example.test' } });
  assert.equal((partial.provider as { id: string }).id, 'deterministic-distill');
});
