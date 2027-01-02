import test from 'node:test';
import assert from 'node:assert/strict';
import { skills as __skills } from '@agentix-e/operon-runtime';

import { RESOURCE2SKILL_KINDS, RESOURCE2SKILL_EVIDENCE_KINDS } from '@agentix-e/operon-specs';

const {
  RESOURCE2SKILL_DEFAULTS, Resource2SkillError, extractResourceEvidence, sampleKeyframes,
} = __skills;

const SOURCE = 'E_RESOURCE_SOURCE';

const SIMPLE_OPENAPI = {
  openapi: '3.0.3',
  info: { title: 'Movies API', version: '1.0.0' },
  servers: [{ url: 'https://api.example.com' }],
  paths: {
    '/search/movie': {
      get: {
        operationId: 'searchMovie',
        summary: 'Search movies',
        parameters: [{ name: 'query', in: 'query', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object' }, example: { results: [] } } } } },
      },
    },
    '/movie/{movieId}': {
      get: {
        operationId: 'getMovie',
        responses: { '200': { description: 'ok' } },
      },
    },
  },
};

const AUTHOR_ANNOTATION = {
  schema: 'operon.vision.annotation/1',
  providerId: 'tester',
  capabilities: ['caption', 'labels'],
  caption: 'A settings dialog with a save button',
  labels: ['dialog', 'button'],
};

const ARTICLE = [
  '# Movie Search',
  '',
  'Fetch the movie search endpoint and inspect the JSON response.',
  '',
  '```js',
  'const rows = response.results;',
  '```',
  '',
  '## Reporting',
  '',
  'Report the top result to the user.',
].join('\n');

test('evidence vocabularies are frozen and cover five kinds', () => {
  assert.deepEqual([...RESOURCE2SKILL_KINDS], ['article', 'repository', 'video', 'artifact', 'api']);
  assert.deepEqual([...RESOURCE2SKILL_EVIDENCE_KINDS], ['paragraph', 'file', 'frame', 'annotation', 'operation']);
  assert.equal(Object.isFrozen(RESOURCE2SKILL_DEFAULTS), true);
});

test('article extraction emits heading, paragraph and code locators deterministically', () => {
  const input = { kind: 'article', source: 'https://example.test/guide', title: 'Guide', text: ARTICLE };
  const first = extractResourceEvidence(input);
  const second = extractResourceEvidence(input);
  assert.equal(first.digest, second.digest);
  assert.equal(first.kind, 'article');
  assert.equal(first.title, 'Guide');
  assert.equal(first.catalogDigest, null);
  assert.deepEqual(first.segments.map((s) => s.locator),
    ['heading:0', 'paragraph:0', 'code:0', 'heading:1', 'paragraph:1']);
  assert.equal(first.segments[0]!.text, 'Movie Search');
  assert.equal(first.segments[2]!.text, 'const rows = response.results;');
  assert.equal(first.files.length, 0);
  assert.equal(first.frames.length, 0);
  assert.equal(first.annotations.length, 0);
  assert.equal(first.operations.length, 0);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.segments), true);
  assert.match(first.text, /const rows = response\.results;/);
});

test('article extraction defaults the title and keeps an unclosed code fence', () => {
  const ev = extractResourceEvidence({
    kind: 'article', source: 'doc://a', text: 'Intro line\n```\ncode line\nstill code',
  });
  assert.equal(ev.title, 'article resource');
  assert.deepEqual(ev.segments.map((s) => s.locator), ['paragraph:0', 'code:0']);
  assert.equal(ev.segments[1]!.text, 'code line\nstill code');
});

test('article extraction caps segments at the configured maximum', () => {
  const text = Array.from({ length: 300 }, (_, i) => `Paragraph ${String(i)}`).join('\n\n');
  const ev = extractResourceEvidence({ kind: 'article', source: 'doc://many', text });
  assert.equal(ev.segments.length, RESOURCE2SKILL_DEFAULTS.maxSegments);
});

