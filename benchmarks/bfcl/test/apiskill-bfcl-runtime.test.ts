import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PyFloat, PyRaw, pyFloat, num, pyFloatRepr, pyStringRepr, pyRepr, pyJsonDumps,
  resultString, parsePyJson, parsePyJsonLines, PyRandom, pyAdd, pySub, pyMul, pyDiv,
  pyRound, copyPyValue, mpmathInternals,
} from '../dist/index.js';

test('PyFloat, PyRaw, num and pyFloat box Python number and raw-result types', () => {
  const boxed = pyFloat(1.5);
  assert.equal(boxed.value, 1.5);
  assert.equal(boxed.valueOf(), 1.5);
  assert.equal(num(boxed), 1.5);
  assert.equal(num('2.5'), 2.5);
  assert.equal(num(3), 3);
  assert.equal(new PyRaw('abc').text, 'abc');
  assert.equal(new PyRaw(12).text, '12');
});

test('pyFloatRepr matches CPython float repr across thresholds and specials', () => {
  const cases = [
    [Number.NaN, 'nan'], [Infinity, 'inf'], [-Infinity, '-inf'],
    [0, '0.0'], [-0, '-0.0'], [1.5, '1.5'], [15.25, '15.25'],
    [1e-5, '1e-05'], [1e-4, '0.0001'], [1e15, '1000000000000000.0'],
    [1e16, '1e+16'], [1.5e16, '1.5e+16'], [-1.5e16, '-1.5e+16'],
    [1e100, '1e+100'], [-1e-7, '-1e-07'], [123456789.5, '123456789.5'],
    [100.0, '100.0'], [1e-10, '1e-10'],
  ];
  for (const [input, expected] of cases) assert.equal(pyFloatRepr(input), expected, String(input));
});

test('pyStringRepr and pyRepr cover Python repr quoting and escapes', () => {
  assert.equal(pyStringRepr("it's"), '"it\'s"');
  assert.equal(pyStringRepr('a"b\'c'), '\'a"b\\\'c\'');
  assert.equal(pyStringRepr('a\\b\n\r\t\x00\x7f'), "'a\\\\b\\n\\r\\t\\x00\\x7f'");
  assert.equal(pyStringRepr('café'), "'café'");
  assert.equal(pyRepr(new PyRaw("{'x': 1}")), "{'x': 1}");
  assert.equal(pyRepr(new PyFloat(2.0)), '2.0');
  assert.equal(pyRepr('hi'), "'hi'");
  assert.equal(pyRepr(true), 'True');
  assert.equal(pyRepr(false), 'False');
  assert.equal(pyRepr(Number.NaN), 'nan');
  assert.equal(pyRepr(Infinity), 'inf');
  assert.equal(pyRepr(-Infinity), '-inf');
  assert.equal(pyRepr(5), '5');
  assert.equal(pyRepr(2.5), '2.5');
  assert.equal(pyRepr(null), 'None');
  assert.equal(pyRepr(undefined), 'None');
  assert.equal(pyRepr([1, 'a', new PyFloat(1.0)]), "[1, 'a', 1.0]");
  assert.equal(pyRepr(new Set([1, 2])), '{1, 2}');
  assert.equal(pyRepr(new Map<unknown, unknown>([[1, 'a'], ['k', [true]]])), "{1: 'a', 'k': [True]}");
  assert.equal(pyRepr({ a: 1, __ellipsis: true, keep: 2 }), 'Ellipsis');
  assert.equal(pyRepr({ a: 1, b: 'x' }), "{'a': 1, 'b': 'x'}");
  assert.equal(pyRepr(10n), '10');
});

