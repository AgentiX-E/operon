// Model asset downloader and loader for browser and Node hosts.
//
// A descriptor (`operon.model.descriptor/1`) pins every file by path, byte
// count and SHA-256. This module streams bytes through ordered sources,
// verifies size and digest before anything reaches a cache or a model
// factory, falls back across sources, and keeps the cache hit path free of
// network requests. Nothing here imports `node:*`: hosts inject the cache and
// the fetch implementation, so the same code runs in a tab, a worker or a
// Node process.

import { BROWSER_ERRORS, normalizeModelDescriptor } from '@agentix-e/operon-specs';
import type { ModelDescriptor, ModelDescriptorFile } from '@agentix-e/operon-specs';

export class ModelDownloadError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ModelDownloadError';
    this.code = code;
    this.details = details;
  }
}

export class ModelProxyAuthError extends ModelDownloadError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super(BROWSER_ERRORS.MODEL_PROXY_AUTH, message, details);
    this.name = 'ModelProxyAuthError';
  }
}

export class ModelChecksumError extends ModelDownloadError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super(BROWSER_ERRORS.MODEL_CHECKSUM, message, details);
    this.name = 'ModelChecksumError';
  }
}

export class ModelExtractError extends ModelDownloadError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super(BROWSER_ERRORS.MODEL_EXTRACT, message, details);
    this.name = 'ModelExtractError';
  }
}

export const MODEL_DOWNLOADER_DEFAULTS = Object.freeze({
  concurrency: 4,
  retries: 2,
  timeoutMs: 120000,
  maxEntries: 256,
});

export interface ModelCache {
  get(path: string): Promise<Uint8Array | null> | Uint8Array | null;
  put(path: string, bytes: Uint8Array): Promise<void> | void;
  delete(path: string): Promise<void> | void;
  keys?(): Promise<readonly string[]> | readonly string[];
}

export interface ModelDownloadProgress {
  readonly path: string;
  readonly loaded: number;
  readonly total: number;
}

export interface ModelDownloaderOptions {
  readonly descriptor: unknown;
  readonly sources: readonly string[];
  readonly cache?: ModelCache;
  readonly concurrency?: number;
  readonly retries?: number;
  readonly timeoutMs?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof fetch;
  readonly onProgress?: (progress: ModelDownloadProgress) => void;
}

export interface ModelDownloadedFiles {
  readonly descriptor: ModelDescriptor;
  readonly files: ReadonlyMap<string, Uint8Array>;
}

export interface ModelCacheReport {
  readonly ok: boolean;
  readonly missing: readonly string[];
  readonly mismatched: readonly string[];
}

export interface ModelDownloader {
  readonly descriptor: ModelDescriptor;
  ensure(): Promise<ModelDownloadedFiles>;
  verify(): Promise<ModelCacheReport>;
  restoreArchive(source: string): Promise<ModelCacheReport>;
}

export interface ModelFactoryInput {
  readonly modelId: string;
  readonly descriptor: ModelDescriptor;
  readonly files: ReadonlyMap<string, Uint8Array>;
}

export type ModelFactory = (input: ModelFactoryInput) => unknown;

export interface ModelLoader {
  readonly modelId: string;
  load(): Promise<{ readonly modelId: string; readonly descriptor: ModelDescriptor; readonly files: ReadonlyMap<string, Uint8Array>; readonly model: unknown }>;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const hexOf = (buffer: ArrayBuffer): string => {
  const bytes = new Uint8Array(buffer);
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
};

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy);
  return hexOf(digest);
}

function memoryCache(): ModelCache {
  const entries = new Map<string, Uint8Array>();
  return {
    get: (path) => entries.get(path) ?? null,
    put: (path, bytes) => { entries.set(path, bytes); },
    delete: (path) => { entries.delete(path); },
  };
}

function downloaderConfigFail(message: string): never {
  throw new ModelDownloadError(BROWSER_ERRORS.MODEL_CONFIG, message);
}

