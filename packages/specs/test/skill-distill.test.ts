import test from 'node:test';
import assert from 'node:assert/strict';
import * as specs from '../dist/index.js';

const candidate = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 'operon.skill.distill/1',
  name: 'tmdb-search',
  description: 'Search TMDB movies by title',
  whenToUse: 'Use when the task asks for movie metadata',
  kind: 'executable',
  tags: ['tmdb', 'search'],
  domainPath: ['media', 'movies'],
  steps: [
    { description: 'Fetch the movie search endpoint', evidence: ['operation:searchMovie'] },
    { description: 'Report the top result', evidence: ['operation:searchMovie', 'paragraph:p0'] },
  ],
  codeBlocks: [
    { language: 'js', source: 'export function run() { return 1; }\n', evidence: ['file:src/run.js'] },
  ],
  visual: false,
  operations: ['searchMovie'],
  ...overrides,
});

test('skill distill contract exposes frozen vocabularies in the documented order', () => {
  assert.equal(specs.SKILL_DISTILL_SCHEMA, 'operon.skill.distill/1');
  assert.equal(specs.RESOURCE2SKILL_WIKI_SCHEMA, 'operon.resource2skill.wiki/1');
  assert.deepEqual([...specs.RESOURCE2SKILL_KINDS], ['article', 'repository', 'video', 'artifact', 'api']);
  assert.deepEqual([...specs.RESOURCE2SKILL_EVIDENCE_KINDS],
    ['paragraph', 'file', 'frame', 'annotation', 'operation']);
  assert.deepEqual([...specs.SKILL_ACCEPT_GATES], [
    'completeness', 'provenance', 'deduplication', 'modality-consistency', 'structural-executability',
  ]);
  assert.deepEqual([...specs.SKILL_DISTILL_KINDS], ['executable', 'reference']);
  assert.deepEqual([...specs.SKILL_DISTILL_VERIFICATIONS], ['verified', 'unverified-code']);
  assert.equal(Object.isFrozen(specs.RESOURCE2SKILL_KINDS), true);
  assert.equal(Object.isFrozen(specs.RESOURCE2SKILL_EVIDENCE_KINDS), true);
  assert.equal(Object.isFrozen(specs.SKILL_ACCEPT_GATES), true);
  assert.equal(Object.isFrozen(specs.RESOURCE2SKILL_ERRORS), true);
  assert.equal(Object.isFrozen(specs.SKILL_ACCEPT_ERRORS), true);
  assert.equal(specs.RESOURCE2SKILL_ERRORS.SOURCE, 'E_RESOURCE_SOURCE');
  assert.equal(specs.RESOURCE2SKILL_ERRORS.TIMEOUT, 'E_RESOURCE2SKILL_TIMEOUT');
  assert.equal(specs.RESOURCE2SKILL_ERRORS.PROVIDER, 'E_SKILL_DISTILL_PROVIDER');
  assert.equal(specs.RESOURCE2SKILL_ERRORS.CANDIDATE, 'E_SKILL_DISTILL_CANDIDATE');
  assert.equal(specs.SKILL_ACCEPT_ERRORS.COMPLETENESS, 'E_ACCEPT_COMPLETENESS');
  assert.equal(specs.SKILL_ACCEPT_ERRORS.MODALITY, 'E_ACCEPT_MODALITY');
  assert.equal(specs.SKILL_ACCEPT_ERRORS.EXECUTABILITY, 'E_ACCEPT_EXECUTABILITY');
  assert.equal(specs.SKILL_DISTILL_LIMITS.nameChars, 64);
  assert.equal(specs.SKILL_DISTILL_LIMITS.descriptionChars, 1024);
});

test('normalizeSkillDistillCandidate normalizes and deep-freezes a full candidate', () => {
  const normalized = specs.normalizeSkillDistillCandidate(candidate());
  assert.equal(normalized.schema, 'operon.skill.distill/1');
  assert.equal(normalized.name, 'tmdb-search');
  assert.equal(normalized.kind, 'executable');
  assert.deepEqual([...normalized.tags!], ['tmdb', 'search']);
  assert.deepEqual([...normalized.domainPath!], ['media', 'movies']);
  assert.equal(normalized.steps.length, 2);
  assert.deepEqual([...normalized.steps[0]!.evidence!], ['operation:searchMovie']);
  assert.equal(normalized.codeBlocks![0]!.language, 'js');
  assert.equal(normalized.visual, false);
  assert.deepEqual([...normalized.operations!], ['searchMovie']);
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(Object.isFrozen(normalized.steps), true);
  assert.equal(Object.isFrozen(normalized.steps[0]), true);
  assert.equal(Object.isFrozen(normalized.codeBlocks), true);
});

test('normalizeSkillDistillCandidate fills the defaults for optional fields', () => {
  const minimal = specs.normalizeSkillDistillCandidate({
    schema: 'operon.skill.distill/1',
    name: 'demo-skill',
    description: 'demo',
    steps: [{ description: 'Read the source' }],
  });
  assert.equal(minimal.kind, 'executable');
  assert.equal('whenToUse' in minimal, false);
  assert.equal('tags' in minimal, false);
  assert.equal('domainPath' in minimal, false);
  assert.equal('codeBlocks' in minimal, false);
  assert.equal('visual' in minimal, false);
  assert.equal('operations' in minimal, false);
});

