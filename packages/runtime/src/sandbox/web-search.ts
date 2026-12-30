// Built-in `web_search` tool for Operon sandbox hosts.
//
// The tool is provider-pluggable and transport-gated: host code supplies the
// configured `EgressFetcher` (or a custom search backend), so every request
// still crosses the host's egress policy. Search responses and optional page
// reads are bounded, treated strictly as untrusted data, and degraded with
// named errors instead of silent empty observations. Anti-bot capabilities are
// split into always-on white controls and grey controls that require an
// explicit host policy decision recorded in every result.

import { SandboxError } from './errors.js';
import { hash } from './hash.js';
import {
  assertInputObject, assertOptionsObject, boundedStringOption, deepFreeze, isPlainRecord,
  positiveIntegerOption, retryDelayMs, toolConfigError, toolInputError,
} from './tool-types.js';
import type { SandboxTool, SandboxToolContext, ToolServices } from './tool-types.js';
import type { EgressFetchResult, EgressFetcher } from './egress-fetch.js';
import { SEARCH_FUSION_RRF_K, fuseRankedResults } from './search-fusion.js';
import { HOST_POLITENESS_DEFAULTS, createHostPoliteness } from './host-politeness.js';
import { QUERY_EXCERPT_MIN_PASSAGE_CHARS, extractRelevantExcerpt } from './query-excerpt.js';
import { reviewWebSearchRisk } from './content-risk.js';
import type { WebContentRiskAnswer, WebContentRiskReport } from './content-risk.js';

export const WEB_SEARCH_TOOL_NAME = 'web_search';

export const WEB_SEARCH_ERRORS = Object.freeze({
  CAPABILITY_REQUIRED: 'E_WEB_SEARCH_CAPABILITY_REQUIRED',
  HTTP: 'E_WEB_SEARCH_HTTP',
  BOT_CHALLENGE: 'E_WEB_SEARCH_BOT_CHALLENGE',
  RATE_LIMITED: 'E_WEB_SEARCH_RATE_LIMITED',
  TRANSPORT: 'E_WEB_SEARCH_TRANSPORT',
  BACKEND: 'E_WEB_SEARCH_BACKEND',
  USES_EXHAUSTED: 'E_WEB_SEARCH_USES_EXHAUSTED',
  CONTENT_RISK: 'E_WEB_SEARCH_CONTENT_RISK',
} as const);

export const WEB_SEARCH_DEFAULT_ENDPOINT = 'https://html.duckduckgo.com/html/';

/** Reciprocal Rank Fusion constant used when multiple search endpoints are configured. */
export { SEARCH_FUSION_RRF_K as WEB_SEARCH_RRF_K } from './search-fusion.js';

/** Minimum readable text length before the readability extractor prefers a container over the full page. */
export const WEB_SEARCH_READABILITY_MIN_CHARS = 200;

/** Maximum characters carried by a single citation excerpt. */
export const WEB_SEARCH_CITATION_EXCERPT_MAX_CHARS = 160;

export const WEB_SEARCH_DEFAULTS = Object.freeze({
  limit: 5,
  maxResults: 10,
  maxQueryChars: 512,
  maxTitleChars: 200,
  maxSnippetChars: 400,
  maxReadTop: 3,
  maxContentChars: 2000,
  userAgent: 'OperonSandbox/0.1',
  retry: Object.freeze({
    maxAttempts: 3, baseDelayMs: 250, maxDelayMs: 5000,
    retryStatuses: Object.freeze([429, 502, 503, 504]),
  }),
  cache: Object.freeze({ ttlMs: 300000, maxEntries: 128 }),
  pacing: Object.freeze({ minDelayMs: 50, maxDelayMs: 250 }),
  sessionCookieLimit: 64,
  politeness: HOST_POLITENESS_DEFAULTS,
});

export const WEB_SEARCH_CAPABILITIES = Object.freeze([
  Object.freeze({
    id: 'retry-backoff', tier: 'white', defaultEnabled: true,
    auditTag: 'web_search.retry_backoff',
    description: 'Bounded exponential retries on transient HTTP statuses.',
  }),
  Object.freeze({
    id: 'challenge-detection', tier: 'white', defaultEnabled: true,
    auditTag: 'web_search.challenge_detection',
    description: 'Named detection of bot challenges with cached partial evidence.',
  }),
  Object.freeze({
    id: 'response-cache', tier: 'white', defaultEnabled: true,
    auditTag: 'web_search.response_cache',
    description: 'Bounded TTL cache keyed by normalized query and limit.',
  }),
  Object.freeze({
    id: 'conditional-requests', tier: 'white', defaultEnabled: true,
    auditTag: 'web_search.conditional_requests',
    description: 'ETag and Last-Modified revalidation with 304 cache reuse.',
  }),
  Object.freeze({
    id: 'bounded-output', tier: 'white', defaultEnabled: true,
    auditTag: 'web_search.bounded_output',
    description: 'Query, result count, title, snippet and content bounds.',
  }),
  Object.freeze({
    id: 'egress-delegation', tier: 'white', defaultEnabled: true,
    auditTag: 'web_search.egress_delegation',
    description: 'Every HTTP hop is delegated to the host egress fetcher.',
  }),
  Object.freeze({
    id: 'host-politeness', tier: 'white', defaultEnabled: true,
    auditTag: 'web_search.host_politeness',
    description: 'Per-host request spacing and 429/503 cooldown honouring Retry-After.',
  }),
  Object.freeze({
    id: 'user-agent-rotation', tier: 'grey', defaultEnabled: false,
    auditTag: 'web_search.user_agent_rotation',
    description: 'Rotate across host-supplied user agents per request.',
  }),
  Object.freeze({
    id: 'request-pacing-jitter', tier: 'grey', defaultEnabled: false,
    auditTag: 'web_search.request_pacing_jitter',
    description: 'Delay requests with bounded randomized pacing.',
  }),
  Object.freeze({
    id: 'session-cookie-consistency', tier: 'grey', defaultEnabled: false,
    auditTag: 'web_search.session_cookie_consistency',
    description: 'Carry first-party session cookies within one origin.',
  }),
] as const);

export type WebSearchCapabilityId = (typeof WEB_SEARCH_CAPABILITIES)[number]['id'];
export type WebSearchCapabilityTier = (typeof WEB_SEARCH_CAPABILITIES)[number]['tier'];

export interface WebSearchCapabilityResolution {
  readonly kind: 'host-policy';
  readonly decisionOwner: 'host';
  readonly allowGrey: boolean;
  readonly epoch: string | null;
  readonly enabled: readonly WebSearchCapabilityId[];
  readonly grey: readonly WebSearchCapabilityId[];
  readonly auditTags: readonly string[];
  readonly hostPolicyDigest: string;
}

export interface WebSearchAntiBotPolicy {
  readonly allowGrey?: boolean;
  readonly enabled?: readonly WebSearchCapabilityId[];
  readonly epoch?: string;
}

export interface WebSearchAntiBotOptions {
  readonly policy?: WebSearchAntiBotPolicy;
  readonly userAgents?: readonly string[];
  readonly pacing?: { readonly minDelayMs?: number; readonly maxDelayMs?: number };
  readonly sessionCookieLimit?: number;
}

export interface WebSearchPolitenessOptions {
  readonly minIntervalMs?: number;
  readonly cooldownMs?: number;
  readonly maxCooldownMs?: number;
}

