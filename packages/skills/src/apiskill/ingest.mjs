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

import { hash } from '../hash.mjs';
import {
  API_SKILL_CATALOG_SCHEMA, inputError, isObject, upperSnake, deepFreeze,
} from './internal.mjs';
import { deriveSemantics } from './semantics.mjs';

const METHODS = ['GET', 'PUT', 'POST', 'DELETE', 'OPTIONS', 'HEAD', 'PATCH', 'TRACE'];
const PARAM_ORDER = ['path', 'query', 'header', 'cookie'];
const NON_PROD_HINT = /(sandbox|staging|stage|dev|test|localhost|127\.0\.0\.1|nonprod|non-prod|uat|qa)/i;
const SECRET_HEADERS = new Set(['authorization', 'x-api-key', 'cookie']);
const SOURCE_PRIORITY = Object.freeze({ override: 0, openapi: 1, insomnia: 2, postman: 3, curl: 4, sample: 5 });

const cap = (word) => word.charAt(0).toUpperCase() + word.slice(1);
const isTemplate = (segment) => /^\{[^}]+\}$/.test(segment);

function stripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

/** Classify a base URL as `non-prod` or `prod`; an explicit extension wins. */
export function classifyEnvironment(url, explicit = null) {
  if (explicit === 'prod' || explicit === 'non-prod') return explicit;
  return NON_PROD_HINT.test(String(url)) ? 'non-prod' : 'prod';
}

