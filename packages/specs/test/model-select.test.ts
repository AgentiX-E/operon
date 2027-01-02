import test from 'node:test';
import assert from 'node:assert/strict';
import * as specs from '../dist/index.js';

const candidate = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'local-vision',
  modelId: 'florence-2-base-ft',
  available: true,
  costTier: 0,
  qualityTier: 2,
  latencyMs: 120,
  capabilities: ['caption', 'ocr'],
  remote: false,
  ...overrides,
});

const request = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'vision',
  candidates: [candidate(), candidate({ id: 'remote', modelId: 'qwen2.5-vl-3b', costTier: 2, qualityTier: 4, latencyMs: 800, remote: true, capabilities: ['caption', 'ocr', 'grounding'] })],
  features: { kind: 'artifact', textLength: 10, hasImages: true },
  constraints: {
    offline: false,
    maxLatencyMs: 2000,
    minQualityTier: 1,
    maxCostTier: 4,
    requiredCapabilities: ['caption'],
    needOcr: true,
    needCaption: true,
    maxCandidates: 8,
  },
  ...overrides,
});

const plan = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 'operon.model.select/1',
  kind: 'vision',
  chosenId: 'local-vision',
  fallbackIds: ['remote'],
  confidence: 0.75,
  reason: 'heuristic: local-vision scored 201.88',
  source: 'heuristic',
  advisorId: 'advisor-1',
  fallback: 'advisor-timeout',
  ...overrides,
});

test('model selection contracts expose frozen constants and error vocabularies', () => {
  assert.equal(specs.MODEL_SELECT_SCHEMA, 'operon.model.select/1');
  assert.deepEqual([...specs.MODEL_SELECTION_KINDS], ['vision', 'distill', 'rewrite']);
  assert.deepEqual([...specs.MODEL_SELECTION_SOURCES], ['heuristic', 'llm']);
  assert.equal(Object.isFrozen(specs.MODEL_SELECTION_LIMITS), true);
  assert.equal(specs.MODEL_SELECTION_LIMITS.maxCandidates, 32);
  assert.equal(specs.MODEL_SELECT_ERRORS.REQUEST, 'E_MODEL_SELECT_REQUEST');
  assert.equal(specs.MODEL_ADVISOR_ERRORS.ADVISOR, 'E_MODEL_SELECT_ADVISOR');
  assert.equal(Object.isFrozen(specs.MODEL_ADVISOR_ERRORS), true);
});

test('normalizeModelSelectionRequest normalizes and freezes a full request', () => {
  const normalized = specs.normalizeModelSelectionRequest(request());
  assert.equal(normalized.kind, 'vision');
  assert.equal(normalized.candidates.length, 2);
  assert.deepEqual([...normalized.candidates[0]!.capabilities], ['caption', 'ocr']);
  assert.equal(normalized.constraints?.maxCandidates, 8);
  assert.equal(normalized.features?.kind, 'artifact');
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(Object.isFrozen(normalized.candidates), true);
  assert.equal(Object.isFrozen(normalized.candidates[0]!), true);
  assert.equal(Object.isFrozen(normalized.candidates[0]!.capabilities), true);
  assert.equal(Object.isFrozen(normalized.constraints), true);
  assert.equal(Object.isFrozen(normalized.constraints?.requiredCapabilities), true);
  assert.equal(Object.isFrozen(normalized.features), true);
  const minimal = specs.normalizeModelSelectionRequest({
    kind: 'distill',
    candidates: [candidate(), candidate({ id: 'second' })],
  });
  assert.equal(minimal.constraints, undefined);
  assert.equal(minimal.features, undefined);
  const features = specs.normalizeModelSelectionRequest(request({
    features: { text: 'hi', count: 2.5, flag: false },
    candidates: [candidate({ capabilities: [] })],
  }));
  assert.equal(features.features?.count, 2.5);
  assert.equal(features.features?.flag, false);
});

