import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTraceparent, parseTraceparent } from '../dist/index.js';

const TRACE = 'a'.repeat(32);
const SPAN = 'b'.repeat(16);

test('parseTraceparent accepts only strict version 00 headers', () => {
  assert.deepEqual(parseTraceparent(`00-${TRACE}-${SPAN}-01`), {
    ok: true, traceId: TRACE, parentSpanId: SPAN, traceFlags: 1,
  });
  assert.deepEqual(parseTraceparent(`00-${TRACE}-${SPAN}-00`), {
    ok: true, traceId: TRACE, parentSpanId: SPAN, traceFlags: 0,
  });
  assert.deepEqual(parseTraceparent(3), { ok: false, code: 'E_TELEMETRY_TRACEPARENT', reason: 'not-string' });
  assert.deepEqual(parseTraceparent(`01-${TRACE}-${SPAN}-01`), {
    ok: false, code: 'E_TELEMETRY_TRACEPARENT', reason: 'malformed',
  });
  assert.deepEqual(parseTraceparent(`00-${TRACE}-${SPAN}`), {
    ok: false, code: 'E_TELEMETRY_TRACEPARENT', reason: 'malformed',
  });
  assert.deepEqual(parseTraceparent(`00-${'A'.repeat(32)}-${SPAN}-01`), {
    ok: false, code: 'E_TELEMETRY_TRACEPARENT', reason: 'malformed',
  });
  assert.deepEqual(parseTraceparent(`00-${'0'.repeat(32)}-${SPAN}-01`), {
    ok: false, code: 'E_TELEMETRY_TRACEPARENT', reason: 'zero-trace-id',
  });
  assert.deepEqual(parseTraceparent(`00-${TRACE}-${'0'.repeat(16)}-01`), {
    ok: false, code: 'E_TELEMETRY_TRACEPARENT', reason: 'zero-parent-id',
  });
});

test('formatTraceparent validates identifiers and defaults flags', () => {
  assert.equal(formatTraceparent({ traceId: TRACE, spanId: SPAN }), `00-${TRACE}-${SPAN}-01`);
  assert.equal(formatTraceparent({ traceId: TRACE, spanId: SPAN, traceFlags: 0 }), `00-${TRACE}-${SPAN}-00`);
  assert.equal(formatTraceparent({ traceId: TRACE, spanId: SPAN, traceFlags: 255 }), `00-${TRACE}-${SPAN}-ff`);
  assert.throws(() => formatTraceparent(null as never), /ids must be an object/);
  assert.throws(() => formatTraceparent({ traceId: 'short', spanId: SPAN }), /traceId must be/);
  assert.throws(() => formatTraceparent({ traceId: '0'.repeat(32), spanId: SPAN }), /traceId must be/);
  assert.throws(() => formatTraceparent({ traceId: TRACE, spanId: 'short' }), /spanId must be/);
  assert.throws(() => formatTraceparent({ traceId: TRACE, spanId: '0'.repeat(16) }), /spanId must be/);
  assert.throws(() => formatTraceparent({ traceId: TRACE, spanId: SPAN, traceFlags: 256 }), /traceFlags must be/);
  assert.throws(() => formatTraceparent({ traceId: TRACE, spanId: SPAN, traceFlags: 1.5 }), /traceFlags must be/);
});