test('article extraction drops empty code fences and trims blank paragraphs', () => {
  const ev = extractResourceEvidence({
    kind: 'article', source: 'doc://empty-fence', text: 'Alpha\n```\n\n```\n```js\n\n```\nBeta',
  });
  assert.deepEqual(ev.segments.map((s) => s.text), ['Alpha', 'Beta']);
});

test('evidence rejects malformed resource envelopes', () => {
  assert.throws(() => extractResourceEvidence(null), (e) => e instanceof Resource2SkillError && e.code === SOURCE);
  assert.throws(() => extractResourceEvidence({ kind: 'podcast', source: 'x' }), /resource kind must be one of/);
  assert.throws(() => extractResourceEvidence({ kind: 'article', source: 'x', unknown: 1 }), /unknown field unknown/);
  assert.throws(() => extractResourceEvidence({ kind: 'article', source: 5 }), /source must be a string/);
  assert.throws(() => extractResourceEvidence({ kind: 'article', source: '' }), /source must be 1/);
  assert.throws(() => extractResourceEvidence({ kind: 'article', source: 'x'.repeat(2049) }), /source must be 1/);
  assert.throws(() => extractResourceEvidence({ kind: 'article', source: 'x', title: 5 }), /title must be a string/);
  assert.throws(() => extractResourceEvidence({ kind: 'article', source: 'x', title: '' }), /title must be 1/);
  assert.throws(() => extractResourceEvidence({ kind: 'article', source: 'x', title: 't'.repeat(201) }), /title must be 1/);
});

test('article branch rejects missing and empty text', () => {
  assert.throws(() => extractResourceEvidence({ kind: 'article', source: 'x' }), /needs a text string/);
  assert.throws(() => extractResourceEvidence({ kind: 'article', source: 'x', text: 5 }), /needs a text string/);
  assert.throws(() => extractResourceEvidence({ kind: 'article', source: 'x', text: '   ' }), /must not be empty/);
});

test('repository extraction classifies files, executables and excerpts', () => {
  const ev = extractResourceEvidence({
    kind: 'repository', source: 'repo://demo', title: 'Demo Repo',
    files: [
      { path: 'src/run.js', content: 'export function run() {\n  return 1;\n}\n' },
      { path: 'docs/readme.md', content: '\n  # Readme\nbody' },
      { path: 'tools/setup.sh', content: '#!/bin/sh\necho setup' },
      { path: 'data/config.json', content: '{"a":1}' },
      { path: 'assets/empty.txt', content: '' },
      { path: 'weird/Makefile', content: 'all:\n\techo build' },
    ],
  });
  const byPath = new Map(ev.files.map((f) => [f.path, f]));
  assert.equal(byPath.get('src/run.js')!.language, 'js');
  assert.equal(byPath.get('src/run.js')!.executable, true);
  assert.equal(byPath.get('src/run.js')!.lines, 4);
  assert.equal(byPath.get('src/run.js')!.excerpt, 'export function run() {');
  assert.equal(byPath.get('docs/readme.md')!.language, 'md');
  assert.equal(byPath.get('docs/readme.md')!.executable, false);
  assert.equal(byPath.get('docs/readme.md')!.excerpt, '# Readme');
  assert.equal(byPath.get('tools/setup.sh')!.executable, true);
  assert.equal(byPath.get('data/config.json')!.language, 'json');
  assert.equal(byPath.get('assets/empty.txt')!.lines, 0);
  assert.equal(byPath.get('assets/empty.txt')!.excerpt, '');
  assert.equal(byPath.get('weird/Makefile')!.language, 'text');
  assert.equal(ev.segments.length, 5);
  assert.ok(ev.segments.every((s) => s.kind === 'file' && s.locator.startsWith('file:')));
  assert.ok(ev.segments.every((s) => s.locator !== 'file:assets/empty.txt'));
});

