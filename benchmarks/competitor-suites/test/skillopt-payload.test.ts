import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPETITOR_SUITE_ERRORS, CompetitorSuiteError, SKILLOPT_SEARCHQA_PAYLOAD_SCHEMA,
  bindSkillOptSearchQaPayload,
} from '../dist/index.js';

const pool = (overrides: Record<string, unknown> = {}) => ({
  suite: 'skillopt' as const,
  dataset: 'searchqa' as const,
  split: 'test' as const,
  count: 2,
  ids: ['k1', 'k2'],
  digest: 'pool-digest',
  ...overrides,
});

const ROWS = [
  { key: 'k2', question: 'second question', answers: ['second answer'], context: 'ignored' },
  { key: 'k1', question: 'first question', answers: ['first', 'first alt'] },
];

const codeOf = (error: unknown): string | null =>
  error instanceof CompetitorSuiteError ? error.code : null;

test('bindSkillOptSearchQaPayload joins rows by key and keeps split order', () => {
  const payload = bindSkillOptSearchQaPayload(pool(), ROWS);
  assert.equal(payload.schema, SKILLOPT_SEARCHQA_PAYLOAD_SCHEMA);
  assert.equal(payload.dataset, 'searchqa');
  assert.equal(payload.split, 'test');
  assert.equal(payload.count, 2);
  assert.deepEqual(payload.ids, ['k1', 'k2']);
  assert.deepEqual(payload.rows.map((row) => row.id), ['k1', 'k2']);
  assert.deepEqual(payload.rows[0], { id: 'k1', question: 'first question', answers: ['first', 'first alt'] });
  assert.equal('context' in payload.rows[0]!, false);
  assert.equal(Object.isFrozen(payload), true);
  assert.equal(Object.isFrozen(payload.rows), true);
  assert.equal(Object.isFrozen(payload.rows[1]!.answers), true);
  assert.match(payload.digest, /^[0-9a-f]{64}$/);

  const reversed = bindSkillOptSearchQaPayload(pool(), [...ROWS].reverse());
  assert.equal(reversed.digest, payload.digest);
  const changed = bindSkillOptSearchQaPayload(pool(), [
    { ...ROWS[0], answers: ['changed'] },
    ROWS[1],
  ]);
  assert.notEqual(changed.digest, payload.digest);
});

test('bindSkillOptSearchQaPayload refuses coverage drift and malformed rows', () => {
  const rejection = (fn: () => unknown): unknown => {
    try {
      fn();
    } catch (error) {
      return error;
    }
    throw new Error('expected a refusal');
  };
  assert.equal(
    codeOf(rejection(() => bindSkillOptSearchQaPayload(pool({ dataset: 'docvqa' }), ROWS))),
    COMPETITOR_SUITE_ERRORS.INPUT,
  );
  for (const rows of [undefined, null, 'rows', {}, [null], [5]]) {
    assert.equal(
      codeOf(rejection(() => bindSkillOptSearchQaPayload(pool(), rows))),
      COMPETITOR_SUITE_ERRORS.INPUT,
    );
  }
  for (const bad of [
    { key: '', question: 'q', answers: ['a'] },
    { key: 'k1', question: 5, answers: ['a'] },
    { key: 'k1', question: 'q', answers: 'a' },
    { key: 'k1', question: 'q', answers: [] },
    { key: 'k1', question: 'q', answers: ['a', 5] },
  ]) {
    assert.equal(
      codeOf(rejection(() => bindSkillOptSearchQaPayload(pool({ count: 1, ids: ['k1'] }), [bad]))),
      COMPETITOR_SUITE_ERRORS.INPUT,
    );
  }
  assert.equal(
    codeOf(rejection(() => bindSkillOptSearchQaPayload(pool(), [ROWS[1]]))),
    COMPETITOR_SUITE_ERRORS.COUNT,
  );
  assert.equal(
    codeOf(rejection(() => bindSkillOptSearchQaPayload(pool(), [ROWS[1], ROWS[1]]))),
    COMPETITOR_SUITE_ERRORS.DUPLICATE,
  );
  assert.equal(
    codeOf(rejection(() => bindSkillOptSearchQaPayload(pool(), [ROWS[1], { ...ROWS[0], key: 'other' }]))),
    COMPETITOR_SUITE_ERRORS.OVERLAP,
  );
});
