// Reference executor for upstream `MathAPI`
// (`func_source_code/math_api.py` at commit 6ea5797).
//
// Every method returns either `{'result': ...}` or `{'error': '...'}` with
// the upstream messages. `logarithm` and `square_root` return non-JSON numeric
// objects upstream (`mpmath.mpf`, `decimal.Decimal`) whose string form is
// preserved through `PyRaw`; the numeric body is produced from IEEE doubles at
// the requested precision.

import { BfclApiClass, signatures } from './bfcl-exec-base.js';
import { PyFloat, PyRaw, num, pyAdd, pyFloat, pyFloatRepr, pyRound, pyRepr } from './py-runtime.js';
import { mpmathLogRepr } from './bfcl-mpmath.js';

const FROM = 'from';

type PyNumber = number | boolean | PyFloat;
type MathResult = Record<string, unknown> | PyRaw;

const isPyNumber = (value: unknown): value is PyNumber => (typeof value === 'number' && Number.isFinite(value))
  || value instanceof PyFloat || typeof value === 'boolean';
const isPyInt = (value: unknown): value is number | boolean => (typeof value === 'number' && Number.isInteger(value))
  || typeof value === 'boolean';
const asNumber = (value: unknown): number => (typeof value === 'boolean' ? Number(value) : num(value));


/** Python `repr(complex(real, imag))` with float repr components. */
function complexComponent(value: number): string {
  const text = pyFloatRepr(value);
  if (text.endsWith('.0')) return text.slice(0, -2);
  return text;
}

function complexRepr(real: number, imaginary: number): string {
  const imaginaryText = complexComponent(Math.abs(imaginary));
  const sign = imaginary < 0 || Object.is(imaginary, -0) ? '-' : '+';
  return `(${complexComponent(real)}${sign}${imaginaryText}j)`;
}

/** Exact decimal expansion of an IEEE-754 double as `digits * 10^exp`. */
function decimalFromFloat(value: number): { digits: bigint; exponent: number } {
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setFloat64(0, value);
  const high = view.getUint32(0);
  const low = view.getUint32(4);
  const exponentBits = (high >>> 20) & 0x7ff;
  const fraction = (BigInt(high & 0xfffff) << 32n) | BigInt(low);
  const mantissa = exponentBits === 0 ? fraction : (1n << 52n) | fraction;
  const exponent = exponentBits === 0 ? -1074 : exponentBits - 1023 - 52;
  if (mantissa === 0n) return { digits: 0n, exponent: 0 };
  if (exponent >= 0) return { digits: mantissa << BigInt(exponent), exponent: 0 };
  const places = -exponent;
  let digits = mantissa * (5n ** BigInt(places));
  let exp = -places;
  while (exp < 0 && digits % 10n === 0n) {
    digits /= 10n;
    exp += 1;
  }
  return { digits, exponent: exp };
}

function integerSquareRoot(value: bigint): bigint {
  if (value < 2n) return value;
  let current = 1n << BigInt((value.toString(2).length + 1) >> 1);
  for (;;) {
    const next = (current + value / current) >> 1n;
    if (next >= current) return current;
    current = next;
  }
}

function formatDecimalText(digits: string, exponent: number): string {
  const length = digits.length;
  const adjusted = length - 1 + exponent;
  if (exponent <= 0 && adjusted >= -6) {
    if (exponent === 0) return digits;
    const point = length + exponent;
    if (point > 0) return `${digits.slice(0, point)}.${digits.slice(point)}`;
    return `0.${'0'.repeat(-point)}${digits}`;
  }
  const mantissa = length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
  return `${mantissa}E${adjusted >= 0 ? '+' : ''}${adjusted}`;
}

