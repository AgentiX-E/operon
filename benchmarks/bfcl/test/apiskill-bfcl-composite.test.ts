import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BFCL_V4_COMPOSITE_SCHEMA, BFCL_V4_COMPOSITE_WEIGHTS, computeBfclV4Composite,
} from '../dist/index.js';

// Counts recorded on the runner for the best measured arm of each bucket:
// single-turn live run 52416981973 and non-live run 52423652962
// (`@tool_discipline`, deepseek-chat, temperature 0), multi-turn 800-item run
// 52715030199, web-search 200-item run 52701555843 and the three full memory
// backends (kv 145/155, vector 149/155, rec_sum 95/155).
const BEST_ARM_BUCKETS = {
  nonLive: [
    { name: 'simple_python', passed: 379, total: 400 },
    { name: 'multiple', passed: 186, total: 200 },
    { name: 'parallel', passed: 186, total: 200 },
    { name: 'parallel_multiple', passed: 172, total: 200 },
  ],
  live: [
    { name: 'live_simple', passed: 208, total: 258 },
    { name: 'live_multiple', passed: 803, total: 1053 },
    { name: 'live_parallel', passed: 13, total: 16 },
    { name: 'live_parallel_multiple', passed: 19, total: 24 },
  ],
  irrelevance: [
    { name: 'irrelevance', passed: 208, total: 240 },
    { name: 'live_irrelevance', passed: 736, total: 884 },
  ],
  multiTurn: [
    { name: 'multi_turn_base', passed: 153, total: 200 },
    { name: 'multi_turn_long_context', passed: 135, total: 200 },
    { name: 'multi_turn_miss_func', passed: 135, total: 200 },
    { name: 'multi_turn_miss_param', passed: 127, total: 200 },
  ],
  webSearch: [
    { name: 'web_search_base', passed: 84, total: 100 },
    { name: 'web_search_no_snippet', passed: 80, total: 100 },
  ],
  memory: [
    { name: 'memory_kv', passed: 145, total: 155 },
    { name: 'memory_vector', passed: 149, total: 155 },
    { name: 'memory_rec_sum', passed: 95, total: 155 },
  ],
};

function close(actual: number, expected: number): void {
  assert.ok(Math.abs(actual - expected) < 1e-12, `expected ${actual} to be ${expected}`);
}

test('computeBfclV4Composite reproduces the official aggregation over the best recorded arms', () => {
  const result = computeBfclV4Composite(BEST_ARM_BUCKETS);
  assert.equal(result.schema, BFCL_V4_COMPOSITE_SCHEMA);
  close(result.nonLive, 0.916875);
  close(result.live, 0.772020725388601);
  close(result.irrelevance, 0.8496229260935143);
  close(result.multiTurn, 0.6875);
  close(result.webSearch, 0.82);
  close(result.memory, 0.8365591397849462);
  close(result.agentic, 0.8282795698924731);
  close(result.overall, 0.7914136931052008);
  assert.ok(Object.isFrozen(result));
  assert.deepEqual({ ...BFCL_V4_COMPOSITE_WEIGHTS }, {
    agentic: 0.4, multiTurn: 0.3, live: 0.1, nonLive: 0.1, irrelevance: 0.1,
  });
});

test('live weights by category count while the other buckets weight categories equally', () => {
  // live: count-weighted, so a 100-item category dominates a 10-item one.
  const result = computeBfclV4Composite({
    ...BEST_ARM_BUCKETS,
    live: [
      { name: 'live_simple', passed: 0, total: 10 },
      { name: 'live_multiple', passed: 100, total: 100 },
      { name: 'live_parallel', passed: 0, total: 10 },
      { name: 'live_parallel_multiple', passed: 0, total: 10 },
    ],
    // multi-turn: unweighted, so a 1-item perfect category is 25% of the bucket
    // even though its count is far smaller than the other three.
    multiTurn: [
      { name: 'multi_turn_base', passed: 1, total: 1 },
      { name: 'multi_turn_long_context', passed: 0, total: 10 },
      { name: 'multi_turn_miss_func', passed: 0, total: 10 },
      { name: 'multi_turn_miss_param', passed: 0, total: 10 },
    ],
  });
  close(result.live, 100 / 130);
  close(result.multiTurn, 0.25);
  // A 10-item live category at 100% cannot pull the bucket above a 100-item 50%
  // category because the live bucket is count-weighted.
  const skewed = computeBfclV4Composite({
    ...BEST_ARM_BUCKETS,
    live: [
      { name: 'live_simple', passed: 10, total: 10 },
      { name: 'live_multiple', passed: 50, total: 100 },
      { name: 'live_parallel', passed: 0, total: 1 },
      { name: 'live_parallel_multiple', passed: 0, total: 1 },
    ],
  });
  close(skewed.live, 60 / 112);
});

