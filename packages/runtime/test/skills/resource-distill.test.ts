import test from 'node:test';
import assert from 'node:assert/strict';
import { SKILL_DISTILL_SCHEMA, normalizeSkillDistillCandidate } from '@agentix-e/operon-specs';
import type { SkillDistillCandidate } from '@agentix-e/operon-specs';
import { skills as __skills } from '@agentix-e/operon-runtime';

const {
  createResource2Skill, createDeterministicDistillProvider, createSkillDistillRegistry,
  RESOURCE2SKILL_STAGES, Resource2SkillError,
} = __skills;

const ARTICLE = {
  kind: 'article', source: 'doc://movies', title: 'Movie Search',
  text: 'Fetch the movie search endpoint.\n\nReport the top result to the user.',
};

const VIDEO = {
  kind: 'video', source: 'vid://demo', title: 'Demo Video',
  frames: [{ timestamp: 0, text: 'Click the save button' }],
};

const REPOSITORY = {
  kind: 'repository', source: 'repo://demo', title: 'Demo Repo',
  files: [
    { path: 'src/run.js', content: 'export function run() {\n  return 1;\n}\n' },
    { path: 'docs/readme.md', content: '# Readme\n' },
  ],
};

const OPENAPI = {
  openapi: '3.0.3',
  info: { title: 'Movies API', version: '1.0.0' },
  servers: [{ url: 'https://api.example.com' }],
  paths: {
    '/search/movie': {
      get: {
        operationId: 'searchMovie', summary: 'Search movies',
        parameters: [{ name: 'query', in: 'query', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'ok' } },
      },
    },
  },
};

const ANNOTATION = {
  schema: 'operon.vision.annotation/1',
  providerId: 'vision-test',
  capabilities: ['caption'],
  caption: 'A button labelled Save',
};

const isCode = (code: string) => (error: unknown): boolean =>
  error instanceof Resource2SkillError && error.code === code;

test('four-stage pipeline runs the deterministic provider over an article resource', async () => {
  const pipeline = createResource2Skill();
  assert.deepEqual([...pipeline.stages], [...RESOURCE2SKILL_STAGES]);
  assert.deepEqual([...pipeline.stages], ['evidence', 'distill', 'accept', 'package']);
  const result = await pipeline.run({ resource: ARTICLE });
  assert.equal(result.ok, true);
  assert.equal(result.stage, 'package');
  assert.equal(result.code, null);
  assert.deepEqual(result.stages.map((record) => record.stage), ['evidence', 'distill', 'accept', 'package']);
  assert.ok(result.stages.every((record) => record.ok && record.code === null));
  assert.equal(result.providerId, 'deterministic-distill');
  assert.equal(result.visionUsed, false);
  assert.equal(result.candidate!.name, 'movie-search');
  assert.equal(result.candidate!.kind, 'reference');
  assert.ok(result.candidate!.steps.length >= 2);
  assert.match(result.candidate!.steps[0]!.description, /^Fetch /);
  assert.match(result.candidate!.steps.at(-1)!.description, /^Report /);
  assert.deepEqual([...result.candidate!.tags!], ['article']);
  assert.equal(result.meta!.provenance.distillProviderId, 'deterministic-distill');
  assert.equal(result.files.length, 4);
  assert.equal(result.extras.length, 3);
  assert.equal(result.packageDigest!.length, 64);
  assert.equal(Object.isFrozen(result), true);
});

