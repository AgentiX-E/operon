// `operon-node models` subcommand: list descriptors, verify them offline, and
// download verified files into a cache directory. Argument mistakes exit 2,
// validation and download failures exit 1, and success exits 0; every run
// prints one JSON object on stdout.

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BROWSER_ERRORS } from '@agentix-e/operon-specs';
import type { ModelDescriptor } from '@agentix-e/operon-specs';
import { NODE_ERRORS, NodeError } from './errors.js';
import {
  ModelStoreError, createFileModelCache, loadModelDescriptors, modelStoreSha256, verifyModelCache,
} from './model-store.js';
import type { CachedModelReport } from './model-store.js';

export const MODELS_CLI_DEFAULTS = Object.freeze({
  baseUrl: 'https://huggingface.co',
  timeoutMs: 120000,
});

export interface ModelsCliOptions {
  readonly stdout?: { write(chunk: string): unknown };
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface ModelsCliArguments {
  readonly command: 'list' | 'verify' | 'setup';
  readonly model: string | null;
  readonly modelsDir: string | null;
  readonly cacheDir: string | null;
  readonly proxyUrl: string | null;
  readonly proxyUsername: string | null;
  readonly proxyPasswordFile: string | null;
}

const FLAGS = new Map<string, keyof Omit<ModelsCliArguments, 'command'>>([
  ['--model', 'model'],
  ['--models-dir', 'modelsDir'],
  ['--cache-dir', 'cacheDir'],
  ['--proxy-url', 'proxyUrl'],
  ['--proxy-username', 'proxyUsername'],
  ['--proxy-password-file', 'proxyPasswordFile'],
]);

const trimTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
};

/** Parse `models` subcommand arguments; throws a job-invalid NodeError. */
export function parseModelsArguments(argv: readonly string[]): ModelsCliArguments {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new NodeError(NODE_ERRORS.JOB_INVALID, 'models needs a subcommand: list, verify or setup');
  }
  const command = argv[0];
  if (command !== 'list' && command !== 'verify' && command !== 'setup') {
    throw new NodeError(NODE_ERRORS.JOB_INVALID, `unknown models subcommand ${String(command)}`);
  }
  const parsed: Record<string, string | null> = {
    model: null, modelsDir: null, cacheDir: null,
    proxyUrl: null, proxyUsername: null, proxyPasswordFile: null,
  };
  for (let index = 1; index < argv.length; index += 1) {
    const raw = argv[index];
    if (typeof raw !== 'string') throw new NodeError(NODE_ERRORS.JOB_INVALID, 'every argument must be a string');
    const equals = raw.indexOf('=');
    const flag = equals === -1 ? raw : raw.slice(0, equals);
    const key = FLAGS.get(flag);
    if (key === undefined) throw new NodeError(NODE_ERRORS.JOB_INVALID, `unknown argument ${raw}`);
    let value: string | undefined;
    if (equals !== -1) value = raw.slice(equals + 1);
    else {
      const next = argv[index + 1];
      if (typeof next === 'string' && !next.startsWith('--')) {
        value = next;
        index += 1;
      }
    }
    if (value === undefined || value.length === 0) {
      throw new NodeError(NODE_ERRORS.JOB_INVALID, `argument ${flag} needs a value`);
    }
    if (parsed[key] !== null) throw new NodeError(NODE_ERRORS.JOB_INVALID, `argument ${flag} appeared twice`);
    parsed[key] = value;
  }
  return {
    command,
    model: parsed.model ?? null,
    modelsDir: parsed.modelsDir ?? null,
    cacheDir: parsed.cacheDir ?? null,
    proxyUrl: parsed.proxyUrl ?? null,
    proxyUsername: parsed.proxyUsername ?? null,
    proxyPasswordFile: parsed.proxyPasswordFile ?? null,
  };
}

function resolveModelsDir(parsed: ModelsCliArguments, env: Readonly<Record<string, string | undefined>>, cwd: string): string {
  const candidate = parsed.modelsDir ?? env.OPERON_MODELS_DIR ?? join(cwd, 'models');
  const absolute = resolve(candidate);
  if (!existsSync(absolute)) {
    throw new ModelStoreError(BROWSER_ERRORS.MODEL_CONFIG, `models directory not found: ${candidate}`);
  }
  return absolute;
}

function selectDescriptors(descriptors: readonly ModelDescriptor[], model: string | null): readonly ModelDescriptor[] {
  if (model === null) return descriptors;
  const selected = descriptors.filter((descriptor) => descriptor.modelId === model);
  if (selected.length === 0) {
    throw new ModelStoreError(BROWSER_ERRORS.MODEL_CONFIG, `unknown model ${model}`);
  }
  return selected;
}