export interface WebSearchRetryOptions {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly retryStatuses?: readonly number[];
}

export interface WebSearchCacheOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
}

export interface WebSearchDomainPolicy {
  readonly allow?: readonly string[];
  readonly deny?: readonly string[];
}

export interface WebSearchEngineOutcome {
  readonly endpoint: string;
  readonly ok: boolean;
  readonly results: number;
  readonly attempts: number;
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly status: number | null;
  } | null;
}

export interface WebSearchFusion {
  readonly algorithm: 'rrf';
  readonly k: number;
  readonly contributors: number;
}

export interface WebSearchBackendRequest {
  readonly query: string;
  readonly limit: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly runId: string;
  readonly tenant: string | null;
}

export type WebSearchBackend = (request: WebSearchBackendRequest) => unknown;

export interface WebSearchToolOptions {
  readonly enabled?: boolean;
  readonly search?: WebSearchBackend;
  readonly endpoint?: string;
  readonly endpoints?: readonly string[];
  readonly domains?: WebSearchDomainPolicy;
  readonly limit?: number;
  readonly maxResults?: number;
  readonly maxQueryChars?: number;
  readonly maxSnippetChars?: number;
  readonly maxTitleChars?: number;
  readonly maxReadTop?: number;
  readonly maxContentChars?: number;
  readonly maxUses?: number;
  readonly retry?: boolean | WebSearchRetryOptions;
  readonly cache?: boolean | WebSearchCacheOptions;
  readonly headers?: Readonly<Record<string, string>>;
  readonly userAgent?: string;
  readonly politeness?: WebSearchPolitenessOptions;
  readonly antiBot?: WebSearchAntiBotOptions;
  readonly contentRisk?: WebSearchContentRiskOptions;
}

export interface WebSearchContentRiskOptions {
  readonly enforce?: boolean;
  readonly confirm?: (report: WebContentRiskReport) => WebContentRiskAnswer | Promise<WebContentRiskAnswer>;
}

export interface WebSearchResult {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

export interface WebSearchPage {
  readonly url: string;
  readonly ok: boolean;
  readonly status: number | null;
  readonly title: string | null;
  readonly content: string | null;
  readonly truncated: boolean;
  readonly error: { readonly code: string; readonly message: string } | null;
}

export interface WebSearchDegraded {
  readonly code: string;
  readonly message: string;
  readonly status: number | null;
  readonly cachedFallback: true;
}

interface ResolvedConfig {
  readonly search: WebSearchBackend | null;
  readonly endpoint: string;
  readonly endpointBase: string;
  readonly endpoints: readonly { readonly href: string; readonly base: string }[] | null;
  readonly domains: ResolvedDomainPolicy | null;
  readonly limit: number;
  readonly maxResults: number;
  readonly maxQueryChars: number;
  readonly maxSnippetChars: number;
  readonly maxTitleChars: number;
  readonly maxReadTop: number;
  readonly maxContentChars: number;
  readonly maxUses: number | null;
  readonly retry: { maxAttempts: number; baseDelayMs: number; maxDelayMs: number; retryStatuses: ReadonlySet<number> } | null;
  readonly cache: { ttlMs: number; maxEntries: number } | null;
  readonly headers: Readonly<Record<string, string>>;
  readonly userAgent: string;
  readonly policy: WebSearchCapabilityResolution;
  readonly grey: ReadonlySet<WebSearchCapabilityId>;
  readonly userAgents: readonly string[];
  readonly pacing: { minDelayMs: number; maxDelayMs: number };
  readonly sessionCookieLimit: number;
  readonly politeness: { minIntervalMs: number; cooldownMs: number; maxCooldownMs: number };
  readonly fetch: EgressFetcher | null;
  readonly contentRisk: {
    readonly enforce: boolean;
    readonly confirm: ((report: WebContentRiskReport) => WebContentRiskAnswer | Promise<WebContentRiskAnswer>) | null;
  };
}

type ResolvedDomainPolicy =
  | { readonly allow: readonly string[] }
  | { readonly deny: readonly string[] };

interface CacheEntry {
  readonly results: readonly WebSearchResult[];
  readonly expiresAt: number;
  readonly etag: string | null;
  readonly lastModified: string | null;
  readonly engines: readonly WebSearchEngineOutcome[] | null;
}

interface QueryInput {
  readonly query: string;
  readonly limit: number;
  readonly readTop: number;
}

interface RawResponse {
  readonly response: EgressFetchResult;
  readonly attempts: number;
  readonly text: string;
  readonly challenge: boolean;
}

interface EngineAttempt {
  readonly endpoint: string;
  readonly ok: boolean;
  readonly results: readonly WebSearchResult[];
  readonly attempts: number;
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly status: number | null;
  } | null;
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const CHALLENGE_TITLES = Object.freeze([
  'just a moment', 'attention required', 'access denied', 'verify you are human', 'security check',
]);
const CHALLENGE_MARKERS = Object.freeze([
  'cf-browser-verification', 'challenge-platform', 'cf-challenge', 'g-recaptcha',
  'h-captcha', 'cf-turnstile', 'id="challenge-form"',
]);
const NAMED_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
});

const capabilityById = new Map<string, (typeof WEB_SEARCH_CAPABILITIES)[number]>(
  WEB_SEARCH_CAPABILITIES.map((capability) => [capability.id, capability]),
);
const WHITE_IDS = WEB_SEARCH_CAPABILITIES.filter((entry) => entry.tier === 'white').map((entry) => entry.id);
const GREY_IDS = new Set<string>(WEB_SEARCH_CAPABILITIES.filter((entry) => entry.tier === 'grey').map((entry) => entry.id));

function normalizeUserAgents(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) {
    throw toolConfigError(`${label} must be a non-empty array of at most 8 strings`);
  }
  return Object.freeze(value.map((entry, index) => boundedStringOption(entry, `${label}[${index}]`, 1, 512)));
}

function normalizePacing(value: unknown): { minDelayMs: number; maxDelayMs: number } {
  if (value === undefined) return { ...WEB_SEARCH_DEFAULTS.pacing };
  const record = assertOptionsObject(value, ['minDelayMs', 'maxDelayMs'], 'webSearch.antiBot.pacing');
  const minDelayMs = record.minDelayMs === undefined
    ? WEB_SEARCH_DEFAULTS.pacing.minDelayMs
    : positiveIntegerOption(record.minDelayMs, 'webSearch.antiBot.pacing.minDelayMs', 0, 5000);
  const maxDelayMs = record.maxDelayMs === undefined
    ? Math.max(minDelayMs, WEB_SEARCH_DEFAULTS.pacing.maxDelayMs)
    : positiveIntegerOption(record.maxDelayMs, 'webSearch.antiBot.pacing.maxDelayMs', 0, 5000);
  if (minDelayMs > maxDelayMs) throw toolConfigError('webSearch.antiBot.pacing.minDelayMs must not exceed maxDelayMs');
  return { minDelayMs, maxDelayMs };
}

