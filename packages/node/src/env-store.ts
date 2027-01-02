// Content-addressed environment store for skill package dependencies.
//
// Contract `operon.env.manifest/1`: a key is a pure digest over the skill
// digest, the per-declaration manifest and lock digests, the normalized
// policy, the platform and the runtime majors. A materialized environment is
// immutable (read-only files under `<root>/<key>/`), shared across skills
// with the same key, verified file by file, and collected by gc. Installation
// runs on the host inside a staging directory; the skill directory is never
// written and the sandbox never installs anything.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  readlinkSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, copyFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  ENV_ERRORS, ENV_MANIFEST_SCHEMA, PACKAGE_ERRORS, normalizePackagePolicy, parsePackageLock,
} from '@agentix-e/operon-specs';
import type {
  PackageAdapterId, PackageDeclaration, PackageEcosystem, PackageLockResult, PackagePolicy,
} from '@agentix-e/operon-specs';
import { NodeError, NODE_ERRORS } from './errors.js';
import { hash } from './hash.js';
import {
  createPackageAdapters, sbomFromEnvironment, verifyLockSet,
} from './assembly/package-adapters.js';
import type { PackageAdapters, PackageSbomEntry } from './assembly/package-adapters.js';

export type EnvironmentLayout = 'node_modules' | 'venv' | 'conda' | 'pipx' | 'mixed';

export interface EnvironmentPlatform {
  readonly os: string;
  readonly arch: string;
}

export interface EnvironmentRuntimes {
  readonly node?: string;
  readonly python?: string;
}

export interface EnvironmentDeclarationDigest {
  readonly source: string;
  readonly manifestDigest: string;
  readonly lockDigest: string | null;
}

export interface EnvironmentKeyInput {
  readonly skillDigest: string;
  readonly declarations: readonly EnvironmentDeclarationDigest[];
  readonly policyDigest: string;
  readonly platform: EnvironmentPlatform;
  readonly runtimes: EnvironmentRuntimes;
  readonly adapters: readonly string[];
}

export interface EnvironmentStoreOptions {
  readonly root: string;
  readonly policy?: unknown;
  readonly adapters?: PackageAdapters;
  readonly now?: () => number;
  readonly runner?: EnvironmentRunner;
  readonly platform?: EnvironmentPlatform;
  readonly runtimes?: EnvironmentRuntimes;
  readonly maxBytes?: number;
  readonly env?: Readonly<Record<string, string>>;
}

export interface EnvironmentCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly ok: boolean;
}

export type EnvironmentRunner = (
  command: readonly string[],
  options: { readonly cwd: string; readonly env: Readonly<Record<string, string>>; readonly timeoutMs: number },
) => EnvironmentCommandResult;

export interface EnvironmentMaterializeInput {
  readonly skillDir: string;
  readonly skillDigest: string;
  readonly scriptsDir: string;
  readonly declarations: readonly PackageDeclaration[];
  readonly pep723: readonly { readonly script: string; readonly dependencies: readonly string[] }[];
  readonly offline?: boolean;
}

export interface EnvironmentStepRecord {
  readonly adapter: PackageAdapterId;
  readonly label: string;
  readonly command: readonly string[];
  readonly cwd: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly ok: boolean;
}

export interface MaterializeResult {
  readonly ok: boolean;
  readonly code: string | null;
  readonly key: string | null;
  readonly root: string | null;
  readonly layout: EnvironmentLayout | null;
  readonly sbom: readonly PackageSbomEntry[];
  readonly sbomDigest: string | null;
  readonly steps: readonly EnvironmentStepRecord[];
  readonly problems: readonly string[];
  readonly digest: string;
}

export interface EnvManifestFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  /** Present for symbolic links: the link target recorded verbatim. */
  readonly link?: string;
}

export interface EnvSubEnvironment {
  readonly ecosystem: PackageEcosystem;
  readonly path: string;
  readonly manager: string;
  readonly version: string;
}

export interface EnvManifest {
  readonly schema: typeof ENV_MANIFEST_SCHEMA;
  readonly key: string;
  readonly skillDigest: string;
  readonly declarations: readonly EnvironmentDeclarationDigest[];
  readonly policyDigest: string;
  readonly platform: EnvironmentPlatform;
  readonly runtimes: EnvironmentRuntimes;
  readonly adapterVersions: Readonly<Record<string, string>>;
  readonly layout: EnvironmentLayout;
  readonly subEnvs: readonly EnvSubEnvironment[];
  readonly files: readonly EnvManifestFile[];
  readonly sbom: readonly PackageSbomEntry[];
  readonly sbomDigest: string;
  readonly createdAt: string;
}

