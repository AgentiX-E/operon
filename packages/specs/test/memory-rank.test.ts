import test from 'node:test';
import assert from 'node:assert/strict';
import * as specs from '../dist/index.js';

test('tokenizeMemoryText normalizes, filters stop words and folds English suffixes', () => {
  assert.deepEqual(specs.tokenizeMemoryText('The QUICK brown foxes are running!'), ['quick', 'brown', 'fox', 'run']);
  assert.deepEqual(specs.tokenizeMemoryText('ＡＢＣ 2023 café привет'), ['abc', '2023', 'café', 'привет']);
  assert.deepEqual(specs.tokenizeMemoryText('...'), []);
  assert.deepEqual(specs.tokenizeMemoryText('the and of'), []);
  assert.equal(Object.isFrozen(specs.tokenizeMemoryText('alpha')), true);

  const folded = specs.tokenizeMemoryText(
    'classes cities watches boxes moves running planned walked quickly via ally cats glass status analysis',
  );
  assert.deepEqual(folded, [
    'class', 'city', 'watch', 'box', 'mov', 'run', 'plan', 'walk', 'quick', 'via', 'ally', 'cat',
    'glass', 'status', 'analysis',
  ]);
  // Inflected and base forms collapse onto one stem, including a trailing silent `e`.
  assert.deepEqual(specs.tokenizeMemoryText('apple apples moved moving move houses house'), [
    'appl', 'appl', 'mov', 'mov', 'mov', 'hous', 'hous',
  ]);
  // Tokens shorter than four letters and suffixed words whose stem would be too short stay unchanged.
  assert.deepEqual(specs.tokenizeMemoryText('cat sing shed ally'), ['cat', 'sing', 'shed', 'ally']);
  // A stripped suffix can expose another suffix, so plural gerunds fold like their singular.
  assert.deepEqual(specs.tokenizeMemoryText('weddings wedding meetings meeting paintings painting'), [
    'wed', 'wed', 'meet', 'meet', 'paint', 'paint',
  ]);
  // Irregular inflections map to their base form before the suffix fold, so
  // past forms and plural nouns share the stem of the base word.
  assert.deepEqual(specs.tokenizeMemoryText('bought buys buying sold sells made making'), [
    'buy', 'buy', 'buy', 'sell', 'sell', 'mak', 'mak',
  ]);
  assert.deepEqual(specs.tokenizeMemoryText('children people feet took taken'), [
    'child', 'person', 'foot', 'tak', 'tak',
  ]);
  // Forms that are also common base words keep their own token.
  assert.deepEqual(specs.tokenizeMemoryText('left felt lives'), ['left', 'felt', 'liv']);
});

test('tokenizeMemoryText emits single-character terms for CJK scripts', () => {
  assert.deepEqual(specs.tokenizeMemoryText('机器学习'), ['机', '器', '学', '习']);
  assert.deepEqual(specs.tokenizeMemoryText('ai模型'), ['ai', '模', '型']);
  assert.deepEqual(specs.tokenizeMemoryText('モデルテスト'), ['モ', 'デ', 'ル', 'テ', 'ス', 'ト']);
});

test('rankMemoryEntries validates input shape and ranks with BM25', () => {
  assert.deepEqual(specs.rankMemoryEntries([], 'alpha', 3), []);
  assert.deepEqual(specs.rankMemoryEntries([{ id: 'a', text: 'alpha' }], 'alpha', 0), []);
  assert.deepEqual(specs.rankMemoryEntries([{ id: 'a', text: 'alpha' }], 'alpha', Number.NaN), []);
  assert.deepEqual(specs.rankMemoryEntries([{ id: 'a', text: 'alpha' }], 'the and of', 3), []);
  assert.deepEqual(specs.rankMemoryEntries([{ id: 'a', text: '...' }], 'alpha', 3), []);
  assert.deepEqual(specs.rankMemoryEntries([{ id: 'a', text: 'the and of' }], 'alpha', 3), []);
  assert.deepEqual(specs.MEMORY_RANK, { k1: 1.2, b: 0.75 });

  const single = specs.rankMemoryEntries([{ id: 'x', text: 'alpha beta' }], 'alpha', 2);
  assert.equal(single.length, 1);
  assert.equal(Object.isFrozen(single), true);
  assert.equal(Object.isFrozen(single[0]), true);
  assert.equal(single[0]!.entry.id, 'x');
  assert.ok(Math.abs(single[0]!.score - Math.log(4 / 3)) < 1e-12);
});

