import test from 'node:test';
import assert from 'node:assert/strict';
import { API_SKILL_ERRORS, PyFloat, parseBfclCallString } from '../dist/index.js';

const isInput = (error: unknown): boolean =>
  (error as { code?: string }).code === API_SKILL_ERRORS.INPUT;

test('parseBfclCallString parses positional, keyword, and literal arguments', () => {
  assert.deepEqual(parseBfclCallString('pwd()'), { name: 'pwd', positional: [], keywords: {} });
  assert.deepEqual(parseBfclCallString('  cd( folder = "document" , )  '),
    { name: 'cd', positional: [], keywords: { folder: 'document' } });
  const parsed = parseBfclCallString(
    String.raw`_f(1, -2, +3, 3.5, 1e3, -2.5e-2, True, False, None, 'a\n\t\r\\\'\"\x41\u0042\q', [1, 'x'], (2,), ())`,
  );
  assert.equal(parsed.name, '_f');
  assert.equal(parsed.positional.length, 13);
  assert.equal(parsed.positional[0], 1);
  assert.equal(parsed.positional[1], -2);
  assert.equal(parsed.positional[2], 3);
  assert.equal((parsed.positional[3] as { value: number }).value, 3.5);
  assert.equal((parsed.positional[4] as { value: number }).value, 1000);
  assert.equal((parsed.positional[5] as { value: number }).value, -0.025);
  assert.equal(parsed.positional[6], true);
  assert.equal(parsed.positional[7], false);
  assert.equal(parsed.positional[8], null);
  assert.equal(parsed.positional[9], "a\n\t\r\\'\"ABq");
  assert.deepEqual(parsed.positional[10], [1, 'x']);
  assert.deepEqual(parsed.positional[11], [2]);
  assert.deepEqual(parsed.positional[12], []);
  assert.ok(parsed.positional.every((item) => !(item instanceof PyFloat) || typeof item.value === 'number'));

  const dict = parseBfclCallString("f({1: 'a', 'k': [2, {'n': 1}],}, {'x': 1}, b={'y': (3,)})");
  assert.equal(dict.positional.length, 2);
  assert.deepEqual(dict.positional[0], { 1: 'a', k: [2, { n: 1 }] });
  assert.deepEqual(dict.positional[1], { x: 1 });
  assert.deepEqual(dict.keywords, { b: { y: [3] } });
  assert.deepEqual(parseBfclCallString('f(0)').positional, [0]);
  assert.deepEqual(parseBfclCallString('f()').positional, []);
  assert.deepEqual(parseBfclCallString('f(a="")').keywords, { a: '' });
});

test('parseBfclCallString rejects malformed call strings', () => {
  for (const bad of [undefined, null, 5, '', '   ']) {
    assert.throws(() => parseBfclCallString(bad), isInput);
  }
  assert.throws(() => parseBfclCallString('1abc()'), /invalid BFCL call name/);
  assert.throws(() => parseBfclCallString('(1)'), /invalid BFCL call name/);
  assert.throws(() => parseBfclCallString('foo 1'), /expected '\('/);
  assert.throws(() => parseBfclCallString('foo(1'), /expected '\)'/);
  assert.throws(() => parseBfclCallString('foo(1 2)'), /expected '\)'/);
  assert.throws(() => parseBfclCallString('foo(1) x'), /trailing content/);
  assert.throws(() => parseBfclCallString("foo('abc)"), /unterminated string/);
  assert.throws(() => parseBfclCallString('foo(@)'), /invalid literal/);
  assert.throws(() => parseBfclCallString('foo(Truex)'), /invalid literal/);
  assert.throws(() => parseBfclCallString('foo(None1)'), /invalid literal/);
  assert.deepEqual(parseBfclCallString('f([1])').positional, [[1]]);
  assert.throws(() => parseBfclCallString('foo(-x)'), /invalid number/);
  assert.throws(() => parseBfclCallString('foo(a=1, 2)'), /positional argument follows keyword/);
  assert.throws(() => parseBfclCallString('foo(a=1, a=2)'), /keyword argument repeated: a/);
  assert.throws(() => parseBfclCallString('foo(a=1'), /expected '\)'/);
  assert.throws(() => parseBfclCallString('foo({1: 2'), /expected '\}'/);
  assert.throws(() => parseBfclCallString('foo({1 2})'), /expected ':'/);
  assert.throws(() => parseBfclCallString('foo([1 2])'), /expected '\]'/);
  assert.throws(() => parseBfclCallString('foo("a\\"'), /unterminated string/);
});

test('parseBfclCallString recognizes a literal ending exactly at the input boundary', () => {
  assert.throws(() => parseBfclCallString('foo(True'), /expected '\)'/);
  assert.throws(() => parseBfclCallString('foo(None'), /expected '\)'/);
  assert.throws(() => parseBfclCallString('foo(False'), /expected '\)'/);
});