export interface EnvironmentVerifyResult {
  readonly ok: boolean;
  readonly key: string;
  readonly failures: readonly string[];
}

export interface EnvironmentSummary {
  readonly key: string;
  readonly layout: EnvironmentLayout;
  readonly createdAt: string;
  readonly sbomDigest: string;
}

export interface EnvironmentGcReport {
  readonly removed: readonly string[];
  readonly kept: readonly string[];
}

export interface EnvironmentResolution {
  readonly key: string;
  readonly root: string;
  readonly layout: EnvironmentLayout;
  readonly manifestDigest: string;
  readonly skillDigest: string;
  readonly pathEntries: readonly string[];
  readonly vars: Readonly<Record<string, string>>;
  readonly runtimes: Readonly<{ node: string | null; python: string | null }>;
}

export interface EnvironmentResolver {
  resolve(key: string): EnvironmentResolution | null;
}

export interface EnvironmentStore {
  readonly root: string;
  readonly policy: PackagePolicy;
  materialize(input: EnvironmentMaterializeInput): MaterializeResult;
  verify(key: string): EnvironmentVerifyResult;
  readManifest(key: string): EnvManifest | null;
  list(): readonly EnvironmentSummary[];
  gc(options?: { readonly keep?: readonly string[]; readonly graceMs?: number }): EnvironmentGcReport;
}

const KEY_PATTERN = /^[0-9a-f]{64}$/;
const VALID_LAYOUTS: readonly EnvironmentLayout[] = ['node_modules', 'venv', 'conda', 'pipx', 'mixed'];

const invalid = (message: string, details: Record<string, unknown> = {}): NodeError =>
  new NodeError(NODE_ERRORS.PACKAGE_PLANE_INVALID, message, details);

// Raw-byte SHA-256 for file contents; the canonical-JSON `hash` helper is for
// structured records only.
function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Compute the content-addressed environment key. */
export function computeEnvironmentKey(input: EnvironmentKeyInput): string {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('environment key input must be an object');
  }
  if (typeof input.skillDigest !== 'string' || input.skillDigest.length === 0) {
    throw invalid('environment key needs a skillDigest');
  }
  if (!Array.isArray(input.declarations) || input.declarations.length === 0) {
    throw invalid('environment key needs at least one declaration');
  }
  if (typeof input.policyDigest !== 'string' || input.policyDigest.length === 0) {
    throw invalid('environment key needs a policyDigest');
  }
  if (input.platform === null || typeof input.platform !== 'object'
    || typeof input.platform.os !== 'string' || typeof input.platform.arch !== 'string'
    || input.platform.os.length === 0 || input.platform.arch.length === 0) {
    throw invalid('environment key needs a platform { os, arch }');
  }
  if (!Array.isArray(input.adapters) || input.adapters.length === 0) {
    throw invalid('environment key needs at least one adapter');
  }
  if (input.runtimes === null || typeof input.runtimes !== 'object' || Array.isArray(input.runtimes)) {
    throw invalid('environment key runtimes must be an object');
  }
  const declarations = [...input.declarations]
    .map((entry) => ({
      source: entry.source,
      manifestDigest: entry.manifestDigest,
      lockDigest: entry.lockDigest,
    }))
    .sort((a, b) => a.source.localeCompare(b.source) || a.manifestDigest.localeCompare(b.manifestDigest));
  return hash({
    skillDigest: input.skillDigest,
    declarations,
    policyDigest: input.policyDigest,
    platform: { os: input.platform.os, arch: input.platform.arch },
    runtimes: { node: input.runtimes.node ?? null, python: input.runtimes.python ?? null },
    adapters: [...input.adapters].sort(),
  });
}

const defaultRunner: EnvironmentRunner = (command, options) => {
  const [bin, ...args] = command;
  const result = spawnSync(bin as string, args, {
    cwd: options.cwd,
    env: options.env as Record<string, string>,
    encoding: 'utf8',
    timeout: options.timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  const error = result.error as NodeJS.ErrnoException | undefined;
  const timedOut = error?.code === 'ETIMEDOUT';
  const exitCode = timedOut ? 124 : (result.status ?? 127);
  const stderr = [result.stderr ?? '', error === undefined ? '' : error.message].filter(Boolean).join('\n').trim();
  return { exitCode, stdout: result.stdout ?? '', stderr, ok: exitCode === 0 && error === undefined };
};

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

function validateRoot(root: unknown): string {
  if (typeof root !== 'string' || root.length === 0 || !isAbsolute(root)) {
    throw invalid('environment root must be an absolute path');
  }
  const resolved = resolve(root);
  const temp = resolve(tmpdir());
  if (resolved === temp || resolved.startsWith(`${temp}${sep}`)) {
    throw invalid('environment root must be outside the temp directory');
  }
  return resolved;
}

const sanitizeEnv = (input: unknown): Record<string, string> => {
  if (input === undefined) return {};
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('environment overrides must be an object of strings');
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string') {
      throw invalid(`environment override ${JSON.stringify(key)} must be a string variable`);
    }
    out[key] = value;
  }
  return out;
};

