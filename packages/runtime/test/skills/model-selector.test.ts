import test from 'node:test';
import assert from 'node:assert/strict';
import { skills as __skills } from '@agentix-e/operon-runtime';

const {
  MODEL_CANDIDATE_MODES, MODEL_SELECTOR_DEFAULTS, ModelSelectError, selectModelHeuristically,
  createModelSelector, selectModelBinding, resourceSelectionFeatures,
} = __skills;

const candidate = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'local',
  modelId: 'florence-2-base-ft',
  available: true,
  costTier: 0,
  qualityTier: 2,
  latencyMs: 100,
  capabilities: ['caption', 'ocr'],
  remote: false,
  ...overrides,
});

const request = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'vision',
  candidates: [
    candidate({ qualityTier: 4 }),
    candidate({ id: 'remote', modelId: 'qwen2.5-vl-3b', qualityTier: 3, costTier: 2, latencyMs: 800, remote: true, capabilities: ['caption', 'ocr', 'grounding'] }),
  ],
  ...overrides,
});

const expectSelectError = async (
  fn: () => unknown | Promise<unknown>,
  detail?: string,
): Promise<void> => {
  await assert.rejects(async () => await fn(), (error: unknown) => {
    if (!(error instanceof ModelSelectError)) return false;
    if (error.code !== 'E_MODEL_SELECT_REQUEST') return false;
    return detail === undefined || error.detail === detail;
  });
};

test('model selector constants and error shape are frozen and explicit', () => {
  assert.deepEqual([...MODEL_CANDIDATE_MODES], ['local', 'remote']);
  assert.equal(Object.isFrozen(MODEL_CANDIDATE_MODES), true);
  assert.deepEqual({ ...MODEL_SELECTOR_DEFAULTS }, { advisorTimeoutMs: 2000, cacheSize: 16 });
  assert.equal(Object.isFrozen(MODEL_SELECTOR_DEFAULTS), true);
  const error = new ModelSelectError('empty-candidates', 'message');
  assert.equal(error.code, 'E_MODEL_SELECT_REQUEST');
  assert.equal(error.detail, 'empty-candidates');
});

test('selectModelHeuristically ranks by quality, cost, latency and capabilities', () => {
  const plan = selectModelHeuristically(request());
  assert.equal(plan.source, 'heuristic');
  assert.equal(plan.schema, 'operon.model.select/1');
  assert.equal(plan.chosenId, 'local');
  assert.deepEqual([...plan.fallbackIds], ['remote']);
  assert.ok(plan.confidence > 0.5 && plan.confidence <= 1);
  assert.match(plan.reason, /heuristic: local scored/);
  assert.equal(Object.isFrozen(plan), true);

  const qualityWins = selectModelHeuristically(request({
    candidates: [
      candidate({ id: 'cheap', qualityTier: 1, costTier: 0 }),
      candidate({ id: 'smart', qualityTier: 5, costTier: 1 }),
    ],
  }));
  assert.equal(qualityWins.chosenId, 'smart');

  const single = selectModelHeuristically({ kind: 'distill', candidates: [candidate()] });
  assert.equal(single.confidence, 1);
  assert.deepEqual([...single.fallbackIds], []);

  const tie = selectModelHeuristically({
    kind: 'rewrite',
    candidates: [candidate({ id: 'zeta' }), candidate({ id: 'alpha' })],
  });
  assert.equal(tie.chosenId, 'alpha');
  assert.ok(tie.confidence >= 0.5);
});

