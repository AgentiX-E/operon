// API-description ingestion: curl commands, Postman Collection v2.1, Insomnia
// v4 exports, OpenAPI 3.x documents, and sample request/response pairs
// normalize into one catalog IR (`operon.apiskill.catalog/v1`).
//
// The layer is pure: no network, no clock, no scheduler. Two invariants are
// non-negotiable and are enforced here rather than left to callers:
//
//   1. No literal credential reaches the catalog. `Authorization`, `X-API-Key`
//      and `Cookie` values (and curl `-u` / `-b` arguments) collapse into a
//      `$secrets.<NAME>` reference on the operation's `auth`.
//   2. Executable payloads are data-out only. Shell command substitutions and
//      Postman/Insomnia scripts are never parsed, copied, or executed; only
//      `{source, locator, kind, bytes}` is kept in `ignoredCode`.
//
// Operations merge on `(method, path shape)` where a `{param}` template
// segment matches a concrete segment such as `ord-100`; provenance arrays and
// missing metadata fill from later descriptors without overwriting stronger
// earlier ones.

import { hash } from '../hash.js';
import {
  API_SKILL_CATALOG_SCHEMA, inputError, isObject, upperSnake, deepFreeze,
} from './internal.js';
import { deriveSemantics } from './semantics.js';
import type { ApiCatalog, ApiCatalogOperation } from '../types.js';

const METHODS = ['GET', 'PUT', 'POST', 'DELETE', 'OPTIONS', 'HEAD', 'PATCH', 'TRACE'];
const PARAM_ORDER = ['path', 'query', 'header', 'cookie'];
const NON_PROD_HINT = /(sandbox|staging|stage|dev|test|localhost|127\.0\.0\.1|nonprod|non-prod|uat|qa)/i;
const SECRET_HEADERS = new Set(['authorization', 'x-api-key', 'cookie']);
const SOURCE_PRIORITY = Object.freeze({ override: 0, openapi: 1, insomnia: 2, postman: 3, curl: 4, sample: 5 } as const);

type Environment = 'non-prod' | 'prod';
type PathOrigin = 'declared' | 'sample';
type Source = 'curl' | 'postman' | 'insomnia' | 'openapi' | 'sample' | 'override';

interface Origin { url: string; source: Source; env: Environment }
interface IgnoredEntry { source: Source; locator: string; kind: string; bytes: number }
type HeaderPair = readonly [unknown, unknown];

type AuthConfig = {
  type: string;
  headerName?: string;
  prefix?: string;
  secretRef: string;
  name?: string;
  in?: string;
};

interface Parameter {
  name: string;
  in: string;
  required: boolean;
  schema: unknown;
  example?: unknown;
  description?: string;
}

interface ParamExtra {
  required?: boolean;
  schema?: unknown;
  example?: unknown;
  description?: string | undefined;
}

interface RequestBody { contentType: string; schema: unknown; example: unknown }
interface ResponseEntry { description: string; schema: unknown; example: unknown }
interface ServerEntry { url: string; environment: Environment }
interface ProvenanceEntry { source: Source; locator: string }

interface IngestOperation {
  operationId: string;
  method: string;
  pathTemplate: string;
  summary: string;
  description: string;
  tags: string[];
  parameters: Parameter[];
  requestBody: RequestBody | null;
  responses: Record<string, ResponseEntry>;
  auth: AuthConfig | null;
  servers: ServerEntry[];
  provenance: ProvenanceEntry[];
  explicitId: boolean;
  pathOrigin: PathOrigin;
}

interface ParseState {
  params: Parameter[];
  auth: AuthConfig | null;
  contentType: string | null;
}

interface ShellCommand { tokens: string[]; raw: string }

interface UrlParts { origin: string | null; pathTemplate: string; query: string }

const cap = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);
const isTemplate = (segment: string): boolean => /^\{[^}]+\}$/.test(segment);

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

/** Classify a base URL as `non-prod` or `prod`; an explicit extension wins. */
export function classifyEnvironment(url: string, explicit: unknown = null): Environment {
  if (explicit === 'prod' || explicit === 'non-prod') return explicit;
  return NON_PROD_HINT.test(String(url)) ? 'non-prod' : 'prod';
}