test('deterministic provider is reusable and respects step and character budgets', async () => {
  const provider = createDeterministicDistillProvider();
  assert.equal(provider.id, 'deterministic-distill');
  assert.equal(provider.contract, SKILL_DISTILL_SCHEMA);
  assert.deepEqual([...provider.capabilities!], ['text']);
  const evidence: __skills.ResourceEvidence = {
    kind: 'article', source: 'doc://a', title: 'A', digest: 'd', text: 'one\n\ntwo\n\nthree\n\nfour',
    segments: [
      { locator: 'paragraph:0', kind: 'paragraph', text: 'one' },
      { locator: 'paragraph:1', kind: 'paragraph', text: 'two' },
      { locator: 'paragraph:2', kind: 'paragraph', text: 'three' },
      { locator: 'paragraph:3', kind: 'paragraph', text: 'four' },
    ],
    files: [], frames: [], annotations: [], operations: [], catalogDigest: null,
  };
  const baseRequest: __skills.SkillDistillRequest = { resourceKind: 'article', evidence, constraints: { maxChars: 8000, maxSteps: 16 } };
  const first = provider.distill(baseRequest) as SkillDistillCandidate;
  const second = provider.distill(baseRequest) as SkillDistillCandidate;
  assert.deepEqual(first, second);
  assert.equal(first.steps.length, 5);
  const tightSteps = provider.distill({ ...baseRequest, constraints: { maxChars: 8000, maxSteps: 2 } }) as SkillDistillCandidate;
  assert.equal(tightSteps.steps.length, 2);
  const longEvidence: __skills.ResourceEvidence = {
    ...evidence,
    segments: [{ locator: 'paragraph:0', kind: 'paragraph', text: 'x'.repeat(400) }],
    text: 'x'.repeat(400),
  };
  const tightChars = provider.distill({
    resourceKind: 'article', evidence: longEvidence, constraints: { maxChars: 64, maxSteps: 16 },
  } as __skills.SkillDistillRequest) as SkillDistillCandidate;
  assert.equal(tightChars.steps.length, 2);
  assert.equal(tightChars.steps[0]!.description.length, 'Fetch '.length + 120);
  const filteredTree = provider.distill({
    ...baseRequest,
    domainTree: ['ok', 5, 'bad segment', '', 'also-ok', 'ok', 'x'.repeat(80), ...Array.from({ length: 12 }, (_, i) => `d${String(i)}`)],
  } as unknown as __skills.SkillDistillRequest) as SkillDistillCandidate;
  assert.deepEqual([...filteredTree.domainPath!], ['ok', 'also-ok', 'd0', 'd1', 'd2', 'd3', 'd4', 'd5']);
});

test('deterministic provider slugifies titles and falls back to resource-skill', async () => {
  const titleCase = await createResource2Skill().run({
    resource: { kind: 'article', source: 'doc://t', title: 'My ★ Weird --- Title', text: 'Read it.' },
  });
  assert.equal(titleCase.candidate!.name, 'my-weird-title');
  const fallback = await createResource2Skill().run({
    resource: { kind: 'article', source: 'doc://t', title: '---', text: 'Read it.' },
  });
  assert.equal(fallback.candidate!.name, 'resource-skill');
  const long = await createResource2Skill().run({
    resource: { kind: 'article', source: 'doc://t', title: `${'a'.repeat(63)} b`, text: 'Read it.' },
  });
  assert.equal(long.candidate!.name, 'a'.repeat(63));
  const reportNoTruncation = await createResource2Skill().run({
    resource: { kind: 'article', source: 'doc://t', title: 'B'.repeat(64), text: 'Read it.' },
  });
  assert.equal(reportNoTruncation.candidate!.name, 'b'.repeat(64));
});

test('a repository with executable files distills to verified executable scripts', async () => {
  const result = await createResource2Skill().run({ resource: REPOSITORY });
  assert.equal(result.ok, true);
  assert.equal(result.candidate!.kind, 'executable');
  assert.equal(result.acceptance!.verification, 'verified');
  assert.deepEqual(result.candidate!.codeBlocks!.map((block) => block.language), ['js']);
  assert.ok(result.files.some((file) => file.path === 'scripts/block-1.js'));
  const meta = JSON.parse(result.files.find((file) => file.path === 'meta.json')!.content);
  assert.equal(meta.kind, 'executable');
});

test('repository distillation skips oversized sources, caps blocks and stays reference without executable files', async () => {
  const provider = createDeterministicDistillProvider();
  const files = Array.from({ length: 17 }, (_, i) => ({
    path: `src/m${String(i)}.js`, content: `export const v${String(i)} = ${String(i)};\n`,
  }));
  files.push({ path: 'src/big.js', content: `export const big = "${'x'.repeat(33000)}";\n` });
  const evidence = __skills.extractResourceEvidence({ kind: 'repository', source: 'repo://many', title: 'Many', files });
  const candidate = provider.distill({
    resourceKind: 'repository', evidence, constraints: { maxChars: 32768, maxSteps: 16 },
  } as __skills.SkillDistillRequest) as SkillDistillCandidate;
  assert.equal(candidate.codeBlocks!.length, 16);
  assert.ok(candidate.codeBlocks!.every((block) => block.evidence![0] !== 'file:src/big.js'));
  const docsOnly = await createResource2Skill().run({
    resource: { kind: 'repository', source: 'repo://docs', title: 'Docs', files: [{ path: 'a.md', content: '# A' }] },
  });
  assert.equal(docsOnly.candidate!.kind, 'reference');
});