test('hard constraints filter the feasible set before ranking', () => {
  const base = [
    candidate({ id: 'offline-local', capabilities: ['caption', 'ocr'], remote: false, latencyMs: 100 }),
    candidate({ id: 'cloud', capabilities: ['caption', 'ocr', 'grounding'], remote: true, qualityTier: 9, latencyMs: 200 }),
  ];
  assert.equal(selectModelHeuristically({ kind: 'vision', candidates: base, constraints: { offline: true } }).chosenId, 'offline-local');
  assert.equal(selectModelHeuristically({ kind: 'vision', candidates: base, constraints: { maxLatencyMs: 150 } }).chosenId, 'offline-local');
  assert.equal(selectModelHeuristically({
    kind: 'vision',
    candidates: [candidate({ id: 'low', qualityTier: 1 }), candidate({ id: 'high', qualityTier: 3 })],
    constraints: { minQualityTier: 2 },
  }).chosenId, 'high');
  assert.equal(selectModelHeuristically({
    kind: 'vision',
    candidates: [candidate({ id: 'pricey', costTier: 3 }), candidate({ id: 'cheap', costTier: 1 })],
    constraints: { maxCostTier: 1 },
  }).chosenId, 'cheap');
  assert.equal(selectModelHeuristically({
    kind: 'vision',
    candidates: [candidate({ id: 'plain', capabilities: ['caption'] }), candidate({ id: 'grounded', capabilities: ['caption', 'grounding'] })],
    constraints: { requiredCapabilities: ['grounding'] },
  }).chosenId, 'grounded');
  assert.equal(selectModelHeuristically({
    kind: 'vision',
    candidates: [candidate({ id: 'no-ocr', capabilities: ['caption'] }), candidate({ id: 'ocr-ready', capabilities: ['caption', 'ocr'] })],
    constraints: { needOcr: true },
  }).chosenId, 'ocr-ready');
  assert.equal(selectModelHeuristically({
    kind: 'vision',
    candidates: [candidate({ id: 'no-caption', capabilities: ['ocr'] }), candidate({ id: 'caption-ready', capabilities: ['caption'] })],
    constraints: { needCaption: true },
  }).chosenId, 'caption-ready');
  assert.equal(selectModelHeuristically({
    kind: 'vision',
    candidates: [candidate({ id: 'off', available: false }), candidate({ id: 'on' })],
  }).chosenId, 'on');
});

test('selectModelHeuristically maps request failures to closed detail labels', async () => {
  await expectSelectError(() => selectModelHeuristically({ kind: 'vision', candidates: [] }), 'empty-candidates');
  await expectSelectError(
    () => selectModelHeuristically({ kind: 'vision', candidates: [candidate(), candidate()] }),
    'duplicate-id',
  );
  await expectSelectError(
    () => selectModelHeuristically({
      kind: 'vision',
      candidates: Array.from({ length: 33 }, (_, index) => candidate({ id: `c${index}` })),
    }),
    'too-many-candidates',
  );
  await expectSelectError(
    () => selectModelHeuristically({ kind: 'vision', candidates: [candidate({ available: false })] }),
    'no-eligible-candidate',
  );
  await expectSelectError(() => selectModelHeuristically(null), 'invalid-request');
  await expectSelectError(() => selectModelHeuristically({ kind: 'audio', candidates: [candidate()] }), 'invalid-request');
});

test('thirty scenarios stay deterministic and repeatable', () => {
  const kinds = ['vision', 'distill', 'rewrite'];
  const scenarios: Array<Record<string, unknown>> = [];
  for (let index = 0; index < 30; index += 1) {
    scenarios.push({
      kind: kinds[index % 3],
      candidates: [
        candidate({
          id: `a-${index}`,
          qualityTier: 1 + (index % 5),
          costTier: index % 3,
          latencyMs: 50 + index * 10,
          remote: index % 2 === 0,
          capabilities: index % 4 === 0 ? ['caption'] : ['caption', 'ocr'],
        }),
        candidate({
          id: `b-${index}`,
          qualityTier: 2 + ((index * 3) % 5),
          costTier: (index + 1) % 3,
          latencyMs: 80 + index * 5,
          remote: index % 2 === 1,
          capabilities: ['caption', 'ocr', 'grounding'],
        }),
      ],
      constraints: index % 5 === 0 ? { offline: true } : { needOcr: index % 2 === 0 },
    });
  }
  const first = scenarios.map((scenario) => selectModelHeuristically(scenario));
  const second = scenarios.map((scenario) => selectModelHeuristically(scenario));
  assert.equal(first.length, 30);
  for (let index = 0; index < 30; index += 1) {
    assert.equal(first[index]!.chosenId, second[index]!.chosenId);
    assert.equal(first[index]!.confidence, second[index]!.confidence);
    assert.equal(first[index]!.reason, second[index]!.reason);
    const ids = [first[index]!.chosenId, ...first[index]!.fallbackIds];
    assert.ok(ids.length >= 1 && ids.length <= 2);
    assert.equal(new Set(ids).size, ids.length);
  }
});

