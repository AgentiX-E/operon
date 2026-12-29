// Python-semantics runtime helpers for the BFCL v4 multi-turn evaluator.
//
// The upstream multi-turn checker executes Python call strings against eight
// stateful API classes and compares the stringified return values plus the
// public attribute state of both worlds. Reproducing that decision procedure
// in JavaScript needs four pieces of Python behaviour:
//
//   * float `repr()`: shortest round-trip digits, Python exponent thresholds
//     (`< -4` or `>= 16`) and an always-present `.0` for integral floats;
//   * `str()` / `json.dumps()` of return values, including the upstream
//     `ensure_ascii` JSON layout (`", "` / `": "` separators);
//   * `json.loads` number typing: a JSON token with `.`/`e` is a float, an
//     integer token is an int, and Python equality treats `1 == 1.0` while
//     their string forms differ (`1` vs `1.0`) — `PyFloat` keeps that tag;
//   * `random.Random(seed)`: CPython's MT19937 `init_by_array` seeding,
//     `getrandbits`, `_randbelow`, `random`, `randint` and `uniform`, because
//     scenario APIs derive ids and temperatures from fixed seeds.
//
// Values are plain JSON types, with `PyFloat` boxes for Python floats and
// `PyRaw` for pre-rendered result strings.

import { inputError, isObject } from './support.js';

const MASK32 = 0xffffffffn;

/** A Python `float` box so `15.0` and `15` stay distinguishable in output. */
export class PyFloat {
  value: number;

  constructor(value: unknown) {
    this.value = Number(value);
  }

  valueOf(): number {
    return this.value;
  }
}

/** A pre-rendered execution result string (used for non-JSON values). */
export class PyRaw {
  text: string;

  constructor(text: unknown) {
    this.text = String(text);
  }
}

export const pyFloat = (value: unknown): PyFloat => new PyFloat(value);

/** Unwrap a number or `PyFloat` to a JS number. */
export function num(value: unknown): number {
  return value instanceof PyFloat ? value.value : Number(value);
}

/** Python `float.__repr__` for a finite or special IEEE double. */
export function pyFloatRepr(input: unknown): string {
  const value = Number(input);
  if (Number.isNaN(value)) return 'nan';
  if (value === Infinity) return 'inf';
  if (value === -Infinity) return '-inf';
  if (value === 0) return Object.is(value, -0) ? '-0.0' : '0.0';
  const sign = value < 0 ? '-' : '';
  const exponentText = Math.abs(value).toExponential();
  const [mantissa = '', expText = ''] = exponentText.split('e');
  const exponent = Number(expText);
  const digits = mantissa.replace('.', '');
  if (exponent < -4 || exponent >= 16) {
    const body = digits.length > 1 ? `${digits.charAt(0)}.${digits.slice(1)}` : digits.charAt(0);
    const expSign = exponent < 0 ? '-' : '+';
    const expAbs = String(Math.abs(exponent)).padStart(2, '0');
    return `${sign}${body}e${expSign}${expAbs}`;
  }
  if (exponent >= 0) {
    const intLength = exponent + 1;
    if (digits.length <= intLength) {
      return `${sign}${digits}${'0'.repeat(intLength - digits.length)}.0`;
    }
    return `${sign}${digits.slice(0, intLength)}.${digits.slice(intLength)}`;
  }
  return `${sign}0.${'0'.repeat(-exponent - 1)}${digits}`;
}

const isPySpecial = (value: number): number | null => ((value === Infinity || value === -Infinity) ? value : null);

