// Package-manager adapters for the host package plane.
//
// Contract `operon.package.plan/1`: twelve adapters turn one declaration and
// one normalized policy into argv arrays. Nothing is executed here; the
// environment store runs the planned steps inside a staging directory. Every
// command is an argv array (no shell), credentials never appear in argv, and
// strict mode installs without executing package scripts or building sdist.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PACKAGE_ADAPTERS, PACKAGE_ERRORS } from '@agentix-e/operon-specs';
import type {
  PackageAdapterId, PackageDeclaration, PackageEcosystem, PackageLockEntry,
  PackageLockResult, PackagePolicy,
} from '@agentix-e/operon-specs';
import { NodeError, NODE_ERRORS } from '../errors.js';

export interface PackageSbomEntry {
  readonly ecosystem: PackageEcosystem;
  readonly name: string;
  readonly version: string;
  readonly source: 'lock' | 'pip-report' | 'pip-freeze' | 'conda-meta';
  readonly digest: string | null;
}

export interface PackageInstallStep {
  readonly adapter: PackageAdapterId;
  readonly label: string;
  readonly command: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export interface AdapterPlanInput {
  readonly declaration: PackageDeclaration;
  readonly policy: PackagePolicy;
  /** Absolute environment root (the staging directory while building). */
  readonly envRoot: string;
  /** Absolute work directory holding the copies of this declaration's manifests. */
  readonly workDir: string;
  /** Parsed lock of the declaration, when one exists. */
  readonly lock: PackageLockResult | null;
  /** Concrete conda CLI chosen for a `conda` adapter: micromamba, mamba or conda. */
  readonly condaBackend?: 'micromamba' | 'mamba' | 'conda';
}

export interface PackageAdapter {
  readonly id: PackageAdapterId;
  readonly ecosystem: PackageEcosystem;
  plan(input: AdapterPlanInput): readonly PackageInstallStep[];
}

export interface PackageAdapters {
  readonly ids: readonly PackageAdapterId[];
  get(id: PackageAdapterId): PackageAdapter;
  plan(input: AdapterPlanInput): readonly PackageInstallStep[];
}

const frozenStep = (
  adapter: PackageAdapterId,
  label: string,
  command: readonly string[],
  env: Record<string, string> = {},
): PackageInstallStep => Object.freeze({
  adapter,
  label,
  command: Object.freeze([...command]),
  env: Object.freeze(env),
});

const pythonVenv = (envRoot: string): string => join(envRoot, 'python', 'venv');
const venvPython = (envRoot: string): string => join(pythonVenv(envRoot), 'bin', 'python');

function pipBinaryFlags(input: AdapterPlanInput): string[] {
  const { policy, lock } = input;
  const flags: string[] = ['--disable-pip-version-check', '--no-input'];
  if (!policy.allowSdist) flags.push('--only-binary=:all:');
  const hasHashes = lock !== null && lock.packages.some((entry) => entry.digest !== null);
  if (policy.requireHashes === 'always' || (policy.requireHashes === 'when-locked' && hasHashes)) {
    flags.push('--require-hashes');
  }
  if (policy.offline) {
    flags.push('--no-index', '--find-links', policy.wheelhouse ?? input.envRoot);
  }
  return flags;
}

function planNpm(input: AdapterPlanInput): readonly PackageInstallStep[] {
  const { policy } = input;
  const argv = [
    'npm', 'ci',
    ...(policy.allowScripts ? [] : ['--ignore-scripts']),
    '--no-audit', '--no-fund',
    ...(policy.offline ? ['--offline'] : []),
  ];
  return Object.freeze([
    frozenStep('npm', 'install', argv, { npm_config_update_notifier: 'false', npm_config_fund: 'false' }),
  ]);
}

function planPnpm(input: AdapterPlanInput): readonly PackageInstallStep[] {
  const { policy, envRoot } = input;
  const argv = [
    'pnpm', 'install', '--frozen-lockfile',
    ...(policy.allowScripts ? [] : ['--ignore-scripts']),
    '--config.node-linker=hoisted',
    '--store-dir', join(envRoot, 'node', '.pnpm-store'),
    ...(policy.offline ? ['--offline'] : []),
  ];
  return Object.freeze([frozenStep('pnpm', 'install', argv, { CI: 'true' })]);
}

function planYarn(input: AdapterPlanInput): readonly PackageInstallStep[] {
  const { policy, envRoot, declaration } = input;
  const cacheFolder = join(envRoot, 'node', '.yarn-cache');
  if (declaration.flavor === 'berry') {
    return Object.freeze([frozenStep('yarn', 'install', ['yarn', 'install', '--immutable'], {
      YARN_ENABLE_SCRIPTS: policy.allowScripts ? 'true' : 'false',
      YARN_ENABLE_GLOBAL_CACHE: 'false',
      YARN_CACHE_FOLDER: cacheFolder,
    })]);
  }
  const argv = [
    'yarn', 'install', '--frozen-lockfile',
    ...(policy.allowScripts ? [] : ['--ignore-scripts']),
    '--modules-folder', join(envRoot, 'node', 'node_modules'),
    '--cache-folder', cacheFolder,
    ...(policy.offline ? ['--offline'] : []),
  ];
  return Object.freeze([frozenStep('yarn', 'install', argv, {})]);
}

function planBun(input: AdapterPlanInput): readonly PackageInstallStep[] {
  const { policy, envRoot } = input;
  const argv = [
    'bun', 'install', '--frozen-lockfile',
    ...(policy.allowScripts ? [] : ['--ignore-scripts']),
    '--no-progress',
  ];
  return Object.freeze([frozenStep('bun', 'install', argv, {
    BUN_INSTALL_CACHE_DIR: join(envRoot, 'node', '.bun-cache'),
  })]);
}

function planPip(input: AdapterPlanInput): readonly PackageInstallStep[] {
  const { envRoot, workDir } = input;
  const prefix = input.declaration.prefix === 'conda';
  const python = prefix ? join(envRoot, 'conda', 'bin', 'python') : venvPython(envRoot);
  const steps: PackageInstallStep[] = [];
  if (!prefix) {
    steps.push(frozenStep('pip', 'venv', ['python3', '-m', 'venv', pythonVenv(envRoot)], { PYTHONNOUSERSITE: '1' }));
  }
  const argv = [
    python, '-m', 'pip', 'install', ...pipBinaryFlags(input),
    '--report', join(envRoot, 'python', 'pip-report.json'),
    '-r', join(workDir, 'requirements.txt'),
  ];
  steps.push(frozenStep('pip', 'install', argv, { PYTHONNOUSERSITE: '1' }));
  return Object.freeze(steps);
}

function planUv(input: AdapterPlanInput): readonly PackageInstallStep[] {
  const { policy, envRoot, workDir, declaration } = input;
  const cacheDir = join(envRoot, '.cache', 'uv');
  if (declaration.lock === null) {
    // PEP 723 block: install the pinned dependencies into the environment venv.
    const steps: PackageInstallStep[] = [
      frozenStep('uv', 'venv', ['python3', '-m', 'venv', pythonVenv(envRoot)], { PYTHONNOUSERSITE: '1' }),
    ];
    const argv = ['uv', 'pip', 'install', '--python', venvPython(envRoot)];
    if (!policy.allowSdist) argv.push('--only-binary=:all:');
    if (policy.offline) argv.push('--offline');
    argv.push('-r', join(workDir, 'requirements.txt'));
    steps.push(frozenStep('uv', 'install', argv, { UV_CACHE_DIR: cacheDir, PYTHONNOUSERSITE: '1' }));
    return Object.freeze(steps);
  }
  const argv = ['uv', 'sync', '--frozen', '--no-install-project', ...(policy.offline ? ['--offline'] : [])];
  return Object.freeze([frozenStep('uv', 'sync', argv, {
    UV_PROJECT_ENVIRONMENT: pythonVenv(envRoot),
    UV_CACHE_DIR: cacheDir,
    PYTHONNOUSERSITE: '1',
  })]);
}

function planPoetry(input: AdapterPlanInput): readonly PackageInstallStep[] {
  const { policy, envRoot } = input;
  const argv = [
    'poetry', 'install', '--no-root', '--no-interaction', '--only', 'main',
    ...(policy.offline ? ['--no-cache'] : []),
  ];
  return Object.freeze([frozenStep('poetry', 'install', argv, {
    POETRY_VIRTUALENVS_PATH: join(envRoot, 'python', 'venvs'),
    POETRY_VIRTUALENVS_IN_PROJECT: 'false',
  })]);
}

function planPipenv(input: AdapterPlanInput): readonly PackageInstallStep[] {
  return Object.freeze([frozenStep('pipenv', 'sync', ['pipenv', 'sync'], {
    WORKON_HOME: join(input.envRoot, 'python', 'pipenv-venvs'),
    PIPENV_NOSPIN: '1',
    PIPENV_IGNORE_VIRTUALENVS: '1',
  })]);
}

function planPdm(input: AdapterPlanInput): readonly PackageInstallStep[] {
  return Object.freeze([frozenStep('pdm', 'sync', ['pdm', 'sync', '--prod', '--no-self'], {
    XDG_DATA_HOME: join(input.envRoot, 'python', '.xdg-data'),
    XDG_CACHE_HOME: join(input.envRoot, 'python', '.xdg-cache'),
  })]);
}

function planPipx(input: AdapterPlanInput): readonly PackageInstallStep[] {
  const { policy, envRoot, declaration } = input;
  const pipArgs = ['--only-binary=:all:', '--no-input', '--disable-pip-version-check'];
  if (policy.allowSdist) pipArgs.shift();
  if (policy.offline) pipArgs.push('--no-index', '--find-links', policy.wheelhouse ?? envRoot);
  const env = {
    PIPX_HOME: join(envRoot, 'pipx', 'home'),
    PIPX_BIN_DIR: join(envRoot, 'pipx', 'bin'),
    PIPX_MAN_DIR: join(envRoot, 'pipx', 'man'),
  };
  const steps: PackageInstallStep[] = [];
  for (const app of declaration.apps) {
    steps.push(frozenStep(
      'pipx',
      `install ${app.name}`,
      ['pipx', 'install', `${app.name}==${app.version}`, `--pip-args=${pipArgs.join(' ')}`],
      env,
    ));
  }
  return Object.freeze(steps);
}

function planConda(input: AdapterPlanInput): readonly PackageInstallStep[] {
  const { policy, envRoot, workDir, declaration } = input;
  const backend = input.condaBackend ?? 'micromamba';
  const lockArg = join(workDir, declaration.lock === null ? 'environment.lock' : declaration.lock.slice('scripts/'.length));
  if (backend === 'micromamba') {
    return Object.freeze([frozenStep('conda', 'create', [
      'micromamba', 'create', '--prefix', join(envRoot, 'conda'), '--file', lockArg, '--no-rc', '--no-env',
    ], { MAMBA_ROOT_PREFIX: join(envRoot, 'conda', '.mamba-root') })]);
  }
  if (backend === 'mamba') {
    return Object.freeze([frozenStep('mamba', 'create', [
      'mamba', 'create', '--prefix', join(envRoot, 'conda'), '--file', lockArg, '-y',
    ], { MAMBA_ROOT_PREFIX: join(envRoot, 'conda', '.mamba-root') })]);
  }
  return Object.freeze([frozenStep('conda', 'create', [
    'conda', 'create', '--prefix', join(envRoot, 'conda'), '--file', lockArg, '--no-default-packages', '-y',
    ...(policy.offline ? ['--offline'] : []),
  ], {})]);
}

const ADAPTER_DEFINITIONS: readonly PackageAdapter[] = Object.freeze([
  { id: 'npm', ecosystem: 'node', plan: planNpm },
  { id: 'pnpm', ecosystem: 'node', plan: planPnpm },
  { id: 'yarn', ecosystem: 'node', plan: planYarn },
  { id: 'bun', ecosystem: 'node', plan: planBun },
  { id: 'pip', ecosystem: 'python', plan: planPip },
  { id: 'uv', ecosystem: 'python', plan: planUv },
  { id: 'poetry', ecosystem: 'python', plan: planPoetry },
  { id: 'pipenv', ecosystem: 'python', plan: planPipenv },
  { id: 'pdm', ecosystem: 'python', plan: planPdm },
  { id: 'pipx', ecosystem: 'python', plan: planPipx },
  { id: 'conda', ecosystem: 'conda', plan: planConda },
  { id: 'mamba', ecosystem: 'conda', plan: planConda },
]);
const ADAPTER_MAP: ReadonlyMap<PackageAdapterId, PackageAdapter> = new Map<PackageAdapterId, PackageAdapter>(
  ADAPTER_DEFINITIONS.map((adapter) => [adapter.id, Object.freeze(adapter)] as const),
);

/**
 * Build the adapter registry. Overrides replace individual adapters by id;
 * unknown ids or malformed adapters are refused with the plane's invalid
 * error instead of being ignored.
 */
export function createPackageAdapters(overrides?: Partial<Record<PackageAdapterId, PackageAdapter>>): PackageAdapters {
  const table = new Map<PackageAdapterId, PackageAdapter>(ADAPTER_MAP);
  if (overrides !== undefined) {
    if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
      throw new NodeError(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'package adapter overrides must be an object');
    }
    for (const [id, adapter] of Object.entries(overrides)) {
      if (!(PACKAGE_ADAPTERS as readonly string[]).includes(id)) {
        throw new NodeError(NODE_ERRORS.PACKAGE_PLANE_INVALID, `unknown package adapter override: ${id}`);
      }
      if (adapter === null || typeof adapter !== 'object' || typeof adapter.plan !== 'function'
        || adapter.id !== id) {
        throw new NodeError(NODE_ERRORS.PACKAGE_PLANE_INVALID, `package adapter override ${id} is malformed`);
      }
      table.set(id as PackageAdapterId, Object.freeze(adapter));
    }
  }
  const ids = Object.freeze([...table.keys()]);
  const get = (id: PackageAdapterId): PackageAdapter => {
    const adapter = table.get(id);
    if (adapter === undefined) {
      throw new NodeError(NODE_ERRORS.PACKAGE_PLANE_INVALID, `unknown package adapter: ${String(id)}`);
    }
    return adapter;
  };
  return Object.freeze({
    ids,
    get,
    plan: (input: AdapterPlanInput): readonly PackageInstallStep[] => {
      if (input === null || typeof input !== 'object' || input.declaration === null
        || typeof input.declaration !== 'object') {
        throw new NodeError(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'plan requires a declaration');
      }
      const adapter = get(input.declaration.source === 'conda' ? 'conda' : input.declaration.source as PackageAdapterId);
      return adapter.plan(input);
    },
  });
}