test('selector caches by request hash, evicts the oldest entry and reports stats', async () => {
  const selector = createModelSelector({ cacheSize: 2 });
  const first = await selector.select(request());
  const hit = await selector.select(request());
  assert.equal(hit, first);
  const second = await selector.select(request({ kind: 'distill' }));
  assert.notEqual(second, first);
  assert.deepEqual({ ...selector.stats() }, { calls: 3, hits: 1, misses: 2, advisorCalls: 0, fallbacks: 0 });
  const third = await selector.select(request({ kind: 'rewrite' }));
  assert.equal(third.kind, 'rewrite');
  await selector.select(request());
  assert.equal((await selector.select(request())).chosenId, 'local');
  assert.equal(selector.stats().calls, 6);
  selector.clearCache();
  await selector.select(request());
  assert.equal(selector.stats().misses, 5);
  assert.equal(Object.isFrozen(selector.stats()), true);
  const uncached = createModelSelector({ cacheSize: 0 });
  await uncached.select(request());
  await uncached.select(request());
  assert.deepEqual({ ...uncached.stats() }, { calls: 2, hits: 0, misses: 2, advisorCalls: 0, fallbacks: 0 });
});

test('selector rejects malformed requests and empty feasible sets', async () => {
  const selector = createModelSelector();
  await expectSelectError(() => selector.select({ kind: 'vision', candidates: [] }), 'empty-candidates');
  await expectSelectError(() => selector.select({ kind: 'vision', candidates: [candidate({ available: false })] }), 'no-eligible-candidate');
  assert.equal(selector.stats().calls, 1);
});

test('selector validates its options', () => {
  for (const bad of [
    null, [], 'x', { extra: 1 }, { advisor: {} }, { advisor: { id: 'a' } }, { advisor: { id: '', advise: () => ({}) } },
    { advisor: { id: 'a', advise: 'x' } }, { advisorTimeoutMs: 0 }, { advisorTimeoutMs: 1.5 },
    { advisorTimeoutMs: 600001 }, { cacheSize: -1 }, { cacheSize: 1025 }, { cacheSize: 1.5 },
  ]) {
    assert.throws(
      () => createModelSelector(bad),
      (error: unknown) => error instanceof ModelSelectError && error.detail === 'invalid-options',
      JSON.stringify(bad),
    );
  }
  assert.equal(createModelSelector({ advisor: null }).stats().calls, 0);
  assert.equal(createModelSelector().stats().calls, 0);
});

test('advisor picks inside the eligible set and records its source, reason and confidence', async () => {
  const seen: unknown[] = [];
  const selector = createModelSelector({
    advisor: {
      id: 'mock-advisor',
      advise: (input: unknown) => {
        seen.push(input);
        return { chosenId: 'remote', reason: 'better grounding', confidence: 0.9 };
      },
    },
  });
  const plan = await selector.select(request({ constraints: { needOcr: true } }));
  assert.equal(plan.source, 'llm');
  assert.equal(plan.advisorId, 'mock-advisor');
  assert.equal(plan.chosenId, 'remote');
  assert.deepEqual([...plan.fallbackIds], ['local']);
  assert.equal(plan.reason, 'better grounding');
  assert.equal(plan.confidence, 0.9);
  assert.equal(plan.fallback, undefined);
  const advisorRequest = seen[0] as { candidates: unknown[]; constraints?: unknown };
  assert.equal(advisorRequest.candidates.length, 2);
  assert.deepEqual(advisorRequest.constraints, { needOcr: true });

  const defaultReason = createModelSelector({
    advisor: { id: 'quiet', advise: () => ({ chosenId: 'remote' }) },
  });
  const quietPlan = await defaultReason.select(request());
  assert.equal(quietPlan.reason, 'advisor quiet: selected remote (score 274.20)');
  assert.equal(quietPlan.confidence, 0.5);
  assert.equal(quietPlan.source, 'llm');
  assert.equal(Object.isFrozen(quietPlan), true);

  const topAdvisor = createModelSelector({
    advisor: { id: 'top', advise: () => ({ chosenId: 'local', confidence: 0.8 }) },
  });
  assert.equal((await topAdvisor.select(request())).confidence, 0.8);
  const topDefault = createModelSelector({
    advisor: { id: 'top-default', advise: () => ({ chosenId: 'local' }) },
  });
  const topPlan = await topDefault.select(request());
  assert.ok(topPlan.confidence > 0.5);
  const cachedStats = topDefault.stats();
  await topDefault.select(request());
  assert.equal(topDefault.stats().hits, cachedStats.hits + 1);
  assert.equal(topDefault.stats().advisorCalls, cachedStats.advisorCalls);
});