/** Normalize a path into `{param}` template form with one leading slash. */
export function normalizePathTemplate(rawPath: unknown): string {
  let path = String(rawPath).split('?')[0]!.trim().replace(/^https?:\/\/[^/]+/i, '');
  path = path.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, '{$1}');
  path = path.replace(/\{\{\s*(?:_\.\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, '{$1}');
  path = path.replace(/\/{2,}/g, '/');
  if (!path.startsWith('/')) path = `/${path}`;
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return path;
}

function deriveOperationId(method: string, pathTemplate: string): string {
  const stem = pathTemplate
    .split('/')
    .filter(Boolean)
    .map((segment) => {
      const inner = /^\{(.+)\}$/.exec(segment);
      const words = (inner ? inner[1]! : segment).split(/[^A-Za-z0-9]+/).filter(Boolean);
      return (inner ? 'By' : '') + words.map(cap).join('');
    })
    .join('');
  return `${method.toLowerCase()}${stem}`;
}

function makeParam(name: string, location: string, extra: ParamExtra = {}): Parameter {
  const param: Parameter = { name, in: location, required: extra.required === true, schema: extra.schema ?? { type: 'string' } };
  if (extra.example !== undefined) param.example = extra.example;
  if (extra.description !== undefined) param.description = extra.description;
  return param;
}

function makeBody(contentType: string, schema: unknown, example: unknown): RequestBody {
  return { contentType, schema: schema ?? null, example: example ?? null };
}

function pathParamNames(pathTemplate: string): string[] {
  return [...pathTemplate.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]!);
}

/** Split an absolute or root-relative URL into origin, path template, and query. */
function splitUrl(rawUrl: string, locator: string): UrlParts {
  let origin: string | null = null;
  let rest = rawUrl;
  const absolute = /^(https?):\/\/([^/]+)/i.exec(rawUrl);
  if (absolute) {
    origin = `${absolute[1]!.toLowerCase()}://${absolute[2]!}`;
    rest = rawUrl.slice(absolute[0].length) || '/';
  } else if (!rawUrl.startsWith('/')) {
    throw inputError(`URL must be absolute or root-relative: ${rawUrl}`, { locator });
  }
  const mark = rest.indexOf('?');
  const rawPath = mark >= 0 ? rest.slice(0, mark) : rest;
  const query = mark >= 0 ? rest.slice(mark + 1) : '';
  return { origin, pathTemplate: normalizePathTemplate(rawPath), query };
}

function parseQueryParams(query: string): Parameter[] {
  if (!query) return [];
  return query
    .split('&')
    .filter(Boolean)
    .map((pair) => {
      const eq = pair.indexOf('=');
      const name = eq >= 0 ? pair.slice(0, eq) : pair;
      const value = eq >= 0 ? pair.slice(eq + 1) : '';
      return makeParam(name, 'query', value === '' ? {} : { example: value });
    });
}

function parseBodyExample(text: unknown, contentType: unknown): unknown {
  if (text === null || text === undefined) return null;
  if (typeof text === 'object') return text;
  const raw = String(text);
  if (typeof contentType === 'string' && /json/i.test(contentType)) {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  return raw;
}

function authFromSecretHeader(name: string, value: string): AuthConfig {
  const lower = name.toLowerCase();
  if (lower === 'authorization') {
    const scheme = /^(bearer|basic)\s+/i.exec(value);
    const kind = scheme ? scheme[1]!.toLowerCase() : 'bearer';
    return {
      type: kind,
      headerName: 'Authorization',
      prefix: scheme ? cap(kind) : '',
      secretRef: kind === 'basic' ? '$secrets.BASIC_AUTH' : '$secrets.AUTHORIZATION',
    };
  }
  if (lower === 'x-api-key') return { type: 'apiKey', headerName: 'X-API-Key', secretRef: '$secrets.API_KEY' };
  return { type: 'apiKey', headerName: 'Cookie', secretRef: '$secrets.COOKIE' };
}

/**
 * Fold header pairs into parameters, body content type and auth. Credential
 * header values are consumed here and never stored anywhere else.
 */
function applyHeaderPairs(state: ParseState, pairs: readonly HeaderPair[]): void {
  for (const [rawName, rawValue] of pairs) {
    const name = String(rawName).trim();
    const lower = name.toLowerCase();
    const value = String(rawValue ?? '').trim();
    if (lower === 'content-type') {
      state.contentType = value;
      continue;
    }
    if (lower === 'accept') continue;
    if (SECRET_HEADERS.has(lower)) {
      if (!state.auth) state.auth = authFromSecretHeader(name, value);
      continue;
    }
    state.params.push(makeParam(name, 'header'));
  }
}

function headerPairsFromLines(lines: string[], locator: string): Array<[string, string]> {
  return lines.map((line): [string, string] => {
    const mark = line.indexOf(':');
    if (mark < 0) throw inputError(`header needs Name: value, got "${line}"`, { locator });
    return [line.slice(0, mark), line.slice(mark + 1).trim()];
  });
}

// ── curl ────────────────────────────────────────────────────────────────

function tokenizeShell(text: string): ShellCommand[] {
  const commands: ShellCommand[] = [];
  let tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let rawChars = '';
  let quote: string | null = null;
  const pushToken = (): void => {
    if (hasToken) {
      tokens.push(current);
      current = '';
      hasToken = false;
    }
  };
  const endCommand = (): void => {
    pushToken();
    const raw = rawChars.trim();
    rawChars = '';
    if (tokens.length > 0) commands.push({ tokens, raw });
    tokens = [];
  };
  for (let i = 0; i < text.length;) {
    const ch = text.charAt(i);
    rawChars += ch;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      hasToken = true;
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < text.length && '"\\$`'.includes(text.charAt(i + 1))) {
        current += text.charAt(i + 1);
        rawChars += text.charAt(i + 1);
        i += 2;
        continue;
      }
      if (ch === '"') quote = null;
      else current += ch;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < text.length) {
      const next = text.charAt(i + 1);
      rawChars += next;
      if (next !== '\n') {
        current += next;
        hasToken = true;
      }
      i += 2;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      pushToken();
      i += 1;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      endCommand();
      i += 1;
      continue;
    }
    if (ch === '&' && text.charAt(i + 1) === '&') {
      rawChars += '&';
      endCommand();
      i += 2;
      continue;
    }
    current += ch;
    hasToken = true;
    i += 1;
  }
  endCommand();
  return commands.filter((command) => command.tokens.length > 0);
}

/** True when a command contains a shell substitution outside single quotes. */
function hasShellSubstitution(raw: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charAt(i);
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === "'") {
      quote = "'";
      continue;
    }
    if (ch === '`' || (ch === '$' && raw.charAt(i + 1) === '(')) return true;
  }
  return false;
}

const CURL_VALUE_FLAGS = new Set([
  '-X', '--request', '-H', '--header', '-d', '--data', '--data-raw', '--data-binary',
  '--data-urlencode', '--data-ascii', '--url', '-u', '--user', '-b', '--cookie',
  '-F', '--form',
]);

function parseCurlCommand(command: ShellCommand, index: number, origins: Origin[], ignored: IgnoredEntry[]): IngestOperation[] {
  const { tokens, raw } = command;
  if (tokens[0] !== 'curl') return [];
  const locator = `curl:${index}`;
  if (hasShellSubstitution(raw)) {
    ignored.push({ source: 'curl', locator, kind: 'shell-substitution', bytes: Buffer.byteLength(raw, 'utf8') });
    return [];
  }
  let method: string | null = null;
  let url: string | null = null;
  let user: string | null = null;
  let cookie: string | null = null;
  let get = false;
  const headers: string[] = [];
  const data: string[] = [];
  const forms: string[] = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (CURL_VALUE_FLAGS.has(tok)) {
      i += 1;
      if (i >= tokens.length) throw inputError(`curl flag ${tok} needs a value`, { locator });
      const value = tokens[i]!;
      if (tok === '-X' || tok === '--request') method = value.toUpperCase();
      else if (tok === '-H' || tok === '--header') headers.push(value);
      else if (tok === '-d' || tok === '--data' || tok === '--data-raw' || tok === '--data-binary'
        || tok === '--data-urlencode' || tok === '--data-ascii') data.push(value);
      else if (tok === '--url') url = value;
      else if (tok === '-u' || tok === '--user') user = value;
      else if (tok === '-b' || tok === '--cookie') cookie = value;
      else if (tok === '-F' || tok === '--form') forms.push(value);
      continue;
    }
    if (tok === '-G' || tok === '--get') get = true;
    else if (!tok.startsWith('-') && url === null) url = tok;
  }
  if (url === null) throw inputError('curl command has no URL', { locator });
  if (method !== null && !METHODS.includes(method)) throw inputError(`unsupported HTTP method ${method}`, { locator });
  const parts = splitUrl(url, locator);
  const state: ParseState = { params: parseQueryParams(parts.query), auth: null, contentType: null };
  applyHeaderPairs(state, headerPairsFromLines(headers, locator));
  if (!state.auth) {
    if (user !== null) {
      state.auth = { type: 'basic', headerName: 'Authorization', prefix: 'Basic', secretRef: '$secrets.BASIC_AUTH' };
    } else if (cookie !== null) {
      state.auth = { type: 'apiKey', headerName: 'Cookie', secretRef: '$secrets.COOKIE' };
    }
  }
  for (const name of pathParamNames(parts.pathTemplate)) {
    state.params.push(makeParam(name, 'path', { required: true }));
  }
  let requestBody: RequestBody | null = null;
  if (forms.length > 0) {
    const example: Record<string, unknown> = {};
    for (const form of forms) {
      const eq = form.indexOf('=');
      example[eq >= 0 ? form.slice(0, eq) : form] = eq >= 0 ? form.slice(eq + 1) : '';
    }
    requestBody = makeBody(state.contentType ?? 'multipart/form-data', null, example);
  } else if (data.length > 0) {
    const joined = data.join('&');
    const contentType = state.contentType ?? 'application/x-www-form-urlencoded';
    requestBody = makeBody(contentType, null, parseBodyExample(joined, contentType));
  }
  const finalMethod = get ? 'GET' : method ?? (data.length > 0 || forms.length > 0 ? 'POST' : 'GET');
  const environment = classifyEnvironment(parts.origin ?? '');
  if (parts.origin !== null) origins.push({ url: parts.origin, source: 'curl', env: environment });
  return [{
    operationId: deriveOperationId(finalMethod, parts.pathTemplate),
    method: finalMethod,
    pathTemplate: parts.pathTemplate,
    summary: '',
    description: '',
    tags: [],
    parameters: state.params,
    requestBody,
    responses: {},
    auth: state.auth,
    servers: parts.origin === null ? [] : [{ url: parts.origin, environment }],
    provenance: [{ source: 'curl', locator }],
    explicitId: false,
    pathOrigin: 'sample',
  }];
}