export function resolveWebSearchCapabilities(antiBot: unknown = {}): WebSearchCapabilityResolution {
  const record = assertOptionsObject(antiBot, ['policy', 'userAgents', 'pacing', 'sessionCookieLimit'], 'webSearch.antiBot');
  const policyRecord = record.policy === undefined
    ? {}
    : assertOptionsObject(record.policy, ['allowGrey', 'enabled', 'epoch'], 'webSearch.antiBot.policy');
  const allowGrey = policyRecord.allowGrey ?? false;
  if (typeof allowGrey !== 'boolean') throw toolConfigError('webSearch.antiBot.policy.allowGrey must be a boolean');
  let requested: unknown[] = [];
  if (policyRecord.enabled !== undefined) {
    if (!Array.isArray(policyRecord.enabled)) throw toolConfigError('webSearch.antiBot.policy.enabled must be an array');
    requested = policyRecord.enabled as unknown[];
  }
  const grey: WebSearchCapabilityId[] = [];
  for (const entry of requested) {
    if (typeof entry !== 'string' || !capabilityById.has(entry)) {
      throw toolConfigError(`unknown web_search capability ${String(entry)}`);
    }
    const id = entry as WebSearchCapabilityId;
    if (GREY_IDS.has(id)) {
      if (!allowGrey) {
        throw new SandboxError(
          WEB_SEARCH_ERRORS.CAPABILITY_REQUIRED,
          `web_search grey capability ${id} requires antiBot.policy.allowGrey`,
          { capability: id },
        );
      }
      if (!grey.includes(id)) grey.push(id);
    }
  }
  grey.sort();
  if (record.userAgents !== undefined) normalizeUserAgents(record.userAgents, 'webSearch.antiBot.userAgents');
  normalizePacing(record.pacing);
  if (record.sessionCookieLimit !== undefined) {
    positiveIntegerOption(record.sessionCookieLimit, 'webSearch.antiBot.sessionCookieLimit', 1, 256);
  }
  let epoch: string | null = null;
  if (policyRecord.epoch !== undefined) {
    if (typeof policyRecord.epoch !== 'string' || !/^[A-Za-z0-9._:-]{1,64}$/.test(policyRecord.epoch)) {
      throw toolConfigError('webSearch.antiBot.policy.epoch must be 1..64 safe characters');
    }
    epoch = policyRecord.epoch;
  }
  if (record.userAgents === undefined && grey.includes('user-agent-rotation')) {
    throw toolConfigError('antiBot.userAgents is required when user-agent-rotation is enabled');
  }
  const enabled: WebSearchCapabilityId[] = [...WHITE_IDS, ...grey];
  const auditTags = WEB_SEARCH_CAPABILITIES
    .filter((entry) => enabled.includes(entry.id))
    .map((entry) => entry.auditTag);
  const hostPolicyDigest = hash({
    decisionOwner: 'host', allowGrey, enabled: grey, epoch,
  });
  return Object.freeze({
    kind: 'host-policy', decisionOwner: 'host', allowGrey, epoch,
    enabled: Object.freeze(enabled), grey: Object.freeze(grey),
    auditTags: Object.freeze(auditTags), hostPolicyDigest,
  });
}

function normalizeHeaderRecord(value: unknown, label: string): Readonly<Record<string, string>> {
  if (value === undefined) return Object.freeze({});
  if (!isPlainRecord(value)) throw toolConfigError(`${label} must be an object`);
  const keys = Object.keys(value);
  if (keys.length > 32) throw toolConfigError(`${label} accepts at most 32 headers`);
  const out: Record<string, string> = {};
  for (const key of keys) {
    if (!HEADER_NAME.test(key)) throw toolConfigError(`${label} has invalid header name`);
    const raw = value[key];
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 1024 || /[\r\n]/.test(raw)) {
      throw toolConfigError(`${label}.${key} must be a single-line non-empty string`);
    }
    out[key.toLowerCase()] = raw;
  }
  return Object.freeze(out);
}

function normalizeEndpoint(value: unknown): { href: string; base: string } {
  if (value === undefined) return { href: WEB_SEARCH_DEFAULT_ENDPOINT, base: WEB_SEARCH_DEFAULT_ENDPOINT };
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    throw toolConfigError('webSearch.endpoint must be a non-empty URL string');
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw toolConfigError('webSearch.endpoint must be a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw toolConfigError('webSearch.endpoint must use http or https');
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw toolConfigError('webSearch.endpoint must not contain credentials, query or fragment');
  }
  return { href: parsed.href, base: parsed.href };
}

function normalizeRetry(value: unknown): ResolvedConfig['retry'] {
  if (value === false) return null;
  if (value === undefined || value === true) return {
    maxAttempts: WEB_SEARCH_DEFAULTS.retry.maxAttempts,
    baseDelayMs: WEB_SEARCH_DEFAULTS.retry.baseDelayMs,
    maxDelayMs: WEB_SEARCH_DEFAULTS.retry.maxDelayMs,
    retryStatuses: new Set(WEB_SEARCH_DEFAULTS.retry.retryStatuses),
  };
  const record = assertOptionsObject(value, ['maxAttempts', 'baseDelayMs', 'maxDelayMs', 'retryStatuses'], 'webSearch.retry');
  const maxAttempts = record.maxAttempts === undefined
    ? WEB_SEARCH_DEFAULTS.retry.maxAttempts
    : positiveIntegerOption(record.maxAttempts, 'webSearch.retry.maxAttempts', 1, 5);
  const baseDelayMs = record.baseDelayMs === undefined
    ? WEB_SEARCH_DEFAULTS.retry.baseDelayMs
    : positiveIntegerOption(record.baseDelayMs, 'webSearch.retry.baseDelayMs', 0, 10000);
  const maxDelayMs = record.maxDelayMs === undefined
    ? WEB_SEARCH_DEFAULTS.retry.maxDelayMs
    : positiveIntegerOption(record.maxDelayMs, 'webSearch.retry.maxDelayMs', 0, 60000);
  if (baseDelayMs > maxDelayMs) throw toolConfigError('webSearch.retry.baseDelayMs must not exceed maxDelayMs');
  let retryStatuses: ReadonlySet<number>;
  if (record.retryStatuses === undefined) {
    retryStatuses = new Set(WEB_SEARCH_DEFAULTS.retry.retryStatuses);
  } else {
    if (!Array.isArray(record.retryStatuses) || record.retryStatuses.length === 0 || record.retryStatuses.length > 8) {
      throw toolConfigError('webSearch.retry.retryStatuses must be a non-empty array of at most 8 statuses');
    }
    const statuses: number[] = [];
    for (const status of record.retryStatuses) {
      if (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 599) {
        throw toolConfigError('webSearch.retry.retryStatuses entries must be HTTP error statuses');
      }
      if (!statuses.includes(status)) statuses.push(status);
    }
    retryStatuses = new Set(statuses);
  }
  return { maxAttempts, baseDelayMs, maxDelayMs, retryStatuses };
}

function normalizeCache(value: unknown): ResolvedConfig['cache'] {
  if (value === false) return null;
  if (value === undefined || value === true) return { ...WEB_SEARCH_DEFAULTS.cache };
  const record = assertOptionsObject(value, ['ttlMs', 'maxEntries'], 'webSearch.cache');
  const ttlMs = record.ttlMs === undefined
    ? WEB_SEARCH_DEFAULTS.cache.ttlMs
    : positiveIntegerOption(record.ttlMs, 'webSearch.cache.ttlMs', 1, 86400000);
  const maxEntries = record.maxEntries === undefined
    ? WEB_SEARCH_DEFAULTS.cache.maxEntries
    : positiveIntegerOption(record.maxEntries, 'webSearch.cache.maxEntries', 1, 4096);
  return { ttlMs, maxEntries };
}

