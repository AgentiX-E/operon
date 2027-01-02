// Same-origin model asset proxy: serves descriptor-listed weights by SHA-256.
//
// The upstream location (a Hugging Face repository at a pinned revision, or a
// compatible mirror) and any upstream token stay on the node side. A request
// only names a 64-hex digest that appears in a loaded descriptor; anything
// else is a 404. Responses carry immutable cache headers and an ETag so a
// conditional request answers 304 without touching the network, and every
// upstream body is checked against the descriptor's byte count and SHA-256
// before it is handed back.

import { createHash } from 'node:crypto';
import { normalizeModelDescriptor } from '@agentix-e/operon-specs';
import type { ModelDescriptor } from '@agentix-e/operon-specs';
import { NodeError, NODE_ERRORS } from './errors.js';

export const MODEL_PROXY_DEFAULTS = Object.freeze({
  baseUrl: 'https://huggingface.co',
  timeoutMs: 120000,
});

export interface ModelProxyAsset {
  readonly sha256: string;
  readonly path: string;
  readonly bytes: number;
  readonly modelId: string;
  readonly repo: string;
  readonly revision: string;
}

export interface ModelProxyResponse {
  readonly status: 200 | 304 | 404 | 502;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | null;
}

export interface NodeModelProxy {
  readonly size: number;
  has(sha256: string): boolean;
  asset(sha256: string): ModelProxyAsset | null;
  handle(sha256: string, options?: { readonly ifNoneMatch?: string | null }): Promise<ModelProxyResponse>;
}

const HEX64 = /^[0-9a-f]{64}$/;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function proxyConfigFail(message: string): never {
  throw new NodeError(NODE_ERRORS.CONFIG, message);
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}

function parseProxyOptions(options: unknown): {
  assets: Map<string, ModelProxyAsset>;
  baseUrl: string;
  token: string | (() => string | undefined) | null;
  fetchImpl: typeof fetch;
  timeoutMs: number;
} {
  if (!isPlainObject(options)) proxyConfigFail('model proxy options must be an object');
  for (const key of Object.keys(options)) {
    if (!['descriptors', 'baseUrl', 'token', 'fetchImpl', 'timeoutMs'].includes(key)) {
      proxyConfigFail(`model proxy carries unknown field ${key}`);
    }
  }
  if (!Array.isArray(options.descriptors) || options.descriptors.length === 0) {
    proxyConfigFail('model proxy needs a non-empty descriptors array');
  }
  const assets = new Map<string, ModelProxyAsset>();
  for (const raw of options.descriptors) {
    let descriptor: ModelDescriptor;
    try {
      descriptor = normalizeModelDescriptor(raw);
    } catch (error) {
      proxyConfigFail(error instanceof Error ? error.message : String(error));
    }
    for (const file of descriptor.files) {
      const existing = assets.get(file.sha256);
      if (existing !== undefined) {
        if (existing.bytes !== file.bytes) {
          proxyConfigFail(`descriptor files disagree on the byte count for ${file.sha256}`);
        }
        continue;
      }
      assets.set(file.sha256, Object.freeze({
        sha256: file.sha256,
        path: file.path,
        bytes: file.bytes,
        modelId: descriptor.modelId,
        repo: descriptor.source.repo,
        revision: descriptor.source.revision,
      }));
    }
  }
  let baseUrl: string = MODEL_PROXY_DEFAULTS.baseUrl;
  if (options.baseUrl !== undefined) {
    if (typeof options.baseUrl !== 'string' || options.baseUrl.trim().length === 0) {
      proxyConfigFail('model proxy baseUrl must be a non-empty string');
    }
    let parsed: URL;
    try {
      parsed = new URL(options.baseUrl);
    } catch {
      proxyConfigFail('model proxy baseUrl must be a URL');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      proxyConfigFail('model proxy baseUrl must be http or https');
    }
    baseUrl = trimTrailingSlashes(options.baseUrl.trim());
  }
  let token: string | (() => string | undefined) | null = null;
  if (options.token !== undefined && options.token !== null) {
    if (typeof options.token === 'string') {
      if (options.token.length === 0) proxyConfigFail('model proxy token must not be empty');
      token = options.token;
    } else if (typeof options.token === 'function') {
      token = options.token as () => string | undefined;
    } else {
      proxyConfigFail('model proxy token must be a string or a resolver function');
    }
  }
  const fetchImpl = (options.fetchImpl ?? globalThis.fetch) as typeof fetch;
  if (typeof fetchImpl !== 'function') proxyConfigFail('model proxy needs a fetch implementation');
  let timeoutMs: number = MODEL_PROXY_DEFAULTS.timeoutMs;
  if (options.timeoutMs !== undefined) {
    if (typeof options.timeoutMs !== 'number' || !Number.isInteger(options.timeoutMs)
      || options.timeoutMs < 1 || options.timeoutMs > 3600000) {
      proxyConfigFail('model proxy timeoutMs must be an integer in [1, 3600000]');
    }
    timeoutMs = options.timeoutMs;
  }
  return { assets, baseUrl, token, fetchImpl, timeoutMs };
}