function readLockFile(scriptsDir: string, declaration: PackageDeclaration): PackageLockResult | null {
  if (declaration.lock === null) return null;
  const name = declaration.lock.startsWith('scripts/') ? declaration.lock.slice('scripts/'.length) : declaration.lock;
  const path = join(scriptsDir, name);
  if (!existsSync(path)) return null;
  return parsePackageLock(declaration.source, readFileSync(path, 'utf8'));
}

function declarationManifestDigest(
  declarations: readonly PackageDeclaration[],
  scriptsDir: string,
  pep723: readonly { readonly script: string; readonly dependencies: readonly string[] }[],
): { readonly digests: readonly EnvironmentDeclarationDigest[]; readonly missing: string[] } {
  const missing: string[] = [];
  const digests: EnvironmentDeclarationDigest[] = [];
  for (const declaration of declarations) {
    const files: Array<{ path: string; text: string | null }> = [];
    for (const manifest of declaration.manifests) {
      const name = manifest.startsWith('scripts/') ? manifest.slice('scripts/'.length) : manifest;
      const path = join(scriptsDir, name);
      if (!existsSync(path)) {
        missing.push(manifest);
        files.push({ path: manifest, text: null });
      } else {
        files.push({ path: manifest, text: readFileSync(path, 'utf8') });
      }
    }
    let lockText: string | null = null;
    if (declaration.lock !== null) {
      const name = declaration.lock.startsWith('scripts/') ? declaration.lock.slice('scripts/'.length) : declaration.lock;
      const path = join(scriptsDir, name);
      if (existsSync(path)) lockText = readFileSync(path, 'utf8');
    }
    const scriptTexts = declaration.scripts.map((script) => {
      const entry = pep723.find((item) => `scripts/${item.script}` === script);
      return { script, dependencies: entry === undefined ? [] : [...entry.dependencies] };
    });
    const manifestDigest = hash({
      source: declaration.source,
      manifests: files,
      apps: declaration.apps,
      flavor: declaration.flavor,
      prefix: declaration.prefix,
      scripts: scriptTexts,
    });
    digests.push(Object.freeze({
      source: declaration.source,
      manifestDigest,
      lockDigest: lockText === null ? null : hash(lockText),
    }));
  }
  return { digests, missing };
}

function copyDeclaredManifests(
  declaration: PackageDeclaration,
  scriptsDir: string,
  workDir: string,
): void {
  for (const manifest of declaration.manifests) {
    const name = manifest.startsWith('scripts/') ? manifest.slice('scripts/'.length) : manifest;
    const source = join(scriptsDir, name);
    if (existsSync(source)) copyFileSync(source, join(workDir, name));
  }
}

function pythonRequirements(declarations: readonly PackageDeclaration[], pep723: readonly { readonly script: string; readonly dependencies: readonly string[] }[]): string {
  const lines: string[] = [];
  for (const declaration of declarations) {
    if (declaration.source !== 'uv' || declaration.scripts.length === 0) continue;
    for (const script of declaration.scripts) {
      const entry = pep723.find((item) => `scripts/${item.script}` === script);
      if (entry === undefined) continue;
      for (const dependency of entry.dependencies) lines.push(dependency.trim());
    }
  }
  return `${[...new Set(lines)].sort().join('\n')}\n`;
}

function walkFiles(root: string, base = root, out: string[] = []): string[] {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) walkFiles(full, base, out);
    else out.push(relative(base, full).split(sep).join('/'));
  }
  return out.sort();
}

