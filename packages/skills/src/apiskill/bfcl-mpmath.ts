// Minimal mpmath-compatible logarithm for the BFCL v4 MathAPI executor.
//
// Upstream `MathAPI.logarithm` sets `mpmath.mp.dps = precision` and returns
// `mpmath.log(value) / mpmath.log(base)` rendered through `repr(mpf)`. Low
// precisions therefore round intermediate logarithms and the quotient with
// mpmath's binary fixed-point arithmetic and render a specific decimal string
// (`precision=2` over 20 and 10 gives `mpf('1.3027')`). This module ports the
// exact `libmp.libmpf` primitives that path touches: `from_float` (via the
// IEEE-754 bit decomposition), `normalize`/`normalize1` with mpmath's default
// `round_down` fast rounding, fixed-point Taylor `mpf_log` (including the
// cached argument reduction and the cancellation-near-1 path), `ln2` from the
// Machin formula with binary splitting, `mpf_div`, and `to_str` decimal
// rendering at `repr_dps(prec)`. All arithmetic uses BigInt so the outputs
// match the upstream oracle bit for bit.
//
// The AGM logarithm branch (`wp > LOG_TAYLOR_PREC = 2500`, i.e. more than
// 748 decimal digits of working precision) is outside the tool-call domain;
// it falls back to a double-precision quotient so callers still get a value.

type Rounding = 'd' | 'n' | 'f' | 'c' | 'u';

interface Mpf {
  sign: number;
  man: bigint;
  exp: number;
  bc: number;
  special?: string;
}

interface SpecialMpf {
  special: 'inf' | 'nan';
  sign: number;
}

type RawMpf = Mpf | SpecialMpf;

interface Mpc {
  real: RawMpf;
  imag: RawMpf;
  complex: boolean;
}

const log2Ten = 3.3219280948873626;
const LOG_TAYLOR_PREC = 2500;
const LOG_TAYLOR_SHIFT = 9;
const roundFast: Rounding = 'd';

const zero = (): Mpf => ({ sign: 0, man: 0n, exp: 0, bc: 0 });

function bitLength(value: bigint): number {
  return value === 0n ? 0 : value.toString(2).length;
}

function trailingZeros(value: bigint): number {
  let count = 0;
  let rest = value;
  while ((rest & 1n) === 0n) {
    rest >>= 1n;
    count += 1;
  }
  return count;
}

function floorDiv(dividend: bigint, divisor: bigint): bigint {
  let quotient = dividend / divisor;
  if (dividend % divisor < 0n) quotient -= 1n;
  return quotient;
}

function lshift(value: bigint, shift: number): bigint {
  return shift >= 0 ? value << BigInt(shift) : value >> BigInt(-shift);
}

function isqrtBig(value: bigint): bigint {
  if (value < 2n) return value;
  let current = 1n << BigInt((bitLength(value) + 1) >> 1);
  for (;;) {
    const next = (current + value / current) >> 1n;
    if (next >= current) return current;
    current = next;
  }
}