function parseDownloaderOptions(options: unknown): {
  descriptor: ModelDescriptor;
  sources: readonly string[];
  cache: ModelCache;
  concurrency: number;
  retries: number;
  timeoutMs: number;
  headers: Readonly<Record<string, string>>;
  fetchImpl: typeof fetch;
  onProgress: ((progress: ModelDownloadProgress) => void) | null;
} {
  if (!isPlainObject(options)) downloaderConfigFail('model downloader options must be an object');
  const allowed = [
    'descriptor', 'sources', 'cache', 'concurrency', 'retries', 'timeoutMs', 'headers',
    'fetchImpl', 'onProgress',
  ];
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) downloaderConfigFail(`model downloader carries unknown field ${key}`);
  }
  let descriptor: ModelDescriptor;
  try {
    descriptor = normalizeModelDescriptor(options.descriptor);
  } catch (error) {
    downloaderConfigFail(errorMessage(error));
  }
  if (!Array.isArray(options.sources) || options.sources.length === 0) {
    downloaderConfigFail('model downloader needs at least one source base URL');
  }
  const sources: string[] = [];
  for (const source of options.sources) {
    if (typeof source !== 'string' || source.trim().length === 0) {
      downloaderConfigFail('every model downloader source must be a non-empty URL string');
    }
    let parsed: URL;
    try {
      parsed = new URL(source);
    } catch {
      downloaderConfigFail(`model downloader source is not a URL: ${source}`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      downloaderConfigFail(`model downloader source must be http or https: ${source}`);
    }
    // Trim trailing slashes without a quantifier regex so a source with many
    // slashes cannot trigger polynomial backtracking.
    let end = source.length;
    while (end > 0 && source.charCodeAt(end - 1) === 47) end -= 1;
    sources.push(source.slice(0, end));
  }
  let cache: ModelCache = memoryCache();
  if (options.cache !== undefined) {
    const raw = options.cache;
    if (!isPlainObject(raw) || typeof raw.get !== 'function' || typeof raw.put !== 'function'
      || typeof raw.delete !== 'function') {
      downloaderConfigFail('model cache must implement get, put and delete');
    }
    cache = raw as unknown as ModelCache;
  }
  const integer = (value: unknown, name: string, min: number, max: number): number => {
    if (value === undefined) return Number(MODEL_DOWNLOADER_DEFAULTS[name as keyof typeof MODEL_DOWNLOADER_DEFAULTS]);
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      downloaderConfigFail(`${name} must be an integer in [${min}, ${max}]`);
    }
    return value;
  };
  const concurrency = integer(options.concurrency, 'concurrency', 1, 32);
  const retries = integer(options.retries, 'retries', 0, 10);
  const timeoutMs = integer(options.timeoutMs, 'timeoutMs', 1, 3600000);
  let headers: Readonly<Record<string, string>> = Object.freeze({});
  if (options.headers !== undefined) {
    if (!isPlainObject(options.headers)) downloaderConfigFail('model downloader headers must be an object');
    const copy: Record<string, string> = {};
    for (const [name, value] of Object.entries(options.headers)) {
      if (typeof value !== 'string') downloaderConfigFail(`header ${name} must be a string`);
      copy[name] = value;
    }
    headers = Object.freeze(copy);
  }
  const fetchImpl = (options.fetchImpl ?? globalThis.fetch) as typeof fetch;
  if (typeof fetchImpl !== 'function') downloaderConfigFail('model downloader needs a fetch implementation');
  let onProgress: ((progress: ModelDownloadProgress) => void) | null = null;
  if (options.onProgress !== undefined) {
    if (typeof options.onProgress !== 'function') downloaderConfigFail('onProgress must be a function');
    onProgress = options.onProgress as (progress: ModelDownloadProgress) => void;
  }
  return { descriptor, sources, cache, concurrency, retries, timeoutMs, headers, fetchImpl, onProgress };
}

