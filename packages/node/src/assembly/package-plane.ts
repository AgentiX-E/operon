// Host-side package plane: detect declarations, resolve them into an
// immutable environment, and describe the read-only view for a sandbox.
//
// Contract `operon.package.plan/1`. Package management never happens inside
// the sandbox. Strict mode (the default) refuses unlocked declarations,
// installs with scripts and sdist disabled, and materializes the result into
// the injected content-addressed environment store. `mode: 'compat'` keeps
// the legacy three-source commands for migration only; it never takes part in
// an environment key.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PEP723_END, PEP723_START, detectPackageDeclarations, normalizePackagePolicy, parsePep723,
} from '@agentix-e/operon-specs';
import type {
  PackageDeclaration, PackagePolicy,
} from '@agentix-e/operon-specs';
import { NodeError, NODE_ERRORS } from '../errors.js';
import { hash } from '../hash.js';
import { createEnvironmentResolver } from '../env-store.js';
import type { EnvironmentResolution } from '../env-store.js';
import { createPackageAdapters } from './package-adapters.js';
import type { PackageAdapters, PackageSbomEntry } from './package-adapters.js';
import type { EnvironmentStore } from '../env-store.js';

export { PEP723_START, PEP723_END, parsePep723 };
export type { PackageSbomEntry } from './package-adapters.js';

export interface Pep723Declaration {
  readonly path: string;
  readonly script: string;
  readonly dependencies: readonly string[];
  readonly requiresPython: string | null;
}

export interface PackageDetection {
  readonly skillDir: string;
  readonly scriptsDir: string;
  readonly scriptsFiles: readonly string[];
  readonly requirements: { readonly path: string; readonly text: string } | null;
  readonly packageJson: { readonly path: string; readonly raw: string; readonly parsed: Readonly<Record<string, unknown>> } | null;
  readonly pep723: readonly Pep723Declaration[];
  readonly present: {
    readonly requirements: boolean;
    readonly packageJson: boolean;
    readonly pep723: boolean;
  };
  readonly sources: readonly string[];
  readonly declarations: readonly PackageDeclaration[];
  readonly fingerprint: string;
}

export interface PackageStepResult {
  readonly source: string;
  readonly command: readonly string[];
  readonly cwd: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly ok: boolean;
}

export interface PackageResolution {
  readonly ok: boolean;
  readonly code: string | null;
  readonly skillDir: string;
  readonly scriptsDir: string;
  readonly steps: readonly PackageStepResult[];
  readonly sbom: readonly PackageSbomEntry[];
  readonly sbomDigest: string;
  readonly key: string | null;
  readonly layout: string | null;
  readonly root: string | null;
  /** Resolved environment binding: read-only path entries and variables. */
  readonly binding: EnvironmentResolution | null;
  readonly problems: readonly string[];
  readonly digest: string;
}

export interface PackageMountView {
  readonly mounts: ReadonlyArray<{ readonly source: string; readonly mode: 'read-only' | 'read-only-overlay' }>;
  readonly packageManager: 'host';
  readonly environment: { readonly key: string; readonly layout: string } | null;
  readonly sbomDigest: string;
  readonly sbom: readonly PackageSbomEntry[];
}

