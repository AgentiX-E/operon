import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RESOURCE2SKILL_ERRORS, SKILL_ACCEPT_ERRORS, SKILL_DISTILL_SCHEMA, SKILL_ERRORS,
} from '@agentix-e/operon-specs';
import { skills as __skills } from '@agentix-e/operon-runtime';
import {
  NODE_ERRORS, RESOURCE2SKILL_IMPORT_STAGES, createResource2SkillImport,
} from '../dist/index.js';
import { NodeError } from '../dist/errors.js';
import { SKILL_IMPORT_STAGES } from '../dist/assembly/skill-import.js';

const residue = (): string[] => readdirSync(tmpdir()).filter((name) => name.startsWith('operon-r2s-'));

const expectNodeError = (code: string) => (error: unknown): boolean => {
  assert.equal(error instanceof NodeError, true);
  assert.equal((error as NodeError).code, code);
  return true;
};

const makeWiki = () => new __skills.SkillWiki();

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

const ALPHA_ARTICLE = {
  kind: 'article',
  source: 'https://example.test/alpha',
  title: 'Alpha guide',
  text: 'Fetch alpha data from the source.\n\nReport alpha findings to the user.\n',
};

const VIDEO = {
  kind: 'video',
  source: 'https://example.test/video',
  title: 'Order video',
  frames: [{ timestamp: 0, path: '/tmp/frame-0.png' }, { timestamp: 1, text: 'Second slide explains reporting.' }],
};

const TEXT_VIDEO = {
  kind: 'video',
  source: 'https://example.test/video-2',
  title: 'Text video',
  frames: ['Fetch the first frame details.', 'Report the second frame summary.'],
};

const REPOSITORY = {
  kind: 'repository',
  source: 'https://example.test/repo',
  title: 'Order repo',
  files: [
    { path: 'README.md', content: 'Fetch the orders from the API.\n\nReport the summary.\n' },
    { path: 'scripts/run.js', content: 'export function run(x) {\n  return x;\n}\n' },
  ],
};

const OPENAPI = {
  openapi: '3.0.3',
  info: { title: 'Orders API', version: '1.0.0' },
  paths: {
    '/orders': {
      get: {
        operationId: 'listOrders',
        summary: 'List orders',
        responses: { '200': { description: 'ok' } },
      },
    },
    '/orders/{id}': {
      get: {
        operationId: 'getOrder',
        summary: 'Get order',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'ok' } },
      },
    },
  },
};

const API_RESOURCE = {
  kind: 'api',
  source: 'https://example.test/openapi.json',
  title: 'Orders API',
  openapi: OPENAPI,
};