async function readChunks(
  response: Response,
  expectedBytes: number,
  path: string,
  onProgress: ((progress: ModelDownloadProgress) => void) | null,
): Promise<Uint8Array> {
  const body = response.body;
  if (body === null || typeof body.getReader !== 'function') {
    const fallback = new Uint8Array(await response.arrayBuffer());
    if (fallback.length !== expectedBytes) {
      throw new ModelChecksumError(
        `model file ${path} has ${fallback.length} bytes, expected ${expectedBytes}`,
        { path, bytes: fallback.length, expectedBytes },
      );
    }
    onProgress?.({ path, loaded: fallback.length, total: expectedBytes });
    return fallback;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    const chunk = step.value as Uint8Array;
    loaded += chunk.byteLength;
    if (loaded > expectedBytes) {
      await reader.cancel();
      throw new ModelChecksumError(
        `model file ${path} exceeds its declared ${expectedBytes} bytes`,
        { path, expectedBytes },
      );
    }
    chunks.push(chunk);
    onProgress?.({ path, loaded, total: expectedBytes });
  }
  if (loaded !== expectedBytes) {
    throw new ModelChecksumError(
      `model file ${path} has ${loaded} bytes, expected ${expectedBytes}`,
      { path, bytes: loaded, expectedBytes },
    );
  }
  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  headers: Readonly<Record<string, string>>,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await fetchImpl(url, { method: 'GET', headers: { ...headers }, signal: controller.signal, redirect: 'follow' });
  } catch (error) {
    if (timedOut) {
      throw new ModelDownloadError(BROWSER_ERRORS.MODEL_TIMEOUT, `model download timed out after ${timeoutMs}ms`, { timeoutMs });
    }
    throw new ModelDownloadError(BROWSER_ERRORS.MODEL_DOWNLOAD, `model download failed: ${errorMessage(error)}`, { url });
  } finally {
    clearTimeout(timer);
  }
}

async function downloadFile(
  file: ModelDescriptorFile,
  config: ReturnType<typeof parseDownloaderOptions>,
): Promise<Uint8Array> {
  let lastError = new ModelDownloadError(
    BROWSER_ERRORS.MODEL_DOWNLOAD,
    `model file ${file.path} could not be downloaded from any source`,
    { path: file.path },
  );
  for (const base of config.sources) {
    const url = `${base}/${file.path}`;
    for (let attempt = 0; attempt <= config.retries; attempt += 1) {
      let response: Response;
      try {
        response = await fetchWithTimeout(config.fetchImpl, url, config.headers, config.timeoutMs);
      } catch (error) {
        if (error instanceof ModelDownloadError && error.code === BROWSER_ERRORS.MODEL_TIMEOUT) {
          lastError = error;
          continue;
        }
        throw error;
      }
      if (response.status === 407) {
        throw new ModelProxyAuthError('model proxy rejected the supplied credentials', { path: file.path, source: base });
      }
      if (response.status !== 200) {
        lastError = new ModelDownloadError(
          BROWSER_ERRORS.MODEL_DOWNLOAD,
          `model source returned HTTP ${response.status} for ${file.path}`,
          { path: file.path, status: response.status, source: base },
        );
        if (response.status >= 500 || response.status === 429) continue;
        break;
      }
      const bytes = await readChunks(response, file.bytes, file.path, config.onProgress);
      const digest = await sha256Hex(bytes);
      if (digest !== file.sha256) {
        throw new ModelChecksumError(
          `model file ${file.path} SHA-256 ${digest} does not match ${file.sha256}`,
          { path: file.path, sha256: digest, expectedSha256: file.sha256 },
        );
      }
      return bytes;
    }
  }
  throw lastError;
}

