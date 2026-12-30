// Provider-agnostic web-search executor for BFCL v4 agentic `web_search`.
//
// Upstream BFCL v4 exposes two tools, `search_engine_query(keywords,
// max_results=10, region='wt-wt')` and `fetch_url_content(url, mode='raw')`,
// and scores the last non-tool-call assistant message with the agentic answer
// checker. The upstream SerpAPI path calls `GoogleSearch` with
// `engine="duckduckgo"` and keeps only `organic_results[].{title, link,
// snippet}`, so any backend that produces that normalized shape is a drop-in
// replacement for the search tool.
//
// This module defines the normalized SerpAPI-compatible shape, a self-hosted
// SearXNG provider (JSON API), and an executor that intercepts both BFCL tool
// calls, caches search results by query parameters, and mirrors the upstream
// response/error conversion. The executor is deliberately independent of any
// external service so unit tests drive it with fixtures while the pinned
// GitHub workflow runs it against a self-hosted SearXNG instance.

import { createHash } from 'node:crypto';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
import { parseBfclCallString, resultString } from '../../bfcl/dist/index.js';
import type { ParsedBfclCall } from '../../bfcl/dist/index.js';
const { fuseRankedResults } = __sandbox;
type HostPoliteness = __sandbox.HostPoliteness;
type HostPolitenessStats = __sandbox.HostPolitenessStats;

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

/** One normalized search result (SerpAPI `organic_results` subset). */
export interface BfclWebSearchHit {
  title: string;
  link: string;
  snippet: string;
}

export interface BfclWebSearchQuery {
  keywords: string;
  maxResults: number;
  region: string;
}

/** A search backend that returns normalized hits in ranked order. */
export interface BfclWebSearchProvider {
  readonly name: string;
  search(query: BfclWebSearchQuery): Promise<{ hits: BfclWebSearchHit[] }>;
}

/** SerpAPI-compatible response shape kept for parity and traceability. */
export interface BfclSerpApiResponse {
  search_metadata: {
    status: 'Success';
    engine: string;
    backend: string;
    query: string;
    region: string;
  };
  organic_results: Array<{
    position: number;
    title: string;
    link: string;
    snippet: string;
  }>;
}

/** Fetch response slice needed by the SearXNG provider (injectable in tests). */
export interface BfclJsonResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type BfclJsonFetch = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<BfclJsonResponse>;

export interface BfclSearxngProviderOptions {
  baseUrl: string;
  /** SearXNG engine selected through a bang prefix; defaults to `duckduckgo`. */
  engine?: string;
  /**
   * Multiple SearXNG engines queried independently in parallel and fused by
   * reciprocal-rank fusion; overrides `engine` when non-empty.
   */
  engines?: readonly string[];
  fetch?: BfclJsonFetch;
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Fetch response slice needed by `fetch_url_content` (injectable in tests). */
export interface BfclTextResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  /** Optional response headers; `get` follows the WHATWG `Headers.get` shape. */
  headers?: { get(name: string): string | null };
}

export type BfclTextFetch = (
  url: string,
  headers: Record<string, string>,
) => Promise<BfclTextResponse>;

export interface BfclWebSearchExecutorOptions {
  provider: BfclWebSearchProvider;
  /** Upstream `initial_config.show_snippet`; false omits the `body` field. */
  showSnippet: boolean;
  /** Shared tool-result cache keyed by provider, keywords, limit and region. */
  cache?: Map<string, string>;
  /**
   * Optional per-URL fetch-result cache keyed by URL and mode. Supplying a Map
   * turns `fetch_url_content` caching on (results and errors alike) so repeated
   * looks at the same page do not re-hit the network; omitting it keeps the
   * upstream fetch-every-time behaviour.
   */
  fetchCache?: Map<string, string>;
  /**
   * Optional canonicalization of the fetch-cache key so equivalent URL forms
   * (default port, `www`/mobile host prefixes, fragment, trailing slash,
   * parameter order, tracking parameters) share one fetch. Requires
   * `fetchCache`; off by default because it is measured as an ablation.
   */
  fetchUrlNormalization?: boolean;
  fetchText?: BfclTextFetch;
  /** Optional User-Agent for `fetch_url_content` (defaults to the upstream browser UA). */
  fetchUserAgent?: string;
  /**
   * Optional per-host politeness pacer (spacing plus 429/503 cooldown) applied
   * around every `fetch_url_content` attempt.
   */
  hostPoliteness?: HostPoliteness;
  timeoutMs?: number;
  /**
   * Optional cap on characters of fetched page content returned to the model
   * (`0` or omitted keeps the upstream full-content behaviour). Capping is a
   * benchmark-side budget control: the tool result is truncated with an
   * explicit marker and the cap is recorded in the report configuration.
   */
  maxContentChars?: number;
  /**
   * Optional number of retries for a `fetch_url_content` call whose HTTP
   * status is retryable (429/500/502/503/504) or whose transport throws.
   * Omitted keeps the upstream single-attempt behaviour; an ablation switch.
   */
  fetchRetries?: number;
  /**
   * Base delay for the exponential fetch backoff (doubled per retry, capped
   * at `MAX_FETCH_RETRY_DELAY_MS`); defaults to 500 ms.
   */
  fetchRetryDelayMs?: number;
  /**
   * Optional timer used by the retry backoff (defaults to a real timer).
   * Injectable so tests can observe the exact waits without sleeping.
   */
  sleep?: (ms: number) => Promise<void>;
}

