// Node-side model asset storage: a directory-backed cache keyed by the
// descriptor's relative file paths, plus descriptor loading from `models/`.
// Paths are confined to the cache root, writes are atomic (temp file plus
// rename) and every descriptor passes the shared normalizer before any byte
// is accepted.

import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { BROWSER_ERRORS, normalizeModelDescriptor } from '@agentix-e/operon-specs';
import type { ModelDescriptor } from '@agentix-e/operon-specs';

export class ModelStoreError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ModelStoreError';
    this.code = code;
    this.details = details;
  }
}

export interface FileModelCache {
  readonly root: string;
  get(path: string): Promise<Uint8Array | null>;
  put(path: string, bytes: Uint8Array): Promise<void>;
  delete(path: string): Promise<void>;
  keys(): Promise<readonly string[]>;
}

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function cachePath(root: string, path: string): string {
  if (typeof path !== 'string' || path.length === 0 || path.startsWith('/') || path.includes('\\')) {
    throw new ModelStoreError(BROWSER_ERRORS.MODEL_CONFIG, `invalid cache path ${String(path)}`);
  }
  const segments = path.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      throw new ModelStoreError(BROWSER_ERRORS.MODEL_CONFIG, `invalid cache path ${path}`);
    }
  }
  const target = resolve(root, ...segments);
  if (!target.startsWith(`${root}${sep}`)) {
    throw new ModelStoreError(BROWSER_ERRORS.MODEL_CONFIG, `cache path escapes the root: ${path}`);
  }
  return target;
}

/** Create a directory-backed cache confined to `root`. */
export function createFileModelCache(root: unknown): FileModelCache {
  if (typeof root !== 'string' || root.trim().length === 0) {
    throw new ModelStoreError(BROWSER_ERRORS.MODEL_CONFIG, 'cache root must be a non-empty path');
  }
  const absolute = resolve(root);
  let counter = 0;
  return {
    root: absolute,
    get: async (path: string): Promise<Uint8Array | null> => {
      const target = cachePath(absolute, path);
      try {
        return new Uint8Array(await readFile(target));
      } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') return null;
        throw new ModelStoreError(BROWSER_ERRORS.MODEL_DOWNLOAD, `cache read failed for ${path}`, { path });
      }
    },
    put: async (path: string, bytes: Uint8Array): Promise<void> => {
      const target = cachePath(absolute, path);
      await mkdir(dirname(target), { recursive: true });
      counter += 1;
      const temporary = `${target}.tmp-${process.pid}-${counter}`;
      await writeFile(temporary, bytes);
      await rename(temporary, target);
    },
    delete: async (path: string): Promise<void> => {
      await rm(cachePath(absolute, path), { force: true });
    },
    keys: async (): Promise<readonly string[]> => {
      const out: string[] = [];
      const walk = async (dir: string, prefix: string): Promise<void> => {
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch (error) {
          if ((error as { code?: string }).code === 'ENOENT') return;
          throw error;
        }
        for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
          if (entry.name.includes('.tmp-')) continue;
          const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
          if (entry.isDirectory()) await walk(join(dir, entry.name), rel);
          else if (entry.isFile()) out.push(rel);
        }
      };
      await walk(absolute, '');
      return Object.freeze(out);
    },
  };
}

/** Load and normalize every `*.descriptor.json` file in a models directory. */
export async function loadModelDescriptors(dir: unknown): Promise<readonly ModelDescriptor[]> {
  if (typeof dir !== 'string' || dir.trim().length === 0) {
    throw new ModelStoreError(BROWSER_ERRORS.MODEL_CONFIG, 'models directory must be a non-empty path');
  }
  let names: string[];
  try {
    names = (await readdir(resolve(dir))).filter((name) => name.endsWith('.descriptor.json')).sort();
  } catch {
    throw new ModelStoreError(BROWSER_ERRORS.MODEL_CONFIG, `models directory could not be read: ${dir}`);
  }
  if (names.length === 0) {
    throw new ModelStoreError(BROWSER_ERRORS.MODEL_CONFIG, `models directory has no descriptors: ${dir}`);
  }
  const out: ModelDescriptor[] = [];
  for (const name of names) {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(resolve(dir), name), 'utf8'));
    } catch (error) {
      throw new ModelStoreError(BROWSER_ERRORS.MODEL_CONFIG, `descriptor ${name} is not valid JSON`, { file: name });
    }
    try {
      out.push(normalizeModelDescriptor(raw));
    } catch (error) {
      throw new ModelStoreError(
        BROWSER_ERRORS.MODEL_CONFIG,
        `descriptor ${name} is invalid: ${String(error)}`,
        { file: name },
      );
    }
  }
  return Object.freeze(out);
}

export interface CachedModelReport {
  readonly modelId: string;
  readonly files: number;
  readonly bytes: number;
  readonly missing: readonly string[];
  readonly mismatched: readonly string[];
  readonly ok: boolean;
}

/** Verify the cache against a descriptor without touching the network. */
export async function verifyModelCache(
  cache: Pick<FileModelCache, 'get'>,
  descriptor: ModelDescriptor,
): Promise<CachedModelReport> {
  const missing: string[] = [];
  const mismatched: string[] = [];
  let bytes = 0;
  for (const file of descriptor.files) {
    const cached = await cache.get(file.path);
    if (cached === null) {
      missing.push(file.path);
      continue;
    }
    if (cached.byteLength !== file.bytes || sha256Hex(cached) !== file.sha256) {
      mismatched.push(file.path);
      continue;
    }
    bytes += cached.byteLength;
  }
  return Object.freeze({
    modelId: descriptor.modelId,
    files: descriptor.files.length,
    bytes,
    missing: Object.freeze(missing),
    mismatched: Object.freeze(mismatched),
    ok: missing.length === 0 && mismatched.length === 0,
  });
}

export function modelStoreSha256(bytes: Uint8Array): string {
  return sha256Hex(bytes);
}