const candidateModel = (id: string, overrides: Record<string, unknown> = {}) => ({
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

const baseImport = (importer: ReturnType<typeof createResource2SkillImport>, resource: unknown,
  overrides: Record<string, unknown> = {}) => importer.importResource({
  resource,
  platform: 'p',
  category: 'c',
  actor: 'bob',
  ...overrides,
});

const providerWith = (id: string, distill: (request: unknown) => unknown) => ({
  id,
  contract: SKILL_DISTILL_SCHEMA,
  distill,
});

const GOOD_CANDIDATE = {
  schema: SKILL_DISTILL_SCHEMA,
  name: 'alpha-skill',
  description: 'Fetch alpha and report alpha findings.',
  whenToUse: 'Use for alpha questions.',
  kind: 'reference',
  steps: [
    { description: 'Fetch alpha data from the source', evidence: ['paragraph:0'] },
    { description: 'Report alpha findings to the user', evidence: ['paragraph:1'] },
  ],
};

const visionAnnotation = {
  schema: 'operon.vision.annotation/1',
  providerId: 'stub-vision',
  capabilities: ['caption'],
  caption: 'Whiteboard diagram with orders',
};

test('resource2skill exposes the four resource stages followed by the nine import stages', () => {
  assert.deepEqual([...RESOURCE2SKILL_IMPORT_STAGES], [
    'evidence', 'distill', 'accept', 'package', ...SKILL_IMPORT_STAGES,
  ]);
  assert.equal(RESOURCE2SKILL_IMPORT_STAGES.length, 4 + SKILL_IMPORT_STAGES.length);
  assert.equal(RESOURCE2SKILL_IMPORT_STAGES.length, 13);
});

test('createResource2SkillImport validates options with a closed error code', () => {
  const wiki = makeWiki();
  const selector = { select: async () => ({}) };
  const models = [candidateModel('a')];
  const vision = { annotate: () => visionAnnotation };
  for (const bad of [
    null, [], {}, { wiki: {} }, { wiki: { put() {}, get() {} } },
    { wiki, extra: 1 },
    { wiki, provider: 5 },
    { wiki, provider: { id: 'p' } },
    { wiki, provider: { distill: () => ({}) } },
    { wiki, providerId: '' },
    { wiki, providerId: 'x' },
    { wiki, providerId: 'x', registry: {} },
    { wiki, registry: 5 },
    { wiki, visionProvider: {} },
    { wiki, modelSelector: {} },
    { wiki, distillModels: [] },
    { wiki, visionModels: [] },
    { wiki, modelSelector: selector },
    { wiki, modelSelector: selector, distillModels: [] },
    { wiki, modelSelector: selector, distillModels: 'nope' },
    { wiki, modelSelector: selector, distillModels: models, visionModels: [] },
    { wiki, modelSelector: selector, distillModels: models, visionProvider: vision },
    { wiki, approve: 'yes' },
    { wiki, lift: null },
    { wiki, lift: {} },
    { wiki, lift: { withSkill: '1', without: 0 } },
    { wiki, lift: { withSkill: Infinity, without: 0 } },
    { wiki, lift: { withSkill: 1, without: NaN } },
    { wiki, author: '' },
    { wiki, author: 5 },
    { wiki, onlineAcquire: 1 },
  ]) {
    assert.throws(() => createResource2SkillImport(bad as never), expectNodeError(NODE_ERRORS.RESOURCE2SKILL_INPUT));
  }
  const withSelection = createResource2SkillImport({
    wiki, modelSelector: selector, distillModels: models,
  });
  assert.equal(withSelection.stages.length, 13);
  const withVision = createResource2SkillImport({
    wiki, modelSelector: selector, distillModels: models, visionProvider: vision, visionModels: models,
  });
  assert.equal(withVision.stages.length, 13);
});

test('importResource validates input and rejects online acquisition when disabled', async () => {
  const before = residue();
  const wiki = makeWiki();
  const importer = createResource2SkillImport({ wiki });
  const inputError = NODE_ERRORS.RESOURCE2SKILL_INPUT;
  for (const bad of [
    null, [], 'nope',
    { resource: ARTICLE, platform: 'p', category: 'c', bogus: 1 },
    { resource: ARTICLE, platform: 5, category: 'c' },
    { resource: ARTICLE, platform: 'p', category: 5 },
    { resource: ARTICLE, platform: 'p', category: 'c', id: 5 },
    { resource: ARTICLE, platform: 'p', category: 'c', origin: 5 },
    { resource: ARTICLE, platform: 'p', category: 'c', actor: 5 },
    { resource: ARTICLE, platform: 'p', category: 'c', note: 5 },
    { resource: ARTICLE, platform: 'p', category: 'c', query: 5 },
    { resource: ARTICLE, platform: 'p', category: 'c', domainTree: 'docs' },
    { resource: ARTICLE, platform: 'p', category: 'c', domainTree: [1] },
    { resource: ARTICLE, platform: 'p', category: 'c', approve: 'yes' },
    { resource: ARTICLE, platform: 'p', category: 'c', onlineAcquire: 'yes' },
    { resource: ARTICLE, platform: 'p', category: 'c', lift: null },
    { resource: ARTICLE, platform: 'p', category: 'c', lift: { withSkill: 1 } },
    { resource: ARTICLE, platform: 'p', category: 'c', lift: { withSkill: 1, without: Infinity } },
  ]) {
    const refused = await importer.importResource(bad);
    assert.equal(refused.ok, false);
    assert.equal(refused.stage, 'evidence');
    assert.equal(refused.code, inputError);
    assert.deepEqual(refused.stages.map((stage) => stage.stage), ['evidence']);
  }
  const missingResource = await baseImport(importer, undefined);
  assert.equal(missingResource.ok, false);
  assert.equal(missingResource.stage, 'evidence');
  assert.equal(missingResource.code, RESOURCE2SKILL_ERRORS.SOURCE);
  const emptyInput = await importer.importResource({});
  assert.equal(emptyInput.ok, false);
  assert.equal(emptyInput.stage, 'evidence');
  assert.equal(emptyInput.code, RESOURCE2SKILL_ERRORS.SOURCE);
  const badResource = await baseImport(importer, { kind: 'article', source: 's', title: 't', text: '' });
  assert.equal(badResource.ok, false);
  assert.equal(badResource.stage, 'evidence');
  assert.equal(badResource.code, RESOURCE2SKILL_ERRORS.SOURCE);
  const onlineDisabled = await baseImport(importer, ARTICLE, { onlineAcquire: true });
  assert.equal(onlineDisabled.ok, false);
  assert.equal(onlineDisabled.stage, 'evidence');
  assert.equal(onlineDisabled.code, RESOURCE2SKILL_ERRORS.SOURCE);
  assert.match(onlineDisabled.detail ?? '', /online acquisition is disabled/);
  assert.equal(onlineDisabled.onlineAcquire, true);
  assert.equal(wiki.list().length, 0);
  assert.deepEqual(residue().filter((name) => !before.includes(name)), []);
});

test('importResource walks all thirteen stages and records the packaged wiki result', async () => {
  const before = residue();
  const wiki = makeWiki();
  const importer = createResource2SkillImport({
    wiki, approve: true, author: 'alice', lift: { withSkill: 1, without: 0 },
  });
  const result = await baseImport(importer, ARTICLE, { query: 'order guide' });
  assert.equal(result.ok, true, String(result.detail));
  assert.equal(result.stage, 'evidence');
  assert.equal(result.code, null);
  assert.equal(result.detail, null);
  assert.deepEqual(result.stages.map((stage) => stage.stage), [...RESOURCE2SKILL_IMPORT_STAGES]);
  assert.ok(result.stages.every((stage) => stage.ok));
  assert.match(result.packageDigest ?? '', /^[0-9a-f]{64}$/);
  assert.match(result.digest ?? '', /^[0-9a-f]{64}$/);
  assert.match(result.skillDigest ?? '', /^[0-9a-f]{64}$/);
  assert.match(result.manifestDigest ?? '', /^[0-9a-f]{64}$/);
  assert.equal(result.name, 'order-guide');
  assert.deepEqual(result.path?.slice(0, 3), ['skills', 'p', 'c']);
  assert.equal(result.frontmatterOk, true);
  assert.equal(result.retrievalRank, 1);
  assert.deepEqual(result.securityFlags, []);
  assert.equal(result.normalization?.rules.length, 5);
  assert.equal(result.providerId, 'deterministic-distill');
  assert.equal(result.visionUsed, false);
  assert.equal(result.onlineAcquire, false);
  assert.equal('selection' in result, false);
  assert.equal(result.evidence?.kind, 'article');
  assert.equal(result.candidate?.name, 'order-guide');
  assert.equal(result.candidate?.kind, 'reference');
  assert.equal(result.acceptance?.verification, 'verified');
  assert.equal(result.meta?.provenance.resourceKind, 'article');
  assert.equal(result.meta?.provenance.distillProviderId, 'deterministic-distill');
  assert.equal(result.manifest?.resource.title, 'Order guide');
  assert.deepEqual(result.files.map((file) => file.path), [
    'SKILL.md', 'meta.json', 'references/overview.md', 'source/manifest.json',
  ]);
  assert.equal(JSON.parse(result.files[1]!.content).schema, 'operon.resource2skill.wiki/1');
  assert.equal(JSON.parse(result.files[3]!.content).locators.length >= 2, true);
  const nodes = wiki.list();
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0]?.name, 'order-guide');
  assert.deepEqual((nodes[0] as unknown as { provenance: { origin: string } }).provenance.origin, 'resource:article');
  assert.deepEqual(residue().filter((name) => !before.includes(name)), []);
});

