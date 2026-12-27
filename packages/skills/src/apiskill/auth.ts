// Runtime credential placement for catalog operations.
//
// Ingest never stores credential values: it replaces `Authorization`,
// `X-API-Key` and `Cookie` headers with a typed auth descriptor
// (`{ type, headerName?, prefix?, secretRef, name?, in? }`) whose secretRef
// names an entry of the injected secret map (`$secrets.<NAME>`). The executor
// resolves that descriptor at call time, before the Staff Proxy is asked to
// authorize or dial: a missing, empty or malformed secret fails closed with
// `E_APISKILL_SECRET_MISSING` / `E_API_SKILL_INPUT` and no request bytes.
//
// Three descriptor extensions keep the catalog free of values while matching
// gateway-class credential injection:
//   * a named credential registry (`{ credential: '<ID>' }` -> descriptor)
//     lets one host-held credential be rotated without editing the catalog;
//   * static header transforms (`operation.headers`) add non-credential
//     headers and may embed a registered credential with the placeholder
//     `${credentials.<ID>}`;
//   * credential-shaped header names stay reachable only through the auth
//     descriptor, never through a static transform.
//
// OAuth2 credentials are referenced the same way (`{ type: 'oauth2' }` in the
// registry); `prepareOperationAuth` asks the injected token source for a
// current access token before delegating to the synchronous resolver, so the
// catalog still carries no value and the token is resolved before the Staff
// Proxy is called.
//
// Environment-backed credentials (`{ type: 'environment_variable' }` in the
// registry, or an inline `{ type: 'environment_variable', variable }`
// descriptor) read a value from the host-injected `env` map instead of the
// secret map: the catalog names the variable, never its value. Header
// transforms accept `${env.<NAME>}` next to `${credentials.<ID>}`, and every
// resolution failure stays fail-closed before the Staff Proxy is dialled.
//
// Resolved header and query values never enter the trace, the evaluation
// digest or the audit: the Staff Proxy logs the URL without query and leaves
// headers out of every record.

import { API_SKILL_ERRORS, ApiSkillError, inputError, isObject, deepFreeze } from './internal.js';
import { dpopResourceHeaders, type DpopResourceSigner } from './dpop-resource.js';
import type { OperationTokenSource } from './oauth.js';

export interface OperationAuthInjection {
  headers: Record<string, string>;
  query: Record<string, string>;
}

/** Request binding for a DPoP-bound oauth2 credential: signer, method and target URL. */
export interface OperationDpopOptions {
  dpop: DpopResourceSigner;
  method: string;
  url: string;
  nonce?: string;
}

export interface OperationAuthOptions {
  credentials?: Record<string, unknown>;
  tokens?: Record<string, string>;
  oauth?: OperationTokenSource;
  env?: Record<string, unknown>;
  dpop?: OperationDpopOptions;
}

const SECRET_REF = /^\$secrets\.([A-Za-z_][A-Za-z0-9_]*)$/;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CREDENTIAL_ID = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TRANSFORM_PLACEHOLDER = /\$\{(?:credentials\.([A-Za-z_][A-Za-z0-9_.-]*)|env\.([A-Za-z_][A-Za-z0-9_]*))\}/g;
const RESERVED_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key',
]);

function credentialRegistry(options: unknown): Record<string, unknown> {
  if (!isObject(options)) throw inputError('operation auth options must be an object');
  if (options.credentials === undefined) return {};
  if (!isObject(options.credentials)) throw inputError('operation auth credentials must be an object');
  return options.credentials;
}

function envRegistry(options: OperationAuthOptions): Record<string, unknown> {
  if (options.env === undefined) return {};
  if (!isObject(options.env)) throw inputError('operation auth env must be an object');
  return options.env;
}

/**
 * Resolve one host environment variable. The variable name is the only value
 * ever echoed: an absent, empty or non-string variable is an unavailable
 * credential (`E_APISKILL_SECRET_MISSING` with `ref: <NAME>`), a multi-line
 * value or malformed name is `E_API_SKILL_INPUT`.
 */
function envValue(variable: unknown, env: Record<string, unknown>): string {
  if (typeof variable !== 'string' || !ENV_NAME.test(variable)) {
    throw inputError('environment variable name must be a valid identifier');
  }
  if (!Object.prototype.hasOwnProperty.call(env, variable)) {
    throw new ApiSkillError(API_SKILL_ERRORS.SECRET_MISSING, 'environment variable is not available', {
      ref: variable,
    });
  }
  const raw = env[variable];
  if (typeof raw !== 'string' || raw === '') {
    throw new ApiSkillError(API_SKILL_ERRORS.SECRET_MISSING, 'environment variable is not available', {
      ref: variable,
    });
  }
  if (/[\r\n]/.test(raw)) {
    throw inputError('environment variable must be a single-line value', { ref: variable });
  }
  return raw;
}

