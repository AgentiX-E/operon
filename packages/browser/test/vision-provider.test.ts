import test from 'node:test';
import assert from 'node:assert/strict';
import { VISION_PROVIDER_ERRORS, VISION_TEXT_CONTRACT } from '@agentix-e/operon-specs';
import type { VisionCapability, VisionInput } from '@agentix-e/operon-specs';
import {
  FLORENCE2_DEFAULTS, VISION_PROVIDER_DEFAULTS, VisionProviderError,
  createFlorence2VisionProvider, createVisionProviderRegistry,
} from '../dist/index.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
const expectCode = (fn: () => unknown, code: string): void => {
  assert.throws(fn, (error: unknown) => error instanceof VisionProviderError && codeOf(error) === code);
};

const image = (): VisionInput => ({
  kind: 'image',
  source: { url: 'https://example.test/shot.png' },
});

const fullAnnotation = (providerId = 'demo', capabilities = ['caption']): Record<string, unknown> => ({
  schema: 'operon.vision.annotation/1',
  providerId,
  capabilities,
  caption: 'A demo page',
});

test('registry options and provider shapes are validated and duplicates rejected', () => {
  assert.equal(VISION_PROVIDER_DEFAULTS.taskTimeoutMs, 30000);
  assert.equal(VISION_TEXT_CONTRACT, 'operon.vision.text/1');
  for (const [input, code] of [
    [[[], null], VISION_PROVIDER_ERRORS.CONFIG],
    [[[], { extra: 1 }], VISION_PROVIDER_ERRORS.CONFIG],
    [[[], { loadTimeoutMs: 0 }], VISION_PROVIDER_ERRORS.CONFIG],
    [[[], { taskTimeoutMs: 600001 }], VISION_PROVIDER_ERRORS.CONFIG],
    [[[], { ranker: 'x' }], VISION_PROVIDER_ERRORS.CONFIG],
    [[{}, []], VISION_PROVIDER_ERRORS.CONFIG],
    [[[null], {}], VISION_PROVIDER_ERRORS.SHAPE],
    [[[{ id: 'p' }], {}], VISION_PROVIDER_ERRORS.SHAPE],
    [[[{ annotate: () => fullAnnotation() }], {}], VISION_PROVIDER_ERRORS.SHAPE],
    [[[{ id: '  ', annotate: () => fullAnnotation() }], {}], VISION_PROVIDER_ERRORS.SHAPE],
    [[[{ id: 'p', annotate: () => fullAnnotation(), contract: 'other/1' }], {}], VISION_PROVIDER_ERRORS.SHAPE],
    [[[{ id: 'p', annotate: () => fullAnnotation(), modelId: '' }], {}], VISION_PROVIDER_ERRORS.SHAPE],
    [[[{ id: 'p', annotate: () => fullAnnotation(), load: 'x' }], {}], VISION_PROVIDER_ERRORS.SHAPE],
    [[[{ id: 'p', annotate: () => fullAnnotation(), kind: 'cloud' }], {}], VISION_PROVIDER_ERRORS.SHAPE],
    [[[{ id: 'p', annotate: () => fullAnnotation(), capabilities: [] }], {}], VISION_PROVIDER_ERRORS.SHAPE],
    [[[{ id: 'p', annotate: () => fullAnnotation(), capabilities: ['thermal'] }], {}], VISION_PROVIDER_ERRORS.SHAPE],
    [[[{ id: 'p', annotate: () => fullAnnotation(), capabilities: ['caption', 'caption'] }], {}], VISION_PROVIDER_ERRORS.SHAPE],
    [[[{ id: 'p', annotate: () => fullAnnotation(), capabilities: Array.from({ length: 6 }, () => 'caption') }], {}], VISION_PROVIDER_ERRORS.SHAPE],
  ] as Array<[unknown[], string]>) {
    expectCode(() => createVisionProviderRegistry(...(input as [never, never])), code);
  }
  const registry = createVisionProviderRegistry([]);
  registry.register({ id: 'p', annotate: () => fullAnnotation('p') });
  expectCode(() => registry.register({ id: 'p', annotate: () => fullAnnotation('p') }), VISION_PROVIDER_ERRORS.DUPLICATE);
  assert.equal(registry.list().length, 1);
  assert.equal(Object.isFrozen(registry.list()), true);
  assert.equal(Object.isFrozen(registry), true);
});