test('repository branch rejects malformed files, unsafe paths and duplicate entries', () => {
  const base = { kind: 'repository', source: 'repo://x' };
  assert.throws(() => extractResourceEvidence(base), /non-empty files array/);
  assert.throws(() => extractResourceEvidence({ ...base, files: 'x' }), /non-empty files array/);
  assert.throws(() => extractResourceEvidence({
    ...base, files: Array.from({ length: 257 }, (_, i) => ({ path: `f${i}.txt`, content: 'x' })),
  }), /more than 256 files/);
  assert.throws(() => extractResourceEvidence({ ...base, files: [1] }), /must be an object/);
  assert.throws(() => extractResourceEvidence({ ...base, files: [{ path: 'a', content: 'x', extra: 1 }] }),
    /unknown field extra/);
  const badPaths: unknown[] = ['', '/abs.js', 'a\\b.js', 'a/../b.js', './a', 'a//b', 'a/\0b', 5, 'p'.repeat(257)];
  for (const path of badPaths) {
    assert.throws(() => extractResourceEvidence({ ...base, files: [{ path, content: 'x' }] }), /path/);
  }
  assert.throws(() => extractResourceEvidence({
    ...base, files: [{ path: 'a.js', content: 5 }],
  }), /content must be a string/);
  assert.throws(() => extractResourceEvidence({
    ...base, files: [{ path: 'a.js', content: 'x'.repeat(200001) }],
  }), /exceeds 200000 characters/);
  assert.throws(() => extractResourceEvidence({
    ...base, files: [{ path: 'a.js', content: 'x' }, { path: 'a.js', content: 'y' }],
  }), /lists a\.js twice/);
  assert.throws(() => extractResourceEvidence({ ...base, files: [{ path: 'empty.txt', content: '  ' }] }),
    /no non-empty file/);
});

test('video keyframe sampling deduplicates, orders by timestamp and caps frames', () => {
  const samples = sampleKeyframes([
    { timestamp: 5, text: 'click save' },
    'type a title',
    { text: '   ' },
    { timestamp: 5, text: 'click save' },
    { timestamp: 1.5, annotation: AUTHOR_ANNOTATION },
    { path: 'frames/004.png' },
  ]);
  assert.deepEqual(samples.map((s) => s.timestamp), [1, 1.5, 5]);
  assert.deepEqual(samples.map((s) => s.locator), ['frame@1', 'frame@1.5', 'frame@5']);
  assert.match(samples[1]!.text, /settings dialog/);
  assert.equal(samples[2]!.text, 'click save');
  assert.equal(samples[0]!.text, 'type a title');
  assert.equal(Object.isFrozen(samples), true);
});

test('video keyframe sampling subsamples evenly, keeps endpoints and supports maxFrames 1', () => {
  const frames = Array.from({ length: 10 }, (_, i) => ({ timestamp: i, text: `frame ${String(i)}` }));
  const sampled = sampleKeyframes(frames, { maxFrames: 3 });
  assert.deepEqual(sampled.map((s) => s.timestamp), [0, 5, 9]);
  const one = sampleKeyframes(frames, { maxFrames: 1 });
  assert.deepEqual(one.map((s) => s.timestamp), [0]);
  const all = sampleKeyframes(frames.slice(0, 2), { maxFrames: 4 });
  assert.equal(all.length, 2);
});

test('video branch rejects malformed frames and options', () => {
  assert.throws(() => sampleKeyframes('x'), /non-empty array/);
  assert.throws(() => sampleKeyframes([]), /non-empty array/);
  assert.throws(() => sampleKeyframes([{ text: 'x' }], null), /options must be an object/);
  assert.throws(() => sampleKeyframes([{ text: 'x' }], { extra: 1 }), /unknown field extra/);
  for (const maxFrames of [0, 65, 1.5, '3', null]) {
    assert.throws(() => sampleKeyframes([{ text: 'x' }], { maxFrames }), /maxFrames must be an integer/);
  }
  assert.throws(() => sampleKeyframes([1]), /string or an object/);
  assert.throws(() => sampleKeyframes([{ text: 'x', extra: 1 }]), /unknown field extra/);
  assert.throws(() => sampleKeyframes([{ timestamp: -1, text: 'x' }]), /non-negative finite/);
  assert.throws(() => sampleKeyframes([{ timestamp: Number.NaN, text: 'x' }]), /non-negative finite/);
  assert.throws(() => sampleKeyframes([{ path: 5, text: 'x' }]), /path must be a non-empty string/);
  assert.throws(() => sampleKeyframes([{ annotation: { schema: 'bad' } }]), /is invalid/);
  assert.throws(() => sampleKeyframes([{ text: '  ' }]), /carry no text/);
});