test('api resources distill their validated operations and filter unusable ids', async () => {
  const result = await createResource2Skill().run({
    resource: { kind: 'api', source: 'https://api.example.com/openapi.json', title: 'Movies API', openapi: OPENAPI },
  });
  assert.equal(result.ok, true);
  assert.equal(result.candidate!.kind, 'executable');
  assert.deepEqual([...result.candidate!.operations!], ['searchMovie']);
  assert.ok(result.files.some((file) => file.path === 'api/operations.json'));

  const provider = createDeterministicDistillProvider();
  const evidence: __skills.ResourceEvidence = {
    kind: 'api', source: 'api://x', title: 'API', digest: 'd', text: 't',
    segments: [{ locator: 'operation:ok', kind: 'operation', text: 'GET /ok' }],
    files: [], frames: [], annotations: [],
    operations: [
      { id: 'ok', method: 'GET', path: '/ok', summary: '', locator: 'operation:ok', validated: true },
      { id: 'bad id', method: 'GET', path: '/bad', summary: '', locator: 'operation:bad', validated: true },
      { id: 'x'.repeat(129), method: 'GET', path: '/long', summary: '', locator: 'operation:long', validated: true },
    ],
    catalogDigest: 'abc',
  };
  const filtered = provider.distill({
    resourceKind: 'api', evidence, constraints: { maxChars: 8000, maxSteps: 16 },
  } as __skills.SkillDistillRequest) as SkillDistillCandidate;
  assert.deepEqual([...filtered.operations!], ['ok']);
  assert.throws(() => provider.distill({
    resourceKind: 'article',
    evidence: { ...evidence, segments: [] },
    constraints: { maxChars: 8000, maxSteps: 16 },
  } as __skills.SkillDistillRequest), isCode('E_SKILL_DISTILL_PROVIDER'));
});

test('visual evidence sets visual: true and domainTree maps to a filtered domainPath', async () => {
  const result = await createResource2Skill().run({
    resource: VIDEO,
    domainTree: ['media', 'movies', 'bad segment', 'media', ''],
  });
  assert.equal(result.ok, true);
  assert.equal(result.candidate!.visual, true);
  assert.deepEqual([...result.candidate!.domainPath!], ['media', 'movies']);
  assert.deepEqual([...result.meta!.domainPath], ['media', 'movies']);
  assert.ok(result.files.some((file) => file.path === 'assets/visual.md'));
  const noDomain = await createResource2Skill().run({ resource: VIDEO });
  assert.equal('domainPath' in noDomain.candidate!, false);
  const tooMany = await createResource2Skill().run({
    resource: VIDEO, domainTree: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'],
  });
  assert.equal(tooMany.candidate!.domainPath!.length, 8);
});

test('the distill registry registers unique providers and resolves by id or default', () => {
  const provider = createDeterministicDistillProvider();
  const registry = createSkillDistillRegistry([provider]);
  assert.equal(registry.list().length, 1);
  assert.equal(registry.resolve()!.id, 'deterministic-distill');
  assert.equal(registry.resolve('deterministic-distill')!.id, 'deterministic-distill');
  assert.equal(registry.resolve('missing'), null);
  assert.throws(() => registry.register(provider), isCode('E_SKILL_DISTILL_PROVIDER'));
  assert.throws(() => registry.resolve(''), isCode('E_SKILL_DISTILL_PROVIDER'));
  assert.throws(() => registry.resolve(5), isCode('E_SKILL_DISTILL_PROVIDER'));
  assert.throws(() => createSkillDistillRegistry('nope'), isCode('E_SKILL_DISTILL_PROVIDER'));
  const empty = createSkillDistillRegistry();
  assert.equal(empty.resolve(), null);
  const isProviderFail = isCode('E_SKILL_DISTILL_PROVIDER');
  assert.throws(() => createSkillDistillRegistry([null]), isProviderFail);
  assert.throws(() => createSkillDistillRegistry([{ distill: () => ({}) }]), isProviderFail);
  assert.throws(() => createSkillDistillRegistry([{ id: '', distill: () => ({}) }]), isProviderFail);
  assert.throws(() => createSkillDistillRegistry([{ id: 'a', distill: 5 }]), isProviderFail);
  assert.throws(() => createSkillDistillRegistry([{ id: 'a', distill: () => ({}), contract: 'other' }]), isProviderFail);
  const custom = registry.register({ id: 'other', distill: () => ({}) });
  assert.equal(custom.id, 'other');
  assert.equal(registry.list().length, 2);
});