function normalizePoliteness(value: unknown): ResolvedConfig['politeness'] {
  if (value === undefined) return Object.freeze({ ...HOST_POLITENESS_DEFAULTS });
  const record = assertOptionsObject(value, ['minIntervalMs', 'cooldownMs', 'maxCooldownMs'], 'webSearch.politeness');
  const minIntervalMs = record.minIntervalMs === undefined
    ? HOST_POLITENESS_DEFAULTS.minIntervalMs
    : nonNegativeIntegerOption(record.minIntervalMs, 'webSearch.politeness.minIntervalMs', 600000);
  const cooldownMs = record.cooldownMs === undefined
    ? HOST_POLITENESS_DEFAULTS.cooldownMs
    : nonNegativeIntegerOption(record.cooldownMs, 'webSearch.politeness.cooldownMs', 3600000);
  const maxCooldownMs = record.maxCooldownMs === undefined
    ? HOST_POLITENESS_DEFAULTS.maxCooldownMs
    : nonNegativeIntegerOption(record.maxCooldownMs, 'webSearch.politeness.maxCooldownMs', 3600000);
  if (maxCooldownMs < cooldownMs) {
    throw toolConfigError('webSearch.politeness.maxCooldownMs must not be less than cooldownMs');
  }
  return Object.freeze({ minIntervalMs, cooldownMs, maxCooldownMs });
}

function nonNegativeIntegerOption(value: unknown, label: string, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
    throw toolConfigError(`${label} must be an integer between 0 and ${max}`);
  }
  return value;
}

function retryAfterToMs(value: unknown, nowMs: number): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, at - nowMs);
}

function hostOfUrl(url: string): string | null {
  try {
    const host = new URL(url).hostname.trim().toLowerCase();
    return host === '' ? null : host;
  } catch {
    return null;
  }
}

function cacheTtlMs(config: ResolvedConfig): number {
  return config.cache === null ? 0 : config.cache.ttlMs;
}

const DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function normalizeDomainList(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) {
    throw toolConfigError(`${label} must be a non-empty array of at most 32 domains`);
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') throw toolConfigError(`${label} entries must be strings`);
    const domain = entry.toLowerCase();
    if (domain.length === 0 || domain.length > 253 || !DOMAIN_PATTERN.test(domain)) {
      throw toolConfigError(`${label} entry ${String(entry)} is not a valid domain`);
    }
    if (!out.includes(domain)) out.push(domain);
  }
  return Object.freeze(out);
}

function normalizeDomains(value: unknown): ResolvedDomainPolicy | null {
  if (value === undefined) return null;
  const record = assertOptionsObject(value, ['allow', 'deny'], 'webSearch.domains');
  if (record.allow !== undefined && record.deny !== undefined) {
    throw toolConfigError('webSearch.domains accepts allow or deny, not both');
  }
  if (record.allow === undefined && record.deny === undefined) {
    throw toolConfigError('webSearch.domains requires allow or deny');
  }
  if (record.allow !== undefined) {
    return Object.freeze({ allow: normalizeDomainList(record.allow, 'webSearch.domains.allow') });
  }
  return Object.freeze({ deny: normalizeDomainList(record.deny, 'webSearch.domains.deny') });
}

function normalizeEndpoints(value: unknown): readonly { readonly href: string; readonly base: string }[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length < 2 || value.length > 5) {
    throw toolConfigError('webSearch.endpoints must be an array of 2 to 5 endpoint URLs');
  }
  const out: Array<{ href: string; base: string }> = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const endpoint = normalizeEndpoint(entry);
    if (seen.has(endpoint.href)) throw toolConfigError('webSearch.endpoints must not contain duplicates');
    seen.add(endpoint.href);
    out.push(endpoint);
  }
  return Object.freeze(out.map((entry) => Object.freeze(entry)));
}

function normalizeContentRisk(value: unknown): ResolvedConfig['contentRisk'] {
  if (value === undefined) return Object.freeze({ enforce: true, confirm: null });
  if (!isPlainRecord(value)) throw toolConfigError('webSearch.contentRisk must be an object');
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'enforce' && key !== 'confirm') {
      throw toolConfigError(`webSearch.contentRisk has unknown field ${key}`, { field: key });
    }
  }
  if (record.enforce !== undefined && typeof record.enforce !== 'boolean') {
    throw toolConfigError('webSearch.contentRisk.enforce must be a boolean');
  }
  if (record.confirm !== undefined && typeof record.confirm !== 'function') {
    throw toolConfigError('webSearch.contentRisk.confirm must be a function');
  }
  return Object.freeze({
    enforce: record.enforce !== false,
    confirm: (record.confirm as ((report: WebContentRiskReport) => WebContentRiskAnswer | Promise<WebContentRiskAnswer>) | undefined) ?? null,
  });
}

function resolveConfig(raw: unknown, services: ToolServices): ResolvedConfig {
  const options = assertOptionsObject(raw, [
    'enabled', 'search', 'endpoint', 'endpoints', 'domains', 'limit', 'maxResults', 'maxQueryChars',
    'maxSnippetChars', 'maxTitleChars', 'maxReadTop', 'maxContentChars', 'maxUses', 'retry', 'cache',
    'headers', 'userAgent', 'politeness', 'antiBot', 'contentRisk',
  ], 'webSearch');
  if (options.enabled !== undefined && typeof options.enabled !== 'boolean') {
    throw toolConfigError('webSearch.enabled must be a boolean');
  }
  if (options.search !== undefined && typeof options.search !== 'function') {
    throw toolConfigError('webSearch.search must be a function');
  }
  const search = (options.search as WebSearchBackend | undefined) ?? null;
  const endpoints = normalizeEndpoints(options.endpoints);
  if (endpoints !== null && options.endpoint !== undefined) {
    throw toolConfigError('webSearch accepts endpoint or endpoints, not both');
  }
  if (endpoints !== null && search !== null) {
    throw toolConfigError('webSearch accepts search or endpoints, not both');
  }
  const domains = normalizeDomains(options.domains);
  const endpoint = endpoints === null ? normalizeEndpoint(options.endpoint) : { href: '', base: '' };
  const limit = options.limit === undefined
    ? WEB_SEARCH_DEFAULTS.limit
    : positiveIntegerOption(options.limit, 'webSearch.limit', 1, 20);
  const maxResults = options.maxResults === undefined
    ? WEB_SEARCH_DEFAULTS.maxResults
    : positiveIntegerOption(options.maxResults, 'webSearch.maxResults', 1, 20);
  if (limit > maxResults) throw toolConfigError('webSearch.limit must not exceed maxResults');
  const maxQueryChars = options.maxQueryChars === undefined
    ? WEB_SEARCH_DEFAULTS.maxQueryChars
    : positiveIntegerOption(options.maxQueryChars, 'webSearch.maxQueryChars', 16, 2048);
  const maxSnippetChars = options.maxSnippetChars === undefined
    ? WEB_SEARCH_DEFAULTS.maxSnippetChars
    : positiveIntegerOption(options.maxSnippetChars, 'webSearch.maxSnippetChars', 16, 2000);
  const maxTitleChars = options.maxTitleChars === undefined
    ? WEB_SEARCH_DEFAULTS.maxTitleChars
    : positiveIntegerOption(options.maxTitleChars, 'webSearch.maxTitleChars', 16, 512);
  const maxReadTop = options.maxReadTop === undefined
    ? WEB_SEARCH_DEFAULTS.maxReadTop
    : positiveIntegerOption(options.maxReadTop, 'webSearch.maxReadTop', 0, 5);
  const maxContentChars = options.maxContentChars === undefined
    ? WEB_SEARCH_DEFAULTS.maxContentChars
    : positiveIntegerOption(options.maxContentChars, 'webSearch.maxContentChars', 100, 20000);
  const maxUses = options.maxUses === undefined
    ? null
    : positiveIntegerOption(options.maxUses, 'webSearch.maxUses', 1, 100000);
  const retry = normalizeRetry(options.retry);
  const cache = normalizeCache(options.cache);
  const headers = normalizeHeaderRecord(options.headers, 'webSearch.headers');
  const userAgent = options.userAgent === undefined
    ? WEB_SEARCH_DEFAULTS.userAgent
    : boundedStringOption(options.userAgent, 'webSearch.userAgent', 1, 512);
  const politeness = normalizePoliteness(options.politeness);
  const policy = resolveWebSearchCapabilities(options.antiBot);
  const antiBotRecord = (options.antiBot ?? {}) as Record<string, unknown>;
  const userAgents = antiBotRecord.userAgents === undefined
    ? Object.freeze([])
    : normalizeUserAgents(antiBotRecord.userAgents, 'webSearch.antiBot.userAgents');
  const pacing = normalizePacing(antiBotRecord.pacing);
  const sessionCookieLimit = antiBotRecord.sessionCookieLimit === undefined
    ? WEB_SEARCH_DEFAULTS.sessionCookieLimit
    : positiveIntegerOption(antiBotRecord.sessionCookieLimit, 'webSearch.antiBot.sessionCookieLimit', 1, 256);
  const fetch = services.fetch ?? null;
  const contentRisk = normalizeContentRisk(options.contentRisk);
  if (search === null && fetch === null) throw toolConfigError('webSearch requires a fetch implementation');
  return {
    search, endpoint: endpoint.href, endpointBase: endpoint.base, endpoints, domains, limit, maxResults,
    maxQueryChars, maxSnippetChars, maxTitleChars, maxReadTop, maxContentChars, maxUses,
    retry, cache, headers, userAgent, policy, grey: new Set(policy.grey),
    userAgents, pacing, sessionCookieLimit, politeness, fetch, contentRisk,
  };
}

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-zA-Z]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const point = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (!Number.isInteger(point) || point <= 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) {
        return whole;
      }
      return String.fromCodePoint(point);
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

