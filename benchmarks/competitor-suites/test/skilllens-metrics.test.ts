import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPETITOR_SUITE_ERRORS, CompetitorSuiteError, SKILL_LENS_STAGE_METRICS_SCHEMA,
  computeSkillLensStageMetrics,
} from '../dist/index.js';

const codeOf = (error: unknown): string | null =>
  error instanceof CompetitorSuiteError ? error.code : null;

function rejection(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
}

const CELLS = [
  { extractor: 'e1', target: 't1', domain: 'domA', delta: 0.1 },
  { extractor: 'e1', target: 't2', domain: 'domA', delta: 0.3 },
  { extractor: 'e2', target: 't1', domain: 'domA', delta: 0 },
  { extractor: 'e2', target: 't2', domain: 'domA', delta: 0.2 },
  { extractor: 'e1', target: 't1', domain: 'domB', delta: -0.2 },
  { extractor: 'e2', target: 't2', domain: 'domB', delta: 0.6 },
];

test('computeSkillLensStageMetrics averages delta along both SkillLens axes', () => {
  const metrics = computeSkillLensStageMetrics(CELLS);
  assert.equal(metrics.schema, SKILL_LENS_STAGE_METRICS_SCHEMA);
  assert.equal(metrics.cells, 6);
  assert.deepEqual(metrics.domains, ['domA', 'domB']);
  assert.deepEqual(metrics.extractionEfficacy, [
    { domain: 'domA', extractor: 'e1', targets: 2, delta: 0.2 },
    { domain: 'domA', extractor: 'e2', targets: 2, delta: 0.1 },
    { domain: 'domB', extractor: 'e1', targets: 1, delta: -0.2 },
    { domain: 'domB', extractor: 'e2', targets: 1, delta: 0.6 },
  ]);
  assert.deepEqual(metrics.targetEvolvability, [
    { domain: 'domA', target: 't1', extractors: 2, delta: 0.05 },
    { domain: 'domA', target: 't2', extractors: 2, delta: 0.25 },
    { domain: 'domB', target: 't1', extractors: 1, delta: -0.2 },
    { domain: 'domB', target: 't2', extractors: 1, delta: 0.6 },
  ]);
  assert.match(metrics.digest, /^[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(metrics), true);
  assert.equal(Object.isFrozen(metrics.domains), true);
  assert.equal(Object.isFrozen(metrics.extractionEfficacy[0]), true);

  // Order independence and sensitivity of the digest.
  const reversed = computeSkillLensStageMetrics([...CELLS].reverse());
  assert.equal(reversed.digest, metrics.digest);
  assert.deepEqual(reversed.extractionEfficacy, metrics.extractionEfficacy);
  const shifted = computeSkillLensStageMetrics(
    CELLS.map((cell, index) => (index === 0 ? { ...cell, delta: 0.2 } : cell)),
  );
  assert.notEqual(shifted.digest, metrics.digest);
  assert.equal(shifted.extractionEfficacy[0]!.delta, 0.25);

  // Repeated cell contributions on one axis are meaned over the matching cells.
  const extra = computeSkillLensStageMetrics([
    { extractor: 'e1', target: 't1', domain: 'domA', delta: 0.1 },
    { extractor: 'e1', target: 't2', domain: 'domA', delta: 0.2 },
    { extractor: 'e1', target: 't3', domain: 'domA', delta: 0.6 },
  ]);
  assert.deepEqual(extra.extractionEfficacy, [
    { domain: 'domA', extractor: 'e1', targets: 3, delta: 0.3 },
  ]);
  assert.equal(extra.targetEvolvability.length, 3);
});

test('computeSkillLensStageMetrics refuses malformed and duplicate delta grids', () => {
  for (const raw of [undefined, null, 'cells', [], {}]) {
    assert.equal(codeOf(rejection(() => computeSkillLensStageMetrics(raw))), COMPETITOR_SUITE_ERRORS.INPUT);
  }
  for (const cell of [null, 5, 'cell', [], { extractor: 'e1', target: 't1', domain: 'd', delta: 0.1, extra: 1 }]) {
    const input = cell === null || typeof cell !== 'object' ? [cell] : [cell];
    assert.notEqual(codeOf(rejection(() => computeSkillLensStageMetrics(input))), null);
  }
  for (const bad of [
    { extractor: 'e1', target: 't1', domain: 'd' },
    { extractor: 'e1', target: 't1', domain: 'd', delta: '0.1' },
    { extractor: 'e1', target: 't1', domain: 'd', delta: Number.NaN },
    { extractor: 'e1', target: 't1', domain: 'd', delta: Number.POSITIVE_INFINITY },
    { extractor: '', target: 't1', domain: 'd', delta: 0.1 },
    { extractor: 'e1', target: ' ', domain: 'd', delta: 0.1 },
    { extractor: 'e1', target: 5, domain: 'd', delta: 0.1 },
    { extractor: 'e1', target: 't1', domain: '', delta: 0.1 },
  ]) {
    assert.equal(codeOf(rejection(() => computeSkillLensStageMetrics([bad]))), COMPETITOR_SUITE_ERRORS.INPUT);
  }
  const duplicate = [...CELLS, { ...CELLS[0]! }];
  assert.equal(
    codeOf(rejection(() => computeSkillLensStageMetrics(duplicate))),
    COMPETITOR_SUITE_ERRORS.DUPLICATE,
  );
});