function detectLayout(staging: string): EnvironmentLayout | null {
  const node = isDirectory(join(staging, 'node', 'node_modules'));
  const conda = isDirectory(join(staging, 'conda', 'conda-meta'));
  const pipx = isDirectory(join(staging, 'pipx', 'home'));
  let venv = false;
  const pythonRoot = join(staging, 'python');
  if (isDirectory(pythonRoot)) {
    for (const entry of readdirSync(pythonRoot, { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && entry.name === 'pyvenv.cfg') { venv = true; break; }
    }
  }
  const categories = [node, venv, conda, pipx].filter(Boolean).length;
  if (categories === 0) return null;
  if (categories > 1) return 'mixed';
  if (node) return 'node_modules';
  if (venv) return 'venv';
  if (conda) return 'conda';
  return 'pipx';
}

function layoutSubEnvs(staging: string, managers: ReadonlyMap<string, PackageAdapterId>): readonly EnvSubEnvironment[] {
  const out: EnvSubEnvironment[] = [];
  const nodeManager = managers.get('node') ?? 'npm';
  if (existsSync(join(staging, 'node', 'node_modules'))) {
    out.push(Object.freeze({ ecosystem: 'node', path: 'node/node_modules', manager: nodeManager, version: '' }));
  }
  if (isDirectory(join(staging, 'python'))) {
    for (const entry of readdirSync(join(staging, 'python'), { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && entry.name === 'pyvenv.cfg') {
        // `pyvenv.cfg` lives at the root of the virtualenv, so its parent
        // directory is the sub-environment path (e.g. `python/venv`).
        const dir = relative(staging, entry.parentPath).split(sep).join('/');
        out.push(Object.freeze({
          ecosystem: 'python', path: dir, manager: managers.get('python') ?? 'pip', version: '',
        }));
        break;
      }
    }
  }
  if (isDirectory(join(staging, 'conda', 'conda-meta'))) {
    out.push(Object.freeze({ ecosystem: 'conda', path: 'conda', manager: managers.get('conda') ?? 'conda', version: '' }));
  }
  if (isDirectory(join(staging, 'pipx', 'home'))) {
    out.push(Object.freeze({ ecosystem: 'python', path: 'pipx/home', manager: 'pipx', version: '' }));
  }
  return Object.freeze(out);
}

function setReadOnly(target: string): void {
  const stat = lstatSync(target);
  // Symbolic links are never followed: a venv link points at the host
  // interpreter, and chmod through it would rewrite permissions outside the
  // environment root.
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    for (const entry of readdirSync(target)) setReadOnly(join(target, entry));
    chmodSync(target, 0o555);
  } else {
    // Read-only must not strip the execute bit: venv and package scripts run
    // from the sealed environment, and a 0444 file cannot be executed even by
    // its owner.
    chmodSync(target, (stat.mode & 0o111) === 0 ? 0o444 : 0o555);
  }
}

function setWritable(target: string): void {
  try {
    const stat = lstatSync(target);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      chmodSync(target, 0o755);
      for (const entry of readdirSync(target)) setWritable(join(target, entry));
    } else {
      chmodSync(target, (stat.mode & 0o111) === 0 ? 0o644 : 0o755);
    }
  } catch {
    // Already gone; gc tolerates partial trees.
  }
}

function collectFiles(root: string): EnvManifestFile[] {
  const out: EnvManifestFile[] = [];
  for (const rel of walkFiles(root)) {
    if (rel === 'manifest.json') continue;
    const full = join(root, rel);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(full);
      const buffer = Buffer.from(target, 'utf8');
      out.push(Object.freeze({ path: rel, sha256: sha256Hex(buffer), bytes: buffer.byteLength, link: target }));
      continue;
    }
    const buffer = readFileSync(full);
    out.push(Object.freeze({ path: rel, sha256: sha256Hex(buffer), bytes: buffer.byteLength }));
  }
  return out;
}

function resolveCondaBackend(policy: PackagePolicy, runner: EnvironmentRunner, cwd: string, env: Readonly<Record<string, string>>): 'micromamba' | 'mamba' | 'conda' {
  if (policy.conda.backend !== 'auto') return policy.conda.backend;
  for (const candidate of ['micromamba', 'mamba', 'conda'] as const) {
    const probe = runner([candidate, '--version'], { cwd, env, timeoutMs: 10_000 });
    if (probe.ok) return candidate;
  }
  return 'conda';
}

/**
 * Create the environment store over a host directory. All external effects
 * (process runner, clock, platform) are injected so tests drive it without a
 * real package registry and the key stays reproducible.
 */