test('rankMemoryEntries weights rarer terms, normalizes length and dedupes query terms', () => {
  const entries = [
    { id: 'long', text: 'alpha beta gamma delta extra words here today' },
    { id: 'short', text: 'alpha beta' },
    { id: 'rare', text: 'alpha omega' },
    { id: 'only-alpha', text: 'alpha' },
  ];
  const ranked = specs.rankMemoryEntries(entries, 'alpha beta alpha', 4);
  // The short document outranks the long one; among single-term matches the
  // shortest document beats the one carrying an extra rare non-query token.
  assert.deepEqual(ranked.map((row) => row.entry.id), ['short', 'long', 'only-alpha', 'rare']);
  assert.ok(ranked[0]!.score > ranked[1]!.score);
  assert.ok(ranked[1]!.score > ranked[2]!.score);
  assert.ok(ranked[2]!.score > ranked[3]!.score);
  const limited = specs.rankMemoryEntries(entries, 'alpha beta', 2);
  assert.deepEqual(limited.map((row) => row.entry.id), ['short', 'long']);
  // Query terms missing from every entry are ignored; duplicated query terms score once.
  const withAbsent = specs.rankMemoryEntries(entries, 'alpha zzz', 4);
  const plain = specs.rankMemoryEntries(entries, 'alpha', 4);
  assert.deepEqual(withAbsent.map((row) => row.entry.id), plain.map((row) => row.entry.id));
  assert.deepEqual(withAbsent.map((row) => row.score), plain.map((row) => row.score));
});

test('rankMemoryEntries saturates term frequency, skips tokenless entries and breaks ties by id', () => {
  const saturated = specs.rankMemoryEntries([
    { id: 'one', text: 'alpha zulu kilo lima' },
    { id: 'two', text: 'alpha alpha zulu kilo' },
  ], 'alpha', 2);
  assert.deepEqual(saturated.map((row) => row.entry.id), ['two', 'one']);
  assert.ok(saturated[0]!.score > saturated[1]!.score);

  const skipped = specs.rankMemoryEntries([
    { id: 'blank', text: '...' },
    { id: 'stops', text: 'the and of' },
    { id: 'hit', text: 'alpha' },
    { id: 'miss', text: 'omega' },
  ], 'alpha', 4);
  assert.deepEqual(skipped.map((row) => row.entry.id), ['hit']);

  const tied = specs.rankMemoryEntries([
    { id: 'b', text: 'alpha' },
    { id: 'a', text: 'alpha' },
    { id: 'c', text: 'alpha' },
  ], 'alpha', 3);
  assert.deepEqual(tied.map((row) => row.entry.id), ['a', 'b', 'c']);
  assert.equal(tied[0]!.score, tied[1]!.score);

  const twins = specs.rankMemoryEntries([
    { id: 'same', text: 'alpha' },
    { id: 'same', text: 'alpha' },
  ], 'alpha', 2);
  assert.equal(twins.length, 2);
  assert.equal(twins[0]!.score, twins[1]!.score);
});

test('rankMemoryEntries matches CJK characters and handles non-matching queries', () => {
  const ranked = specs.rankMemoryEntries([
    { id: 'a', text: '我喜欢机器学习' },
    { id: 'b', text: '今天天气不错' },
  ], '学习', 2);
  assert.deepEqual(ranked.map((row) => row.entry.id), ['a']);
  assert.deepEqual(specs.rankMemoryEntries([{ id: 'a', text: 'alpha' }], 'omega', 2), []);
});
