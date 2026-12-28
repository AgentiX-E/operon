// Egress-gated fetch loop: every hop is authorized and pinned.
//
// The policy decides one hop and the guard pins one hop's resolved addresses.
// A 3xx response names a new target, so the chain asks the gate again for
// every location instead of authorizing only the first URL. Method and body
// rewriting follows RFC 9110: 303 switches to GET (HEAD stays HEAD), 301/302
// turn POST into GET, 307/308 preserve both. Credential headers are dropped
// when a redirect crosses an origin, because the grant was for the first one.
// Byte accounting reports both wire bytes seen across the chain and the bytes
// actually retained for the caller.

import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import type { EgressGuard, PinnedAddress } from './egress-guard.js';

export const EGRESS_FETCH_DEFAULTS = Object.freeze({ maxRedirects: 10, maxBytes: 65536 });

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CREDENTIAL_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie']);
const BODY_HEADERS = new Set(['content-length', 'content-type']);
const REQUEST_DROP_HEADERS: ReadonlySet<string> = new Set(['host']);
const KEEP_ALL_HEADERS: ReadonlySet<string> = new Set();
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const METHOD_NAME = /^[A-Z]+$/;

export interface EgressHopRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | null;
  readonly pinned: readonly PinnedAddress[];
  readonly maxBytes: number;
}

export interface EgressHopResponse {
  readonly status: number;
  readonly headers?: Record<string, string>;
  readonly body?: Uint8Array;
  readonly wireBytes?: number;
  readonly truncated?: boolean;
}

export type EgressHop = (request: EgressHopRequest) => Promise<EgressHopResponse>;

export interface EgressFetchRequest {
  runId: string;
  url: string;
  method?: string;
  headers?: Record<string, string> | null;
  body?: string | Uint8Array | null;
  tenant?: string | null;
}

export interface EgressFetchOptions {
  guard: EgressGuard;
  hop: EgressHop;
  maxRedirects?: number;
  maxBytes?: number;
}

export interface EgressFetchHop {
  hop: number;
  url: string;
  method: string;
  via: string;
  status: number;
}

export interface EgressFetchResult {
  status: number;
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Uint8Array;
  hops: readonly EgressFetchHop[];
  bytes: number;
  retained: number;
  truncated: boolean;
}

export interface EgressFetcher {
  fetch(request: EgressFetchRequest): Promise<EgressFetchResult>;
}

const bad = (code: string, message: string, details: Record<string, unknown> = {}): SandboxError => (
  new SandboxError(code, message, details)
);

