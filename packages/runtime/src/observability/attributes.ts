// Attribute helpers shared by engine instrumentation.
//
// Engine values (provider ids, tool names, workflow opcodes, error codes) are
// host-controlled strings. They become hook/telemetry attributes only after
// passing a closed-shape check, so one malformed value drops the attribute
// rather than the whole record.

const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** Coerce an engine value into a bounded, telemetry-safe code string. */
export function safeAttributeCode(value: unknown, fallback = 'unknown'): string {
  return typeof value === 'string' && SAFE_CODE.test(value) ? value : fallback;
}