test('importResource refuses unapproved, self-reviewed and lift-less imports without touching the wiki', async () => {
  const before = residue();
  const wiki = makeWiki();
  const unapproved = createResource2SkillImport({ wiki, author: 'alice', lift: { withSkill: 1, without: 0 } });
  const review = await baseImport(unapproved, ARTICLE);
  assert.equal(review.ok, false);
  assert.equal(review.stage, 'review');
  assert.equal(review.code, SKILL_ERRORS.E_SKILL_REVIEW_REQUIRED);
  assert.equal(review.reviewId !== null, true);
  assert.deepEqual(review.stages.map((stage) => stage.stage), RESOURCE2SKILL_IMPORT_STAGES.slice(0, 10));
  assert.equal(review.stages.find((stage) => stage.stage === 'review')?.ok, false);

  const selfReview = createResource2SkillImport({ wiki, approve: true, author: 'alice', lift: { withSkill: 1, without: 0 } });
  const self = await baseImport(selfReview, ARTICLE, { actor: 'alice' });
  assert.equal(self.ok, false);
  assert.equal(self.stage, 'review');
  assert.equal(self.code, 'E_REVIEW_SELF_REVIEW');

  const noLift = createResource2SkillImport({ wiki, approve: true, author: 'alice' });
  const liftless = await baseImport(noLift, ARTICLE);
  assert.equal(liftless.ok, false);
  assert.equal(liftless.stage, 'gates');
  assert.equal(liftless.code, SKILL_ERRORS.E_SKILL_NO_LIFT);
  assert.equal(wiki.list().length, 0);
  assert.deepEqual(residue().filter((name) => !before.includes(name)), []);
});

