// Per-call argument digests for delegation permits (EBDP-shaped permits).
//
// A digest binds what a caller actually asks for -- method, effective target,
// path, non-credential query parameters and body -- into one deterministic
// `sha256:` value. Query parameters named in `redactQuery` (for example a
// query-placed OAuth2 token) are excluded, so a refreshed credential does not
// invalidate an approved permit while every argument edit does. The digest is
// what a permit list stores and what the egress policy compares: a call whose
// arguments were altered produces a different digest and is refused before
// any transfer. Credential values never enter the hashed payload.

import { inputError, isObject } from './internal.js';
import { hash } from '../hash.js';

export const ARGUMENT_DIGEST_PREFIX = 'sha256:';

function effectivePort(parsed: URL): number {
  if (parsed.port !== '') return Number(parsed.port);
  return parsed.protocol === 'https:' ? 443 : 80;
}

function normalizedBody(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw inputError('argument digest body must be JSON-serializable');
  }
  if (encoded === undefined) throw inputError('argument digest body must be JSON-serializable');
  return JSON.parse(encoded);
}

/**
 * Deterministic digest of one catalog operation call. Key order in the body
 * and query parameter order do not change the digest; method, host, effective
 * port, path, non-redacted query pairs and body all do.
 */
export function operationArgumentDigest(input: unknown): string {
  if (!isObject(input)) throw inputError('argument digest input must be an object');
  const method = input.method;
  if (typeof method !== 'string' || method.trim() === '') {
    throw inputError('argument digest method must be a non-empty string');
  }
  const rawUrl = input.url;
  if (typeof rawUrl !== 'string' || rawUrl === '') {
    throw inputError('argument digest url must be a non-empty string');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw inputError('argument digest url must be a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw inputError('argument digest url must be http or https');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw inputError('argument digest url cannot carry userinfo');
  }
  const redacted = new Set<string>();
  const rawRedact = input.redactQuery;
  if (rawRedact !== undefined) {
    if (!Array.isArray(rawRedact)) throw inputError('redactQuery must be an array of names');
    for (const name of rawRedact) {
      if (typeof name !== 'string' || name === '') {
        throw inputError('redactQuery must contain non-empty strings');
      }
      redacted.add(name);
    }
  }
  const pairs: [string, string][] = [];
  for (const [name, value] of parsed.searchParams) {
    if (!redacted.has(name)) pairs.push([name, value]);
  }
  pairs.sort((left, right) => (left[0] < right[0] ? -1
    : left[0] > right[0] ? 1
      : left[1] < right[1] ? -1
        : left[1] > right[1] ? 1 : 0));
  const payload = {
    schema: 'operon.apiskill.argument/v1',
    method: method.trim().toUpperCase(),
    host: parsed.hostname.toLowerCase(),
    port: effectivePort(parsed),
    path: parsed.pathname,
    query: pairs,
    body: normalizedBody(input.body),
  };
  return `${ARGUMENT_DIGEST_PREFIX}${hash(payload)}`;
}
