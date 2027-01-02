import test from 'node:test';
import assert from 'node:assert/strict';
import { SKILL_DISTILL_SCHEMA, SKILL_REWRITE_SCHEMA } from '@agentix-e/operon-specs';
import { skills as __skills } from '@agentix-e/operon-runtime';
import {
  NODE_ERRORS, NODE_SKILLS_ENV, NODE_SKILLS_PLANE_DEFAULTS, NodeError,
  createNodeSkillsPlane, createNodeSkillsPlaneFromEnv,
} from '../dist/index.js';

const expectNodeError = (code: string) => (error: unknown): boolean => {
  assert.equal(error instanceof NodeError, true);
  assert.equal((error as NodeError).code, code);
  return true;
};

const ARTICLE = {
  kind: 'article',
  source: 'https://example.test/orders',
  title: 'Order guide',
  text: [
    '# Order guide',
    '',
    'Fetch the orders from the API endpoint.',
    '',
    'Read the order fields carefully.',
    '',
    'Read the line items carefully.',
    '',
    'Report the summary to the user.',
    '',
    '```js',
    'const total = 1;',
    'console.log(total);',
    '```',
    '',
  ].join('\n'),
};

const CLEAN = [
  '---',
  'name: demo-skill',
  'description: Fetch orders and report a summary',
  '---',
  '',
  '# Demo',
  '',
  '1. Fetch the orders from the API',
  '2. Report the summary to the user',
  '',
  '## Notes',
  '',
  'Read [the guide](docs/guide.md) and run `scripts/run.js`.',
  '',
  '```js',
  'function run(input) {',
  '  return input;',
  '}',
  '```',
  '',
].join('\n');

const CLEAN_FILES = [
  { path: 'docs/guide.md', content: '# Guide\n' },
  { path: 'scripts/run.js', content: 'function run(input) {\n  return input;\n}\n' },
];

const validDoc = { text: CLEAN, files: CLEAN_FILES };

const modelCandidate = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  modelId: `${id}-model`,
  available: true,
  costTier: 0,
  qualityTier: 3,
  latencyMs: 100,
  capabilities: ['caption'],
  remote: false,
  ...overrides,
});

const planFor = (request: any, chosenId: string) => ({
  schema: 'operon.model.select/1',
  kind: request.kind,
  chosenId,
  fallbackIds: [],
  confidence: 0.9,
  reason: 'spy',
  source: 'heuristic',
});

const annotationProvider = (id = 'stub-vision', capabilities: string[] = ['caption', 'ocr']) => ({
  id,
  contract: 'operon.vision.text/1',
  kind: 'custom',
  capabilities,
  annotate: async (_input: unknown, request: { tasks: string[] }) => ({
    schema: 'operon.vision.annotation/1',
    providerId: id,
    capabilities: request.tasks,
    caption: `seen by ${id}`,
  }),
});

const approval = {
  platform: 'p',
  category: 'c',
  author: 'alice',
  approve: true,
  lift: { withSkill: 1, without: 0 },
};