/** Diagnostic buckets for executor-side tool errors. */
export type BfclWebSearchErrorKind =
  | 'invalid_arguments'
  | 'search_failure'
  | 'fetch_invalid_url'
  | 'fetch_http_status'
  | 'fetch_transport';

export const BFCL_WEB_SEARCH_ERROR_KINDS: readonly BfclWebSearchErrorKind[] = Object.freeze([
  'invalid_arguments', 'search_failure', 'fetch_invalid_url', 'fetch_http_status', 'fetch_transport',
]);

export interface BfclWebSearchStats {
  searches: number;
  cacheHits: number;
  fetchUrlRequests: number;
  fetchCacheHits: number;
  /** Subset of fetchCacheHits served only after canonicalizing the URL. */
  fetchCacheNormalizedHits: number;
  /** Extra `fetch_url_content` attempts made by the bounded retry switch. */
  fetchRetries: number;
  /** Fetch requests that returned `ok` only after at least one retry. */
  fetchRetryRecoveries: number;
  /** Retry attempts whose wait was extended by a `Retry-After` header. */
  fetchRetryAfterWaits: number;
  errors: number;
  /** Fetch attempts grouped by outcome (`200`, `429`, …, `transport`). */
  fetchStatuses: Record<string, number>;
  /** Non-2xx and transport fetch failures grouped by host name. */
  fetchHostErrors: Record<string, number>;
  /** Fetch responses whose rendered content exceeded `maxContentChars`. */
  fetchCapped: number;
  /** Per-host politeness counters when a pacer is configured, else null. */
  hostPoliteness: HostPolitenessStats | null;
  /** Error counts per bucket; keys always present, zero when unused. */
  errorKinds: Record<BfclWebSearchErrorKind, number>;
  /** First eight distinct error messages, each capped at 200 characters. */
  errorSamples: string[];
}

export interface BfclWebSearchExecutor {
  handle(callString: unknown): Promise<string | null>;
  stats(): BfclWebSearchStats;
}

const MAX_RETRY_AFTER_MS = 60000;
const RETRY_AFTER_STATUSES = new Set([429, 503]);

/**
 * Parse a `Retry-After` header on a throttled response. Both the delta-seconds
 * form (`10`) and the HTTP-date form are accepted; the value is clamped to
 * MAX_RETRY_AFTER_MS so a hostile header cannot stall a run. Returns null when
 * the header is absent, malformed, already elapsed, or the status does not
 * carry Retry-After meaning (only 429 and 503).
 */
export function retryAfterDelayMs(response: BfclTextResponse, now = Date.now()): number | null {
  if (!RETRY_AFTER_STATUSES.has(response.status)) return null;
  const headers = response.headers;
  if (headers === undefined) return null;
  const raw = headers.get('retry-after');
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Number(trimmed) * 1000, MAX_RETRY_AFTER_MS);
  }
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  const delta = at - now;
  if (delta <= 0) return null;
  return Math.min(delta, MAX_RETRY_AFTER_MS);
}

const DEFAULT_MAX_RESULTS = 10;
const DEFAULT_REGION = 'wt-wt';
const MAX_ERROR_SAMPLES = 8;
const MAX_ERROR_SAMPLE_CHARS = 200;

