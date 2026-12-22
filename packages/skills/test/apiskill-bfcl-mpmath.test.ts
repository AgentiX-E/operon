import test from 'node:test';
import assert from 'node:assert/strict';
import { dpsToPrec, toStr, mpmathLogRepr, mpmathInternals } from '../dist/index.js';

const {
  fromFloat, fromManExp, normalize, normalize1, mpfPos, mpfAdd, mpfPerturb,
  mpfLog, mpfDiv, mpfMul, mpfPi, ln2Fixed, logTaylorCached, toStr: internalToStr,
  bitLength, isqrtBig, pyRoundHalfEven, zero, RAW_INF, RAW_NAN,
  rawNeg, rawPos, rawAdd, rawSub, rawMul,
} = mpmathInternals;

type Rounding = 'd' | 'n' | 'f' | 'c' | 'u';
type RawMpfValue = { sign: number; man: bigint; exp: number; bc: number };
const raw = (sign: number, man: bigint, exp: number, bc: number): RawMpfValue => ({ sign, man, exp, bc });
const zeroRaw = () => raw(0, 0n, 0, 0);

test('mpmathLogRepr matches upstream mpmath at requested dps', () => {
  const cases: Array<[number, number, number, string]> = [
    [20, 10, 2, "mpf('1.3027')"],
    [2, 10, 15, "mpf('0.30102999566398114')"],
    [1, 10, 5, "mpf('0.0')"],
    [0, 10, 5, "mpf('-inf')"],
    [2, 0, 5, "mpf('0.0')"],
    [0, 2, 5, "mpf('-inf')"],
    [1e300, 3, 10, "mpf('628.7709822804')"],
    [3e-300, 7, 8, "mpf('-354.42382383')"],
    [Math.SQRT2, 2, 15, "mpf('0.50000000000000011')"],
    [7.38905609893065, 2.718281828459045, 12, "mpf('2.0')"],
    [1.092235, 821, 6, "mpf('0.0131474193')"],
    [90970406.31431031, 85.956, 6, "mpf('4.11466599')"],
    [551, 0.685703, 2, "mpf('-16.719')"],
    [76416, 1.365654, 4, "mpf('36.08057')"],
    [221.08961, 0.934414, 7, "mpf('-79.58301258')"],
    [57091368.96467387, 68200269.47612077, 3, "mpf('0.98999')"],
    [63891346.89261877, 54774446.57095623, 2, "mpf('1.0078')"],
    [92344138.36388622, 24842658.485755682, 6, "mpf('1.07710576')"],
    [31996, 300.256, 3, "mpf('1.81812')"],
  ];
  for (const [value, base, dps, expected] of cases) {
    assert.equal(mpmathLogRepr(value, base, dps), expected, `${value}/${base}@${dps}`);
  }
  assert.equal(mpmathLogRepr(0, 0, 4), "mpf('nan')");
  assert.throws(() => mpmathLogRepr(0, 1, 4), /^Error$/);
  assert.equal(mpmathLogRepr(-1, 0, 4), "mpc(real='0.0', imag='0.0')");
  assert.equal(mpmathLogRepr(-2, 10, 5), "mpc(real='0.30102968', imag='1.3643761')");
  assert.equal(mpmathLogRepr(0, -1, 4), "mpc(real='nan', imag='+inf')");
  assert.equal(mpmathLogRepr(-1, -1, 4), "mpc(real='1.0', imag='0.0')");
  assert.throws(() => mpmathLogRepr(100, 1, 5), /^Error$/);
  assert.throws(() => mpmathLogRepr(100, 1.0000000000000001, 5), /^Error$/);
});

test('dpsToPrec converts decimal precision to bits like mpmath', () => {
  assert.equal(dpsToPrec(0), 3);
  assert.equal(dpsToPrec(1), 7);
  assert.equal(dpsToPrec(2), 10);
  assert.equal(dpsToPrec(3), 13);
  assert.equal(dpsToPrec(4), 17);
  assert.equal(dpsToPrec(5), 20);
  assert.equal(dpsToPrec(15), 53);
  assert.equal(dpsToPrec(16), 56);
  assert.equal(dpsToPrec(50), 169);
});