test('skills plane exposes the defaults, env names and validated option surface', () => {
  assert.deepEqual(NODE_SKILLS_PLANE_DEFAULTS, {
    platform: 'operon-node',
    category: 'general',
    author: 'operon-node',
    wikiTopK: 5,
    wikiTopKMax: 50,
    advisorTimeoutMs: 30000,
    advisorCacheSize: 16,
    remoteTimeoutMs: 120000,
    remoteMaxTokens: 16000,
    visionMaxTokens: 512,
    advisorMaxTokens: 300,
    packagePolicy: 'strict',
    condaBackend: 'auto',
    condaChannels: 'conda-forge',
    packageTimeoutMs: 600000,
  });
  assert.deepEqual(NODE_SKILLS_ENV, {
    baseUrl: 'OPERON_MODEL_BASE_URL',
    apiKey: 'OPERON_MODEL_API_KEY',
    model: 'OPERON_MODEL',
    distillModel: 'OPERON_SKILLS_DISTILL_MODEL',
    rewriteModel: 'OPERON_SKILLS_REWRITE_MODEL',
    visionModel: 'OPERON_SKILLS_VISION_MODEL',
    advisorModel: 'OPERON_SKILLS_ADVISOR_MODEL',
    timeoutMs: 'OPERON_MODEL_TIMEOUT_MS',
    maxTokens: 'OPERON_MODEL_MAX_TOKENS',
    offline: 'OPERON_SKILLS_OFFLINE',
    envRoot: 'OPERON_ENV_ROOT',
    skillsRoot: 'OPERON_SKILLS_ROOT',
    pkgPolicy: 'OPERON_PKG_POLICY',
    pkgOffline: 'OPERON_PKG_OFFLINE',
    pkgWheelhouse: 'OPERON_PKG_WHEELHOUSE',
    pkgCondaChannels: 'OPERON_PKG_CONDA_CHANNELS',
    pkgCondaBackend: 'OPERON_PKG_CONDA_BACKEND',
    pkgTimeoutMs: 'OPERON_PKG_TIMEOUT_MS',
  });
  const wiki = new __skills.SkillWiki();
  const plane = createNodeSkillsPlane({ wiki });
  assert.deepEqual(Object.keys(plane).sort(), [
    'annotateVision', 'extendSkill', 'gcEnvironments', 'importResource', 'importSkillDocument',
    'materializeEnvironment', 'optimizeSkill', 'searchWiki', 'selectModel', 'validateSkill',
    'verifyEnvironment',
  ]);
  const selector = { select: async (request: any) => planFor(request, request.candidates[0].id) };
  const provider = { id: 'd1', contract: SKILL_DISTILL_SCHEMA, distill: async () => ({}) };
  const constructed = createNodeSkillsPlane({
    wiki,
    providerId: 'd1',
    registry: { resolve: () => provider },
    visionProvider: annotationProvider(),
    visionProviders: [annotationProvider('second')],
    rewriter: __skills.createDeterministicSkillRewriter(),
    modelSelector: selector,
    distillModels: [modelCandidate('m1')],
    visionModels: [modelCandidate('v1', { capabilities: ['caption'] })],
    approve: true,
    lift: { withSkill: 1, without: 0 },
    onlineAcquire: false,
  });
  assert.equal(typeof constructed.importResource, 'function');

  for (const bad of [
    undefined,
    null,
    [],
    {},
    { wiki: {} },
    { wiki, extra: true },
    { wiki, platform: '' },
    { wiki, category: 5 },
    { wiki, author: '  ' },
    { wiki, wikiTopK: 0 },
    { wiki, wikiTopK: 51 },
    { wiki, wikiTopKMax: 0 },
    { wiki, wikiTopK: 2, wikiTopKMax: 1 },
    { wiki, advisorTimeoutMs: 0 },
    { wiki, advisorCacheSize: -1 },
    { wiki, codeCheck: { check: 1 } },
    { wiki, rewriter: 5 },
    { wiki, rewriter: {} },
    { wiki, distillProvider: {} },
    { wiki, distillProvider: { id: '', distill() {} } },
    { wiki, providerId: '' },
    { wiki, registry: {} },
    { wiki, visionProvider: {} },
    { wiki, visionProviders: {} },
    { wiki, visionProviders: [{ id: 'x' }] },
    { wiki, visionProviders: [annotationProvider('dup'), annotationProvider('dup')] },
    { wiki, distillModels: [] },
    { wiki, visionModels: [modelCandidate('v')] },
    { wiki, rewriteModels: 'm' },
    { wiki, modelSelector: {} },
    { wiki, advisor: { id: 'bad' } },
    { wiki, approve: 'yes' },
    { wiki, onlineAcquire: 'no' },
    { wiki, lift: 5 },
    { wiki, lift: { withSkill: 1 } },
    { wiki, lift: { withSkill: Infinity, without: 0 } },
  ]) {
    assert.throws(() => createNodeSkillsPlane(bad as never), expectNodeError(NODE_ERRORS.SKILLS_INPUT),
      JSON.stringify(bad));
  }
});

test('importResource delegates to the Resource2Skill pipeline, records selection and refuses malformed input', async () => {
  const wiki = new __skills.SkillWiki();
  const selectorCalls: any[] = [];
  const selector = {
    select: async (request: any) => {
      selectorCalls.push(request);
      return planFor(request, request.candidates[0].id);
    },
  };
  const plane = createNodeSkillsPlane({
    ...approval,
    wiki,
    modelSelector: selector,
    distillModels: [modelCandidate('m1')],
  });
  const imported = await plane.importResource({ resource: ARTICLE, actor: 'bob' });
  assert.equal(imported.ok, true, String(imported.detail));
  assert.equal(imported.selection?.distill?.chosenId, 'm1');
  assert.equal(imported.selection?.distill?.modelId, 'm1-model');
  assert.equal(selectorCalls.length, 1);
  assert.equal(selectorCalls[0].kind, 'distill');
  assert.equal(wiki.list().length, 1);

  const duplicate = await plane.importResource({ resource: ARTICLE, actor: 'bob' });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, 'E_ACCEPT_DEDUPLICATION');

  const direct = createNodeSkillsPlane({ ...approval, wiki });
  const refused = await direct.importResource({
    resource: { kind: 'article', source: 'https://example.test/empty', title: 'Empty', text: '' },
    actor: 'bob',
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'E_RESOURCE_SOURCE');

  for (const bad of [
    null,
    'text',
    {},
    { resource: ARTICLE, extra: 1 },
    { resource: ARTICLE, id: 5 },
    { resource: ARTICLE, origin: 5 },
    { resource: ARTICLE, actor: 5 },
    { resource: ARTICLE, note: 5 },
    { resource: ARTICLE, query: 5 },
    { resource: ARTICLE, platform: '' },
    { resource: ARTICLE, platform: 5 },
    { resource: ARTICLE, category: '' },
    { resource: ARTICLE, category: 5 },
    { resource: ARTICLE, domainTree: 'a' },
    { resource: ARTICLE, domainTree: ['a', 5] },
    { resource: ARTICLE, approve: 'yes' },
    { resource: ARTICLE, onlineAcquire: 'yes' },
    { resource: ARTICLE, lift: null },
    { resource: ARTICLE, lift: { withSkill: 1 } },
    { resource: ARTICLE, lift: { withSkill: Infinity, without: 0 } },
  ]) {
    await assert.rejects(
      () => direct.importResource(bad),
      expectNodeError(NODE_ERRORS.SKILLS_INPUT),
      JSON.stringify(bad),
    );
  }
  const explicitWiki = new __skills.SkillWiki();
  const explicitPlane = createNodeSkillsPlane({ ...approval, wiki: explicitWiki });
  const explicit = await explicitPlane.importResource({
    resource: ARTICLE,
    actor: 'bob',
    platform: 'custom',
    category: 'custom',
    domainTree: ['engineering'],
    approve: true,
    onlineAcquire: false,
    lift: { withSkill: 2, without: 1 },
    id: 'a'.repeat(64),
    origin: 'job:test',
    note: 'reviewed',
    query: 'order guide',
  });
  assert.equal(explicit.ok, true, String(explicit.detail));
});