/** Cap fetched page content when a budget control is configured. */
function capContent(text: string, maxChars: number): string {
  if (maxChars === 0 || text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n[truncated ${text.length - maxChars} characters]`;
}
const TRACKING_PARAMS = new Set([
  'fbclid', 'gclid', 'igshid', 'mc_cid', 'mc_eid', 'msclkid', 'yclid', '_hsenc', '_hsmi',
]);

function canonicalHost(hostname: string): string {
  const labels = hostname.toLowerCase().split('.');
  while (labels.length > 2 && (labels[0] === 'www' || labels[0] === 'm' || labels[0] === 'mobile')) {
    labels.shift();
  }
  if (labels.length > 3) {
    const mobile = labels.findIndex(
      (label, at) => at > 0 && at < labels.length - 2 && (label === 'm' || label === 'mobile'),
    );
    if (mobile !== -1) labels.splice(mobile, 1);
  }
  return labels.join('.');
}

/**
 * Canonicalize one `http(s)` URL for cache lookups. Only URL forms that
 * resolve to the same resource are merged; path case and query semantics
 * (for example `action=raw`) are preserved.
 */
export function normalizeFetchUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return trimmed;
  const host = canonicalHost(parsed.hostname);
  const port = parsed.port === '' ? '' : `:${parsed.port}`;
  const pathname = parsed.pathname.replace(/\/{2,}/g, '/');
  const path = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  const params: Array<[string, string]> = [];
  for (const [name, value] of parsed.searchParams) {
    const lower = name.toLowerCase();
    if (lower.startsWith('utm_') || TRACKING_PARAMS.has(lower)) continue;
    params.push([name, value]);
  }
  params.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  const query = new URLSearchParams(params).toString();
  return `${parsed.protocol}//${host}${port}${path}${query === '' ? '' : `?${query}`}`;
}

const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BASE_DELAY_MS = 250;
const DEFAULT_FETCH_RETRY_DELAY_MS = 500;
const MAX_FETCH_RETRY_DELAY_MS = 8000;
const RETRYABLE_FETCH_STATUSES = new Set([429, 500, 502, 503, 504]);
const BROWSER_HEADERS: Record<string, string> = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
    + 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/112.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

const hasOwn = (object: object, key: PropertyKey): boolean => (
  Object.prototype.hasOwnProperty.call(object, key)
);

/** Convert ranked hits into the SerpAPI `organic_results` field subset. */
export function toBfclSerpApiResponse(
  backend: string,
  engine: string,
  query: BfclWebSearchQuery,
  hits: readonly BfclWebSearchHit[],
): BfclSerpApiResponse {
  return {
    search_metadata: {
      status: 'Success',
      engine,
      backend,
      query: query.keywords,
      region: query.region,
    },
    organic_results: hits.slice(0, query.maxResults).map((hit, position) => ({
      position: position + 1,
      title: hit.title,
      link: hit.link,
      snippet: hit.snippet,
    })),
  };
}

function searxngLanguage(region: string): string {
  if (region === DEFAULT_REGION) return 'all';
  const suffix = region.split('-')[1] ?? region;
  return suffix === 'zh' ? 'zh-CN' : suffix;
}

function searxngHits(payload: unknown): BfclWebSearchHit[] {
  if (!isObject(payload) || !Array.isArray(payload.results)) {
    throw new Error('searxng response is missing a results array');
  }
  const hits: BfclWebSearchHit[] = [];
  for (const entry of payload.results) {
    if (!isObject(entry) || typeof entry.title !== 'string' || typeof entry.url !== 'string') continue;
    const content = typeof entry.content === 'string' ? entry.content : '';
    hits.push({ title: entry.title, link: entry.url, snippet: content });
  }
  return hits;
}

/**
 * Self-hosted SearXNG provider using the JSON search API. Only transport
 * failures and non-2xx responses are retried; the caller's cache absorbs
 * repeated queries across ablations.
 */
export function createBfclSearxngProvider(
  options: unknown,
): BfclWebSearchProvider {
  if (!isObject(options) || typeof options.baseUrl !== 'string' || options.baseUrl.trim() === '') {
    throw new TypeError('createBfclSearxngProvider needs a non-empty baseUrl');
  }
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const engine = options.engine === undefined ? 'duckduckgo' : options.engine;
  if (typeof engine !== 'string' || engine.trim() === '') {
    throw new TypeError('searxng engine must be a non-empty string');
  }
  let engineList: readonly string[] = [engine];
  if (options.engines !== undefined) {
    if (!Array.isArray(options.engines) || options.engines.length === 0 || options.engines.length > 5) {
      throw new TypeError('searxng engines must be an array of 1 to 5 engine names');
    }
    const unique: string[] = [];
    for (const entry of options.engines) {
      if (typeof entry !== 'string' || entry.trim() === '') {
        throw new TypeError('searxng engine names must be non-empty strings');
      }
      if (!unique.includes(entry.trim())) unique.push(entry.trim());
    }
    engineList = unique;
  }
  const fetchImpl: BfclJsonFetch = options.fetch === undefined
    ? ((url, init) => fetch(url, init) as unknown as Promise<BfclJsonResponse>)
    : options.fetch as BfclJsonFetch;
  if (typeof fetchImpl !== 'function') throw new TypeError('searxng fetch must be a function');
  const timeoutMs = (options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs) as number;
  const maxRetries = (options.maxRetries === undefined ? DEFAULT_MAX_RETRIES : options.maxRetries) as number;
  const baseDelayMs = (options.baseDelayMs === undefined ? DEFAULT_BASE_DELAY_MS : options.baseDelayMs) as number;
  const sleep: (ms: number) => Promise<void> = options.sleep === undefined
    ? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); }))
    : options.sleep as (ms: number) => Promise<void>;
  if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new TypeError('searxng timeoutMs must be a positive integer');
  }
  if (typeof maxRetries !== 'number' || !Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new TypeError('searxng maxRetries must be a non-negative integer');
  }
  if (typeof baseDelayMs !== 'number' || !Number.isInteger(baseDelayMs) || baseDelayMs < 0) {
    throw new TypeError('searxng baseDelayMs must be a non-negative integer');
  }
  async function searchOne(
    engineName: string, query: BfclWebSearchQuery,
  ): Promise<{ hits: BfclWebSearchHit[] }> {
    const url = `${baseUrl}/search?q=${encodeURIComponent(query.keywords)}`
      + `&engines=${encodeURIComponent(engineName)}`
      + `&format=json&language=${encodeURIComponent(searxngLanguage(query.region))}`;
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => { controller.abort(); }, timeoutMs);
      try {
        const response = await fetchImpl(url, {
          headers: { accept: 'application/json' },
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`searxng request failed with status ${response.status}`);
        return { hits: searxngHits(await response.json()).slice(0, query.maxResults) };
      } catch (error) {
        lastError = error;
      } finally {
        clearTimeout(timer);
      }
      if (attempt < maxRetries) {
        await sleep(baseDelayMs * 2 ** attempt);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
  return {
    name: 'searxng',
    async search(query: BfclWebSearchQuery): Promise<{ hits: BfclWebSearchHit[] }> {
      if (engineList.length === 1) return searchOne(engineList[0]!, query);
      const settled = await Promise.allSettled(engineList.map((name) => searchOne(name, query)));
      const successes: Array<{ hits: BfclWebSearchHit[] }> = [];
      let failure: unknown = null;
      for (const entry of settled) {
        if (entry.status === 'fulfilled') successes.push(entry.value);
        else if (failure === null) failure = entry.reason;
      }
      if (successes.length === 0) {
        throw failure instanceof Error ? failure : new Error(String(failure));
      }
      const fused = fuseRankedResults(
        successes.map((entry) => entry.hits.map((hit) => ({ title: hit.title, url: hit.link, snippet: hit.snippet }))),
        query.maxResults,
      );
      return { hits: fused.map((hit) => ({ title: hit.title, link: hit.url, snippet: hit.snippet })) };
    },
  };
}

function searchArguments(call: ParsedBfclCall): {
  ok: boolean; keywords: string; maxResults: number; region: string;
} {
  const positional = call.positional;
  const keywords = call.keywords;
  const names = Object.keys(keywords);
  let rawKeywords: unknown;
  let rawMax: unknown;
  let rawRegion: unknown;
  if (names.length === 0 && positional.length >= 1 && positional.length <= 3) {
    [rawKeywords, rawMax, rawRegion] = positional;
  } else if (positional.length === 0 && names.length >= 1 && names.length <= 3
    && hasOwn(keywords, 'keywords')
    && names.every((name) => ['keywords', 'max_results', 'region'].includes(name))) {
    rawKeywords = keywords.keywords;
    rawMax = keywords.max_results;
    rawRegion = keywords.region;
  } else {
    return { ok: false, keywords: '', maxResults: DEFAULT_MAX_RESULTS, region: DEFAULT_REGION };
  }
  if (typeof rawKeywords !== 'string' || rawKeywords.trim() === '') {
    return { ok: false, keywords: '', maxResults: DEFAULT_MAX_RESULTS, region: DEFAULT_REGION };
  }
  const maxResults = rawMax === undefined ? DEFAULT_MAX_RESULTS : rawMax;
  if (typeof maxResults !== 'number' || !Number.isInteger(maxResults) || maxResults < 1) {
    return { ok: false, keywords: '', maxResults: DEFAULT_MAX_RESULTS, region: DEFAULT_REGION };
  }
  const region = rawRegion === undefined ? DEFAULT_REGION : rawRegion;
  if (typeof region !== 'string' || region.trim() === '') {
    return { ok: false, keywords: '', maxResults: DEFAULT_MAX_RESULTS, region: DEFAULT_REGION };
  }
  return { ok: true, keywords: rawKeywords, maxResults, region };
}

function fetchArguments(call: ParsedBfclCall): { ok: boolean; url: string; mode: string } {
  const positional = call.positional;
  const keywords = call.keywords;
  const names = Object.keys(keywords);
  let rawUrl: unknown;
  let rawMode: unknown;
  if (names.length === 0 && positional.length >= 1 && positional.length <= 2) {
    [rawUrl, rawMode] = positional;
  } else if (positional.length === 0 && names.length >= 1 && names.length <= 2
    && hasOwn(keywords, 'url')
    && names.every((name) => name === 'url' || name === 'mode')) {
    rawUrl = keywords.url;
    rawMode = keywords.mode;
  } else {
    return { ok: false, url: '', mode: 'raw' };
  }
  if (typeof rawUrl !== 'string' || !/^https?:\/\//.test(rawUrl)) {
    return { ok: false, url: '', mode: 'raw' };
  }
  const mode = rawMode === undefined ? 'raw' : rawMode;
  if (mode !== 'raw' && mode !== 'markdown' && mode !== 'truncate') {
    return { ok: false, url: '', mode: 'raw' };
  }
  return { ok: true, url: rawUrl, mode };
}

function tagEnd(html: string, from: number): number {
  let quote: string | null = null;
  for (let index = from; index < html.length; index += 1) {
    const ch = html[index];
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return index;
    }
  }
  return -1;
}