test('normalizeModelSelectionRequest rejects malformed requests with TypeErrors', () => {
  const candidates33 = Array.from({ length: 33 }, (_, index) => candidate({ id: `c${index}` }));
  const bad: Array<[unknown, string]> = [
    [null, 'request'],
    [[], 'request'],
    [{ ...request(), extra: 1 }, 'request'],
    [{ ...request(), kind: 'audio' }, 'kind'],
    [{ ...request(), candidates: 'x' }, 'candidates'],
    [{ ...request(), candidates: [] }, 'empty-candidates'],
    [{ ...request(), candidates: candidates33 }, 'too-many-candidates'],
    [{ ...request(), constraints: { maxCandidates: 1 } }, 'too-many-candidates'],
    [{ ...request(), candidates: [candidate(), candidate()] }, 'duplicate-id'],
    [{ ...request(), candidates: [candidate({ id: 7 })] }, 'id'],
    [{ ...request(), candidates: [candidate({ id: '' })] }, 'id'],
    [{ ...request(), candidates: [candidate({ id: 'x'.repeat(129) })] }, 'id'],
    [{ ...request(), candidates: [candidate({ modelId: 7 })] }, 'modelId'],
    [{ ...request(), candidates: [candidate({ available: 'yes' })] }, 'available'],
    [{ ...request(), candidates: [candidate({ remote: 1 })] }, 'remote'],
    [{ ...request(), candidates: [candidate({ costTier: -1 })] }, 'costTier'],
    [{ ...request(), candidates: [candidate({ qualityTier: Number.NaN })] }, 'qualityTier'],
    [{ ...request(), candidates: [candidate({ latencyMs: '1' })] }, 'latencyMs'],
    [{ ...request(), candidates: [candidate({ capabilities: 'caption' })] }, 'capabilities'],
    [{ ...request(), candidates: [candidate({ capabilities: [''] })] }, 'capabilities'],
    [{ ...request(), candidates: [candidate({ capabilities: ['a', 'a'] })] }, 'capabilities'],
    [{ ...request(), candidates: [candidate({ capabilities: Array.from({ length: 17 }, (_, i) => `c${i}`) })] }, 'capabilities'],
    [{ ...request(), candidates: [candidate({ capabilities: ['x'.repeat(65)] })] }, 'capabilities'],
    [{ ...request(), candidates: [candidate({ extra: 1 })] }, 'candidates[0]'],
    [{ ...request(), constraints: 'strict' }, 'constraints'],
    [{ ...request(), constraints: { offline: 'yes' } }, 'offline'],
    [{ ...request(), constraints: { needOcr: 1 } }, 'needOcr'],
    [{ ...request(), constraints: { needCaption: 'no' } }, 'needCaption'],
    [{ ...request(), constraints: { maxLatencyMs: -1 } }, 'maxLatencyMs'],
    [{ ...request(), constraints: { minQualityTier: 'x' } }, 'minQualityTier'],
    [{ ...request(), constraints: { maxCostTier: Number.POSITIVE_INFINITY } }, 'maxCostTier'],
    [{ ...request(), constraints: { requiredCapabilities: 'ocr' } }, 'requiredCapabilities'],
    [{ ...request(), constraints: { requiredCapabilities: ['ocr', 'ocr'] } }, 'requiredCapabilities'],
    [{ ...request(), constraints: { maxCandidates: 0 } }, 'maxCandidates'],
    [{ ...request(), constraints: { maxCandidates: 65 } }, 'maxCandidates'],
    [{ ...request(), constraints: { maxCandidates: 1.5 } }, 'maxCandidates'],
    [{ ...request(), constraints: { extra: 1 } }, 'constraints'],
    [{ ...request(), features: [] }, 'features'],
    [{ ...request(), features: { '': 1 } }, 'features'],
    [{ ...request(), features: { k: 'x'.repeat(513) } }, 'features.k'],
    [{ ...request(), features: { k: Number.NaN } }, 'features.k'],
    [{ ...request(), features: { k: null } }, 'features.k'],
    [{ ...request(), features: { k: [1] } }, 'features.k'],
    [{ ...request(), features: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, i])) }, 'features'],
  ];
  for (const [input, needle] of bad) {
    assert.throws(
      () => specs.normalizeModelSelectionRequest(input),
      (error: unknown) => error instanceof TypeError && error.message.includes(needle),
      needle,
    );
  }
});

test('normalizeModelSelectionPlan normalizes a full plan and freezes it', () => {
  const normalized = specs.normalizeModelSelectionPlan(plan());
  assert.equal(normalized.schema, 'operon.model.select/1');
  assert.equal(normalized.chosenId, 'local-vision');
  assert.deepEqual([...normalized.fallbackIds], ['remote']);
  assert.equal(normalized.source, 'heuristic');
  assert.equal(normalized.advisorId, 'advisor-1');
  assert.equal(normalized.fallback, 'advisor-timeout');
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(Object.isFrozen(normalized.fallbackIds), true);
  const minimal = specs.normalizeModelSelectionPlan({
    schema: 'operon.model.select/1',
    kind: 'rewrite',
    chosenId: 'local-vision',
    fallbackIds: [],
    confidence: 0,
    reason: 'ok',
    source: 'llm',
  });
  assert.equal(minimal.advisorId, undefined);
  assert.equal(minimal.fallback, undefined);
});