function stripMarkup(html: string): string {
  return decodeEntities(
    stripNonRenderedBlocks(html).replace(/<[^>]*>/g, ' '),
  ).replace(/\s+/g, ' ').trim();
}

function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function extractTitle(html: string): string {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return match === null ? '' : stripMarkup(match[1] as string);
}

function attrValue(attrs: string, name: string): string | null {
  const pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i');
  const match = pattern.exec(attrs);
  if (match === null) return null;
  return (match[1] ?? match[2] ?? match[3]) as string;
}

function normalizeResultUrl(raw: string, base: string): string | null {
  const candidate = raw.trim();
  if (candidate === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(candidate, base);
  } catch {
    return null;
  }
  if ((parsed.pathname === '/l/' || parsed.pathname === '/l') && domainMatches(parsed.hostname, 'duckduckgo.com')) {
    const target = parsed.searchParams.get('uddg');
    if (target !== null) {
      try {
        const inner = new URL(target);
        if (inner.protocol !== 'http:' && inner.protocol !== 'https:') return null;
        inner.hash = '';
        return inner.href;
      } catch {
        return null;
      }
    }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  parsed.hash = '';
  return parsed.href;
}

function domainMatches(host: string, domain: string): boolean {
  const lower = host.toLowerCase();
  return lower === domain || lower.endsWith(`.${domain}`);
}

function hostAllowed(url: string, domains: ResolvedDomainPolicy | null): boolean {
  if (domains === null) return true;
  const host = new URL(url).hostname;
  if ('allow' in domains) return domains.allow.some((domain) => domainMatches(host, domain));
  return !domains.deny.some((domain) => domainMatches(host, domain));
}

function stripNonRenderedBlocks(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
}

function parseDefaultResults(html: string, base: string, config: ResolvedConfig, limit: number): readonly WebSearchResult[] {
  const results: Array<{ title: string; url: string; snippet: string }> = [];
  const seen = new Set<string>();
  const maxCollected = limit * 4;
  let current: { title: string; url: string; snippet: string } | null = null;
  const anchorPattern = /<\s*a\b([^>]*)>([\s\S]*?)<\s*\/\s*a\s*>/gi;
  const visible = stripNonRenderedBlocks(html);
  for (const match of visible.matchAll(anchorPattern)) {
    const attrs = match[1] as string;
    const inner = match[2] as string;
    const className = (attrValue(attrs, 'class') ?? '').toLowerCase();
    if (className.includes('result__a')) {
      const href = attrValue(attrs, 'href');
      if (href === null) {
        current = null;
        continue;
      }
      const url = normalizeResultUrl(decodeEntities(href), base);
      const title = truncateText(stripMarkup(inner), config.maxTitleChars);
      if (url === null || title === '' || !hostAllowed(url, config.domains)
        || seen.has(url) || results.length >= maxCollected) {
        current = null;
        continue;
      }
      seen.add(url);
      current = { title, url, snippet: '' };
      results.push(current);
    } else if (className.includes('result__snippet') && current !== null && current.snippet === '') {
      current.snippet = truncateText(stripMarkup(inner), config.maxSnippetChars);
    }
  }
  return Object.freeze(results.slice(0, limit).map((entry) => Object.freeze(entry)));
}

function normalizeBackendResults(raw: unknown, base: string, config: ResolvedConfig, limit: number): readonly WebSearchResult[] {
  if (!Array.isArray(raw)) {
    throw new SandboxError(WEB_SEARCH_ERRORS.BACKEND, 'web_search backend must return an array');
  }
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isPlainRecord(entry)) {
      throw new SandboxError(WEB_SEARCH_ERRORS.BACKEND, 'web_search backend result must be an object');
    }
    const { title, url, snippet } = entry;
    if (typeof title !== 'string' || typeof url !== 'string' || typeof snippet !== 'string') {
      throw new SandboxError(WEB_SEARCH_ERRORS.BACKEND, 'web_search backend result fields must be strings');
    }
    const normalizedUrl = normalizeResultUrl(url, base);
    if (normalizedUrl === null || !hostAllowed(normalizedUrl, config.domains) || seen.has(normalizedUrl)) continue;
    seen.add(normalizedUrl);
    results.push(Object.freeze({
      title: truncateText(stripMarkup(title), config.maxTitleChars),
      url: normalizedUrl,
      snippet: truncateText(stripMarkup(snippet), config.maxSnippetChars),
    }));
    if (results.length >= limit) break;
  }
  return Object.freeze(results);
}

function readableText(html: string, minChars: number): string {
  const cleaned = html.replace(
    /<(nav|aside|footer|form|iframe|canvas)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ',
  );
  let best = '';
  const containerPattern = /<(article|main)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
  for (const match of cleaned.matchAll(containerPattern)) {
    const text = stripMarkup(match[2] as string);
    if (text.length > best.length) best = text;
  }
  const paragraphs: string[] = [];
  const paragraphPattern = /<p\b[^>]*>([\s\S]*?)<\/p\s*>/gi;
  for (const match of cleaned.matchAll(paragraphPattern)) {
    const text = stripMarkup(match[1] as string);
    if (text !== '') paragraphs.push(text);
  }
  const paragraphText = paragraphs.join('\n');
  const chosen = paragraphText.length > best.length ? paragraphText : best;
  if (chosen.length >= minChars) return chosen;
  return stripMarkup(cleaned);
}