test('pyJsonDumps matches Python json.dumps ensure_ascii layout', () => {
  assert.equal(pyJsonDumps(new PyRaw('raw')), 'raw');
  assert.equal(pyJsonDumps(new PyFloat(1.5)), '1.5');
  assert.equal(pyJsonDumps(new PyFloat(2.0)), '2.0');
  assert.equal(pyJsonDumps(new PyFloat(Number.NaN)), 'NaN');
  assert.equal(pyJsonDumps(new PyFloat(Infinity)), 'Infinity');
  assert.equal(pyJsonDumps(new PyFloat(-Infinity)), '-Infinity');
  assert.equal(pyJsonDumps('a"b\\c\n\r\t\b\f\x01é😀'), '"a\\"b\\\\c\\n\\r\\t\\b\\f\\u0001\\u00e9\\ud83d\\ude00"');
  assert.equal(pyJsonDumps(true), 'true');
  assert.equal(pyJsonDumps(false), 'false');
  assert.equal(pyJsonDumps(Number.NaN), 'NaN');
  assert.equal(pyJsonDumps(7), '7');
  assert.equal(pyJsonDumps(1.25), '1.25');
  assert.equal(pyJsonDumps(null), 'null');
  assert.equal(pyJsonDumps(undefined), 'null');
  assert.equal(pyJsonDumps([1, 'a', new PyFloat(1.0)]), '[1, "a", 1.0]');
  assert.throws(() => pyJsonDumps(new Set([1])), /set is not JSON serializable/);
  const map = new Map<unknown, unknown>([
    ['s', 1], [2, 'int'], [2.5, 'float'], [true, 'bool'], [null, 'none'],
  ]);
  assert.equal(pyJsonDumps(map),
    '{"s": 1, "2": "int", "2.5": "float", "true": "bool", "null": "none"}');
  assert.throws(() => pyJsonDumps(new Map([[Symbol('k'), 1]])), /keys must be/);
  assert.equal(pyJsonDumps({ a: 1, b: [true, null], c: 'x' }), '{"a": 1, "b": [true, null], "c": "x"}');
  assert.throws(() => pyJsonDumps({ __ellipsis: true }), /ellipsis is not JSON serializable/);
  assert.throws(() => pyJsonDumps(() => 1), /is not JSON serializable/);
});

test('resultString converts executor return values like upstream execute_multi_turn_func_call', () => {
  assert.equal(resultString('plain'), 'plain');
  assert.equal(resultString(new PyRaw('raw')), 'raw');
  assert.equal(resultString(new PyFloat(3.0)), '3.0');
  assert.equal(resultString([1, 2]), '[1, 2]');
  assert.equal(resultString(null), 'None');
  assert.equal(resultString(undefined), 'None');
  assert.equal(resultString(4), '4');
  assert.equal(resultString(true), 'True');
  assert.equal(resultString({ a: 1, b: new PyFloat(2.0) }), '{"a": 1, "b": 2.0}');
  assert.equal(resultString({ a: new Set([1]) }), "{'a': {1}}");
});

test('parsePyJson preserves Python int/float typing, booleans, null and escapes', () => {
  assert.deepEqual(parsePyJson(' {"a": 1, "b": 2.5, "c": [true, false, null], "d": {"e": "x\\u00e9\\n\\t\\r\\b\\f\\q\\""}} '),
    { a: 1, b: new PyFloat(2.5), c: [true, false, null], d: { e: 'xé\n\t\r\b\fq"' } });
  const empty = parsePyJson('{"a": [], "b": {}, "c": -12e2}') as {
    a: unknown[];
    b: Record<string, unknown>;
    c: PyFloat;
  };
  assert.deepEqual(empty.a, []);
  assert.deepEqual(empty.b, {});
  assert.equal(empty.c.value, -1200);
  assert.equal(parsePyJson('0'), 0);
  assert.equal((parsePyJson('-3.25') as PyFloat).value, -3.25);
  assert.equal(parsePyJson('"abc"'), 'abc');
  assert.equal(parsePyJson('"\\/"'), '/');
  assert.throws(() => parsePyJson('"unterminated'), /unterminated JSON string/);
  assert.throws(() => parsePyJson('[1 2]'), /invalid JSON array/);
  assert.throws(() => parsePyJson('{1: 2}'), /invalid JSON object key/);
  assert.throws(() => parsePyJson('{"a" 2}'), /invalid JSON object/);
  assert.throws(() => parsePyJson('{"a": 2 3}'), /invalid JSON object/);
  assert.throws(() => parsePyJson('nope'), /invalid JSON token/);
  assert.throws(() => parsePyJson('1 2'), /trailing content/);
});

