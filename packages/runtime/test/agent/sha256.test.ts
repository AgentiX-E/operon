import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { sha256Hex } from '../../dist/agent/sha256.js';
import { hash, canonical } from '../../dist/agent/hash.js';

const reference = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

test('pure SHA-256 matches node:crypto across block boundaries, UTF-8 widths and surrogates', () => {
  const samples = [
    '', 'abc', 'hello world',
    'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(63), 'a'.repeat(64), 'a'.repeat(65), 'a'.repeat(119), 'a'.repeat(128),
    'a'.repeat(2000),
    'café', 'naïve', '中文摘要', '日本語テスト', 'emoji 😀🚀🧪', 'mixed 中文 😀 abc',
    '\ud800', '\udc00', 'x\ud800y', '\ud800\ud800', '\ud800x\udc00', '\ud83d\ude00', 'pair \ud83d\ude00 tail',
  ];
  for (const sample of samples) {
    assert.equal(sha256Hex(sample), reference(sample), JSON.stringify(sample));
  }
});

test('canonical JSON is key-order independent and covers every value shape', () => {
  assert.equal(canonical(null), 'null');
  assert.equal(canonical(7), '7');
  assert.equal(canonical('x'), '"x"');
  assert.equal(canonical([1, { b: 2, a: 1 }]), '[1,{"a":1,"b":2}]');
  assert.equal(canonical({ b: 2, a: 1 }), '{"a":1,"b":2}');
  assert.equal(canonical({ b: 2, a: 1 }), canonical({ a: 1, b: 2 }));
});

test('hash is the SHA-256 of the canonical form and is stable across calls', () => {
  const value = { z: [1, 2, { y: 'text', x: null }], a: { second: true, first: 'é' } };
  const expected = reference(canonical(value));
  assert.equal(hash(value), expected);
  assert.equal(hash(value), expected);
  assert.notEqual(hash({ a: 1 }), hash({ a: 2 }));
});