test('normalizeModelSelectionPlan rejects malformed plans with TypeErrors', () => {
  const fallbacks65 = Array.from({ length: 65 }, (_, index) => `f${index}`);
  const bad: Array<[unknown, string]> = [
    [null, 'plan'],
    [[], 'plan'],
    [{ ...plan(), extra: 1 }, 'plan'],
    [{ ...plan(), schema: 'other' }, 'schema'],
    [{ ...plan(), kind: 'audio' }, 'kind'],
    [{ ...plan(), source: 'magic' }, 'source'],
    [{ ...plan(), chosenId: '' }, 'chosenId'],
    [{ ...plan(), chosenId: 'x'.repeat(129) }, 'chosenId'],
    [{ ...plan(), fallbackIds: 'remote' }, 'fallbackIds'],
    [{ ...plan(), fallbackIds: fallbacks65 }, 'fallbackIds'],
    [{ ...plan(), fallbackIds: ['local-vision'] }, 'chosenId'],
    [{ ...plan(), fallbackIds: ['remote', 'remote'] }, 'repeats'],
    [{ ...plan(), fallbackIds: [7] }, 'fallbackIds'],
    [{ ...plan(), confidence: 1.5 }, 'confidence'],
    [{ ...plan(), confidence: -0.1 }, 'confidence'],
    [{ ...plan(), confidence: '0.5' }, 'confidence'],
    [{ ...plan(), reason: '' }, 'reason'],
    [{ ...plan(), reason: 'r'.repeat(513) }, 'reason'],
    [{ ...plan(), advisorId: '' }, 'advisorId'],
    [{ ...plan(), fallback: 7 }, 'fallback'],
    [{ ...plan(), fallback: 'x'.repeat(201) }, 'fallback'],
  ];
  for (const [input, needle] of bad) {
    assert.throws(
      () => specs.normalizeModelSelectionPlan(input),
      (error: unknown) => error instanceof TypeError && error.message.includes(needle),
      needle,
    );
  }
});

test('normalizeModelSelectionRequest accepts candidate boundaries and full constraint surface', () => {
  const boundary = specs.normalizeModelSelectionRequest(request({
    candidates: [candidate({
      available: false,
      remote: true,
      costTier: 0,
      qualityTier: 0,
      latencyMs: 0,
      capabilities: [],
    })],
  }));
  assert.equal(boundary.candidates[0]!.available, false);
  assert.equal(boundary.candidates[0]!.remote, true);
  assert.deepEqual([...boundary.candidates[0]!.capabilities], []);
  const clampedFeatures = specs.normalizeModelSelectionRequest(request({
    features: {
      ['k'.repeat(64)]: 'v'.repeat(512),
      number: 0,
      truthy: true,
      falsy: false,
    },
  }));
  assert.equal(clampedFeatures.features?.['k'.repeat(64)], 'v'.repeat(512));
  assert.equal(clampedFeatures.features?.number, 0);
  assert.equal(clampedFeatures.features?.truthy, true);
  assert.equal(Object.isFrozen(clampedFeatures.features), true);
  const constraints = specs.normalizeModelSelectionRequest(request({
    constraints: {
      offline: true,
      maxLatencyMs: 0,
      minQualityTier: 0,
      maxCostTier: 0,
      requiredCapabilities: [],
      needOcr: false,
      needCaption: false,
      maxCandidates: 64,
    },
  }));
  assert.equal(constraints.constraints?.maxCandidates, 64);
  assert.deepEqual([...(constraints.constraints?.requiredCapabilities ?? [])], []);
  const empty = specs.normalizeModelSelectionRequest(request({
    candidates: [candidate(), candidate({ id: 'second' })],
    constraints: {},
  }));
  assert.deepEqual({ ...empty.constraints }, {});
});

