import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { sha256Hex } from '../../dist/oak/index.js';

const reference = (text: string): string => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

test('sha256Hex matches node:crypto over the WHATWG UTF-8 encoding of every code-point width', () => {
  const samples = [
    '',
    'a',
    'abc',
    'hello world',
    '0123456789'.repeat(7),
    '0123456789'.repeat(70),
    '\u0000\u007f',
    '\u0080\u07ff',
    '\u0800\uffff',
    '\u{10000}\u{1f600}\u{10ffff}',
    'caf\u00e9 na\u00efve \u4e2d\u6587 \ud83d\ude00',
    'lone-high:\ud800',
    'lone-low:\udc00',
    'reversed:\udc00\ud800',
    'high-then-ascii:\ud800x',
    'trailing-emoji:\ud83d\ude00',
  ];
  for (const sample of samples) {
    assert.equal(sha256Hex(sample), reference(sample), `digest mismatch for ${JSON.stringify(sample)}`);
  }
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex('a'.repeat(1_000_000)), reference('a'.repeat(1_000_000)));
});