export interface LockDrift {
  readonly name: string;
  readonly version: string;
  readonly reason: 'missing' | 'unexpected' | 'version';
}

export interface LockVerification {
  readonly ok: boolean;
  readonly code: string | null;
  readonly drift: readonly LockDrift[];
}

/**
 * Compare the installed package set with the parsed lock set. A missing
 * package, an extra package and a version mismatch are all drift; the lock
 * is the only authority for what the environment may contain.
 */
export function verifyLockSet(
  lock: readonly PackageLockEntry[],
  installed: readonly PackageLockEntry[],
  options: { readonly allowExtra?: boolean } = {},
): LockVerification {
  const lockSet = new Map<string, string>();
  for (const entry of lock) lockSet.set(entry.name, entry.version);
  const installedSet = new Map<string, string>();
  for (const entry of installed) installedSet.set(entry.name, entry.version);
  const drift: LockDrift[] = [];
  for (const [name, version] of lockSet) {
    const got = installedSet.get(name);
    if (got === undefined) drift.push(Object.freeze({ name, version, reason: 'missing' as const }));
    else if (got !== version) {
      drift.push(Object.freeze({ name, version: got, reason: 'version' as const }));
    }
  }
  if (options.allowExtra !== true) {
    for (const [name, version] of installedSet) {
      if (!lockSet.has(name)) drift.push(Object.freeze({ name, version, reason: 'unexpected' as const }));
    }
  }
  // Names are unique per lock/installed map, so one composite key sorts by
  // name and breaks ties on reason without a second short-circuit branch.
  drift.sort((a, b) => `${a.name}\u0000${a.reason}`.localeCompare(`${b.name}\u0000${b.reason}`));
  return Object.freeze({
    ok: drift.length === 0,
    code: drift.length === 0 ? null : PACKAGE_ERRORS.LOCK_DRIFT,
    drift: Object.freeze(drift),
  });
}

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