test('normalizeModelSelectionRequest rejects candidate and constraint edge shapes', () => {
  const bad: Array<[unknown, string]> = [
    [{ ...request(), candidates: [null] }, 'candidates[0]'],
    [{ ...request(), candidates: [candidate({ modelId: '' })] }, 'modelId'],
    [{ ...request(), candidates: [candidate({ modelId: 'x'.repeat(129) })] }, 'modelId'],
    [{ ...request(), candidates: [candidate({ capabilities: [7] })] }, 'capabilities'],
    [{ ...request(), candidates: [candidate({ qualityTier: -1 })] }, 'qualityTier'],
    [{ ...request(), candidates: [candidate({ costTier: 'free' })] }, 'costTier'],
    [{ ...request(), constraints: null }, 'constraints'],
    [{ ...request(), constraints: { offline: true, maxCostTier: -1 } }, 'maxCostTier'],
    [{ ...request(), constraints: { requiredCapabilities: [''] } }, 'requiredCapabilities'],
    [{ ...request(), constraints: { maxCandidates: 64, maxLatencyMs: Number.NaN } }, 'maxLatencyMs'],
    [{ ...request(), features: null }, 'features'],
    [{ ...request(), features: { k: 'x'.repeat(513) } }, 'features.k'],
    [{ ...request(), features: { k: [true] } }, 'features.k'],
    [{ ...request(), features: { ['k'.repeat(65)]: 1 } }, 'features'],
  ];
  for (const [input, needle] of bad) {
    assert.throws(
      () => specs.normalizeModelSelectionRequest(input),
      (error: unknown) => error instanceof TypeError && error.message.includes(needle),
      needle,
    );
  }
});

test('normalizeModelSelectionPlan accepts boundary values and clips the reason', () => {
  const boundary = specs.normalizeModelSelectionPlan({
    schema: 'operon.model.select/1',
    kind: 'distill',
    chosenId: 'c',
    fallbackIds: [],
    confidence: 1,
    reason: 'r'.repeat(512),
    source: 'heuristic',
    advisorId: 'a'.repeat(128),
    fallback: 'f'.repeat(200),
  });
  assert.equal(boundary.confidence, 1);
  assert.equal(boundary.advisorId?.length, 128);
  assert.equal(boundary.fallback?.length, 200);
  const manyFallbacks = specs.normalizeModelSelectionPlan(plan({
    fallbackIds: Array.from({ length: 64 }, (_, index) => `f${String(index)}`),
  }));
  assert.equal(manyFallbacks.fallbackIds.length, 64);
  const zero = specs.normalizeModelSelectionPlan(plan({ confidence: 0, source: 'llm', fallback: undefined, advisorId: undefined }));
  assert.equal(zero.confidence, 0);
  assert.equal('advisorId' in zero, false);
  assert.equal('fallback' in zero, false);
});

test('normalizeModelSelectionPlan rejects structural edge shapes', () => {
  const bad: Array<[unknown, string]> = [
    [{ ...plan(), chosenId: 7 }, 'chosenId'],
    [{ ...plan(), fallbackIds: null }, 'fallbackIds'],
    [{ ...plan(), fallbackIds: Array.from({ length: 65 }, (_, index) => `f${String(index)}`) }, 'fallbackIds'],
    [{ ...plan(), fallbackIds: [''] }, 'fallbackIds'],
    [{ ...plan(), confidence: Number.NaN }, 'confidence'],
    [{ ...plan(), reason: 7 }, 'reason'],
    [{ ...plan(), reason: '  ' }, 'reason'],
    [{ ...plan(), advisorId: 7 }, 'advisorId'],
    [{ ...plan(), fallback: '' }, 'fallback'],
  ];
  for (const [input, needle] of bad) {
    assert.throws(
      () => specs.normalizeModelSelectionPlan(input),
      (error: unknown) => error instanceof TypeError && error.message.includes(needle),
      needle,
    );
  }
});

test('model selection normalizers return deeply frozen results independent of input mutation', () => {
  const input = request();
  const normalized = specs.normalizeModelSelectionRequest(input);
  const caps = (input.candidates as Array<Record<string, unknown>>)[0]!.capabilities as string[];
  caps.push('injected');
  assert.deepEqual([...normalized.candidates[0]!.capabilities], ['caption', 'ocr']);
  const featuresInput = { features: { mutable: 'yes' } };
  const withFeatures = specs.normalizeModelSelectionRequest(request(featuresInput));
  featuresInput.features.mutable = 'changed';
  assert.equal(withFeatures.features?.mutable, 'yes');
  const planInput = plan();
  const normalizedPlan = specs.normalizeModelSelectionPlan(planInput);
  (planInput.fallbackIds as string[]).push('injected');
  assert.deepEqual([...normalizedPlan.fallbackIds], ['remote']);
});