function tagName(lower: string, from: number): { name: string; boundary: boolean } {
  let end = from;
  while (end < lower.length) {
    const ch = lower[end]!;
    if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '-' || ch === ':') end += 1;
    else break;
  }
  const after = lower[end];
  return {
    name: lower.slice(from, end),
    boundary: after === undefined || after === '>' || after === '/' || /\s/.test(after),
  };
}

function rawElementEnd(lower: string, html: string, from: number, name: string): number {
  const close = `</${name}`;
  let cursor = from;
  for (;;) {
    const at = lower.indexOf(close, cursor);
    if (at === -1) return html.length;
    const after = at + close.length;
    const next = lower[after];
    if (next === undefined || next === '>' || next === '/' || /\s/.test(next)) {
      const end = tagEnd(html, after);
      return end === -1 ? html.length : end + 1;
    }
    cursor = at + 2;
  }
}

/**
 * Strip script/style elements and their contents in one linear scan. The
 * close tag may carry trailing whitespace (`</script >`), and a `>` inside a
 * quoted attribute never terminates the open tag.
 */
function stripNonContent(html: string): string {
  const lower = html.toLowerCase();
  let out = '';
  let index = 0;
  while (index < html.length) {
    const lt = html.indexOf('<', index);
    if (lt === -1) {
      out += html.slice(index);
      break;
    }
    out += html.slice(index, lt);
    const { name, boundary } = tagName(lower, lt + 1);
    if ((name === 'script' || name === 'style') && boundary) {
      const openEnd = tagEnd(html, lt + 1 + name.length);
      if (openEnd === -1) break;
      if (html[openEnd - 1] === '/') {
        index = openEnd + 1;
        continue;
      }
      out += ' ';
      index = rawElementEnd(lower, html, openEnd + 1, name);
      continue;
    }
    out += '<';
    index = lt + 1;
  }
  return out;
}

