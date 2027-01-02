import test from 'node:test';
import assert from 'node:assert/strict';
import { createVmCodeCheck } from '../dist/index.js';

test('createVmCodeCheck compiles JavaScript and parses JSON without executing', () => {
  const check = createVmCodeCheck();
  assert.deepEqual(check.check('function run(input) { return input; }', 'js'), { syntax: 'valid' });
  const shadow = globalThis as { __operonVmExecuted?: number };
  delete shadow.__operonVmExecuted;
  const sideEffect = check.check('globalThis.__operonVmExecuted = 1; throw new Error("must not run");', 'js');
  assert.equal(sideEffect.syntax, 'valid');
  assert.equal('__operonVmExecuted' in globalThis, false);

  const brokenJs = check.check('const = ;', 'js');
  assert.equal(brokenJs.syntax, 'invalid');
  assert.equal(typeof brokenJs.message, 'string');

  assert.deepEqual(check.check('{"a":1}', 'json'), { syntax: 'valid' });
  const brokenJson = check.check('{oops', 'json');
  assert.equal(brokenJson.syntax, 'invalid');
  assert.equal(typeof brokenJson.message, 'string');

  assert.equal(check.check(5 as never, 'js').syntax, 'invalid');
  assert.deepEqual(check.check('x', 'unknown' as never), { syntax: 'unchecked' });

  const throwing = createVmCodeCheck();
  assert.equal(throwing.check('throw new Error("still compiled")', 'js').syntax, 'valid');
});