test('resolve selects by provider id or ranks the capable set deterministically', () => {
  const provider = (id: string, overrides: Record<string, unknown> = {}) => ({
    id, annotate: () => fullAnnotation(id), ...overrides,
  });
  const registry = createVisionProviderRegistry([
    provider('remote-only', { kind: 'remote', capabilities: ['caption'] }),
    provider('local-plain', { kind: 'local', load: () => true, capabilities: ['caption'] }),
    provider('local-ocr', { kind: 'local', load: () => true, capabilities: ['caption', 'ocr'] }),
    provider('custom-default'),
  ]);
  assert.deepEqual(registry.list().map((entry) => entry.id), ['remote-only', 'local-plain', 'local-ocr', 'custom-default']);
  assert.equal(registry.resolve()?.id, 'local-ocr');
  assert.equal(registry.resolve({ tasks: ['caption'] })?.id, 'local-ocr');
  assert.equal(registry.resolve({ tasks: ['ocr'] })?.id, 'local-ocr');
  assert.equal(registry.resolve({ tasks: ['grounding'] }), null);
  assert.equal(registry.resolve({ providerId: 'remote-only' })?.id, 'remote-only');
  assert.equal(registry.resolve({ providerId: 'remote-only', tasks: ['ocr'] }), null);
  assert.equal(registry.resolve({ providerId: 'missing' }), null);
  assert.equal(registry.resolve(null)?.id, 'local-ocr');
  const customRank = createVisionProviderRegistry(
    [provider('a'), provider('b')],
    { ranker: (candidates: readonly unknown[]) => [...candidates].reverse() },
  );
  assert.equal(customRank.resolve()?.id, 'b');
  const emptyRank = createVisionProviderRegistry([provider('a')], { ranker: () => [] });
  assert.equal(emptyRank.resolve(), null);
  const badRank = createVisionProviderRegistry([provider('a')], { ranker: () => 'nope' });
  expectCode(() => badRank.resolve(), VISION_PROVIDER_ERRORS.CONFIG);
  for (const bad of ['x', { extra: 1 }, { tasks: 'ocr' }, { tasks: ['thermal'] }, { providerId: '' }, { providerId: 7 }]) {
    expectCode(() => registry.resolve(bad), VISION_PROVIDER_ERRORS.CONFIG);
  }
  const empty = createVisionProviderRegistry([]);
  assert.equal(empty.resolve(), null);
});

test('annotate returns ready, absent and degraded outcomes and never throws for provider failures', async () => {
  const custom = createVisionProviderRegistry([
    {
      id: 'custom', kind: 'custom', capabilities: ['caption'],
      annotate: () => fullAnnotation('custom'),
    },
    {
      id: 'local-missing-loader', kind: 'local', capabilities: ['caption'],
      annotate: () => fullAnnotation('local-missing-loader'),
    },
    {
      id: 'load-fails', kind: 'local', capabilities: ['caption'], load: () => { throw new Error('missing weights'); },
      annotate: () => fullAnnotation('load-fails'),
    },
    {
      id: 'load-slow', kind: 'local', capabilities: ['caption'], load: () => new Promise(() => {}),
      annotate: () => fullAnnotation('load-slow'),
    },
    {
      id: 'task-fails', kind: 'remote', capabilities: ['caption'],
      annotate: () => { throw new Error('upstream 500'); },
    },
    {
      id: 'task-slow', kind: 'remote', capabilities: ['caption'],
      annotate: () => new Promise(() => {}),
    },
    {
      id: 'invalid', kind: 'remote', capabilities: ['caption'],
      annotate: () => ({ caption: 7 }),
    },
    {
      id: 'loaded', kind: 'local', capabilities: ['caption'], load: async () => 'ok',
      annotate: async () => fullAnnotation('loaded'),
    },
  ], { loadTimeoutMs: 20, taskTimeoutMs: 20 });

  const ready = await custom.annotate(image(), undefined, { providerId: 'loaded' });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.providerId, 'loaded');
  assert.equal(ready.annotation?.caption, 'A demo page');
  assert.equal(Object.isFrozen(ready), true);
  assert.equal(Object.isFrozen(ready.annotation), true);
  const noProvider = await custom.annotate(image(), undefined, { providerId: 'missing' });
  assert.deepEqual({ ...noProvider }, { status: 'absent', providerId: null, reason: 'no-provider', annotation: null });
  const noLoader = await custom.annotate(image(), undefined, { providerId: 'local-missing-loader' });
  assert.equal(noLoader.status, 'absent');
  assert.equal(noLoader.reason, 'no-loader');
  const loadFailed = await custom.annotate(image(), undefined, { providerId: 'load-fails' });
  assert.equal(loadFailed.reason, 'load-failed:missing weights');
  const loadSlow = await custom.annotate(image(), undefined, { providerId: 'load-slow' });
  assert.match(loadSlow.reason ?? '', /^load-failed:vision loader timed out/);
  const taskFailed = await custom.annotate(image(), undefined, { providerId: 'task-fails' });
  assert.equal(taskFailed.status, 'degraded');
  assert.equal(taskFailed.reason, 'task-failed:upstream 500');
  const taskSlow = await custom.annotate(image(), undefined, { providerId: 'task-slow' });
  assert.match(taskSlow.reason ?? '', /^task-failed:vision annotation timed out/);
  const invalid = await custom.annotate(image(), undefined, { providerId: 'invalid' });
  assert.equal(invalid.status, 'degraded');
  assert.match(invalid.reason ?? '', /^invalid-annotation:/);

  const fallback = createVisionProviderRegistry([
    { id: 'a', kind: 'remote', capabilities: ['caption'], annotate: () => fullAnnotation('a') },
  ]);
  assert.equal((await fallback.annotate(image())).status, 'ready');
  assert.equal((await fallback.annotate(image(), undefined, {})).status, 'ready');
  assert.equal((await createVisionProviderRegistry([]).annotate(image())).status, 'absent');
  for (const badOptions of ['x', { extra: 1 }, { providerId: '' }, { providerId: 7 }]) {
    await assert.rejects(
      () => custom.annotate(image(), undefined, badOptions),
      (error: unknown) => error instanceof VisionProviderError && error.code === VISION_PROVIDER_ERRORS.CONFIG,
    );
  }
  for (const badInput of [null, { kind: 'image', source: {} }, { kind: 'video' }]) {
    await assert.rejects(
      () => custom.annotate(badInput),
      (error: unknown) => error instanceof VisionProviderError && error.code === VISION_PROVIDER_ERRORS.CONFIG,
    );
  }
  await assert.rejects(
    () => custom.annotate(image(), { tasks: ['thermal'] }),
    (error: unknown) => error instanceof VisionProviderError && error.code === VISION_PROVIDER_ERRORS.CONFIG,
  );
});

