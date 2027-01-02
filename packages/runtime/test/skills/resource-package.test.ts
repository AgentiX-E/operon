import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSkillDistillCandidate } from '@agentix-e/operon-specs';
import { skills as __skills } from '@agentix-e/operon-runtime';

const {
  buildResourceWikiPackage, evaluateResourceAcceptance, extractResourceEvidence, Resource2SkillError,
} = __skills;

const candidate = (overrides: Record<string, unknown> = {}): ReturnType<typeof normalizeSkillDistillCandidate> =>
  normalizeSkillDistillCandidate({
    schema: 'operon.skill.distill/1',
    name: 'movie-search',
    description: 'Search movies',
    whenToUse: 'Use when the task asks for movie data',
    kind: 'executable',
    steps: [{ description: 'Read the movie notes', evidence: ['paragraph:0'] }],
    ...overrides,
  });

function articleCase(candidateOverrides: Record<string, unknown> = {}): {
  evidence: ReturnType<typeof extractResourceEvidence>;
  acceptance: ReturnType<typeof evaluateResourceAcceptance>;
} {
  const evidence = extractResourceEvidence({
    kind: 'article', source: 'doc://movies', title: 'Movie Search',
    text: 'Fetch the movie search endpoint.\n\nReport the top result.',
  });
  const acceptance = evaluateResourceAcceptance({ candidate: candidate(candidateOverrides), evidence });
  assert.equal(acceptance.ok, true);
  return { evidence, acceptance };
}

test('article package carries the four base files with meta, manifest and extras', () => {
  const { evidence, acceptance } = articleCase();
  const pkg = buildResourceWikiPackage({ evidence, acceptance, providerId: 'test-provider' });
  assert.deepEqual(pkg.files.map((file) => file.path),
    ['SKILL.md', 'meta.json', 'references/overview.md', 'source/manifest.json']);
  assert.equal(pkg.extras.length, 3);
  assert.equal(pkg.extras.some((file) => file.path === 'SKILL.md'), false);
  assert.equal(pkg.skillText, pkg.files[0]!.content);
  assert.match(pkg.skillText, /^---\nname: movie-search\ndescription: Search movies\n---/);
  assert.match(pkg.skillText, /1\. Read the movie notes/);
  const meta = JSON.parse(pkg.files[1]!.content);
  assert.equal(meta.schema, 'operon.resource2skill.wiki/1');
  assert.deepEqual(meta.domainPath, ['general']);
  assert.equal(meta.kind, 'executable');
  assert.equal(meta.verification, 'verified');
  assert.equal(meta.provenance.resourceKind, 'article');
  assert.equal(meta.provenance.source, 'doc://movies');
  assert.equal(meta.provenance.title, 'Movie Search');
  assert.equal(meta.provenance.evidenceDigest, evidence.digest);
  assert.equal(meta.provenance.distillProviderId, 'test-provider');
  assert.equal(meta.provenance.candidateDigest.length, 64);
  const manifest = JSON.parse(pkg.files[3]!.content);
  assert.equal(manifest.schema, 'operon.resource2skill.wiki/1');
  assert.equal(manifest.resource.kind, 'article');
  assert.equal(manifest.evidenceDigest, evidence.digest);
  assert.deepEqual(manifest.locators.map((entry: { locator: string }) => entry.locator), ['paragraph:0', 'paragraph:1']);
  assert.equal(manifest.catalogDigest, null);
  assert.equal(pkg.digest.length, 64);
  assert.equal(buildResourceWikiPackage({ evidence, acceptance, providerId: 'test-provider' }).digest, pkg.digest);
  assert.equal(Object.isFrozen(pkg), true);
  assert.equal(Object.isFrozen(pkg.files), true);
  assert.equal(Object.isFrozen(pkg.extras), true);
  assert.equal(Object.isFrozen(pkg.meta), true);
});

test('package records a caller domain path and a missing provider as null', () => {
  const { evidence, acceptance } = articleCase({ domainPath: ['media', 'movies'] });
  const pkg = buildResourceWikiPackage({ evidence, acceptance });
  assert.deepEqual([...pkg.meta.domainPath], ['media', 'movies']);
  assert.equal(pkg.meta.provenance.distillProviderId, null);
});

