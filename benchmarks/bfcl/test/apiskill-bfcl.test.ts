import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_SKILL_ERRORS, BFCL_EVALUATOR_SCHEMA, BFCL_CATEGORIES, evaluateBfclResponse,
} from '../dist/index.js';

const isCode = (code: string) => (err: unknown): boolean =>
  (err as { code?: string }).code === code;

const call = (name: string, args: unknown, extra: Record<string, unknown> = {}) =>
  ({ name, arguments: args, valid: true, error: null, ...extra });

function fn(name: string, properties: Record<string, unknown>, required: string[] = []) {
  return { name, description: 'test function', parameters: { type: 'dict', properties, required } };
}

function simpleSet() {
  const description = fn('math.add', {
    a: { type: 'integer' },
    b: { type: 'float' },
    c: { type: 'string' },
    d: { type: 'boolean' },
    e: { type: 'array', items: { type: 'integer' } },
    f: { type: 'tuple', items: { type: 'string' } },
    g: { type: 'dict' },
    h: { type: 'array', items: { type: 'dict' } },
    note: { type: 'any' },
    list: { type: 'list' },
    q: { type: 'string' },
  }, ['a', 'b', 'c']);
  const answer = {
    'math.add': {
      a: [2],
      b: [1.5],
      c: ['hello world', "don't"],
      d: [true, ''],
      e: [[1, 2]],
      f: [['x', 'y']],
      g: [{ k: ['V'], opt: ['', 1] }],
      h: [[{ x: [1], y: [''] }]],
      note: ['123'],
      list: [[3, 4]],
      q: ['z'],
    },
  };
  const good = {
    a: 2, b: 1.5, c: 'Hello, World', d: true, e: [1, 2], f: ['X', 'Y'],
    g: { k: 'v' }, h: [{ x: 1 }], note: '123', list: [3, 4], q: 'z',
  };
  return { description, answer, good };
}