test('Florence-2 provider validates options and exposes its contract shape', () => {
  for (const bad of [
    null, [], { runner: { run: () => 'x' }, extra: 1 },
    { runner: { run: () => 'x' }, id: '' },
    { runner: { run: () => 'x' }, modelId: 7 },
    { runner: { run: () => 'x' }, kind: 'cloud' },
    { runner: { run: () => 'x' }, capabilities: ['thermal'] },
    { runner: null },
    { runner: {} },
  ]) {
    expectCode(() => createFlorence2VisionProvider(bad), VISION_PROVIDER_ERRORS.CONFIG);
  }
  const runner = { run: () => 'x' };
  const provider = createFlorence2VisionProvider({ runner });
  assert.equal(provider.id, FLORENCE2_DEFAULTS.id);
  assert.equal(provider.modelId, 'florence-2-base-ft');
  assert.equal(provider.contract, VISION_TEXT_CONTRACT);
  assert.equal(provider.kind, 'local');
  assert.deepEqual([...provider.capabilities!], ['caption', 'ocr', 'labels', 'regions', 'grounding']);
  const custom = createFlorence2VisionProvider({
    id: 'florence-custom', modelId: 'florence-2-large', kind: 'custom',
    capabilities: ['caption'], runner: { run: () => 'cap' },
  });
  assert.equal(custom.id, 'florence-custom');
  assert.equal(custom.modelId, 'florence-2-large');
  assert.equal(custom.kind, 'custom');
});

test('Florence-2 provider maps task tokens and parses caption, OCR, labels and regions', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const results: Record<string, unknown> = {
    caption: 'A login form',
    ocr: ['Email', { text: 'Password', box: { x: 0, y: 0, width: 1, height: 1 } }],
    labels: ['form', 'button'],
    regions: [{ label: 'Email', box: { x: 0, y: 0, width: 1, height: 1 } }],
    grounding: [{ label: 'Password', x: 0, y: 0, width: 0.5, height: 0.5 }],
  };
  const runner = {
    ready: () => 'ready',
    run: (request: { task: string; prompt: string; maxTokens?: number; locale?: string }) => {
      calls.push(request as unknown as Record<string, unknown>);
      return results[request.task];
    },
  };
  const provider = createFlorence2VisionProvider({ runner });
  assert.equal(await provider.load!(), 'ready');
  const annotation = await provider.annotate(image(), {
    tasks: ['caption', 'ocr', 'labels', 'regions', 'grounding'],
    maxTokens: 128,
    locale: 'en',
  }) as { caption?: string; ocr?: unknown[]; labels?: string[]; regions?: unknown[]; grounding?: unknown[] };
  assert.equal(annotation.caption, 'A login form');
  assert.equal(annotation.ocr?.length, 2);
  assert.equal(annotation.labels?.length, 2);
  assert.equal(annotation.regions?.length, 1);
  assert.equal(annotation.grounding?.length, 1);
  assert.deepEqual(calls.map((call) => call.prompt), [
    '<CAPTION>', '<OCR>', '<OD>', '<DENSE_REGION_CAPTION>', '<CAPTION_TO_PHRASE_GROUNDING>',
  ]);
  assert.equal(calls[0]!.maxTokens, 128);
  assert.equal(calls[0]!.locale, 'en');
  const plain = createFlorence2VisionProvider({ runner: { run: () => 'cap' } });
  assert.equal((await plain.load!() as { run: () => string }).run(), 'cap');
  const defaultTask = await plain.annotate(image());
  assert.equal((defaultTask as { caption?: string }).caption, 'cap');
});