/** Remove markup in one scan; a `<` that does not start a tag stays literal. */
function stripTags(html: string, separator = ''): string {
  let out = '';
  let index = 0;
  while (index < html.length) {
    const lt = html.indexOf('<', index);
    if (lt === -1) {
      out += html.slice(index);
      break;
    }
    out += html.slice(index, lt);
    const next = html[lt + 1];
    const tagLike = next !== undefined && (/[a-z!/?]/i.test(next));
    if (!tagLike) {
      out += '<';
      index = lt + 1;
      continue;
    }
    const end = tagEnd(html, lt + 1);
    if (end === -1) {
      out += html.slice(lt);
      break;
    }
    out += separator;
    index = end + 1;
  }
  return out;
}

const ENTITY_NAMES: Readonly<Record<string, string>> = Object.freeze({
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
});

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|nbsp|amp|lt|gt|quot|apos);/gi, (match, body: string) => {
    const lower = body.toLowerCase();
    if (lower.startsWith('#')) {
      const code = lower.startsWith('#x')
        ? Number.parseInt(lower.slice(2), 16)
        : Number.parseInt(lower.slice(1), 10);
      if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return match;
      return String.fromCodePoint(code);
    }
    return ENTITY_NAMES[lower]!;
  });
}

function tidyLines(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line !== '')
    .join('\n');
}