test('createResource2Skill rejects malformed options and correctly typed bad seams', () => {
  const providerFail = isCode('E_SKILL_DISTILL_PROVIDER');
  const candidateFail = isCode('E_SKILL_DISTILL_CANDIDATE');
  assert.throws(() => createResource2Skill(null), candidateFail);
  assert.throws(() => createResource2Skill({ extra: 1 }), candidateFail);
  assert.throws(() => createResource2Skill({ provider: { id: 'x' } }), providerFail);
  assert.throws(() => createResource2Skill({ provider: 5 }), providerFail);
  assert.throws(() => createResource2Skill({ provider: { id: '', distill: () => ({}) } }), providerFail);
  assert.throws(() => createResource2Skill({ provider: { id: 'x', distill: () => ({}), contract: 'nope' } }), providerFail);
  assert.throws(() => createResource2Skill({ providerId: '' }), providerFail);
  assert.throws(() => createResource2Skill({ providerId: 5 }), providerFail);
  assert.throws(() => createResource2Skill({ registry: { list: () => [] } }), providerFail);
  assert.throws(() => createResource2Skill({ wiki: { nodes: [] } }), candidateFail);
  assert.throws(() => createResource2Skill({ visionProvider: { id: 'v' } }), providerFail);
  for (const timeoutMs of [0, 1.5, 600001, '10']) {
    assert.throws(() => createResource2Skill({ timeoutMs }), candidateFail);
  }
  for (const maxChars of [1, 63, 32769, 1.5]) {
    assert.throws(() => createResource2Skill({ maxChars }), candidateFail);
  }
  for (const maxSteps of [0, 65, 2.5]) {
    assert.throws(() => createResource2Skill({ maxSteps }), candidateFail);
  }
  assert.doesNotThrow(() => createResource2Skill({ provider: null, registry: null, wiki: null, visionProvider: null }));
  assert.doesNotThrow(() => createResource2Skill({
    timeoutMs: 600000, maxChars: 32768, maxSteps: 64, requireExecutable: true,
  }));
});

test('run validates its input shape before extracting evidence', async () => {
  const pipeline = createResource2Skill();
  for (const [input, pattern] of [
    [null, /input must be an object/],
    [{ resource: ARTICLE, extra: 1 }, /unknown field extra/],
    [{ resource: ARTICLE, domainTree: 'x' }, /domainTree must be an array/],
    [{ resource: ARTICLE, domainTree: [5] }, /domainTree must be an array of strings/],
  ] as Array<[unknown, RegExp]>) {
    const result = await pipeline.run(input);
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'evidence');
    assert.equal(result.code, 'E_RESOURCE_SOURCE');
    assert.match(result.detail ?? '', pattern);
    assert.equal(result.stages.length, 1);
    assert.equal(result.stages[0]!.ok, false);
  }
});

test('evidence stage maps resource and vision failures to one code', async () => {
  const pipeline = createResource2Skill();
  const badResource = await pipeline.run({ resource: { kind: 'article', source: 'x', text: '' } });
  assert.equal(badResource.stage, 'evidence');
  assert.equal(badResource.code, 'E_RESOURCE_SOURCE');
  assert.equal(badResource.evidence, null);

  const throwing = {};
  Object.defineProperty(throwing, 'kind', { get() { throw new Error('boom'); } });
  const unexpected = await pipeline.run({ resource: throwing });
  assert.equal(unexpected.code, 'E_RESOURCE_SOURCE');
  assert.equal(unexpected.detail, 'boom');
});

test('provider resolution failures stop at the distill stage', async () => {
  const noRegistry = await createResource2Skill({ providerId: 'p1' }).run({ resource: ARTICLE });
  assert.equal(noRegistry.stage, 'distill');
  assert.equal(noRegistry.code, 'E_SKILL_DISTILL_PROVIDER');
  assert.match(noRegistry.detail ?? '', /requires a registry/);
  assert.ok(noRegistry.evidence !== null);

  const unknownId = await createResource2Skill({
    providerId: 'p1', registry: createSkillDistillRegistry([createDeterministicDistillProvider()]),
  }).run({ resource: ARTICLE });
  assert.equal(unknownId.code, 'E_SKILL_DISTILL_PROVIDER');
  assert.match(unknownId.detail ?? '', /no distill provider registered/);

  const emptyRegistry = await createResource2Skill({ registry: createSkillDistillRegistry() })
    .run({ resource: ARTICLE });
  assert.equal(emptyRegistry.code, 'E_SKILL_DISTILL_PROVIDER');
  assert.match(emptyRegistry.detail ?? '', /registry is empty/);

  const badProvider = await createResource2Skill({ registry: { resolve: () => ({ id: 'x' }) } as never })
    .run({ resource: ARTICLE });
  assert.equal(badProvider.code, 'E_SKILL_DISTILL_PROVIDER');
  assert.match(badProvider.detail ?? '', /must expose distill/);

  const throwingRegistry = await createResource2Skill({
    registry: { resolve: () => { throw new Error('registry down'); } } as never,
  }).run({ resource: ARTICLE });
  assert.equal(throwingRegistry.code, 'E_SKILL_DISTILL_PROVIDER');
  assert.match(throwingRegistry.detail ?? '', /registry down/);
});

