import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BFCL_CATEGORIES, evaluateBfclResponse, javaTypeConverter, jsTypeConverter,
} from '../dist/index.js';

const call = (name: string, args: unknown) => ({ name, arguments: args, valid: true, error: null });

function javaFn(properties: Record<string, unknown>, required: string[]) {
  return { name: 'Tool.run', description: 'java tool', parameters: { type: 'dict', properties, required } };
}

function jsFn(properties: Record<string, unknown>, required: string[]) {
  return { name: 'runTool', description: 'js tool', parameters: { type: 'dict', properties, required } };
}

// Upstream `java_type_converter.py` test vectors, carried over verbatim so a
// regression in the port fails loudly.
test('javaTypeConverter matches the upstream converter test vectors', () => {
  assert.equal(javaTypeConverter('true', 'boolean'), true);
  assert.equal(javaTypeConverter('false', 'boolean'), false);
  assert.equal(javaTypeConverter('123', 'integer'), 123);
  assert.equal(javaTypeConverter('-123', 'integer'), -123);
  assert.equal(javaTypeConverter('3.14f', 'float'), 3.14);
  assert.equal(javaTypeConverter('-3.14f', 'float'), -3.14);
  assert.equal(javaTypeConverter('3.14', 'double'), 3.14);
  assert.equal(javaTypeConverter('-3.14', 'double'), -3.14);
  assert.equal(javaTypeConverter('123L', 'long'), 123);
  assert.equal(javaTypeConverter('-123L', 'long'), -123);
  assert.equal(javaTypeConverter("'a'", 'char'), "'a'");
  assert.equal(javaTypeConverter('abc', 'String'), 'abc');
  assert.deepEqual(javaTypeConverter('new int[]{1, 2, 3}', 'Array'), [1, 2, 3]);
  assert.deepEqual(javaTypeConverter('new ArrayList<>(Arrays.asList("a", "b"))', 'ArrayList'), ['a', 'b']);
  assert.deepEqual(
    javaTypeConverter('new HashMap<String, String>() {{ put("key", "value"); }}', 'HashMap'),
    { key: 'value' },
  );
  assert.equal(javaTypeConverter('3f', 'float'), 3);
  assert.equal(javaTypeConverter('3e3F', 'float'), 3000);
  assert.equal(javaTypeConverter('3e-3F', 'float'), 0.003);
  assert.equal(javaTypeConverter('3.14e2', 'double'), 314);
  assert.equal(javaTypeConverter('3.14e-2', 'double'), 0.0314);
  assert.equal(javaTypeConverter('127', 'byte'), 127);
  assert.equal(javaTypeConverter('-128', 'byte'), -128);
  assert.equal(javaTypeConverter('32767', 'short'), 32767);
  assert.equal(javaTypeConverter('-32768', 'short'), -32768);
  assert.equal(javaTypeConverter('9223372036854775807L', 'long'), 9223372036854775807);
  assert.equal(javaTypeConverter('-9223372036854775808L', 'long'), -9223372036854775808);
  assert.equal(javaTypeConverter('123', 'any'), '123');
  assert.equal(javaTypeConverter('abc', 'any'), 'abc');

  assert.deepEqual(javaTypeConverter('new int[]{}', 'Array'), []);
  assert.deepEqual(javaTypeConverter('new ArrayList<>()', 'ArrayList'), []);
  assert.deepEqual(javaTypeConverter('new HashMap<>()', 'HashMap'), {});
  assert.deepEqual(javaTypeConverter('new Object[]{1, "abc", true}', 'Array'), [1, 'abc', true]);
  assert.deepEqual(javaTypeConverter('new Object[]{false, 2L, 2.5f, 3.25, "q"}', 'Array'), [false, 2, 2.5, 3.25, 'q']);
  assert.deepEqual(javaTypeConverter('new ArrayList<String>(Arrays.asList("a", "b"))', 'ArrayList', 'String'), ['a', 'b']);
  assert.deepEqual(
    javaTypeConverter('new ArrayList<>(Arrays.asList(1, "abc", true))', 'ArrayList'),
    [1, 'abc', true],
  );
  assert.deepEqual(
    javaTypeConverter(
      'new HashMap<String, Object>() {{ put("key1", 1); put("key2", "value"); put("key3", true); }}',
      'HashMap',
    ),
    { key1: 1, key2: 'value', key3: true },
  );

  assert.equal(javaTypeConverter('true', 'integer'), 'true');
  assert.equal(javaTypeConverter('abc', 'integer'), 'abc');
  assert.equal(javaTypeConverter('abc', 'long'), 'abc');
  assert.equal(javaTypeConverter('3.14', 'float'), '3.14');
  assert.equal(javaTypeConverter('3.14f', 'double'), '3.14f');
  assert.equal(javaTypeConverter('notabool', 'boolean'), 'notabool');
  assert.equal(javaTypeConverter('abc', 'char'), 'abc');

  assert.deepEqual(javaTypeConverter('new int[]{}', 'Array'), []);
  assert.deepEqual(javaTypeConverter('new int[] {}', 'Array'), []);
  assert.deepEqual(javaTypeConverter('new int[] { }', 'Array'), []);
  assert.deepEqual(javaTypeConverter('new int[]{1,2,3}', 'Array'), [1, 2, 3]);
  assert.deepEqual(javaTypeConverter('new int[] {1, 2, 3}', 'Array'), [1, 2, 3]);
  assert.deepEqual(javaTypeConverter('new int[] { 1, 2, 3 }', 'Array'), [1, 2, 3]);

  assert.deepEqual(javaTypeConverter('new HashMap<>()', 'HashMap'), {});
  assert.deepEqual(javaTypeConverter('new HashMap<>() {}', 'HashMap'), {});
  assert.deepEqual(javaTypeConverter('new HashMap<>() {{}}', 'HashMap'), {});
  assert.deepEqual(javaTypeConverter('new HashMap<>() {{ }}', 'HashMap'), {});
  assert.deepEqual(
    javaTypeConverter('new HashMap<String, String>() {{put("key", "value");}}', 'HashMap'),
    { key: 'value' },
  );
  assert.deepEqual(
    javaTypeConverter('new HashMap<String, String>() { { put("key", "value"); } }', 'HashMap'),
    { key: 'value' },
  );
  assert.deepEqual(
    javaTypeConverter('new HashMap<String, Object>() {{ put("key1", 123); put("key2", true); }}', 'HashMap'),
    { key1: 123, key2: true },
  );

  // Nested conversions used by the evaluator when a parameter declares items.
  assert.deepEqual(javaTypeConverter('new long[]{1L, 2L, 3L}', 'Array', 'long'), [1, 2, 3]);
  assert.deepEqual(javaTypeConverter('new long[]{1L, 2, 3L}', 'Array', 'long'), [1, '2', 3]);
  assert.deepEqual(javaTypeConverter('new long[]{1L, 2.0, 3L}', 'Array', 'long'), [1, '2.0', 3]);
  assert.deepEqual(javaTypeConverter('new ArrayList<Integer>(Arrays.asList(1, 2, 3))', 'ArrayList', 'integer'), [1, 2, 3]);
  assert.deepEqual(javaTypeConverter('new ArrayList<Float>() {{ add(1.0f); add(2.0f); add(3.0f); }}', 'ArrayList', 'float'), [1, 2, 3]);
  assert.deepEqual(javaTypeConverter('new ArrayList<Double>() {{ add(1.0); add(2.0); add(3.0); }}', 'ArrayList', 'double'), [1, 2, 3]);
  assert.deepEqual(javaTypeConverter('new ArrayList<Boolean>(Arrays.asList(true, false, true))', 'ArrayList', 'boolean'), [true, false, true]);
  assert.deepEqual(javaTypeConverter("new ArrayList<Character>() {{ add('a'); add('b'); add('c'); }}", 'ArrayList', 'char'), ['a', 'b', 'c']);
  assert.deepEqual(javaTypeConverter('new ArrayList<String>() {{ add("aasdasd"); add("basdasd"); add("casdasd"); }}', 'ArrayList', 'String'), ['aasdasd', 'basdasd', 'casdasd']);
  assert.deepEqual(javaTypeConverter('new ArrayList<String>() {{ add("aasdasd"); add("basdasd"); }}', 'ArrayList'), ['aasdasd', 'basdasd']);
  assert.equal(javaTypeConverter('plain text', 'Array'), 'plain text');
  assert.equal(javaTypeConverter('plain text', 'HashMap'), 'plain text');
  assert.equal(javaTypeConverter('plain text', 'ArrayList'), 'plain text');

  assert.throws(() => javaTypeConverter('abc', 'Set'), /Set conversion is not implemented/);
  assert.throws(() => javaTypeConverter('abc', 'Hashtable'), /Set conversion is not implemented/);
  assert.throws(() => javaTypeConverter('abc', 'Queue'), /Queue conversion is not implemented/);
  assert.throws(() => javaTypeConverter('abc', 'Stack'), /Stack conversion is not implemented/);
  assert.throws(() => javaTypeConverter('abc', 'Bogus'), /Unsupported type: Bogus/);
});

