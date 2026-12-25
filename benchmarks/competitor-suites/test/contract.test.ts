import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPETITOR_SUITE_ERRORS, CompetitorSuiteError, canonicalJson, digestOf, isPlainObject,
  requireString, requireUniqueIds, sha256Hex,
} from '../dist/index.js';
import {
  requireNonNegativeInteger, requirePlainObject, requirePositiveNumber, requireStringArray,
} from '../dist/contract.js';

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return (error as CompetitorSuiteError).code;
  }
  return null;
};

test('contract helpers normalize values and name every refusal', () => {
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject('x'), false);

  assert.equal(requirePlainObject({ a: 1 }, 'thing').a, 1);
  assert.equal(codeOf(() => requirePlainObject([], 'thing')), COMPETITOR_SUITE_ERRORS.INPUT);
  assert.equal(codeOf(() => requireString('', 'name')), COMPETITOR_SUITE_ERRORS.INPUT);
  assert.equal(codeOf(() => requireString('   ', 'name')), COMPETITOR_SUITE_ERRORS.INPUT);
  assert.equal(requireString('ok', 'name'), 'ok');
  assert.equal(requireNonNegativeInteger(0, 'n'), 0);
  assert.equal(codeOf(() => requireNonNegativeInteger(-1, 'n')), COMPETITOR_SUITE_ERRORS.INPUT);
  assert.equal(codeOf(() => requireNonNegativeInteger(1.5, 'n')), COMPETITOR_SUITE_ERRORS.INPUT);
  assert.equal(codeOf(() => requireNonNegativeInteger('1', 'n')), COMPETITOR_SUITE_ERRORS.INPUT);
  assert.equal(requirePositiveNumber(0.5, 'p'), 0.5);
  assert.equal(codeOf(() => requirePositiveNumber(0, 'p')), COMPETITOR_SUITE_ERRORS.INPUT);
  assert.equal(codeOf(() => requirePositiveNumber(Number.NaN, 'p')), COMPETITOR_SUITE_ERRORS.INPUT);
  assert.deepEqual([...requireStringArray(['a', 'b'], 'list')], ['a', 'b']);
  assert.equal(codeOf(() => requireStringArray('a', 'list')), COMPETITOR_SUITE_ERRORS.INPUT);
  assert.equal(codeOf(() => requireStringArray(['a', 7], 'list')), COMPETITOR_SUITE_ERRORS.INPUT);
  assert.deepEqual([...requireUniqueIds(['x', 'y'], 'ids')], ['x', 'y']);
  assert.equal(Object.isFrozen(requireUniqueIds(['x'], 'ids')), true);
  assert.equal(codeOf(() => requireUniqueIds(['x', 'x'], 'ids')), COMPETITOR_SUITE_ERRORS.DUPLICATE);

  const error = new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.COUNT, 'count drifted', { actual: 2 });
  assert.equal(error.name, 'CompetitorSuiteError');
  assert.equal(error.code, COMPETITOR_SUITE_ERRORS.COUNT);
  assert.deepEqual(error.details, { actual: 2 });
  assert.deepEqual(new CompetitorSuiteError('E_X', 'm').details, {});
});

test('canonicalJson hashes are order-independent and stable', () => {
  assert.equal(canonicalJson(null), 'null');
  assert.equal(canonicalJson(true), 'true');
  assert.equal(canonicalJson(3), '3');
  assert.equal(canonicalJson('s'), '"s"');
  assert.equal(canonicalJson(undefined), 'null');
  assert.equal(canonicalJson([1, { b: 2, a: 1 }]), '[1,{"a":1,"b":2}]');
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }));
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(digestOf({ a: 1, b: [2, 3] }), digestOf({ b: [2, 3], a: 1 }));
  assert.notEqual(digestOf({ a: 1 }), digestOf({ a: 2 }));
});