function parseCurlText(text: unknown, index: number, origins: Origin[], ignored: IgnoredEntry[]): IngestOperation[] {
  if (typeof text !== 'string' || text.trim() === '') throw inputError(`curl descriptor ${index} must be a non-empty string`);
  const operations: IngestOperation[] = [];
  for (const command of tokenizeShell(text)) {
    operations.push(...parseCurlCommand(command, index, origins, ignored));
  }
  return operations;
}

// ── Postman v2.1 ────────────────────────────────────────────────────────

function postmanAuth(auth: unknown): AuthConfig | null {
  if (!isObject(auth) || typeof auth.type !== 'string') return null;
  const type = auth.type;
  if (type === 'bearer') {
    return { type: 'bearer', headerName: 'Authorization', prefix: 'Bearer', secretRef: '$secrets.POSTMAN_TOKEN' };
  }
  if (type === 'basic') {
    return { type: 'basic', headerName: 'Authorization', prefix: 'Basic', secretRef: '$secrets.BASIC_AUTH' };
  }
  if (type === 'apikey') {
    const rawEntries = auth.apikey;
    const entries: unknown[] = Array.isArray(rawEntries) ? rawEntries : [];
    const entry = entries.find((item) => isObject(item) && item.key === 'key');
    const headerName = isObject(entry) && typeof entry.value === 'string' && entry.value ? entry.value : 'X-API-Key';
    return { type: 'apiKey', headerName, secretRef: `$secrets.${upperSnake(headerName)}` };
  }
  if (type === 'noauth') return null;
  throw inputError(`unsupported postman auth type ${type}`);
}

function postmanBody(body: unknown, state: ParseState): RequestBody | null {
  if (!isObject(body) || typeof body.mode !== 'string') return null;
  const mode = body.mode;
  if (mode === 'raw') {
    const options = body.options;
    const rawOption = isObject(options) ? options.raw : undefined;
    const language = isObject(rawOption) ? rawOption.language : undefined;
    const contentType = state.contentType ?? (language === 'json' ? 'application/json' : 'text/plain');
    return makeBody(contentType, null, parseBodyExample(body.raw, contentType));
  }
  if (mode === 'urlencoded' || mode === 'formdata') {
    const example: Record<string, unknown> = {};
    const rawList = body[mode];
    const list: unknown[] = Array.isArray(rawList) ? rawList : [];
    for (const field of list) {
      if (isObject(field) && field.disabled !== true) example[String(field.key)] = field.value ?? '';
    }
    const contentType = state.contentType ?? (mode === 'formdata' ? 'multipart/form-data' : 'application/x-www-form-urlencoded');
    return makeBody(contentType, null, example);
  }
  return makeBody(state.contentType ?? 'application/octet-stream', null, null);
}

function postmanResponses(item: Record<string, unknown>, contentType: string | null): Record<string, ResponseEntry> {
  const out: Record<string, ResponseEntry> = {};
  if (!Array.isArray(item.response)) return out;
  const responses: unknown[] = item.response;
  for (const response of responses) {
    if (!isObject(response)) continue;
    const code = String(response.code ?? 200);
    out[code] = {
      description: typeof response.status === 'string' ? response.status : '',
      schema: null,
      example: parseBodyExample(response.body ?? null, contentType),
    };
  }
  return out;
}

function postmanUrlParts(rawUrl: string, variables: Map<string, unknown>, locator: string): UrlParts {
  let url = rawUrl;
  const lead = /^\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}(.*)$/.exec(url);
  if (lead) {
    const base = variables.get(lead[1]!);
    if (typeof base === 'string' && /^https?:\/\//i.test(base)) url = `${stripTrailingSlashes(base)}${lead[2]!}`;
  }
  return splitUrl(url, locator);
}