/** Create a model downloader over a descriptor, ordered sources and a cache. */
export function createModelDownloader(options: unknown): ModelDownloader {
  const config = parseDownloaderOptions(options);
  const { descriptor, cache } = config;
  const files = descriptor.files;

  const verify = async (): Promise<ModelCacheReport> => {
    const missing: string[] = [];
    const mismatched: string[] = [];
    for (const file of files) {
      const cached = await Promise.resolve(cache.get(file.path));
      if (cached === null || cached === undefined) {
        missing.push(file.path);
        continue;
      }
      if (cached.byteLength !== file.bytes || await sha256Hex(cached) !== file.sha256) {
        mismatched.push(file.path);
      }
    }
    return Object.freeze({ ok: missing.length === 0 && mismatched.length === 0, missing: Object.freeze(missing), mismatched: Object.freeze(mismatched) });
  };

  const ensure = async (): Promise<ModelDownloadedFiles> => {
    const report = await verify();
    if (report.ok) {
      const resolved = new Map<string, Uint8Array>();
      for (const file of files) {
        const cached = await Promise.resolve(cache.get(file.path));
        if (cached !== null) resolved.set(file.path, cached);
      }
      return Object.freeze({ descriptor, files: resolved });
    }
    const resolved = new Map<string, Uint8Array>();
    const written: string[] = [];
    const queue = files.filter((file) => report.missing.includes(file.path) || report.mismatched.includes(file.path));
    let cursor = 0;
    let failure: unknown = null;
    const worker = async (): Promise<void> => {
      for (;;) {
        if (failure !== null) return;
        const index = cursor;
        cursor += 1;
        const file = queue[index];
        if (file === undefined) return;
        try {
          const bytes = await downloadFile(file, config);
          await cache.put(file.path, bytes);
          written.push(file.path);
          resolved.set(file.path, bytes);
        } catch (error) {
          failure = error;
          throw error;
        }
      }
    };
    try {
      const workers = Array.from({ length: Math.min(config.concurrency, queue.length) }, () => worker());
      await Promise.all(workers);
      for (const file of files) {
        const match = resolved.get(file.path);
        if (match !== undefined) continue;
        const cached = await Promise.resolve(cache.get(file.path));
        if (cached !== null && cached.byteLength === file.bytes && await sha256Hex(cached) === file.sha256) {
          resolved.set(file.path, cached);
        } else {
          throw new ModelChecksumError(`model file ${file.path} is missing after download`, { path: file.path });
        }
      }
    } catch (error) {
      for (const path of written) await Promise.resolve(cache.delete(path));
      throw error instanceof ModelDownloadError
        ? error
        : new ModelDownloadError(BROWSER_ERRORS.MODEL_DOWNLOAD, `model download failed: ${errorMessage(error)}`);
    }
    return Object.freeze({ descriptor, files: resolved });
  };

  const restoreArchive = async (source: string): Promise<ModelCacheReport> => {
    const archive = descriptor.archive;
    if (archive === undefined) {
      throw new ModelDownloadError(
        BROWSER_ERRORS.MODEL_CONFIG,
        `model ${descriptor.modelId} has no archive entry`,
        { modelId: descriptor.modelId },
      );
    }
    if (typeof source !== 'string' || source.trim().length === 0) {
      throw new ModelDownloadError(BROWSER_ERRORS.MODEL_CONFIG, 'archive source must be a non-empty URL');
    }
    const response = await fetchWithTimeout(config.fetchImpl, source, config.headers, config.timeoutMs);
    if (response.status === 407) {
      throw new ModelProxyAuthError('model archive source rejected the supplied credentials', { source });
    }
    if (response.status !== 200) {
      throw new ModelDownloadError(
        BROWSER_ERRORS.MODEL_DOWNLOAD,
        `model archive source returned HTTP ${response.status}`,
        { source, status: response.status },
      );
    }
    const bytes = await readChunks(response, archive.bytes, archive.name, null);
    const digest = await sha256Hex(bytes);
    if (digest !== archive.sha256) {
      throw new ModelChecksumError(
        `model archive ${archive.name} SHA-256 ${digest} does not match ${archive.sha256}`,
        { path: archive.name, sha256: digest, expectedSha256: archive.sha256 },
      );
    }
    const entries = await extractZipArchive(bytes);
    const written: string[] = [];
    try {
      for (const file of files) {
        const entry = entries.get(file.path);
        if (entry === undefined) {
          throw new ModelExtractError(`model archive ${archive.name} is missing ${file.path}`, { path: file.path });
        }
        if (entry.byteLength !== file.bytes) {
          throw new ModelChecksumError(
            `model file ${file.path} has ${entry.byteLength} bytes, expected ${file.bytes}`,
            { path: file.path, bytes: entry.byteLength, expectedBytes: file.bytes },
          );
        }
        const fileDigest = await sha256Hex(entry);
        if (fileDigest !== file.sha256) {
          throw new ModelChecksumError(
            `model file ${file.path} SHA-256 ${fileDigest} does not match ${file.sha256}`,
            { path: file.path, sha256: fileDigest, expectedSha256: file.sha256 },
          );
        }
        await cache.put(file.path, entry);
        written.push(file.path);
      }
    } catch (error) {
      for (const path of written) await Promise.resolve(cache.delete(path));
      throw error instanceof ModelDownloadError
        ? error
        : new ModelDownloadError(BROWSER_ERRORS.MODEL_DOWNLOAD, `model archive restore failed: ${errorMessage(error)}`);
    }
    return verify();
  };

  return Object.freeze({ descriptor, ensure, verify, restoreArchive });
}