test('validateSkill covers syntax ports while optimize and extend inject the rewriter with selection binding', async () => {
  const wiki = new __skills.SkillWiki();
  const plane = createNodeSkillsPlane({ wiki });
  const valid = plane.validateSkill(validDoc);
  assert.equal(valid.ok, true);
  assert.equal(valid.syntax, 'checked');
  const broken = '---\nname: demo\ndescription: demo\n---\n\n1. Run\n\n```js\nconst = ;\n```\n';
  assert.equal(plane.validateSkill({ text: broken }).syntax, 'checked');
  assert.equal(
    plane.validateSkill({ text: broken }).diagnostics.some((item) => item.code === 'E_SKILL_DOC_CODE_SYNTAX'),
    true,
  );

  const unchecked = createNodeSkillsPlane({ wiki, codeCheck: null });
  assert.equal(unchecked.validateSkill({ text: broken }).syntax, 'unchecked');
  const custom = createNodeSkillsPlane({ wiki, codeCheck: { check: () => ({ syntax: 'valid' as const }) } });
  assert.equal(custom.validateSkill({ text: broken }).syntax, 'checked');

  for (const bad of [null, 'text', {}, { text: 5 }, { text: CLEAN, extra: true }]) {
    assert.throws(() => plane.validateSkill(bad), expectNodeError(NODE_ERRORS.SKILLS_INPUT), JSON.stringify(bad));
  }
  const unsafePath = plane.validateSkill({ text: CLEAN, files: [{ path: '../escape', content: 'x' }] });
  assert.equal(unsafePath.ok, false);
  assert.equal(
    unsafePath.diagnostics.some((item) => item.code === 'E_SKILL_DOC_FILE_PATH'),
    true,
  );
  const tooLong = plane.validateSkill({ text: 'x'.repeat(200001) });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.diagnostics.some((item) => item.code === 'E_SKILL_DOC_TOO_LONG'), true);
  assert.throws(
    () => plane.validateSkill({ text: 'x'.repeat(800001) }),
    expectNodeError(NODE_ERRORS.SKILLS_INPUT),
  );

  const selectionCalls: any[] = [];
  const selector = {
    select: async (request: any) => {
      selectionCalls.push(request);
      return planFor(request, request.candidates[0].id);
    },
  };
  const rewriteModels = [modelCandidate('rw', { capabilities: ['rewrite'] })];
  const rewritten = createNodeSkillsPlane({
    wiki,
    rewriter: __skills.createDeterministicSkillRewriter(),
    modelSelector: selector,
    rewriteModels,
  });
  const optimized = await rewritten.optimizeSkill({ text: `${CLEAN}\n\n\n` });
  assert.equal(optimized.rewritten, true);
  assert.equal((optimized.selection as { chosenId?: string } | undefined)?.chosenId, 'rw');
  assert.equal(selectionCalls[0].kind, 'rewrite');
  assert.equal(selectionCalls[0].features.operation, 'optimize');
  const extended = await rewritten.extendSkill({
    text: CLEAN,
    instruction: 'add a step that verifies the response',
  });
  assert.equal(extended.rewritten, true);
  assert.equal((extended.selection as { chosenId?: string } | undefined)?.chosenId, 'rw');
  assert.equal(selectionCalls[1].features.operation, 'extend');

  const plain = createNodeSkillsPlane({
    wiki,
    rewriter: __skills.createDeterministicSkillRewriter(),
  });
  const fixed = await plain.optimizeSkill({ text: `${CLEAN}\n\n\n` });
  assert.equal(fixed.rewritten, true);
  assert.equal((fixed as { selection?: unknown }).selection, undefined);
  const extendedPlain = await plain.extendSkill({
    text: CLEAN,
    instruction: 'add a step that verifies the response',
  });
  assert.equal(extendedPlain.rewritten, true);

  const providerOptimize = await plain.optimizeSkill({
    text: CLEAN,
    rewriter: { id: 'inline', rewrite: () => ({ schema: SKILL_REWRITE_SCHEMA, skillName: 'demo-skill', text: CLEAN, files: CLEAN_FILES }) },
  } as never);
  assert.equal(providerOptimize.rewritten, true);

  for (const bad of [null, {}, { text: 5 }, { text: CLEAN, extra: 1 }]) {
    await assert.rejects(() => plane.optimizeSkill(bad), expectNodeError(NODE_ERRORS.SKILLS_INPUT));
  }
  for (const bad of [null, {}, { text: CLEAN }, { text: CLEAN, instruction: 5 },
    { text: CLEAN, instruction: 'add a step', extra: 1 }]) {
    await assert.rejects(() => plane.extendSkill(bad), expectNodeError(NODE_ERRORS.SKILLS_INPUT));
  }
});

