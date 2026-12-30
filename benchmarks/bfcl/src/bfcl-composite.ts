// BFCL v4 weighted composite reconstruction from recorded bucket counts.
//
// Mirrors the upstream `bfcl_eval/eval_checker/eval_runner_helper.py`
// aggregation at the pinned BFCL commit (6ea57973c7a6097fd7c5915698c54c17c5b1b6c8):
//
//   non-live      = unweighted mean of its four category accuracies, where the
//                   `simple` slot is the unweighted mean over the language
//                   categories (simple_python, simple_java, simple_javascript);
//   live          = count-weighted accuracy over live_simple, live_multiple,
//                   live_parallel and live_parallel_multiple;
//   irrelevance   = unweighted mean of `irrelevance` and `live_irrelevance`;
//   multi-turn    = unweighted mean of its four category accuracies;
//   web search    = unweighted mean of the base and no_snippet categories;
//   memory        = unweighted mean of the kv, vector and rec_sum categories;
//   agentic       = unweighted mean of the web-search summary and the memory
//                   summary;
//   overall       = 0.4 agentic + 0.3 multi-turn + 0.1 live + 0.1 non-live
//                   + 0.1 irrelevance.
//
// The caller passes the category counts it measured; this module only does the
// accounting, so the same arithmetic can be replayed from recorded evidence
// files. It is benchmark-side code and is not exported by any product package.

export const BFCL_V4_COMPOSITE_SCHEMA = 'operon.benchmark.bfcl-v4-composite/v1';

export interface BfclCompositeCategory {
  readonly name: string;
  readonly passed: number;
  readonly total: number;
}

export interface BfclV4CompositeBuckets {
  /** simple (language-averaged), multiple, parallel, parallel_multiple */
  readonly nonLive: readonly BfclCompositeCategory[];
  /** live_simple, live_multiple, live_parallel, live_parallel_multiple */
  readonly live: readonly BfclCompositeCategory[];
  /** irrelevance, live_irrelevance */
  readonly irrelevance: readonly BfclCompositeCategory[];
  /** multi_turn_base, multi_turn_long_context, multi_turn_miss_func, multi_turn_miss_param */
  readonly multiTurn: readonly BfclCompositeCategory[];
  /** web_search_base, web_search_no_snippet */
  readonly webSearch: readonly BfclCompositeCategory[];
  /** memory_kv, memory_vector, memory_rec_sum */
  readonly memory: readonly BfclCompositeCategory[];
}

export interface BfclV4CompositeResult {
  readonly schema: string;
  readonly nonLive: number;
  readonly live: number;
  readonly irrelevance: number;
  readonly multiTurn: number;
  readonly webSearch: number;
  readonly memory: number;
  readonly agentic: number;
  readonly overall: number;
}

export const BFCL_V4_COMPOSITE_WEIGHTS = Object.freeze({
  agentic: 0.4,
  multiTurn: 0.3,
  live: 0.1,
  nonLive: 0.1,
  irrelevance: 0.1,
});

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

function readCategoryList(value: unknown, label: string, expectedLength: number): readonly BfclCompositeCategory[] {
  if (!Array.isArray(value) || value.length !== expectedLength) {
    throw new TypeError(`${label} must be an array of ${expectedLength} category entries`);
  }
  return value.map((entry, index) => {
    if (!isObject(entry)) throw new TypeError(`${label}[${index}] must be an object`);
    const { name, passed, total } = entry;
    if (typeof name !== 'string' || name.length === 0) {
      throw new TypeError(`${label}[${index}].name must be a non-empty string`);
    }
    if (typeof passed !== 'number' || !Number.isInteger(passed) || passed < 0) {
      throw new TypeError(`${label}[${index}].passed must be a non-negative integer`);
    }
    if (typeof total !== 'number' || !Number.isInteger(total) || total < 1) {
      throw new TypeError(`${label}[${index}].total must be a positive integer`);
    }
    if (passed > total) {
      throw new TypeError(`${label}[${index}].passed must not exceed total`);
    }
    return Object.freeze({ name, passed, total });
  });
}

function accuracyOf(category: BfclCompositeCategory): number {
  return category.passed / category.total;
}

/** Upstream `calculate_unweighted_accuracy`: equal weight per category. */
function unweightedMean(categories: readonly BfclCompositeCategory[]): number {
  const sum = categories.reduce((accumulator, category) => accumulator + accuracyOf(category), 0);
  return sum / categories.length;
}

/** Upstream `calculate_weighted_accuracy`: weight by each category's total count. */
function weightedAccuracy(categories: readonly BfclCompositeCategory[]): number {
  const total = categories.reduce((accumulator, category) => accumulator + category.total, 0);
  const passed = categories.reduce((accumulator, category) => accumulator + category.passed, 0);
  return passed / total;
}

/**
 * Compute the BFCL v4 weighted overall from one set of measured bucket counts.
 * Every bucket must carry the exact official category count so a partial run
 * can never be mistaken for a complete bucket.
 */
export function computeBfclV4Composite(input: unknown): BfclV4CompositeResult {
  if (!isObject(input)) throw new TypeError('computeBfclV4Composite needs a bucket object');
  const nonLive = unweightedMean(readCategoryList(input.nonLive, 'nonLive', 4));
  const live = weightedAccuracy(readCategoryList(input.live, 'live', 4));
  const irrelevance = unweightedMean(readCategoryList(input.irrelevance, 'irrelevance', 2));
  const multiTurn = unweightedMean(readCategoryList(input.multiTurn, 'multiTurn', 4));
  const webSearch = unweightedMean(readCategoryList(input.webSearch, 'webSearch', 2));
  const memory = unweightedMean(readCategoryList(input.memory, 'memory', 3));
  const agentic = (webSearch + memory) / 2;
  const overall = BFCL_V4_COMPOSITE_WEIGHTS.agentic * agentic
    + BFCL_V4_COMPOSITE_WEIGHTS.multiTurn * multiTurn
    + BFCL_V4_COMPOSITE_WEIGHTS.live * live
    + BFCL_V4_COMPOSITE_WEIGHTS.nonLive * nonLive
    + BFCL_V4_COMPOSITE_WEIGHTS.irrelevance * irrelevance;
  return Object.freeze({
    schema: BFCL_V4_COMPOSITE_SCHEMA, nonLive, live, irrelevance, multiTurn, webSearch, memory, agentic, overall,
  });
}