test('advisor failures fall back to the heuristic plan with closed reason labels', async () => {
  const cases: Array<[unknown, string]> = [
    [null, 'advisor-invalid-plan'],
    [{ chosenId: 'local', extra: 1 }, 'advisor-invalid-plan'],
    [{ chosenId: 'missing' }, 'advisor-invalid-plan'],
    [{ chosenId: 7 }, 'advisor-invalid-plan'],
    [{ chosenId: 'remote', reason: '  ' }, 'advisor-invalid-plan'],
    [{ chosenId: 'remote', confidence: 2 }, 'advisor-invalid-plan'],
    [{ chosenId: 'remote', confidence: Number.NaN }, 'advisor-invalid-plan'],
  ];
  for (const [reply, label] of cases) {
    const selector = createModelSelector({ advisor: { id: 'bad', advise: () => reply } });
    const plan = await selector.select(request());
    assert.equal(plan.source, 'heuristic');
    assert.equal(plan.fallback, label);
    assert.equal(plan.chosenId, 'local');
    assert.equal(selector.stats().fallbacks, 1);
  }
  const throwing = createModelSelector({
    advisor: { id: 'throws', advise: () => { throw new Error('boom'); } },
  });
  const thrown = await throwing.select(request());
  assert.equal(thrown.fallback, 'advisor-error');
  assert.equal(thrown.source, 'heuristic');

  const slow = createModelSelector({
    advisor: { id: 'slow', advise: () => new Promise(() => {}) },
    advisorTimeoutMs: 20,
  });
  const timedOut = await slow.select(request());
  assert.equal(timedOut.fallback, 'advisor-timeout');
  assert.equal(timedOut.source, 'heuristic');
  assert.equal(timedOut.chosenId, 'local');

  const noExtras = createModelSelector({
    advisor: { id: 'valid', advise: () => ({ chosenId: 'local' }) },
  });
  const minimalPlan = await noExtras.select({ kind: 'rewrite', candidates: [candidate(), candidate({ id: 'other' })] });
  assert.equal(minimalPlan.source, 'llm');
  assert.equal(minimalPlan.fallback, undefined);
});

test('selectModelBinding resolves the chosen candidate modelId and validates inputs', async () => {
  const selector = createModelSelector();
  const binding = await selectModelBinding(selector, { name: 'vision', request: request() });
  assert.equal(binding.slot, 'vision');
  assert.equal(binding.chosenId, 'local');
  assert.equal(binding.modelId, 'florence-2-base-ft');
  assert.equal(binding.plan.chosenId, 'local');
  assert.equal(Object.isFrozen(binding), true);
  await expectSelectError(async () => selectModelBinding(null, { name: 'v', request: request() }), 'invalid-binding');
  await expectSelectError(async () => selectModelBinding({}, { name: 'v', request: request() }), 'invalid-binding');
  await expectSelectError(async () => selectModelBinding(selector, 'slot'), 'invalid-binding');
  await expectSelectError(async () => selectModelBinding(selector, { name: 'v', request: request(), extra: 1 }), 'invalid-binding');
  await expectSelectError(async () => selectModelBinding(selector, { name: '  ', request: request() }), 'invalid-binding');
  await expectSelectError(async () => selectModelBinding(selector, { name: 'v', request: { kind: 'vision', candidates: [] } }), 'empty-candidates');
  const rogue = { select: async () => ({ chosenId: 'ghost', source: 'heuristic', confidence: 1 }) };
  await expectSelectError(async () => selectModelBinding(rogue, { name: 'v', request: request() }), 'invalid-binding');
});

test('resourceSelectionFeatures extracts stable features from loose inputs', () => {
  const features = resourceSelectionFeatures({
    kind: 'artifact',
    text: 'hello world',
    chunks: [1, 2, 3],
    images: [1],
    frames: [{}, {}],
  });
  assert.deepEqual({ ...features }, {
    kind: 'artifact', textLength: 11, chunks: 3, images: 3, hasImages: true,
  });
  assert.equal(Object.isFrozen(features), true);
  const empty = resourceSelectionFeatures(null);
  assert.deepEqual({ ...empty }, { kind: 'unknown', textLength: 0, chunks: 0, images: 0, hasImages: false });
  const flag = resourceSelectionFeatures({ kind: '  ', hasImages: true });
  assert.equal(flag.kind, 'unknown');
  assert.equal(flag.hasImages, true);
  const longKind = resourceSelectionFeatures({ kind: 'x'.repeat(100), text: 'abc' });
  assert.equal((longKind.kind as string).length, 64);
});
