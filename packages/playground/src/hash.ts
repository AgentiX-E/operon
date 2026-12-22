// Deterministic canonical JSON and a small stable digest for browser use.
//
// The client derives idempotency keys and answer ids from content, so it needs
// a canonical form that does not depend on key insertion order and a digest
// that exists without WebCrypto (synchronous, dependency-free). FNV-1a is not a
// security primitive and is never used as one: it only names a request.

const hex = (n: number): string => n.toString(16).padStart(8, '0');

export function canonical(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonical JSON cannot carry a non-finite number');
    return JSON.stringify(value);
  }
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item === undefined ? null : item)).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((k) => record[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(record[k])}`).join(',')}}`;
  }
  throw new TypeError('canonical JSON cannot carry this value');
}

/** FNV-1a 32-bit over the UTF-16 code units of the canonical form. */
export function digest(value: unknown): string {
  const text = canonical(value);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hex(hash);
}