test('internal fixed-point primitives cover rounding modes and special branches', () => {
  // fromFloat: zero, subnormal, negative, and normal values.
  assert.equal(fromFloat(0, 53).man, 0n);
  const subnormal = fromFloat(5e-324, 53);
  assert.equal(subnormal.man, 1n);
  assert.equal(subnormal.exp, -1074);
  assert.equal(fromFloat(-2, 10).sign, 1);
  assert.throws(() => fromFloat(Infinity, 53), /non-finite value/);
  assert.throws(() => fromFloat(Number.NaN, 53), /non-finite value/);

  // normalize1 rounding modes via mpfLog on values that need rounding.
  assert.equal(toStr(mpfLog(fromFloat(20, 53), 12, 'd'), 6), '2.99512');
  assert.equal(toStr(mpfLog(fromFloat(20, 53), 12, 'n'), 6), '2.99609');
  for (const rounding of ['f', 'u', 'c'] as const) {
    const out = mpfLog(fromFloat(20, 53), 12, rounding);
    assert.ok(out.man > 0n);
    assert.equal(typeof toStr(out, 6), 'string');
  }
  assert.equal(mpfLog(fromFloat(1, 53), 10, 'n').man, 0n);
  assert.deepEqual(mpfLog(fromFloat(8, 53), 10, 'n'), { sign: 0, man: 133n, exp: -6, bc: 8 });
  assert.deepEqual(mpfLog(fromFloat(2, 53), 20, 'n'), { sign: 0, man: 726817n, exp: -20, bc: 20 });
  assert.throws(() => mpfLog({ sign: 1, man: 1n, exp: 0, bc: 1 }, 10, 'n'), /negative number/);
  assert.equal(mpfLog(fromFloat(0, 53), 10, 'n').man, 0n);
  assert.throws(() => mpfLog({ sign: 1, man: 0n, exp: 0, bc: 0 }, 10, 'n'), /negative number/);

  // Cancellation near 1 exercises mpfPerturb with and without pushing the
  // significand away from the perturbation direction.
  const nearOne = fromFloat(1 + 2 ** -52, 53);
  assert.deepEqual(mpfLog(nearOne, 10, 'n'), { sign: 0, man: 1n, exp: -52, bc: 1 });
  assert.deepEqual(mpfLog(nearOne, 10, 'd'), { sign: 0, man: 1n, exp: -52, bc: 1 });
  assert.deepEqual(mpfLog(nearOne, 10, 'u'), { sign: 0, man: 513n, exp: -61, bc: 10 });
  assert.deepEqual(mpfLog(nearOne, 10, 'c'), { sign: 0, man: 513n, exp: -61, bc: 10 });

  // Large exponent path with a tiny precision uses the ln2 shortcut.
  const huge = { sign: 0, man: 3n, exp: 2 ** 30, bc: 2 };
  assert.deepEqual(mpfLog(huge, 5, 'n'), { sign: 0, man: 11n, exp: 26, bc: 4 });

  // Precision beyond the Taylor branch falls back without a giant series.
  const fallback = mpfLog(fromFloat(3, 53), 2501, 'n');
  assert.ok(fallback.man > 0n);

  // mpfDiv branches: zero divisor, zero dividend, unit divisor, exact and inexact quotients.
  assert.throws(() => mpfDiv(fromFloat(1, 53), { sign: 0, man: 0n, exp: 0, bc: 0 }, 10, 'n'), /^Error$/);
  assert.equal(mpfDiv({ sign: 0, man: 0n, exp: 0, bc: 0 }, fromFloat(1, 53), 10, 'n').man, 0n);
  assert.deepEqual(mpfDiv({ sign: 0, man: 5n, exp: 3, bc: 3 }, { sign: 0, man: 1n, exp: 1, bc: 1 }, 10, 'n'),
    { sign: 0, man: 5n, exp: 2, bc: 3 });
  assert.deepEqual(mpfDiv({ sign: 0, man: 6n, exp: 0, bc: 3 }, { sign: 0, man: 3n, exp: 0, bc: 2 }, 10, 'n'),
    { sign: 0, man: 1n, exp: 1, bc: 1 });
  assert.deepEqual(mpfDiv({ sign: 0, man: 7n, exp: 0, bc: 3 }, { sign: 0, man: 3n, exp: 0, bc: 2 }, 10, 'n'),
    { sign: 0, man: 597n, exp: -8, bc: 10 });

  assert.ok(ln2Fixed(20) > 0n);
  assert.ok(logTaylorCached(3n << 29n, 30) > 0n);
});