function postmanOperation(
  item: Record<string, unknown>,
  variables: Map<string, unknown>,
  collectionAuth: unknown,
  locator: string,
  origins: Origin[],
): IngestOperation {
  const request = item.request as Record<string, unknown>;
  const rawUrlPart = request.url;
  const urlRaw = typeof rawUrlPart === 'string'
    ? rawUrlPart
    : isObject(rawUrlPart) ? rawUrlPart.raw : null;
  if (typeof urlRaw !== 'string' || urlRaw === '') throw inputError('postman request needs a url', { locator });
  const parts = postmanUrlParts(urlRaw, variables, locator);
  const state: ParseState = { params: parseQueryParams(parts.query), auth: null, contentType: null };
  const rawHeaders = request.header;
  const pairs: HeaderPair[] = [];
  if (Array.isArray(rawHeaders)) {
    const headerList: unknown[] = rawHeaders;
    for (const header of headerList) {
      if (isObject(header) && header.disabled !== true) pairs.push([header.key, header.value]);
    }
  } else if (typeof rawHeaders === 'string') {
    pairs.push(...headerPairsFromLines(rawHeaders.split('\n').filter(Boolean), locator));
  } else if (rawHeaders !== undefined) {
    throw inputError('postman headers must be an array or a raw string', { locator });
  }
  applyHeaderPairs(state, pairs);
  for (const name of pathParamNames(parts.pathTemplate)) state.params.push(makeParam(name, 'path', { required: true }));
  const method = typeof request.method === 'string' ? request.method.toUpperCase() : 'GET';
  if (!METHODS.includes(method)) throw inputError(`unsupported HTTP method ${method}`, { locator });
  const auth = state.auth ?? postmanAuth(request.auth ?? collectionAuth);
  const requestBody = postmanBody(request.body, state);
  const rawDescription = request.description;
  const description = typeof rawDescription === 'string'
    ? rawDescription
    : isObject(rawDescription) && typeof rawDescription.content === 'string' ? rawDescription.content : '';
  const origin = parts.origin;
  const environment = classifyEnvironment(origin ?? '');
  if (origin !== null) origins.push({ url: origin, source: 'postman', env: environment });
  return {
    operationId: deriveOperationId(method, parts.pathTemplate),
    method,
    pathTemplate: parts.pathTemplate,
    summary: typeof item.name === 'string' ? item.name : '',
    description,
    tags: [],
    parameters: state.params,
    requestBody,
    responses: postmanResponses(item, state.contentType),
    auth,
    servers: origin === null ? [] : [{ url: origin, environment }],
    provenance: [{ source: 'postman', locator }],
    explicitId: false,
    pathOrigin: 'declared',
  };
}

function parsePostmanDoc(raw: unknown, index: number, origins: Origin[], ignored: IgnoredEntry[]): IngestOperation[] {
  if (!isObject(raw) || !isObject(raw.info) || !Array.isArray(raw.item)) {
    throw inputError(`postman descriptor ${index} needs info and an item array`);
  }
  const variables = new Map<string, unknown>();
  if (Array.isArray(raw.variable)) {
    const variableList: unknown[] = raw.variable;
    for (const variable of variableList) {
      if (isObject(variable) && typeof variable.key === 'string') variables.set(variable.key, variable.value ?? '');
    }
  }
  const recordEvents = (holder: unknown, locator: string): void => {
    if (!isObject(holder) || !Array.isArray(holder.event)) return;
    const events: unknown[] = holder.event;
    for (const event of events) {
      if (!isObject(event)) continue;
      const script = event.script;
      const exec = isObject(script) ? script.exec : undefined;
      if (Array.isArray(exec) && exec.length > 0) {
        const lines: unknown[] = exec;
        ignored.push({
          source: 'postman',
          locator,
          kind: 'event-script',
          bytes: lines.reduce((total: number, line: unknown) => total + Buffer.byteLength(String(line), 'utf8'), 0),
        });
      }
    }
  };
  recordEvents(raw, 'collection');
  const operations: IngestOperation[] = [];
  const items: unknown[] = raw.item;
  const walk = (itemList: unknown[], inheritedAuth: unknown): void => {
    for (const item of itemList) {
      if (!isObject(item)) throw inputError('postman item must be an object');
      const locator = `postman:${typeof item.name === 'string' ? item.name : String(item.id ?? operations.length)}`;
      recordEvents(item, locator);
      if (Array.isArray(item.item)) {
        const children: unknown[] = item.item;
        walk(children, item.auth ?? inheritedAuth);
        continue;
      }
      if (!isObject(item.request)) throw inputError('postman item needs a request', { locator });
      operations.push(postmanOperation(item, variables, item.auth ?? inheritedAuth, locator, origins));
    }
  };
  walk(items, raw.auth ?? null);
  return operations;
}

// ── Insomnia v4 ─────────────────────────────────────────────────────────

function explicitEnvironmentFromName(name: unknown): Environment | null {
  const lower = String(name).toLowerCase();
  if (/(non-prod|nonprod|sandbox|staging|stage|dev|test|uat|qa)/.test(lower)) return 'non-prod';
  if (/\bprod(uction)?\b/.test(lower)) return 'prod';
  return null;
}