export function createEnvironmentStore(options: EnvironmentStoreOptions): EnvironmentStore {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw invalid('environment store options must be an object');
  }
  const root = validateRoot(options.root);
  let policy: PackagePolicy;
  try {
    policy = normalizePackagePolicy(options.policy ?? {});
  } catch (error) {
    throw invalid(`invalid package policy: ${(error as Error).message}`);
  }
  const adapters = options.adapters ?? createPackageAdapters();
  if (adapters === null || typeof adapters !== 'object' || typeof adapters.plan !== 'function') {
    throw invalid('environment store adapters must expose plan()');
  }
  const runner = options.runner ?? defaultRunner;
  if (typeof runner !== 'function') throw invalid('environment runner must be a function');
  const now = options.now ?? (() => Date.now());
  if (typeof now !== 'function') throw invalid('environment now must be a function');
  const platform: EnvironmentPlatform = options.platform ?? { os: process.platform, arch: process.arch };
  if (platform === null || typeof platform !== 'object' || typeof platform.os !== 'string' || typeof platform.arch !== 'string') {
    throw invalid('environment platform must be { os, arch }');
  }
  const runtimes: EnvironmentRuntimes = options.runtimes ?? {
    node: process.versions.node.split('.').slice(0, 2).join('.'),
    python: '3',
  };
  let maxBytes = Number.POSITIVE_INFINITY;
  if (options.maxBytes !== undefined) {
    if (typeof options.maxBytes !== 'number' || !Number.isFinite(options.maxBytes) || options.maxBytes <= 0) {
      throw invalid('environment maxBytes must be a positive number');
    }
    maxBytes = options.maxBytes;
  }
  const extraEnv = sanitizeEnv(options.env);
  const policyDigest = hash(policy);
  let sequence = 0;

  const rootOf = (key: string): string => join(root, key);

  const readManifest = (key: string): EnvManifest | null => {
    if (typeof key !== 'string' || !KEY_PATTERN.test(key)) return null;
    const file = join(rootOf(key), 'manifest.json');
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<EnvManifest> | null;
      if (parsed === null || typeof parsed !== 'object' || parsed.schema !== ENV_MANIFEST_SCHEMA) return null;
      if (typeof parsed.key !== 'string' || typeof parsed.layout !== 'string' || !VALID_LAYOUTS.includes(parsed.layout as EnvironmentLayout)) {
        return null;
      }
      if (!Array.isArray(parsed.files) || !Array.isArray(parsed.sbom)) return null;
      for (const entry of parsed.files) {
        if (entry === null || typeof entry !== 'object') return null;
        if (typeof entry.path !== 'string' || typeof entry.sha256 !== 'string' || typeof entry.bytes !== 'number') return null;
        // Manifest paths are relative to the environment root and may never
        // escape it through a parent segment or an absolute prefix.
        if (entry.path.length === 0 || entry.path.startsWith('/') || entry.path.startsWith('\\')
          || entry.path.split(/[\\/]/).includes('..')) return null;
      }
      return parsed as EnvManifest;
    } catch {
      return null;
    }
  };

  const verify = (key: string): EnvironmentVerifyResult => {
    if (typeof key !== 'string' || !KEY_PATTERN.test(key)) {
      return Object.freeze({ ok: false, key: String(key), failures: Object.freeze(['invalid environment key']) });
    }
    const dir = rootOf(key);
    if (!isDirectory(dir)) {
      return Object.freeze({ ok: false, key, failures: Object.freeze([`environment ${key} is missing`]) });
    }
    const manifest = readManifest(key);
    if (manifest === null) {
      return Object.freeze({ ok: false, key, failures: Object.freeze(['manifest.json is missing or unreadable']) });
    }
    const failures: string[] = [];
    if (manifest.key !== key) failures.push(`manifest key does not match ${key}`);
    const recorded = new Set<string>();
    for (const file of manifest.files) {
      recorded.add(file.path);
      const full = join(dir, file.path);
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        failures.push(`missing file: ${file.path}`);
        continue;
      }
      if (stat.isSymbolicLink()) {
        const target = readlinkSync(full);
        if (file.link === undefined) {
          failures.push(`unexpected symlink: ${file.path}`);
          continue;
        }
        const buffer = Buffer.from(target, 'utf8');
        if (buffer.byteLength !== file.bytes) failures.push(`size mismatch: ${file.path}`);
        if (sha256Hex(buffer) !== file.sha256) failures.push(`digest mismatch: ${file.path}`);
        if (target !== file.link) failures.push(`link target mismatch: ${file.path}`);
        continue;
      }
      if (file.link !== undefined) {
        failures.push(`symlink expected: ${file.path}`);
        continue;
      }
      const buffer = readFileSync(full);
      if (buffer.byteLength !== file.bytes) failures.push(`size mismatch: ${file.path}`);
      if (sha256Hex(buffer) !== file.sha256) failures.push(`digest mismatch: ${file.path}`);
      if ((stat.mode & 0o222) !== 0) failures.push(`writable file: ${file.path}`);
    }
    for (const rel of walkFiles(dir)) {
      if (rel === 'manifest.json') continue;
      if (!recorded.has(rel)) failures.push(`unexpected file: ${rel}`);
    }
    return Object.freeze({ ok: failures.length === 0, key, failures: Object.freeze(failures) });
  };

  const materialize = (input: EnvironmentMaterializeInput): MaterializeResult => {
    if (input === null || typeof input !== 'object' || typeof input.skillDigest !== 'string' || input.skillDigest.length === 0
      || typeof input.scriptsDir !== 'string' || !Array.isArray(input.declarations)) {
      throw invalid('materialize input needs skillDigest, scriptsDir and declarations');
    }
    const declarations = [...input.declarations];
    const failure = (code: string, problems: readonly string[], key: string | null = null, steps: readonly EnvironmentStepRecord[] = []): MaterializeResult => Object.freeze({
      ok: false,
      code,
      key,
      root: null,
      layout: null,
      sbom: Object.freeze([]),
      sbomDigest: null,
      steps: Object.freeze([...steps]),
      problems: Object.freeze([...problems]),
      digest: hash({ code, key, problems }),
    });
    if (declarations.length === 0) {
      return Object.freeze({
        ok: true, code: null, key: null, root: null, layout: null,
        sbom: Object.freeze([]), sbomDigest: null, steps: Object.freeze([]),
        problems: Object.freeze([]), digest: hash({ empty: true, skillDigest: input.skillDigest }),
      });
    }
    const pep723 = input.pep723 ?? [];
    const { digests, missing } = declarationManifestDigest(declarations, input.scriptsDir, pep723);
    if (missing.length > 0) {
      return failure(PACKAGE_ERRORS.PLANE_INVALID, missing.map((path) => `declared file is missing: ${path}`));
    }
    const selectedAdapters: PackageAdapterId[] = [];
    for (const declaration of declarations) {
      const adapterId: PackageAdapterId = declaration.source === 'conda'
        ? (policy.conda.backend === 'mamba' ? 'mamba' : 'conda')
        : declaration.source as PackageAdapterId;
      if (!selectedAdapters.includes(adapterId)) selectedAdapters.push(adapterId);
    }
    const key = computeEnvironmentKey({
      skillDigest: input.skillDigest,
      declarations: digests,
      policyDigest,
      platform: { os: platform.os, arch: platform.arch },
      runtimes,
      adapters: selectedAdapters,
    });
    const existing = readManifest(key);
    if (existing !== null) {
      const verdict = verify(key);
      if (verdict.ok) {
        return Object.freeze({
          ok: true,
          code: null,
          key,
          root: rootOf(key),
          layout: existing.layout,
          sbom: Object.freeze([...existing.sbom]),
          sbomDigest: existing.sbomDigest,
          steps: Object.freeze([]),
          problems: Object.freeze([]),
          digest: hash({ key, layout: existing.layout, sbomDigest: existing.sbomDigest }),
        });
      }
      return failure(ENV_ERRORS.TAMPERED, verdict.failures, key);
    }
    mkdirSync(join(root, '.tmp'), { recursive: true });
    const lockPath = join(root, `${key}.lock`);
    try {
      const fd = openSync(lockPath, 'wx');
      closeSync(fd);
    } catch {
      return failure(ENV_ERRORS.BUSY, [`environment ${key} is being materialized by another process`], key);
    }
    const staging = join(root, '.tmp', `${key}-${process.pid}-${sequence}`);
    sequence += 1;
    const steps: EnvironmentStepRecord[] = [];
    const baseEnv: Record<string, string> = {
      PATH: extraEnv.PATH ?? process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      LANG: extraEnv.LANG ?? 'C.UTF-8',
      TZ: extraEnv.TZ ?? 'UTC',
      ...extraEnv,
    };
    try {
      mkdirSync(staging, { recursive: true });
      const managers = new Map<string, PackageAdapterId>();
      const parsedLocks = new Map<number, { declaration: PackageDeclaration; adapterId: PackageAdapterId; lock: PackageLockResult | null; ecosystem: PackageEcosystem }>();
      for (let index = 0; index < declarations.length; index += 1) {
        const declaration = declarations[index] as PackageDeclaration;
        const adapterId: PackageAdapterId = declaration.source === 'conda'
          ? (policy.conda.backend === 'mamba' ? 'mamba' : 'conda')
          : declaration.source as PackageAdapterId;
        const ecosystem = adapters.get(adapterId).ecosystem;
        let workDir: string;
        if (ecosystem === 'node') workDir = join(staging, 'node');
        else if (ecosystem === 'conda') workDir = join(staging, 'conda-work', String(index));
        else if (adapterId === 'pipx') workDir = join(staging, 'pipx', 'work');
        else workDir = join(staging, 'python', 'project');
        mkdirSync(workDir, { recursive: true });
        copyDeclaredManifests(declaration, input.scriptsDir, workDir);
        if (adapterId === 'pip' || (adapterId === 'uv' && declaration.scripts.length > 0)) {
          // A pip declaration ships its pinned requirements file and that file is
          // the lock; a uv declaration may instead carry PEP 723 inline
          // dependencies. Keep the declared file and append inline dependencies.
          const target = join(workDir, 'requirements.txt');
          const declared = existsSync(target) ? readFileSync(target, 'utf8').trim() : '';
          const inline = pythonRequirements(declarations, pep723).trim();
          const combined = [declared, inline].filter((part) => part.length > 0).join('\n');
          writeFileSync(target, `${combined}\n`);
        }
        const lock = readLockFile(input.scriptsDir, declaration);
        if (lock !== null && !lock.ok) {
          return failure(PACKAGE_ERRORS.UNPINNED, lock.problems, key, steps);
        }
        parsedLocks.set(index, { declaration, adapterId, lock, ecosystem });
        const condaBackend = declaration.source === 'conda'
          ? resolveCondaBackend(policy, runner, workDir, baseEnv)
          : undefined;
        const effectivePolicy: PackagePolicy = policy.offline || input.offline === true
          ? Object.freeze({ ...policy, offline: true })
          : policy;
        const planned = adapters.plan({
          declaration,
          policy: effectivePolicy,
          envRoot: staging,
          workDir,
          lock,
          ...(condaBackend === undefined ? {} : { condaBackend }),
        });
        for (const step of planned) {
          const env = { ...baseEnv, ...step.env };
          const cwd = workDir;
          const outcome = runner(step.command, { cwd, env, timeoutMs: effectivePolicy.timeoutMs });
          steps.push(Object.freeze({
            adapter: step.adapter,
            label: step.label,
            command: Object.freeze([...step.command]),
            cwd,
            exitCode: outcome.exitCode,
            stdout: outcome.stdout,
            stderr: outcome.stderr,
            ok: outcome.ok,
          }));
          if (!outcome.ok) {
            const missing = outcome.exitCode === 127 || /ENOENT/.test(outcome.stderr);
            return failure(
              missing ? PACKAGE_ERRORS.MANAGER_MISSING : PACKAGE_ERRORS.RESOLVE,
              [`${step.adapter}: exit ${outcome.exitCode}`, ...(outcome.stderr.length > 0 ? [outcome.stderr] : [])],
              key,
              steps,
            );
          }
        }
        if (ecosystem === 'node') managers.set('node', adapterId);
        else if (ecosystem === 'conda') managers.set('conda', adapterId);
        else if (adapterId === 'pipx') managers.set('pipx', adapterId);
        else if (!managers.has('python')) managers.set('python', adapterId);
      }
      const layout = detectLayout(staging);
      if (layout === null) {
        return failure(ENV_ERRORS.LAYOUT, ['no environment layout was produced'], key, steps);
      }
      const sbomMap = new Map<string, PackageSbomEntry>();
      for (const adapterId of selectedAdapters) {
        for (const entry of sbomFromEnvironment(adapterId, staging)) {
          sbomMap.set(`${entry.ecosystem}:${entry.name}@${entry.version}`, entry);
        }
      }
      for (const parsed of parsedLocks.values()) {
        if (parsed.lock === null || !parsed.lock.ok) continue;
        const installed = sbomFromEnvironment(parsed.adapterId, staging)
          .filter((entry) => entry.ecosystem === parsed.ecosystem)
          .map((entry) => Object.freeze({ name: entry.name, version: entry.version, digest: entry.digest }));
        const drifted = verifyLockSet(parsed.lock.packages, installed, {
          allowExtra: parsed.ecosystem === 'python',
        });
        if (!drifted.ok) {
          return failure(
            PACKAGE_ERRORS.LOCK_DRIFT,
            drifted.drift.map((entry) => `${entry.reason}: ${entry.name}@${entry.version}`),
            key,
            steps,
          );
        }
      }
      const sbom = Object.freeze([...sbomMap.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version)));
      const sbomDigest = hash(sbom);
      const files = collectFiles(staging);
      const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
      if (totalBytes > maxBytes) {
        return failure(ENV_ERRORS.SIZE, [`environment is ${totalBytes} bytes, above the ${maxBytes} byte limit`], key, steps);
      }
      const manifest: EnvManifest = Object.freeze({
        schema: ENV_MANIFEST_SCHEMA,
        key,
        skillDigest: input.skillDigest,
        declarations: Object.freeze([...digests]),
        policyDigest,
        platform: Object.freeze({ os: platform.os, arch: platform.arch }),
        runtimes: Object.freeze({ ...runtimes }),
        adapterVersions: Object.freeze(Object.fromEntries(selectedAdapters.map((id) => [id, 'unknown']))),
        layout,
        subEnvs: layoutSubEnvs(staging, managers),
        files: Object.freeze(files),
        sbom,
        sbomDigest,
        createdAt: new Date(now()).toISOString(),
      });
      writeFileSync(join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
      // POSIX rename(2) needs write permission on the directory being moved, so
      // the staged contents are sealed first and the staging root is only
      // sealed once the publish lands under its content address.
      for (const entry of readdirSync(staging)) setReadOnly(join(staging, entry));
      const published = rootOf(key);
      renameSync(staging, published);
      chmodSync(published, 0o555);
      return Object.freeze({
        ok: true,
        code: null,
        key,
        root: rootOf(key),
        layout,
        sbom,
        sbomDigest,
        steps: Object.freeze(steps),
        problems: Object.freeze([]),
        digest: hash({ key, layout, sbomDigest }),
      });
    } catch (error) {
      return failure(PACKAGE_ERRORS.RESOLVE, [(error as Error).message], key, steps);
    } finally {
      try {
        if (existsSync(staging)) {
          setWritable(staging);
          rmSync(staging, { recursive: true, force: true });
        }
      } catch {
        // Best-effort staging cleanup.
      }
      try {
        if (existsSync(lockPath)) unlinkSync(lockPath);
      } catch {
        // Best-effort lock cleanup.
      }
    }
  };

  const list = (): readonly EnvironmentSummary[] => {
    if (!isDirectory(root)) return Object.freeze([]);
    const out: EnvironmentSummary[] = [];
    for (const name of readdirSync(root).sort()) {
      if (!KEY_PATTERN.test(name)) continue;
      const manifest = readManifest(name);
      if (manifest === null) continue;
      out.push(Object.freeze({
        key: name, layout: manifest.layout, createdAt: manifest.createdAt, sbomDigest: manifest.sbomDigest,
      }));
    }
    return Object.freeze(out);
  };

  const gc = (gcOptions: { readonly keep?: readonly string[]; readonly graceMs?: number } = {}): EnvironmentGcReport => {
    const keep = new Set(gcOptions.keep ?? []);
    const graceMs = gcOptions.graceMs ?? 0;
    if (!Number.isFinite(graceMs) || graceMs < 0) throw invalid('gc graceMs must be a non-negative number');
    const removed: string[] = [];
    const kept: string[] = [];
    for (const entry of list()) {
      if (keep.has(entry.key)) { kept.push(entry.key); continue; }
      const created = Date.parse(entry.createdAt);
      if (Number.isFinite(created) && now() - created < graceMs) { kept.push(entry.key); continue; }
      const dir = rootOf(entry.key);
      setWritable(dir);
      rmSync(dir, { recursive: true, force: true });
      removed.push(entry.key);
    }
    return Object.freeze({ removed: Object.freeze(removed), kept: Object.freeze(kept) });
  };

  return Object.freeze({ root, policy, materialize, verify, readManifest, list, gc });
}

