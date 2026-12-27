// Runtime credential placement for catalog operations.
//
// Ingest never stores credential values: it replaces `Authorization`,
// `X-API-Key` and `Cookie` headers with a typed auth descriptor
// (`{ type, headerName?, prefix?, secretRef, name?, in? }`) whose secretRef
// names an entry of the injected secret map (`$secrets.<NAME>`). The executor
// resolves that descriptor at call time, before the Staff Proxy is asked to
// authorize or dial: a missing, empty or malformed secret fails closed with
// `E_APISKILL_SECRET_MISSING` / `E_API_SKILL_INPUT` and no request bytes.
// Resolved header and query values never enter the trace, the evaluation
// digest or the audit: the Staff Proxy logs the URL without query and leaves
// headers out of every record.

import { API_SKILL_ERRORS, ApiSkillError, inputError, isObject, deepFreeze } from './internal.js';

export interface OperationAuthInjection {
  headers: Record<string, string>;
  query: Record<string, string>;
}

const SECRET_REF = /^\$secrets\.([A-Za-z_][A-Za-z0-9_]*)$/;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function secretValue(secretRef: unknown, secrets: Record<string, unknown>): string {
  if (typeof secretRef !== 'string') throw inputError('operation auth needs a $secrets.<NAME> secretRef');
  const match = SECRET_REF.exec(secretRef);
  if (match === null) throw inputError('operation auth secretRef must be $secrets.<NAME>');
  const name = match[1]!;
  if (!Object.prototype.hasOwnProperty.call(secrets, name)) {
    throw new ApiSkillError(API_SKILL_ERRORS.SECRET_MISSING, 'secret reference is not available', { ref: name });
  }
  const raw = secrets[name];
  if (typeof raw !== 'string' || raw === '') {
    throw new ApiSkillError(API_SKILL_ERRORS.SECRET_MISSING, 'secret reference is not available', { ref: name });
  }
  if (/[\r\n]/.test(raw)) {
    throw inputError('operation auth secret must be a single-line value', { ref: name });
  }
  return raw;
}

/**
 * Resolve one catalog operation's auth descriptor against the secret map into
 * request headers or a query parameter. Operations without auth resolve to
 * empty maps, so callers can always spread the result.
 */
export function resolveOperationAuth(
  operation: unknown,
  secrets: Record<string, unknown> = {},
): OperationAuthInjection {
  const headers: Record<string, string> = {};
  const query: Record<string, string> = {};
  if (!isObject(operation) || !isObject(operation.auth)) {
    return deepFreeze({ headers, query });
  }
  const auth = operation.auth;
  const value = secretValue(auth.secretRef, secrets);
  const prefix = typeof auth.prefix === 'string' && auth.prefix !== '' ? auth.prefix : null;
  const rendered = prefix === null ? value : `${prefix} ${value}`;
  const headerName = typeof auth.headerName === 'string' && auth.headerName !== '' ? auth.headerName : null;
  if (headerName !== null) {
    if (!HEADER_NAME.test(headerName)) {
      throw inputError('operation auth headerName is not a valid header token', { header: headerName });
    }
    headers[headerName] = rendered;
    return deepFreeze({ headers, query });
  }
  const field = typeof auth.name === 'string' && auth.name !== '' ? auth.name : null;
  if (field === null) {
    throw inputError('operation auth has no usable header, cookie or query placement');
  }
  if (auth.in === 'query') {
    query[field] = rendered;
    return deepFreeze({ headers, query });
  }
  if (auth.in === 'cookie') {
    headers.cookie = `${field}=${value}`;
    return deepFreeze({ headers, query });
  }
  if (auth.in === 'header') {
    if (!HEADER_NAME.test(field)) {
      throw inputError('operation auth headerName is not a valid header token', { header: field });
    }
    headers[field] = rendered;
    return deepFreeze({ headers, query });
  }
  throw inputError('operation auth has no usable header, cookie or query placement');
}