function readNodeModules(modulesDir: string): PackageSbomEntry[] {
  const out: PackageSbomEntry[] = [];
  if (!isDirectory(modulesDir)) return out;
  const visit = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.name.startsWith('@')) {
        visit(full, `${prefix}${entry.name}/`);
        continue;
      }
      const manifest = join(full, 'package.json');
      if (!existsSync(manifest)) continue;
      try {
        const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as Record<string, unknown>;
        const name = typeof parsed.name === 'string' ? parsed.name : `${prefix}${entry.name}`;
        const version = typeof parsed.version === 'string' ? parsed.version : '0.0.0';
        out.push(Object.freeze({ ecosystem: 'node', name, version, source: 'lock', digest: null }));
      } catch {
        // A package without a readable manifest is not a package entry.
      }
    }
  };
  visit(modulesDir, '');
  return out;
}

function readDistInfo(pythonRoot: string): PackageSbomEntry[] {
  const out: PackageSbomEntry[] = [];
  if (!isDirectory(pythonRoot)) return out;
  for (const entry of readdirSync(pythonRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith('.dist-info')) continue;
    const stem = entry.name.slice(0, -'.dist-info'.length);
    const dash = stem.lastIndexOf('-');
    if (dash <= 0) continue;
    const name = stem.slice(0, dash).replace(/_/g, '-');
    const version = stem.slice(dash + 1);
    out.push(Object.freeze({ ecosystem: 'python', name, version, source: 'pip-freeze', digest: null }));
  }
  return out;
}

