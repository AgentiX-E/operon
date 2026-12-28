import test from 'node:test';
import assert from 'node:assert/strict';
import { OAK_ERRORS, OakError, ONTOLOGY_KERNEL_DEFAULTS, ontologyKernel } from '../../dist/oak/index.js';
import { STAY_SCHEMA, STAY_RECORDS } from './fixtures.ts';

const isConfig = (caught: unknown): boolean => caught instanceof OakError && caught.code === OAK_ERRORS.CONFIG;
const input = (overrides: Record<string, unknown> = {}) => ({
  ontology: STAY_SCHEMA,
  records: STAY_RECORDS,
  fingerprint: 'fp-1',
  ...overrides,
});

test('ontologyKernel compiles a frozen kernel pinned to the ontology fingerprint', () => {
  assert.equal(ONTOLOGY_KERNEL_DEFAULTS.evaluatorId, 'oak:ontology');
  const kernel = ontologyKernel(input());
  assert.equal(kernel.frozen, true);
  assert.equal(kernel.evaluator.id, 'oak:ontology');
  assert.equal(kernel.evaluator.digest, 'fp-1');
  assert.equal(kernel.schema.id, STAY_SCHEMA.id);
  assert.deepEqual(kernel.functions, []);

  const named = ontologyKernel(input({ evaluatorId: 'cortex:test', functions: [] }));
  assert.equal(named.evaluator.id, 'cortex:test');
  assert.notEqual(named.id, kernel.id);
});

test('ontologyKernel validates each structural field with a named config error', () => {
  assert.throws(() => ontologyKernel(null), isConfig);
  assert.throws(() => ontologyKernel(input({ ontology: null })), isConfig);
  assert.throws(() => ontologyKernel(input({ ontology: { id: ' ', classes: [], properties: [] } })), isConfig);
  assert.throws(() => ontologyKernel(input({ ontology: { id: 'o', classes: [], properties: [] } })), isConfig);
  assert.throws(() => ontologyKernel(input({ ontology: { id: 'o', classes: [{ id: 'A' }], properties: 'x' } })), isConfig);
  assert.throws(() => ontologyKernel(input({ records: 'x' })), isConfig);
  assert.throws(() => ontologyKernel(input({ fingerprint: '' })), isConfig);
  assert.throws(() => ontologyKernel(input({ evaluatorId: '' })), isConfig);
  assert.throws(() => ontologyKernel(input({ functions: 'x' })), isConfig);
});