/** Create a loader that hands verified bytes to a host model factory once. */
export function createModelLoader(options: unknown): ModelLoader {
  if (!isPlainObject(options)) downloaderConfigFail('model loader options must be an object');
  for (const key of Object.keys(options)) {
    if (key !== 'downloader' && key !== 'modelFactory') {
      downloaderConfigFail(`model loader carries unknown field ${key}`);
    }
  }
  const rawDownloader = options.downloader;
  if (!isPlainObject(rawDownloader) || typeof rawDownloader.ensure !== 'function' || !isPlainObject(rawDownloader.descriptor)) {
    downloaderConfigFail('model loader needs a downloader with ensure() and a descriptor');
  }
  if (typeof options.modelFactory !== 'function') {
    downloaderConfigFail('model loader needs a modelFactory function');
  }
  const downloader = rawDownloader as unknown as ModelDownloader;
  const modelFactory = options.modelFactory as ModelFactory;
  let loaded: { readonly modelId: string; readonly descriptor: ModelDescriptor; readonly files: ReadonlyMap<string, Uint8Array>; readonly model: unknown } | null = null;
  const load = async () => {
    if (loaded !== null) return loaded;
    const ensured = await downloader.ensure();
    const model = await Promise.resolve(modelFactory({
      modelId: ensured.descriptor.modelId,
      descriptor: ensured.descriptor,
      files: ensured.files,
    }));
    loaded = Object.freeze({
      modelId: ensured.descriptor.modelId,
      descriptor: ensured.descriptor,
      files: ensured.files,
      model,
    });
    return loaded;
  };
  return Object.freeze({ modelId: downloader.descriptor.modelId, load });
}

// ── ZIP extraction ────────────────────────────────────────────────────────

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

const u16 = (view: DataView, offset: number): number => view.getUint16(offset, true);
const u32 = (view: DataView, offset: number): number => view.getUint32(offset, true);

/** Reject absolute paths, drive letters, backslashes and parent traversal. */
export function safeArchiveEntryPath(name: string): string {
  if (typeof name !== 'string' || name.length === 0 || name.length > 512) {
    throw new ModelExtractError('archive entry name is empty or too long');
  }
  if (name.includes('\\') || name.includes('\0')) {
    throw new ModelExtractError(`archive entry name is unsafe: ${name}`);
  }
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new ModelExtractError(`archive entry path must be relative: ${name}`);
  }
  for (const segment of name.split('/')) {
    if (segment === '..') throw new ModelExtractError(`archive entry path escapes the archive: ${name}`);
  }
  return name;
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'function') {
    throw new ModelExtractError('deflate-raw extraction needs DecompressionStream');
  }
  const input = new Uint8Array(data.byteLength);
  input.set(data);
  try {
    const stream = new Response(new Blob([input]).stream().pipeThrough(new DecompressionStream('deflate-raw')));
    return new Uint8Array(await stream.arrayBuffer());
  } catch (error) {
    throw new ModelExtractError(`archive entry could not be inflated: ${errorMessage(error)}`);
  }
}