function readPipReport(reportPath: string): PackageSbomEntry[] {
  if (!existsSync(reportPath)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(reportPath, 'utf8'));
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const install = (parsed as Record<string, unknown>).install;
  if (!Array.isArray(install)) return [];
  const out: PackageSbomEntry[] = [];
  for (const raw of install) {
    if (raw === null || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const metadata = record.metadata;
    if (metadata === null || typeof metadata !== 'object') continue;
    const meta = metadata as Record<string, unknown>;
    if (typeof meta.name !== 'string' || typeof meta.version !== 'string') continue;
    if (meta.name.length === 0 || meta.version.length === 0) continue;
    const info = record.download_info as Record<string, unknown> | undefined;
    const archive = info?.archive_info as Record<string, unknown> | undefined;
    const hashes = archive?.hashes as Record<string, unknown> | undefined;
    const sha256 = hashes?.sha256;
    out.push(Object.freeze({
      ecosystem: 'python',
      name: meta.name,
      version: meta.version,
      source: 'pip-report',
      digest: typeof sha256 === 'string' && sha256.length > 0 ? sha256 : null,
    }));
  }
  return out;
}

function readCondaMeta(metaDir: string): PackageSbomEntry[] {
  const out: PackageSbomEntry[] = [];
  if (!isDirectory(metaDir)) return out;
  for (const name of readdirSync(metaDir).sort()) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(metaDir, name), 'utf8')) as Record<string, unknown>;
      if (typeof parsed.name !== 'string' || typeof parsed.version !== 'string') continue;
      const digest = typeof parsed.sha256 === 'string' ? parsed.sha256
        : typeof parsed.md5 === 'string' ? parsed.md5 : null;
      out.push(Object.freeze({
        ecosystem: 'conda', name: parsed.name, version: parsed.version, source: 'conda-meta', digest,
      }));
    } catch {
      // A corrupt conda-meta record does not become an SBOM entry.
    }
  }
  return out;
}