test('importResource refuses a duplicate resource at the accept gate with the existing reference', async () => {
  const before = residue();
  const wiki = makeWiki();
  const importer = createResource2SkillImport({
    wiki, approve: true, author: 'alice', lift: { withSkill: 1, without: 0 },
  });
  const first = await baseImport(importer, ARTICLE);
  assert.equal(first.ok, true, String(first.detail));
  const second = await baseImport(importer, ARTICLE);
  assert.equal(second.ok, false);
  assert.equal(second.stage, 'accept');
  assert.equal(second.code, SKILL_ACCEPT_ERRORS.DEDUPLICATION);
  assert.deepEqual(second.stages.map((stage) => stage.stage), ['evidence', 'distill', 'accept']);
  assert.equal(second.acceptance?.duplicate?.name, 'order-guide');
  assert.equal(second.acceptance?.duplicate?.digest, first.digest);
  assert.equal(wiki.list().length, 1);
  assert.deepEqual(residue().filter((name) => !before.includes(name)), []);
});

test('provider resolution covers explicit provider, registry id, registry default and failures', async () => {
  const wiki = makeWiki();
  const approveLift = { approve: true, lift: { withSkill: 1, without: 0 }, author: 'alice' };
  let calls = 0;
  const custom = providerWith('custom-distill', () => {
    calls += 1;
    return GOOD_CANDIDATE;
  });
  const explicit = createResource2SkillImport({ wiki, ...approveLift, provider: custom });
  const explicitResult = await baseImport(explicit, ALPHA_ARTICLE, { origin: 'job:alpha' });
  assert.equal(explicitResult.ok, true, String(explicitResult.detail));
  assert.equal(explicitResult.providerId, 'custom-distill');
  assert.equal(calls, 1);
  assert.equal(
    (wiki.list()[0] as unknown as { provenance: { origin: string } }).provenance.origin,
    'job:alpha',
  );

  const wiki2 = makeWiki();
  const registry = __skills.createSkillDistillRegistry([custom]);
  const byId = createResource2SkillImport({
    wiki: wiki2, ...approveLift, providerId: 'custom-distill', registry,
  });
  const byIdResult = await baseImport(byId, { ...ALPHA_ARTICLE, source: 'https://example.test/alpha-2', title: 'Alpha two' });
  assert.equal(byIdResult.ok, true, String(byIdResult.detail));
  assert.equal(calls, 2);

  const wiki3 = makeWiki();
  const byDefault = createResource2SkillImport({ wiki: wiki3, ...approveLift, registry });
  const byDefaultResult = await baseImport(byDefault, { ...ALPHA_ARTICLE, source: 'https://example.test/alpha-3', title: 'Alpha three' });
  assert.equal(byDefaultResult.ok, true, String(byDefaultResult.detail));
  assert.equal(calls, 3);

  const wiki4 = makeWiki();
  const explicitOverride = createResource2SkillImport({
    wiki: wiki4, ...approveLift, provider: custom, providerId: 'missing', registry,
  });
  const overrideResult = await baseImport(explicitOverride, { ...ALPHA_ARTICLE, source: 'https://example.test/alpha-4', title: 'Alpha four' });
  assert.equal(overrideResult.ok, true, String(overrideResult.detail));
  assert.equal(calls, 4);

  const wiki5 = makeWiki();
  const missingId = createResource2SkillImport({
    wiki: wiki5, ...approveLift, providerId: 'missing', registry,
  });
  const missingResult = await baseImport(missingId, ALPHA_ARTICLE);
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.stage, 'distill');
  assert.equal(missingResult.code, RESOURCE2SKILL_ERRORS.PROVIDER);
  assert.match(missingResult.detail ?? '', /no distill provider registered for missing/);
  assert.equal(wiki5.list().length, 0);
});