test('normalizeSkillDistillCandidate deduplicates tags and operations', () => {
  const normalized = specs.normalizeSkillDistillCandidate(candidate({
    tags: ['tmdb', 'tmdb', 'search'],
    operations: ['searchMovie', 'searchMovie', 'getMovie'],
  }));
  assert.deepEqual([...normalized.tags!], ['tmdb', 'search']);
  assert.deepEqual([...normalized.operations!], ['searchMovie', 'getMovie']);
});

test('normalizeSkillDistillCandidate rejects a bad schema or non-object input', () => {
  assert.throws(() => specs.normalizeSkillDistillCandidate(null), /must be an object/);
  assert.throws(() => specs.normalizeSkillDistillCandidate([]), /must be an object/);
  assert.throws(() => specs.normalizeSkillDistillCandidate(candidate({ schema: 'operon.skill.distill/2' })),
    /candidate schema/);
  assert.throws(() => specs.normalizeSkillDistillCandidate(candidate({ extra: 1 })), /unknown field extra/);
});

test('normalizeSkillDistillCandidate rejects invalid names', () => {
  for (const name of ['', 'Bad', 'has_underscore', 'double--hyphen', '-lead', 'trail-', 'a'.repeat(65), 5]) {
    assert.throws(() => specs.normalizeSkillDistillCandidate(candidate({ name })), TypeError);
  }
  assert.doesNotThrow(() => specs.normalizeSkillDistillCandidate(candidate({ name: 'a' })));
  assert.doesNotThrow(() => specs.normalizeSkillDistillCandidate(candidate({ name: 'a'.repeat(64) })));
});

test('normalizeSkillDistillCandidate rejects invalid description and whenToUse', () => {
  for (const description of ['', '   ', 'x'.repeat(1025), 5]) {
    assert.throws(() => specs.normalizeSkillDistillCandidate(candidate({ description })), TypeError);
  }
  for (const whenToUse of ['', '   ', 'x'.repeat(513), 5]) {
    assert.throws(() => specs.normalizeSkillDistillCandidate(candidate({ whenToUse })), TypeError);
  }
});

test('normalizeSkillDistillCandidate rejects malformed steps', () => {
  const badSteps: unknown[] = [
    undefined,
    [],
    'steps',
    [{ description: '', evidence: ['x'] }],
    [{ description: 'x'.repeat(1025) }],
    [{ description: 'ok', evidence: [] }],
    [{ description: 'ok', evidence: 'x' }],
    [{ description: 'ok', evidence: [5] }],
    [{ description: 'ok', evidence: [''] }],
    [{ description: 'ok', evidence: ['x'.repeat(257)] }],
    [{ description: 'ok', evidence: Array.from({ length: 33 }, (_, i) => `p${i}`) }],
    [{ description: 'ok', extra: 1 }],
    ['plain string'],
    Array.from({ length: 65 }, () => ({ description: 'ok' })),
  ];
  for (const steps of badSteps) {
    assert.throws(() => specs.normalizeSkillDistillCandidate(candidate({ steps })), TypeError);
  }
});

test('normalizeSkillDistillCandidate rejects malformed code blocks and visual flags', () => {
  const badBlocks: unknown[] = [
    'block',
    Array.from({ length: 17 }, () => ({ language: 'js', source: 'x' })),
    [{ language: 'bad language', source: 'x' }],
    [{ language: '', source: 'x' }],
    [{ language: 'js', source: '   ' }],
    [{ language: 'js', source: 'x'.repeat(32769) }],
    [{ language: 'js', source: 'x', evidence: [] }],
    [{ language: 'js', source: 'x', extra: 1 }],
  ];
  for (const codeBlocks of badBlocks) {
    assert.throws(() => specs.normalizeSkillDistillCandidate(candidate({ codeBlocks })), TypeError);
  }
  for (const visual of ['yes', 1, null]) {
    assert.throws(() => specs.normalizeSkillDistillCandidate(candidate({ visual })), TypeError);
  }
});

test('normalizeSkillDistillCandidate rejects malformed tags, domain paths, kinds and operations', () => {
  const badCases: Record<string, unknown>[] = [
    { tags: 'tmdb' },
    { tags: [5] },
    { tags: [''] },
    { tags: ['x'.repeat(65)] },
    { tags: Array.from({ length: 33 }, (_, i) => `t${i}`) },
    { domainPath: 'media' },
    { domainPath: [] },
    { domainPath: [''] },
    { domainPath: ['bad segment'] },
    { domainPath: ['x'.repeat(65)] },
    { domainPath: Array.from({ length: 9 }, (_, i) => `d${i}`) },
    { kind: 'unknown' },
    { kind: 1 },
    { operations: 'searchMovie' },
    { operations: [5] },
    { operations: [''] },
    { operations: ['bad operation'] },
    { operations: ['x'.repeat(129)] },
    { operations: Array.from({ length: 129 }, (_, i) => `op${i}`) },
  ];
  for (const overrides of badCases) {
    assert.throws(() => specs.normalizeSkillDistillCandidate(candidate(overrides)), TypeError);
  }
  assert.doesNotThrow(() => specs.normalizeSkillDistillCandidate(candidate({ kind: 'reference' })));
  assert.doesNotThrow(() => specs.normalizeSkillDistillCandidate(candidate({ operations: [] })));
  assert.doesNotThrow(() => specs.normalizeSkillDistillCandidate(candidate({ tags: [] })));
});