test('importSkillDocument converts extras, imports approved documents and validates its body', () => {
  const wiki = new __skills.SkillWiki();
  const plane = createNodeSkillsPlane({ ...approval, wiki });
  const imported = plane.importSkillDocument({
    text: CLEAN,
    extras: {
      'docs/guide.md': '# Guide\n',
      'scripts/run.js': 'function run(input) {\n  return input;\n}\n',
    },
    actor: 'bob',
  });
  assert.equal(imported.ok, true, String(imported.detail));
  assert.equal(wiki.list().length, 1);

  const secondWiki = new __skills.SkillWiki();
  const second = createNodeSkillsPlane({ ...approval, wiki: secondWiki });
  const filesImport = second.importSkillDocument({ text: CLEAN, files: CLEAN_FILES, actor: 'bob' });
  assert.equal(filesImport.ok, true, String(filesImport.detail));
  const duplicate = second.importSkillDocument({ text: CLEAN, files: CLEAN_FILES, actor: 'bob' });
  assert.equal(duplicate.ok, true, String(duplicate.detail));
  assert.equal(secondWiki.list().length, 1);

  const brokenDoc = '---\nname: bad\n---\n\nno steps here\n';
  const rejected = second.importSkillDocument({ text: brokenDoc, approve: true });
  assert.equal(rejected.ok, false);

  for (const bad of [
    null,
    'text',
    {},
    { text: 5 },
    { text: CLEAN, extra: true },
    { text: CLEAN, platform: '' },
    { text: CLEAN, platform: 5 },
    { text: CLEAN, category: '' },
    { text: CLEAN, category: 5 },
    { text: CLEAN, files: 'nope' },
    { text: CLEAN, extras: 'nope' },
    { text: CLEAN, extras: { 'a.txt': 5 } },
  ]) {
    assert.throws(() => plane.importSkillDocument(bad), expectNodeError(NODE_ERRORS.SKILLS_INPUT),
      JSON.stringify(bad));
  }
  const arbitraryPlatform = plane.importSkillDocument({
    text: CLEAN,
    files: CLEAN_FILES,
    actor: 'bob',
    platform: 'custom',
    category: 'custom',
  });
  assert.equal(arbitraryPlatform.ok, true);
});

test('searchWiki serves retrieve or dispatcher stores, bounds topK and refuses malformed input', async () => {
  const wiki = new __skills.SkillWiki();
  const plane = createNodeSkillsPlane({ ...approval, wiki, wikiTopK: 2 });
  await plane.importResource({ resource: ARTICLE, actor: 'bob' });
  const result = plane.searchWiki({ q: 'order guide' });
  assert.equal(result.query, 'order guide');
  assert.equal(result.topK, 2);
  assert.equal(result.hits.length >= 1, true);
  assert.match(result.hits[0]!.digest, /^[0-9a-f]{64}$/);
  const limited = plane.searchWiki('order guide');
  assert.equal(limited.topK, 2);
  assert.equal(plane.searchWiki({ q: 'order', topK: 5 }).topK, 5);

  for (const bad of [
    null, 5, [], '', '   ', {}, { q: '' }, { q: 5 }, { q: 'x', extra: 1 },
    { q: 'x', topK: 0 }, { q: 'x', topK: 51 }, { q: 'x', topK: 1.5 }, { q: 'x', topK: '5' },
  ]) {
    assert.throws(() => plane.searchWiki(bad), expectNodeError(NODE_ERRORS.SKILLS_INPUT), JSON.stringify(bad));
  }

  const base = new __skills.SkillWiki();
  base.put({
    path: ['skills', 'p', 'c', 'demo'],
    name: 'demo',
    description: 'demo skill',
    steps: [{ op: 'read', description: 'demo step' }],
  } as never);
  const storeOnly = {
    nodes: base.nodes,
    put: (skill: never) => base.put(skill),
    get: (digest: string) => base.get(digest),
    list: () => base.list(),
  };
  const dispatcherPlane = createNodeSkillsPlane({ wiki: storeOnly });
  const dispatched = dispatcherPlane.searchWiki({ q: 'demo' });
  assert.equal(dispatched.hits.length, 1);
  assert.equal(dispatched.hits[0]!.name, 'demo');

  const throwing = createNodeSkillsPlane({
    wiki: { retrieve: () => { throw new Error('boom'); } },
  });
  assert.throws(() => throwing.searchWiki('q'), expectNodeError(NODE_ERRORS.SKILLS_FAILED));
  const skilling = createNodeSkillsPlane({
    wiki: { retrieve: () => { throw new NodeError(NODE_ERRORS.SKILLS_INPUT, 'bad query'); } },
  });
  assert.throws(() => skilling.searchWiki('q'), expectNodeError(NODE_ERRORS.SKILLS_INPUT));
});