test('jsTypeConverter matches the upstream converter test vectors', () => {
  assert.equal(jsTypeConverter('true', 'Boolean'), true);
  assert.equal(jsTypeConverter('false', 'Boolean'), false);
  assert.equal(jsTypeConverter('123', 'integer'), 123);
  assert.equal(jsTypeConverter('3.14', 'float'), 3.14);
  assert.equal(jsTypeConverter('123n', 'Bigint'), 123);
  assert.equal(jsTypeConverter('abc', 'String'), 'abc');
  assert.equal(jsTypeConverter('"quoted"', 'String'), 'quoted');
  assert.equal(jsTypeConverter("'single'", 'String'), 'single');
  assert.equal(jsTypeConverter('123', 'any'), '123');
  assert.deepEqual(jsTypeConverter('[1, 2, 3]', 'array'), [1, 2, 3]);
  assert.deepEqual(jsTypeConverter('new Array(1, 2, 3)', 'array'), [1, 2, 3]);
  assert.deepEqual(jsTypeConverter("{'key': 'value'}", 'dict'), { key: 'value' });
  assert.deepEqual(jsTypeConverter("{'key': 123}", 'dict'), { key: 123 });
  assert.deepEqual(jsTypeConverter("{'key': true}", 'dict'), { key: true });
  assert.deepEqual(jsTypeConverter('[]', 'array'), []);
  assert.deepEqual(jsTypeConverter('new Array()', 'array'), []);
  assert.deepEqual(jsTypeConverter('{}', 'dict'), {});
  assert.deepEqual(jsTypeConverter("[1, 'two', true]", 'array'), [1, 'two', true]);
  assert.deepEqual(
    jsTypeConverter("{'key1': 123, 'key2': 'value', 'key3': false}", 'dict'),
    { key1: 123, key2: 'value', key3: false },
  );
  assert.equal(jsTypeConverter('-123', 'integer'), -123);
  assert.equal(jsTypeConverter('-3.14', 'float'), -3.14);

  // Invalid values default to string, matching the upstream function body.
  assert.equal(jsTypeConverter('123.45', 'integer'), '123.45');
  assert.equal(jsTypeConverter('3.14abc', 'float'), '3.14abc');
  assert.equal(jsTypeConverter('123', 'Bigint'), '123');
  assert.equal(jsTypeConverter('not_a_boolean', 'Boolean'), 'not_a_boolean');
  assert.throws(() => jsTypeConverter('123', 'InvalidType'), /Unsupported type: InvalidType/);

  assert.deepEqual(jsTypeConverter('[1, 2, 3]', 'array', 'integer'), [1, 2, 3]);
  assert.deepEqual(jsTypeConverter('new Array(4, 5, 6)', 'array', 'integer'), [4, 5, 6]);
  assert.deepEqual(jsTypeConverter('[1.1, 2.2, 3.3]', 'array', 'float'), [1.1, 2.2, 3.3]);
  assert.deepEqual(jsTypeConverter('[1n, 2n, 3n]', 'array', 'Bigint'), [1, 2, 3]);
  assert.deepEqual(jsTypeConverter('[true, false, true]', 'array', 'Boolean'), [true, false, true]);
  assert.deepEqual(jsTypeConverter('["hello", "world", "!"]', 'array', 'String'), ['hello', 'world', '!']);
  assert.deepEqual(jsTypeConverter('new Array("foo", "bar", "baz")', 'array', 'String'), ['foo', 'bar', 'baz']);
  assert.deepEqual(jsTypeConverter('new Array(3.14, "pi", false)', 'array'), [3.14, 'pi', false]);
  assert.deepEqual(
    jsTypeConverter(' [ [ 1, 2 ], [ 3,   4], [5, 6]]', 'array', 'array'),
    [[1, 2], [3, 4], [5, 6]],
  );
  assert.deepEqual(
    jsTypeConverter('new Array([1, 2], [3, 4], [5, 6])', 'array', 'array'),
    [[1, 2], [3, 4], [5, 6]],
  );
  assert.deepEqual(
    jsTypeConverter('[{"key1": 1}, {"key2": 2}, {"key3": 3}]', 'array', 'dict'),
    [{ key1: 1 }, { key2: 2 }, { key3: 3 }],
  );
  assert.deepEqual(
    jsTypeConverter(
      '{"initialState": initialStateObject, "reducers": reducersMap, "middlewares": ["loggerMiddleware"], "enhancers": ["applyMiddleware", "myMiddleWare"]}',
      'dict',
    ),
    {
      initialState: 'initialStateObject',
      reducers: 'reducersMap',
      middlewares: ['loggerMiddleware'],
      enhancers: ['applyMiddleware', 'myMiddleWare'],
    },
  );
  assert.equal(jsTypeConverter('not an array', 'array'), 'not an array');
  assert.equal(jsTypeConverter('not a dict', 'dict'), 'not a dict');
});