test('evaluateBfclResponse validates its input contract', () => {
  assert.throws(() => evaluateBfclResponse(null), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => evaluateBfclResponse({ category: 'qa', functions: [fn('a', {})], calls: [] }),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => evaluateBfclResponse({
    category: 'simple_python', functions: [fn('a', {})], calls: [], answers: [{ a: {} }], options: 5,
  }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => evaluateBfclResponse({
    category: 'simple_python', functions: [fn('a', {})], calls: [], answers: [{ a: {} }], options: { convertDots: 'yes' },
  }), isCode(API_SKILL_ERRORS.INPUT));
  for (const functions of [undefined, 'f']) {
    assert.throws(() => evaluateBfclResponse({ category: 'irrelevance', functions, calls: [] }),
      isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => evaluateBfclResponse({ category: 'simple_python', functions: [], calls: [], answers: [{ a: {} }] }),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.equal(evaluateBfclResponse({ category: 'irrelevance', functions: [], calls: [] }).valid, true);
  assert.equal(evaluateBfclResponse({ category: 'live_irrelevance', functions: [], calls: [] }).valid, true);
  assert.equal(evaluateBfclResponse({ category: 'live_relevance', functions: [], calls: [call('a', {})] }).valid, true);
  assert.throws(() => evaluateBfclResponse({ category: 'irrelevance', functions: [fn('a', {})], calls: null }),
    isCode(API_SKILL_ERRORS.INPUT));
  for (const answers of [undefined, [], 'x']) {
    assert.throws(() => evaluateBfclResponse({
      category: 'simple_python', functions: [fn('a', {})], calls: [call('a', {})], answers,
    }), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.deepEqual(BFCL_CATEGORIES, [
    'simple_python', 'simple_java', 'simple_javascript', 'multiple', 'parallel', 'parallel_multiple', 'irrelevance',
    'live_simple', 'live_multiple', 'live_parallel', 'live_parallel_multiple',
    'live_relevance', 'live_irrelevance',
  ]);
  const ok = evaluateBfclResponse({ category: 'irrelevance', functions: [fn('a', {})], calls: [] });
  assert.equal(Object.isFrozen(ok), true);
  assert.equal(ok.schema, BFCL_EVALUATOR_SCHEMA);
  assert.equal(ok.valid, true);
  assert.equal(ok.errorType, null);
  assert.deepEqual(ok.errors, []);
});

test('malformed calls and irrelevance replies are classified before scoring', () => {
  const description = [fn('a.b', { x: { type: 'integer' } }, ['x'])];
  for (const bad of [null, 5, { name: '', arguments: {}, valid: true }, { name: 'a_b', arguments: null, valid: true },
    { name: 'a_b', arguments: [], valid: true }, { name: 'a_b', arguments: {}, valid: false, error: 'bad json' },
    { name: 'a_b', arguments: {}, valid: false }]) {
    const result = evaluateBfclResponse({ category: 'simple_python', functions: description, calls: [bad], answers: [{ 'a.b': { x: [1] } }] });
    assert.equal(result.valid, false);
    assert.equal(result.errorType, 'tool_call:malformed_arguments');
  }
  // Upstream relevance/irrelevance classifies the decoded response: malformed
  // call syntax is no function call, so irrelevance admits it and relevance
  // rejects it with the decoder error.
  const undecodable = evaluateBfclResponse({
    category: 'irrelevance', functions: description, calls: [call('a_b', {}, { valid: false, error: 'broken args' })],
  });
  assert.equal(undecodable.valid, true);
  const relevanceUndecodable = evaluateBfclResponse({
    category: 'live_relevance', functions: description, calls: [call('a_b', {}, { valid: false, error: 'broken args' })],
  });
  assert.equal(relevanceUndecodable.valid, false);
  assert.equal(relevanceUndecodable.errorType, 'relevance_error:decoder_failed');
  assert.deepEqual(relevanceUndecodable.errors, ['broken args']);
  const defaultMessage = evaluateBfclResponse({
    category: 'live_relevance', functions: description, calls: [null],
  });
  assert.deepEqual(defaultMessage.errors, ['Tool call is missing a name or a JSON object argument payload.']);
  const emptyRelevance = evaluateBfclResponse({
    category: 'live_relevance', functions: description, calls: [],
  });
  assert.equal(emptyRelevance.errorType, 'relevance_error:decoder_failed');
  assert.deepEqual(emptyRelevance.errors, ['No function call was produced.']);
  const refused = evaluateBfclResponse({ category: 'irrelevance', functions: description, calls: [call('a_b', {})] });
  assert.equal(refused.valid, false);
  assert.equal(refused.errorType, 'irrelevance_error:decoder_success');
  const liveRefused = evaluateBfclResponse({
    category: 'live_irrelevance', functions: description, calls: [call('a_b', {})],
  });
  assert.equal(liveRefused.errorType, 'irrelevance_error:decoder_success');
  assert.equal(evaluateBfclResponse({ category: 'irrelevance', functions: description, calls: [] }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'live_irrelevance', functions: description, calls: [null],
  }).valid, true);
  const mixedRelevance = evaluateBfclResponse({
    category: 'live_relevance', functions: description, calls: [call('a_b', {}), null],
  });
  assert.equal(mixedRelevance.valid, false);
  assert.equal(mixedRelevance.errorType, 'relevance_error:decoder_failed');
  const mixedIrrelevance = evaluateBfclResponse({
    category: 'live_irrelevance', functions: description, calls: [call('a_b', {}), null],
  });
  assert.equal(mixedIrrelevance.valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'live_relevance', functions: description, calls: [call('a_b', {})],
  }).valid, true);
});

test('live single-turn categories reuse the AST rules and are accepted without answers for relevance', () => {
  const { description, answer, good } = simpleSet();
  assert.equal(evaluateBfclResponse({
    category: 'live_simple', functions: [description], calls: [call('math_add', good)], answers: [answer],
  }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'live_simple', functions: [description], calls: [call('math_add', { ...good, a: 'x' })], answers: [answer],
  }).errorType, 'type_error:simple');

  const parallelDescription = fn('math.add', { x: { type: 'integer' } }, ['x']);
  const parallelAnswers = [{ 'math.add': { x: [1] } }, { 'math.add': { x: [2] } }];
  const parallelCalls = [call('math_add', { x: 2 }), call('math_add', { x: 1 })];
  assert.equal(evaluateBfclResponse({
    category: 'live_parallel', functions: [parallelDescription], calls: parallelCalls, answers: parallelAnswers,
  }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'live_parallel', functions: [parallelDescription],
    calls: [call('math_add', { x: 2 })], answers: parallelAnswers,
  }).errorType, 'parallel_function_checker_no_order:wrong_count');

  const multipleAnswer = [{ 'math.add': { x: [1] } }];
  assert.equal(evaluateBfclResponse({
    category: 'live_multiple', functions: [parallelDescription], calls: [call('math_add', { x: 1 })],
    answers: multipleAnswer,
  }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'live_multiple', functions: [parallelDescription], calls: [call('math_add', { x: 2 })],
    answers: multipleAnswer,
  }).errorType, 'value_error:others');
  assert.equal(evaluateBfclResponse({
    category: 'live_multiple', functions: [parallelDescription],
    calls: [call('math_add', { x: 1 }), call('math_add', { x: 1 })], answers: multipleAnswer,
  }).errorType, 'multiple_function_checker:wrong_count');
  assert.equal(evaluateBfclResponse({
    category: 'live_irrelevance', functions: [description], calls: [call('math_add', good)],
  }).errorType, 'irrelevance_error:decoder_success');
});