export function createEnvironmentResolver(store: EnvironmentStore): EnvironmentResolver {
  if (store === null || typeof store !== 'object' || typeof store.readManifest !== 'function') {
    throw invalid('environment resolver needs a store with readManifest()');
  }
  return Object.freeze({
    resolve(key: string): EnvironmentResolution | null {
      if (typeof key !== 'string' || !KEY_PATTERN.test(key)) return null;
      const manifest = store.readManifest(key);
      if (manifest === null) return null;
      const root = join(store.root, key);
      const candidates = [
        join(root, 'node', 'node_modules', '.bin'),
        join(root, 'bin'),
        join(root, 'pipx', 'bin'),
        join(root, 'python', 'venv', 'bin'),
        join(root, 'conda', 'bin'),
      ];
      const pathEntries = candidates.filter((entry) => isDirectory(entry));
      const vars: Record<string, string> = {
        PYTHONNOUSERSITE: '1',
        PYTHONDONTWRITEBYTECODE: '1',
      };
      if (manifest.layout === 'venv' || manifest.layout === 'mixed') {
        const venv = join(root, 'python', 'venv');
        if (isDirectory(venv)) vars.VIRTUAL_ENV = venv;
      }
      if (isDirectory(join(root, 'conda'))) vars.CONDA_PREFIX = join(root, 'conda');
      return Object.freeze({
        key,
        root,
        layout: manifest.layout,
        manifestDigest: hash(manifest),
        skillDigest: manifest.skillDigest,
        pathEntries: Object.freeze(pathEntries),
        vars: Object.freeze(vars),
        runtimes: Object.freeze({
          node: manifest.runtimes.node ?? null,
          python: manifest.runtimes.python ?? null,
        }),
      });
    },
  });
}