test('verified code blocks become scripts with language extensions', () => {
  const evidence = extractResourceEvidence({
    kind: 'repository', source: 'repo://demo', title: 'Demo Repo',
    files: [
      { path: 'src/run.js', content: 'export const run = () => 1;\n' },
      { path: 'config.json', content: '{"a":1}\n' },
      { path: 'docs/notes.md', content: 'Notes\n' },
    ],
  });
  const acceptance = evaluateResourceAcceptance({
    candidate: candidate({
      name: 'demo-repo',
      steps: [{ description: 'Read the run module', evidence: ['file:src/run.js'] }],
      codeBlocks: [
        { language: 'js', source: 'export const run = () => 1;\n', evidence: ['file:src/run.js'] },
        { language: 'json', source: '{"a":1}\n', evidence: ['file:config.json'] },
      ],
    }),
    evidence,
  });
  assert.equal(acceptance.ok, true);
  const pkg = buildResourceWikiPackage({ evidence, acceptance, providerId: 'p' });
  const scripts = pkg.files.filter((file) => file.path.startsWith('scripts/'));
  assert.deepEqual(scripts.map((file) => file.path), ['scripts/block-1.js', 'scripts/block-2.json']);
  assert.equal(scripts[0]!.content, 'export const run = () => 1;\n');
  assert.equal(JSON.parse(pkg.files.find((f) => f.path === 'meta.json')!.content).kind, 'executable');
});

test('an unverifiable language maps to a txt script when the acceptance says verified', () => {
  const evidence = extractResourceEvidence({
    kind: 'article', source: 'doc://toml', title: 'Toml Notes', text: 'Read the config.',
  });
  const acceptance = {
    ok: true,
    gate: null,
    code: null,
    detail: null,
    gates: [],
    candidate: candidate({
      name: 'toml-notes',
      steps: [{ description: 'Read the config', evidence: ['paragraph:0'] }],
      codeBlocks: [{ language: 'toml', source: 'a = 1\n', evidence: ['paragraph:0'] }],
    }),
    kind: 'executable',
    verification: 'verified',
    allowedOps: ['read', 'act'],
    duplicate: null,
  };
  const pkg = buildResourceWikiPackage({ evidence, acceptance });
  assert.ok(pkg.files.some((file) => file.path === 'scripts/block-1.txt'));
});

test('downgraded acceptance omits scripts and records unverified-code', () => {
  const evidence = extractResourceEvidence({
    kind: 'article', source: 'doc://risk', title: 'Risk Notes', text: 'Read the risky script.',
  });
  const acceptance = evaluateResourceAcceptance({
    candidate: candidate({
      name: 'risk-notes',
      steps: [{ description: 'Read the risky script', evidence: ['paragraph:0'] }],
      codeBlocks: [{ language: 'js', source: 'eval("1");', evidence: ['paragraph:0'] }],
    }),
    evidence,
  });
  assert.equal(acceptance.ok, true);
  assert.equal(acceptance.kind, 'reference');
  const pkg = buildResourceWikiPackage({ evidence, acceptance });
  assert.equal(pkg.files.some((file) => file.path.startsWith('scripts/')), false);
  const meta = JSON.parse(pkg.files.find((file) => file.path === 'meta.json')!.content);
  assert.equal(meta.kind, 'reference');
  assert.equal(meta.verification, 'unverified-code');
});

test('visual evidence adds assets/visual.md and api evidence adds api/operations.json', () => {
  const video = extractResourceEvidence({
    kind: 'video', source: 'vid://demo', title: 'Demo Video',
    frames: [{ timestamp: 1.5, text: 'Click the save button' }],
  });
  const videoAcceptance = evaluateResourceAcceptance({
    candidate: candidate({
      name: 'demo-video',
      kind: 'reference',
      visual: true,
      steps: [{ description: 'Read frame', evidence: ['frame@1.5'] }],
    }),
    evidence: video,
  });
  assert.equal(videoAcceptance.ok, true);
  const videoPkg = buildResourceWikiPackage({ evidence: video, acceptance: videoAcceptance });
  const visual = videoPkg.files.find((file) => file.path === 'assets/visual.md');
  assert.ok(visual !== undefined);
  assert.match(visual.content, /frame `frame@1\.5`: Click the save button/);
  assert.equal(videoPkg.files.some((file) => file.path === 'api/operations.json'), false);

  const api = extractResourceEvidence({
    kind: 'api', source: 'https://api.example.com/openapi.json', title: 'Movies API',
    openapi: {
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
    },
  });
  const apiAcceptance = evaluateResourceAcceptance({
    candidate: candidate({
      name: 'movies-api',
      steps: [{ description: 'Fetch movies', evidence: ['operation:searchMovie'] }],
      operations: ['searchMovie'],
    }),
    evidence: api,
  });
  assert.equal(apiAcceptance.ok, true);
  const apiPkg = buildResourceWikiPackage({ evidence: api, acceptance: apiAcceptance });
  const operations = JSON.parse(apiPkg.files.find((file) => file.path === 'api/operations.json')!.content);
  assert.deepEqual(operations.operations.map((op: { operationId: string }) => op.operationId), ['searchMovie']);
  assert.equal(operations.catalogDigest, api.catalogDigest);
  assert.equal(apiPkg.files.some((file) => file.path === 'assets/visual.md'), false);
});