/** Normalize a path into `{param}` template form with one leading slash. */
export function normalizePathTemplate(rawPath) {
  let path = String(rawPath).split('?')[0].trim().replace(/^https?:\/\/[^/]+/i, '');
  path = path.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, '{$1}');
  path = path.replace(/\{\{\s*(?:_\.\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, '{$1}');
  path = path.replace(/\/{2,}/g, '/');
  if (!path.startsWith('/')) path = `/${path}`;
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return path;
}

function deriveOperationId(method, pathTemplate) {
  const stem = pathTemplate
    .split('/')
    .filter(Boolean)
    .map((segment) => {
      const inner = /^\{(.+)\}$/.exec(segment);
      const words = (inner ? inner[1] : segment).split(/[^A-Za-z0-9]+/).filter(Boolean);
      return (inner ? 'By' : '') + words.map(cap).join('');
    })
    .join('');
  return `${method.toLowerCase()}${stem}`;
}

function makeParam(name, location, extra = {}) {
  const param = { name, in: location, required: extra.required === true, schema: extra.schema ?? { type: 'string' } };
  if (extra.example !== undefined) param.example = extra.example;
  if (extra.description !== undefined) param.description = extra.description;
  return param;
}

function makeBody(contentType, schema, example) {
  return { contentType, schema: schema ?? null, example: example ?? null };
}

function pathParamNames(pathTemplate) {
  return [...pathTemplate.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
}

/** Split an absolute or root-relative URL into origin, path template, and query. */
function splitUrl(rawUrl, locator) {
  let origin = null;
  let rest = rawUrl;
  const absolute = /^(https?):\/\/([^/]+)/i.exec(rawUrl);
  if (absolute) {
    origin = `${absolute[1].toLowerCase()}://${absolute[2]}`;
    rest = rawUrl.slice(absolute[0].length) || '/';
  } else if (!rawUrl.startsWith('/')) {
    throw inputError(`URL must be absolute or root-relative: ${rawUrl}`, { locator });
  }
  const mark = rest.indexOf('?');
  const rawPath = mark >= 0 ? rest.slice(0, mark) : rest;
  const query = mark >= 0 ? rest.slice(mark + 1) : '';
  return { origin, pathTemplate: normalizePathTemplate(rawPath), query };
}

function parseQueryParams(query) {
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

function parseBodyExample(text, contentType) {
  if (text === null || text === undefined) return null;
  if (typeof text === 'object') return text;
  const raw = String(text);
  if (typeof contentType === 'string' && /json/i.test(contentType)) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

function authFromSecretHeader(name, value) {
  const lower = name.toLowerCase();
  if (lower === 'authorization') {
    const scheme = /^(bearer|basic)\s+/i.exec(value);
    const kind = scheme ? scheme[1].toLowerCase() : 'bearer';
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
function applyHeaderPairs(state, pairs) {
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

function headerPairsFromLines(lines, locator) {
  return lines.map((line) => {
    const mark = line.indexOf(':');
    if (mark < 0) throw inputError(`header needs Name: value, got "${line}"`, { locator });
    return [line.slice(0, mark), line.slice(mark + 1).trim()];
  });
}

// ── curl ────────────────────────────────────────────────────────────────

function tokenizeShell(text) {
  const commands = [];
  let tokens = [];
  let current = '';
  let hasToken = false;
  let rawChars = '';
  let quote = null;
  const pushToken = () => {
    if (hasToken) {
      tokens.push(current);
      current = '';
      hasToken = false;
    }
  };
  const endCommand = () => {
    pushToken();
    const raw = rawChars.trim();
    rawChars = '';
    if (tokens.length > 0) commands.push({ tokens, raw });
    tokens = [];
  };
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    rawChars += ch;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      hasToken = true;
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < text.length && '"\\$`'.includes(text[i + 1])) {
        current += text[i + 1];
        rawChars += text[i + 1];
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
      const next = text[i + 1];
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
    if (ch === '&' && text[i + 1] === '&') {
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
function hasShellSubstitution(raw) {
  let quote = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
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
    if (ch === '`' || (ch === '$' && raw[i + 1] === '(')) return true;
  }
  return false;
}

const CURL_VALUE_FLAGS = new Set([
  '-X', '--request', '-H', '--header', '-d', '--data', '--data-raw', '--data-binary',
  '--data-urlencode', '--data-ascii', '--url', '-u', '--user', '-b', '--cookie',
  '-F', '--form',
]);

function parseCurlCommand(command, index, origins, ignored) {
  const { tokens, raw } = command;
  if (tokens[0] !== 'curl') return [];
  const locator = `curl:${index}`;
  if (hasShellSubstitution(raw)) {
    ignored.push({ source: 'curl', locator, kind: 'shell-substitution', bytes: Buffer.byteLength(raw, 'utf8') });
    return [];
  }
  let method = null;
  let url = null;
  let user = null;
  let cookie = null;
  let get = false;
  const headers = [];
  const data = [];
  const forms = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (CURL_VALUE_FLAGS.has(tok)) {
      i += 1;
      if (i >= tokens.length) throw inputError(`curl flag ${tok} needs a value`, { locator });
      const value = tokens[i];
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
  const state = { params: parseQueryParams(parts.query), auth: null, contentType: null };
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
  let requestBody = null;
  if (forms.length > 0) {
    const example = {};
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

function parseCurlText(text, index, origins, ignored) {
  if (typeof text !== 'string' || text.trim() === '') throw inputError(`curl descriptor ${index} must be a non-empty string`);
  const operations = [];
  for (const command of tokenizeShell(text)) {
    operations.push(...parseCurlCommand(command, index, origins, ignored));
  }
  return operations;
}

// ── Postman v2.1 ────────────────────────────────────────────────────────

function postmanAuth(auth) {
  if (!isObject(auth) || typeof auth.type !== 'string') return null;
  if (auth.type === 'bearer') {
    return { type: 'bearer', headerName: 'Authorization', prefix: 'Bearer', secretRef: '$secrets.POSTMAN_TOKEN' };
  }
  if (auth.type === 'basic') {
    return { type: 'basic', headerName: 'Authorization', prefix: 'Basic', secretRef: '$secrets.BASIC_AUTH' };
  }
  if (auth.type === 'apikey') {
    const entry = Array.isArray(auth.apikey) ? auth.apikey.find((item) => isObject(item) && item.key === 'key') : null;
    const headerName = entry && typeof entry.value === 'string' && entry.value ? entry.value : 'X-API-Key';
    return { type: 'apiKey', headerName, secretRef: `$secrets.${upperSnake(headerName)}` };
  }
  if (auth.type === 'noauth') return null;
  throw inputError(`unsupported postman auth type ${auth.type}`);
}

function postmanBody(body, state) {
  if (!isObject(body) || typeof body.mode !== 'string') return null;
  if (body.mode === 'raw') {
    const contentType = state.contentType ?? (body.options?.raw?.language === 'json' ? 'application/json' : 'text/plain');
    return makeBody(contentType, null, parseBodyExample(body.raw, contentType));
  }
  if (body.mode === 'urlencoded' || body.mode === 'formdata') {
    const example = {};
    const list = Array.isArray(body[body.mode]) ? body[body.mode] : [];
    for (const field of list) {
      if (isObject(field) && field.disabled !== true) example[field.key] = field.value ?? '';
    }
    const contentType = state.contentType ?? (body.mode === 'formdata' ? 'multipart/form-data' : 'application/x-www-form-urlencoded');
    return makeBody(contentType, null, example);
  }
  return makeBody(state.contentType ?? 'application/octet-stream', null, null);
}

function postmanResponses(item, contentType) {
  const out = {};
  if (!Array.isArray(item.response)) return out;
  for (const response of item.response) {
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

function postmanUrlParts(rawUrl, variables, locator) {
  let url = rawUrl;
  const lead = /^\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}(.*)$/.exec(url);
  if (lead) {
    const base = variables.get(lead[1]);
    if (typeof base === 'string' && /^https?:\/\//i.test(base)) url = `${stripTrailingSlashes(base)}${lead[2]}`;
  }
  return splitUrl(url, locator);
}

function postmanOperation(item, variables, collectionAuth, locator, origins) {
  const request = item.request;
  const urlRaw = typeof request.url === 'string' ? request.url : isObject(request.url) ? request.url.raw : null;
  if (typeof urlRaw !== 'string' || urlRaw === '') throw inputError('postman request needs a url', { locator });
  const parts = postmanUrlParts(urlRaw, variables, locator);
  const state = { params: parseQueryParams(parts.query), auth: null, contentType: null };
  const rawHeaders = request.header;
  const pairs = [];
  if (Array.isArray(rawHeaders)) {
    for (const header of rawHeaders) {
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
  const description = typeof request.description === 'string'
    ? request.description
    : isObject(request.description) && typeof request.description.content === 'string' ? request.description.content : '';
  const environment = classifyEnvironment(parts.origin ?? '');
  if (parts.origin !== null) origins.push({ url: parts.origin, source: 'postman', env: environment });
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
    servers: parts.origin === null ? [] : [{ url: parts.origin, environment }],
    provenance: [{ source: 'postman', locator }],
    explicitId: false,
    pathOrigin: 'declared',
  };
}

function parsePostmanDoc(raw, index, origins, ignored) {
  if (!isObject(raw) || !isObject(raw.info) || !Array.isArray(raw.item)) {
    throw inputError(`postman descriptor ${index} needs info and an item array`);
  }
  const variables = new Map();
  if (Array.isArray(raw.variable)) {
    for (const variable of raw.variable) {
      if (isObject(variable) && typeof variable.key === 'string') variables.set(variable.key, variable.value ?? '');
    }
  }
  const recordEvents = (holder, locator) => {
    if (!Array.isArray(holder?.event)) return;
    for (const event of holder.event) {
      const exec = event?.script?.exec;
      if (Array.isArray(exec) && exec.length > 0) {
        ignored.push({
          source: 'postman',
          locator,
          kind: 'event-script',
          bytes: exec.reduce((total, line) => total + Buffer.byteLength(String(line), 'utf8'), 0),
        });
      }
    }
  };
  recordEvents(raw, 'collection');
  const operations = [];
  const walk = (items, inheritedAuth) => {
    for (const item of items) {
      if (!isObject(item)) throw inputError('postman item must be an object');
      const locator = `postman:${typeof item.name === 'string' ? item.name : String(item.id ?? operations.length)}`;
      recordEvents(item, locator);
      if (Array.isArray(item.item)) {
        walk(item.item, item.auth ?? inheritedAuth);
        continue;
      }
      if (!isObject(item.request)) throw inputError('postman item needs a request', { locator });
      operations.push(postmanOperation(item, variables, item.auth ?? inheritedAuth, locator, origins));
    }
  };
  walk(raw.item, raw.auth ?? null);
  return operations;
}

// ── Insomnia v4 ─────────────────────────────────────────────────────────

function explicitEnvironmentFromName(name) {
  const lower = String(name).toLowerCase();
  if (/(non-prod|nonprod|sandbox|staging|stage|dev|test|uat|qa)/.test(lower)) return 'non-prod';
  if (/\bprod(uction)?\b/.test(lower)) return 'prod';
  return null;
}

function parseInsomniaDoc(raw, index, origins, ignored) {
  if (!isObject(raw) || !Array.isArray(raw.resources)) {
    throw inputError(`insomnia descriptor ${index} needs a resources array`);
  }
  if (!raw.resources.every(isObject)) throw inputError(`insomnia descriptor ${index} resources must be objects`);
  const resources = raw.resources;
  const envData = new Map();
  for (const resource of resources) {
    if (resource._type !== 'environment' || !isObject(resource.data)) continue;
    const name = typeof resource.name === 'string' ? resource.name : '';
    const base = resource.data.base_url;
    for (const [key, value] of Object.entries(resource.data)) {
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
  const operations = [];
  let ordinal = 0;
  for (const resource of resources) {
    if (resource._type !== 'request') continue;
    ordinal += 1;
    const locator = `insomnia:${typeof resource.name === 'string' ? resource.name : String(ordinal)}`;
    if (typeof resource.preRequestScript === 'string' && resource.preRequestScript !== '') {
      ignored.push({ source: 'insomnia', locator, kind: 'pre-request-script', bytes: Buffer.byteLength(resource.preRequestScript, 'utf8') });
    }
    if (typeof resource.afterResponseScript === 'string' && resource.afterResponseScript !== '') {
      ignored.push({ source: 'insomnia', locator, kind: 'after-response-script', bytes: Buffer.byteLength(resource.afterResponseScript, 'utf8') });
    }
    if (typeof resource.url !== 'string' || resource.url === '') throw inputError('insomnia request needs a url', { locator });
    // Resolve environment placeholders that hold an absolute base URL; every
    // other `{{ _.var }}` placeholder becomes a `{var}` path parameter in
    // normalizePathTemplate.
    const filled = resource.url.replace(/\{\{\s*(?:_\.\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (match, name) => {
      const value = envData.get(name);
      return typeof value === 'string' && /^https?:\/\//i.test(value) ? stripTrailingSlashes(value) : match;
    });
    const parts = splitUrl(filled, locator);
    const state = { params: parseQueryParams(parts.query), auth: null, contentType: null };
    const pairs = [];
    if (Array.isArray(resource.headers)) {
      for (const header of resource.headers) if (isObject(header)) pairs.push([header.name, header.value]);
    }
    applyHeaderPairs(state, pairs);
    for (const name of pathParamNames(parts.pathTemplate)) state.params.push(makeParam(name, 'path', { required: true }));
    if (Array.isArray(resource.parameters)) {
      for (const parameter of resource.parameters) {
        if (isObject(parameter) && typeof parameter.name === 'string' && parameter.name !== '') {
          state.params.push(makeParam(parameter.name, 'query', parameter.value === undefined || parameter.value === '' ? {} : { example: parameter.value }));
        }
      }
    }
    const method = typeof resource.method === 'string' ? resource.method.toUpperCase() : 'GET';
    if (!METHODS.includes(method)) throw inputError(`unsupported HTTP method ${method}`, { locator });
    let requestBody = null;
    if (isObject(resource.body) && typeof resource.body.text === 'string' && resource.body.text !== '') {
      const contentType = typeof resource.body.mimeType === 'string' && resource.body.mimeType !== ''
        ? resource.body.mimeType : state.contentType ?? 'application/json';
      requestBody = makeBody(contentType, null, parseBodyExample(resource.body.text, contentType));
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

function derefAll(root) {
  const active = new Set();
  // Vendor extensions are opaque metadata: an external `$ref` inside one (for
  // example Spotify's `x-spotify-policy`) is not part of the API contract and
  // must not block ingestion of a valid document.
  const copyOpaque = (node) => {
    if (Array.isArray(node)) return node.map(copyOpaque);
    if (!isObject(node)) return node;
    const out = {};
    for (const key of Object.keys(node)) out[key] = copyOpaque(node[key]);
    return out;
  };
  const walk = (node) => {
    if (Array.isArray(node)) return node.map(walk);
    if (!isObject(node)) return node;
    if (typeof node.$ref === 'string') {
      const ref = node.$ref;
      if (!ref.startsWith('#/')) throw inputError(`unsupported $ref ${ref}`);
      if (active.has(ref)) throw inputError(`cyclic $ref ${ref}`);
      const target = ref.slice(2).split('/')
        .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
        .reduce((cursor, part) => (isObject(cursor) || Array.isArray(cursor) ? cursor[part] : undefined), root);
      if (target === undefined) throw inputError(`unresolved $ref ${ref}`);
      active.add(ref);
      const resolved = walk(target);
      active.delete(ref);
      return resolved;
    }
    const out = {};
    for (const key of Object.keys(node)) {
      out[key] = key.startsWith('x-') ? copyOpaque(node[key]) : walk(node[key]);
    }
    return out;
  };
  // A document-level $ref cycle must be rejected while the root stays in place.
  const out = {};
  for (const key of Object.keys(root)) out[key] = walk(root[key]);
  return out;
}

function serverUrl(server) {
  let url = typeof server.url === 'string' ? server.url : '';
  if (isObject(server.variables)) {
    for (const [name, variable] of Object.entries(server.variables)) {
      if (isObject(variable) && typeof variable.default === 'string') url = url.replaceAll(`{${name}}`, variable.default);
    }
  }
  return stripTrailingSlashes(url);
}

function serverEntries(doc, locator) {
  if (!Array.isArray(doc.servers)) return [];
  return doc.servers
    .filter(isObject)
    .map((server) => {
      const url = serverUrl(server);
      const hint = server['x-operon-environment'] ?? null;
      const environment = classifyEnvironment(`${typeof server.description === 'string' ? server.description : ''} ${url}`, hint);
      return { url, environment };
    })
    .filter((entry) => entry.url !== '');
}

function openapiSecurity(doc, operation) {
  const requirements = operation.security ?? doc.security;
  if (!Array.isArray(requirements)) return null;
  for (const requirement of requirements) {
    if (!isObject(requirement)) continue;
    const name = Object.keys(requirement)[0];
    if (name === undefined) continue;
    const scheme = isObject(doc.components) && isObject(doc.components.securitySchemes)
      ? doc.components.securitySchemes[name] : undefined;
    if (!isObject(scheme)) throw inputError(`unknown security scheme ${name}`);
    const secretRef = `$secrets.${upperSnake(name)}`;
    if (scheme.type === 'http') {
      const flavor = String(scheme.scheme ?? '').toLowerCase();
      if (flavor === 'basic') return { type: 'basic', headerName: 'Authorization', prefix: 'Basic', secretRef };
      return { type: 'bearer', headerName: 'Authorization', prefix: 'Bearer', secretRef };
    }
    if (scheme.type === 'apiKey') {
      const auth = { type: 'apiKey', secretRef };
      if (typeof scheme.name === 'string' && scheme.name !== '') auth.name = scheme.name;
      if (typeof scheme.in === 'string') auth.in = scheme.in;
      if (scheme.in === 'header' && typeof scheme.name === 'string') auth.headerName = scheme.name;
      return auth;
    }
    return { type: 'bearer', headerName: 'Authorization', prefix: 'Bearer', secretRef };
  }
  return null;
}

function mediaExample(media) {
  if (media.example !== undefined) return media.example;
  if (isObject(media.examples)) {
    const first = Object.keys(media.examples).sort()[0];
    if (first !== undefined && isObject(media.examples[first]) && media.examples[first].value !== undefined) {
      return media.examples[first].value;
    }
  }
  if (isObject(media.schema) && media.schema.example !== undefined) return media.schema.example;
  return null;
}

function openapiRequestBody(requestBody) {
  if (!isObject(requestBody) || !isObject(requestBody.content)) return null;
  const types = Object.keys(requestBody.content).sort();
  if (types.length === 0) return null;
  const contentType = types.includes('application/json') ? 'application/json' : types[0];
  const media = isObject(requestBody.content[contentType]) ? requestBody.content[contentType] : {};
  return makeBody(contentType, isObject(media.schema) ? media.schema : null, mediaExample(media));
}

function openapiResponses(responses) {
  const out = {};
  if (!isObject(responses)) return out;
  for (const code of Object.keys(responses).sort()) {
    const response = isObject(responses[code]) ? responses[code] : {};
    const content = isObject(response.content) ? response.content : {};
    const types = Object.keys(content).sort();
    const ct = types.includes('application/json') ? 'application/json' : types[0];
    const media = ct !== undefined && isObject(content[ct]) ? content[ct] : {};
    out[code] = {
      description: typeof response.description === 'string' ? response.description : '',
      schema: isObject(media.schema) ? media.schema : null,
      example: mediaExample(media),
    };
  }
  return out;
}

function openapiParameters(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const parameter of list) {
    if (!isObject(parameter) || typeof parameter.name !== 'string' || typeof parameter.in !== 'string') continue;
    const example = parameter.example !== undefined
      ? parameter.example
      : isObject(parameter.schema) && parameter.schema.example !== undefined ? parameter.schema.example : undefined;
    out.push(makeParam(parameter.name, parameter.in, {
      required: parameter.required === true || parameter.required === 'true',
      schema: isObject(parameter.schema) ? parameter.schema : undefined,
      example,
      description: typeof parameter.description === 'string' ? parameter.description : undefined,
    }));
  }
  return out;
}

function parseOpenApiDoc(raw, index, origins, ignored) {
  if (!isObject(raw) || typeof raw.openapi !== 'string' || !raw.openapi.startsWith('3.') || !isObject(raw.paths)) {
    throw inputError(`openapi descriptor ${index} must be an OpenAPI 3.x document with paths`);
  }
  const doc = derefAll(raw);
  const locator = `openapi:${typeof raw.info?.title === 'string' ? raw.info.title : index}`;
  const servers = serverEntries(doc, locator);
  for (const server of servers) origins.push({ url: server.url, source: 'openapi', env: server.environment });
  const operations = [];
  for (const rawPath of Object.keys(doc.paths)) {
    const pathItem = doc.paths[rawPath];
    if (!isObject(pathItem)) continue;
    for (const methodLower of ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']) {
      const operation = pathItem[methodLower];
      if (!isObject(operation)) continue;
      const method = methodLower.toUpperCase();
      // The server URL (including any base path such as `/3`) stays on the
      // environment; operation templates stay relative to it, so resolving
      // base + template never repeats the base path.
      const templatePath = normalizePathTemplate(rawPath);
      const operationId = typeof operation.operationId === 'string' && operation.operationId !== ''
        ? operation.operationId
        : deriveOperationId(method, templatePath);
      const params = openapiParameters(pathItem.parameters);
      params.push(...openapiParameters(operation.parameters));
      const auth = openapiSecurity(doc, operation);
      operations.push({
        operationId,
        method,
        pathTemplate: templatePath,
        summary: typeof operation.summary === 'string' ? operation.summary : '',
        description: typeof operation.description === 'string' ? operation.description : '',
        tags: Array.isArray(operation.tags) ? operation.tags.filter((tag) => typeof tag === 'string') : [],
        parameters: params,
        requestBody: openapiRequestBody(operation.requestBody),
        responses: openapiResponses(operation.responses),
        auth,
        servers,
        provenance: [{ source: 'openapi', locator: `${locator}#paths.${rawPath}.${methodLower}` }],
        explicitId: typeof operation.operationId === 'string' && operation.operationId !== '',
        pathOrigin: 'declared',
      });
    }
  }
  return operations;
}

// ── Samples ─────────────────────────────────────────────────────────────

function parseRawHttp(text, locator) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let request = null;
  let response = null;
  let current = null;
  let inBody = false;
  for (const line of lines) {
    const requestLine = /^([A-Z]+)\s+(\S+)\s+HTTP\/\d(?:\.\d)?\s*$/i.exec(line);
    const statusLine = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(line);
    if (requestLine) {
      current = { kind: 'request', method: requestLine[1].toUpperCase(), url: requestLine[2], headers: [], body: [] };
      request = current;
      inBody = false;
      continue;
    }
    if (statusLine) {
      current = { kind: 'response', status: Number(statusLine[1]), headers: [], body: [] };
      response = current;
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
  const out = { request: { method: request.method, url: request.url, headers: request.headers, body: request.body.join('\n') } };
  if (response !== null) out.response = { status: response.status, body: response.body.join('\n') };
  return out;
}

function normalizeSampleHeaders(headers) {
  if (headers === undefined) return [];
  if (isObject(headers)) return Object.entries(headers);
  if (Array.isArray(headers)) {
    return headers.map((header) => (Array.isArray(header) ? [header[0], header[1]] : [header.name, header.value]));
  }
  throw inputError('sample headers must be an object or pair array');
}

function parseSampleEntry(entry, index, origins) {
  const locator = `sample:${index}`;
  let request;
  let response = null;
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
  const state = { params: parseQueryParams(parts.query), auth: null, contentType: null };
  applyHeaderPairs(state, normalizeSampleHeaders(request.headers));
  for (const name of pathParamNames(parts.pathTemplate)) state.params.push(makeParam(name, 'path', { required: true }));
  let requestBody = null;
  if (request.body !== undefined && request.body !== null && request.body !== '') {
    const contentType = state.contentType ?? 'application/json';
    requestBody = makeBody(contentType, null, parseBodyExample(request.body, contentType));
  }
  const responses = {};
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

function samePathShape(basePath, incomingPath) {
  const left = basePath.split('/');
  const right = incomingPath.split('/');
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] === right[i]) continue;
    if (isTemplate(left[i]) || isTemplate(right[i])) continue;
    return false;
  }
  return true;
}

function sameTemplateShape(basePath, incomingPath) {
  const left = basePath.split('/');
  const right = incomingPath.split('/');
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] === right[i]) continue;
    if (isTemplate(left[i]) && isTemplate(right[i])) continue;
    return false;
  }
  return true;
}

function templateWeight(pathTemplate) {
  return (pathTemplate.match(/\{/g) ?? []).length;
}

function mergeBody(base, incoming) {
  if (!base) return incoming;
  if (!incoming) return base;
  return makeBody(
    base.contentType || incoming.contentType,
    base.schema ?? incoming.schema,
    base.example ?? incoming.example,
  );
}

function mergeResponses(base, incoming) {
  const out = { ...base };
  for (const code of Object.keys(incoming)) {
    if (out[code] === undefined) {
      out[code] = incoming[code];
      continue;
    }
    out[code] = {
      description: out[code].description || incoming[code].description,
      schema: out[code].schema ?? incoming[code].schema,
      example: out[code].example ?? incoming[code].example,
    };
  }
  return out;
}

function mergeServers(base, incoming) {
  const seen = new Map();
  for (const server of [...base, ...incoming]) seen.set(`${server.environment}|${server.url}`, server);
  return [...seen.values()];
}

function mergeProvenance(base, incoming) {
  const seen = new Map();
  for (const entry of [...base, ...incoming]) seen.set(`${entry.source}|${entry.locator}`, entry);
  return [...seen.values()];
}

function mergeParameters(base, incoming) {
  const out = base.slice();
  for (const parameter of incoming) {
    if (!out.some((existing) => existing.in === parameter.in && existing.name === parameter.name)) out.push(parameter);
  }
  return out;
}

function mergeOperations(base, incoming) {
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

function mergeInto(operations, incoming) {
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
      const operation = operations[i];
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
  operations[at] = mergeOperations(operations[at], incoming);
}

function finalizeOperation(operation) {
  const parameters = [];
  const seen = new Set();
  for (const parameter of operation.parameters) {
    const key = `${parameter.in}:${parameter.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    parameters.push(parameter);
  }
  parameters.sort((left, right) => (PARAM_ORDER.indexOf(left.in) - PARAM_ORDER.indexOf(right.in))
    || left.name.localeCompare(right.name));
  const responses = {};
  for (const code of Object.keys(operation.responses).sort()) responses[code] = operation.responses[code];
  const finalized = {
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

function descriptorList(value, name) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw inputError(`${name} must be an array`);
  return value;
}

/**
 * Ingest any mixture of descriptor formats into one frozen catalog.
 * `input` keys: curl, postman, insomnia, openapi, samples, overrides.
 */
export function ingestApiSkill(input = {}) {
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
  const origins = [];
  const ignored = [];
  const operations = [];
  const add = (parsed) => {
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
      if (typeof overrides[name] !== 'string' || overrides[name] === '') {
        throw inputError(`override ${name} must be a non-empty URL string`);
      }
      origins.push({ url: stripTrailingSlashes(overrides[name]), source: 'override', env: name });
    }
  }

  const environments = { 'non-prod': { baseUrl: null, sources: [] }, prod: { baseUrl: null, sources: [] } };
  for (const name of ['non-prod', 'prod']) {
    const entries = origins.filter((entry) => entry.env === name);
    if (entries.length === 0) continue;
    entries.sort((left, right) => (SOURCE_PRIORITY[left.source] - SOURCE_PRIORITY[right.source])
      || left.url.localeCompare(right.url));
    environments[name].baseUrl = entries[0].url;
    environments[name].sources = [...new Set(entries.map((entry) => entry.source))].sort();
  }
  const finalOperations = operations.map(finalizeOperation)
    .sort((left, right) => left.operationId.localeCompare(right.operationId)
      || left.method.localeCompare(right.method) || left.pathTemplate.localeCompare(right.pathTemplate));
  ignored.sort((left, right) => left.source.localeCompare(right.source)
    || left.locator.localeCompare(right.locator) || left.kind.localeCompare(right.kind));
  const catalog = {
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