test('provider, candidate and acceptance failures stop at the right stage', async () => {
  const wiki = makeWiki();
  const opts = { wiki, approve: true, author: 'alice', lift: { withSkill: 1, without: 0 } };
  const throwing = createResource2SkillImport({
    ...opts, provider: providerWith('boom', () => { throw new Error('distill exploded'); }),
  });
  const thrown = await baseImport(throwing, ALPHA_ARTICLE);
  assert.equal(thrown.ok, false);
  assert.equal(thrown.stage, 'distill');
  assert.equal(thrown.code, RESOURCE2SKILL_ERRORS.PROVIDER);
  assert.match(thrown.detail ?? '', /distill exploded/);
  assert.equal(thrown.evidence !== null, true);
  assert.equal(thrown.providerId, 'boom');

  const malformed = createResource2SkillImport({
    ...opts, provider: providerWith('malformed', () => ({ schema: 'wrong' })),
  });
  const candidateFail = await baseImport(malformed, ALPHA_ARTICLE);
  assert.equal(candidateFail.ok, false);
  assert.equal(candidateFail.stage, 'distill');
  assert.equal(candidateFail.code, RESOURCE2SKILL_ERRORS.CANDIDATE);
  assert.equal(candidateFail.providerId, 'malformed');

  const incomplete = createResource2SkillImport({
    ...opts,
    provider: providerWith('incomplete', () => ({
      ...GOOD_CANDIDATE,
      whenToUse: undefined,
    })),
  });
  const completeness = await baseImport(incomplete, ALPHA_ARTICLE);
  assert.equal(completeness.ok, false);
  assert.equal(completeness.stage, 'accept');
  assert.equal(completeness.code, SKILL_ACCEPT_ERRORS.COMPLETENESS);
  assert.equal(wiki.list().length, 0);
});

test('importResource packages verified repository code blocks and executes with lift', async () => {
  const before = residue();
  const wiki = makeWiki();
  const importer = createResource2SkillImport({ wiki, approve: true, author: 'alice' });
  const result = await baseImport(importer, REPOSITORY, {
    lift: { withSkill: 2, without: 0 },
    domainTree: ['docs', 'repo'],
    note: 'reviewed repository',
  });
  assert.equal(result.ok, true, String(result.detail));
  assert.deepEqual(result.meta?.domainPath, ['docs', 'repo']);
  assert.equal(result.meta?.kind, 'executable');
  assert.equal(result.meta?.verification, 'verified');
  assert.equal(result.candidate?.kind, 'executable');
  assert.deepEqual([...(result.acceptance?.allowedOps ?? [])], ['read', 'act']);
  const script = result.files.find((file) => file.path === 'scripts/block-1.js');
  assert.ok(script !== undefined);
  assert.match(script?.content ?? '', /export function run/);
  assert.deepEqual(residue().filter((name) => !before.includes(name)), []);
});