function parseInsomniaDoc(raw: unknown, index: number, origins: Origin[], ignored: IgnoredEntry[]): IngestOperation[] {
  if (!isObject(raw) || !Array.isArray(raw.resources)) {
    throw inputError(`insomnia descriptor ${index} needs a resources array`);
  }
  const rawResources: unknown[] = raw.resources;
  if (!rawResources.every(isObject)) throw inputError(`insomnia descriptor ${index} resources must be objects`);
  const resources: Record<string, unknown>[] = rawResources.filter(isObject);
  const envData = new Map<string, unknown>();
  for (const resource of resources) {
    const data = resource.data;
    if (resource._type !== 'environment' || !isObject(data)) continue;
    const name = typeof resource.name === 'string' ? resource.name : '';
    const base = data.base_url;
    for (const [key, value] of Object.entries(data)) {
      if (typeof value === 'string' && !envData.has(key)) envData.set(key, value);
    }
    if (typeof base === 'string' && base.trim() !== '') {
      const url = stripTrailingSlashes(base);
      const env = classifyEnvironment(`${name} ${url}`, explicitEnvironmentFromName(name));
      origins.push({ url, source: 'insomnia', env });
    }
  }
  // Templates first: `{{ _.base_url }}` becomes the selected base URL, and every
  // other placeholder becomes a path template parameter.
  const operations: IngestOperation[] = [];
  let ordinal = 0;
  for (const resource of resources) {
    if (resource._type !== 'request') continue;
    ordinal += 1;
    const locator = `insomnia:${typeof resource.name === 'string' ? resource.name : String(ordinal)}`;
    const preRequestScript = resource.preRequestScript;
    if (typeof preRequestScript === 'string' && preRequestScript !== '') {
      ignored.push({ source: 'insomnia', locator, kind: 'pre-request-script', bytes: Buffer.byteLength(preRequestScript, 'utf8') });
    }
    const afterResponseScript = resource.afterResponseScript;
    if (typeof afterResponseScript === 'string' && afterResponseScript !== '') {
      ignored.push({ source: 'insomnia', locator, kind: 'after-response-script', bytes: Buffer.byteLength(afterResponseScript, 'utf8') });
    }
    const rawUrl = resource.url;
    if (typeof rawUrl !== 'string' || rawUrl === '') throw inputError('insomnia request needs a url', { locator });
    // Resolve environment placeholders that hold an absolute base URL; every
    // other `{{ _.var }}` placeholder becomes a `{var}` path parameter in
    // normalizePathTemplate.
    const filled = rawUrl.replace(/\{\{\s*(?:_\.\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (match, name) => {
      const value = envData.get(name);
      return typeof value === 'string' && /^https?:\/\//i.test(value) ? stripTrailingSlashes(value) : match;
    });
    const parts = splitUrl(filled, locator);
    const state: ParseState = { params: parseQueryParams(parts.query), auth: null, contentType: null };
    const pairs: HeaderPair[] = [];
    const rawHeaders = resource.headers;
    if (Array.isArray(rawHeaders)) {
      const headerList: unknown[] = rawHeaders;
      for (const header of headerList) if (isObject(header)) pairs.push([header.name, header.value]);
    }
    applyHeaderPairs(state, pairs);
    for (const name of pathParamNames(parts.pathTemplate)) state.params.push(makeParam(name, 'path', { required: true }));
    const rawParameters = resource.parameters;
    if (Array.isArray(rawParameters)) {
      const parameterList: unknown[] = rawParameters;
      for (const parameter of parameterList) {
        if (isObject(parameter) && typeof parameter.name === 'string' && parameter.name !== '') {
          state.params.push(makeParam(parameter.name, 'query', parameter.value === undefined || parameter.value === '' ? {} : { example: parameter.value }));
        }
      }
    }
    const method = typeof resource.method === 'string' ? resource.method.toUpperCase() : 'GET';
    if (!METHODS.includes(method)) throw inputError(`unsupported HTTP method ${method}`, { locator });
    let requestBody: RequestBody | null = null;
    const rawBody = resource.body;
    if (isObject(rawBody) && typeof rawBody.text === 'string' && rawBody.text !== '') {
      const contentType = typeof rawBody.mimeType === 'string' && rawBody.mimeType !== ''
        ? rawBody.mimeType : state.contentType ?? 'application/json';
      requestBody = makeBody(contentType, null, parseBodyExample(rawBody.text, contentType));
    }
    const environment = classifyEnvironment(parts.origin ?? '');
    if (parts.origin !== null) origins.push({ url: parts.origin, source: 'insomnia', env: environment });
    operations.push({
      operationId: deriveOperationId(method, parts.pathTemplate),
      method,
      pathTemplate: parts.pathTemplate,
      summary: typeof resource.name === 'string' ? resource.name : '',
      description: typeof resource.description === 'string' ? resource.description : '',
      tags: [],
      parameters: state.params,
      requestBody,
      responses: {},
      auth: state.auth,
      servers: parts.origin === null ? [] : [{ url: parts.origin, environment }],
      provenance: [{ source: 'insomnia', locator }],
      explicitId: false,
      pathOrigin: 'declared',
    });
  }
  return operations;
}

// ── OpenAPI 3.x ─────────────────────────────────────────────────────────

function derefAll(root: Record<string, unknown>): Record<string, unknown> {
  const active = new Set<string>();
  // Vendor extensions are opaque metadata: an external `$ref` inside one (for
  // example Spotify's `x-spotify-policy`) is not part of the API contract and
  // must not block ingestion of a valid document.
  const copyOpaque = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(copyOpaque);
    if (!isObject(node)) return node;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(node)) out[key] = copyOpaque(node[key]);
    return out;
  };
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!isObject(node)) return node;
    if (typeof node.$ref === 'string') {
      const ref = node.$ref;
      if (!ref.startsWith('#/')) throw inputError(`unsupported $ref ${ref}`);
      if (active.has(ref)) throw inputError(`cyclic $ref ${ref}`);
      const target = ref.slice(2).split('/')
        .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
        .reduce<unknown>((cursor, part) => (
          isObject(cursor) || Array.isArray(cursor) ? Reflect.get(cursor, part) : undefined
        ), root);
      if (target === undefined) throw inputError(`unresolved $ref ${ref}`);
      active.add(ref);
      const resolved = walk(target);
      active.delete(ref);
      return resolved;
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(node)) {
      out[key] = key.startsWith('x-') ? copyOpaque(node[key]) : walk(node[key]);
    }
    return out;
  };
  // A document-level $ref cycle must be rejected while the root stays in place.
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(root)) out[key] = walk(root[key]);
  return out;
}

function serverUrl(server: Record<string, unknown>): string {
  let url = typeof server.url === 'string' ? server.url : '';
  const variables = server.variables;
  if (isObject(variables)) {
    for (const [name, variable] of Object.entries(variables)) {
      if (isObject(variable) && typeof variable.default === 'string') url = url.replaceAll(`{${name}}`, variable.default);
    }
  }
  return stripTrailingSlashes(url);
}

function serverEntries(doc: Record<string, unknown>, _locator: string): ServerEntry[] {
  if (!Array.isArray(doc.servers)) return [];
  const serverList: unknown[] = doc.servers;
  return serverList
    .filter(isObject)
    .map((server) => {
      const url = serverUrl(server);
      const hint = server['x-operon-environment'] ?? null;
      const environment = classifyEnvironment(`${typeof server.description === 'string' ? server.description : ''} ${url}`, hint);
      return { url, environment };
    })
    .filter((entry) => entry.url !== '');
}

function openapiSecurity(doc: Record<string, unknown>, operation: Record<string, unknown>): AuthConfig | null {
  const requirements = operation.security ?? doc.security;
  if (!Array.isArray(requirements)) return null;
  const requirementList: unknown[] = requirements;
  for (const requirement of requirementList) {
    if (!isObject(requirement)) continue;
    const name = Object.keys(requirement)[0];
    if (name === undefined) continue;
    const components = doc.components;
    const schemes = isObject(components) ? components.securitySchemes : undefined;
    const scheme = isObject(schemes) ? schemes[name] : undefined;
    if (!isObject(scheme)) throw inputError(`unknown security scheme ${name}`);
    const secretRef = `$secrets.${upperSnake(name)}`;
    if (scheme.type === 'http') {
      const flavor = String(scheme.scheme ?? '').toLowerCase();
      if (flavor === 'basic') return { type: 'basic', headerName: 'Authorization', prefix: 'Basic', secretRef };
      return { type: 'bearer', headerName: 'Authorization', prefix: 'Bearer', secretRef };
    }
    if (scheme.type === 'apiKey') {
      const auth: AuthConfig = { type: 'apiKey', secretRef };
      if (typeof scheme.name === 'string' && scheme.name !== '') auth.name = scheme.name;
      if (typeof scheme.in === 'string') auth.in = scheme.in;
      if (scheme.in === 'header' && typeof scheme.name === 'string') auth.headerName = scheme.name;
      return auth;
    }
    return { type: 'bearer', headerName: 'Authorization', prefix: 'Bearer', secretRef };
  }
  return null;
}

function mediaExample(media: Record<string, unknown>): unknown {
  if (media.example !== undefined) return media.example;
  const examples = media.examples;
  if (isObject(examples)) {
    const first = Object.keys(examples).sort()[0];
    if (first !== undefined) {
      const entry = examples[first];
      if (isObject(entry) && entry.value !== undefined) return entry.value;
    }
  }
  const schema = media.schema;
  if (isObject(schema) && schema.example !== undefined) return schema.example;
  return null;
}