test('parsePyJsonLines skips blank lines and parses one value per line', () => {
  assert.deepEqual(parsePyJsonLines('{"a": 1}\n\n  2\n"x"\n'), [{ a: 1 }, 2, 'x']);
  assert.deepEqual(parsePyJsonLines(''), []);
});

test('PyRandom reproduces CPython MT19937 seeding and sampling sequences', () => {
  const r0 = new PyRandom(0);
  assert.equal(r0.getrandbits(32), 3626764237);
  assert.equal(r0.getrandbits(32), 1654615998);
  assert.equal(r0.getrandbits(32), 3255389356);
  assert.equal(r0.random(), 0.890243920837131);
  assert.equal(r0.randint(100000000000, 999999999999), 383641720628);
  assert.equal(r0.uniform(0, 1), 0.9654648863619172);
  assert.equal(r0.getrandbits(40), 444468675045n);
  assert.equal(r0.getrandbits(40), 862937245619n);
  assert.equal(r0.getrandbits(64), 5595132141482622304n);
  assert.equal(r0.getrandbits(64), 8791662011684601223n);

  const neg = new PyRandom(-42);
  assert.equal(neg.getrandbits(32), 2746317213);
  assert.equal(neg.randint(100000000000, 999999999999), 126247967103);
  const wide = new PyRandom(4294967303);
  assert.equal(wide.getrandbits(32), 968553300);
  assert.equal(wide.getrandbits(64), 6615020362419156481n);
  const big = new PyRandom(141053);
  assert.equal(big.getrandbits(32), 4005903735);
  assert.equal(big.getrandbits(40), 906859363567n);
  assert.equal(big.random(), 0.26413494624885514);
  const seeded = new PyRandom();
  assert.equal(seeded.seed(1053520), seeded);
  assert.equal(seeded.randint(0, 4), 4);
  assert.equal(seeded.randint(0, 4), 0);
  assert.equal(seeded.randint(0, 4), 3);
  assert.equal(seeded.getrandbits(1), 1);
  assert.equal(seeded.getrandbits(8), 163);
  const defaultSeed = new PyRandom();
  assert.equal(defaultSeed.getrandbits(32), 3626764237);
  assert.equal(new PyRandom('1053520').getrandbits(32), new PyRandom(1053520).getrandbits(32));
  assert.equal(new PyRandom(1053520n).getrandbits(32), new PyRandom(1053520).getrandbits(32));
  assert.equal(new PyRandom(true).getrandbits(32), new PyRandom(1).getrandbits(32));
  assert.equal(new PyRandom(null).getrandbits(32), new PyRandom(0).getrandbits(32));
});