test('registry provider id is recorded when the registry default is used', async () => {
  const custom = {
    id: 'custom-distill',
    distill: (request: { evidence: { title: string } }) => ({
      schema: SKILL_DISTILL_SCHEMA,
      name: 'custom-skill',
      description: `Custom for ${request.evidence.title}`,
      whenToUse: 'Use when custom',
      kind: 'reference',
      steps: [{ description: 'Read the article', evidence: ['paragraph:0'] }],
    }),
  };
  const result = await createResource2Skill({ registry: createSkillDistillRegistry([custom]) })
    .run({ resource: ARTICLE });
  assert.equal(result.ok, true);
  assert.equal(result.providerId, 'custom-distill');
  assert.equal(result.candidate!.name, 'custom-skill');
  const byId = await createResource2Skill({
    providerId: 'custom-distill', registry: createSkillDistillRegistry([custom]),
  }).run({ resource: ARTICLE });
  assert.equal(byId.ok, true);
  const override = await createResource2Skill({ provider: custom, providerId: 'ignored' })
    .run({ resource: ARTICLE });
  assert.equal(override.ok, true);
  assert.equal(override.providerId, 'custom-distill');
});

test('provider failures, malformed candidates and timeouts carry distinct codes', async () => {
  const failing = {
    id: 'failing',
    distill: () => { throw new Error('provider exploded'); },
  };
  const failed = await createResource2Skill({ provider: failing }).run({ resource: ARTICLE });
  assert.equal(failed.stage, 'distill');
  assert.equal(failed.code, 'E_SKILL_DISTILL_PROVIDER');
  assert.equal(failed.detail, 'provider exploded');

  const malformed = {
    id: 'malformed',
    distill: () => ({ schema: SKILL_DISTILL_SCHEMA, name: 'Bad Name', description: 'x', steps: [] }),
  };
  const bad = await createResource2Skill({ provider: malformed }).run({ resource: ARTICLE });
  assert.equal(bad.code, 'E_SKILL_DISTILL_CANDIDATE');
  assert.match(bad.detail ?? '', /candidate name/);

  const slow = {
    id: 'slow',
    distill: () => new Promise(() => { /* never resolves */ }),
  };
  const timedOut = await createResource2Skill({ provider: slow, timeoutMs: 5 }).run({ resource: ARTICLE });
  assert.equal(timedOut.code, 'E_RESOURCE2SKILL_TIMEOUT');
  assert.match(timedOut.detail ?? '', /timed out after 5ms/);

  const explicit = {
    id: 'explicit',
    distill: () => { throw new Resource2SkillError('E_RESOURCE2SKILL_TIMEOUT', 'own timeout'); },
  };
  const own = await createResource2Skill({ provider: explicit }).run({ resource: ARTICLE });
  assert.equal(own.code, 'E_RESOURCE2SKILL_TIMEOUT');
  assert.equal(own.detail, 'own timeout');

  const sync = {
    id: 'sync',
    distill: () => normalizeSkillDistillCandidate({
      schema: SKILL_DISTILL_SCHEMA, name: 'sync-skill', description: 'Sync', whenToUse: 'Use always',
      kind: 'reference', steps: [{ description: 'Read it', evidence: ['paragraph:0'] }],
    }),
  };
  const ok = await createResource2Skill({ provider: sync }).run({ resource: ARTICLE });
  assert.equal(ok.ok, true);
  assert.equal(ok.providerId, 'sync');
});