test('a retrieve-only wiki still validates, optimizes, annotates and selects while refusing imports', async () => {
  const readOnly = {
    retrieve: (query: string, options: { topK?: number } = {}) => [
      { digest: 'd'.repeat(64), path: ['skills', 'p', 'c', 'id'], name: query, score: 1, topK: options.topK },
    ],
  };
  const plane = createNodeSkillsPlane({ wiki: readOnly });
  assert.equal(typeof plane.validateSkill(validDoc).ok, 'boolean');
  assert.equal(plane.searchWiki('demo').hits[0]!.name, 'demo');
  const optimized = await plane.optimizeSkill({ text: `${CLEAN}\n\n\n` });
  assert.equal(optimized.changed, true);
  const extended = await plane.extendSkill({ text: CLEAN, instruction: 'add a step that verifies the response' });
  assert.equal(extended.rewritten, false);
  await assert.rejects(() => plane.importResource({ resource: ARTICLE }),
    expectNodeError(NODE_ERRORS.SKILLS_INPUT));
  assert.throws(() => plane.importSkillDocument({ text: CLEAN }),
    expectNodeError(NODE_ERRORS.SKILLS_INPUT));
  const selected = await plane.selectModel({ kind: 'vision', candidates: [modelCandidate('local')] });
  assert.equal(selected.chosenId, 'local');
  const vision = await plane.annotateVision({
    image: { kind: 'image', source: { bytes: new Uint8Array([1, 2, 3]) } },
  });
  assert.deepEqual(vision, { vision: null, providerId: null, status: 'absent', fallback: 'no-provider' });
});

test('annotateVision covers ready, absent, degraded and malformed bodies', async () => {
  const wiki = new __skills.SkillWiki();
  const provider = annotationProvider();
  const plane = createNodeSkillsPlane({ wiki, visionProvider: provider });
  const image = { kind: 'image', source: { bytes: new Uint8Array([1, 2, 3]) } };
  const ready = await plane.annotateVision({ image, tasks: ['caption'], providerId: 'stub-vision' });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.providerId, 'stub-vision');
  assert.equal(ready.vision?.caption, 'seen by stub-vision');
  assert.equal(ready.fallback, null);

  const missingTask = await plane.annotateVision({ image, tasks: ['grounding'] });
  assert.equal(missingTask.status, 'absent');
  assert.equal(missingTask.fallback, 'no-provider');
  assert.equal(missingTask.vision, null);

  const unknownProvider = await plane.annotateVision({ image, providerId: 'missing' });
  assert.equal(unknownProvider.status, 'absent');
  assert.equal(unknownProvider.fallback, 'no-provider');

  const multi = createNodeSkillsPlane({
    wiki,
    visionProviders: [annotationProvider('v1'), annotationProvider('v2')],
  });
  const picked = await multi.annotateVision({ image, providerId: 'v2' });
  assert.equal(picked.providerId, 'v2');
  assert.equal(picked.status, 'ready');

  const failing = createNodeSkillsPlane({
    wiki,
    visionProvider: { id: 'broken', annotate: () => { throw new Error('broken'); } },
  });
  const degraded = await failing.annotateVision({ image });
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.vision, null);
  assert.match(String(degraded.fallback), /^task-failed:/);

  const invalid = createNodeSkillsPlane({
    wiki,
    visionProvider: { id: 'invalid', annotate: () => ({ schema: 'wrong' }) },
  });
  const invalidAnnotation = await invalid.annotateVision({ image });
  assert.equal(invalidAnnotation.status, 'degraded');
  assert.equal(invalidAnnotation.vision, null);
  assert.match(String(invalidAnnotation.fallback), /invalid-annotation/);

  const noLoader = createNodeSkillsPlane({
    wiki,
    visionProvider: { id: 'local-only', kind: 'local', annotate: () => ({}) },
  });
  const absent = await noLoader.annotateVision({ image });
  assert.equal(absent.status, 'absent');
  assert.equal(absent.fallback, 'no-loader');

  for (const bad of [
    null,
    'text',
    {},
    { image, extra: 1 },
    { image: { kind: 'image', source: {} } },
    { image, tasks: ['not-a-task'] },
    { image, providerId: '' },
    { image, providerId: 5 },
  ]) {
    await assert.rejects(() => plane.annotateVision(bad), expectNodeError(NODE_ERRORS.SKILLS_INPUT),
      JSON.stringify(bad));
  }
  const registryError = createNodeSkillsPlane({
    wiki,
    visionProvider: {
      id: 'bad registry', annotate: async () => ({}),
    },
  });
  assert.equal(typeof registryError.annotateVision, 'function');
});