test('Florence-2 provider accepts string and object result forms', async () => {
  const provider = createFlorence2VisionProvider({
    runner: {
      run: (request: { task: string }) => {
        if (request.task === 'caption') return { caption: '  Object caption  ' };
        if (request.task === 'ocr') return 'Line one\nLine two';
        if (request.task === 'labels') return { labels: 'alpha\nbeta' };
        return { [request.task]: [{ label: 'thing', box: { x: 1, y: 1, width: 2, height: 2 } }] };
      },
    },
  });
  const annotation = await provider.annotate(image(), {
    tasks: ['caption', 'ocr', 'labels', 'regions', 'grounding'],
  }) as { caption?: string; ocr?: Array<{ text: string }>; labels?: string[]; regions?: unknown[]; grounding?: unknown[] };
  assert.equal(annotation.caption, 'Object caption');
  assert.deepEqual(annotation.ocr?.map((item) => item.text), ['Line one', 'Line two']);
  assert.deepEqual(annotation.labels, ['alpha', 'beta']);
  assert.equal(annotation.regions?.length, 1);
  assert.equal(annotation.grounding?.length, 1);
});

test('Florence-2 provider annotates frame sequences and merges results', async () => {
  const prompts: string[] = [];
  const provider = createFlorence2VisionProvider({
    runner: {
      run: (request: { task: string; input: { source: { url?: string } } }) => {
        prompts.push(`${request.task}:${request.input.source.url}`);
        if (request.task === 'caption') return request.input.source.url?.endsWith('1.png') ? 'first frame' : 'second frame';
        if (request.task === 'labels') return request.input.source.url?.endsWith('1.png') ? ['a'] : ['a', 'b'];
        return ['line'];
      },
    },
  });
  const frames: VisionInput = {
    kind: 'frames',
    frames: [
      { kind: 'image', source: { url: 'https://example.test/1.png' } },
      { kind: 'image', source: { url: 'https://example.test/2.png' } },
    ],
    timestamps: [0, 1],
  };
  const annotation = await provider.annotate(frames, { tasks: ['caption', 'labels', 'ocr'] }) as {
    caption?: string; labels?: string[]; ocr?: unknown[];
  };
  assert.equal(annotation.caption, 'first frame\nsecond frame');
  assert.deepEqual(annotation.labels, ['a', 'b']);
  assert.equal(annotation.ocr?.length, 2);
  assert.equal(prompts.length, 6);
  assert.equal(prompts[0], 'caption:https://example.test/1.png');
});

test('Florence-2 provider rejects malformed runner results', async () => {
  const cases: Array<[VisionCapability, unknown, RegExp]> = [
    ['caption', 7, /caption result must be a non-empty string/],
    ['caption', '   ', /caption result must be a non-empty string/],
    ['ocr', 7, /ocr result must be a string, array or \{ ocr \}/],
    ['ocr', [], /ocr result is empty/],
    ['ocr', [''], /ocr line must not be empty/],
    ['ocr', [{ text: '' }], /ocr entries must be strings/],
    ['ocr', [7], /ocr entries must be strings/],
    ['labels', [], /labels result is empty/],
    ['labels', [{ text: 'x' }], /labels result must contain non-empty strings/],
    ['regions', [], /regions result is empty/],
    ['regions', [{ box: { x: 0, y: 0, width: 1, height: 1 } }], /regions entries need a label/],
    ['regions', [7], /regions entries need a label/],
    ['grounding', [{ label: '  ', box: { x: 0, y: 0, width: 1, height: 1 } }], /grounding entries need a label/],
    ['grounding', { nope: [] }, /grounding result must be a string, array or/],
  ];
  for (const [task, result, pattern] of cases) {
    const provider = createFlorence2VisionProvider({ runner: { run: () => result } });
    await assert.rejects(
      async () => { await provider.annotate(image(), { tasks: [task] }); },
      (error: unknown) => error instanceof VisionProviderError
        && error.code === VISION_PROVIDER_ERRORS.FAILED && pattern.test(error.message),
      `${task}:${JSON.stringify(result)}`,
    );
  }
});