test('toStr mirrors mpmath fixed-point rendering branches', () => {
  assert.equal(toStr({ sign: 0, man: 0n, exp: 0, bc: 0 }, 3), '0.0');
  assert.equal(toStr({ sign: 0, man: 0n, exp: 0, bc: 0 }, 0), '.0');
  assert.equal(toStr({ sign: 1, man: 0n, exp: 1, bc: 1 }, 3), '-inf');
  assert.equal(toStr({ sign: 0, man: 0n, exp: 1, bc: 1 }, 3), '+inf');
  assert.equal(internalToStr(mpfLog(fromFloat(20, 53), 53, 'n'), 0), '.0e+0');
  assert.equal(internalToStr(fromFloat(-1.25, 53), 5), '-1.25');
  assert.equal(internalToStr(mpfLog(fromFloat(2, 53), 20, 'n'), 18), '0.693146705627441406');
  assert.equal(internalToStr({ sign: 0, man: (10n ** 6n) - 1n, exp: 0, bc: 20 }, 5), '1.0e+6');
  assert.equal(internalToStr({ sign: 1, man: 1234n, exp: 20, bc: 11 }, 4), '-1.294e+9');
  assert.equal(internalToStr({ sign: 0, man: 1234n, exp: -20, bc: 11 }, 4), '0.001177');
  assert.throws(() => internalToStr({ sign: 0, man: 1n, exp: 4000, bc: 1 }, 4),
    /decimal exponent outside supported range/);
});


