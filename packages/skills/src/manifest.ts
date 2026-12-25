// Per-file skill manifest: one SHA-256 per file over its exact UTF-8 bytes plus
// one manifest digest over the path-sorted entry list.
//
// A manifest pins a file set, not an object graph: reviewers, approval gates
// and host receipts can name a single file by digest and the whole set by the
// manifest digest. Paths are relative POSIX paths with no empty, `.` or `..`
// segment, no backslash and no control character, so a manifest can never name
// a location outside the skill directory.

import { createHash } from 'node:crypto';
import { canonical, hashCanonicalJson } from './hash.js';

export const SKILL_MANIFEST_SCHEMA = 'operon.skills.manifest/1' as const;

export const SKILL_MANIFEST_LIMITS = Object.freeze({
  maxFiles: 128,
  pathChars: 256,
  contentBytes: 1048576,
  totalBytes: 4194304,
});

export const SKILL_MANIFEST_ERRORS = Object.freeze({
  INPUT: 'E_SKILL_MANIFEST_INPUT',
  DIGEST: 'E_SKILL_MANIFEST_DIGEST',
} as const);

export class SkillManifestError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'SkillManifestError';
    this.code = code;
    this.details = details;
  }
}

export interface SkillManifestFileInput {
  readonly path: string;
  readonly content: string;
}

export interface SkillManifestEntry {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface SkillManifest {
  readonly schema: typeof SKILL_MANIFEST_SCHEMA;
  readonly files: readonly SkillManifestEntry[];
  readonly digest: string;
}

const HEX64 = /^[0-9a-f]{64}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const invalid = (message: string, details: Record<string, unknown> = {}): SkillManifestError =>
  new SkillManifestError(SKILL_MANIFEST_ERRORS.INPUT, message, details);

/** SHA-256 over the UTF-8 bytes of a file's content. */
export function fileDigest(content: string): string {
  return createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');
}

function validPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > SKILL_MANIFEST_LIMITS.pathChars) {
    return false;
  }
  if (path.startsWith('/') || path.endsWith('/') || path.includes('\\')) return false;
  for (let index = 0; index < path.length; index += 1) {
    const code = path.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return path.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

function manifestDigest(entries: readonly SkillManifestEntry[]): string {
  return hashCanonicalJson(canonical({ schema: SKILL_MANIFEST_SCHEMA, files: entries }));
}

function readEntry(path: unknown, content: unknown, total: { bytes: number }): SkillManifestEntry {
  if (!validPath(path)) {
    throw invalid('a manifest path is a relative POSIX path of 1..256 characters without control characters', { path: path ?? null });
  }
  if (typeof content !== 'string') {
    throw invalid(`file ${path} needs string content`, { path });
  }
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > SKILL_MANIFEST_LIMITS.contentBytes) {
    throw invalid(`file ${path} exceeds ${SKILL_MANIFEST_LIMITS.contentBytes} UTF-8 bytes`, { path, bytes });
  }
  total.bytes += bytes;
  if (total.bytes > SKILL_MANIFEST_LIMITS.totalBytes) {
    throw invalid(`manifest exceeds ${SKILL_MANIFEST_LIMITS.totalBytes} UTF-8 bytes`, { bytes: total.bytes });
  }
  return Object.freeze({ path, bytes, sha256: fileDigest(content) });
}

/**
 * Validate a file set into a frozen manifest with per-file digests sorted by
 * path. Duplicate paths, unknown keys, oversize files or totals, and paths
 * that could escape the skill directory are refused.
 */
export function buildSkillManifest(files: unknown): SkillManifest {
  if (!Array.isArray(files) || files.length === 0 || files.length > SKILL_MANIFEST_LIMITS.maxFiles) {
    throw invalid(`a manifest needs 1..${SKILL_MANIFEST_LIMITS.maxFiles} files`);
  }
  const total = { bytes: 0 };
  const entries: SkillManifestEntry[] = [];
  const seen = new Set<string>();
  for (const item of files) {
    if (!isObject(item) || Object.keys(item).some((key) => key !== 'path' && key !== 'content')) {
      throw invalid('each manifest file carries exactly path and content');
    }
    const entry = readEntry(item.path, item.content, total);
    if (seen.has(entry.path)) throw invalid(`duplicate manifest path ${entry.path}`, { path: entry.path });
    seen.add(entry.path);
    entries.push(entry);
  }
  entries.sort((left, right) => (left.path < right.path ? -1 : 1));
  const frozen = Object.freeze(entries);
  return Object.freeze({ schema: SKILL_MANIFEST_SCHEMA, files: frozen, digest: manifestDigest(frozen) });
}

function validEntry(entry: unknown): entry is SkillManifestEntry {
  if (!isObject(entry)) return false;
  const keys = Object.keys(entry).sort();
  if (keys.length !== 3 || keys[0] !== 'bytes' || keys[1] !== 'path' || keys[2] !== 'sha256') return false;
  return validPath(entry.path)
    && typeof entry.bytes === 'number' && Number.isInteger(entry.bytes) && entry.bytes >= 0
    && typeof entry.sha256 === 'string' && HEX64.test(entry.sha256);
}

/** Recompute a manifest digest from its entries and compare it to `digest`. */
export function verifySkillManifestDigest(manifest: unknown): boolean {
  if (!isObject(manifest)) return false;
  const keys = Object.keys(manifest).sort();
  if (keys.length !== 3 || keys[0] !== 'digest' || keys[1] !== 'files' || keys[2] !== 'schema') return false;
  if (manifest.schema !== SKILL_MANIFEST_SCHEMA) return false;
  if (typeof manifest.digest !== 'string' || !HEX64.test(manifest.digest)) return false;
  const files = manifest.files;
  if (!Array.isArray(files) || files.length === 0 || files.length > SKILL_MANIFEST_LIMITS.maxFiles) return false;
  if (!files.every(validEntry)) return false;
  return manifestDigest(files as readonly SkillManifestEntry[]) === manifest.digest;
}

/**
 * Whether `files` reproduces the manifest: the digest covers every path, byte
 * length and per-file SHA-256, so one equality binds the whole file set.
 */
export function verifySkillManifestFiles(manifest: unknown, files: unknown): boolean {
  if (!verifySkillManifestDigest(manifest)) return false;
  let built: SkillManifest;
  try {
    built = buildSkillManifest(files);
  } catch {
    return false;
  }
  return built.digest === (manifest as SkillManifest).digest;
}