/** `str(Decimal(number).sqrt())` under the default half-even Decimal context. */
function decimalSqrtText(value: number, digits: number): string {
  const { digits: coefficient, exponent } = decimalFromFloat(value);
  if (coefficient === 0n) return Object.is(value, -0) ? '-0' : '0';
  let evenCoefficient = coefficient;
  let evenExponent = exponent;
  if (Math.abs(evenExponent % 2) === 1) {
    evenCoefficient *= 10n;
    evenExponent -= 1;
  }
  const exactRoot = integerSquareRoot(evenCoefficient);
  const exactDigits = exactRoot.toString();
  if (exactRoot * exactRoot === evenCoefficient && exactDigits.length <= digits) {
    return formatDecimalText(exactDigits, evenExponent / 2);
  }
  const lower = Math.floor(Math.log10(value));
  const lowerRoot = Math.floor(lower / 2);
  const scale = digits - 1 - lowerRoot;
  const power = exponent + 2 * scale;
  let radicand: bigint;
  let denominator: bigint;
  if (power >= 0) {
    radicand = coefficient * (10n ** BigInt(power));
    denominator = 1n;
  } else {
    const places = -power;
    radicand = coefficient * (10n ** BigInt(places));
    denominator = 10n ** BigInt(places);
  }
  const rootFloor = integerSquareRoot(radicand);
  let rounded = rootFloor / denominator;
  const thresholdTwice = 2n * rounded + 1n;
  const thresholdSquare = thresholdTwice * thresholdTwice * (denominator * denominator);
  const compare = 4n * radicand;
  if (compare > thresholdSquare) {
    rounded += 1n;
  } else if (compare === thresholdSquare && rounded % 2n === 1n) {
    rounded += 1n;
  }
  let rootExponent = lowerRoot;
  if (rounded >= 10n ** BigInt(digits)) {
    rounded /= 10n;
    rootExponent += 1;
  }
  return formatDecimalText(rounded.toString(), rootExponent - (digits - 1));
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> => (
  typeof value === 'object' && value !== null
  && !Array.isArray(value) && !(value instanceof Map) && !(value instanceof Set)
  && !(value instanceof PyFloat) && !(value instanceof PyRaw)
);

const isNumberLike = (value: unknown): value is PyNumber => typeof value === 'number'
  || typeof value === 'boolean' || value instanceof PyFloat;

const numericValue = (value: unknown): number => (typeof value === 'boolean' ? Number(value) : num(value));

/** Python truthiness for the BFCL value domain. */
function pythonTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0) return false;
  if (typeof value === 'number') return true;
  if (typeof value === 'string' || Array.isArray(value)) return value.length > 0;
  if (value instanceof Set || value instanceof Map) return value.size > 0;
  if (isPlainRecord(value)) return Object.keys(value).length > 0;
  return true;
}

/** Iterate like Python `for x in value`, throwing TypeError for scalars. */
function pythonIterable(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') return [...value];
  if (value instanceof Set) return [...value];
  if (value instanceof Map) return [...value.keys()];
  if (isPlainRecord(value)) return Object.keys(value);
  throw new TypeError('not iterable');
}

function comparePython(left: unknown, right: unknown): number {
  if (typeof left === 'string' || typeof right === 'string') {
    if (typeof left !== 'string' || typeof right !== 'string') throw new TypeError('mixed comparison');
    return left < right ? -1 : (left > right ? 1 : 0);
  }
  if (!isNumberLike(left) || !isNumberLike(right)) throw new TypeError('mixed comparison');
  const a = numericValue(left);
  const b = numericValue(right);
  return a < b ? -1 : (a > b ? 1 : 0);
}

const pyTypeOf = (value: unknown): unknown => {
  if (value instanceof PyFloat) return value;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isInteger(value) ? value : pyFloat(value);
  return value;
};

const pyTypeName = (value: unknown): string => {
  if (value === null || value === undefined) return 'NoneType';
  if (Array.isArray(value)) return 'list';
  if (value instanceof Set) return 'set';
  return 'dict';
};