test('computeBfclV4Composite accepts zero-pass and full-pass buckets and rejects bad containers', () => {
  const zero = computeBfclV4Composite({
    nonLive: BEST_ARM_BUCKETS.nonLive.map((category) => ({ ...category, passed: 0 })),
    live: BEST_ARM_BUCKETS.live.map((category) => ({ ...category, passed: 0 })),
    irrelevance: BEST_ARM_BUCKETS.irrelevance.map((category) => ({ ...category, passed: 0 })),
    multiTurn: BEST_ARM_BUCKETS.multiTurn.map((category) => ({ ...category, passed: 0 })),
    webSearch: BEST_ARM_BUCKETS.webSearch.map((category) => ({ ...category, passed: 0 })),
    memory: BEST_ARM_BUCKETS.memory.map((category) => ({ ...category, passed: 0 })),
  });
  assert.equal(zero.overall, 0);
  assert.equal(zero.agentic, 0);
  assert.throws(() => computeBfclV4Composite(null), /needs a bucket object/);
  assert.throws(() => computeBfclV4Composite([]), /needs a bucket object/);
  assert.throws(() => computeBfclV4Composite({}), /nonLive must be an array of 4 category entries/);
});

test('computeBfclV4Composite enforces the official category count and the count bounds', () => {
  const replace = (key: string, value: unknown): unknown => ({ ...BEST_ARM_BUCKETS, [key]: value });
  assert.throws(() => computeBfclV4Composite(replace('nonLive', BEST_ARM_BUCKETS.nonLive.slice(0, 3))),
    /nonLive must be an array of 4 category entries/);
  assert.throws(() => computeBfclV4Composite(replace('live', [...BEST_ARM_BUCKETS.live, BEST_ARM_BUCKETS.live[0]])),
    /live must be an array of 4 category entries/);
  assert.throws(() => computeBfclV4Composite(replace('irrelevance', [null, BEST_ARM_BUCKETS.irrelevance[1]])),
    /irrelevance\[0\] must be an object/);
  assert.throws(() => computeBfclV4Composite(replace('multiTurn', [
    { name: '', passed: 0, total: 1 }, ...BEST_ARM_BUCKETS.multiTurn.slice(1),
  ])), /multiTurn\[0\]\.name must be a non-empty string/);
  assert.throws(() => computeBfclV4Composite(replace('webSearch', [
    { name: 'web_search_base', passed: -1, total: 1 }, BEST_ARM_BUCKETS.webSearch[1],
  ])), /webSearch\[0\]\.passed must be a non-negative integer/);
  assert.throws(() => computeBfclV4Composite(replace('memory', [
    { name: 'memory_kv', passed: 1.5, total: 2 }, ...BEST_ARM_BUCKETS.memory.slice(1),
  ])), /memory\[0\]\.passed must be a non-negative integer/);
  assert.throws(() => computeBfclV4Composite(replace('memory', [
    { name: 'memory_kv', passed: 0, total: 0 }, ...BEST_ARM_BUCKETS.memory.slice(1),
  ])), /memory\[0\]\.total must be a positive integer/);
  assert.throws(() => computeBfclV4Composite(replace('memory', [
    { name: 'memory_kv', passed: 2, total: 1 }, ...BEST_ARM_BUCKETS.memory.slice(1),
  ])), /memory\[0\]\.passed must not exceed total/);
});