/** Characters reserved for the excerpt footer ('\n[excerpted from N characters: M passages]'). */
const EXCERPT_FOOTER_RESERVE = 64;

function extractPage(
  html: string, maxChars: number, query = '',
): { title: string; content: string; truncated: boolean } {
  const title = truncateText(extractTitle(html), 200);
  const text = readableText(html, WEB_SEARCH_READABILITY_MIN_CHARS);
  if (text.length <= maxChars) return { title, content: text, truncated: false };
  if (query !== '') {
    const budget = maxChars - EXCERPT_FOOTER_RESERVE;
    if (budget >= QUERY_EXCERPT_MIN_PASSAGE_CHARS) {
      const excerpt = extractRelevantExcerpt(text, query, budget);
      // A matching query yields selected passages with the `[excerpted from`
      // footer; a non-matching query falls back to a marked head cap, which
      // is longer than the budget and therefore skipped here.
      if (excerpt.includes('[excerpted from ') && excerpt.length <= maxChars) {
        return { title, content: excerpt, truncated: true };
      }
    }
  }
  return { title, content: `${text.slice(0, maxChars - 1)}…`, truncated: true };
}

function primaryEngineError(outcomes: readonly EngineAttempt[]): {
  readonly code: string; readonly message: string; readonly status: number | null;
} {
  const priority = [WEB_SEARCH_ERRORS.BOT_CHALLENGE, WEB_SEARCH_ERRORS.RATE_LIMITED, WEB_SEARCH_ERRORS.HTTP];
  for (const code of priority) {
    for (const outcome of outcomes) {
      if (outcome.error !== null && outcome.error.code === code) return outcome.error;
    }
  }
  const first = outcomes[0] as EngineAttempt;
  return first.error as { readonly code: string; readonly message: string; readonly status: number | null };
}

function detectChallenge(status: number, headers: Readonly<Record<string, string>>, text: string): boolean {
  const mitigated = headers['cf-mitigated'];
  if (typeof mitigated === 'string' && mitigated.toLowerCase().includes('challenge')) return true;
  const title = extractTitle(text).toLowerCase();
  if (CHALLENGE_TITLES.some((needle) => title.includes(needle))) return true;
  if (!((status >= 200 && status < 300) || status === 403 || status === 503)) return false;
  const lower = text.toLowerCase();
  return CHALLENGE_MARKERS.some((needle) => lower.includes(needle));
}

function lowerHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) out[name.toLowerCase()] = value;
  return out;
}

function parseQueryInput(raw: unknown, config: ResolvedConfig): QueryInput {
  const input = assertInputObject(raw, ['query', 'limit', 'readTop'], 'web_search input');
  if (typeof input.query !== 'string') throw toolInputError('web_search query must be a string');
  if (/[\u0000-\u001f\u007f]/.test(input.query)) {
    throw toolInputError('web_search query must not contain control characters');
  }
  const query = input.query.trim().replace(/\s+/g, ' ');
  if (query.length === 0 || query.length > config.maxQueryChars) {
    throw toolInputError(`web_search query must be 1..${config.maxQueryChars} characters`);
  }
  let limit = config.limit;
  if (input.limit !== undefined) {
    if (typeof input.limit !== 'number' || !Number.isInteger(input.limit)
      || input.limit < 1 || input.limit > config.maxResults) {
      throw toolInputError(`web_search limit must be an integer between 1 and ${config.maxResults}`);
    }
    limit = input.limit;
  }
  let readTop = 0;
  if (input.readTop !== undefined) {
    if (typeof input.readTop !== 'number' || !Number.isInteger(input.readTop)
      || input.readTop < 0 || input.readTop > config.maxReadTop) {
      throw toolInputError(`web_search readTop must be an integer between 0 and ${config.maxReadTop}`);
    }
    readTop = input.readTop;
  }
  return Object.freeze({ query, limit, readTop });
}

function citationExcerpt(snippet: string, query: string): {
  readonly citedText: string; readonly startChar: number; readonly endChar: number;
} {
  if (snippet.length === 0) return Object.freeze({ citedText: '', startChar: 0, endChar: 0 });
  const lower = snippet.toLowerCase();
  let start = 0;
  for (const term of query.toLowerCase().split(' ')) {
    if (term.length < 3) continue;
    const at = lower.indexOf(term);
    if (at !== -1) {
      start = at;
      break;
    }
  }
  let end = Math.min(snippet.length, start + WEB_SEARCH_CITATION_EXCERPT_MAX_CHARS);
  if (end < snippet.length) {
    const cut = snippet.lastIndexOf(' ', end);
    if (cut > start) end = cut;
  }
  return Object.freeze({ citedText: snippet.slice(start, end), startChar: start, endChar: end });
}