function normalizeEtag(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  let text = value.trim();
  if (text.startsWith('W/')) text = text.slice(2);
  if (text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1);
  return text.length === 0 ? null : text;
}

/** Create the same-origin model proxy over a descriptor set. */
export function createModelProxy(options: unknown): NodeModelProxy {
  const config = parseProxyOptions(options);
  const cacheHeaders = Object.freeze({
    'cache-control': 'public, max-age=31536000, immutable',
  });
  const lookup = (sha256: string): ModelProxyAsset | null => {
    if (typeof sha256 !== 'string' || !HEX64.test(sha256)) return null;
    return config.assets.get(sha256) ?? null;
  };
  const asset = (sha256: string): ModelProxyAsset | null => lookup(sha256);
  const has = (sha256: string): boolean => lookup(sha256) !== null;
  const handle = async (
    sha256: string,
    request: { readonly ifNoneMatch?: string | null } = {},
  ): Promise<ModelProxyResponse> => {
    const entry = lookup(sha256);
    if (entry === null) return Object.freeze({ status: 404, headers: Object.freeze({}), body: null });
    const etag = `"${entry.sha256}"`;
    const headers = Object.freeze({
      ...cacheHeaders,
      etag,
      'content-type': 'application/octet-stream',
    });
    if (normalizeEtag(request.ifNoneMatch) === entry.sha256) {
      return Object.freeze({ status: 304, headers, body: null });
    }
    const upstream = `${config.baseUrl}/${entry.repo}/resolve/${entry.revision}/${entry.path}`;
    const requestHeaders: Record<string, string> = {};
    if (config.token !== null) {
      const token = typeof config.token === 'function' ? config.token() : config.token;
      if (typeof token === 'string' && token.length > 0) requestHeaders.authorization = `Bearer ${token}`;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    let response: Response;
    try {
      response = await config.fetchImpl(upstream, {
        method: 'GET', headers: requestHeaders, signal: controller.signal, redirect: 'follow',
      });
    } catch {
      return Object.freeze({ status: 502, headers: Object.freeze({}), body: null });
    } finally {
      clearTimeout(timer);
    }
    if (response.status !== 200) {
      return Object.freeze({ status: 502, headers: Object.freeze({}), body: null });
    }
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch {
      return Object.freeze({ status: 502, headers: Object.freeze({}), body: null });
    }
    if (bytes.byteLength !== entry.bytes) {
      return Object.freeze({ status: 502, headers: Object.freeze({}), body: null });
    }
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== entry.sha256) {
      return Object.freeze({ status: 502, headers: Object.freeze({}), body: null });
    }
    return Object.freeze({
      status: 200,
      headers: Object.freeze({ ...headers, 'content-length': String(bytes.byteLength) }),
      body: bytes,
    });
  };
  return Object.freeze({ size: config.assets.size, has, asset, handle });
}
