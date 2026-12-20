// JSON Canonicalization Scheme (RFC 8785) for deterministic signing payloads.
//
// Object properties are ordered by UTF-16 code units (the default string
// comparison), strings use the JSON escaping rules and numbers use the
// ECMAScript Number serialization that RFC 8785 prescribes. Anything that has
// no JSON representation is refused rather than dropped silently: a signature
// over a canonicalization that disagreed with the verifier would be worse than
// no signature at all.

import { inputError } from './internal.mjs';

function canonical(value, path) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value)) throw inputError(`JCS cannot encode non-finite number at ${path}`);
    return JSON.stringify(value);
  }
  if (type === 'string') return JSON.stringify(value);
  if (type !== 'object') throw inputError(`JCS cannot encode ${type} at ${path}`);
  if (Array.isArray(value)) {
    const items = [];
    for (let at = 0; at < value.length; at += 1) {
      if (value[at] === undefined) throw inputError(`JCS cannot encode undefined at ${path}[${at}]`);
      items.push(canonical(value[at], `${path}[${at}]`));
    }
    return `[${items.join(',')}]`;
  }
  const keys = Object.keys(value);
  for (const key of keys) {
    if (value[key] === undefined) throw inputError(`JCS cannot encode undefined at ${path}.${key}`);
  }
  const parts = [];
  for (const key of keys.slice().sort()) {
    parts.push(`${JSON.stringify(key)}:${canonical(value[key], `${path}.${key}`)}`);
  }
  return `{${parts.join(',')}}`;
}

/** Canonical JSON text of a JSON value; nested values are validated too. */
export function jcsStringify(value) {
  return canonical(value, '$');
}

/** UTF-8 bytes of the canonical JSON text, ready for signing or hashing. */
export function jcsBytes(value) {
  return Buffer.from(jcsStringify(value), 'utf8');
}