export function createWebSearchTool(rawOptions: unknown, services: ToolServices): SandboxTool {
  const config = resolveConfig(rawOptions, services);
  const politeness = createHostPoliteness({
    minIntervalMs: config.politeness.minIntervalMs,
    cooldownMs: config.politeness.cooldownMs,
    maxCooldownMs: config.politeness.maxCooldownMs,
    now: services.now,
    sleep: (ms: number) => Promise.resolve(services.sleep(ms)),
  });
  const cache = new Map<string, CacheEntry>();
  const cookies = new Map<string, string>();
  let uses = 0;

  const greyEnabled = (id: WebSearchCapabilityId): boolean => config.grey.has(id);

  function pickUserAgent(): string {
    if (!greyEnabled('user-agent-rotation')) return config.userAgent;
    const index = Math.floor(services.random() * config.userAgents.length);
    return config.userAgents[Math.min(config.userAgents.length - 1, Math.max(0, index))] as string;
  }

  async function pace(): Promise<void> {
    if (!greyEnabled('request-pacing-jitter')) return;
    const span = config.pacing.maxDelayMs - config.pacing.minDelayMs + 1;
    const delay = config.pacing.minDelayMs + Math.floor(services.random() * span);
    await services.sleep(Math.max(config.pacing.minDelayMs, Math.min(config.pacing.maxDelayMs, delay)));
  }

  function rememberCookie(url: string, headers: Readonly<Record<string, string>>): void {
    if (!greyEnabled('session-cookie-consistency')) return;
    const raw = headers['set-cookie'];
    if (typeof raw !== 'string') return;
    const pair = raw.split(';')[0]!.trim();
    if (pair === '' || pair.includes('=') === false) return;
    const origin = new URL(url).origin;
    cookies.delete(origin);
    cookies.set(origin, pair);
    while (cookies.size > config.sessionCookieLimit) {
      const oldest = cookies.keys().next().value as string;
      cookies.delete(oldest);
    }
  }

  function buildHeaders(url: string, extra: Readonly<Record<string, string>>): Record<string, string> {
    const headers: Record<string, string> = {
      accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      ...config.headers,
      ...extra,
      'user-agent': pickUserAgent(),
    };
    if (greyEnabled('session-cookie-consistency')) {
      const cookie = cookies.get(new URL(url).origin);
      if (cookie !== undefined) headers.cookie = cookie;
    }
    return headers;
  }

  async function fetchWithRetry(
    url: string,
    extra: Readonly<Record<string, string>>,
    runId: string,
    tenant: string | null,
  ): Promise<RawResponse> {
    const host = hostOfUrl(url);
    let attempt = 0;
    for (;;) {
      attempt += 1;
      if (host !== null) await politeness.wait(host);
      await pace();
      const headers = buildHeaders(url, extra);
      let response: EgressFetchResult;
      try {
        response = await (config.fetch as EgressFetcher).fetch({
          runId, url, method: 'GET', headers, body: null, ...(tenant === null ? {} : { tenant }),
        });
      } catch (error) {
        if (error instanceof SandboxError) throw error;
        throw new SandboxError(
          WEB_SEARCH_ERRORS.TRANSPORT,
          `web_search transport failed: ${(error as Error).message}`,
        );
      }
      const responseHeaders = lowerHeaders(response.headers);
      if (host !== null) {
        politeness.report(host, {
          status: response.status,
          retryAfterMs: retryAfterToMs(responseHeaders['retry-after'], services.now()),
        });
      }
      rememberCookie(url, responseHeaders);
      const text = new TextDecoder().decode(response.body);
      const challenge = detectChallenge(response.status, responseHeaders, text);
      if (config.retry !== null && attempt < config.retry.maxAttempts
        && !challenge && config.retry.retryStatuses.has(response.status)) {
        const delay = retryDelayMs(
          responseHeaders['retry-after'], attempt, config.retry.baseDelayMs,
          config.retry.maxDelayMs, services.now(),
        );
        if (delay > 0) await services.sleep(delay);
        continue;
      }
      return { response, attempts: attempt, text, challenge };
    }
  }

  function buildOutput(
    input: QueryInput,
    results: readonly WebSearchResult[],
    cached: boolean,
    revalidated: boolean,
    attempts: number,
    degraded: WebSearchDegraded | null,
    pages: readonly WebSearchPage[] | null,
    engines: readonly WebSearchEngineOutcome[] | null,
    fusion: WebSearchFusion | null,
    usesRemaining: number | null,
  ): Readonly<Record<string, unknown>> {
    const citations = Object.freeze(results.map((result, index) => {
      const excerpt = citationExcerpt(result.snippet, input.query);
      return Object.freeze({
        index: index + 1, title: result.title, url: result.url, snippet: result.snippet,
        citedText: excerpt.citedText, startChar: excerpt.startChar, endChar: excerpt.endChar,
      });
    }));
    const output: Record<string, unknown> = {
      query: input.query, results, citations, cached, revalidated, attempts, usesRemaining,
      capabilities: config.policy, domainPolicy: config.domains, degraded,
    };
    if (engines !== null) output.engines = engines;
    if (fusion !== null) output.fusion = fusion;
    if (pages !== null) output.pages = pages;
    return Object.freeze(output);
  }

  function cachedFallback(
    entry: CacheEntry, code: string, message: string, status: number | null,
  ): { readonly entry: CacheEntry; readonly degraded: WebSearchDegraded } {
    return {
      entry,
      degraded: Object.freeze({ code, message, status, cachedFallback: true as const }),
    };
  }

  function storeCache(key: string, entry: CacheEntry): void {
    if (config.cache === null) return;
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > config.cache.maxEntries) {
      const oldest = cache.keys().next().value as string;
      cache.delete(oldest);
    }
  }

  async function readPages(
    results: readonly WebSearchResult[],
    readTop: number,
    runId: string,
    tenant: string | null,
    query: string,
  ): Promise<readonly WebSearchPage[]> {
    const pages: WebSearchPage[] = [];
    for (const result of results.slice(0, readTop)) {
      try {
        const raw = await fetchWithRetry(result.url, {}, runId, tenant);
        if (raw.challenge) {
          pages.push(Object.freeze({
            url: result.url, ok: false, status: raw.response.status, title: null, content: null,
            truncated: false,
            error: Object.freeze({ code: WEB_SEARCH_ERRORS.BOT_CHALLENGE, message: 'page returned a bot challenge' }),
          }));
        } else if (raw.response.status < 200 || raw.response.status >= 300) {
          const code = raw.response.status === 429 ? WEB_SEARCH_ERRORS.RATE_LIMITED : WEB_SEARCH_ERRORS.HTTP;
          pages.push(Object.freeze({
            url: result.url, ok: false, status: raw.response.status, title: null, content: null,
            truncated: false,
            error: Object.freeze({ code, message: `page returned HTTP ${raw.response.status}` }),
          }));
        } else {
          const extracted = extractPage(raw.text, config.maxContentChars, query);
          pages.push(Object.freeze({
            url: result.url, ok: true, status: raw.response.status,
            title: extracted.title, content: extracted.content, truncated: extracted.truncated, error: null,
          }));
        }
      } catch (error) {
        const failure = error as SandboxError;
        pages.push(Object.freeze({
          url: result.url, ok: false, status: null, title: null, content: null, truncated: false,
          error: Object.freeze({ code: failure.code, message: failure.message }),
        }));
      }
    }
    return Object.freeze(pages);
  }

  const inputSchema = deepFreeze({
    type: 'object',
    additionalProperties: false,
    properties: {
      query: {
        type: 'string', minLength: 1, maxLength: config.maxQueryChars,
        description: 'Search query text. Treated as data; do not include credentials.',
      },
      limit: {
        type: 'integer', minimum: 1, maximum: config.maxResults, default: config.limit,
        description: 'Maximum number of results to return.',
      },
      readTop: {
        type: 'integer', minimum: 0, maximum: config.maxReadTop, default: 0,
        description: 'Fetch and extract readable text for the top N result URLs.',
      },
    },
    required: ['query'],
  });

  return Object.freeze({
    name: WEB_SEARCH_TOOL_NAME,
    description: 'Search the web and return bounded, untrusted result records with optional readable page extracts.',
    inputSchema,
    async execute(rawInput: unknown, context: SandboxToolContext): Promise<Readonly<Record<string, unknown>>> {
      const input = parseQueryInput(rawInput, config);
      if (config.maxUses !== null && uses >= config.maxUses) {
        throw new SandboxError(
          WEB_SEARCH_ERRORS.USES_EXHAUSTED,
          `web_search call budget of ${config.maxUses} is exhausted`,
          { maxUses: config.maxUses },
        );
      }
      uses += 1;
      const usesRemaining = config.maxUses === null ? null : config.maxUses - uses;
      const runId = context.runId ?? 'sandbox-tools';
      const tenant = context.tenant === undefined ? null : context.tenant;
      const engineKey = config.endpoints !== null
        ? `multi:${config.endpoints.map((entry) => entry.href).join(',')}`
        : config.search === null ? config.endpoint : 'custom-search';
      const key = `${engineKey}|${input.query.toLowerCase()}|${input.limit}`;
      const cacheable = config.cache !== null;
      let entry = cacheable ? cache.get(key) : undefined;
      let results: readonly WebSearchResult[] | null = null;
      let enginesOutcome: readonly WebSearchEngineOutcome[] | null = null;
      let fusion: WebSearchFusion | null = null;
      let cached = false;
      let revalidated = false;
      let attempts = 0;
      let degraded: WebSearchDegraded | null = null;

      if (entry !== undefined && entry.expiresAt > services.now()) {
        results = entry.results;
        enginesOutcome = entry.engines;
        cached = true;
      } else if (config.endpoints !== null) {
        const outcomes: EngineAttempt[] = await Promise.all(config.endpoints.map(async (endpoint) => {
          try {
            const searchUrl = new URL(endpoint.href);
            searchUrl.searchParams.set('q', input.query);
            const raw = await fetchWithRetry(searchUrl.href, {}, runId, tenant);
            if (raw.challenge) {
              return {
                endpoint: endpoint.href, ok: false, results: [], attempts: raw.attempts,
                error: {
                  code: WEB_SEARCH_ERRORS.BOT_CHALLENGE,
                  message: 'search endpoint returned a bot challenge', status: raw.response.status,
                },
              };
            }
            if (raw.response.status < 200 || raw.response.status >= 300) {
              const code = raw.response.status === 429 ? WEB_SEARCH_ERRORS.RATE_LIMITED : WEB_SEARCH_ERRORS.HTTP;
              return {
                endpoint: endpoint.href, ok: false, results: [], attempts: raw.attempts,
                error: { code, message: `search endpoint returned HTTP ${raw.response.status}`, status: raw.response.status },
              };
            }
            return {
              endpoint: endpoint.href, ok: true, attempts: raw.attempts,
              results: parseDefaultResults(raw.text, raw.response.url, config, input.limit),
              error: null,
            };
          } catch (error) {
            const failure = error as SandboxError;
            return {
              endpoint: endpoint.href, ok: false, results: [], attempts: 1,
              error: { code: failure.code, message: failure.message, status: null },
            };
          }
        }));
        attempts = outcomes.reduce((sum, outcome) => sum + outcome.attempts, 0);
        enginesOutcome = Object.freeze(outcomes.map((outcome) => Object.freeze({
          endpoint: outcome.endpoint,
          ok: outcome.ok,
          results: outcome.results.length,
          attempts: outcome.attempts,
          error: outcome.error === null ? null : Object.freeze({ ...outcome.error }),
        })));
        const successful = outcomes.filter((outcome) => outcome.ok);
        if (successful.length > 0) {
          results = fuseRankedResults(successful.map((outcome) => outcome.results), input.limit);
          storeCache(key, {
            results, expiresAt: services.now() + cacheTtlMs(config),
            etag: null, lastModified: null, engines: enginesOutcome,
          });
        } else {
          const primary = primaryEngineError(outcomes);
          if (entry !== undefined) {
            const fallback = cachedFallback(entry, primary.code, primary.message, primary.status);
            results = fallback.entry.results;
            enginesOutcome = fallback.entry.engines;
            cached = true;
            degraded = fallback.degraded;
          } else {
            throw new SandboxError(primary.code, primary.message, { attempts, engines: enginesOutcome });
          }
        }
      } else {
        try {
          if (config.search !== null) {
            attempts = 1;
            const requestHeaders = Object.freeze(buildHeaders(config.endpoint, {}));
            let raw: unknown;
            try {
              raw = await config.search({
                query: input.query, limit: input.limit, headers: requestHeaders, runId, tenant,
              });
            } catch (error) {
              if (error instanceof SandboxError) throw error;
              throw new SandboxError(WEB_SEARCH_ERRORS.BACKEND, `web_search backend failed: ${(error as Error).message}`);
            }
            results = normalizeBackendResults(raw, config.endpointBase, config, input.limit);
            storeCache(key, {
              results, expiresAt: services.now() + cacheTtlMs(config),
              etag: null, lastModified: null, engines: null,
            });
          } else {
            const searchUrl = new URL(config.endpoint);
            searchUrl.searchParams.set('q', input.query);
            const conditional: Record<string, string> = {};
            if (entry !== undefined && config.cache !== null) {
              if (entry.etag !== null) conditional['if-none-match'] = entry.etag;
              if (entry.lastModified !== null) conditional['if-modified-since'] = entry.lastModified;
            }
            const raw = await fetchWithRetry(searchUrl.href, conditional, runId, tenant);
            attempts = raw.attempts;
            const headers = lowerHeaders(raw.response.headers);
            if (raw.challenge) {
              if (entry !== undefined) {
                const fallback = cachedFallback(entry, WEB_SEARCH_ERRORS.BOT_CHALLENGE, 'search endpoint returned a bot challenge', raw.response.status);
                results = fallback.entry.results;
                cached = true;
                degraded = fallback.degraded;
              } else {
                throw new SandboxError(WEB_SEARCH_ERRORS.BOT_CHALLENGE, 'search endpoint returned a bot challenge', {
                  status: raw.response.status, attempts,
                });
              }
            } else if (raw.response.status === 304 && entry !== undefined) {
              results = entry.results;
              cached = true;
              revalidated = true;
              const refreshed: CacheEntry = {
                results: entry.results,
                expiresAt: services.now() + cacheTtlMs(config),
                etag: entry.etag,
                lastModified: entry.lastModified,
                engines: null,
              };
              entry = refreshed;
              storeCache(key, refreshed);
            } else if (raw.response.status >= 200 && raw.response.status < 300) {
              results = parseDefaultResults(raw.text, raw.response.url, config, input.limit);
              storeCache(key, {
                results,
                expiresAt: services.now() + cacheTtlMs(config),
                etag: headers.etag ?? null,
                lastModified: headers['last-modified'] ?? null,
                engines: null,
              });
            } else {
              const code = raw.response.status === 429 ? WEB_SEARCH_ERRORS.RATE_LIMITED : WEB_SEARCH_ERRORS.HTTP;
              const message = `search endpoint returned HTTP ${raw.response.status}`;
              if (entry !== undefined) {
                const fallback = cachedFallback(entry, code, message, raw.response.status);
                results = fallback.entry.results;
                cached = true;
                degraded = fallback.degraded;
              } else {
                throw new SandboxError(code, message, { status: raw.response.status, attempts });
              }
            }
          }
        } catch (error) {
          if (error instanceof SandboxError && entry !== undefined) {
            const fallback = cachedFallback(entry, error.code, error.message, null);
            results = fallback.entry.results;
            enginesOutcome = fallback.entry.engines;
            cached = true;
            degraded = fallback.degraded;
          } else {
            throw error;
          }
        }
      }

      if (config.endpoints !== null && enginesOutcome !== null) {
        fusion = Object.freeze({
          algorithm: 'rrf' as const,
          k: SEARCH_FUSION_RRF_K,
          contributors: enginesOutcome.filter((entry) => entry.ok).length,
        });
      }
      const finalResults = results as readonly WebSearchResult[];
      const pages = input.readTop > 0
        ? await readPages(finalResults, input.readTop, runId, tenant, input.query)
        : null;
      const output = buildOutput(
        input, finalResults, cached, revalidated, attempts, degraded, pages, enginesOutcome, fusion,
        usesRemaining,
      );
      const confirmRisk = config.contentRisk.confirm;
      const review = await reviewWebSearchRisk(
        output,
        confirmRisk === null ? {} : { confirm: confirmRisk },
      );
      if (config.contentRisk.enforce && review.decision === 'stop') {
        throw new SandboxError(
          WEB_SEARCH_ERRORS.CONTENT_RISK,
          `web_search content risk level ${review.report.level} requires user confirmation`,
          {
            level: review.report.level,
            digest: review.report.digest,
            signals: review.report.signals.map((signal) => signal.id),
          },
        );
      }
      return Object.freeze({ ...output, contentRisk: review });
    },
  });
}