test('acceptance failures and the deduplication wiki stop the pipeline at accept', async () => {
  const noWhen = {
    id: 'no-when',
    distill: () => ({
      schema: SKILL_DISTILL_SCHEMA, name: 'no-when', description: 'No when',
      kind: 'reference', steps: [{ description: 'Read it', evidence: ['paragraph:0'] }],
    }),
  };
  const refused = await createResource2Skill({ provider: noWhen }).run({ resource: ARTICLE });
  assert.equal(refused.ok, false);
  assert.equal(refused.stage, 'accept');
  assert.equal(refused.code, 'E_ACCEPT_COMPLETENESS');
  assert.ok(refused.candidate !== null);
  assert.ok(refused.acceptance !== null);
  assert.equal(refused.files.length, 0);
  assert.equal(refused.meta, null);

  const strict = await createResource2Skill({ requireExecutable: true }).run({ resource: ARTICLE });
  assert.equal(strict.stage, 'accept');
  assert.equal(strict.code, 'E_ACCEPT_EXECUTABILITY');

  const first = await createResource2Skill().run({ resource: ARTICLE });
  const firstCandidate = first.candidate!;
  const wiki = new __skills.SkillWiki();
  wiki.put({
    path: ['skills', 'demo', 'movie-search'],
    name: firstCandidate.name,
    description: firstCandidate.description,
    steps: firstCandidate.steps.map((step) => ({
      op: step.description.startsWith('Fetch') ? 'fetch'
        : step.description.startsWith('Report') ? 'report' : 'read',
      description: step.description,
    })),
  } as never);
  const duplicate = await createResource2Skill({ wiki }).run({ resource: ARTICLE });
  assert.equal(duplicate.stage, 'accept');
  assert.equal(duplicate.code, 'E_ACCEPT_DEDUPLICATION');
  assert.equal(duplicate.acceptance!.duplicate!.name, 'movie-search');
});

test('vision provider annotates path frames and malformed vision results fail evidence', async () => {
  const calls: unknown[] = [];
  const visionProvider = {
    id: 'vision-test',
    annotate: (input: unknown, request?: unknown) => {
      calls.push({ input, request });
      return ANNOTATION;
    },
  };
  const result = await createResource2Skill({ visionProvider }).run({
    resource: {
      kind: 'video', source: 'vid://vision', title: 'Vision Video',
      frames: [{ path: '/frames/001.png', timestamp: 2 }, { timestamp: 1, text: 'Manual frame' }],
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.visionUsed, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    input: { kind: 'image', source: { path: '/frames/001.png' } },
    request: { tasks: ['caption', 'ocr'] },
  });
  assert.deepEqual(result.evidence!.frames.map((frame) => frame.timestamp), [1, 2]);
  assert.match(result.evidence!.frames[1]!.text, /button labelled Save/);
  assert.equal(result.candidate!.visual, true);

  const textOnly = await createResource2Skill({ visionProvider }).run({
    resource: {
      kind: 'video', source: 'vid://text', title: 'Text Video',
      frames: [{ timestamp: 1, text: 'has text', path: '/ignored.png' }, { timestamp: 2, text: 'second' }],
    },
  });
  assert.equal(textOnly.ok, true);
  assert.equal(textOnly.visionUsed, false);
  assert.equal(calls.length, 1);

  const articleIgnored = await createResource2Skill({ visionProvider }).run({ resource: ARTICLE });
  assert.equal(articleIgnored.visionUsed, false);
  assert.equal(calls.length, 1);
});

test('vision provider failures and invalid annotations fail the evidence stage', async () => {
  const resource = {
    kind: 'video', source: 'vid://vision', title: 'Vision Video',
    frames: [{ path: '/frames/001.png' }],
  };
  const throwing = {
    id: 'thrower',
    annotate: () => { throw new Error('model down'); },
  };
  const failed = await createResource2Skill({ visionProvider: throwing }).run({ resource });
  assert.equal(failed.stage, 'evidence');
  assert.equal(failed.code, 'E_RESOURCE_SOURCE');
  assert.match(failed.detail ?? '', /vision provider failed on frame 0: model down/);

  const invalid = {
    id: 'invalid',
    annotate: () => ({ schema: 'not-a-annotation' }),
  };
  const malformed = await createResource2Skill({ visionProvider: invalid }).run({ resource });
  assert.equal(malformed.stage, 'evidence');
  assert.equal(malformed.code, 'E_RESOURCE_SOURCE');
  assert.match(malformed.detail ?? '', /returned an invalid annotation for frame 0/);

  const asyncGood = {
    id: 'async',
    annotate: async () => ANNOTATION,
  };
  const ok = await createResource2Skill({ visionProvider: asyncGood }).run({ resource });
  assert.equal(ok.ok, true);
  assert.equal(ok.evidence!.frames[0]!.timestamp, 0);
});