function credentialEntry(id: unknown, credentials: Record<string, unknown>): Record<string, unknown> {
  if (typeof id !== 'string' || !CREDENTIAL_ID.test(id)) {
    throw inputError('credential id must be a valid identifier');
  }
  if (!Object.prototype.hasOwnProperty.call(credentials, id)) {
    throw new ApiSkillError(API_SKILL_ERRORS.SECRET_MISSING, 'credential reference is not available', { ref: id });
  }
  const entry = credentials[id];
  if (!isObject(entry)) throw inputError('credential entry must be an object', { credential: id });
  if (entry.credential !== undefined) {
    throw inputError('credential entries cannot chain another credential id', { credential: id });
  }
  return entry;
}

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

function credentialSecret(
  id: string,
  secrets: Record<string, unknown>,
  credentials: Record<string, unknown>,
): string {
  const entry = credentialEntry(id, credentials);
  return secretValue(entry.secretRef, secrets);
}

function oauthToken(id: string, options: OperationAuthOptions): string {
  const tokens = options.tokens;
  if (tokens !== undefined && !isObject(tokens)) {
    throw inputError('operation auth tokens must be an object');
  }
  if (tokens === undefined || !Object.prototype.hasOwnProperty.call(tokens, id)) {
    throw new ApiSkillError(API_SKILL_ERRORS.SECRET_MISSING, 'oauth2 token is not available', { ref: id });
  }
  const raw = tokens[id];
  if (typeof raw !== 'string' || raw === '') {
    throw new ApiSkillError(API_SKILL_ERRORS.SECRET_MISSING, 'oauth2 token is not available', { ref: id });
  }
  if (/[\r\n]/.test(raw)) {
    throw inputError('operation auth token must be a single-line value', { ref: id });
  }
  return raw;
}

/**
 * Resolve one catalog operation's auth descriptor against the secret map and
 * an optional named credential registry into request headers or a query
 * parameter. Operations without auth resolve to empty maps, so callers can
 * always spread the result.
 */