test('raw mpf bit helpers, rounding and normalization match Python mpmath', () => {
  assert.equal(bitLength(0n), 0);
  assert.equal(bitLength(1n), 1);
  assert.equal(bitLength(255n), 8);
  assert.equal(isqrtBig(0n), 0n);
  assert.equal(isqrtBig(1n), 1n);
  assert.equal(isqrtBig(2n), 1n);
  assert.equal(isqrtBig(15n), 3n);
  assert.equal(isqrtBig(16n), 4n);
  assert.equal(pyRoundHalfEven(2.4), 2);
  assert.equal(pyRoundHalfEven(2.6), 3);
  assert.equal(pyRoundHalfEven(2.5), 2);
  assert.equal(pyRoundHalfEven(3.5), 4);

  assert.deepEqual(normalize(0, 0n, 0, 0, 10, 'd'), raw(0, 0n, 0, 0));
  assert.deepEqual(normalize(0, 1n, 0, 1, 0, 'd'), raw(0, 0n, 0, 0));
  assert.deepEqual(normalize(0, 2n, 0, 2, 10, 'd'), raw(0, 1n, 1, 1));
  const normalizeCases: Array<[[Rounding, number], RawMpfValue]> = [
    [['d', 0], raw(0, 1n, 3, 1)],
    [['n', 0], raw(0, 3n, 2, 2)],
    [['f', 0], raw(0, 1n, 3, 1)],
    [['f', 1], raw(1, 3n, 2, 2)],
    [['c', 0], raw(0, 3n, 2, 2)],
    [['c', 1], raw(1, 1n, 3, 1)],
    [['u', 0], raw(0, 3n, 2, 2)],
    [['u', 1], raw(1, 3n, 2, 2)],
  ];
  for (const [[mode, sign], expected] of normalizeCases) {
    assert.deepEqual(normalize(sign, 11n, 0, 4, 2, mode), expected, `normalize ${mode} ${sign}`);
    assert.deepEqual(normalize1(sign, 11n, 0, 4, 2, mode), expected, `normalize1 ${mode} ${sign}`);
  }
  assert.deepEqual(normalize1(0, 0n, 0, 0, 10, 'd'), raw(0, 0n, 0, 0));
  assert.deepEqual(normalize1(0, 1n, 0, 1, 0, 'd'), raw(0, 0n, 0, 0));
  assert.deepEqual(normalize1(0, 5n, 0, 3, 2, 'd'), raw(0, 1n, 2, 1));
  assert.deepEqual(normalize1(0, 8n, 0, 4, 2, 'd'), raw(0, 1n, 3, 1));
  assert.deepEqual(normalize1(0, 4n, 0, 3, 2, 'd'), raw(0, 1n, 2, 1));

  assert.deepEqual(fromManExp(0n, 0, 0), raw(0, 0n, 0, 0));
  assert.deepEqual(fromManExp(0n, 0, 10), raw(0, 0n, 0, 0));
  assert.deepEqual(fromManExp(8n, 0, 0), raw(0, 1n, 3, 1));
  assert.deepEqual(fromManExp(3n, 0, 0), raw(0, 3n, 0, 2));
  assert.deepEqual(fromManExp(-8n, 5, 0), raw(1, 1n, 8, 1));
  assert.deepEqual(fromManExp(5n, 0, 2, 'd'), raw(0, 1n, 2, 1));
  assert.deepEqual(fromFloat(-5e-324, 53), raw(1, 1n, -1074, 1));
});

test('mpf arithmetic raw primitives mirror upstream representations', () => {
  const z = zeroRaw();
  const p3 = raw(0, 3n, 0, 2);
  const n3 = raw(1, 3n, 0, 2);
  assert.deepEqual(mpfPos(z, 10, 'n'), z);
  assert.deepEqual(mpfPos(raw(0, 0n, 1, 0), 10, 'n'), raw(0, 0n, 1, 0));
  assert.deepEqual(mpfPos(p3, 0, 'n'), p3);
  assert.deepEqual(mpfPos(p3, 10, 'n'), p3);

  assert.deepEqual(mpfAdd(z, z, 10, 'n'), z);
  assert.deepEqual(mpfAdd(z, p3, 10, 'n'), p3);
  assert.deepEqual(mpfAdd(p3, z, 10, 'n'), p3);
  assert.deepEqual(mpfAdd(p3, n3, 10, 'n'), z);
  assert.deepEqual(mpfAdd(p3, raw(1, 5n, 0, 3), 10, 'n'), raw(1, 1n, 1, 1));
  assert.deepEqual(mpfAdd(n3, raw(0, 1n, 1, 1), 10, 'n'), raw(1, 1n, 0, 1));
  assert.deepEqual(mpfAdd(p3, p3, 10, 'n'), raw(0, 3n, 1, 2));
  assert.deepEqual(mpfAdd(p3, p3, 10, 'd'), raw(0, 3n, 1, 2));

  assert.deepEqual(mpfPerturb(p3, 0, 10, 'n'), p3);
  assert.deepEqual(mpfPerturb(p3, 0, 10, 'd'), p3);
  assert.deepEqual(mpfPerturb(p3, 1, 10, 'd'), raw(0, 767n, -8, 10));
  assert.deepEqual(mpfPerturb(p3, 0, 10, 'u'), raw(0, 769n, -8, 10));
  assert.deepEqual(mpfPerturb(p3, 1, 10, 'u'), p3);
  assert.deepEqual(mpfPerturb(n3, 0, 10, 'd'), raw(1, 767n, -8, 10));
  assert.deepEqual(mpfPerturb(n3, 1, 10, 'd'), n3);
  assert.deepEqual(mpfPerturb(n3, 0, 10, 'u'), n3);

  const wideDividend = raw(0, (1n << 20n) - 1n, 0, 20);
  assert.deepEqual(mpfDiv(wideDividend, raw(0, 3n, 0, 2), 5, 'n'), raw(0, 21n, 14, 5));
  assert.deepEqual(mpfMul(p3, p3, 10, 'd'), raw(0, 9n, 0, 4));
  assert.deepEqual(mpfPi(20, 'd'), raw(0, 823549n, -18, 20));
  assert.deepEqual(mpfPi(20, 'u'), raw(0, 411775n, -17, 19));
  assert.deepEqual(mpfPi(20, 'c'), raw(0, 411775n, -17, 19));
  assert.deepEqual(mpfPi(20, 'n'), raw(0, 411775n, -17, 19));
});