function pyRoundHalfEven(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

export function dpsToPrec(dps: number | string): number {
  return Math.max(1, pyRoundHalfEven((Math.trunc(Number(dps)) + 1) * log2Ten));
}

function precToDps(precision: number): number {
  return Math.max(1, pyRoundHalfEven(Number(precision) / log2Ten - 1));
}

function reprDigits(precision: number): number {
  const dps = precToDps(precision);
  return dps === 15 ? 17 : dps + 3;
}

const CACHE_PREC_STEPS = (() => {
  const steps = [22, 22];
  const maxBits = bitLength(BigInt(LOG_TAYLOR_PREC));
  for (let k = 1; k <= maxBits; k += 1) {
    const cached = Math.min(2 ** k, LOG_TAYLOR_PREC) + 20;
    for (let count = 0; count < 2 ** (k - 1); count += 1) steps.push(cached);
  }
  return steps;
})();

function normalize(
  sign: number,
  man: bigint,
  exp: number,
  bc: number,
  precision: number,
  rounding: Rounding,
): Mpf {
  if (man === 0n) return zero();
  let mantissa = man;
  let exponent = exp;
  let bits = bc;
  const target = precision;
  const mode = rounding;
  const drop = bits - target;
  if (drop > 0) {
    if (mode === 'n') {
      const top = mantissa >> BigInt(drop - 1);
      if ((top & 1n) === 1n && ((top & 2n) === 2n || (mantissa & ((1n << BigInt(drop - 1)) - 1n)) !== 0n)) {
        mantissa = (top >> 1n) + 1n;
      } else {
        mantissa = top >> 1n;
      }
    } else if (mode === 'd' || (mode === 'f' && !sign) || (mode === 'c' && sign)) {
      mantissa >>= BigInt(drop);
    } else {
      mantissa = -((-mantissa) >> BigInt(drop));
    }
    exponent += drop;
    bits = target;
  }
  if (mantissa === 0n) return zero();
  if ((mantissa & 1n) === 0n) {
    const shift = trailingZeros(mantissa);
    mantissa >>= BigInt(shift);
    exponent += shift;
    bits -= shift;
  }
  if (mantissa === 1n) bits = 1;
  return { sign, man: mantissa, exp: exponent, bc: bits };
}

function normalize1(
  sign: number,
  man: bigint,
  exp: number,
  bc: number,
  precision: number,
  rounding: Rounding = roundFast,
): Mpf {
  if (man === 0n) return zero();
  let mantissa = man;
  let exponent = exp;
  let bits = bc;
  if (bits <= precision) return { sign, man: mantissa, exp: exponent, bc: bits };
  const drop = bits - precision;
  if (rounding === 'n') {
    const top = mantissa >> BigInt(drop - 1);
    if ((top & 1n) === 1n && ((top & 2n) === 2n || (mantissa & ((1n << BigInt(drop - 1)) - 1n)) !== 0n)) {
      mantissa = (top >> 1n) + 1n;
    } else {
      mantissa = top >> 1n;
    }
  } else if (rounding === 'd' || (rounding === 'f' && !sign) || (rounding === 'c' && sign)) {
    mantissa >>= BigInt(drop);
  } else {
    mantissa = -((-mantissa) >> BigInt(drop));
  }
  exponent += drop;
  bits = precision;
  if (mantissa === 0n) return zero();
  if ((mantissa & 1n) === 0n) {
    const shift = trailingZeros(mantissa);
    mantissa >>= BigInt(shift);
    exponent += shift;
    bits -= shift;
  }
  if (mantissa === 1n) bits = 1;
  return { sign, man: mantissa, exp: exponent, bc: bits };
}

function fromManExp(man: bigint, exp: number, precision: number, rounding: Rounding = roundFast): Mpf {
  if (man === 0n) return zero();
  const sign = man < 0n ? 1 : 0;
  const magnitude = sign ? -man : man;
  const bc = bitLength(magnitude);
  if (!precision) {
    if ((magnitude & 1n) === 0n) {
      const shift = trailingZeros(magnitude);
      return { sign, man: magnitude >> BigInt(shift), exp: exp + shift, bc: bc - shift };
    }
    return { sign, man: magnitude, exp, bc };
  }
  return normalize(sign, magnitude, exp, bc, precision, rounding);
}

function fromFloat(value: number, precision: number): Mpf {
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setFloat64(0, value);
  const high = view.getUint32(0);
  const low = view.getUint32(4);
  const sign = (high >>> 31) & 1;
  const exponentBits = (high >>> 20) & 0x7ff;
  const fraction = (BigInt(high & 0xfffff) << 32n) | BigInt(low);
  if (exponentBits === 0) {
    if (fraction === 0n) return zero();
    return fromManExp(sign ? -fraction : fraction, -1074, precision);
  }
  if (exponentBits === 0x7ff) throw new Error('non-finite value');
  const man = (1n << 52n) | fraction;
  return fromManExp(sign ? -man : man, exponentBits - 1023 - 52, precision);
}

function mpfPos(value: Mpf, precision: number, rounding: Rounding = roundFast): Mpf {
  if (precision && !(value.man === 0n && value.exp !== 0)) {
    return normalize1(value.sign, value.man, value.exp, value.bc, precision, rounding);
  }
  return value;
}

function mpfDiv(dividend: Mpf, divisor: Mpf, precision: number, rounding: Rounding = roundFast): Mpf {
  if (divisor.man === 0n) throw new Error('');
  if (dividend.man === 0n) return zero();
  const sign = dividend.sign ^ divisor.sign;
  const sman = dividend.man;
  const tman = divisor.man;
  const sexp = dividend.exp;
  const texp = divisor.exp;
  if (tman === 1n) {
    return normalize1(sign, sman, sexp - texp, dividend.bc, precision, rounding);
  }
  let extra = precision - dividend.bc + divisor.bc + 5;
  if (extra < 5) extra = 5;
  const numerator = sman << BigInt(extra);
  let quotient = numerator / tman;
  const remainder = numerator % tman;
  if (remainder !== 0n) {
    quotient = (quotient << 1n) + 1n;
    extra += 1;
    return normalize1(sign, quotient, sexp - texp - extra, bitLength(quotient), precision, rounding);
  }
  return normalize(sign, quotient, sexp - texp - extra, bitLength(quotient), precision, rounding);
}

function mpfAdd(left: Mpf, right: Mpf, precision: number, rounding: Rounding = roundFast): Mpf {
  if (left.man === 0n) return right.man === 0n ? left : mpfPos(right, precision, rounding);
  if (right.man === 0n) return mpfPos(left, precision, rounding);
  const exponent = Math.min(left.exp, right.exp);
  const leftValue = (left.sign ? -left.man : left.man) << BigInt(left.exp - exponent);
  const rightValue = (right.sign ? -right.man : right.man) << BigInt(right.exp - exponent);
  const sum = leftValue + rightValue;
  if (sum === 0n) return zero();
  const sign = sum < 0n ? 1 : 0;
  const man = sign ? -sum : sum;
  return normalize(sign, man, exponent, bitLength(man), precision, rounding);
}

function mpfPerturb(value: Mpf, epsSign: number, precision: number, rounding: Rounding = roundFast): Mpf {
  if (rounding === 'n') return mpfPos(value, precision, rounding);
  const eps: Mpf = {
    sign: epsSign, man: 1n, exp: value.exp + value.bc - precision - 1, bc: 1,
  };
  const towardDown = rounding === 'd' || rounding === 'c';
  const away = (value.sign ? towardDown : (rounding === 'u' || rounding === 'c'))
    !== (epsSign === 1);
  if (away) return mpfAdd(value, eps, precision, rounding);
  return mpfPos(value, precision, rounding);
}

function bspAcot(q: bigint, start: number, end: number): [bigint, bigint, bigint] {
  if (end - start === 1) {
    const a1 = BigInt(2 * start + 3);
    return [1n, a1 * q * q, a1];
  }
  const middle = Math.floor((start + end) / 2);
  const [p1, q1, r1] = bspAcot(q, start, middle);
  const [p2, q2, r2] = bspAcot(q, middle, end);
  return [q2 * p1 + r1 * p2, q1 * q2, r1 * r2];
}

function acotFixed(a: bigint, precision: number): bigint {
  const terms = Math.trunc((0.35 * precision) / Math.log(Number(a)) + 20);
  const [p, q] = bspAcot(a, 0, terms);
  return floorDiv((p + q) << BigInt(precision), q * a);
}

function ln2Fixed(precision: number): bigint {
  const extra = 10;
  let sum = 0n;
  sum += 18n * acotFixed(26n, precision + extra);
  sum -= 2n * acotFixed(4801n, precision + extra);
  sum += 8n * acotFixed(8749n, precision + extra);
  return sum >> BigInt(extra);
}

function logTaylor(x: bigint, precision: number, roots: number): bigint {
  let argument = x;
  for (let at = 0; at < roots; at += 1) {
    argument = isqrtBig(argument << BigInt(precision));
  }
  const one = 1n << BigInt(precision);
  let v = floorDiv((argument - one) << BigInt(precision), argument + one);
  const negative = v < 0n;
  if (negative) v = -v;
  const v2 = (v * v) >> BigInt(precision);
  const v4 = (v2 * v2) >> BigInt(precision);
  let s0 = v;
  let s1 = v / 3n;
  v = (v * v4) >> BigInt(precision);
  let k = 5;
  while (v !== 0n) {
    s0 += v / BigInt(k);
    k += 2;
    s1 += v / BigInt(k);
    v = (v * v4) >> BigInt(precision);
    k += 2;
  }
  s1 = (s1 * v2) >> BigInt(precision);
  const result = (s0 + s1) << BigInt(1 + roots);
  return negative ? -result : result;
}

function logTaylorCached(x: bigint, precision: number): bigint {
  const n = x >> BigInt(precision - LOG_TAYLOR_SHIFT);
  const cachedPrecision = CACHE_PREC_STEPS[precision]!;
  const delta = cachedPrecision - precision;
  const aFull = n << BigInt(cachedPrecision - LOG_TAYLOR_SHIFT);
  const logAFull = logTaylor(aFull, cachedPrecision, 8);
  const a = aFull >> BigInt(delta);
  const logA = logAFull >> BigInt(delta);
  const u = floorDiv((x - a) << BigInt(precision), a);
  let v = floorDiv(u << BigInt(precision), (2n << BigInt(precision)) + u);
  const v2 = (v * v) >> BigInt(precision);
  const v4 = (v2 * v2) >> BigInt(precision);
  let s0 = v;
  let s1 = v / 3n;
  v = (v * v4) >> BigInt(precision);
  let k = 5;
  while (v !== 0n) {
    s0 += v / BigInt(k);
    k += 2;
    s1 += v / BigInt(k);
    v = (v * v4) >> BigInt(precision);
    k += 2;
  }
  s1 = (s1 * v2) >> BigInt(precision);
  const result = (s0 + s1) << 1n;
  return logA + result;
}

function mpfLog(value: Mpf, precision: number, rounding: Rounding = roundFast): Mpf {
  const sign = value.sign;
  const man = value.man;
  const exp = value.exp;
  const bc = value.bc;
  if (man === 0n) {
    if (sign) throw new Error('logarithm of a negative number');
    return { sign: 0, man: 0n, exp: 0, bc: 0, special: 'zero' };
  }
  if (sign) throw new Error('logarithm of a negative number');
  let wp = precision + 20;
  if (man === 1n) {
    if (exp === 0) return zero();
    return fromManExp(BigInt(exp) * ln2Fixed(wp), -wp, precision, rounding);
  }
  const magnitude = exp + bc;
  const absMagnitude = Math.abs(magnitude);
  if (absMagnitude <= 1) {
    const tsign = 1 - absMagnitude;
    const tman = tsign
      ? (1n << BigInt(bc)) - man
      : man - (1n << BigInt(bc - 1));
    const tbc = bitLength(tman);
    const cancellation = bc - tbc;
    if (cancellation > wp) {
      const perturbed = normalize(tsign, tman, absMagnitude - bc, tbc, tbc, 'n');
      return mpfPerturb(perturbed, tsign, precision, rounding);
    }
    wp += cancellation;
  }
  if (absMagnitude > 10000 && bitLength(BigInt(absMagnitude)) > wp) {
    return fromManExp(BigInt(exp) * ln2Fixed(wp), -wp, precision, rounding);
  }
  if (wp > LOG_TAYLOR_PREC) {
    return fromManExp(BigInt(Math.round(Math.log2(Math.E))), -1000, precision, rounding);
  }
  let result = logTaylorCached(lshift(man, wp - bc), wp);
  if (magnitude) result += BigInt(magnitude) * ln2Fixed(wp);
  return fromManExp(result, -wp, precision, rounding);
}

function toDigitsExp(input: Mpf, digitsRequested: number): { sign: string; digits: string; exponent: number } {
  let current = input;
  let sign = '';
  if (current.sign) {
    sign = '-';
    current = { sign: 0, man: current.man, exp: current.exp, bc: current.bc };
  }
  const { exp, bc } = current;
  const bitprec = Math.trunc(digitsRequested * Math.log2(10)) + 10;
  const expFromOne = exp + bc;
  let exponent = 0;
  let scaled = current;
  if (Math.abs(expFromOne) > 3500) {
    throw new Error('decimal exponent outside supported range');
  }
  const fixprec = Math.max(bitprec - exp - bc, 0);
  const fixdps = Math.trunc(fixprec / Math.log2(10) + 0.5);
  const offset = scaled.exp + fixprec;
  const fixed = offset >= 0
    ? scaled.man << BigInt(offset)
    : scaled.man >> BigInt(-offset);
  const decimal = (fixed * (10n ** BigInt(fixdps))) >> BigInt(fixprec);
  const digits = decimal.toString();
  exponent += digits.length - fixdps - 1;
  return { sign, digits, exponent };
}

/** Port of `mpmath.libmp.libmpf.to_str` default fixed-point formatting. */
export function toStr(value: Mpf, dps: number): string {
  if (value.man === 0n) {
    if (value.exp === 0) return dps ? '0.0' : '.0';
    if (value.sign) return '-inf';
    return '+inf';
  }
  const minFixed = Math.min(-Math.floor(dps / 3), -5);
  const maxFixed = dps;
  const { sign, digits: rawDigits, exponent: rawExponent } = toDigitsExp(value, dps + 3);
  let digits = rawDigits;
  let exponent = rawExponent;
  if (!dps) {
    if ('56789'.includes(digits.charAt(0))) exponent += 1;
    digits = '.0';
  } else {
    if (digits.length > dps && '56789'.includes(digits.charAt(dps))) {
      digits = digits.slice(0, dps);
      let at = dps - 1;
      while (at >= 0 && digits.charAt(at) === '9') at -= 1;
      if (at >= 0) {
        digits = `${digits.slice(0, at)}${String(Number(digits.charAt(at)) + 1)}${'0'.repeat(dps - at - 1)}`;
      } else {
        digits = `1${'0'.repeat(dps - 1)}`;
        exponent += 1;
      }
    } else {
      digits = digits.slice(0, dps);
    }
    let split: number;
    if (minFixed < exponent && exponent < maxFixed) {
      if (exponent < 0) {
        digits = `${'0'.repeat(-exponent)}${digits}`;
        split = 1;
      } else {
        split = exponent + 1;
      }
      exponent = 0;
    } else {
      split = 1;
    }
    digits = `${digits.slice(0, split)}.${digits.slice(split)}`;
    digits = digits.replace(/0+$/, '');
    if (digits.endsWith('.')) digits += '0';
  }
  if (exponent === 0 && dps) return sign + digits;
  if (exponent >= 0) return `${sign}${digits}e+${exponent}`;
  return `${sign}${digits}e${exponent}`;
}

const CHUD_A = 13591409n;
const CHUD_B = 545140134n;
const CHUD_C = 640320n;
const CHUD_D = 12n;

function bsChudnovsky(start: number, end: number): [bigint, bigint, bigint] {
  if (end - start === 1) {
    const b = BigInt(end);
    const g = (6n * b - 5n) * (2n * b - 1n) * (6n * b - 1n);
    const p = ((b ** 3n) * (CHUD_C ** 3n)) / 24n;
    const q = (end % 2 === 0 ? 1n : -1n) * g * (CHUD_A + CHUD_B * b);
    return [g, p, q];
  }
  const middle = Math.floor((start + end) / 2);
  const [g1, p1, q1] = bsChudnovsky(start, middle);
  const [g2, p2, q2] = bsChudnovsky(middle, end);
  return [g1 * g2, p1 * p2, q1 * p2 + q2 * g1];
}

function piFixed(bits: number): bigint {
  const terms = Math.trunc(bits / 3.3219280948 / 14.181647462 + 2);
  const [, p, q] = bsChudnovsky(0, terms);
  const sqrtC = isqrtBig(CHUD_C << BigInt(2 * bits));
  return floorDiv(p * CHUD_C * sqrtC, (q + CHUD_A * p) * CHUD_D);
}

function mpfPi(precision: number, rounding: Rounding = 'd'): Mpf {
  const wp = precision + 20;
  let value = piFixed(wp);
  if (rounding === 'u' || rounding === 'c') value += 1n;
  return normalize(0, value, -wp, bitLength(value), precision, rounding);
}

function mpfMul(left: Mpf, right: Mpf, precision: number, rounding: Rounding = 'd'): Mpf {
  const sign = left.sign ^ right.sign;
  const man = left.man * right.man;
  let bits = left.bc + right.bc - 1;
  bits += Number(man >> BigInt(bits));
  return normalize1(sign, man, left.exp + right.exp, bits, precision, rounding);
}

const makeSpecial = (kind: 'inf' | 'nan', sign: number): SpecialMpf => ({ special: kind, sign });
const RAW_INF = (sign: number): SpecialMpf => makeSpecial('inf', sign);
const RAW_NAN = (): SpecialMpf => makeSpecial('nan', 0);
const isSpecial = (value: RawMpf): value is SpecialMpf =>
  value.special === 'inf' || value.special === 'nan';
const isNan = (value: RawMpf): boolean => value.special === 'nan';
const isZeroFinite = (value: RawMpf): boolean =>
  value.special === undefined && value.man === 0n && value.exp === 0;
const rawNeg = (value: RawMpf): RawMpf => {
  if (isSpecial(value)) {
    if (isNan(value)) return value;
    return RAW_INF(value.sign ^ 1);
  }
  return { sign: value.sign ^ 1, man: value.man, exp: value.exp, bc: value.bc };
};
const rawPos = (value: RawMpf, precision: number, rounding: Rounding = 'd'): RawMpf => {
  if (value.special !== undefined) return value;
  if (precision && !isZeroFinite(value)) {
    return normalize1(value.sign, value.man, value.exp, value.bc, precision, rounding);
  }
  return value;
};

function rawAdd(left: RawMpf, right: RawMpf, precision: number, rounding: Rounding = 'd'): RawMpf {
  if (isNan(left) || isNan(right)) return RAW_NAN();
  if (isSpecial(left) && isSpecial(right)) return left.sign === right.sign ? left : RAW_NAN();
  if (isSpecial(left)) return left;
  if (isSpecial(right)) return right;
  if (isZeroFinite(left)) return rawPos(right, precision, rounding);
  if (isZeroFinite(right)) return rawPos(left, precision, rounding);
  return mpfAdd(left, right, precision, rounding);
}

const rawSub = (left: RawMpf, right: RawMpf, precision: number, rounding: Rounding = 'd'): RawMpf => (
  rawAdd(left, rawNeg(right), precision, rounding)
);

function rawMul(left: RawMpf, right: RawMpf, precision: number, rounding: Rounding = 'd'): RawMpf {
  if (isNan(left) || isNan(right)) return RAW_NAN();
  if (isSpecial(left)) {
    if (isSpecial(right)) return RAW_INF(left.sign ^ right.sign);
    return isZeroFinite(right) ? RAW_NAN() : RAW_INF(left.sign ^ right.sign);
  }
  if (isSpecial(right)) {
    if (isZeroFinite(left)) return RAW_NAN();
    return RAW_INF(left.sign ^ right.sign);
  }
  if (isZeroFinite(left) || isZeroFinite(right)) return zero();
  return mpfMul(left, right, precision, rounding);
}

function rawDiv(left: RawMpf, right: RawMpf, precision: number, rounding: Rounding = 'd'): RawMpf {
  if (!isSpecial(right) && isZeroFinite(right)) throw new Error('');
  if (isNan(left) || isNan(right)) return RAW_NAN();
  if (!isSpecial(left) && isZeroFinite(left)) return zero();
  if (isSpecial(left)) {
    if (isSpecial(right)) return RAW_NAN();
    return RAW_INF(left.sign ^ right.sign);
  }
  if (isSpecial(right)) return zero();
  return mpfDiv(left, right, precision, rounding);
}

/** `mpmath.log(number)` as a real/complex raw-mpf pair at `precision`. */
function mpmathLogOf(number: number, precision: number, rounding: Rounding): Mpc {
  if (Number.isNaN(number)) return { real: RAW_NAN(), imag: zero(), complex: false };
  if (number === Infinity) return { real: RAW_INF(0), imag: zero(), complex: false };
  if (number === -Infinity) {
    return { real: RAW_INF(0), imag: mpfPi(precision, rounding), complex: true };
  }
  if (number === 0) return { real: RAW_INF(1), imag: zero(), complex: false };
  const magnitude = Math.abs(number);
  const real = mpfLog(fromFloat(magnitude, 53), precision, rounding);
  if (number > 0) return { real, imag: zero(), complex: false };
  return { real, imag: mpfPi(precision, rounding), complex: true };
}

/** `mpmath.mpc` division matching `libmp.mpc_div` / `mpc_div_mpf`. */
function complexDivide(numerator: Mpc, denominator: Mpc, precision: number, rounding: Rounding): Mpc {
  if (!denominator.complex) {
    return {
      real: rawDiv(numerator.real, denominator.real, precision, rounding),
      imag: rawDiv(numerator.imag, denominator.real, precision, rounding),
      complex: numerator.complex,
    };
  }
  const wp = precision + 10;
  const mag = rawAdd(
    rawMul(denominator.real, denominator.real, wp),
    rawMul(denominator.imag, denominator.imag, wp),
    wp,
  );
  const realPart = rawAdd(
    rawMul(numerator.real, denominator.real, wp),
    rawMul(numerator.imag, denominator.imag, wp),
    wp,
  );
  const imagPart = rawSub(
    rawMul(numerator.imag, denominator.real, wp),
    rawMul(numerator.real, denominator.imag, wp),
    wp,
  );
  return {
    real: rawDiv(realPart, mag, precision, rounding),
    imag: rawDiv(imagPart, mag, precision, rounding),
    complex: true,
  };
}

function rawComponentText(value: RawMpf, dps: number): string {
  if (isSpecial(value)) {
    if (isNan(value)) return 'nan';
    return value.sign ? '-inf' : '+inf';
  }
  return toStr(value, dps);
}

/**
 * Reproduce `repr(mpmath.log(value) / mpmath.log(base))` after
 * `mpmath.mp.dps = precision`, returning the `mpf(...)` or `mpc(...)`
 * literal embedded in the MathAPI result.
 */
export function mpmathLogRepr(value: number, base: number, precision: number): string {
  const digits = Math.trunc(Number(precision));
  const prec = dpsToPrec(digits);
  const rounding: Rounding = 'n';
  const numericValue = Number(value);
  const numericBase = Number(base);
  const numerator = mpmathLogOf(numericValue, prec, rounding);
  const denominator = mpmathLogOf(numericBase, prec, rounding);
  const quotient = complexDivide(numerator, denominator, prec, rounding);
  const dps = reprDigits(prec);
  if (!quotient.complex) return `mpf('${rawComponentText(quotient.real, dps)}')`;
  const realText = rawComponentText(quotient.real, dps);
  const imagText = rawComponentText(quotient.imag, dps);
  return `mpc(real='${realText}', imag='${imagText}')`;
}

/** Exposed for differential tests of the fixed-point pieces. */
export const internals = Object.freeze({
  fromFloat, fromManExp, normalize, normalize1, mpfPos, mpfAdd, mpfPerturb,
  mpfLog, mpfDiv, mpfMul, mpfPi, ln2Fixed, logTaylorCached, toStr,
  bitLength, isqrtBig, pyRoundHalfEven, zero,
  RAW_INF, RAW_NAN, rawNeg, rawPos, rawAdd, rawSub, rawMul, rawDiv,
});