/** mpmath accepts numbers, numeric strings and booleans as mpf operands. */
function mpmathNumber(value: unknown): number {
  if (value instanceof PyFloat || typeof value === 'number') return num(value);
  if (typeof value === 'boolean') return Number(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const lower = trimmed.toLowerCase();
    if (lower === 'inf' || lower === '+inf') return Infinity;
    if (lower === '-inf') return -Infinity;
    if (lower === 'nan') return Number.NaN;
    if (trimmed !== '' && !Number.isNaN(Number(trimmed))) return Number(trimmed);
    throw new Error(`cannot create mpf from ${pyRepr(value)}`);
  }
  throw new Error(`cannot create mpf from ${pyRepr(value)}`);
}

/** mpmath's `mp.dps = precision` coerces through Python `int()`. */
function mpmathDps(precision: unknown): number {
  if (typeof precision === 'boolean') return precision ? 1 : 0;
  if (typeof precision === 'number' || precision instanceof PyFloat) {
    return Math.trunc(num(precision));
  }
  if (typeof precision === 'string') {
    const trimmed = precision.trim();
    if (/^[+-]?\d+$/.test(trimmed)) return Number(trimmed);
    throw new Error(`invalid literal for int() with base 10: '${precision}'`);
  }
  throw new Error("int() argument must be a string, a bytes-like object or a real number, "
    + `not '${pyTypeName(precision)}'`);
}

export class MathAPI extends BfclApiClass {
  static override signatures: ReturnType<typeof signatures> = signatures({
    logarithm: [['value', 'base', 'precision']],
    mean: [['numbers']],
    standard_deviation: [['numbers']],
    si_unit_conversion: [['value', 'unit_in', 'unit_out']],
    imperial_si_conversion: [['value', 'unit_in', 'unit_out']],
    add: [['a', 'b']],
    subtract: [['a', 'b']],
    multiply: [['a', 'b']],
    divide: [['a', 'b']],
    power: [['base', 'exponent']],
    square_root: [['number', 'precision']],
    absolute_value: [['number']],
    round_number: [['number', 'decimal_places'], { decimal_places: 0 }],
    percentage: [['part', 'whole']],
    min_value: [['numbers']],
    max_value: [['numbers']],
    sum_values: [['numbers']],
  });

  logarithm(value: unknown, base: unknown, precision: unknown): MathResult {
    try {
      const rendered = mpmathLogRepr(mpmathNumber(value), mpmathNumber(base), mpmathDps(precision));
      return new PyRaw(`{'result': ${rendered}}`);
    } catch (error) {
      return { error: (error as Error).message };
    }
  }

  mean(numbers: unknown): MathResult {
    if (!pythonTruthy(numbers)) return { error: 'Cannot calculate mean of an empty list' };
    let values!: unknown[];
    try {
      values = pythonIterable(numbers);
    } catch {
      return { error: 'All elements in the list must be numbers' };
    }
    if (!values.every(isNumberLike)) return { error: 'All elements in the list must be numbers' };
    const total = values.reduce<unknown>((sum, item) => pyAdd(sum, item), 0);
    return { result: pyFloat(numericValue(total) / values.length) };
  }

  standard_deviation(numbers: unknown): MathResult {
    if (!pythonTruthy(numbers)) return { error: 'Cannot calculate standard deviation of an empty list' };
    let values!: unknown[];
    try {
      values = pythonIterable(numbers);
    } catch {
      return { error: 'All elements in the list must be numbers' };
    }
    if (!values.every(isNumberLike)) return { error: 'All elements in the list must be numbers' };
    const mean = values.reduce<number>((sum, item) => sum + numericValue(item), 0) / values.length;
    const variance = values.reduce<number>(
      (sum, item) => sum + (numericValue(item) - mean) ** 2,
      0,
    ) / values.length;
    return { result: pyFloat(Math.sqrt(variance)) };
  }