test('jsTypeConverter scans two-dimensional arrays linearly', () => {
  assert.deepEqual(
    jsTypeConverter(' [ [ 1, 2 ], [ 3,   4], [5, 6]]', 'array', 'array'),
    [[1, 2], [3, 4], [5, 6]],
  );
  assert.deepEqual(
    jsTypeConverter('new  Array([1], [2, 3])', 'array', 'array'),
    [[1], [2, 3]],
  );
  // Malformed shapes fall through to the one-dimensional path or stay strings.
  assert.equal(jsTypeConverter('[[1, 2', 'array'), '[[1, 2');
  assert.equal(jsTypeConverter('[["a\nb"]]', 'array'), '[["a\nb"]]');
  assert.deepEqual(jsTypeConverter('[[1] x]', 'array'), ['[1']);
  assert.deepEqual(jsTypeConverter('[[1], 2]', 'array'), ['[1']);
  // A hostile near-match with thousands of inner elements stays one pass and
  // falls through to the one-dimensional prefix match.
  const hostile = `[${'[1], '.repeat(5000)}x`;
  assert.deepEqual(jsTypeConverter(hostile, 'array'), ['[1']);
});

test('BFCL_CATEGORIES carries the language single-turn categories', () => {
  assert.deepEqual(BFCL_CATEGORIES, [
    'simple_python', 'simple_java', 'simple_javascript', 'multiple', 'parallel', 'parallel_multiple', 'irrelevance',
    'live_simple', 'live_multiple', 'live_parallel', 'live_parallel_multiple', 'live_relevance', 'live_irrelevance',
  ]);
});