function normalizeHeaders(input: unknown, code: string, label: string, drop: ReadonlySet<string>): Record<string, string> {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw bad(code, `${label} must be an object`);
  const out: Record<string, string> = {};
  for (const [rawName, value] of Object.entries(input as Record<string, unknown>)) {
    if (!HEADER_NAME.test(rawName)) throw bad(code, `${label} header name is invalid`);
    if (typeof value !== 'string' || /[\r\n]/.test(value)) {
      throw bad(code, `${label} header value must be a single-line string`);
    }
    const name = rawName.toLowerCase();
    if (drop.has(name)) continue;
    // A header name is caller data: define an own property so `__proto__` stays
    // an ordinary header instead of reaching the prototype setter.
    Object.defineProperty(out, name, { value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function normalizeBody(input: unknown): Uint8Array | null {
  if (input === undefined || input === null) return null;
  if (typeof input === 'string') return new TextEncoder().encode(input);
  if (input instanceof Uint8Array) return input;
  throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'request body must be a string, Uint8Array or null');
}

function parseUrl(raw: unknown, malformedCode: string, schemeCode: string, base?: URL): URL {
  if (typeof raw !== 'string' || raw === '') throw bad(malformedCode, 'url must be a non-empty string');
  let parsed: URL;
  try {
    parsed = base === undefined ? new URL(raw) : new URL(raw, base);
  } catch {
    throw bad(malformedCode, `invalid url ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw bad(schemeCode, `scheme ${parsed.protocol} is not allowed`, { scheme: parsed.protocol });
  }
  return parsed;
}

interface NormalizedHopResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
  wireBytes: number;
  truncated: boolean;
}

function normalizeHopResponse(raw: unknown): NormalizedHopResponse {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw bad(SANDBOX_ERRORS.EGRESS_BAD_RESPONSE, 'hop response must be an object');
  }
  const record = raw as Record<string, unknown>;
  const status = record.status;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) {
    throw bad(SANDBOX_ERRORS.EGRESS_BAD_RESPONSE, 'hop response status must be an integer 100..599');
  }
  const headers = normalizeHeaders(record.headers, SANDBOX_ERRORS.EGRESS_BAD_RESPONSE, 'response', KEEP_ALL_HEADERS);
  const body = record.body === undefined ? new Uint8Array(0) : record.body;
  if (!(body instanceof Uint8Array)) {
    throw bad(SANDBOX_ERRORS.EGRESS_BAD_RESPONSE, 'hop response body must be a Uint8Array');
  }
  const wireBytes = record.wireBytes === undefined ? body.byteLength : record.wireBytes;
  if (typeof wireBytes !== 'number' || !Number.isInteger(wireBytes) || wireBytes < body.byteLength) {
    throw bad(SANDBOX_ERRORS.EGRESS_BAD_RESPONSE, 'hop response wireBytes must cover the retained body');
  }
  const truncated = record.truncated === undefined ? false : record.truncated;
  if (typeof truncated !== 'boolean') {
    throw bad(SANDBOX_ERRORS.EGRESS_BAD_RESPONSE, 'hop response truncated must be a boolean');
  }
  return { status, headers, body, wireBytes, truncated };
}

export function createEgressFetch(options: EgressFetchOptions): EgressFetcher {
  const guard = options?.guard;
  const hop = options?.hop;
  if (!guard || typeof guard.authorize !== 'function') {
    throw new TypeError('egress fetch requires an egress guard');
  }
  if (typeof hop !== 'function') throw new TypeError('egress fetch requires a hop function');
  const maxRedirects = options.maxRedirects === undefined
    ? EGRESS_FETCH_DEFAULTS.maxRedirects : options.maxRedirects;
  if (typeof maxRedirects !== 'number' || !Number.isInteger(maxRedirects) || maxRedirects < 0) {
    throw new TypeError('egress fetch maxRedirects must be a non-negative integer');
  }
  const maxBytes = options.maxBytes === undefined ? EGRESS_FETCH_DEFAULTS.maxBytes : options.maxBytes;
  if (typeof maxBytes !== 'number' || !Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError('egress fetch maxBytes must be a positive integer');
  }

  return {
    async fetch(request: EgressFetchRequest): Promise<EgressFetchResult> {
      if (request === null || typeof request !== 'object' || Array.isArray(request)) {
        throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'request must be an object');
      }
      const runId = request.runId;
      if (typeof runId !== 'string' || runId === '') {
        throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'runId is required');
      }
      let currentUrl = parseUrl(request.url, SANDBOX_ERRORS.EGRESS_BAD_REQUEST, SANDBOX_ERRORS.EGRESS_BAD_SCHEME);
      const rawMethod = request.method === undefined ? 'GET' : request.method;
      if (typeof rawMethod !== 'string') throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'method must be a string');
      let currentMethod = rawMethod.toUpperCase();
      if (!METHOD_NAME.test(currentMethod)) {
        throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, `invalid method ${rawMethod}`);
      }
      let currentHeaders = normalizeHeaders(
        request.headers, SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'request', REQUEST_DROP_HEADERS,
      );
      let body = normalizeBody(request.body);
      let tenant: string | null = null;
      if (request.tenant !== undefined && request.tenant !== null) {
        if (typeof request.tenant !== 'string' || request.tenant.trim() === '') {
          throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'tenant must be a non-empty string');
        }
        tenant = request.tenant.trim();
      }

      const hops: EgressFetchHop[] = [];
      const seen = new Set<string>();
      let bytes = 0;
      let redirects = 0;

      for (;;) {
        const target = currentUrl.href;
        const key = `${currentMethod} ${target}`;
        if (seen.has(key)) {
          throw bad(SANDBOX_ERRORS.EGRESS_REDIRECT_LOOP, `redirect loop at ${target}`, { url: target });
        }
        seen.add(key);
        const decision = await guard.authorize(
          tenant === null
            ? { runId, url: target, method: currentMethod }
            : { runId, url: target, method: currentMethod, tenant },
        );
        const response = normalizeHopResponse(await hop({
          url: target,
          method: currentMethod,
          headers: Object.freeze({ ...currentHeaders }),
          body,
          pinned: decision.pinned,
          maxBytes,
        }));
        bytes += response.wireBytes;
        hops.push({
          hop: hops.length + 1, url: target, method: currentMethod, via: decision.via, status: response.status,
        });

        const retarget = REDIRECT_STATUSES.has(response.status) ? response.headers.location : undefined;
        if (retarget === undefined) {
          const retained = response.body.byteLength > maxBytes
            ? response.body.subarray(0, maxBytes) : response.body;
          return Object.freeze({
            status: response.status,
            url: target,
            method: currentMethod,
            headers: Object.freeze(response.headers),
            body: retained,
            hops: Object.freeze(hops.map((entry) => Object.freeze(entry))),
            bytes,
            retained: retained.byteLength,
            truncated: response.truncated || retained.byteLength < response.body.byteLength,
          });
        }

        if (redirects === maxRedirects) {
          throw bad(SANDBOX_ERRORS.EGRESS_TOO_MANY_REDIRECTS, `redirect limit ${maxRedirects} exceeded`, { maxRedirects });
        }
        redirects += 1;
        const nextUrl = parseUrl(
          retarget, SANDBOX_ERRORS.EGRESS_BAD_REDIRECT, SANDBOX_ERRORS.EGRESS_BAD_REDIRECT, currentUrl,
        );
        if (response.status === 303) {
          body = null;
          if (currentMethod !== 'HEAD') currentMethod = 'GET';
        } else if ((response.status === 301 || response.status === 302) && currentMethod === 'POST') {
          currentMethod = 'GET';
          body = null;
        }
        const crossOrigin = nextUrl.origin !== currentUrl.origin;
        const nextHeaders: Record<string, string> = {};
        for (const [name, value] of Object.entries(currentHeaders)) {
          if (crossOrigin && CREDENTIAL_HEADERS.has(name)) continue;
          if (body === null && BODY_HEADERS.has(name)) continue;
          Object.defineProperty(nextHeaders, name, { value, enumerable: true, writable: true, configurable: true });
        }
        currentUrl = nextUrl;
        currentHeaders = nextHeaders;
      }
    },
  };
}