function openapiRequestBody(requestBody: unknown): RequestBody | null {
  if (!isObject(requestBody) || !isObject(requestBody.content)) return null;
  const content = requestBody.content;
  const types = Object.keys(content).sort();
  if (types.length === 0) return null;
  const contentType = types.includes('application/json') ? 'application/json' : types[0]!;
  const rawMedia = content[contentType];
  const media = isObject(rawMedia) ? rawMedia : {};
  return makeBody(contentType, isObject(media.schema) ? media.schema : null, mediaExample(media));
}

function openapiResponses(responses: unknown): Record<string, ResponseEntry> {
  const out: Record<string, ResponseEntry> = {};
  if (!isObject(responses)) return out;
  for (const code of Object.keys(responses).sort()) {
    const rawResponse = responses[code];
    const response = isObject(rawResponse) ? rawResponse : {};
    const rawContent = response.content;
    const content = isObject(rawContent) ? rawContent : {};
    const types = Object.keys(content).sort();
    const ct = types.includes('application/json') ? 'application/json' : types[0];
    const rawMedia = ct !== undefined ? content[ct] : undefined;
    const media = isObject(rawMedia) ? rawMedia : {};
    out[code] = {
      description: typeof response.description === 'string' ? response.description : '',
      schema: isObject(media.schema) ? media.schema : null,
      example: mediaExample(media),
    };
  }
  return out;
}

function openapiParameters(list: unknown): Parameter[] {
  const out: Parameter[] = [];
  if (!Array.isArray(list)) return out;
  const parameterList: unknown[] = list;
  for (const parameter of parameterList) {
    if (!isObject(parameter) || typeof parameter.name !== 'string' || typeof parameter.in !== 'string') continue;
    const parameterSchema = parameter.schema;
    const example = parameter.example !== undefined
      ? parameter.example
      : isObject(parameterSchema) && parameterSchema.example !== undefined ? parameterSchema.example : undefined;
    out.push(makeParam(parameter.name, parameter.in, {
      required: parameter.required === true || parameter.required === 'true',
      schema: isObject(parameterSchema) ? parameterSchema : undefined,
      example,
      description: typeof parameter.description === 'string' ? parameter.description : undefined,
    }));
  }
  return out;
}

function parseOpenApiDoc(raw: unknown, index: number, origins: Origin[], _ignored: IgnoredEntry[]): IngestOperation[] {
  if (!isObject(raw) || typeof raw.openapi !== 'string' || !raw.openapi.startsWith('3.') || !isObject(raw.paths)) {
    throw inputError(`openapi descriptor ${index} must be an OpenAPI 3.x document with paths`);
  }
  const doc = derefAll(raw);
  const rawInfo = raw.info;
  const locator = `openapi:${isObject(rawInfo) && typeof rawInfo.title === 'string' ? rawInfo.title : index}`;
  const servers = serverEntries(doc, locator);
  for (const server of servers) origins.push({ url: server.url, source: 'openapi', env: server.environment });
  const operations: IngestOperation[] = [];
  const paths = isObject(doc.paths) ? doc.paths : {};
  for (const rawPath of Object.keys(paths)) {
    const pathItem = paths[rawPath];
    if (!isObject(pathItem)) continue;
    for (const methodLower of ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']) {
      const operation = pathItem[methodLower];
      if (!isObject(operation)) continue;
      const method = methodLower.toUpperCase();
      // The server URL (including any base path such as `/3`) stays on the
      // environment; operation templates stay relative to it, so resolving
      // base + template never repeats the base path.
      const templatePath = normalizePathTemplate(rawPath);
      const rawOperationId = operation.operationId;
      const explicitOperationId = typeof rawOperationId === 'string' && rawOperationId !== ''
        ? rawOperationId
        : null;
      const operationId = explicitOperationId
        ?? deriveOperationId(method, templatePath);
      const params = openapiParameters(pathItem.parameters);
      params.push(...openapiParameters(operation.parameters));
      const auth = openapiSecurity(doc, operation);
      const rawTags: unknown[] = Array.isArray(operation.tags) ? operation.tags : [];
      operations.push({
        operationId,
        method,
        pathTemplate: templatePath,
        summary: typeof operation.summary === 'string' ? operation.summary : '',
        description: typeof operation.description === 'string' ? operation.description : '',
        tags: rawTags.filter((tag): tag is string => typeof tag === 'string'),
        parameters: params,
        requestBody: openapiRequestBody(operation.requestBody),
        responses: openapiResponses(operation.responses),
        auth,
        servers,
        provenance: [{ source: 'openapi', locator: `${locator}#paths.${rawPath}.${methodLower}` }],
        explicitId: explicitOperationId !== null,
        pathOrigin: 'declared',
      });
    }
  }
  return operations;
}

// ── Samples ─────────────────────────────────────────────────────────────

type RawSampleHeaders = Array<[unknown, unknown]>;
type RawRequestSection = { kind: 'request'; method: string; url: string; headers: RawSampleHeaders; body: string[] };
type RawResponseSection = { kind: 'response'; status: number; headers: RawSampleHeaders; body: string[] };
type RawSection = RawRequestSection | RawResponseSection;
type RawHttpRequest = { method: string; url: string; headers: RawSampleHeaders; body: string };
type RawHttpResponse = { status: number; body: string };
type ParsedRawHttp = { request: RawHttpRequest; response?: RawHttpResponse };

function parseRawHttp(text: string, locator: string): ParsedRawHttp {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let request: RawRequestSection | null = null;
  let response: RawResponseSection | null = null;
  let current: RawSection | null = null;
  let inBody = false;
  for (const line of lines) {
    const requestLine = /^([A-Z]+)\s+(\S+)\s+HTTP\/\d(?:\.\d)?\s*$/i.exec(line);
    const statusLine = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(line);
    if (requestLine) {
      const section: RawRequestSection = {
        kind: 'request',
        method: requestLine[1]!.toUpperCase(),
        url: requestLine[2]!,
        headers: [],
        body: [],
      };
      current = section;
      request = section;
      inBody = false;
      continue;
    }
    if (statusLine) {
      const section: RawResponseSection = {
        kind: 'response',
        status: Number(statusLine[1]!),
        headers: [],
        body: [],
      };
      current = section;
      response = section;
      inBody = false;
      continue;
    }
    if (current === null) continue;
    if (line === '') {
      inBody = true;
      continue;
    }
    if (inBody) {
      current.body.push(line);
    } else {
      const mark = line.indexOf(':');
      if (mark > 0) current.headers.push([line.slice(0, mark), line.slice(mark + 1).trim()]);
    }
  }
  if (request === null) throw inputError('raw HTTP sample has no request line', { locator });
  const out: ParsedRawHttp = { request: { method: request.method, url: request.url, headers: request.headers, body: request.body.join('\n') } };
  if (response !== null) out.response = { status: response.status, body: response.body.join('\n') };
  return out;
}