/** Upstream `mode="truncate"`: text nodes only, one block per line. */
export function bfclHtmlToText(html: string): string {
  const spaced = stripNonContent(html)
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, '\n');
  return tidyLines(decodeEntities(stripTags(spaced, ' ')));
}

/** Upstream `mode="markdown"`: headings, links and list items kept readable. */
export function bfclHtmlToMarkdown(html: string): string {
  const withLinks = stripNonContent(html)
    .replace(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, label: string) => (
      `[${stripTags(label).trim()}](${href})`
    ));
  const withHeadings = withLinks
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level: string, inner: string) => (
      `\n${'#'.repeat(Number(level))} ${stripTags(inner).trim()}\n`
    ));
  const withItems = withHeadings
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_, inner: string) => (
      `\n- ${stripTags(inner).trim()}`
    ));
  const spaced = withItems
    .replace(/<(?:br|p|div|li|h[1-6]|ul|ol|tr|\/p|\/div|\/li|\/h[1-6]|\/ul|\/ol|\/tr)\b[^>]*>/gi, '\n');
  return tidyLines(decodeEntities(stripTags(spaced)));
}

function cacheKey(
  provider: string, keywords: string, maxResults: number, region: string, showSnippet: boolean,
): string {
  return createHash('sha256')
    .update(JSON.stringify([provider, keywords, maxResults, region, showSnippet]))
    .digest('hex');
}