/** Extract a ZIP archive in memory, refusing any path that escapes it. */
export async function extractZipArchive(input: unknown): Promise<Map<string, Uint8Array>> {
  if (!(input instanceof Uint8Array) || input.byteLength < 22) {
    throw new ModelExtractError('archive must be a ZIP byte array');
  }
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  let eocd = -1;
  const lowest = Math.max(0, input.byteLength - 65557);
  for (let offset = input.byteLength - 22; offset >= lowest; offset -= 1) {
    if (u32(view, offset) === EOCD_SIGNATURE) {
      eocd = offset;
      break;
    }
  }
  if (eocd === -1) throw new ModelExtractError('archive has no end-of-central-directory record');
  const diskNumber = u16(view, eocd + 4);
  const centralDisk = u16(view, eocd + 6);
  if (diskNumber !== 0 || centralDisk !== 0) throw new ModelExtractError('multi-disk archives are not supported');
  const entryCount = u16(view, eocd + 10);
  const centralSize = u32(view, eocd + 12);
  const centralOffset = u32(view, eocd + 16);
  if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new ModelExtractError('ZIP64 archives are not supported');
  }
  if (entryCount > MODEL_DOWNLOADER_DEFAULTS.maxEntries) {
    throw new ModelExtractError(`archive has too many entries (${entryCount})`);
  }
  if (centralOffset + centralSize > input.byteLength) {
    throw new ModelExtractError('archive central directory lies outside the archive');
  }
  const result = new Map<string, Uint8Array>();
  let cursor = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > input.byteLength || u32(view, cursor) !== CENTRAL_SIGNATURE) {
      throw new ModelExtractError('archive central directory entry is malformed');
    }
    const method = u16(view, cursor + 10);
    const compressedSize = u32(view, cursor + 20);
    const uncompressedSize = u32(view, cursor + 24);
    const nameLength = u16(view, cursor + 28);
    const extraLength = u16(view, cursor + 30);
    const commentLength = u16(view, cursor + 32);
    const localOffset = u32(view, cursor + 42);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > input.byteLength) throw new ModelExtractError('archive entry name is truncated');
    let name: string;
    try {
      name = new TextDecoder('utf-8', { fatal: true }).decode(input.subarray(nameStart, nameEnd));
    } catch {
      throw new ModelExtractError('archive entry name is not valid UTF-8');
    }
    const safeName = safeArchiveEntryPath(name);
    cursor = nameEnd + extraLength + commentLength;
    const entry = resolveLocalEntry(view, input, localOffset, compressedSize, uncompressedSize, method);
    const bytes = method === 0
      ? entry.data
      : await inflateRaw(entry.data);
    if (bytes.byteLength !== uncompressedSize) {
      throw new ModelExtractError(`archive entry ${safeName} size mismatch`);
    }
    if (result.has(safeName)) throw new ModelExtractError(`archive has duplicate entry ${safeName}`);
    result.set(safeName, bytes);
  }
  return result;
}

function resolveLocalEntry(
  view: DataView,
  input: Uint8Array,
  localOffset: number,
  compressedSize: number,
  uncompressedSize: number,
  method: number,
): { readonly data: Uint8Array } {
  if (method !== 0 && method !== 8) {
    throw new ModelExtractError(`archive compression method ${method} is not supported`);
  }
  if (localOffset + 30 > input.byteLength || u32(view, localOffset) !== LOCAL_SIGNATURE) {
    throw new ModelExtractError('archive local entry header is malformed');
  }
  const nameLength = u16(view, localOffset + 26);
  const extraLength = u16(view, localOffset + 28);
  const start = localOffset + 30 + nameLength + extraLength;
  const end = start + compressedSize;
  if (end > input.byteLength) throw new ModelExtractError('archive entry data is truncated');
  if (method === 0 && compressedSize !== uncompressedSize) {
    throw new ModelExtractError('stored archive entry sizes disagree');
  }
  return { data: input.subarray(start, end) };
}