function normalizeSampleHeaders(headers: unknown): HeaderPair[] {
  if (headers === undefined) return [];
  if (isObject(headers)) return Object.entries(headers);
  if (Array.isArray(headers)) {
    const list: unknown[] = headers;
    return list.map((header): HeaderPair => (
      Array.isArray(header) ? [header[0], header[1]] : [
        (header as Record<string, unknown>).name,
        (header as Record<string, unknown>).value,
      ]
    ));
  }
  throw inputError('sample headers must be an object or pair array');
}

function parseSampleEntry(entry: unknown, index: number, origins: Origin[]): IngestOperation[] {
  const locator = `sample:${index}`;
  let request: Record<string, unknown>;
  let response: Record<string, unknown> | null = null;
  if (typeof entry === 'string') {
    const parsed = parseRawHttp(entry, locator);
    request = parsed.request;
    response = parsed.response ?? null;
  } else if (isObject(entry) && isObject(entry.request)) {
    request = entry.request;
    response = isObject(entry.response) ? entry.response : null;
  } else {
    throw inputError('a sample is raw HTTP text or { request, response }');
  }
  const url = request.url ?? request.path;
  if (typeof url !== 'string' || url === '') throw inputError('sample request needs a url or path', { locator });
  const method = typeof request.method === 'string' ? request.method.toUpperCase() : 'GET';
  if (!METHODS.includes(method)) throw inputError(`unsupported HTTP method ${method}`, { locator });
  const parts = splitUrl(url, locator);
  const state: ParseState = { params: parseQueryParams(parts.query), auth: null, contentType: null };
  applyHeaderPairs(state, normalizeSampleHeaders(request.headers));
  for (const name of pathParamNames(parts.pathTemplate)) state.params.push(makeParam(name, 'path', { required: true }));
  let requestBody: RequestBody | null = null;
  if (request.body !== undefined && request.body !== null && request.body !== '') {
    const contentType = state.contentType ?? 'application/json';
    requestBody = makeBody(contentType, null, parseBodyExample(request.body, contentType));
  }
  const responses: Record<string, ResponseEntry> = {};
  if (response !== null) {
    responses[String(response.status ?? 200)] = {
      description: '',
      schema: null,
      example: parseBodyExample(response.body ?? null, 'application/json'),
    };
  }
  const environment = classifyEnvironment(parts.origin ?? '');
  if (parts.origin !== null) origins.push({ url: parts.origin, source: 'sample', env: environment });
  return [{
    operationId: deriveOperationId(method, parts.pathTemplate),
    method,
    pathTemplate: parts.pathTemplate,
    summary: '',
    description: '',
    tags: [],
    parameters: state.params,
    requestBody,
    responses,
    auth: state.auth,
    servers: parts.origin === null ? [] : [{ url: parts.origin, environment }],
    provenance: [{ source: 'sample', locator }],
    explicitId: false,
    pathOrigin: 'sample',
  }];
}

// ── Merge and finalize ──────────────────────────────────────────────────

function samePathShape(basePath: string, incomingPath: string): boolean {
  const left = basePath.split('/');
  const right = incomingPath.split('/');
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const leftSegment = left[i]!;
    const rightSegment = right[i]!;
    if (leftSegment === rightSegment) continue;
    if (isTemplate(leftSegment) || isTemplate(rightSegment)) continue;
    return false;
  }
  return true;
}

function sameTemplateShape(basePath: string, incomingPath: string): boolean {
  const left = basePath.split('/');
  const right = incomingPath.split('/');
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const leftSegment = left[i]!;
    const rightSegment = right[i]!;
    if (leftSegment === rightSegment) continue;
    if (isTemplate(leftSegment) && isTemplate(rightSegment)) continue;
    return false;
  }
  return true;
}