function defaultTextFetch(timeoutMs: number): BfclTextFetch {
  return async (url, headers) => {
    const controller = new AbortController();
    const timer = setTimeout(() => { controller.abort(); }, timeoutMs);
    try {
      return await fetch(url, { headers, signal: controller.signal, redirect: 'follow' });
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * Build one BFCL web-search tool executor over a normalized provider.
 * `handle` returns the Python-repr tool result string for `search_engine_query`
 * and `fetch_url_content`, or `null` for any other call so the caller can fall
 * through to its own executor.
 */
export function createBfclWebSearchExecutor(
  options: unknown,
): BfclWebSearchExecutor {
  if (!isObject(options) || !isObject(options.provider)
    || typeof options.provider.name !== 'string' || options.provider.name.trim() === ''
    || typeof options.provider.search !== 'function') {
    throw new TypeError('createBfclWebSearchExecutor needs a provider with name and search');
  }
  if (typeof options.showSnippet !== 'boolean') {
    throw new TypeError('createBfclWebSearchExecutor needs a boolean showSnippet');
  }
  const provider = options.provider as unknown as BfclWebSearchProvider;
  const showSnippet = options.showSnippet;
  if (options.cache !== undefined && !(options.cache instanceof Map)) {
    throw new TypeError('web search cache must be a Map');
  }
  const cache = options.cache === undefined ? new Map<string, string>() : options.cache as Map<string, string>;
  if (options.fetchCache !== undefined && !(options.fetchCache instanceof Map)) {
    throw new TypeError('web search fetchCache must be a Map');
  }
  const fetchCache = options.fetchCache === undefined ? null : options.fetchCache as Map<string, string>;
  if (options.fetchUrlNormalization !== undefined && typeof options.fetchUrlNormalization !== 'boolean') {
    throw new TypeError('web search fetchUrlNormalization must be a boolean');
  }
  const fetchUrlNormalization = options.fetchUrlNormalization === true;
  if (fetchUrlNormalization && fetchCache === null) {
    throw new TypeError('web search fetchUrlNormalization needs a fetchCache');
  }
  const timeoutMs = (options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs) as number;
  if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new TypeError('web search timeoutMs must be a positive integer');
  }
  const fetchText: BfclTextFetch = options.fetchText === undefined
    ? defaultTextFetch(timeoutMs)
    : options.fetchText as BfclTextFetch;
  if (typeof fetchText !== 'function') throw new TypeError('web search fetchText must be a function');
  let fetchUserAgent: string | null = null;
  if (options.fetchUserAgent !== undefined) {
    if (typeof options.fetchUserAgent !== 'string' || options.fetchUserAgent.trim() === ''
      || options.fetchUserAgent.length > 512 || /[\r\n]/.test(options.fetchUserAgent)) {
      throw new TypeError('web search fetchUserAgent must be a single-line non-empty string');
    }
    fetchUserAgent = options.fetchUserAgent;
  }
  const fetchHeaders: Record<string, string> = fetchUserAgent === null
    ? BROWSER_HEADERS
    : { ...BROWSER_HEADERS, 'User-Agent': fetchUserAgent };
  let hostPoliteness: HostPoliteness | null = null;
  if (options.hostPoliteness !== undefined) {
    const candidate = options.hostPoliteness as Partial<HostPoliteness> | null;
    if (candidate === null || typeof candidate !== 'object'
      || typeof candidate.wait !== 'function' || typeof candidate.report !== 'function'
      || typeof candidate.stats !== 'function') {
      throw new TypeError('web search hostPoliteness must provide wait, report and stats');
    }
    hostPoliteness = candidate as HostPoliteness;
  }
  const rawMaxContentChars = options.maxContentChars === undefined ? 0 : options.maxContentChars;
  if (typeof rawMaxContentChars !== 'number' || !Number.isInteger(rawMaxContentChars)
    || rawMaxContentChars < 0) {
    throw new TypeError('web search maxContentChars must be a non-negative integer');
  }
  const maxContentChars = rawMaxContentChars;
  const rawFetchRetries = options.fetchRetries === undefined ? 0 : options.fetchRetries;
  if (typeof rawFetchRetries !== 'number' || !Number.isInteger(rawFetchRetries) || rawFetchRetries < 0) {
    throw new TypeError('web search fetchRetries must be a non-negative integer');
  }
  const fetchRetries = rawFetchRetries;
  const rawFetchRetryDelayMs = options.fetchRetryDelayMs === undefined
    ? DEFAULT_FETCH_RETRY_DELAY_MS
    : options.fetchRetryDelayMs;
  if (typeof rawFetchRetryDelayMs !== 'number' || !Number.isInteger(rawFetchRetryDelayMs)
    || rawFetchRetryDelayMs < 0) {
    throw new TypeError('web search fetchRetryDelayMs must be a non-negative integer');
  }
  const fetchRetryDelayMs = rawFetchRetryDelayMs;
  const sleep: (ms: number) => Promise<void> = options.sleep === undefined
    ? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); }))
    : options.sleep as (ms: number) => Promise<void>;
  if (typeof sleep !== 'function') throw new TypeError('web search sleep must be a function');
  const errorKinds: Record<BfclWebSearchErrorKind, number> = {
    invalid_arguments: 0, search_failure: 0, fetch_invalid_url: 0, fetch_http_status: 0, fetch_transport: 0,
  };
  const errorSamples: string[] = [];
  const fetchStatuses: Record<string, number> = {};
  const fetchHostErrors: Record<string, number> = {};
  const stats: BfclWebSearchStats = {
    searches: 0, cacheHits: 0, fetchUrlRequests: 0, fetchCacheHits: 0, fetchCacheNormalizedHits: 0,
    fetchRetries: 0, fetchRetryRecoveries: 0, fetchRetryAfterWaits: 0,
    errors: 0, fetchStatuses, fetchHostErrors, fetchCapped: 0, hostPoliteness: null,
    errorKinds, errorSamples,
  };

  function recordError(kind: BfclWebSearchErrorKind, message: string): string {
    stats.errors += 1;
    errorKinds[kind] += 1;
    const sample = message.length > MAX_ERROR_SAMPLE_CHARS
      ? `${message.slice(0, MAX_ERROR_SAMPLE_CHARS)}…`
      : message;
    if (errorSamples.length < MAX_ERROR_SAMPLES && !errorSamples.includes(sample)) {
      errorSamples.push(sample);
    }
    return resultString({ error: message });
  }

  async function runSearch(call: ParsedBfclCall): Promise<string> {
    const args = searchArguments(call);
    if (!args.ok) {
      return recordError('invalid_arguments', 'invalid search_engine_query arguments');
    }
    const key = cacheKey(provider.name, args.keywords, args.maxResults, args.region, showSnippet);
    const cached = cache.get(key);
    if (cached !== undefined) {
      stats.cacheHits += 1;
      return cached;
    }
    stats.searches += 1;
    try {
      const response = toBfclSerpApiResponse(
        provider.name, provider.name === 'searxng' ? 'duckduckgo' : provider.name,
        { keywords: args.keywords, maxResults: args.maxResults, region: args.region },
        (await provider.search({
          keywords: args.keywords, maxResults: args.maxResults, region: args.region,
        })).hits,
      );
      const results = response.organic_results.map((hit) => (
        showSnippet
          ? { title: hit.title, href: hit.link, body: hit.snippet }
          : { title: hit.title, href: hit.link }
      ));
      const text = resultString(results);
      cache.set(key, text);
      return text;
    } catch (error) {
      return recordError('search_failure', error instanceof Error ? error.message : String(error));
    }
  }

  function fetchFailure(url: string, kind: BfclWebSearchErrorKind, reason: string): string {
    return recordError(kind, `An error occurred while fetching ${url}: ${reason}`);
  }

  function hostOf(url: string): string {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch {
      return url;
    }
  }

  async function fetchAndRender(url: string, mode: string): Promise<string> {
    let retries = 0;
    let response: BfclTextResponse | null = null;
    let transportError = '';
    const host = hostOf(url);
    for (;;) {
      if (hostPoliteness !== null) await hostPoliteness.wait(host);
      try {
        response = await fetchText(url, fetchHeaders);
        transportError = '';
      } catch (error) {
        response = null;
        transportError = error instanceof Error ? error.message : String(error);
      }
      const outcomeKey = response === null ? 'transport' : String(response.status);
      fetchStatuses[outcomeKey] = (fetchStatuses[outcomeKey] ?? 0) + 1;
      if (response === null || !response.ok) {
        fetchHostErrors[host] = (fetchHostErrors[host] ?? 0) + 1;
      }
      if (response !== null && hostPoliteness !== null) {
        hostPoliteness.report(host, { status: response.status, retryAfterMs: retryAfterDelayMs(response) });
      }
      const retryable = response === null || RETRYABLE_FETCH_STATUSES.has(response.status);
      if (!retryable || retries >= fetchRetries) break;
      retries += 1;
      stats.fetchRetries += 1;
      const backoff = Math.min(fetchRetryDelayMs * 2 ** (retries - 1), MAX_FETCH_RETRY_DELAY_MS);
      const advised = response === null ? null : retryAfterDelayMs(response);
      if (advised !== null) stats.fetchRetryAfterWaits += 1;
      await sleep(Math.max(backoff, advised ?? 0));
    }
    if (response === null) return fetchFailure(url, 'fetch_transport', transportError);
    if (!response.ok) {
      return fetchFailure(url, 'fetch_http_status', `HTTP status ${response.status}`);
    }
    if (retries > 0) stats.fetchRetryRecoveries += 1;
    let body: string;
    try {
      body = await response.text();
    } catch (error) {
      return fetchFailure(url, 'fetch_transport', error instanceof Error ? error.message : String(error));
    }
    const rendered = mode === 'raw'
      ? body
      : mode === 'markdown' ? bfclHtmlToMarkdown(body) : bfclHtmlToText(body);
    const content = capContent(rendered, maxContentChars);
    if (content !== rendered) stats.fetchCapped += 1;
    return resultString({ content });
  }

  async function runFetch(call: ParsedBfclCall): Promise<string> {
    stats.fetchUrlRequests += 1;
    const args = fetchArguments(call);
    if (!args.ok) {
      return recordError('fetch_invalid_url', 'Invalid URL or mode in fetch_url_content');
    }
    const canonicalUrl = fetchUrlNormalization ? normalizeFetchUrl(args.url) : args.url;
    const key = `${args.mode}\u0000${canonicalUrl}`;
    const cached = fetchCache === null ? undefined : fetchCache.get(key);
    if (cached !== undefined) {
      stats.fetchCacheHits += 1;
      if (canonicalUrl !== args.url) stats.fetchCacheNormalizedHits += 1;
      return cached;
    }
    const result = await fetchAndRender(args.url, args.mode);
    if (fetchCache !== null) fetchCache.set(key, result);
    return result;
  }

  return {
    async handle(callString: unknown): Promise<string | null> {
      let call: ParsedBfclCall;
      try {
        call = parseBfclCallString(callString);
      } catch {
        return null;
      }
      if (call.name === 'search_engine_query') return runSearch(call);
      if (call.name === 'fetch_url_content') return runFetch(call);
      return null;
    },
    stats(): BfclWebSearchStats {
      return {
        ...stats,
        fetchStatuses: { ...fetchStatuses },
        fetchHostErrors: { ...fetchHostErrors },
        hostPoliteness: hostPoliteness === null ? null : hostPoliteness.stats(),
        errorKinds: { ...errorKinds },
        errorSamples: [...errorSamples],
      };
    },
  };
}