const sbomOrder = (a: PackageSbomEntry, b: PackageSbomEntry): number =>
  a.name.localeCompare(b.name) || a.version.localeCompare(b.version);

function dedupe(entries: readonly PackageSbomEntry[]): readonly PackageSbomEntry[] {
  const map = new Map<string, PackageSbomEntry>();
  for (const entry of entries) {
    const key = `${entry.ecosystem}:${entry.name}@${entry.version}`;
    const seen = map.get(key);
    if (seen === undefined || (seen.digest === null && entry.digest !== null)) map.set(key, entry);
  }
  return Object.freeze([...map.values()].sort(sbomOrder));
}

/**
 * Collect the SBOM of a materialized environment: node_modules for node
 * environments, the pip report and dist-info directories for python, and
 * conda-meta records for conda. The filesystem is the only source; no
 * process is spawned.
 */
export function sbomFromEnvironment(adapter: PackageAdapterId | 'node' | 'python' | 'conda', envRoot: string): readonly PackageSbomEntry[] {
  if (typeof envRoot !== 'string' || envRoot.length === 0) {
    throw new NodeError(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'environment root must be a non-empty path');
  }
  if (adapter === 'npm' || adapter === 'pnpm' || adapter === 'yarn' || adapter === 'bun' || adapter === 'node') {
    return dedupe(readNodeModules(join(envRoot, 'node', 'node_modules')));
  }
  if (adapter === 'conda' || adapter === 'mamba') {
    return dedupe(readCondaMeta(join(envRoot, 'conda', 'conda-meta')));
  }
  if (adapter === 'pipx') {
    const out: PackageSbomEntry[] = [];
    const venvs = join(envRoot, 'pipx', 'home', 'venvs');
    if (isDirectory(venvs)) {
      for (const app of readdirSync(venvs)) out.push(...readDistInfo(join(venvs, app)));
    }
    return dedupe(out);
  }
  if (adapter === 'pip' || adapter === 'uv' || adapter === 'poetry' || adapter === 'pipenv' || adapter === 'pdm' || adapter === 'python') {
    const out: PackageSbomEntry[] = [
      ...readPipReport(join(envRoot, 'python', 'pip-report.json')),
      ...readDistInfo(join(envRoot, 'python')),
    ];
    return dedupe(out);
  }
  throw new NodeError(NODE_ERRORS.PACKAGE_PLANE_INVALID, `unknown package adapter: ${String(adapter)}`);
}