  si_unit_conversion(value: unknown, unitIn: string, unitOut: string): MathResult {
    const toMeters: Record<string, number> = { km: 1000, m: 1, cm: 0.01, mm: 0.001, um: 1e-6, nm: 1e-9 };
    if (!isPyNumber(value)) return { error: 'Value must be a number' };
    if (!Object.prototype.hasOwnProperty.call(toMeters, unitIn)
      || !Object.prototype.hasOwnProperty.call(toMeters, unitOut)) {
      return { error: `Conversion ${FROM} '${unitIn}' to '${unitOut}' is not supported` };
    }
    const result = asNumber(value) * toMeters[unitIn]! * (1 / toMeters[unitOut]!);
    return { result: pyFloat(result) };
  }

  imperial_si_conversion(value: unknown, unitIn: string, unitOut: string): MathResult {
    const conversion: Record<string, number> = {
      cm_to_in: 0.393701,
      in_to_cm: 2.54,
      m_to_ft: 3.28084,
      ft_to_m: 0.3048,
      m_to_yd: 1.09361,
      yd_to_m: 0.9144,
      km_to_miles: 0.621371,
      miles_to_km: 1.60934,
      kg_to_lb: 2.20462,
      lb_to_kg: 0.453592,
      celsius_to_fahrenheit: 1.8,
      fahrenheit_to_celsius: 5 / 9,
    };
    if (!isPyNumber(value)) return { error: 'Value must be a number' };
    if (unitIn === unitOut) return { result: value };
    const key = `${unitIn}_to_${unitOut}`;
    if (!Object.prototype.hasOwnProperty.call(conversion, key)) {
      return { error: `Conversion ${FROM} '${unitIn}' to '${unitOut}' is not supported` };
    }
    const factor = conversion[key]!;
    let result: number;
    if (unitIn === 'celsius' && unitOut === 'fahrenheit') {
      result = asNumber(value) * factor + 32;
    } else if (unitIn === 'fahrenheit' && unitOut === 'celsius') {
      result = (asNumber(value) - 32) * factor;
    } else {
      result = asNumber(value) * factor;
    }
    return { result: pyFloat(result) };
  }

  binaryNumeric(
    a: unknown,
    b: unknown,
    operation: (x: number, y: number) => unknown,
    errorMessage: string,
  ): MathResult {
    if (!isPyNumber(a) || !isPyNumber(b)) return { error: errorMessage };
    const value = operation(asNumber(a), asNumber(b));
    if (typeof value === 'number' && !Number.isFinite(value)
      && !Number.isNaN(value)) {
      return { result: pyFloat(value) };
    }
    return { result: value };
  }

  add(a: unknown, b: unknown): MathResult {
    return this.binaryNumeric(a, b, (x, y) => pyAdd(x, y), 'Both inputs must be numbers');
  }

  subtract(a: unknown, b: unknown): MathResult {
    return this.binaryNumeric(a, b, (x, y) => (
      isPyInt(a) && isPyInt(b) ? x - y : pyFloat(x - y)
    ), 'Both inputs must be numbers');
  }

  multiply(a: unknown, b: unknown): MathResult {
    return this.binaryNumeric(a, b, (x, y) => (
      isPyInt(a) && isPyInt(b) ? x * y : pyFloat(x * y)
    ), 'Both inputs must be numbers');
  }

  divide(a: unknown, b: unknown): MathResult {
    if (!isPyNumber(a) || !isPyNumber(b)) return { error: 'Both inputs must be numbers' };
    const divisor = asNumber(b);
    if (divisor === 0) return { error: 'Cannot divide by zero' };
    return { result: pyFloat(asNumber(a) / divisor) };
  }

  power(base: unknown, exponent: unknown): MathResult {
    if (!isPyNumber(base) || !isPyNumber(exponent)) return { error: 'Both inputs must be numbers' };
    const baseValue = asNumber(base);
    const exponentValue = asNumber(exponent);
    if (baseValue === 0 && exponentValue < 0) {
      throw new Error('0.0 cannot be raised to a negative power');
    }
    if (baseValue < 0 && !Number.isInteger(exponentValue)) {
      const magnitude = (-baseValue) ** exponentValue;
      const angle = Math.PI * exponentValue;
      const real = magnitude * Math.cos(angle);
      const imaginary = magnitude * Math.sin(angle);
      return new PyRaw(`{'result': ${complexRepr(real, imaginary)}}`);
    }
    const result = baseValue ** exponentValue;
    if (isPyInt(base) && isPyInt(exponent) && exponentValue >= 0) {
      return { result: asNumber(result) };
    }
    return { result: pyFloat(result) };
  }