test('simple scoring mirrors the upstream name, count, required, type and value rules', () => {
  const { description, answer, good } = simpleSet();
  const run = (args: unknown, extra: Record<string, unknown> = {}) => evaluateBfclResponse({
    category: 'simple_python', functions: [description], calls: [call('math_add', args)], answers: [answer], ...extra,
  });
  assert.equal(run(good).valid, true);

  assert.equal(run({ ...good }, { functions: [description] }).valid, true);
  const dotted = evaluateBfclResponse({
    category: 'simple_python', functions: [description], calls: [call('math_add', good)], answers: [answer],
  });
  assert.equal(dotted.valid, true);
  const keepDots = evaluateBfclResponse({
    category: 'simple_python', functions: [description], calls: [call('math.add', good)], answers: [answer],
    options: { convertDots: false },
  });
  assert.equal(keepDots.valid, true);
  const wrongWithDotsOff = evaluateBfclResponse({
    category: 'simple_python', functions: [description], calls: [call('math_add', good)], answers: [answer],
    options: { convertDots: false },
  });
  assert.equal(wrongWithDotsOff.errorType, 'simple_function_checker:wrong_func_name');

  const wrongName = evaluateBfclResponse({
    category: 'simple_python', functions: [description], calls: [call('other', good)], answers: [answer],
  });
  assert.equal(wrongName.errorType, 'simple_function_checker:wrong_func_name');

  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [description], calls: [], answers: [answer],
  }).errorType, 'simple_function_checker:wrong_count');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [description], calls: [call('math_add', good), call('math_add', good)], answers: [answer],
  }).errorType, 'simple_function_checker:wrong_count');

  const without = (key: string) => {
    const copy: Record<string, unknown> = { ...good };
    delete copy[key];
    return copy;
  };
  assert.equal(run(without('a')).errorType, 'simple_function_checker:missing_required');
  assert.equal(run(without('c')).errorType, 'simple_function_checker:missing_required');
  assert.equal(run(without('d')).valid, true);
  assert.equal(run(without('q')).errorType, 'simple_function_checker:missing_optional');
  const unexpected = run({ ...good, rogue: 1 });
  assert.equal(unexpected.errorType, 'simple_function_checker:unexpected_param');
  const unexpectedKnown = run({ ...good, extra: 1 });
  assert.equal(unexpectedKnown.errorType, 'simple_function_checker:unexpected_param');

  assert.equal(run({ ...good, a: 1.5 }).errorType, 'type_error:simple');
  assert.equal(run({ ...good, a: 3 }).errorType, 'value_error:others');
  assert.equal(run({ ...good, a: '2' }).errorType, 'type_error:simple');
  assert.equal(run({ ...good, b: 2 }).errorType, 'value_error:others');
  assert.equal(run({ ...good, d: 1 }).errorType, 'type_error:simple');
  assert.equal(run({ ...good, c: 'other' }).errorType, 'value_error:string');
  assert.equal(run({ ...good, c: 'DON"T' }).valid, true);
  assert.equal(run({ ...good, e: [2, 1] }).errorType, 'value_error:list/tuple');
  assert.equal(run({ ...good, e: [1, '2'] }).errorType, 'type_error:nested');
  assert.equal(run({ ...good, f: ['y', 'x'] }).errorType, 'value_error:list/tuple');
  assert.equal(run({ ...good, note: 123 }).errorType, 'type_error:simple');
  assert.equal(run({ ...good, list: 5 }).errorType, 'type_error:simple');
  assert.equal(run({ ...good, g: 'v' }).errorType, 'type_error:simple');
  assert.equal(run({ ...good, g: { k: 'v', z: 1 } }).errorType, 'value_error:dict_key');
  assert.equal(run({ ...good, g: { k: 'v', opt: 2 } }).errorType, 'value_error:dict_value');
  assert.equal(run({ ...good, g: {} }).errorType, 'value_error:dict_key');
  assert.equal(run({ ...good, g: { k: 'v', opt: 1 } }).valid, true);
  assert.equal(run({ ...good, h: [{ x: 1 }, { x: 1 }] }).errorType, 'value_error:list_dict_count');
  assert.equal(run({ ...good, h: [{ x: 1, z: 2 }] }).errorType, 'value_error:dict_key');
  assert.equal(run({ ...good, h: [{ x: 2 }] }).errorType, 'value_error:dict_value');
  assert.equal(run({ ...good, h: [{}] }).errorType, 'value_error:dict_key');
  assert.equal(run({ ...good, h: [{ y: 3 }] }).errorType, 'value_error:dict_value');

  // Explicit descriptors for odd shapes: missing/unsupported types, missing
  // nested items, variable answers, optional-only candidate arrays and
  // non-object property specifications.
  const varFn = fn('f', { a: { type: 'integer' }, b: { type: 'float' } });
  const varCall = (args: unknown) => evaluateBfclResponse({
    category: 'simple_python', functions: [varFn], calls: [call('f', args)],
    answers: [{ f: { a: ['SPECIAL'], b: [2] } }],
  });
  assert.equal(varCall({ a: 'SPECIAL', b: 2 }).valid, true);
  assert.equal(varCall({ a: 'OTHER', b: 2 }).errorType, 'value_error:others');

  const badTypeFn = fn('f', { a: { type: 'weird' }, b: {}, c: 5 });
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [badTypeFn], calls: [call('f', { a: 'x' })],
    answers: [{ f: { a: ['x'] } }],
  }).errorType, 'type_error:simple');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [badTypeFn], calls: [call('f', { b: 'x' })],
    answers: [{ f: { b: ['x'] } }],
  }).errorType, 'type_error:simple');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [badTypeFn], calls: [call('f', { c: 'x' })],
    answers: [{ f: { c: ['x'] } }],
  }).errorType, 'type_error:simple');

  const nestedMissing = fn('f', { a: { type: 'array' }, b: { type: 'tuple', items: { type: 'weird' } } });
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [nestedMissing], calls: [call('f', { a: [1] })],
    answers: [{ f: { a: [[1]] } }],
  }).errorType, 'type_error:nested');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [nestedMissing], calls: [call('f', { b: [1] })],
    answers: [{ f: { b: [[1]] } }],
  }).errorType, 'type_error:nested');
  // Upstream nested type checker returns valid when a non-list candidate is
  // seen before any list candidate; the port keeps that behaviour.
  const quirky = fn('f', { a: { type: 'array', items: { type: 'integer' } } });
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [quirky], calls: [call('f', { a: [1, 'x'] })],
    answers: [{ f: { a: ['', [1, 'x']] } }],
  }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [quirky], calls: [call('f', { a: ['x'] })],
    answers: [{ f: { a: [[1]] } }],
  }).errorType, 'type_error:nested');

  const noRequired = { name: 'f', parameters: { properties: { a: { type: 'string' } } } };
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [noRequired], calls: [call('f', { a: 'x' })],
    answers: [{ f: { a: ['x'] } }],
  }).valid, true);
  const noProperties = { name: 'f', parameters: { type: 'dict' } };
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [noProperties], calls: [call('f', {})],
    answers: [{ f: {} }],
  }).valid, true);
  const noParameters = { name: 'f' };
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [noParameters], calls: [call('f', {})],
    answers: [{ f: {} }],
  }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [{ name: 5 }], calls: [call('f', {})],
    answers: [{ f: {} }],
  }).errorType, 'simple_function_checker:wrong_func_name');

  // Dictionary candidate lists: skipped empty and non-object candidates,
  // multiple candidates where a later one matches, and invalid final states.
  const dictFn = fn('f', { g: { type: 'dict' }, h: { type: 'array', items: { type: 'dict' } } });
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [dictFn], calls: [call('f', { g: { k: 'v' } })],
    answers: [{ f: { g: ['', { k: ['v'] }, 5] } }],
  }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [dictFn], calls: [call('f', { g: { k: 'v' } })],
    answers: [{ f: { g: [{ k: ['zzz'] }, 5, { k: ['v'] }] } }],
  }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [dictFn], calls: [call('f', { g: { k: 'v' } })],
    answers: [{ f: { g: [{ k: ['zzz'] }] } }],
  }).errorType, 'value_error:dict_value');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [dictFn], calls: [call('f', { g: { k: 'v' } })],
    answers: [{ f: { g: [5] } }],
  }).errorType, 'value_error:others');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [dictFn], calls: [call('f', { g: { k: 'v' } })],
    answers: [{ f: { g: [] } }],
  }).errorType, 'dict_checker:unclear');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [dictFn], calls: [call('f', { g: { k: 'v' } })],
    answers: [{ f: { g: [[1]] } }],
  }).errorType, 'value_error:others');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [dictFn], calls: [call('f', { h: [{ x: 1 }] })],
    answers: [{ f: { h: [[{ x: [2] }], 5, [{ x: [1] }]] } }],
  }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [dictFn], calls: [call('f', { h: [{ x: 1 }] })],
    answers: [{ f: { h: [] } }],
  }).errorType, 'type_error:simple');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [dictFn], calls: [call('f', { h: [{ x: 1 }] })],
    answers: [{ f: { h: [[{ x: [1] }], [{ x: [2] }]] } }],
  }).valid, true);

  // Non-array answer values for scalar, string, list and dict expectations.
  const scalars = fn('f', {
    a: { type: 'integer' }, c: { type: 'string' }, e: { type: 'array', items: { type: 'integer' } },
    g: { type: 'dict' }, l: { type: 'list' },
  });
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [scalars], calls: [call('f', { a: 1 })], answers: [{ f: { a: 5 } }],
  }).errorType, 'value_error:others');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [scalars], calls: [call('f', { c: 'x' })], answers: [{ f: { c: 'x' } }],
  }).errorType, 'value_error:string');
  // A scalar acceptable value marks the list as a variable answer, so the
  // specialized list checker is skipped and the value membership check runs.
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [scalars], calls: [call('f', { e: [1] })], answers: [{ f: { e: [1] } }],
  }).errorType, 'value_error:others');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [scalars], calls: [call('f', { e: [1] })], answers: [{ f: { e: [[2]] } }],
  }).errorType, 'value_error:list/tuple');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [scalars], calls: [call('f', { g: { x: 1 } })], answers: [{ f: { g: ['no'] } }],
  }).errorType, 'value_error:others');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [scalars], calls: [call('f', { l: ['A'] })],
    answers: [{ f: { l: [['a'], ['b']] } }],
  }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { c: { type: 'string' } })], calls: [call('f', { c: 'v' })],
    answers: [{ f: { c: [[1], 'v'] } }],
  }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { g: { type: 'dict' } })], calls: [call('f', { g: { x: 1 } })],
    answers: [{ f: { g: [] } }],
  }).errorType, 'dict_checker:unclear');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { d: { type: 'boolean' } })], calls: [call('f', { d: false })],
    answers: [{ f: { d: [false] } }],
  }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { d: { type: 'boolean' } })], calls: [call('f', { d: true })],
    answers: [{ f: { d: [false] } }],
  }).errorType, 'value_error:others');
  // A parameter with an empty acceptable-value list accepts nothing.
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { a: { type: 'string' } })], calls: [call('f', { a: 'x' })],
    answers: [{ f: { a: [] } }],
  }).errorType, 'value_error:string');
  // Missing/unusable answer map and function/answer objects.
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { a: { type: 'string' } })], calls: [call('f', { a: null })],
    answers: [{ f: { a: ['x'] } }],
  }).errorType, 'type_error:simple');
  // Python equality treats bool and number by value: `True == 1`, `False == 0`.
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { d: { type: 'boolean' } })], calls: [call('f', { d: true })],
    answers: [{ f: { d: [1, false] } }],
  }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { d: { type: 'boolean' } })], calls: [call('f', { d: true })],
    answers: [{ f: { d: [2, false] } }],
  }).errorType, 'value_error:others');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { g: { type: 'dict' } })], calls: [call('f', { g: { k: true } })],
    answers: [{ f: { g: [{ k: [1] }] } }],
  }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { g: { type: 'dict' } })], calls: [call('f', { g: { k: 1 } })],
    answers: [{ f: { g: [{ k: [true] }] } }],
  }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { g: { type: 'dict' } })], calls: [call('f', { g: { k: 0 } })],
    answers: [{ f: { g: [{ k: [false] }] } }],
  }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { g: { type: 'dict' } })], calls: [call('f', { g: { k: false } })],
    answers: [{ f: { g: [{ k: [0] }] } }],
  }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { g: { type: 'dict' } })], calls: [call('f', { g: { k: 'x' } })],
    answers: [{ f: { g: [{ k: [true] }] } }],
  }).errorType, 'value_error:dict_value');
  // Object membership against non-object candidates also follows Python `==`.
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { g: { type: 'dict' } })], calls: [call('f', { g: { k: 1 } })],
    answers: [{ f: { g: [{ k: [{ x: 1 }] }] } }],
  }).errorType, 'value_error:dict_value');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { g: { type: 'dict' } })], calls: [call('f', { g: { k: { x: 1 } } })],
    answers: [{ f: { g: [{ k: [1] }] } }],
  }).errorType, 'value_error:dict_value');
  // Defensive handling for malformed non-array answer payloads.
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { a: { type: 'array', items: { type: 'integer' } } })],
    calls: [call('f', { a: [1] })],
    answers: [{ f: { a: 5 } }],
  }).errorType, 'type_error:simple');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { l: { type: 'list' } })], calls: [call('f', { l: ['A'] })],
    answers: [{ f: { l: 'x' } }],
  }).errorType, 'value_error:list/tuple');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { g: { type: 'dict' } })], calls: [call('f', { g: { k: 'v' } })],
    answers: [{ f: { g: 'no' } }],
  }).errorType, 'dict_checker:unclear');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { l: { type: 'list' } })], calls: [call('f', { l: [{ x: 1 }] })],
    answers: [{ f: { l: [[{ x: 1 }]] } }],
  }).valid, true);
  for (const alternative of [[{ x: 2 }], [{ x: 1, y: 2 }], [{ y: 1 }]]) {
    assert.equal(evaluateBfclResponse({
      category: 'simple_python', functions: [fn('f', { l: { type: 'list' } })], calls: [call('f', { l: [{ x: 1 }] })],
      answers: [{ f: { l: [alternative] } }],
    }).errorType, 'value_error:list/tuple');
  }
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { g: { type: 'dict' } })], calls: [call('f', { g: { k: 'v' } })],
    answers: [{ f: { g: [{ k: 'v' }] } }],
  }).errorType, 'value_error:dict_value');

  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { a: { type: 'string' } })], calls: [call('f', {})],
    answers: [{ notAFunction: {} }],
  }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { a: { type: 'string' } })], calls: [call('f', {})],
    answers: [[1]],
  }).errorType, 'simple_function_checker:unclear');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [5], calls: [call('f', {})], answers: [{ f: {} }],
  }).errorType, 'simple_function_checker:unclear');
  assert.equal(evaluateBfclResponse({
    category: 'simple_python', functions: [fn('f', { a: { type: 'string' } })], calls: [call('f', { a: 'x' })],
    answers: [{}],
  }).errorType, 'simple_function_checker:unclear');
});