test('pyAdd, pySub, pyMul, pyDiv and pyRound preserve Python numeric result typing', () => {
  assert.equal(pyAdd(1, 2), 3);
  assert.equal((pyAdd(new PyFloat(1.0), 2) as PyFloat).value, 3);
  assert.equal((pyAdd(1, 2.5) as PyFloat).value, 3.5);
  assert.equal(pySub(5, 2), 3);
  assert.equal((pySub(new PyFloat(5.0), 2) as PyFloat).value, 3);
  assert.equal(pyMul(3, 4), 12);
  assert.equal((pyMul(3, 0.5) as PyFloat).value, 1.5);
  assert.equal(pyDiv(7, 2).value, 3.5);
  assert.equal(pyDiv(new PyFloat(6), 2).value, 3);
  const roundCases = [
    [2.5, 0, 2], [3.5, 0, 4], [-2.5, 0, -2], [1234.5678, 2, 1234.57],
    [22000.0, 2, 22000], [125, -1, 120], [135, -1, 140], [new PyFloat(1.005), 2, 1],
  ];
  for (const [value, decimals, expected] of roundCases) {
    const got = pyRound(value, decimals);
    assert.equal(got instanceof PyFloat ? got.value : got, expected);
    if (value instanceof PyFloat || !Number.isInteger(value)) assert.ok(got instanceof PyFloat);
  }
  assert.equal(pyRound(7), 7);
  assert.ok(Number.isInteger(pyRound(7)));
  assert.ok(pyRound(new PyFloat(3.0)) instanceof PyFloat);
  assert.equal((pyRound(new PyFloat(3.0)) as PyFloat).value, 3);
  assert.equal((pyRound(2.675, 2) as PyFloat).value, 2.67);
  assert.equal((pyRound(1.005, 2) as PyFloat).value, 1);
  assert.equal((pyRound(2.5, -1) as PyFloat).value, 0);
  assert.equal(pyRound(15, -1), 20);
  assert.equal(pyRound(25, -1), 20);
  assert.equal(pyRound(-125, -1), -120);
  assert.ok(Object.is((pyRound(-0.4, 0) as PyFloat).value, -0));
  assert.ok(Object.is((pyRound(-0.0, 0) as PyFloat).value, -0));
  assert.ok(Object.is((pyRound(0.5, 0) as PyFloat).value, 0));
  assert.equal((pyRound(new PyFloat(Infinity), 2) as PyFloat).value, Infinity);
  assert.ok(Number.isNaN((pyRound(new PyFloat(Number.NaN), 2) as PyFloat).value));
});

test('copyPyValue deep-copies every Python value domain type', () => {
  const source = {
    f: new PyFloat(1.5),
    raw: new PyRaw('r'),
    arr: [1, new PyFloat(2.0)],
    map: new Map<unknown, unknown>([[1, new PyFloat(3.0)], ['x', { y: [2] }]]),
    set: new Set([1, 2]),
    s: 'str',
    n: 5,
    b: true,
    z: null,
  };
  const copy = copyPyValue(source) as {
    f: PyFloat;
    raw: PyRaw;
    arr: Array<number | PyFloat>;
    map: Map<unknown, unknown>;
    set: Set<number>;
    s: string;
    n: number;
    b: boolean;
    z: null;
  };
  assert.notEqual(copy, source);
  assert.notEqual(copy.f, source.f);
  assert.equal(copy.f.value, 1.5);
  assert.notEqual(copy.raw, source.raw);
  assert.equal(copy.raw.text, 'r');
  assert.notEqual(copy.arr, source.arr);
  assert.notEqual(copy.arr[1], source.arr[1]);
  assert.notEqual(copy.map, source.map);
  assert.notEqual(copy.map.get('x'), source.map.get('x'));
  assert.notEqual((copy.map.get('x') as { y: unknown }).y,
    (source.map.get('x') as { y: unknown }).y);
  assert.notEqual(copy.set, source.set);
  assert.equal(copy.s, 'str');
  assert.equal(copy.n, 5);
  assert.equal(copy.b, true);
  assert.equal(copy.z, null);
  assert.equal(copyPyValue(7), 7);
});

test('mpmath internals are exposed for differential verification', () => {
  const names: Array<keyof typeof mpmathInternals> =
    ['fromFloat', 'mpfLog', 'mpfDiv', 'ln2Fixed', 'logTaylorCached', 'toStr'];
  for (const name of names) assert.equal(typeof mpmathInternals[name], 'function', name);
});

test('pyJsonDumps and pyRound cover special floats, boolean keys and large exponents', () => {
  assert.equal(pyJsonDumps(Infinity), 'Infinity');
  assert.equal(pyJsonDumps(-Infinity), '-Infinity');
  assert.equal(pyJsonDumps(new Map([[false, 'no'], [true, 'yes']])), '{"false": "no", "true": "yes"}');
  const big = pyRound(new PyFloat(2 ** 60), 0);
  assert.ok(big instanceof PyFloat);
  assert.equal(big.value, 2 ** 60);
  assert.equal((pyRound(new PyFloat(1e20), 2) as PyFloat).value, 1e20);
});
