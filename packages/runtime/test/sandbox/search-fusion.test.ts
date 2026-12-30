import test from 'node:test';
import assert from 'node:assert/strict';
import { SEARCH_FUSION_RRF_K, fuseRankedResults } from '../../dist/sandbox/index.js';

const hit = (url: string, title = url, snippet = '') => ({ title, url, snippet });

test('fuseRankedResults exports k and fuses overlapping lists by RRF score', () => {
  assert.equal(SEARCH_FUSION_RRF_K, 60);
  const fused = fuseRankedResults([
    [hit('https://a.example', 'A', ''), hit('https://b.example', 'B', 'from first')],
    [hit('https://b.example', 'B2', ''), hit('https://c.example', 'C', 'third')],
  ], 3);
  assert.deepEqual(fused, [
    { title: 'B', url: 'https://b.example', snippet: 'from first' },
    { title: 'A', url: 'https://a.example', snippet: '' },
    { title: 'C', url: 'https://c.example', snippet: 'third' },
  ]);
  assert.ok(Object.isFrozen(fused));
  assert.ok(Object.isFrozen(fused[0]));
});

test('fuseRankedResults fills an empty snippet from a later list and respects limit', () => {
  const fused = fuseRankedResults([
    [hit('https://a.example', 'A', '')],
    [hit('https://a.example', 'ignored', 'later snippet'), hit('https://b.example', 'B', 'b')],
  ], 1);
  assert.deepEqual(fused, [{ title: 'A', url: 'https://a.example', snippet: 'later snippet' }]);
  assert.deepEqual(fuseRankedResults([[hit('https://a.example')]], 0), []);
});

test('fuseRankedResults keeps first-seen order on score ties and supports custom k', () => {
  const lists = [[hit('https://one.example')], [hit('https://two.example')]];
  const fused = fuseRankedResults(lists, 5);
  assert.deepEqual(fused.map((entry) => entry.url), ['https://one.example', 'https://two.example']);
  const weighted = fuseRankedResults([
    [hit('https://first.example'), hit('https://second.example')],
    [hit('https://second.example')],
  ], 2, 1);
  assert.deepEqual(weighted.map((entry) => entry.url), ['https://second.example', 'https://first.example']);
});

test('fuseRankedResults rejects malformed inputs', () => {
  assert.throws(() => fuseRankedResults(null as never, 1), /needs an array of ranked lists/);
  assert.throws(() => fuseRankedResults([], -1), /limit must be a non-negative integer/);
  assert.throws(() => fuseRankedResults([], 1.5), /limit must be a non-negative integer/);
  assert.throws(() => fuseRankedResults([], 1, 0), /k must be a positive finite number/);
  assert.throws(() => fuseRankedResults([], 1, Number.NaN), /k must be a positive finite number/);
});