test('api resources reuse ingestApiSkill and package api/operations.json', async () => {
  const wiki = makeWiki();
  const importer = createResource2SkillImport({
    wiki, approve: true, author: 'alice', lift: { withSkill: 1, without: 0 },
  });
  const result = await baseImport(importer, API_RESOURCE);
  assert.equal(result.ok, true, String(result.detail));
  assert.equal(result.meta?.kind, 'executable');
  assert.equal(result.meta?.verification, 'verified');
  const doc = JSON.parse(result.files.find((file) => file.path === 'api/operations.json')?.content ?? '{}') as {
    schema: string;
    catalogDigest: string;
    operations: Array<{ operationId: string; method: string; path: string; summary: string }>;
  };
  const catalog = __skills.ingestApiSkill({ openapi: [OPENAPI] });
  assert.equal(doc.schema, 'operon.resource2skill.wiki/1');
  assert.equal(doc.catalogDigest, catalog.digest);
  assert.deepEqual(doc.operations.map((operation) => operation.operationId),
    catalog.operations.map((operation) => operation.operationId));
  assert.deepEqual(doc.operations.map((operation) => `${operation.method} ${operation.path}`),
    catalog.operations.map((operation) => `${operation.method} ${operation.pathTemplate}`));
  assert.deepEqual(doc.operations.map((operation) => operation.summary),
    catalog.operations.map((operation) => operation.summary ?? ''));
  assert.equal(wiki.list().length, 1);
});

test('vision providers annotate path frames and model selection records both slots', async () => {
  const before = residue();
  const wiki = makeWiki();
  const seen: Array<{ input: unknown; request: unknown }> = [];
  const visionProvider = {
    id: 'stub-vision-provider',
    annotate: (input: unknown, request?: unknown) => {
      seen.push({ input, request });
      return visionAnnotation;
    },
  };
  const distillModels = [candidateModel('distill-a')];
  const visionModels = [candidateModel('vision-a', { capabilities: ['caption', 'ocr'] })];
  const selector = __skills.createModelSelector({});
  const importer = createResource2SkillImport({
    wiki,
    approve: true,
    author: 'alice',
    lift: { withSkill: 1, without: 0 },
    visionProvider,
    modelSelector: selector,
    distillModels,
    visionModels,
  });
  const result = await baseImport(importer, VIDEO);
  assert.equal(result.ok, true, String(result.detail));
  assert.equal(result.visionUsed, true);
  assert.deepEqual(seen, [{
    input: { kind: 'image', source: { path: '/tmp/frame-0.png' } },
    request: { tasks: ['caption', 'ocr'] },
  }]);
  assert.equal(result.files.some((file) => file.path === 'assets/visual.md'), true);
  assert.equal(result.candidate?.visual, true);
  assert.equal(result.selection?.distill?.slot, 'distill');
  assert.equal(result.selection?.distill?.chosenId, 'distill-a');
  assert.equal(result.selection?.distill?.plan.kind, 'distill');
  assert.equal(result.selection?.vision?.slot, 'vision');
  assert.equal(result.selection?.vision?.chosenId, 'vision-a');
  assert.equal(result.selection?.vision?.plan.kind, 'vision');
  assert.equal(selector.stats().calls, 2);

  const textWiki = makeWiki();
  const textSelector = __skills.createModelSelector({});
  const textOnly = createResource2SkillImport({
    wiki: textWiki,
    approve: true,
    author: 'alice',
    lift: { withSkill: 1, without: 0 },
    visionProvider,
    modelSelector: textSelector,
    distillModels,
    visionModels,
  });
  const textResult = await baseImport(textOnly, TEXT_VIDEO);
  assert.equal(textResult.ok, true, String(textResult.detail));
  assert.equal(textResult.visionUsed, false);
  assert.equal(textResult.selection?.distill?.slot, 'distill');
  assert.equal('vision' in (textResult.selection ?? {}), false);
  assert.equal(textSelector.stats().calls, 1);
  assert.equal(seen.length, 1);
  assert.deepEqual(residue().filter((name) => !before.includes(name)), []);
});