function templateWeight(pathTemplate: string): number {
  return (pathTemplate.match(/\{/g) ?? []).length;
}

function mergeBody(base: RequestBody | null, incoming: RequestBody | null): RequestBody | null {
  if (!base) return incoming;
  if (!incoming) return base;
  return makeBody(
    base.contentType || incoming.contentType,
    base.schema ?? incoming.schema,
    base.example ?? incoming.example,
  );
}

function mergeResponses(base: Record<string, ResponseEntry>, incoming: Record<string, ResponseEntry>): Record<string, ResponseEntry> {
  const out: Record<string, ResponseEntry> = { ...base };
  for (const code of Object.keys(incoming)) {
    const next = incoming[code]!;
    const existing = out[code];
    if (existing === undefined) {
      out[code] = next;
      continue;
    }
    out[code] = {
      description: existing.description || next.description,
      schema: existing.schema ?? next.schema,
      example: existing.example ?? next.example,
    };
  }
  return out;
}

function mergeServers(base: ServerEntry[], incoming: ServerEntry[]): ServerEntry[] {
  const seen = new Map<string, ServerEntry>();
  for (const server of [...base, ...incoming]) seen.set(`${server.environment}|${server.url}`, server);
  return [...seen.values()];
}

function mergeProvenance(base: ProvenanceEntry[], incoming: ProvenanceEntry[]): ProvenanceEntry[] {
  const seen = new Map<string, ProvenanceEntry>();
  for (const entry of [...base, ...incoming]) seen.set(`${entry.source}|${entry.locator}`, entry);
  return [...seen.values()];
}

function mergeParameters(base: Parameter[], incoming: Parameter[]): Parameter[] {
  const out = base.slice();
  for (const parameter of incoming) {
    if (!out.some((existing) => existing.in === parameter.in && existing.name === parameter.name)) out.push(parameter);
  }
  return out;
}

function mergeOperations(base: IngestOperation, incoming: IngestOperation): IngestOperation {
  const explicit = !base.explicitId && incoming.explicitId;
  const tags = [...new Set([...base.tags, ...incoming.tags])].sort();
  return {
    operationId: explicit ? incoming.operationId : base.operationId,
    method: base.method,
    pathTemplate: templateWeight(incoming.pathTemplate) > templateWeight(base.pathTemplate)
      ? incoming.pathTemplate : base.pathTemplate,
    summary: base.summary || incoming.summary,
    description: base.description || incoming.description,
    tags,
    parameters: mergeParameters(base.parameters, incoming.parameters),
    requestBody: mergeBody(base.requestBody, incoming.requestBody),
    responses: mergeResponses(base.responses, incoming.responses),
    auth: base.auth ?? incoming.auth,
    servers: mergeServers(base.servers, incoming.servers),
    provenance: mergeProvenance(base.provenance, incoming.provenance),
    explicitId: base.explicitId || incoming.explicitId,
    pathOrigin: base.pathOrigin === 'declared' || incoming.pathOrigin === 'declared' ? 'declared' : 'sample',
  };
}

function mergeInto(operations: IngestOperation[], incoming: IngestOperation): void {
  let at = operations.findIndex((operation) => operation.method === incoming.method
    && operation.pathTemplate === incoming.pathTemplate);
  // A declared route (OpenAPI/Postman/Insomnia) names an exact path: two
  // declared siblings such as `/movie/popular` and `/movie/{movie_id}` are
  // different operations even though their shapes match. Only an observed
  // sample URL (curl/raw example) may fold into a templated route, and it
  // prefers the most templated candidate.
  if (at < 0) {
    let best = -1;
    let bestWeight = -1;
    for (let i = 0; i < operations.length; i += 1) {
      const operation = operations[i]!;
      if (operation.method !== incoming.method) continue;
      const compatible = incoming.pathOrigin === 'sample'
        ? samePathShape(operation.pathTemplate, incoming.pathTemplate)
        : sameTemplateShape(operation.pathTemplate, incoming.pathTemplate);
      if (!compatible) continue;
      const weight = templateWeight(operation.pathTemplate);
      if (weight > bestWeight) {
        best = i;
        bestWeight = weight;
      }
    }
    at = best;
  }
  if (at < 0) {
    operations.push(incoming);
    return;
  }
  operations[at] = mergeOperations(operations[at]!, incoming);
}

function finalizeOperation(operation: IngestOperation): ApiCatalogOperation {
  const parameters: Parameter[] = [];
  const seen = new Set<string>();
  for (const parameter of operation.parameters) {
    const key = `${parameter.in}:${parameter.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    parameters.push(parameter);
  }
  parameters.sort((left, right) => (PARAM_ORDER.indexOf(left.in) - PARAM_ORDER.indexOf(right.in))
    || left.name.localeCompare(right.name));
  const responses: Record<string, ResponseEntry> = {};
  for (const code of Object.keys(operation.responses).sort()) responses[code] = operation.responses[code]!;
  const finalized: Omit<ApiCatalogOperation, 'semantics'> = {
    operationId: operation.operationId,
    method: operation.method,
    pathTemplate: operation.pathTemplate,
    summary: operation.summary,
    description: operation.description,
    tags: operation.tags.slice().sort(),
    parameters,
    requestBody: operation.requestBody,
    responses,
    auth: operation.auth,
    servers: operation.servers.slice().sort((left, right) => left.environment.localeCompare(right.environment)
      || left.url.localeCompare(right.url)),
    provenance: operation.provenance
      .slice()
      .sort((left, right) => left.source.localeCompare(right.source) || left.locator.localeCompare(right.locator)),
  };
  return { ...finalized, semantics: deriveSemantics(finalized) };
}

function descriptorList(value: unknown, name: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw inputError(`${name} must be an array`);
  return value;
}

/**
 * Ingest any mixture of descriptor formats into one frozen catalog.
 * `input` keys: curl, postman, insomnia, openapi, samples, overrides.
 */
export function ingestApiSkill(input: unknown = {}): ApiCatalog {
  if (!isObject(input)) throw inputError('ingestApiSkill expects a descriptor map');
  const allowed = new Set(['curl', 'postman', 'insomnia', 'openapi', 'samples', 'overrides']);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw inputError(`unknown descriptor key ${key}`);
  }
  const lists = {
    openapi: descriptorList(input.openapi, 'openapi'),
    postman: descriptorList(input.postman, 'postman'),
    insomnia: descriptorList(input.insomnia, 'insomnia'),
    curl: descriptorList(input.curl, 'curl'),
    samples: descriptorList(input.samples, 'samples'),
  };
  const origins: Origin[] = [];
  const ignored: IgnoredEntry[] = [];
  const operations: IngestOperation[] = [];
  const add = (parsed: IngestOperation[]): void => {
    for (const operation of parsed) mergeInto(operations, operation);
  };
  lists.openapi.forEach((raw, index) => add(parseOpenApiDoc(raw, index, origins, ignored)));
  lists.postman.forEach((raw, index) => add(parsePostmanDoc(raw, index, origins, ignored)));
  lists.insomnia.forEach((raw, index) => add(parseInsomniaDoc(raw, index, origins, ignored)));
  lists.curl.forEach((text, index) => add(parseCurlText(text, index, origins, ignored)));
  lists.samples.forEach((entry, index) => add(parseSampleEntry(entry, index, origins)));

  const overrides = input.overrides;
  if (overrides !== undefined) {
    if (!isObject(overrides)) throw inputError('overrides must be an object');
    for (const name of Object.keys(overrides)) {
      if (name !== 'prod' && name !== 'non-prod') throw inputError(`unknown environment override ${name}`);
      const overrideValue = overrides[name];
      if (typeof overrideValue !== 'string' || overrideValue === '') {
        throw inputError(`override ${name} must be a non-empty URL string`);
      }
      origins.push({ url: stripTrailingSlashes(overrideValue), source: 'override', env: name });
    }
  }

  const environments: Record<Environment, { baseUrl: string | null; sources: string[] }> = {
    'non-prod': { baseUrl: null, sources: [] },
    prod: { baseUrl: null, sources: [] },
  };
  for (const name of ['non-prod', 'prod'] as const) {
    const entries = origins.filter((entry) => entry.env === name);
    if (entries.length === 0) continue;
    entries.sort((left, right) => (SOURCE_PRIORITY[left.source] - SOURCE_PRIORITY[right.source])
      || left.url.localeCompare(right.url));
    const first = entries[0]!;
    environments[name].baseUrl = first.url;
    environments[name].sources = [...new Set(entries.map((entry) => entry.source))].sort();
  }
  const finalOperations = operations.map((operation) => finalizeOperation(operation))
    .sort((left, right) => left.operationId.localeCompare(right.operationId)
      || left.method.localeCompare(right.method) || left.pathTemplate.localeCompare(right.pathTemplate));
  ignored.sort((left, right) => left.source.localeCompare(right.source)
    || left.locator.localeCompare(right.locator) || left.kind.localeCompare(right.kind));
  const catalog: ApiCatalog = {
    schema: API_SKILL_CATALOG_SCHEMA,
    operations: finalOperations,
    environments,
    sources: {
      curl: lists.curl.length,
      postman: lists.postman.length,
      insomnia: lists.insomnia.length,
      openapi: lists.openapi.length,
      samples: lists.samples.length,
    },
    ignoredCode: ignored,
    digest: '',
  };
  catalog.digest = hash({ operations: catalog.operations, environments: catalog.environments });
  return deepFreeze(catalog);
}