export function resolveOperationAuth(
  operation: unknown,
  secrets: Record<string, unknown> = {},
  options: OperationAuthOptions = {},
): OperationAuthInjection {
  const headers: Record<string, string> = {};
  const query: Record<string, string> = {};
  if (!isObject(operation) || !isObject(operation.auth)) {
    return deepFreeze({ headers, query });
  }
  const credentials = credentialRegistry(options);
  const env = envRegistry(options);
  let auth = operation.auth;
  let value: string;
  let oauthId: string | null = null;
  if (auth.credential !== undefined) {
    for (const key of Object.keys(auth)) {
      if (key !== 'credential') {
        throw inputError('operation auth credential reference cannot carry inline fields');
      }
    }
    const id = auth.credential as string;
    auth = credentialEntry(id, credentials);
    if (auth.type === 'oauth2') {
      oauthId = id;
      value = oauthToken(id, options);
    } else if (auth.type === 'environment_variable') {
      if (auth.secretRef !== undefined) {
        throw inputError('environment_variable credential cannot carry secretRef', { credential: id });
      }
      value = envValue(auth.variable, env);
    } else {
      value = secretValue(auth.secretRef, secrets);
    }
  } else if (auth.type === 'oauth2') {
    throw inputError('oauth2 operation auth must reference a credential id');
  } else if (auth.type === 'environment_variable') {
    value = envValue(auth.variable, env);
  } else {
    value = secretValue(auth.secretRef, secrets);
  }
  if (auth.dpop !== undefined) {
    if (oauthId === null) {
      throw inputError('operation auth dpop flag requires an oauth2 credential reference');
    }
    if (typeof auth.dpop !== 'boolean') {
      throw inputError('operation auth dpop flag must be a boolean', { credential: oauthId });
    }
    if (auth.dpop) {
      if (auth.prefix !== undefined || auth.headerName !== undefined
        || auth.name !== undefined || auth.in !== undefined) {
        throw inputError('dpop oauth2 credential cannot override the Authorization placement', {
          credential: oauthId,
        });
      }
      const dpop = options.dpop;
      if (dpop === undefined) {
        throw new ApiSkillError(API_SKILL_ERRORS.SECRET_MISSING,
          'oauth2 dpop credential requires a dpop signer', { ref: oauthId });
      }
      if (!isObject(dpop)) throw inputError('operation auth dpop options must be an object');
      const bound = dpopResourceHeaders({
        dpop: dpop.dpop,
        accessToken: value,
        method: dpop.method,
        url: dpop.url,
        ...(dpop.nonce === undefined ? {} : { nonce: dpop.nonce }),
      });
      headers.authorization = bound.authorization;
      headers.dpop = bound.dpop;
      return deepFreeze({ headers, query });
    }
  }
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

/**
 * Resolve one catalog operation's static header transforms into concrete
 * request headers. A `${credentials.<ID>}` placeholder resolves the named
 * credential's secret value and a `${env.<NAME>}` placeholder resolves the
 * host environment variable; every other `${...}` form is rejected, as are
 * credential-shaped header names, which must go through the auth descriptor.
 */
export function resolveOperationHeaders(
  operation: unknown,
  secrets: Record<string, unknown> = {},
  options: OperationAuthOptions = {},
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!isObject(operation) || operation.headers === undefined || operation.headers === null) {
    return deepFreeze(headers);
  }
  if (!isObject(operation.headers)) throw inputError('operation headers must be an object');
  const credentials = credentialRegistry(options);
  const env = envRegistry(options);
  for (const [name, template] of Object.entries(operation.headers)) {
    if (!HEADER_NAME.test(name)) {
      throw inputError('operation header transform name is not a valid header token', { header: name });
    }
    if (RESERVED_HEADERS.has(name.toLowerCase())) {
      throw inputError('operation header transform cannot set credential headers', { header: name });
    }
    if (typeof template !== 'string') {
      throw inputError('operation header transform value must be a string', { header: name });
    }
    if (/[\r\n]/.test(template)) {
      throw inputError('operation header transform value must be a single line', { header: name });
    }
    const resolved = template.replace(TRANSFORM_PLACEHOLDER, (_match, id: string | undefined, variable: string | undefined) =>
      (id !== undefined ? credentialSecret(id, secrets, credentials) : envValue(variable, env)));
    if (resolved.includes('${')) {
      throw inputError('operation header transform has an invalid credential placeholder', { header: name });
    }
    headers[name] = resolved;
  }
  return deepFreeze(headers);
}

/**
 * Return the credential id when one catalog operation's auth is a single-field
 * `{ credential: '<ID>' }` reference to an `oauth2` registry entry, and
 * `null` for every other shape. The executor uses it to know which token a
 * 401 on this operation may force-refresh; malformed descriptors still fail
 * in `prepareOperationAuth` / `resolveOperationAuth`.
 */
export function oauth2CredentialId(operation: unknown, options: OperationAuthOptions = {}): string | null {
  if (!isObject(operation) || !isObject(operation.auth)) return null;
  const reference = operation.auth;
  if (reference.credential === undefined || Object.keys(reference).length !== 1) return null;
  const id = reference.credential;
  if (typeof id !== 'string' || !CREDENTIAL_ID.test(id)) return null;
  const credentials = credentialRegistry(options);
  if (!Object.prototype.hasOwnProperty.call(credentials, id)) return null;
  const entry = credentials[id];
  if (!isObject(entry) || entry.type !== 'oauth2' || entry.credential !== undefined) return null;
  return id;
}

/**
 * True only when one catalog operation's auth is a single-field reference to
 * an `oauth2` registry entry marked `dpop: true`. Malformed descriptors return
 * false and fail closed later in `prepareOperationAuth`.
 */
export function oauth2DpopCredential(operation: unknown, options: OperationAuthOptions = {}): boolean {
  const id = oauth2CredentialId(operation, options);
  if (id === null) return false;
  const entry = credentialRegistry(options)[id] as Record<string, unknown>;
  return entry.dpop === true;
}

const CREDENTIAL_REF = /\$\{credentials\.([A-Za-z_][A-Za-z0-9_.-]*)\}/g;

function normalizeHostName(host: string): string {
  let value = host.trim().toLowerCase();
  while (value.endsWith('.')) value = value.slice(0, -1);
  return value;
}

function matchesAllowedHost(pattern: string, host: string): boolean {
  if (pattern.startsWith('*.')) return host.endsWith(`.${pattern.slice(2)}`);
  return host === pattern;
}