test('artifact extraction records annotations and examples as separate locators', () => {
  const ev = extractResourceEvidence({
    kind: 'artifact', source: 'artifact://screens', title: 'Screens',
    annotations: [AUTHOR_ANNOTATION, { schema: 'operon.vision.annotation/1', providerId: 'p', capabilities: ['labels'], labels: ['empty-caption'] }],
    examples: ['Click the save button', '   ', 'Press cancel to discard'],
  });
  assert.equal(ev.annotations.length, 2);
  assert.deepEqual(ev.annotations.map((a) => a.locator), ['annotation:0', 'annotation:1']);
  assert.match(ev.annotations[0]!.text, /A settings dialog/);
  assert.equal(ev.annotations[1]!.text, 'empty-caption');
  assert.deepEqual(ev.segments.filter((s) => s.kind === 'annotation').map((s) => s.locator),
    ['annotation:0', 'annotation:1']);
  assert.deepEqual(ev.segments.filter((s) => s.kind === 'paragraph').map((s) => s.locator),
    ['example:0', 'example:2']);
  assert.equal(ev.files.length, 0);
});

test('artifact branch rejects malformed arrays and empty evidence', () => {
  const base = { kind: 'artifact', source: 'artifact://x' };
  assert.throws(() => extractResourceEvidence(base), /at least one annotation or example/);
  assert.throws(() => extractResourceEvidence({ ...base, annotations: 'x' }), /annotations must be an array/);
  assert.throws(() => extractResourceEvidence({ ...base, annotations: [{ schema: 'bad' }] }),
    /annotations\[0\] is invalid/);
  assert.throws(() => extractResourceEvidence({ ...base, examples: 'x' }), /examples must be an array/);
  assert.throws(() => extractResourceEvidence({ ...base, examples: [5] }), /examples\[0\] must be a string/);
  assert.throws(() => extractResourceEvidence({ ...base, examples: ['x'.repeat(1025)] }),
    /exceeds 1024 characters/);
});

test('api evidence reuses the apiskill catalog and tags validated operations', () => {
  const ev = extractResourceEvidence({
    kind: 'api', source: 'https://api.example.com/openapi.json', title: 'Movies API', openapi: SIMPLE_OPENAPI,
  });
  assert.deepEqual(ev.operations.map((o) => o.id), ['getMovie', 'searchMovie']);
  assert.deepEqual(ev.operations.map((o) => o.locator), ['operation:getMovie', 'operation:searchMovie']);
  assert.equal(ev.operations[0]!.method, 'GET');
  assert.equal(ev.operations[0]!.path, '/movie/{movieId}');
  assert.equal(ev.operations[0]!.validated, true);
  assert.equal(ev.operations[1]!.summary, 'Search movies');
  assert.match(ev.segments[0]!.text, /^GET \/movie\/\{movieId\}$/);
  assert.match(ev.segments[1]!.text, /Search movies/);
  assert.match(ev.catalogDigest ?? '', /^[0-9a-f]{64}$/);
});

test('api branch accepts a document array and rejects malformed or empty specs', () => {
  const arrayForm = extractResourceEvidence({
    kind: 'api', source: 'api://x', openapi: [SIMPLE_OPENAPI],
  });
  assert.equal(arrayForm.operations.length, 2);
  assert.throws(() => extractResourceEvidence({ kind: 'api', source: 'api://x' }), /needs an openapi document/);
  assert.throws(() => extractResourceEvidence({ kind: 'api', source: 'api://x', openapi: null }),
    /openapi was rejected/);
  assert.throws(() => extractResourceEvidence({
    kind: 'api', source: 'api://empty', openapi: { openapi: '3.0.0', info: { title: 'Empty' }, paths: {} },
  }), /exposes no operations/);
});