test('selectModel accepts wrapped select bodies, falls back on advisor errors and wraps engine failures', async () => {
  const wiki = new __skills.SkillWiki();
  const candidates = [
    modelCandidate('local', { qualityTier: 5 }),
    modelCandidate('remote', { costTier: 5, qualityTier: 3, latencyMs: 400, remote: true }),
  ];
  const plane = createNodeSkillsPlane({ wiki });
  const heuristic = await plane.selectModel({ kind: 'vision', candidates });
  assert.equal(heuristic.chosenId, 'local');
  const wrapped = await plane.selectModel({ select: { kind: 'vision', candidates } });
  assert.equal(wrapped.chosenId, 'local');
  assert.equal(heuristic.source, 'heuristic');

  const advisor = createNodeSkillsPlane({
    wiki,
    advisor: { id: 'stub-advisor', advise: async () => ({ chosenId: 'remote', reason: 'best' }) },
  });
  const advised = await advisor.selectModel({ kind: 'vision', candidates });
  assert.equal(advised.source, 'llm');
  assert.equal(advised.chosenId, 'remote');

  for (const bad of [null, {}, { select: { kind: 'vision', candidates: [] } },
    { select: { kind: 'vision', candidates }, extra: 1 },
    { kind: 'vision', candidates, extra: 1 },
    { kind: 'vision', candidates: [] },
    { kind: 'vision', candidates, constraints: { maxLatencyMs: 1 } }]) {
    await assert.rejects(() => plane.selectModel(bad), expectNodeError(NODE_ERRORS.SKILLS_INPUT),
      JSON.stringify(bad));
  }

  const throwing = createNodeSkillsPlane({
    wiki,
    modelSelector: { select: async () => { throw new Error('boom'); } },
  });
  await assert.rejects(() => throwing.selectModel({ kind: 'vision', candidates }),
    expectNodeError(NODE_ERRORS.SKILLS_FAILED));
  const coded = createNodeSkillsPlane({
    wiki,
    modelSelector: {
      select: async () => {
        throw Object.assign(new Error('weird'), { code: 'E_CUSTOM' });
      },
    },
  });
  await assert.rejects(() => coded.selectModel({ kind: 'vision', candidates }),
    (error: unknown) => {
      assert.equal((error as NodeError).code, NODE_ERRORS.SKILLS_FAILED);
      assert.equal((error as NodeError).message, 'E_CUSTOM: weird');
      return true;
    });
});

test('createNodeSkillsPlaneFromEnv validates configuration and keeps local defaults offline', async () => {
  for (const bad of [null, [], 'x', 5]) {
    assert.throws(() => createNodeSkillsPlaneFromEnv(bad as never), expectNodeError(NODE_ERRORS.CONFIG));
  }
  const validEnv = {
    [NODE_SKILLS_ENV.baseUrl]: 'https://llm.example.test/v1/',
    [NODE_SKILLS_ENV.apiKey]: 'sk-secret',
    [NODE_SKILLS_ENV.model]: 'base-model',
  };
  assert.throws(() => createNodeSkillsPlaneFromEnv(validEnv, null as never), expectNodeError(NODE_ERRORS.CONFIG));
  assert.throws(() => createNodeSkillsPlaneFromEnv(validEnv, { unknown: 1 } as never),
    expectNodeError(NODE_ERRORS.CONFIG));
  assert.throws(() => createNodeSkillsPlaneFromEnv(validEnv, { fetchImpl: 5 } as never),
    expectNodeError(NODE_ERRORS.CONFIG));
  assert.throws(() => createNodeSkillsPlaneFromEnv({ ...validEnv, [NODE_SKILLS_ENV.model]: 5 }),
    expectNodeError(NODE_ERRORS.CONFIG));
  assert.throws(() => createNodeSkillsPlaneFromEnv({ [NODE_SKILLS_ENV.baseUrl]: 'https://x' }),
    (error: unknown) => {
      assert.equal((error as NodeError).code, NODE_ERRORS.CONFIG);
      assert.equal((error as NodeError).message,
        'OPERON_MODEL_BASE_URL and OPERON_MODEL_API_KEY must be set together');
      return true;
    });
  assert.throws(() => createNodeSkillsPlaneFromEnv({ [NODE_SKILLS_ENV.apiKey]: 'sk-only' }),
    expectNodeError(NODE_ERRORS.CONFIG));
  assert.throws(() => createNodeSkillsPlaneFromEnv({
    [NODE_SKILLS_ENV.baseUrl]: 'https://x', [NODE_SKILLS_ENV.apiKey]: 'k',
  }), (error: unknown) => {
    assert.equal((error as NodeError).message,
      'OPERON_MODEL is required when remote models are configured');
    return true;
  });
  for (const timeout of ['abc', '0', '600001', '1.5']) {
    assert.throws(() => createNodeSkillsPlaneFromEnv({
      ...validEnv, [NODE_SKILLS_ENV.timeoutMs]: timeout,
    }), expectNodeError(NODE_ERRORS.CONFIG), timeout);
  }
  for (const maxTokens of ['abc', '0', '32769']) {
    assert.throws(() => createNodeSkillsPlaneFromEnv({
      ...validEnv, [NODE_SKILLS_ENV.maxTokens]: maxTokens,
    }), expectNodeError(NODE_ERRORS.CONFIG), maxTokens);
  }
  for (const offline of ['sometimes', 5]) {
    assert.throws(() => createNodeSkillsPlaneFromEnv({
      ...validEnv, [NODE_SKILLS_ENV.offline]: offline,
    }), expectNodeError(NODE_ERRORS.CONFIG), String(offline));
  }

  const local = createNodeSkillsPlaneFromEnv();
  assert.equal(local.validateSkill(validDoc).ok, true);
  assert.deepEqual(local.searchWiki({ q: 'anything' }).hits, []);
  assert.equal((await local.selectModel({ kind: 'vision', candidates: [modelCandidate('m')] })).source, 'heuristic');
  assert.equal((await local.annotateVision({
    image: { kind: 'image', source: { bytes: new Uint8Array([1]) } },
  })).status, 'absent');
  const blank = createNodeSkillsPlaneFromEnv({
    [NODE_SKILLS_ENV.baseUrl]: '   ',
    [NODE_SKILLS_ENV.apiKey]: '   ',
    [NODE_SKILLS_ENV.offline]: '   ',
  });
  assert.equal(blank.validateSkill(validDoc).ok, true);
  for (const flag of ['1', 'true', 'YES', 'on', '0', 'false', 'no', 'OFF']) {
    const plane = createNodeSkillsPlaneFromEnv({ [NODE_SKILLS_ENV.offline]: flag });
    assert.equal(plane.validateSkill(validDoc).ok, true);
  }
});