function allowedHostsOf(id: string, entry: Record<string, unknown>): string[] | null {
  const raw = entry.allowedHosts;
  if (raw === undefined) return null;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw inputError('credential allowedHosts must be a non-empty array', { credential: id });
  }
  const patterns: string[] = [];
  for (const item of raw as unknown[]) {
    if (typeof item !== 'string') {
      throw inputError('credential allowedHosts entries must be strings', { credential: id });
    }
    const pattern = item.trim().toLowerCase();
    if (pattern === '' || /\s/.test(pattern)) {
      throw inputError('credential allowedHosts entries must be host patterns', { credential: id });
    }
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2);
      if (suffix === '' || suffix.includes('*') || suffix.startsWith('.') || suffix.endsWith('.')) {
        throw inputError('credential allowedHosts wildcard must be *.suffix', { credential: id });
      }
      patterns.push(pattern);
    } else {
      if (pattern.includes('*')) {
        throw inputError('credential allowedHosts supports only exact hosts or *.suffix wildcards', {
          credential: id,
        });
      }
      patterns.push(normalizeHostName(pattern));
    }
  }
  return patterns;
}

function operationCredentialIds(operation: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const add = (id: string): void => {
    if (!ids.includes(id)) ids.push(id);
  };
  const auth = operation.auth;
  if (isObject(auth) && typeof auth.credential === 'string' && CREDENTIAL_ID.test(auth.credential)) {
    add(auth.credential);
  }
  if (isObject(operation.headers)) {
    for (const template of Object.values(operation.headers)) {
      if (typeof template !== 'string') continue;
      for (const match of template.matchAll(CREDENTIAL_REF)) add(match[1] as string);
    }
  }
  return ids;
}

/**
 * Refuse an operation whose resolved target host is not bound to every
 * credential the operation references. A registry entry may declare
 * `allowedHosts` as exact hosts or `*.suffix` wildcards; a mismatch fails
 * closed with `E_EGRESS_NOT_WHITELISTED` (only the credential id and host in
 * details) and a malformed list is `E_API_SKILL_INPUT`. Credentials without
 * `allowedHosts` keep their previous origin-agnostic meaning.
 */
export function assertOperationCredentialHosts(
  operation: unknown,
  host: unknown,
  options: OperationAuthOptions = {},
): void {
  if (typeof host !== 'string' || host.trim() === '') {
    throw inputError('operation host must be a non-empty string');
  }
  if (!isObject(operation)) return;
  const ids = operationCredentialIds(operation);
  if (ids.length === 0) return;
  const normalizedHost = normalizeHostName(host);
  const credentials = credentialRegistry(options);
  for (const id of ids) {
    const patterns = allowedHostsOf(id, credentialEntry(id, credentials));
    if (patterns === null) continue;
    if (!patterns.some((pattern) => matchesAllowedHost(pattern, normalizedHost))) {
      throw new ApiSkillError(API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED,
        'credential is not authorized for this host', { credential: id, host: normalizedHost });
    }
  }
}

/**
 * Resolve one operation's auth, awaiting a refreshed access token through the
 * injected `oauth` source when the referenced credential entry is `oauth2`.
 * Non-oauth2 operations resolve synchronously through
 * `resolveOperationAuth`; every failure still happens before the Staff Proxy
 * is called.
 */
export async function prepareOperationAuth(
  operation: unknown,
  secrets: Record<string, unknown> = {},
  options: OperationAuthOptions = {},
): Promise<OperationAuthInjection> {
  if (isObject(operation) && isObject(operation.auth) && operation.auth.credential !== undefined) {
    const credentials = credentialRegistry(options);
    const reference = operation.auth;
    const id = reference.credential as string;
    const entry = credentialEntry(id, credentials);
    if (entry.type === 'oauth2') {
      const source = options.oauth;
      if (source === undefined) {
        throw new ApiSkillError(API_SKILL_ERRORS.SECRET_MISSING, 'oauth2 token source is not available', { ref: id });
      }
      if (!isObject(source) || typeof source.token !== 'function') {
        throw inputError('operation auth oauth source must expose token(credentialId)');
      }
      const value = await source.token(id);
      const tokens = options.tokens === undefined ? {} : options.tokens;
      if (!isObject(tokens)) throw inputError('operation auth tokens must be an object');
      return resolveOperationAuth(operation, secrets, { ...options, tokens: { ...tokens, [id]: value } });
    }
  }
  return resolveOperationAuth(operation, secrets, options);
}