test('vision failures and invalid model selections refuse before touching the wiki', async () => {
  const before = residue();
  const wiki = makeWiki();
  const failingVision = {
    annotate: () => { throw new Error('vlm offline'); },
  };
  const visionFail = createResource2SkillImport({
    wiki, approve: true, author: 'alice', lift: { withSkill: 1, without: 0 }, visionProvider: failingVision,
  });
  const refused = await baseImport(visionFail, VIDEO);
  assert.equal(refused.ok, false);
  assert.equal(refused.stage, 'evidence');
  assert.equal(refused.code, RESOURCE2SKILL_ERRORS.SOURCE);
  assert.match(refused.detail ?? '', /vision provider failed on frame 0: vlm offline/);

  const badSelection = createResource2SkillImport({
    wiki,
    approve: true,
    author: 'alice',
    lift: { withSkill: 1, without: 0 },
    modelSelector: { select: async () => ({ chosenId: 'missing' }) },
    distillModels: [candidateModel('available')],
  });
  await assert.rejects(
    baseImport(badSelection, ARTICLE),
    (error: unknown) => (error as { code?: string }).code === 'E_MODEL_SELECT_REQUEST',
  );
  assert.equal(wiki.list().length, 0);
  assert.deepEqual(residue().filter((name) => !before.includes(name)), []);
});

test('online acquisition requires the host switch and never inherits automatic approval', async () => {
  const wiki = makeWiki();
  const lift = { withSkill: 1, without: 0 };
  const switched = createResource2SkillImport({
    wiki, approve: true, author: 'alice', lift, onlineAcquire: true,
  });
  const notApproved = await baseImport(switched, ARTICLE, { onlineAcquire: true });
  assert.equal(notApproved.ok, false);
  assert.equal(notApproved.stage, 'review');
  assert.equal(notApproved.code, SKILL_ERRORS.E_SKILL_REVIEW_REQUIRED);
  assert.equal(notApproved.onlineAcquire, true);
  assert.equal(wiki.list().length, 0);

  const explicitlyApproved = await baseImport(switched, ARTICLE, { onlineAcquire: true, approve: true });
  assert.equal(explicitlyApproved.ok, true, String(explicitlyApproved.detail));
  assert.equal(explicitlyApproved.onlineAcquire, true);
  assert.equal(wiki.list().length, 1);

  const normal = await baseImport(switched, { ...ALPHA_ARTICLE, source: 'https://example.test/alpha-9', title: 'Alpha nine' });
  assert.equal(normal.ok, true, String(normal.detail));
  assert.equal(normal.onlineAcquire, false);
});

test('filesystem failures during import are returned and the temporary directory is removed', async () => {
  const before = residue();
  const lift = { withSkill: 1, without: 0 };
  for (const thrown of [
    Object.assign(new Error('disk full'), { code: 'E_WIKI_DISK' }),
    'raw string failure',
  ]) {
    const wiki = {
      list: () => [],
      get: () => null,
      put: () => { throw thrown; },
    };
    const importer = createResource2SkillImport({ wiki: wiki as never, approve: true, author: 'alice', lift });
    const result = await baseImport(importer, ARTICLE);
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'ingest');
    assert.equal(result.code, typeof thrown === 'string' ? NODE_ERRORS.SKILL_IMPORT_INPUT : 'E_WIKI_DISK');
    assert.match(result.detail ?? '', /disk full|raw string failure/);
    assert.equal(result.stages.at(-1)?.stage, 'ingest');
    assert.equal(result.stages.at(-1)?.ok, false);
  }
  assert.deepEqual(residue().filter((name) => !before.includes(name)), []);
});

test('video path frames can use a custom vision provider annotation with a temporary image', async () => {
  const wiki = makeWiki();
  const root = mkdtempSync(join(tmpdir(), 'operon-r2s-image-'));
  try {
    const framePath = join(root, 'frame.png');
    writeFileSync(framePath, Buffer.from('frame-bytes'));
    const importer = createResource2SkillImport({
      wiki,
      approve: true,
      author: 'alice',
      lift: { withSkill: 1, without: 0 },
      visionProvider: {
        annotate: (input: unknown) => {
          assert.deepEqual((input as { source: { path: string } }).source.path, framePath);
          return visionAnnotation;
        },
      },
    });
    const result = await baseImport(importer, {
      kind: 'video',
      source: 'https://example.test/video-local',
      title: 'Local video',
      frames: [{ timestamp: 2, path: framePath }],
    });
    assert.equal(result.ok, true, String(result.detail));
    assert.equal(result.visionUsed, true);
    assert.equal(result.evidence?.frames[0]?.locator, 'frame@2');
    assert.match(result.evidence?.frames[0]?.text ?? '', /Whiteboard diagram/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