  square_root(number: unknown, precision: unknown): MathResult {
    if (!isPyNumber(number)) {
      return { error: 'Input must be a number or computation resulted in an invalid operation' };
    }
    const value = asNumber(number);
    if (value < 0) return { error: 'Cannot calculate square root of a negative number' };
    const integerPrecision = typeof precision === 'boolean'
      || (typeof precision === 'number' && Number.isInteger(precision));
    if (!integerPrecision) {
      return { error: 'Input must be a number or computation resulted in an invalid operation' };
    }
    const digits = Number(precision);
    if (!(digits >= 1)) throw new Error('valid range for prec is [1, MAX_PREC]');
    return new PyRaw(`{'result': Decimal('${decimalSqrtText(value, digits)}')}`);
  }

  absolute_value(number: unknown): MathResult {
    if (!isPyNumber(number)) return { error: 'Input must be a number' };
    const value = Math.abs(asNumber(number));
    return { result: isPyFloatLike(number) || !Number.isInteger(value) ? pyFloat(value) : value };
  }

  round_number(number: unknown, decimalPlaces: unknown = 0): MathResult {
    if (!isPyNumber(number) || !isPyNumber(decimalPlaces)) {
      return { error: 'First input must be a number, second input must be an integer' };
    }
    const places = Math.trunc(asNumber(decimalPlaces));
    return { result: pyRound(number, places) };
  }

  percentage(part: unknown, whole: unknown): MathResult {
    if (!isPyNumber(part) || !isPyNumber(whole)) return { error: 'Both inputs must be numbers' };
    const denominator = asNumber(whole);
    if (denominator === 0) return { error: 'Whole value cannot be zero' };
    return { result: pyFloat((asNumber(part) / denominator) * 100) };
  }

  min_value(numbers: unknown): MathResult {
    if (!pythonTruthy(numbers)) return { error: 'Cannot find minimum of an empty list' };
    let values!: unknown[];
    try {
      values = pythonIterable(numbers);
    } catch {
      return { error: 'All elements in the list must be numbers' };
    }
    let chosen = values[0];
    try {
      for (const item of values.slice(1)) {
        if (comparePython(item, chosen) < 0) chosen = item;
      }
    } catch {
      return { error: 'All elements in the list must be numbers' };
    }
    return { result: pyTypeOf(chosen) };
  }

  max_value(numbers: unknown): MathResult {
    if (!pythonTruthy(numbers)) return { error: 'Cannot find maximum of an empty list' };
    let values!: unknown[];
    try {
      values = pythonIterable(numbers);
    } catch {
      return { error: 'All elements in the list must be numbers' };
    }
    let chosen = values[0];
    try {
      for (const item of values.slice(1)) {
        if (comparePython(item, chosen) > 0) chosen = item;
      }
    } catch {
      return { error: 'All elements in the list must be numbers' };
    }
    return { result: pyTypeOf(chosen) };
  }

  sum_values(numbers: unknown): MathResult {
    if (!pythonTruthy(numbers)) return { error: 'Cannot calculate sum of an empty list' };
    let values!: unknown[];
    try {
      values = pythonIterable(numbers);
    } catch {
      return { error: 'All elements in the list must be numbers' };
    }
    if (!values.every(isNumberLike)) return { error: 'All elements in the list must be numbers' };
    return { result: values.reduce<unknown>((sum, item) => pyAdd(sum, item), 0) };
  }
}

const isPyFloatLike = (value: unknown): boolean => value instanceof PyFloat || !Number.isInteger(num(value));