test('multiple, parallel and parallel_multiple scoring follow the upstream count and matching rules', () => {
  const functions = [
    fn('triangle_properties.get', { a: { type: 'integer' }, flag: { type: 'boolean' } }, ['a']),
    fn('other.tool', { z: { type: 'string' } }),
    fn('play.song', { artist: { type: 'string' }, minutes: { type: 'integer' } }, ['artist', 'minutes']),
  ];
  const answers = [{ 'triangle_properties.get': { a: [3], flag: ['', true] } }];
  const good = call('triangle_properties_get', { a: 3, flag: true });
  assert.equal(evaluateBfclResponse({ category: 'multiple', functions, calls: [good], answers }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'multiple', functions, calls: [call('triangle_properties_get', { a: 3 })],
    answers: [{ 'triangle_properties.get': { a: [3] } }],
  }).valid, true);
  assert.equal(evaluateBfclResponse({ category: 'multiple', functions, calls: [], answers }).errorType,
    'multiple_function_checker:wrong_count');
  assert.equal(evaluateBfclResponse({ category: 'multiple', functions, calls: [good, good], answers }).errorType,
    'multiple_function_checker:wrong_count');
  assert.equal(evaluateBfclResponse({ category: 'multiple', functions, calls: [call('other_tool', { z: 'x' })], answers }).valid, false);
  assert.equal(evaluateBfclResponse({ category: 'multiple', functions, calls: [good], answers: [[1]] }).errorType,
    'multiple_function_checker:unclear');
  assert.equal(evaluateBfclResponse({ category: 'multiple', functions, calls: [good], answers: [{ 'missing.fn': {} }] }).errorType,
    'multiple_function_checker:unclear');

  const parallelAnswers = [
    { 'play.song': { artist: ['Taylor Swift'], minutes: [20] } },
    { 'play.song': { artist: ['Maroon 5'], minutes: [15] } },
  ];
  const first = call('play_song', { artist: 'Taylor Swift', minutes: 20 });
  const second = call('play_song', { artist: 'Maroon 5', minutes: 15 });
  assert.equal(evaluateBfclResponse({ category: 'parallel', functions, calls: [first, second], answers: parallelAnswers }).valid, true);
  assert.equal(evaluateBfclResponse({ category: 'parallel', functions, calls: [second, first], answers: parallelAnswers }).valid, true);
  const duplicateAnswers = [
    { 'play.song': { artist: ['A'], minutes: [1] } },
    { 'play.song': { artist: ['A'], minutes: [2] } },
  ];
  const a1 = call('play_song', { artist: 'A', minutes: 1 });
  const a2 = call('play_song', { artist: 'A', minutes: 2 });
  assert.equal(evaluateBfclResponse({ category: 'parallel', functions, calls: [a1, a2], answers: duplicateAnswers }).valid, true);
  assert.equal(evaluateBfclResponse({ category: 'parallel', functions, calls: [first], answers: parallelAnswers }).errorType,
    'parallel_function_checker_no_order:wrong_count');
  assert.equal(evaluateBfclResponse({
    category: 'parallel', functions, calls: [first, call('play_song', { artist: 'Maroon 5', minutes: 99 })], answers: parallelAnswers,
  }).errorType, 'parallel_function_checker_no_order:cannot_find_match');
  assert.equal(evaluateBfclResponse({ category: 'parallel', functions, calls: [{ name: 'x', arguments: {} }, { name: 'y', arguments: {} }], answers: [[1], [2]] }).errorType,
    'parallel_function_checker_no_order:unclear');
  assert.equal(evaluateBfclResponse({
    category: 'parallel', functions, calls: [first, second], answers: [{ 'missing.fn': {} }, parallelAnswers[1]],
  }).errorType, 'parallel_function_checker_no_order:cannot_find_match');
  assert.equal(evaluateBfclResponse({
    category: 'parallel', functions, calls: [first, second], answers: [{ 'other.tool': { z: ['q'] } }, parallelAnswers[1]],
  }).errorType, 'parallel_function_checker_no_order:cannot_find_match');

  const mixedAnswers = [
    { 'triangle_properties.get': { a: [3], flag: ['', true] } },
    { 'other.tool': { z: ['ok'] } },
  ];
  const mixed = [call('triangle_properties_get', { a: 3 }), call('other_tool', { z: 'ok' })];
  assert.equal(evaluateBfclResponse({ category: 'parallel_multiple', functions, calls: mixed, answers: mixedAnswers }).valid, true);
  assert.equal(evaluateBfclResponse({ category: 'parallel_multiple', functions, calls: [...mixed].reverse(), answers: mixedAnswers }).valid, true);
  assert.equal(evaluateBfclResponse({
    category: 'parallel_multiple', functions, calls: [mixed[0], call('other_tool', { z: 'no' })], answers: mixedAnswers,
  }).errorType, 'parallel_function_checker_no_order:cannot_find_match');
});