test('createNodeSkillsPlaneFromEnv wires remote providers, honors role models and stays offline on demand', async () => {
  const env = {
    [NODE_SKILLS_ENV.baseUrl]: 'https://llm.example.test/v1/',
    [NODE_SKILLS_ENV.apiKey]: 'sk-secret',
    [NODE_SKILLS_ENV.model]: 'base-model',
    [NODE_SKILLS_ENV.advisorModel]: 'advisor-x',
    [NODE_SKILLS_ENV.timeoutMs]: '5000',
    [NODE_SKILLS_ENV.maxTokens]: '2048',
  };
  const requests: Array<{ url: string; body: any; headers: Record<string, string> }> = [];
  const fetchImpl = async (url: string, init: Record<string, unknown>) => {
    const body = JSON.parse(String(init.body)) as Record<string, any>;
    requests.push({ url, body, headers: init.headers as Record<string, string> });
    const content = body.model === 'advisor-x'
      ? JSON.stringify({ chosenId: 'remote', reason: 'best' })
      : JSON.stringify({ caption: 'seen from model' });
    return {
      status: 200,
      text: async () => JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content } }],
      }),
    };
  };
  const wiki = new __skills.SkillWiki();
  const plane = createNodeSkillsPlaneFromEnv(env, { wiki, fetchImpl });
  const vision = await plane.annotateVision({
    image: { kind: 'image', source: { url: 'https://example.test/a.png' } },
    tasks: ['caption'],
  });
  assert.equal(vision.status, 'ready');
  assert.equal(vision.vision?.caption, 'seen from model');
  assert.equal(requests[0]!.url, 'https://llm.example.test/v1/chat/completions');
  assert.equal(requests[0]!.body.model, 'base-model');
  assert.equal(requests[0]!.headers.authorization, 'Bearer sk-secret');

  const candidates = [modelCandidate('local'), modelCandidate('remote', {
    costTier: 1, qualityTier: 5, latencyMs: 120, remote: true,
  })];
  const plan = await plane.selectModel({ kind: 'vision', candidates });
  assert.equal(plan.source, 'llm');
  assert.equal(plan.advisorId, 'openai-compatible-advisor');
  assert.equal(plan.chosenId, 'remote');
  assert.equal(requests[1]!.body.model, 'advisor-x');

  const offlineEnv = { ...env, [NODE_SKILLS_ENV.offline]: 'true' };
  let offlineFetches = 0;
  const offlineWiki = new __skills.SkillWiki();
  const offline = createNodeSkillsPlaneFromEnv(offlineEnv, {
    wiki: offlineWiki,
    fetchImpl: async () => {
      offlineFetches += 1;
      throw new Error('offline must not fetch');
    },
    approve: true,
    lift: { withSkill: 1, without: 0 },
    author: 'alice',
    platform: 'p',
    category: 'c',
  });
  const annotated = await offline.annotateVision({
    image: { kind: 'image', source: { bytes: new Uint8Array([1]) } },
  });
  assert.equal(annotated.status, 'absent');
  assert.equal(annotated.vision, null);
  const offlinePlan = await offline.selectModel({ kind: 'vision', candidates });
  assert.equal(offlinePlan.source, 'heuristic');
  const imported = await offline.importResource({ resource: ARTICLE, actor: 'bob' });
  assert.equal(imported.ok, true, String(imported.detail));
  assert.equal(offlineWiki.list().length, 1);
  assert.equal(offlineFetches, 0);
});