function basicAuthHeader(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

async function downloadToCache(
  descriptor: ModelDescriptor,
  cacheDir: string,
  parsed: ModelsCliArguments,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<number> {
  const cache = createFileModelCache(cacheDir);
  let downloaded = 0;
  let authorization: string | null = null;
  if (parsed.proxyUsername !== null || parsed.proxyPasswordFile !== null) {
    if (parsed.proxyUsername === null || parsed.proxyPasswordFile === null) {
      throw new NodeError(NODE_ERRORS.JOB_INVALID, '--proxy-username and --proxy-password-file must be set together');
    }
    let password: string;
    try {
      password = readFileSync(resolve(parsed.proxyPasswordFile), 'utf8').trim();
    } catch {
      throw new ModelStoreError(BROWSER_ERRORS.MODEL_CONFIG, 'proxy password file could not be read');
    }
    if (password.length === 0) {
      throw new ModelStoreError(BROWSER_ERRORS.MODEL_CONFIG, 'proxy password file is empty');
    }
    authorization = basicAuthHeader(parsed.proxyUsername, password);
  }
  const report = await verifyModelCache(cache, descriptor);
  const bad = new Set<string>([...report.missing, ...report.mismatched]);
  for (const file of descriptor.files) {
    if (!bad.has(file.path)) continue;
    const url = parsed.proxyUrl !== null
      ? `${trimTrailingSlashes(parsed.proxyUrl)}/node/models/${file.sha256}`
      : `${MODELS_CLI_DEFAULTS.baseUrl}/${descriptor.source.repo}/resolve/${descriptor.source.revision}/${file.path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers: authorization === null ? {} : { authorization },
        signal: controller.signal,
        redirect: 'follow',
      });
    } catch {
      clearTimeout(timer);
      throw new ModelStoreError(BROWSER_ERRORS.MODEL_DOWNLOAD, `download failed for ${file.path}`);
    }
    clearTimeout(timer);
    if (response.status !== 200) {
      throw new ModelStoreError(BROWSER_ERRORS.MODEL_DOWNLOAD, `model asset ${file.path} returned HTTP ${response.status}`, {
        path: file.path, status: response.status,
      });
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength !== file.bytes) {
      throw new ModelStoreError(BROWSER_ERRORS.MODEL_CHECKSUM, `model asset ${file.path} has an unexpected byte count`, {
        path: file.path, bytes: bytes.byteLength, expectedBytes: file.bytes,
      });
    }
    if (modelStoreSha256(bytes) !== file.sha256) {
      throw new ModelStoreError(BROWSER_ERRORS.MODEL_CHECKSUM, `model asset ${file.path} SHA-256 mismatch`, {
        path: file.path,
      });
    }
    await cache.put(file.path, bytes);
    downloaded += 1;
  }
  return downloaded;
}

function emit(stdout: { write(chunk: string): unknown }, payload: unknown): void {
  stdout.write(`${JSON.stringify(payload)}\n`);
}

/** Run one `models` subcommand; returns the process exit code. */
export async function runModelsCommand(argv: readonly string[], options: ModelsCliOptions = {}): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? MODELS_CLI_DEFAULTS.timeoutMs;
  try {
    const parsed = parseModelsArguments(argv);
    const modelsDir = resolveModelsDir(parsed, env, cwd);
    const descriptors = selectDescriptors(await loadModelDescriptors(modelsDir), parsed.model);
    if (parsed.command === 'list') {
      emit(stdout, {
        ok: true,
        models: descriptors.map((descriptor) => ({
          modelId: descriptor.modelId,
          family: descriptor.family,
          license: descriptor.license,
          revision: descriptor.source.revision,
          files: descriptor.files.length,
          bytes: descriptor.files.reduce((sum, file) => sum + file.bytes, 0),
          capabilities: [...descriptor.capabilities],
        })),
      });
      return 0;
    }
    if (parsed.command === 'verify') {
      let cache = null;
      if (parsed.cacheDir !== null) cache = createFileModelCache(parsed.cacheDir);
      const reports: CachedModelReport[] = [];
      for (const descriptor of descriptors) {
        if (cache === null) {
          reports.push(Object.freeze({
            modelId: descriptor.modelId,
            files: descriptor.files.length,
            bytes: descriptor.files.reduce((sum, file) => sum + file.bytes, 0),
            missing: Object.freeze([]),
            mismatched: Object.freeze([]),
            ok: true,
          }));
          continue;
        }
        reports.push(await verifyModelCache(cache, descriptor));
      }
      const ok = reports.every((report) => report.ok);
      emit(stdout, { ok, cacheDir: parsed.cacheDir, models: reports });
      return ok ? 0 : 1;
    }
    if (parsed.cacheDir === null) {
      throw new NodeError(NODE_ERRORS.JOB_INVALID, '--cache-dir is required for models setup');
    }
    if (parsed.proxyUrl !== null) {
      let proxy: URL;
      try {
        proxy = new URL(parsed.proxyUrl);
      } catch {
        throw new NodeError(NODE_ERRORS.JOB_INVALID, '--proxy-url must be a URL');
      }
      if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
        throw new NodeError(NODE_ERRORS.JOB_INVALID, '--proxy-url must be http or https');
      }
    }
    const models: Array<{ modelId: string; downloaded: number; files: number; cacheDir: string }> = [];
    for (const descriptor of descriptors) {
      const downloaded = await downloadToCache(
        descriptor, parsed.cacheDir, parsed, fetchImpl, timeoutMs,
      );
      models.push({
        modelId: descriptor.modelId,
        downloaded,
        files: descriptor.files.length,
        cacheDir: resolve(parsed.cacheDir),
      });
    }
    emit(stdout, { ok: true, models });
    return 0;
  } catch (error) {
    const code = error instanceof NodeError || error instanceof ModelStoreError
      ? error.code
      : BROWSER_ERRORS.MODEL_CONFIG;
    const message = error instanceof Error ? error.message : String(error);
    emit(stdout, { ok: false, code, message });
    return error instanceof NodeError && error.code === NODE_ERRORS.JOB_INVALID ? 2 : 1;
  }
}