test('simple_java conversions feed the type and value checkers', () => {
  const description = javaFn({
    name: { type: 'String' },
    count: { type: 'integer' },
    ratio: { type: 'double' },
    flag: { type: 'boolean' },
    tags: { type: 'Array', items: { type: 'String' } },
    meta: { type: 'HashMap' },
    note: { type: 'any' },
  }, ['name', 'count', 'flag', 'tags']);
  const answer = {
    'Tool_run': {
      name: ['alpha'],
      count: [3],
      ratio: [1.5],
      flag: [true],
      tags: [['"a"', '"b"']],
      meta: [{ k: ['v'] }],
      note: ['n'],
    },
  };
  const good = {
    name: 'alpha', count: '3', ratio: '1.5', flag: 'true',
    tags: 'new String[]{"a", "b"}', meta: 'new HashMap<String, String>() {{ put("k", "v"); }}', note: 'n',
  };
  const run = (args: unknown) => evaluateBfclResponse({
    category: 'simple_java', functions: [description], calls: [call('Tool_run', args)], answers: [answer],
  });
  assert.equal(run(good).valid, true);
  // An unconverted value type is a java type error, including for nested items.
  assert.equal(run({ ...good, count: 3 }).errorType, 'type_error:java');
  assert.equal(run({ ...good, tags: { a: 1 } }).errorType, 'type_error:java');
  // A string that fails its conversion stays a string and fails the type check.
  assert.equal(run({ ...good, count: 'three' }).errorType, 'type_error:simple');
  // Upstream `parse_array` keeps quotes around nested String items, while
  // `parse_arraylist` strips them; both quirks are preserved.
  assert.equal(run({ ...good, tags: 'new String[]{"a", "b"}' }).valid, true);
  assert.equal(run({ ...good, tags: 'new ArrayList<String>(Arrays.asList("a", "b"))' }).valid, false);
  // A mistyped Java declaration fails closed with a named type error.
  const odd = javaFn({ value: { type: 'Queue' } }, ['value']);
  assert.equal(evaluateBfclResponse({
    category: 'simple_java', functions: [odd], calls: [call('Tool_run', { value: 'x' })],
    answers: [{ Tool_run: { value: ['x'] } }],
  }).errorType, 'type_error:java');
});