test('manifest lists empty repository files that produced no segment', () => {
  const evidence = extractResourceEvidence({
    kind: 'repository', source: 'repo://empty-file', title: 'Repo',
    files: [
      { path: 'empty.txt', content: '' },
      { path: 'main.js', content: 'export const x = 1;\n' },
    ],
  });
  const acceptance = evaluateResourceAcceptance({
    candidate: candidate({
      name: 'repo',
      steps: [{ description: 'Read the empty file', evidence: ['file:empty.txt'] }],
    }),
    evidence,
  });
  assert.equal(acceptance.ok, true);
  const pkg = buildResourceWikiPackage({ evidence, acceptance });
  const manifest = JSON.parse(pkg.files.find((file) => file.path === 'source/manifest.json')!.content);
  const byLocator = new Map(manifest.locators.map((entry: { locator: string; chars: number }) => [entry.locator, entry.chars]));
  assert.equal(byLocator.get('file:empty.txt'), 0);
  assert.equal(byLocator.get('file:main.js'), 20);
});

test('package rejects malformed inputs and invalid provider ids', () => {
  const isPackageError = (error: unknown): boolean =>
    error instanceof Resource2SkillError && error.code === 'E_SKILL_DISTILL_CANDIDATE';
  const { evidence, acceptance } = articleCase();
  assert.throws(() => buildResourceWikiPackage(null), isPackageError);
  assert.throws(() => buildResourceWikiPackage({ evidence, acceptance, extra: 1 }), isPackageError);
  assert.throws(() => buildResourceWikiPackage({ acceptance }), isPackageError);
  assert.throws(() => buildResourceWikiPackage({ evidence, acceptance: { ok: false } }), isPackageError);
  assert.throws(() => buildResourceWikiPackage({ evidence, acceptance, providerId: '' }), isPackageError);
  assert.throws(() => buildResourceWikiPackage({ evidence, acceptance, providerId: 5 }), isPackageError);
  assert.throws(() => buildResourceWikiPackage({ evidence, acceptance, providerId: 'p'.repeat(129) }), isPackageError);
});

test('package clips long text, falls back without whenToUse and deduplicates manifest locators', () => {
  const long = `${'word '.repeat(60)}end`;
  const evidence = {
    kind: 'artifact',
    source: 'artifact://long',
    title: 'Long Artifact',
    digest: 'a'.repeat(64),
    text: long,
    segments: [
      { locator: 'annotation:0', kind: 'annotation', text: long },
      { locator: 'annotation:0', kind: 'annotation', text: 'duplicate locator' },
      { locator: 'annotation:1', kind: 'annotation', text: 'short' },
    ],
    files: [],
    frames: [{ timestamp: 1, locator: 'frame@1', text: long }],
    annotations: [{ locator: 'annotation:0', text: long }],
    operations: [],
    catalogDigest: null,
  };
  const acceptance = {
    ok: true,
    gate: null,
    code: null,
    detail: null,
    gates: [],
    candidate: candidate({
      name: 'long-artifact',
      whenToUse: undefined,
      kind: 'reference',
      visual: true,
      steps: [{ description: 'Read the notes', evidence: ['annotation:0'] }],
    }),
    kind: 'reference',
    verification: 'unverified-code',
    allowedOps: ['read'],
    duplicate: null,
  };
  const pkg = buildResourceWikiPackage({ evidence: evidence as never, acceptance: acceptance as never });
  assert.match(pkg.skillText, /Search movies/);
  const overview = pkg.files.find((file) => file.path === 'references/overview.md')!.content;
  assert.match(overview, /\.\.\./);
  const visual = pkg.files.find((file) => file.path === 'assets/visual.md')!.content;
  assert.match(visual, /frame `frame@1`: word word/);
  assert.match(visual, /annotation `annotation:0`: word word/);
  assert.match(visual, /\.\.\./);
  const manifest = JSON.parse(pkg.files.find((file) => file.path === 'source/manifest.json')!.content) as {
    locators: Array<{ locator: string }>;
  };
  assert.equal(manifest.locators.filter((entry) => entry.locator === 'annotation:0').length, 1);
  assert.deepEqual(manifest.locators.map((entry) => entry.locator), ['annotation:0', 'annotation:1']);
});