export interface PackagePlaneOptions {
  /** Environment store that materializes strict resolutions. */
  readonly environment: EnvironmentStore;
  readonly policy?: unknown;
  readonly adapters?: PackageAdapters;
  readonly offline?: boolean;
  readonly timeoutMs?: number;
  /** Legacy compat-mode pip target directory; unused in strict mode. */
  readonly pythonTargetDir?: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface PackagePlane {
  detect(skillDir: string): PackageDetection;
  resolve(detection: PackageDetection, overrides?: { readonly offline?: boolean; readonly skillDigest?: string }): PackageResolution;
  mount(resolution: PackageResolution): PackageMountView;
}

export interface PipReportEntry {
  readonly metadata?: { readonly name?: unknown; readonly version?: unknown };
  readonly download_info?: { readonly archive_info?: { readonly hashes?: { readonly sha256?: unknown } } };
}

export interface NpmListingParse {
  readonly ok: boolean;
  readonly sbom: readonly PackageSbomEntry[];
  readonly problems: readonly string[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const fail = (code: string, message: string, details: Record<string, unknown> = {}): NodeError =>
  new NodeError(code, message, details);

/**
 * Parse a `pip install --report` document into SBOM entries. Distributions
 * built from a directory carry no archive hash, so those fall back to a
 * digest of the name and version.
 */
export function parsePipReport(text: string): readonly PackageSbomEntry[] {
  const parsed = JSON.parse(text) as unknown;
  if (!isObject(parsed) || !Array.isArray(parsed.install)) return [];
  const entries: PackageSbomEntry[] = [];
  for (const raw of parsed.install as unknown[]) {
    if (!isObject(raw) || !isObject(raw.metadata)) continue;
    const entry = raw as unknown as PipReportEntry;
    const name = entry.metadata?.name;
    const version = entry.metadata?.version;
    if (typeof name !== 'string' || name.length === 0) continue;
    if (typeof version !== 'string' || version.length === 0) continue;
    const sha256 = entry.download_info?.archive_info?.hashes?.sha256;
    entries.push(Object.freeze({
      ecosystem: 'python' as const,
      name,
      version,
      source: 'pip-report' as const,
      digest: typeof sha256 === 'string' && sha256.length > 0 ? sha256 : hash({ name, version }),
    }));
  }
  return Object.freeze(entries);
}

function collectNpmSbom(
  tree: Record<string, unknown>,
  out: Map<string, PackageSbomEntry>,
): void {
  const dependencies = tree.dependencies;
  if (!isObject(dependencies)) return;
  for (const name of Object.keys(dependencies).sort()) {
    const entry = dependencies[name];
    const version = isObject(entry) && typeof entry.version === 'string' ? entry.version : 'unknown';
    out.set(`${name}@${version}`, Object.freeze({
      ecosystem: 'node' as const, name, version, source: 'lock' as const, digest: hash({ name, version }),
    }));
    if (isObject(entry)) collectNpmSbom(entry, out);
  }
}

/**
 * Interpret `npm ls --offline --json --all`: the `problems` array is part of
 * the contract and a non-empty array is a failure even when the tree parses.
 */
export function parseNpmListing(stdout: string): NpmListingParse {
  let tree: unknown;
  try {
    tree = JSON.parse(stdout);
  } catch (error) {
    return Object.freeze({
      ok: false, sbom: Object.freeze([]),
      problems: Object.freeze([`npm ls output is not JSON: ${(error as Error).message}`]),
    });
  }
  if (!isObject(tree)) {
    return Object.freeze({
      ok: false, sbom: Object.freeze([]),
      problems: Object.freeze(['npm ls output must be a JSON object']),
    });
  }
  if (Array.isArray(tree.problems) && tree.problems.length > 0) {
    const problems = tree.problems.map((entry) => String(entry));
    return Object.freeze({ ok: false, sbom: Object.freeze([]), problems: Object.freeze(problems) });
  }
  const out = new Map<string, PackageSbomEntry>();
  collectNpmSbom(tree, out);
  return Object.freeze({
    ok: true,
    sbom: Object.freeze([...out.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))),
    problems: Object.freeze([]),
  });
}

function readScriptsFiles(skillDir: string): string[] {
  const scriptsDir = join(skillDir, 'scripts');
  let isDir = false;
  try {
    isDir = statSync(scriptsDir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return [];
  return readdirSync(scriptsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
}

/**
 * Detect declarations for a skill directory without an environment store.
 * This is the detect-only entry a host uses when it only records what a skill
 * declared; resolution always goes through a package plane.
 */
export function detectSkillPackage(skillDir: string, policyInput?: unknown): PackageDetection {
  if (typeof skillDir !== 'string' || skillDir.length === 0) {
    throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'skillDir must be a non-empty string');
  }
  let isDir = false;
  try {
    isDir = statSync(skillDir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, `skill directory not found: ${skillDir}`, { skillDir });
  const policy: PackagePolicy = normalizePackagePolicy(policyInput ?? {});
  const scriptsDir = join(skillDir, 'scripts');
  const scriptsFiles = readScriptsFiles(skillDir);
  const texts = new Map<string, string>();
  for (const name of scriptsFiles) texts.set(name, readFileSync(join(scriptsDir, name), 'utf8'));
  const requirements = texts.has('requirements.txt')
    ? { path: join(scriptsDir, 'requirements.txt'), text: texts.get('requirements.txt') as string }
    : null;
  let packageJson: PackageDetection['packageJson'] = null;
  if (texts.has('package.json')) {
    const path = join(scriptsDir, 'package.json');
    const raw = texts.get('package.json') as string;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, `invalid package.json: ${(error as Error).message}`, { path });
    }
    if (!isObject(parsed)) throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'package.json must be an object', { path });
    packageJson = { path, raw, parsed };
  }
  const compat = policy.mode === 'compat';
  const detectResult = detectPackageDeclarations(
    scriptsFiles.map((name) => ({ path: `scripts/${name}`, text: texts.get(name) as string })),
    {
      requireLock: compat ? false : policy.requireLock,
      allowPnp: compat ? true : policy.node.allowPnp,
      requireHashes: compat ? 'never' : policy.requireHashes,
      channels: policy.conda.channels,
    },
  );
  if (detectResult.problems.length > 0) {
    const first = detectResult.problems[0] as { code: string; detail: string; source: string | null };
    throw fail(first.code, first.detail, { source: first.source, problems: [...detectResult.problems] });
  }
  const pep723: Pep723Declaration[] = detectResult.pep723.map((entry) => ({
    path: join(scriptsDir, entry.script),
    script: entry.script,
    dependencies: entry.dependencies,
    requiresPython: entry.requiresPython,
  }));
  return Object.freeze({
    skillDir,
    scriptsDir,
    scriptsFiles: Object.freeze(scriptsFiles),
    requirements: requirements === null ? null : Object.freeze(requirements),
    packageJson,
    pep723: Object.freeze(pep723),
    present: Object.freeze({
      requirements: requirements !== null,
      packageJson: packageJson !== null,
      pep723: pep723.length > 0,
    }),
    sources: detectResult.sources,
    declarations: detectResult.declarations,
    fingerprint: hash({ skillDigestInput: texts.size, files: [...texts.entries()].sort((a, b) => a[0].localeCompare(b[0])) }),
  });
}

interface LegacySpawnResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly ok: boolean;
}

function legacyRun(
  command: readonly string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
): LegacySpawnResult {
  const [bin, ...args] = command;
  const result = spawnSync(bin as string, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  const error = result.error as NodeJS.ErrnoException | undefined;
  const timedOut = error?.code === 'ETIMEDOUT';
  const exitCode = timedOut ? 124 : (result.status ?? 127);
  const stderr = [result.stderr ?? '', error === undefined ? '' : error.message].filter(Boolean).join('\n').trim();
  return { exitCode, stdout: result.stdout ?? '', stderr, ok: exitCode === 0 && error === undefined };
}

/**
 * Create the package plane. Construction validates options once; the plane
 * needs an injected environment store because strict resolutions are
 * materialized as immutable content-addressed environments.
 */
export function createPackagePlane(options: PackagePlaneOptions): PackagePlane {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'package plane options must be an object');
  }
  const environment = options.environment as EnvironmentStore | undefined;
  if (environment === undefined || environment === null || typeof environment !== 'object'
    || typeof environment.materialize !== 'function') {
    throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'package plane needs an environment store');
  }
  let policy: PackagePolicy;
  try {
    policy = normalizePackagePolicy(options.policy ?? {});
  } catch (error) {
    throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, (error as Error).message);
  }
  if (options.timeoutMs !== undefined) {
    if (typeof options.timeoutMs !== 'number' || !Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
      throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'timeoutMs must be a positive number');
    }
    policy = Object.freeze({ ...policy, timeoutMs: options.timeoutMs });
  }
  if (options.offline !== undefined && typeof options.offline !== 'boolean') {
    throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'offline must be a boolean');
  }
  const adapters: PackageAdapters = options.adapters ?? createPackageAdapters();
  if (typeof adapters.plan !== 'function' || typeof adapters.get !== 'function') {
    throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'adapters must expose plan() and get()');
  }
  const resolver = createEnvironmentResolver(environment);
  const legacyEnv: Record<string, string> = {
    PATH: options.env?.PATH ?? process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    LANG: options.env?.LANG ?? 'C.UTF-8',
    TZ: options.env?.TZ ?? 'UTC',
    ...(options.env ?? {}),
  };

  const detect = (skillDir: string): PackageDetection => detectSkillPackage(skillDir, policy);

  const resolveCompat = (
    detection: PackageDetection,
    overrides: { readonly offline?: boolean },
  ): PackageResolution => {
    const offline = overrides.offline ?? options.offline ?? false;
    const steps: PackageStepResult[] = [];
    const sbom = new Map<string, PackageSbomEntry>();
    const problems: string[] = [];
    const scriptsDir = detection.scriptsDir;
    const run = (source: string, command: readonly string[]): LegacySpawnResult => {
      const outcome = legacyRun(command, scriptsDir, legacyEnv, policy.timeoutMs);
      steps.push(Object.freeze({
        source,
        command: Object.freeze([...command]),
        cwd: scriptsDir,
        exitCode: outcome.exitCode,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        ok: outcome.ok,
      }));
      if (!outcome.ok) problems.push(`${source}: exit ${outcome.exitCode}`);
      return outcome;
    };
    if (detection.requirements !== null) {
      const target = options.pythonTargetDir ?? join(detection.skillDir, '.operon', 'packages', 'python');
      const reportDir = mkdtempSync(join(tmpdir(), 'operon-pip-report-'));
      const reportPath = join(reportDir, 'report.json');
      try {
        const command = [
          'python3', '-m', 'pip', 'install', '--disable-pip-version-check', '--no-input',
          '--no-build-isolation', '--report', reportPath,
          ...(offline ? ['--no-index'] : []),
          '--target', target,
          '-r', 'requirements.txt',
        ];
        const outcome = run('pip', command);
        if (outcome.ok) {
          try {
            for (const entry of parsePipReport(readFileSync(reportPath, 'utf8'))) {
              sbom.set(`${entry.name}@${entry.version}`, entry);
            }
          } catch {
            // Additive SBOM evidence only.
          }
        }
      } finally {
        rmSync(reportDir, { recursive: true, force: true });
      }
    }
    if (detection.packageJson !== null) {
      const installed = run('npm', ['npm', 'install', '--no-audit', '--no-fund', ...(offline ? ['--offline'] : [])]);
      if (installed.ok) {
        const listed = run('npm', ['npm', 'ls', '--offline', '--json', '--all']);
        if (listed.ok) {
          const parsed = parseNpmListing(listed.stdout);
          if (!parsed.ok) {
            problems.push(`npm: ${parsed.problems.join('; ')}`);
          } else {
            for (const entry of parsed.sbom) sbom.set(`${entry.name}@${entry.version}`, entry);
          }
        }
      }
    }
    for (const entry of detection.pep723) {
      run('uv', ['uv', 'run', '--no-project', ...(offline ? ['--offline'] : []), entry.script]);
    }
    const sbomEntries = Object.freeze([...sbom.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version)));
    const ok = steps.every((step) => step.ok) && problems.length === 0;
    return Object.freeze({
      ok,
      code: ok ? null : NODE_ERRORS.PACKAGE_RESOLVE,
      skillDir: detection.skillDir,
      scriptsDir,
      steps: Object.freeze(steps),
      sbom: sbomEntries,
      sbomDigest: hash(sbomEntries),
      key: null,
      layout: null,
      root: scriptsDir,
      binding: null,
      problems: Object.freeze(problems),
      digest: hash({ ok, steps: steps.map((step) => ({ source: step.source, exitCode: step.exitCode })), sbom: sbomEntries }),
    });
  };

  const resolve = (
    detection: PackageDetection,
    overrides: { readonly offline?: boolean; readonly skillDigest?: string } = {},
  ): PackageResolution => {
    if (!isObject(detection) || typeof detection.skillDir !== 'string' || typeof detection.scriptsDir !== 'string'
      || !Array.isArray(detection.sources) || !Array.isArray(detection.pep723) || !Array.isArray(detection.declarations)) {
      throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'resolve requires a detection from detect()');
    }
    if (policy.mode === 'compat') return resolveCompat(detection, overrides);
    const skillDigest = overrides.skillDigest ?? detection.fingerprint ?? hash({ skillDir: detection.skillDir, sources: detection.sources });
    const materialized = environment.materialize({
      skillDir: detection.skillDir,
      skillDigest,
      scriptsDir: detection.scriptsDir,
      declarations: detection.declarations,
      pep723: detection.pep723.map((entry) => ({ script: entry.script, dependencies: entry.dependencies })),
      ...(overrides.offline === undefined ? {} : { offline: overrides.offline }),
    });
    const steps: PackageStepResult[] = materialized.steps.map((step) => Object.freeze({
      source: step.adapter,
      command: Object.freeze([...step.command]),
      cwd: step.cwd,
      exitCode: step.exitCode,
      stdout: step.stdout,
      stderr: step.stderr,
      ok: step.ok,
    }));
    return Object.freeze({
      ok: materialized.ok,
      code: materialized.code,
      skillDir: detection.skillDir,
      scriptsDir: detection.scriptsDir,
      steps: Object.freeze(steps),
      sbom: materialized.sbom,
      sbomDigest: materialized.sbomDigest ?? hash(materialized.sbom),
      key: materialized.key,
      layout: materialized.layout,
      root: materialized.root,
      binding: materialized.ok && materialized.key !== null ? resolver.resolve(materialized.key) : null,
      problems: materialized.problems,
      digest: materialized.digest,
    });
  };

  const mount = (resolution: PackageResolution): PackageMountView => {
    if (!isObject(resolution) || typeof resolution.ok !== 'boolean' || !Array.isArray(resolution.sbom)) {
      throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'mount requires a resolution from resolve()');
    }
    if (!resolution.ok) {
      throw fail(NODE_ERRORS.PACKAGE_RESOLVE, 'cannot mount unresolved packages', {
        problems: [...(resolution.problems ?? [])],
      });
    }
    const environmentView = resolution.key === null || resolution.layout === null ? null : Object.freeze({
      key: resolution.key, layout: resolution.layout,
    });
    const mounts = resolution.root === null
      ? []
      : [Object.freeze({
        source: resolution.root,
        mode: resolution.key === null ? 'read-only-overlay' as const : 'read-only' as const,
      })];
    return Object.freeze({
      mounts: Object.freeze(mounts),
      packageManager: 'host' as const,
      environment: environmentView,
      sbomDigest: resolution.sbomDigest ?? hash(resolution.sbom),
      sbom: resolution.sbom,
    });
  };

  return Object.freeze({ detect, resolve, mount });
}