test('createNodeSkillsPlaneFromEnv lets host deps override remote providers and selectors', async () => {
  const env = {
    [NODE_SKILLS_ENV.baseUrl]: 'https://llm.example.test/v1/',
    [NODE_SKILLS_ENV.apiKey]: 'sk-secret',
    [NODE_SKILLS_ENV.model]: 'base-model',
  };
  const customVision = annotationProvider('custom-vision');
  const customDistill = {
    id: 'custom-distill', contract: SKILL_DISTILL_SCHEMA, distill: async () => ({}),
  };
  const customRewriter = __skills.createDeterministicSkillRewriter();
  const customSelector = {
    select: async (request: any) => planFor(request, request.candidates[0].id),
  };
  let fetches = 0;
  const wiki = new __skills.SkillWiki();
  const plane = createNodeSkillsPlaneFromEnv(env, {
    wiki,
    fetchImpl: async () => {
      fetches += 1;
      throw new Error('deps override must skip remote clients');
    },
    distillProvider: customDistill,
    rewriter: customRewriter,
    visionProviders: [customVision],
    modelSelector: customSelector,
    codeCheck: null,
  });
  const annotated = await plane.annotateVision({
    image: { kind: 'image', source: { bytes: new Uint8Array([1]) } },
  });
  assert.equal(annotated.providerId, 'custom-vision');
  assert.equal(annotated.status, 'ready');
  const selected = await plane.selectModel({ kind: 'vision', candidates: [modelCandidate('m')] });
  assert.equal(selected.chosenId, 'm');
  const broken = '---\nname: demo\ndescription: demo\n---\n\n1. Run\n\n```js\nconst = ;\n```\n';
  assert.equal(plane.validateSkill({ text: broken }).syntax, 'unchecked');
  const optimized = await plane.optimizeSkill({ text: `${CLEAN}\n\n\n` });
  assert.equal(optimized.rewritten, true);
  assert.equal(fetches, 0);
  const withAdvisor = createNodeSkillsPlaneFromEnv(env, {
    wiki,
    fetchImpl: async () => {
      fetches += 1;
      throw new Error('deps override must skip remote clients');
    },
    advisor: { id: 'dep-advisor', advise: async () => ({ chosenId: 'm2', reason: 'preferred' }) },
  });
  const advised = await withAdvisor.selectModel({
    kind: 'vision',
    candidates: [modelCandidate('m1'), modelCandidate('m2')],
  });
  assert.equal(advised.chosenId, 'm2');
  assert.equal(fetches, 0);
});

test('skills plane accepts null optional providers, keeps terminal errors and configures remote clients without fetching', async () => {
  const wiki = new __skills.SkillWiki();
  const optional = createNodeSkillsPlane({
    wiki,
    rewriter: null,
    distillProvider: null,
    visionProvider: null,
  });
  assert.equal(optional.validateSkill(validDoc).ok, true);
  for (const code of [NODE_ERRORS.SKILLS_FAILED, NODE_ERRORS.SKILLS_UNWIRED]) {
    const thrown = createNodeSkillsPlane({
      wiki,
      modelSelector: { select: async () => { throw new NodeError(code, 'terminal'); } },
    });
    await assert.rejects(
      () => thrown.selectModel({ kind: 'vision', candidates: [modelCandidate('m')] }),
      (error: unknown) => error instanceof NodeError && error.code === code && error.message === 'terminal',
    );
  }
  const raw = createNodeSkillsPlane({
    wiki,
    modelSelector: { select: async () => { throw 'raw failure'; } },
  });
  await assert.rejects(
    () => raw.selectModel({ kind: 'vision', candidates: [modelCandidate('m')] }),
    (error: unknown) => error instanceof NodeError && error.code === NODE_ERRORS.SKILLS_FAILED
      && error.message === `${NODE_ERRORS.SKILLS_FAILED}: raw failure`,
  );
  const noLift = createNodeSkillsPlane({ wiki });
  const refused = noLift.importSkillDocument({ text: CLEAN });
  assert.equal(refused.ok, false);

  const remote = createNodeSkillsPlaneFromEnv({
    [NODE_SKILLS_ENV.baseUrl]: 'https://llm.example.test/v1/',
    [NODE_SKILLS_ENV.apiKey]: 'sk-secret',
    [NODE_SKILLS_ENV.model]: 'base-model',
  });
  assert.equal(remote.validateSkill(validDoc).ok, true);
  for (const badEnv of [
    { [NODE_SKILLS_ENV.baseUrl]: 5, [NODE_SKILLS_ENV.apiKey]: 'k' },
    { [NODE_SKILLS_ENV.baseUrl]: 'https://x', [NODE_SKILLS_ENV.apiKey]: 5 },
    { [NODE_SKILLS_ENV.timeoutMs]: 5 },
    { [NODE_SKILLS_ENV.maxTokens]: 5 },
  ]) {
    assert.throws(() => createNodeSkillsPlaneFromEnv(badEnv), expectNodeError(NODE_ERRORS.CONFIG));
  }
  // A retrieve-only wiki without storage still builds remote providers lazily.
  const readOnly = createNodeSkillsPlaneFromEnv({
    [NODE_SKILLS_ENV.baseUrl]: 'https://llm.example.test/v1/',
    [NODE_SKILLS_ENV.apiKey]: 'sk-secret',
    [NODE_SKILLS_ENV.model]: 'base-model',
  }, { wiki: { retrieve: () => [] } });
  assert.equal(readOnly.searchWiki('q').hits.length, 0);
});