test('simple_javascript conversions feed the type and value checkers', () => {
  const description = jsFn({
    label: { type: 'String' },
    total: { type: 'integer' },
    ratio: { type: 'float' },
    on: { type: 'Boolean' },
    items: { type: 'array', items: { type: 'integer' } },
    config: { type: 'dict' },
    extra: { type: 'any' },
  }, ['label', 'total', 'on', 'items']);
  const answer = {
    runTool: {
      label: ['alpha'],
      total: [3],
      ratio: [1.5],
      on: [true],
      items: [[1, 2]],
      config: [{ k: ['v'] }],
      extra: ['x'],
    },
  };
  const good = {
    label: '"alpha"', total: '3', ratio: '1.5', on: 'true',
    items: '[1, 2]', config: "{'k': 'v'}", extra: 'x',
  };
  const run = (args: unknown) => evaluateBfclResponse({
    category: 'simple_javascript', functions: [description], calls: [call('runTool', args)], answers: [answer],
  });
  assert.equal(run(good).valid, true);
  assert.equal(run({ ...good, total: 3 }).errorType, 'type_error:js');
  assert.equal(run({ ...good, items: [1, 2] }).errorType, 'type_error:js');
  assert.equal(run({ ...good, total: '3.5' }).errorType, 'type_error:simple');
  assert.equal(run({ ...good, items: '[1]' }).valid, false);
  assert.equal(run({ ...good, items: 'new Array(1, 2)' }).valid, true);
});