/** Python `repr()` of a string (single quotes unless the text holds one). */
export function pyStringRepr(text: unknown): string {
  const source = String(text);
  const quote = source.includes("'") && !source.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of source) {
    const code = ch.codePointAt(0)!;
    if (ch === '\\') out += '\\\\';
    else if (ch === quote) out += `\\${quote}`;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`;
    else out += ch;
  }
  return out + quote;
}

/** Python `str()` for the JSON value domain plus `PyFloat` / `PyRaw` / Set. */
export function pyRepr(value: unknown): string {
  if (value instanceof PyRaw) return value.text;
  if (value instanceof PyFloat) return pyFloatRepr(value.value);
  if (typeof value === 'string') return pyStringRepr(value);
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'nan';
    if (isPySpecial(value) !== null) return value > 0 ? 'inf' : '-inf';
    return Number.isInteger(value) ? String(value) : pyFloatRepr(value);
  }
  if (value === null || value === undefined) return 'None';
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`;
  if (value instanceof Set) return `{${[...value].map(pyRepr).join(', ')}}`;
  if (value instanceof Map) {
    const entries = [...value].map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`);
    return `{${entries.join(', ')}}`;
  }
  if (isObject(value)) {
    if (value.__ellipsis === true) return 'Ellipsis';
    const parts = Object.entries(value).map(([key, item]) => (
      `${pyStringRepr(key)}: ${pyRepr(item)}`
    ));
    return `{${parts.join(', ')}}`;
  }
  return String(value);
}

/** Python `str()` for the BFCL value domain (strings stay unquoted). */
export function pyStr(value: unknown): string {
  if (typeof value === 'string') return value;
  return pyRepr(value);
}

function jsonQuote(text: unknown): string {
  let out = '"';
  for (const ch of String(text)) {
    const code = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (code < 0x20 || code > 0x7e) {
      if (code > 0xffff) {
        const offset = code - 0x10000;
        out += `\\u${(0xd800 + (offset >> 10)).toString(16).padStart(4, '0')}`;
        out += `\\u${(0xdc00 + (offset & 0x3ff)).toString(16).padStart(4, '0')}`;
      } else {
        out += `\\u${code.toString(16).padStart(4, '0')}`;
      }
    } else out += ch;
  }
  return `${out}"`;
}

/** Python `json.dumps(value)` with default `ensure_ascii=True` formatting. */
export function pyJsonDumps(value: unknown): string {
  if (value instanceof PyRaw) return value.text;
  if (value instanceof PyFloat) {
    const x = value.value;
    if (Number.isNaN(x)) return 'NaN';
    if (x === Infinity) return 'Infinity';
    if (x === -Infinity) return '-Infinity';
    return pyFloatRepr(x);
  }
  if (typeof value === 'string') return jsonQuote(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN';
    if (value === Infinity) return 'Infinity';
    if (value === -Infinity) return '-Infinity';
    if (Number.isInteger(value)) return String(value);
    return pyFloatRepr(value);
  }
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map(pyJsonDumps).join(', ')}]`;
  if (value instanceof Set) throw new TypeError('Object of type set is not JSON serializable');
  if (value instanceof Map) {
    const parts = [...value].map(([key, item]) => {
      let name: string;
      if (typeof key === 'string') name = key;
      else if (typeof key === 'number') name = Number.isInteger(key) ? String(key) : pyFloatRepr(key);
      else if (typeof key === 'boolean') name = key ? 'true' : 'false';
      else if (key === null) name = 'null';
      else throw new TypeError(`keys must be str, int, float, bool or None, not ${typeof key}`);
      return `${jsonQuote(name)}: ${pyJsonDumps(item)}`;
    });
    return `{${parts.join(', ')}}`;
  }
  if (isObject(value)) {
    if (value.__ellipsis === true) {
      throw new TypeError('Object of type ellipsis is not JSON serializable');
    }
    const parts = Object.entries(value).map(([key, item]) => `${jsonQuote(key)}: ${pyJsonDumps(item)}`);
    return `{${parts.join(', ')}}`;
  }
  throw new TypeError(`Object of type ${typeof value} is not JSON serializable`);
}

/** Upstream `execute_multi_turn_func_call` conversion of one return value. */
export function resultString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof PyRaw) return value.text;
  if (value instanceof PyFloat) return pyFloatRepr(value.value);
  if (Array.isArray(value) || value === null || typeof value !== 'object') return pyRepr(value);
  try {
    return pyJsonDumps(value);
  } catch {
    return pyRepr(value);
  }
}

// ── Python JSON typing (`json.loads` keeps int and float apart) ────────────

function decodeString(source: string, start: number): { value: string; next: number } {
  let at = start + 1;
  let out = '';
  while (at < source.length) {
    const ch = source.charAt(at);
    if (ch === '"') return { value: out, next: at + 1 };
    if (ch !== '\\') {
      out += ch;
      at += 1;
      continue;
    }
    at += 1;
    const esc = source.charAt(at);
    if (esc === 'u') {
      const code = Number.parseInt(source.slice(at + 1, at + 5), 16);
      out += String.fromCharCode(code);
      at += 5;
    } else if (esc === 'n') { out += '\n'; at += 1; } else if (esc === 't') { out += '\t'; at += 1; } else if (esc === 'r') { out += '\r'; at += 1; } else if (esc === 'b') { out += '\b'; at += 1; } else if (esc === 'f') { out += '\f'; at += 1; } else { out += esc; at += 1; }
  }
  throw inputError('unterminated JSON string in parsePyJson');
}

/**
 * Parse JSON keeping Python number types: integer tokens become JS integers,
 * tokens with a fraction or exponent become `PyFloat`. Accepts any JSON text
 * (not a strict single-line JSONL reader; `parsePyJsonLines` handles lines).
 */
export function parsePyJson(text: unknown): unknown {
  const source = String(text);
  let at = 0;
  const skip = (): void => {
    while (at < source.length && /\s/.test(source.charAt(at))) at += 1;
  };
  const parseValue = (): unknown => {
    skip();
    const ch = source.charAt(at);
    if (ch === '"') {
      const { value, next } = decodeString(source, at);
      at = next;
      return value;
    }
    if (ch === '[') {
      at += 1;
      const list: unknown[] = [];
      skip();
      if (source.charAt(at) === ']') { at += 1; return list; }
      for (;;) {
        list.push(parseValue());
        skip();
        if (source.charAt(at) === ',') { at += 1; continue; }
        if (source.charAt(at) === ']') { at += 1; return list; }
        throw inputError('invalid JSON array in parsePyJson');
      }
    }
    if (ch === '{') {
      at += 1;
      const object: Record<string, unknown> = {};
      skip();
      if (source.charAt(at) === '}') { at += 1; return object; }
      for (;;) {
        skip();
        if (source.charAt(at) !== '"') throw inputError('invalid JSON object key in parsePyJson');
        const key = decodeString(source, at);
        at = key.next;
        skip();
        if (source.charAt(at) !== ':') throw inputError('invalid JSON object in parsePyJson');
        at += 1;
        object[key.value] = parseValue();
        skip();
        if (source.charAt(at) === ',') { at += 1; continue; }
        if (source.charAt(at) === '}') { at += 1; return object; }
        throw inputError('invalid JSON object in parsePyJson');
      }
    }
    if (source.startsWith('true', at)) { at += 4; return true; }
    if (source.startsWith('false', at)) { at += 5; return false; }
    if (source.startsWith('null', at)) { at += 4; return null; }
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(source.slice(at));
    if (match === null) throw inputError(`invalid JSON token in parsePyJson at offset ${at}`);
    const token = match[0]!;
    at += token.length;
    if (/[.eE]/.test(token)) return new PyFloat(Number(token));
    return Number(token);
  };
  const value = parseValue();
  skip();
  if (at !== source.length) throw inputError('trailing content in parsePyJson');
  return value;
}

/** Parse JSON Lines (one value per non-empty line). */
export function parsePyJsonLines(text: unknown): unknown[] {
  return String(text).split('\n').filter((line) => line.trim() !== '').map(parsePyJson);
}

// ── CPython `random.Random` (MT19937) ──────────────────────────────────────

const MT_N = 624;
const MT_M = 397;

function temper(mt: Uint32Array, index: number): number {
  let y = mt[index]!;
  y ^= y >>> 11;
  y ^= (y << 7) & 0x9d2c5680;
  y ^= (y << 15) & 0xefc60000;
  y ^= y >>> 18;
  return y >>> 0;
}

/** CPython-compatible `random.Random` for integer seeds. */
export class PyRandom {
  mt: Uint32Array;
  index: number;

  constructor(seed: unknown = 0) {
    this.mt = new Uint32Array(MT_N);
    this.index = MT_N;
    this.seed(seed);
  }

  initGenrand(seedValue: number): void {
    const mt = this.mt;
    mt[0] = seedValue >>> 0;
    for (let at = 1; at < MT_N; at += 1) {
      const prev = mt[at - 1]!;
      mt[at] = (Math.imul(1812433253, prev ^ (prev >>> 30)) + at) >>> 0;
    }
    this.index = MT_N;
  }

  initByArray(key: number[]): void {
    const mt = this.mt;
    this.initGenrand(19650218);
    let i = 1;
    let j = 0;
    let k = Math.max(MT_N, key.length);
    for (; k > 0; k -= 1) {
      const prev = mt[i - 1]!;
      mt[i] = (((mt[i]! ^ Math.imul(prev ^ (prev >>> 30), 1664525)) >>> 0) + key[j]! + j) >>> 0;
      i += 1;
      j += 1;
      if (i >= MT_N) {
        mt[0] = mt[MT_N - 1]!;
        i = 1;
      }
      if (j >= key.length) j = 0;
    }
    for (k = MT_N - 1; k > 0; k -= 1) {
      const prev = mt[i - 1]!;
      mt[i] = (((mt[i]! ^ Math.imul(prev ^ (prev >>> 30), 1566083941)) >>> 0) - i) >>> 0;
      i += 1;
      if (i >= MT_N) {
        mt[0] = mt[MT_N - 1]!;
        i = 1;
      }
    }
    mt[0] = 0x80000000;
  }

  seed(value: unknown): this {
    const numeric: string | number | bigint | boolean =
      typeof value === 'string' || typeof value === 'number'
        || typeof value === 'bigint' || typeof value === 'boolean'
        ? value
        : Number(value);
    let big = BigInt(numeric);
    if (big < 0n) big = -big;
    const key: number[] = [];
    if (big === 0n) key.push(0);
    while (big > 0n) {
      key.push(Number(big & MASK32));
      big >>= 32n;
    }
    this.initByArray(key);
    return this;
  }

  /** One tempered 32-bit output; twists the state when the pool is spent. */
  nextUint32(): number {
    const mt = this.mt;
    if (this.index >= MT_N) {
      for (let k = 0; k < MT_N; k += 1) {
        const y = (mt[k]! & 0x80000000) | (mt[(k + 1) % MT_N]! & 0x7fffffff);
        const mag = mt[(k + MT_M) % MT_N]! ^ (y >>> 1);
        mt[k] = (y & 1) === 0 ? mag : (mag ^ 0x9908b0df) >>> 0;
      }
      this.index = 0;
    }
    const value = temper(mt, this.index);
    this.index += 1;
    return value;
  }

  getrandbits(bits: number): number | bigint {
    if (bits <= 32) return this.nextUint32() >>> (32 - bits);
    const words = Math.ceil(bits / 32);
    let value = 0n;
    for (let index = 0; index < words; index += 1) {
      const word = BigInt(this.nextUint32());
      const remaining = bits - index * 32;
      if (remaining >= 32) value |= word << BigInt(index * 32);
      else value |= (word >> BigInt(32 - remaining)) << BigInt(index * 32);
    }
    return value;
  }

  randBelow(width: number): number {
    const limit = BigInt(width);
    const bits = limit.toString(2).length;
    for (;;) {
      const candidate = this.getrandbits(bits);
      const value = typeof candidate === 'bigint' ? candidate : BigInt(candidate);
      if (value < limit) return Number(value);
    }
  }

  randint(low: number, high: number): number {
    return low + this.randBelow(high - low + 1);
  }

  random(): number {
    const a = this.nextUint32() >>> 5;
    const b = this.nextUint32() >>> 6;
    return (a * 67108864 + b) / 9007199254740992;
  }

  uniform(low: number, high: number): number {
    return low + (high - low) * this.random();
  }
}

// ── Python numeric arithmetic with int/float result typing ──────────────────

const isFloatOperand = (value: unknown): boolean => value instanceof PyFloat
  || (typeof value === 'number' && !Number.isInteger(value));
const wrapArithmetic = (a: unknown, b: unknown, value: number): number | PyFloat => (isFloatOperand(a) || isFloatOperand(b)
  ? new PyFloat(value) : value);

/** Python `a + b` keeping `float` result typing when either operand is float. */
export const pyAdd = (a: unknown, b: unknown): number | PyFloat => wrapArithmetic(a, b, num(a) + num(b));
/** Python `a - b` with float result typing. */
export const pySub = (a: unknown, b: unknown): number | PyFloat => wrapArithmetic(a, b, num(a) - num(b));
/** Python `a * b` with float result typing. */
export const pyMul = (a: unknown, b: unknown): number | PyFloat => wrapArithmetic(a, b, num(a) * num(b));
/** Python `a / b`: true division always yields a float. */
export const pyDiv = (a: unknown, b: unknown): PyFloat => new PyFloat(num(a) / num(b));

/** Round a non-negative rational `numerator / denominator` half-to-even. */
function roundHalfEvenRational(numerator: bigint, denominator: bigint): bigint {
  let quotient = numerator / denominator;
  const remainder = numerator % denominator;
  const doubled = remainder * 2n;
  if (doubled > denominator || (doubled === denominator && (quotient & 1n) === 1n)) {
    quotient += 1n;
  }
  return quotient;
}

/** Exact IEEE-754 double decomposition: `|value| = numerator / denominator`. */
function doubleRational(value: number): { negative: boolean; numerator: bigint; denominator: bigint } {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const negative = (bits >> 63n) === 1n;
  const exponentBits = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & ((1n << 52n) - 1n);
  if (exponentBits === 0) {
    return { negative, numerator: fraction, denominator: 1n << 1074n };
  }
  const mantissa = (1n << 52n) | fraction;
  const exponent = exponentBits - 1075;
  if (exponent >= 0) return { negative, numerator: mantissa << BigInt(exponent), denominator: 1n };
  return { negative, numerator: mantissa, denominator: 1n << BigInt(-exponent) };
}

/**
 * Python `round(value, decimals)`: float input stays float, int stays int.
 * Float rounding works on the exact binary value expanded in decimal and
 * breaks ties to even, matching CPython's correctly-rounded
 * `round(x, ndigits)` instead of naive `x * 10**n` scaling.
 */
export function pyRound(value: unknown, decimals: unknown = 0): number | PyFloat {
  const digits = Math.trunc(Number(decimals));
  const isFloat = value instanceof PyFloat
    || (typeof value === 'number' && Number.isFinite(value)
      && (!Number.isInteger(value) || Object.is(value, -0)));
  if (isFloat) {
    const numeric = num(value);
    if (!Number.isFinite(numeric)) return pyFloat(numeric);
    const { negative, numerator, denominator } = doubleRational(numeric);
    const signText = negative ? '-' : '';
    if (digits >= 0) {
      const factor = 10n ** BigInt(digits);
      const rounded = roundHalfEvenRational(numerator * factor, denominator);
      const raw = rounded.toString().padStart(digits + 1, '0');
      const text = digits === 0
        ? `${signText}${raw}.0`
        : `${signText}${raw.slice(0, -digits)}.${raw.slice(-digits)}`;
      return pyFloat(Number(text));
    }
    const factor = 10n ** BigInt(-digits);
    const rounded = roundHalfEvenRational(numerator, denominator * factor);
    return pyFloat(Number(`${signText}${(rounded * factor).toString()}.0`));
  }
  const numeric = BigInt(num(value));
  if (digits >= 0) return Number(numeric);
  const factor = 10n ** BigInt(-digits);
  const magnitude = numeric < 0n ? -numeric : numeric;
  const rounded = roundHalfEvenRational(magnitude, factor) * factor;
  return Number(numeric < 0n ? -rounded : rounded);
}

/** Deep copy of the Python value domain (`PyFloat`/`PyRaw`/Map/Set/Array/object). */
export function copyPyValue(value: unknown): unknown {
  if (value instanceof PyFloat) return pyFloat(value.value);
  if (value instanceof PyRaw) return new PyRaw(value.text);
  if (value instanceof Map) {
    const out = new Map<unknown, unknown>();
    for (const [key, item] of value) out.set(copyPyValue(key), copyPyValue(item));
    return out;
  }
  if (value instanceof Set) return new Set([...value].map(copyPyValue));
  if (Array.isArray(value)) return value.map(copyPyValue);
  if (isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = copyPyValue(item);
    return out;
  }
  return value;
}

/**
 * JSON replacer for benchmark reports. Plain `JSON.stringify` would turn a
 * `Map` into `{}` (losing the contents of state views such as tweets or card
 * lists) and a `PyFloat` into `{"value": 30}`; this replacer keeps report
 * diagnostics readable: `PyFloat` becomes its number, `PyRaw` its text, a
 * `Map` a plain object keyed by `pyRepr(key)` and a `Set` an array.
 */
export function bfclReportReplacer(_key: string, value: unknown): unknown {
  if (value instanceof PyFloat) return value.value;
  if (value instanceof PyRaw) return value.text;
  if (value instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of value) out[typeof key === 'string' ? key : pyRepr(key)] = item;
    return out;
  }
  if (value instanceof Set) return [...value];
  return value;
}