test('special-aware raw arithmetic covers nan and infinity algebra', () => {
  const z = zero();
  const p3 = raw(0, 3n, 0, 2);
  const infPos = RAW_INF(0);
  const infNeg = RAW_INF(1);
  assert.deepEqual(rawNeg(RAW_NAN()), RAW_NAN());
  assert.deepEqual(rawNeg(infPos), infNeg);
  assert.deepEqual(rawNeg(p3), raw(1, 3n, 0, 2));
  assert.deepEqual(rawPos(infPos, 10), infPos);
  assert.deepEqual(rawPos(z, 10), z);
  assert.deepEqual(rawPos(p3, 0), p3);
  assert.deepEqual(rawPos(p3, 10), p3);

  assert.deepEqual(rawAdd(RAW_NAN(), p3, 10, 'd'), RAW_NAN());
  assert.deepEqual(rawAdd(p3, RAW_NAN(), 10, 'd'), RAW_NAN());
  assert.deepEqual(rawAdd(infPos, infPos, 10, 'd'), infPos);
  assert.deepEqual(rawAdd(infPos, infNeg, 10, 'd'), RAW_NAN());
  assert.deepEqual(rawAdd(infPos, p3, 10, 'd'), infPos);
  assert.deepEqual(rawAdd(p3, infNeg, 10, 'd'), infNeg);
  assert.deepEqual(rawAdd(z, p3, 10, 'd'), p3);
  assert.deepEqual(rawAdd(p3, z, 10, 'd'), p3);
  assert.deepEqual(rawAdd(p3, p3, 10, 'd'), raw(0, 3n, 1, 2));

  assert.deepEqual(rawMul(RAW_NAN(), p3, 10, 'd'), RAW_NAN());
  assert.deepEqual(rawMul(p3, RAW_NAN(), 10, 'd'), RAW_NAN());
  assert.deepEqual(rawMul(infPos, z, 10, 'd'), RAW_NAN());
  assert.deepEqual(rawMul(z, infPos, 10, 'd'), RAW_NAN());
  assert.deepEqual(rawMul(infPos, p3, 10, 'd'), infPos);
  assert.deepEqual(rawMul(p3, infNeg, 10, 'd'), infNeg);
  assert.deepEqual(rawMul(z, p3, 10, 'd'), zero());
  assert.deepEqual(rawMul(p3, z, 10, 'd'), zero());
  assert.deepEqual(rawMul(p3, p3, 10, 'd'), raw(0, 9n, 0, 4));
  assert.deepEqual(rawSub(p3, p3, 10, 'd'), zero());
});

test('toStr handles zero-digit rounding, positive exponents and subnormal inputs', () => {
  assert.equal(toStr(fromFloat(5, 53), 0), '.0e+1');
  assert.equal(toStr(fromFloat(0.7, 53), 0), '.0e+0');
  assert.equal(toStr(fromFloat(1e20, 53), 5), '1.0e+20');
  assert.equal(toStr(fromFloat(1e-5, 53), 2), '1.0e-5');
});
