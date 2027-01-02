import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  computeEnvironmentKey, createEnvironmentResolver, createEnvironmentStore, createPackageAdapters,
} from '../dist/index.js';
import type { EnvironmentRunner, EnvironmentStore, MaterializeResult } from '../dist/index.js';
import { NodeError, NODE_ERRORS } from '../dist/errors.js';

const codeIs = (code: string) => (error: unknown): boolean => error instanceof NodeError && error.code === code;
const hashes = 'a'.repeat(64);

const envRootBase = (): string => join(process.cwd(), 'node_modules', '.operon-env-store-tests');
const freshRoot = (): string => {
  mkdirSync(envRootBase(), { recursive: true });
  return mkdtempSync(join(envRootBase(), 'run-'));
};
const forceRemove = (target: string): void => {
  if (!existsSync(target)) return;
  const release = (path: string): void => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      chmodSync(path, 0o755);
      for (const entry of readdirSync(path)) release(join(path, entry));
    }
  };
  release(target);
  rmSync(target, { recursive: true, force: true });
};
const fixture = (root: string, name: string, files: Record<string, string>): { skillDir: string; scriptsDir: string } => {
  const skillDir = join(root, name);
  const scriptsDir = join(skillDir, 'scripts');
  mkdirSync(scriptsDir, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    const target = join(scriptsDir, path);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, text);
  }
  return { skillDir, scriptsDir };
};
const envEntries = (root: string): string[] =>
  readdirSync(root).filter((name) => /^[0-9a-f]{64}(\.lock)?$/.test(name));
const declaration = (source: string, extra: Record<string, unknown> = {}) => ({
  source, ecosystem: source === 'conda' || source === 'mamba' ? 'conda' : source === 'npm' ? 'node' : 'python',
  manifests: [], lock: null, scripts: [], apps: [], flavor: null, prefix: null, ...extra,
});

const NPM_LOCK = JSON.stringify({
  name: 'fixture',
  lockfileVersion: 3,
  packages: {
    '': { name: 'fixture', version: '1.0.0' },
    'node_modules/left-pad': { version: '1.3.0', integrity: 'sha512-left' },
  },
});

interface RunnerCall { readonly command: readonly string[]; readonly cwd: string; readonly env: Readonly<Record<string, string>> }

const nodeRunner = (
  packages: ReadonlyArray<readonly [string, string]> = [['left-pad', '1.3.0']],
  seen: RunnerCall[] = [],
): EnvironmentRunner => (command, options) => {
  seen.push({ command, cwd: options.cwd, env: options.env });
  for (const [name, version] of packages) {
    const dir = join(options.cwd, 'node_modules', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version }));
  }
  const bin = join(options.cwd, 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  const tool = join(bin, 'tool');
  writeFileSync(tool, '#!/bin/sh\nexit 0\n');
  chmodSync(tool, 0o755);
  return { exitCode: 0, stdout: '', stderr: '', ok: true };
};

const pythonRunner = (
  options: { readonly report?: ReadonlyArray<Record<string, unknown>>; readonly seen?: RunnerCall[] } = {},
): EnvironmentRunner => (command, call) => {
  options.seen?.push({ command, cwd: call.cwd, env: call.env });
  if (command[0] === 'python3' && command[1] === '-m' && command[2] === 'venv') {
    const venv = command[3] as string;
    mkdirSync(join(venv, 'bin'), { recursive: true });
    writeFileSync(join(venv, 'pyvenv.cfg'), 'home = /usr/bin\n');
    return { exitCode: 0, stdout: '', stderr: '', ok: true };
  }
  const reportAt = command.indexOf('--report');
  if (reportAt >= 0) {
    const reportPath = command[reportAt + 1] as string;
    mkdirSync(join(reportPath, '..'), { recursive: true });
    writeFileSync(reportPath, JSON.stringify({
      install: options.report ?? [{
        metadata: { name: 'localpkg', version: '0.1.0' },
        download_info: { archive_info: { hashes: { sha256: hashes } } },
      }],
    }));
  }
  return { exitCode: 0, stdout: '', stderr: '', ok: true };
};

const condaRunner = (
  options: {
    readonly probes?: readonly string[];
    readonly mixed?: boolean;
    readonly seen?: RunnerCall[];
    readonly meta?: Readonly<Record<string, string>>;
  } = {},
): EnvironmentRunner => (command, call) => {
  options.seen?.push({ command, cwd: call.cwd, env: call.env });
  if (command.includes('--version')) {
    const binary = command[0] as string;
    const ok = (options.probes ?? ['micromamba']).includes(binary);
    return ok
      ? { exitCode: 0, stdout: '1.0.0', stderr: '', ok: true }
      : { exitCode: 1, stdout: '', stderr: 'not installed', ok: false };
  }
  const staging = join(call.cwd, '..', '..');
  const metaDir = join(staging, 'conda', 'conda-meta');
  mkdirSync(metaDir, { recursive: true });
  mkdirSync(join(staging, 'conda', 'bin'), { recursive: true });
  const meta = options.meta ?? {
    'numpy-1.26.0.json': JSON.stringify({ name: 'numpy', version: '1.26.0', sha256: 'c'.repeat(64) }),
  };
  for (const [name, text] of Object.entries(meta)) writeFileSync(join(metaDir, name), text);
  if (options.mixed === true) {
    mkdirSync(join(staging, 'python', 'venv'), { recursive: true });
    writeFileSync(join(staging, 'python', 'venv', 'pyvenv.cfg'), 'home = /usr/bin\n');
  }
  return { exitCode: 0, stdout: '', stderr: '', ok: true };
};

const nodeFixture = (root: string, name = 'skill'): { skillDir: string; scriptsDir: string; declaration: ReturnType<typeof declaration> } => {
  const { skillDir, scriptsDir } = fixture(root, name, {
    'package.json': '{"name":"fixture","version":"1.0.0"}',
    'package-lock.json': NPM_LOCK,
  });
  return {
    skillDir,
    scriptsDir,
    declaration: declaration('npm', {
      manifests: ['scripts/package.json', 'scripts/package-lock.json'],
      lock: 'scripts/package-lock.json',
    }),
  };
};

const materialize = (
  store: EnvironmentStore,
  input: { skillDigest: string; scriptsDir: string; declarations: readonly unknown[]; pep723?: readonly unknown[] },
): MaterializeResult => store.materialize(input as never);

test('computeEnvironmentKey is a pure digest sensitive to every input', () => {
  const base = {
    skillDigest: 'skill-a',
    declarations: [
      { source: 'npm', manifestDigest: 'm1', lockDigest: 'l1' },
      { source: 'pip', manifestDigest: 'm2', lockDigest: 'l2' },
    ],
    policyDigest: 'policy-a',
    platform: { os: 'linux', arch: 'x64' },
    runtimes: { node: '22.13', python: '3.11' },
    adapters: ['npm', 'pip'],
  };
  const key = computeEnvironmentKey(base as never);
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(computeEnvironmentKey(base as never), key);
  const reordered = computeEnvironmentKey({
    ...base,
    declarations: [...base.declarations].reverse(),
    adapters: ['pip', 'npm'],
  } as never);
  assert.equal(reordered, key);

  const changes: Array<Record<string, unknown>> = [
    { skillDigest: 'skill-b' },
    { declarations: [{ source: 'npm', manifestDigest: 'm1', lockDigest: 'l9' }, base.declarations[1]] },
    { policyDigest: 'policy-b' },
    { platform: { os: 'darwin', arch: 'x64' } },
    { platform: { os: 'linux', arch: 'arm64' } },
    { runtimes: { node: '22.13', python: '3.12' } },
    { runtimes: { node: '20.0', python: '3.11' } },
    { adapters: ['npm'] },
  ];
  for (const change of changes) {
    assert.notEqual(computeEnvironmentKey({ ...base, ...change } as never), key, JSON.stringify(change));
  }
  assert.notEqual(
    computeEnvironmentKey({ ...base, runtimes: { node: '22.13' } } as never),
    computeEnvironmentKey({ ...base, runtimes: { node: '22.13', python: '3.11' } } as never),
  );

  // Declarations from the same source tie on the source key and sort by manifest digest.
  const npmPair = (manifests: readonly string[]) => computeEnvironmentKey({
    ...base,
    declarations: manifests.map((manifestDigest) => ({ source: 'npm', manifestDigest, lockDigest: null })),
  } as never);
  assert.equal(npmPair(['m2', 'm1']), npmPair(['m1', 'm2']));
  assert.notEqual(npmPair(['m2', 'm1']), npmPair(['m3', 'm1']));
  // Absent runtime majors canonicalize to null instead of dropping the keys.
  const nullRuntimes = computeEnvironmentKey({ ...base, runtimes: {} } as never);
  assert.equal(nullRuntimes, computeEnvironmentKey({ ...base, runtimes: { node: undefined, python: undefined } } as never));
  assert.notEqual(nullRuntimes, computeEnvironmentKey({ ...base, runtimes: { node: '22.13' } } as never));

  const invalid: unknown[] = [
    null,
    {},
    { ...base, skillDigest: '' },
    { ...base, declarations: [] },
    { ...base, policyDigest: '' },
    { ...base, platform: null },
    { ...base, platform: { os: '', arch: 'x64' } },
    { ...base, adapters: [] },
    { ...base, runtimes: null },
    { ...base, runtimes: 'linux' },
  ];
  for (const value of invalid) {
    assert.throws(() => computeEnvironmentKey(value as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID), JSON.stringify(value));
  }
});

test('environment store validates its options', () => {
  const root = freshRoot();
  try {
    assert.throws(() => createEnvironmentStore(null as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
    assert.throws(() => createEnvironmentStore({ root: 'relative/path' } as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
    assert.throws(() => createEnvironmentStore({ root: '/tmp/operon-env' } as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
    assert.throws(() => createEnvironmentStore({ root, policy: { mode: 'loose' } } as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
    assert.throws(() => createEnvironmentStore({ root, adapters: { plan: 1 } } as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
    assert.throws(() => createEnvironmentStore({ root, runner: 'spawn' } as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
    assert.throws(() => createEnvironmentStore({ root, now: 5 } as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
    assert.throws(() => createEnvironmentStore({ root, platform: { os: 'linux' } } as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
    assert.throws(() => createEnvironmentStore({ root, maxBytes: 0 } as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
    assert.throws(() => createEnvironmentStore({ root, maxBytes: Number.POSITIVE_INFINITY } as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
    assert.throws(() => createEnvironmentStore({ root, env: null } as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
    assert.throws(() => createEnvironmentStore({ root, env: { '1BAD': 'x' } } as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
    assert.throws(() => createEnvironmentStore({ root, env: { PATH: 5 } } as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
    const store = createEnvironmentStore({ root, env: { PATH: '/usr/bin:/bin', LANG: 'C' } });
    assert.equal(store.root, root);
    assert.equal(store.policy.mode, 'strict');
  } finally {
    forceRemove(root);
  }
});

test('materialize without declarations is a no-op', () => {
  const root = freshRoot();
  try {
    const store = createEnvironmentStore({ root });
    const result = materialize(store, { skillDigest: 'skill-a', scriptsDir: root, declarations: [] });
    assert.equal(result.ok, true);
    assert.equal(result.key, null);
    assert.equal(result.root, null);
    assert.equal(result.layout, null);
    assert.deepEqual(result.steps, []);
    assert.deepEqual(result.problems, []);
    assert.equal(result.sbomDigest, null);
    assert.match(result.digest, /^[0-9a-f]{64}$/);
    assert.deepEqual(store.list(), []);
  } finally {
    forceRemove(root);
  }
});

test('materialize builds a read-only node environment and caches it', () => {
  const root = freshRoot();
  const seen: RunnerCall[] = [];
  try {
    const { scriptsDir, declaration: npm } = nodeFixture(root);
    const store = createEnvironmentStore({
      root,
      policy: { offline: true, timeoutMs: 5_000 },
      runner: nodeRunner([['left-pad', '1.3.0']], seen),
      now: () => 1_700_000_000_000,
      platform: { os: 'linux', arch: 'x64' },
      runtimes: { node: '22.13', python: '3.11' },
      env: { PATH: '/usr/local/bin:/usr/bin:/bin' },
    });

    const first = materialize(store, {
      skillDigest: 'skill-node',
      scriptsDir,
      declarations: [npm],
    });
    assert.equal(first.ok, true);
    assert.equal(first.code, null);
    assert.match(first.key as string, /^[0-9a-f]{64}$/);
    assert.equal(first.layout, 'node_modules');
    assert.equal(first.root, join(root, first.key as string));
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0]?.command, ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--offline']);
    assert.equal(seen[0]?.cwd, join(first.root as string, '..', '.tmp', `${first.key as string}-${process.pid}-0`, 'node'));
    assert.equal(seen[0]?.env.PATH, '/usr/local/bin:/usr/bin:/bin');
    assert.equal(seen[0]?.env.LANG, 'C.UTF-8');
    assert.equal(seen[0]?.env.TZ, 'UTC');
    assert.equal(seen[0]?.env.HOME, undefined);
    assert.equal(first.steps.length, 1);
    assert.equal(first.steps[0]?.ok, true);
    assert.equal(first.steps[0]?.adapter, 'npm');
    assert.equal(first.steps[0]?.label, 'install');
    assert.deepEqual(first.steps[0]?.command, seen[0]?.command);
    assert.deepEqual(first.sbom.map((entry) => `${entry.name}@${entry.version}:${entry.source}`), ['left-pad@1.3.0:lock']);

    const manifestPath = join(first.root as string, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.schema, 'operon.env.manifest/1');
    assert.equal(manifest.key, first.key);
    assert.equal(manifest.skillDigest, 'skill-node');
    assert.equal(manifest.layout, 'node_modules');
    assert.equal(manifest.createdAt, new Date(1_700_000_000_000).toISOString());
    assert.deepEqual(manifest.platform, { os: 'linux', arch: 'x64' });
    assert.deepEqual(manifest.runtimes, { node: '22.13', python: '3.11' });
    assert.deepEqual(manifest.adapterVersions, { npm: 'unknown' });
    assert.equal(manifest.sbomDigest, first.sbomDigest);
    assert.equal(manifest.declarations.length, 1);
    assert.equal(manifest.declarations[0].source, 'npm');
    assert.equal(manifest.declarations[0].lockDigest, manifest.declarations[0].lockDigest);
    assert.deepEqual(manifest.subEnvs, [{ ecosystem: 'node', path: 'node/node_modules', manager: 'npm', version: '' }]);
    assert.ok(manifest.files.some((file: { path: string }) => file.path === 'node/node_modules/left-pad/package.json'));
    assert.equal(manifest.files.some((file: { path: string }) => file.path === 'manifest.json'), false);
    assert.ok(manifest.files.every((file: { path: string }) => !file.path.startsWith('/') && !file.path.includes('..')));

    assert.equal(statSync(manifestPath).mode & 0o222, 0);
    assert.equal(statSync(first.root as string).mode & 0o222, 0);
    assert.equal(statSync(join(first.root as string, 'node')).mode & 0o222, 0);
    // Sealing keeps the execute bit on executable files while removing write.
    assert.equal(
      statSync(join(first.root as string, 'node', 'node_modules', '.bin', 'tool')).mode & 0o777,
      0o555,
    );

    const second = materialize(store, { skillDigest: 'skill-node', scriptsDir, declarations: [npm] });
    assert.equal(second.ok, true);
    assert.equal(second.key, first.key);
    assert.equal(second.root, first.root);
    assert.equal(second.layout, 'node_modules');
    assert.equal(seen.length, 1);
    assert.equal(second.steps.length, 0);
    assert.equal(second.digest, first.digest);
    assert.equal(second.sbomDigest, first.sbomDigest);

    assert.deepEqual(store.list(), [{
      key: first.key, layout: 'node_modules', createdAt: new Date(1_700_000_000_000).toISOString(), sbomDigest: first.sbomDigest,
    }]);
    assert.equal(store.readManifest(first.key as string)?.key, first.key);
    assert.equal(store.readManifest('../escape'), null);
    assert.equal(store.readManifest('f'.repeat(64)), null);
    assert.deepEqual(store.verify(first.key as string).failures, []);
  } finally {
    forceRemove(root);
  }
});

test('materialize refuses missing declared files and unpinned locks before spawning', () => {
  const root = freshRoot();
  const seen: RunnerCall[] = [];
  try {
    const missing = nodeFixture(root, 'missing-manifest');
    rmSync(join(missing.scriptsDir, 'package-lock.json'));
    const store = createEnvironmentStore({ root, runner: nodeRunner([['left-pad', '1.3.0']], seen) });
    const first = materialize(store, {
      skillDigest: 'skill-missing', scriptsDir: missing.scriptsDir, declarations: [missing.declaration],
    });
    assert.equal(first.ok, false);
    assert.equal(first.code, 'E_NODE_PACKAGE_PLANE_INVALID');
    assert.deepEqual(first.problems, ['declared file is missing: scripts/package-lock.json']);
    assert.equal(seen.length, 0);
    assert.deepEqual(envEntries(root), []);
    assert.deepEqual(existsSync(join(root, '.tmp')) ? readdirSync(join(root, '.tmp')) : [], []);

    const unpinned = fixture(root, 'unpinned', { 'requirements.txt': 'localpkg>=0.1.0\n' });
    const pip = declaration('pip', { manifests: ['scripts/requirements.txt'], lock: 'scripts/requirements.txt' });
    const second = materialize(store, {
      skillDigest: 'skill-unpinned', scriptsDir: unpinned.scriptsDir, declarations: [pip],
    });
    assert.equal(second.ok, false);
    assert.equal(second.code, 'E_NODE_PACKAGE_UNPINNED');
    assert.deepEqual(second.problems, ['unpinned requirement: localpkg>=0.1.0']);
    assert.equal(seen.length, 0);
  } finally {
    forceRemove(root);
  }
});

test('materialize maps runner failures to named codes and cleans staging', () => {
  const root = freshRoot();
  try {
    const build = (runner: EnvironmentRunner): EnvironmentStore => createEnvironmentStore({ root, runner });
    const fail = (exitCode: number, stderr: string): EnvironmentRunner => () => ({
      exitCode, stdout: '', stderr, ok: false,
    });
    const cases: Array<[number, string, string, string[]]> = [
      [1, 'npm ERR! code EUSAGE', 'E_NODE_PACKAGE_RESOLVE', ['npm: exit 1', 'npm ERR! code EUSAGE']],
      [127, 'not found', 'E_NODE_PACKAGE_MANAGER_MISSING', ['npm: exit 127', 'not found']],
      [1, 'spawn npm ENOENT', 'E_NODE_PACKAGE_MANAGER_MISSING', ['npm: exit 1', 'spawn npm ENOENT']],
    ];
    for (const [exitCode, stderr, code, problems] of cases) {
      const { scriptsDir, declaration: npm } = nodeFixture(root, `fail-${exitCode}-${code}`);
      const result = materialize(build(fail(exitCode, stderr)), {
        skillDigest: 'skill-fail', scriptsDir, declarations: [npm],
      });
      assert.equal(result.ok, false);
      assert.equal(result.code, code, stderr);
      assert.deepEqual(result.problems, problems);
      assert.match(result.key as string, /^[0-9a-f]{64}$/);
      assert.equal(result.steps.length, 1);
      assert.equal(result.steps[0]?.ok, false);
      assert.equal(result.steps[0]?.exitCode, exitCode);
      assert.equal(result.root, null);
      assert.equal(result.layout, null);
      assert.equal(existsSync(join(root, result.key as string)), false);
      assert.deepEqual(envEntries(root), []);
      assert.deepEqual(readdirSync(join(root, '.tmp')), []);
    }
  } finally {
    forceRemove(root);
  }
});

test('a held lock file makes a concurrent materialization busy', () => {
  const root = freshRoot();
  try {
    const { scriptsDir, declaration: npm } = nodeFixture(root);
    const store = createEnvironmentStore({
      root,
      policy: { offline: true },
      runner: nodeRunner(),
      platform: { os: 'linux', arch: 'x64' },
      runtimes: { node: '22.13', python: '3.11' },
    });
    const first = materialize(store, { skillDigest: 'skill-busy', scriptsDir, declarations: [npm] });
    assert.equal(first.ok, true);
    const key = first.key as string;
    forceRemove(join(root, key));
    writeFileSync(join(root, `${key}.lock`), '');

    const busy = materialize(store, { skillDigest: 'skill-busy', scriptsDir, declarations: [npm] });
    assert.equal(busy.ok, false);
    assert.equal(busy.code, 'E_NODE_ENV_BUSY');
    assert.equal(busy.key, key);
    assert.match(busy.problems[0] as string, /being materialized/);
    assert.equal(existsSync(join(root, key)), false);
    assert.equal(existsSync(join(root, `${key}.lock`)), true);
  } finally {
    forceRemove(root);
  }
});

test('lock drift rejects environments whose installed set disagrees with the lock', () => {
  const root = freshRoot();
  try {
    const { scriptsDir, declaration: npm } = nodeFixture(root);
    const missing = materialize(
      createEnvironmentStore({ root, runner: nodeRunner([['left-pad', '1.3.0']]) }),
      { skillDigest: 'skill-drift', scriptsDir, declarations: [npm] },
    );
    assert.equal(missing.ok, true);
    assert.deepEqual(missing.sbom.map((entry) => entry.name), ['left-pad']);

    const driftLock = JSON.stringify({
      name: 'fixture',
      lockfileVersion: 3,
      packages: {
        '': { name: 'fixture', version: '1.0.0' },
        'node_modules/left-pad': { version: '1.3.0', integrity: 'sha512-left' },
        'node_modules/other': { version: '2.0.0', integrity: 'sha512-other' },
      },
    });
    const drifted = fixture(root, 'drifted', { 'package.json': '{"name":"fixture"}', 'package-lock.json': driftLock });
    const missingPkg = materialize(
      createEnvironmentStore({ root, runner: nodeRunner([['left-pad', '1.3.0']]) }),
      {
        skillDigest: 'skill-drift-missing',
        scriptsDir: drifted.scriptsDir,
        declarations: [declaration('npm', {
          manifests: ['scripts/package.json', 'scripts/package-lock.json'],
          lock: 'scripts/package-lock.json',
        })],
      },
    );
    assert.equal(missingPkg.ok, false);
    assert.equal(missingPkg.code, 'E_NODE_PACKAGE_LOCK_DRIFT');
    assert.deepEqual(missingPkg.problems, ['missing: other@2.0.0']);
    assert.equal(existsSync(join(root, missingPkg.key as string)), false);

    const unexpected = materialize(
      createEnvironmentStore({ root, runner: nodeRunner([['left-pad', '1.3.0'], ['rogue', '9.9.9']]) }),
      { skillDigest: 'skill-drift-extra', scriptsDir, declarations: [npm] },
    );
    assert.equal(unexpected.ok, false);
    assert.equal(unexpected.code, 'E_NODE_PACKAGE_LOCK_DRIFT');
    assert.deepEqual(unexpected.problems, ['unexpected: rogue@9.9.9']);
  } finally {
    forceRemove(root);
  }
});

test('python environments produce a venv layout and tolerate extra interpreter packages', () => {
  const root = freshRoot();
  try {
    const { scriptsDir } = fixture(root, 'py', {
      'requirements.txt': `localpkg==0.1.0 --hash=sha256:${hashes}\n`,
    });
    const seen: RunnerCall[] = [];
    const store = createEnvironmentStore({
      root,
      policy: { offline: true },
      runner: pythonRunner({
        seen,
        report: [
          { metadata: { name: 'localpkg', version: '0.1.0' }, download_info: { archive_info: { hashes: { sha256: hashes } } } },
          { metadata: { name: 'pip', version: '22.3.1' }, download_info: {} },
        ],
      }),
    });
    const pip = declaration('pip', { manifests: ['scripts/requirements.txt'], lock: 'scripts/requirements.txt' });
    const result = materialize(store, { skillDigest: 'skill-py', scriptsDir, declarations: [pip] });
    assert.equal(result.ok, true);
    assert.equal(result.layout, 'venv');
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[0]?.command.slice(0, 3), ['python3', '-m', 'venv']);
    assert.deepEqual(result.sbom.map((entry) => `${entry.name}@${entry.version}`), ['localpkg@0.1.0', 'pip@22.3.1']);
    assert.equal(result.steps.length, 2);

    const reportAt = (seen[1]?.command as readonly string[]).indexOf('--report');
    const workspace = (seen[1]?.command as readonly string[])[reportAt + 1] as string;
    assert.match(workspace, /\.tmp[\\/].*python[\\/]pip-report\.json$/);
  } finally {
    forceRemove(root);
  }
});

test('environments without a recognizable layout fail with E_NODE_ENV_LAYOUT', () => {
  const root = freshRoot();
  try {
    const { scriptsDir, declaration: npm } = nodeFixture(root);
    const store = createEnvironmentStore({ root, policy: { offline: true }, runner: () => ({
      exitCode: 0, stdout: '', stderr: '', ok: true,
    }) });
    const result = materialize(store, { skillDigest: 'skill-layout', scriptsDir, declarations: [npm] });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'E_NODE_ENV_LAYOUT');
    assert.deepEqual(result.problems, ['no environment layout was produced']);
    assert.deepEqual(envEntries(root), []);
    assert.deepEqual(readdirSync(join(root, '.tmp')), []);
  } finally {
    forceRemove(root);
  }
});

test('maxBytes refuses oversized environments without leaving residue', () => {
  const root = freshRoot();
  try {
    const { scriptsDir, declaration: npm } = nodeFixture(root);
    const store = createEnvironmentStore({
      root, policy: { offline: true }, runner: nodeRunner(), maxBytes: 1,
    });
    const result = materialize(store, { skillDigest: 'skill-size', scriptsDir, declarations: [npm] });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'E_NODE_ENV_SIZE');
    assert.match(result.problems[0] as string, /above the 1 byte limit/);
    assert.equal(existsSync(join(root, result.key as string)), false);
    assert.deepEqual(readdirSync(join(root, '.tmp')), []);
  } finally {
    forceRemove(root);
  }
});

test('verify accepts a fresh environment and names every tampering failure', () => {
  const root = freshRoot();
  try {
    const { scriptsDir, declaration: npm } = nodeFixture(root);
    const store = createEnvironmentStore({ root, policy: { offline: true }, runner: nodeRunner() });
    const result = materialize(store, { skillDigest: 'skill-verify', scriptsDir, declarations: [npm] });
    assert.equal(result.ok, true);
    const key = result.key as string;
    const envDir = result.root as string;
    assert.deepEqual(store.verify(key), { ok: true, key, failures: [] });
    assert.deepEqual(store.verify('not-a-key'), { ok: false, key: 'not-a-key', failures: ['invalid environment key'] });
    assert.deepEqual(store.verify('f'.repeat(64)), {
      ok: false, key: 'f'.repeat(64), failures: [`environment ${'f'.repeat(64)} is missing`],
    });

    const target = join(envDir, 'node', 'node_modules', 'left-pad', 'package.json');
    const parent = join(envDir, 'node', 'node_modules', 'left-pad');
    chmodSync(parent, 0o755);
    chmodSync(target, 0o644);
    const original = readFileSync(target, 'utf8');
    writeFileSync(target, `${original} `);
    const writable = store.verify(key);
    assert.equal(writable.ok, false);
    assert.ok(writable.failures.includes('writable file: node/node_modules/left-pad/package.json'));
    assert.ok(writable.failures.includes('size mismatch: node/node_modules/left-pad/package.json'));

    chmodSync(join(envDir, 'node'), 0o755);
    writeFileSync(join(envDir, 'node', 'extra.txt'), 'surprise');
    const extra = store.verify(key);
    assert.ok(extra.failures.includes('unexpected file: node/extra.txt'));

    rmSync(target);
    const missing = store.verify(key);
    assert.ok(missing.failures.includes('missing file: node/node_modules/left-pad/package.json'));

    store.gc({});
    assert.equal(existsSync(envDir), false);
  } finally {
    forceRemove(root);
  }
});

test('symlinks are recorded by target, verified and never chmod the host interpreter', () => {
  const root = freshRoot();
  const interpreterDir = mkdtempSync(join(root, 'interpreter-'));
  const interpreter = join(interpreterDir, 'python3.11');
  try {
    writeFileSync(interpreter, '#!/bin/sh\necho fake\n');
    chmodSync(interpreter, 0o755);
    const { scriptsDir } = fixture(root, 'py-link', { 'requirements.txt': `localpkg==0.1.0 --hash=sha256:${hashes}\n` });
    const runner: EnvironmentRunner = (command, options) => {
      if (command[0] === 'python3' && command[2] === 'venv') {
        const venv = command[3] as string;
        mkdirSync(join(venv, 'bin'), { recursive: true });
        writeFileSync(join(venv, 'pyvenv.cfg'), 'home = /usr/bin\n');
        symlinkSync(interpreter, join(venv, 'bin', 'python'));
        return { exitCode: 0, stdout: '', stderr: '', ok: true };
      }
      return pythonRunner()(command, options);
    };
    const store = createEnvironmentStore({ root, policy: { offline: true }, runner });
    const pip = declaration('pip', { manifests: ['scripts/requirements.txt'], lock: 'scripts/requirements.txt' });
    const result = materialize(store, { skillDigest: 'skill-symlink', scriptsDir, declarations: [pip] });
    assert.equal(result.ok, true);
    assert.equal(result.layout, 'venv');
    const key = result.key as string;
    const envDir = result.root as string;

    assert.equal(statSync(interpreter).mode & 0o111, 0o111, 'host interpreter keeps its execute bits');
    const manifest = JSON.parse(readFileSync(join(envDir, 'manifest.json'), 'utf8'));
    const linkEntry = manifest.files.find((file: { path: string }) => file.path === 'python/venv/bin/python');
    assert.equal(linkEntry?.link, interpreter);
    assert.equal(linkEntry?.bytes, Buffer.byteLength(interpreter));
    assert.match(linkEntry?.sha256 as string, /^[0-9a-f]{64}$/);
    assert.equal(lstatSync(join(envDir, 'python', 'venv', 'bin', 'python')).isSymbolicLink(), true);
    assert.deepEqual(store.verify(key).failures, []);

    chmodSync(join(envDir, 'python', 'venv', 'bin'), 0o755);
    unlinkSync(join(envDir, 'python', 'venv', 'bin', 'python'));
    symlinkSync('/definitely/elsewhere', join(envDir, 'python', 'venv', 'bin', 'python'));
    const tampered = store.verify(key);
    assert.equal(tampered.ok, false);
    assert.ok(tampered.failures.includes('link target mismatch: python/venv/bin/python'));
    assert.ok(tampered.failures.includes('digest mismatch: python/venv/bin/python'));

    // A regular file where the manifest recorded a link is a link-expectation failure.
    chmodSync(join(envDir, 'python', 'venv', 'bin'), 0o755);
    unlinkSync(join(envDir, 'python', 'venv', 'bin', 'python'));
    writeFileSync(join(envDir, 'python', 'venv', 'bin', 'python'), '#!/bin/sh\n');
    const replacedLink = store.verify(key);
    assert.ok(replacedLink.failures.includes('symlink expected: python/venv/bin/python'));

    // A symlink where the manifest recorded a regular file is refused as unexpected.
    chmodSync(join(envDir, 'python', 'venv'), 0o755);
    unlinkSync(join(envDir, 'python', 'venv', 'pyvenv.cfg'));
    symlinkSync('/etc/hostname', join(envDir, 'python', 'venv', 'pyvenv.cfg'));
    const unexpected = store.verify(key);
    assert.ok(unexpected.failures.includes('unexpected symlink: python/venv/pyvenv.cfg'));
  } finally {
    forceRemove(root);
  }
});

test('gc removes writable trees, keeps requested keys and honours the grace window', () => {
  const root = freshRoot();
  try {
    let clock = 1_700_000_000_000;
    const store = createEnvironmentStore({
      root,
      policy: { offline: true },
      runner: nodeRunner(),
      now: () => clock,
    });
    const first = nodeFixture(root, 'gc-a');
    const second = nodeFixture(root, 'gc-b');
    const one = materialize(store, { skillDigest: 'skill-one', scriptsDir: first.scriptsDir, declarations: [first.declaration] });
    clock += 10_000;
    const two = materialize(store, { skillDigest: 'skill-two', scriptsDir: second.scriptsDir, declarations: [second.declaration] });
    assert.equal(one.ok, true);
    assert.equal(two.ok, true);
    assert.notEqual(one.key, two.key);
    assert.equal(store.list().length, 2);

    assert.throws(() => store.gc({ graceMs: -1 }), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
    const keptOne = store.gc({ keep: [one.key as string] });
    assert.deepEqual([...keptOne.kept], [one.key]);
    assert.deepEqual([...keptOne.removed], [two.key]);
    assert.equal(existsSync(two.root as string), false);
    assert.deepEqual(store.list().map((entry) => entry.key), [one.key]);

    clock += 5_000;
    const third = nodeFixture(root, 'gc-c');
    const three = materialize(store, { skillDigest: 'skill-three', scriptsDir: third.scriptsDir, declarations: [third.declaration] });
    clock += 1_000;
    const grace = store.gc({ graceMs: 60_000 });
    assert.deepEqual(grace.removed, []);
    assert.deepEqual([...grace.kept].sort(), [one.key, three.key].sort());

    clock += 120_000;
    const swept = store.gc({});
    assert.deepEqual([...swept.removed].sort(), [one.key, three.key].sort());
    assert.deepEqual(store.list(), []);
  } finally {
    forceRemove(root);
  }
});

test('resolver exposes only existing path entries and declared variables', () => {
  const root = freshRoot();
  try {
    const { scriptsDir, declaration: npm } = nodeFixture(root);
    const store = createEnvironmentStore({ root, policy: { offline: true }, runner: nodeRunner() });
    const nodeResult = materialize(store, {
      skillDigest: 'skill-resolve-node', scriptsDir, declarations: [npm],
    });
    assert.equal(nodeResult.ok, true);
    const resolver = createEnvironmentResolver(store);
    const resolution = resolver.resolve(nodeResult.key as string);
    const runtimeNode = process.versions.node.split('.').slice(0, 2).join('.');
    assert.deepEqual(resolution, {
      key: nodeResult.key,
      root: nodeResult.root,
      layout: 'node_modules',
      manifestDigest: resolution?.manifestDigest,
      skillDigest: 'skill-resolve-node',
      pathEntries: [join(nodeResult.root as string, 'node', 'node_modules', '.bin')],
      vars: { PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' },
      runtimes: { node: runtimeNode, python: '3' },
    });
    assert.match(resolution?.manifestDigest as string, /^[0-9a-f]{64}$/);
    assert.equal(resolver.resolve('bad'), null);
    assert.equal(resolver.resolve('f'.repeat(64)), null);
    assert.equal(Object.isFrozen(resolution), true);
    assert.equal(Object.isFrozen(resolution?.pathEntries), true);
    assert.equal(Object.isFrozen(resolution?.vars), true);
    assert.equal(Object.isFrozen(resolution?.runtimes), true);
    assert.equal(createEnvironmentResolver(store).resolve(nodeResult.key as string)?.manifestDigest, resolution?.manifestDigest);

    const py = fixture(root, 'py-resolve', { 'requirements.txt': `localpkg==0.1.0 --hash=sha256:${hashes}\n` });
    const pip = declaration('pip', { manifests: ['scripts/requirements.txt'], lock: 'scripts/requirements.txt' });
    const pyStore = createEnvironmentStore({ root, policy: { offline: true }, runner: pythonRunner() });
    const pyResult = materialize(pyStore, {
      skillDigest: 'skill-resolve-py', scriptsDir: py.scriptsDir, declarations: [pip],
    });
    assert.equal(pyResult.ok, true);
    const pyResolution = createEnvironmentResolver(pyStore).resolve(pyResult.key as string);
    assert.deepEqual(pyResolution?.pathEntries, [join(pyResult.root as string, 'python', 'venv', 'bin')]);
    assert.deepEqual(pyResolution?.vars, {
      PYTHONNOUSERSITE: '1',
      PYTHONDONTWRITEBYTECODE: '1',
      VIRTUAL_ENV: join(pyResult.root as string, 'python', 'venv'),
    });

    assert.throws(() => createEnvironmentResolver(null as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
    assert.throws(() => createEnvironmentResolver({} as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
    assert.throws(() => createEnvironmentResolver({ readManifest: 1 } as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
  } finally {
    forceRemove(root);
  }
});

test('readManifest tolerates corrupted and foreign manifests', () => {
  const root = freshRoot();
  try {
    const store = createEnvironmentStore({ root });
    const key = 'a'.repeat(64);
    mkdirSync(join(root, key), { recursive: true });
    assert.equal(store.readManifest(key), null);
    writeFileSync(join(root, key, 'manifest.json'), '{');
    assert.equal(store.readManifest(key), null);
    writeFileSync(join(root, key, 'manifest.json'), JSON.stringify({ schema: 'operon.env.manifest/2', key }));
    assert.equal(store.readManifest(key), null);
    writeFileSync(join(root, key, 'manifest.json'), JSON.stringify({
      schema: 'operon.env.manifest/1', key, layout: 'venv', files: [], sbom: [],
    }));
    assert.equal(store.readManifest(key)?.key, key);
    assert.equal(store.verify(key).ok, true);

    const rejected: unknown[] = [
      { schema: 'operon.env.manifest/1', key, files: [], sbom: [] },
      { schema: 'operon.env.manifest/1', key, layout: 'venv', files: 'no', sbom: [] },
      { schema: 'operon.env.manifest/1', key, layout: 'venv', files: [], sbom: 'no' },
      { schema: 'operon.env.manifest/1', key, layout: 'venv', files: [null], sbom: [] },
      { schema: 'operon.env.manifest/1', key, layout: 'venv', files: [{ path: 5, sha256: 'x', bytes: 1 }], sbom: [] },
      { schema: 'operon.env.manifest/1', key, layout: 'venv', files: [{ path: '../escape', sha256: 'x', bytes: 1 }], sbom: [] },
      { schema: 'operon.env.manifest/1', key, layout: 'venv', files: [{ path: '/etc/passwd', sha256: 'x', bytes: 1 }], sbom: [] },
      { schema: 'operon.env.manifest/1', key, layout: 'venv', files: [{ path: '', sha256: 'x', bytes: 1 }], sbom: [] },
      { schema: 'operon.env.manifest/1', key, layout: 'bogus', files: [], sbom: [] },
    ];
    for (const manifest of rejected) {
      writeFileSync(join(root, key, 'manifest.json'), JSON.stringify(manifest));
      assert.equal(store.readManifest(key), null, JSON.stringify(manifest));
      assert.deepEqual(store.verify(key).failures, ['manifest.json is missing or unreadable']);
      assert.deepEqual(store.list(), []);
    }
  } finally {
    forceRemove(root);
  }
});

test('conda declarations probe a backend, record sub-environments and read conda-meta', () => {
  const root = freshRoot();
  const seen: RunnerCall[] = [];
  try {
    const { scriptsDir } = fixture(root, 'conda-skill', { 'environment.lock': '@EXPLICIT\n' });
    const store = createEnvironmentStore({
      root,
      policy: { offline: true },
      runner: condaRunner({
        seen,
        mixed: true,
        meta: {
          'a.json': JSON.stringify({ name: 'dup', version: '1.0' }),
          'b.json': JSON.stringify({ name: 'dup', version: '1.0', sha256: 'd'.repeat(64) }),
          'c.json': JSON.stringify({ name: 'dup', version: '2.0', md5: 'md5value' }),
          'incomplete.json': JSON.stringify({ name: 'missing-version' }),
          'notes.txt': 'ignored',
        },
      }),
      platform: { os: 'linux', arch: 'x64' },
      runtimes: { node: '22.13', python: '3.11' },
    });
    const conda = declaration('conda', { manifests: ['scripts/environment.lock'], lock: null });
    const result = materialize(store, { skillDigest: 'skill-conda', scriptsDir, declarations: [conda] });
    assert.equal(result.ok, true, result.problems.join('; '));
    assert.equal(result.layout, 'mixed');
    assert.deepEqual(seen.map((call) => call.command[0]), ['micromamba', 'micromamba']);
    assert.deepEqual(seen[0]?.command, ['micromamba', '--version']);
    assert.deepEqual(seen[1]?.cwd, join(root, '.tmp', `${result.key as string}-${process.pid}-0`, 'conda-work', '0'));
    const staging = join(seen[1]?.cwd as string, '..', '..');
    assert.deepEqual(seen[1]?.command, [
      'micromamba', 'create', '--prefix', join(staging, 'conda'), '--file',
      join(seen[1]?.cwd as string, 'environment.lock'), '--no-rc', '--no-env',
    ]);
    assert.equal(seen[1]?.env.MAMBA_ROOT_PREFIX, join(staging, 'conda', '.mamba-root'));
    assert.deepEqual(result.sbom.map((entry) => `${entry.name}@${entry.version}:${entry.digest}`), [
      `dup@1.0:${'d'.repeat(64)}`, 'dup@2.0:md5value',
    ]);
    const manifest = JSON.parse(readFileSync(join(result.root as string, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.adapterVersions, { conda: 'unknown' });
    assert.deepEqual(manifest.subEnvs, [
      { ecosystem: 'python', path: 'python/venv', manager: 'pip', version: '' },
      { ecosystem: 'conda', path: 'conda', manager: 'conda', version: '' },
    ]);
    const resolution = createEnvironmentResolver(store).resolve(result.key as string);
    assert.equal(resolution?.layout, 'mixed');
    assert.equal(resolution?.vars.CONDA_PREFIX, join(result.root as string, 'conda'));
    assert.equal(resolution?.vars.VIRTUAL_ENV, join(result.root as string, 'python', 'venv'));
    assert.deepEqual(resolution?.pathEntries, [join(result.root as string, 'conda', 'bin')]);
  } finally {
    forceRemove(root);
  }
});

test('an explicit mamba policy selects the mamba adapter without probing', () => {
  const root = freshRoot();
  const seen: RunnerCall[] = [];
  try {
    const { scriptsDir } = fixture(root, 'mamba-skill', { 'environment.lock': '@EXPLICIT\n' });
    const store = createEnvironmentStore({
      root,
      policy: { offline: true, conda: { backend: 'mamba' } },
      runner: condaRunner({ seen, probes: [] }),
    });
    const conda = declaration('conda', { manifests: ['scripts/environment.lock'], lock: null });
    const result = materialize(store, { skillDigest: 'skill-mamba', scriptsDir, declarations: [conda] });
    assert.equal(result.ok, true, result.problems.join('; '));
    assert.equal(result.layout, 'conda');
    assert.deepEqual(seen.map((call) => call.command[0]), ['mamba']);
    const staging = join(seen[0]?.cwd as string, '..', '..');
    assert.deepEqual(seen[0]?.command, [
      'mamba', 'create', '--prefix', join(staging, 'conda'), '--file',
      join(seen[0]?.cwd as string, 'environment.lock'), '-y',
    ]);
    assert.deepEqual(result.sbom.map((entry) => entry.name), ['numpy']);
    const manifest = JSON.parse(readFileSync(join(result.root as string, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.adapterVersions, { mamba: 'unknown' });
    assert.deepEqual(manifest.subEnvs, [{ ecosystem: 'conda', path: 'conda', manager: 'mamba', version: '' }]);
  } finally {
    forceRemove(root);
  }
});

test('an auto conda policy falls back to conda when no probe binary answers', () => {
  const root = freshRoot();
  const seen: RunnerCall[] = [];
  try {
    const { scriptsDir } = fixture(root, 'conda-fallback', { 'environment.lock': '@EXPLICIT\n' });
    const store = createEnvironmentStore({
      root,
      policy: { offline: true, conda: { backend: 'auto' } },
      runner: condaRunner({ seen, probes: [] }),
    });
    const conda = declaration('conda', { manifests: ['scripts/environment.lock'], lock: null });
    const result = materialize(store, { skillDigest: 'skill-conda-fallback', scriptsDir, declarations: [conda] });
    assert.equal(result.ok, true, result.problems.join('; '));
    assert.equal(result.layout, 'conda');
    assert.deepEqual(seen.map((call) => call.command[0]), ['micromamba', 'mamba', 'conda', 'conda']);
    const staging = join(seen[3]?.cwd as string, '..', '..');
    assert.deepEqual(seen[3]?.command, [
      'conda', 'create', '--prefix', join(staging, 'conda'), '--file',
      join(seen[3]?.cwd as string, 'environment.lock'), '--no-default-packages', '-y', '--offline',
    ]);
  } finally {
    forceRemove(root);
  }
});

test('pipx declarations install apps into a pipx home layout', () => {
  const root = freshRoot();
  const seen: RunnerCall[] = [];
  try {
    const apps = [{ name: 'ruff', version: '0.6.1' }];
    const { scriptsDir } = fixture(root, 'pipx-skill', {
      'pipx.json': JSON.stringify({ schema: 'operon.pipx/1', apps }),
    });
    const runner: EnvironmentRunner = (command, options) => {
      seen.push({ command, cwd: options.cwd, env: options.env });
      const staging = join(options.cwd, '..', '..');
      mkdirSync(join(staging, 'pipx', 'home', 'venvs', 'ruff', 'lib', 'python3.11', 'site-packages', 'ruff-0.6.1.dist-info'), { recursive: true });
      mkdirSync(join(staging, 'pipx', 'bin'), { recursive: true });
      return { exitCode: 0, stdout: '', stderr: '', ok: true };
    };
    const store = createEnvironmentStore({ root, policy: { offline: true }, runner });
    const pipx = declaration('pipx', { manifests: ['scripts/pipx.json'], apps, lock: null });
    const result = materialize(store, { skillDigest: 'skill-pipx', scriptsDir, declarations: [pipx] });
    assert.equal(result.ok, true, result.problems.join('; '));
    assert.equal(result.layout, 'pipx');
    assert.deepEqual(seen.map((call) => call.command[0]), ['pipx']);
    assert.equal(seen[0]?.cwd, join(root, '.tmp', `${result.key as string}-${process.pid}-0`, 'pipx', 'work'));
    assert.deepEqual(result.sbom.map((entry) => `${entry.name}@${entry.version}`), ['ruff@0.6.1']);
    const manifest = JSON.parse(readFileSync(join(result.root as string, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.subEnvs, [{ ecosystem: 'python', path: 'pipx/home', manager: 'pipx', version: '' }]);
    const resolution = createEnvironmentResolver(store).resolve(result.key as string);
    assert.deepEqual(resolution?.pathEntries, [join(result.root as string, 'pipx', 'bin')]);
  } finally {
    forceRemove(root);
  }
});

test('uv inline dependencies are materialized into a venv without a lock file', () => {
  const root = freshRoot();
  const seen: RunnerCall[] = [];
  const requirements: string[] = [];
  try {
    const { scriptsDir } = fixture(root, 'uv-skill', {
      'tool.py': '# /// script\n# dependencies = ["rich==13.7.0"]\n# ///\nprint(1)\n',
    });
    const base = pythonRunner();
    const runner: EnvironmentRunner = (command, options) => {
      seen.push({ command, cwd: options.cwd, env: options.env });
      if (command[0] === 'uv') requirements.push(readFileSync(join(options.cwd, 'requirements.txt'), 'utf8'));
      return base(command, options);
    };
    const store = createEnvironmentStore({ root, policy: { offline: true }, runner });
    const uv = declaration('uv', { manifests: ['scripts/tool.py'], lock: null, scripts: ['scripts/tool.py'] });
    const result = materialize(store, {
      skillDigest: 'skill-uv-inline',
      scriptsDir,
      declarations: [uv],
      pep723: [{ script: 'tool.py', dependencies: ['rich==13.7.0'] }],
    });
    assert.equal(result.ok, true, result.problems.join('; '));
    assert.equal(result.layout, 'venv');
    assert.deepEqual(seen.map((call) => call.command[0]), ['python3', 'uv']);
    const staging = join(seen[1]?.cwd as string, '..', '..');
    assert.deepEqual(seen[1]?.command, [
      'uv', 'pip', 'install', '--python', join(staging, 'python', 'venv', 'bin', 'python'),
      '--only-binary=:all:', '--offline', '-r', join(seen[1]?.cwd as string, 'requirements.txt'),
    ]);
    assert.equal(requirements[0], 'rich==13.7.0\n');
    assert.deepEqual(result.sbom, []);
    const manifest = JSON.parse(readFileSync(join(result.root as string, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.subEnvs, [{ ecosystem: 'python', path: 'python/venv', manager: 'uv', version: '' }]);
  } finally {
    forceRemove(root);
  }
});

test('declarations without the scripts/ prefix and absent lock files resolve', () => {
  const root = freshRoot();
  try {
    const { scriptsDir } = fixture(root, 'noprefix', {
      'package.json': '{"name":"fixture","version":"1.0.0"}',
      'package-lock.json': NPM_LOCK,
    });
    const lockless = fixture(root, 'lockless', {
      'package.json': '{"name":"fixture","version":"1.0.0"}',
    });
    const store = createEnvironmentStore({ root, policy: { offline: true }, runner: nodeRunner() });
    const plain = materialize(store, {
      skillDigest: 'skill-noprefix',
      scriptsDir,
      declarations: [declaration('npm', {
        manifests: ['package.json', 'package-lock.json'], lock: 'package-lock.json',
      })],
    });
    assert.equal(plain.ok, true, plain.problems.join('; '));
    assert.equal(plain.layout, 'node_modules');

    const absentLock = materialize(store, {
      skillDigest: 'skill-absent-lock',
      scriptsDir: lockless.scriptsDir,
      declarations: [declaration('npm', { manifests: ['scripts/package.json'], lock: 'scripts/package-lock.json' })],
    });
    assert.equal(absentLock.ok, true, absentLock.problems.join('; '));
    assert.equal(absentLock.layout, 'node_modules');
    assert.notEqual(absentLock.key, plain.key);
  } finally {
    forceRemove(root);
  }
});

test('pip and uv declarations share a work directory and keep one requirements file', () => {
  const root = freshRoot();
  const seen: RunnerCall[] = [];
  try {
    const { scriptsDir } = fixture(root, 'py-mixed', {
      'requirements.txt': `localpkg==0.1.0 --hash=sha256:${hashes}\n`,
      'tool.py': 'print(1)\n',
    });
    const store = createEnvironmentStore({
      root,
      policy: { offline: true },
      runner: pythonRunner({ seen }),
    });
    const pip = declaration('pip', { manifests: ['scripts/requirements.txt'], lock: 'scripts/requirements.txt' });
    const uv = declaration('uv', { manifests: ['scripts/tool.py'], lock: null, scripts: ['scripts/tool.py'] });
    const uvEmpty = declaration('uv', { manifests: [], lock: null, scripts: [] });
    const result = materialize(store, {
      skillDigest: 'skill-py-mixed', scriptsDir, declarations: [pip, uv, uvEmpty],
    });
    assert.equal(result.ok, true, result.problems.join('; '));
    assert.equal(result.layout, 'venv');
    assert.deepEqual(result.steps.map((step) => step.adapter), ['pip', 'pip', 'uv', 'uv', 'uv', 'uv']);
    assert.deepEqual(result.sbom.map((entry) => `${entry.name}@${entry.version}`), ['localpkg@0.1.0']);
    assert.ok(seen.some((call) => call.command[0] === 'uv'));
    const manifest = JSON.parse(readFileSync(join(result.root as string, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.subEnvs, [{ ecosystem: 'python', path: 'python/venv', manager: 'pip', version: '' }]);
  } finally {
    forceRemove(root);
  }
});

test('materialize rejects malformed inputs before touching the store', () => {
  const root = freshRoot();
  try {
    const store = createEnvironmentStore({ root });
    const invalid: unknown[] = [
      null,
      { skillDigest: '', scriptsDir: root, declarations: [] },
      { skillDigest: 'skill-a', scriptsDir: 5, declarations: [] },
      { skillDigest: 'skill-a', scriptsDir: root, declarations: 'none' },
    ];
    for (const input of invalid) {
      assert.throws(() => store.materialize(input as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID), JSON.stringify(input));
    }
    assert.deepEqual(store.list(), []);
  } finally {
    forceRemove(root);
  }
});

test('a throwing adapter is mapped to E_NODE_PACKAGE_RESOLVE and cleans staging', () => {
  const root = freshRoot();
  try {
    const { scriptsDir, declaration: npm } = nodeFixture(root);
    const store = createEnvironmentStore({
      root,
      policy: { offline: true },
      runner: () => { throw new Error('adapter exploded'); },
    });
    const result = materialize(store, { skillDigest: 'skill-throw', scriptsDir, declarations: [npm] });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'E_NODE_PACKAGE_RESOLVE');
    assert.deepEqual(result.problems, ['adapter exploded']);
    assert.equal(result.root, null);
    assert.match(result.key as string, /^[0-9a-f]{64}$/);
    assert.deepEqual(envEntries(root), []);
    assert.deepEqual(readdirSync(join(root, '.tmp')), []);
  } finally {
    forceRemove(root);
  }
});

test('a tampered cached environment is refused instead of reused', () => {
  const root = freshRoot();
  try {
    const { scriptsDir, declaration: npm } = nodeFixture(root);
    const store = createEnvironmentStore({ root, policy: { offline: true }, runner: nodeRunner() });
    const first = materialize(store, { skillDigest: 'skill-tamper', scriptsDir, declarations: [npm] });
    assert.equal(first.ok, true);
    const target = join(first.root as string, 'node', 'node_modules', 'left-pad', 'package.json');
    chmodSync(join(first.root as string, 'node'), 0o755);
    chmodSync(join(first.root as string, 'node', 'node_modules'), 0o755);
    chmodSync(join(first.root as string, 'node', 'node_modules', 'left-pad'), 0o755);
    chmodSync(target, 0o644);
    writeFileSync(target, '{"name":"left-pad","version":"9.9.9"}');
    const again = materialize(store, { skillDigest: 'skill-tamper', scriptsDir, declarations: [npm] });
    assert.equal(again.ok, false);
    assert.equal(again.code, 'E_NODE_ENV_TAMPERED');
    assert.equal(again.key, first.key);
    assert.equal(again.root, null);
    assert.ok(again.problems.some((line) => line.includes('node/node_modules/left-pad/package.json')));
  } finally {
    forceRemove(root);
  }
});

test('a manifest.json planted in staging is excluded from the recorded file set', () => {
  const root = freshRoot();
  try {
    const { scriptsDir, declaration: npm } = nodeFixture(root);
    const runner: EnvironmentRunner = (_command, options) => {
      const staging = join(options.cwd, '..');
      writeFileSync(join(staging, 'manifest.json'), '{"injected":true}\n');
      // An undeclared conda tree still surfaces as a sub-environment with the default manager.
      mkdirSync(join(staging, 'conda', 'conda-meta'), { recursive: true });
      mkdirSync(join(options.cwd, 'node_modules', 'left-pad'), { recursive: true });
      writeFileSync(join(options.cwd, 'node_modules', 'left-pad', 'package.json'), JSON.stringify({ name: 'left-pad', version: '1.3.0' }));
      return { exitCode: 0, stdout: '', stderr: '', ok: true };
    };
    const store = createEnvironmentStore({ root, policy: { offline: true }, runner });
    const result = materialize(store, { skillDigest: 'skill-polluted', scriptsDir, declarations: [npm] });
    assert.equal(result.ok, true, result.problems.join('; '));
    const manifest = JSON.parse(readFileSync(join(result.root as string, 'manifest.json'), 'utf8'));
    assert.equal(manifest.injected, undefined);
    assert.equal(manifest.files.some((file: { path: string }) => file.path === 'manifest.json'), false);
    assert.deepEqual(manifest.subEnvs, [
      { ecosystem: 'node', path: 'node/node_modules', manager: 'npm', version: '' },
      { ecosystem: 'conda', path: 'conda', manager: 'conda', version: '' },
    ]);
    assert.equal(manifest.layout, 'mixed');
  } finally {
    forceRemove(root);
  }
});

test('quiet failures stay compact and symlinked staging trees are cleaned up', () => {
  const root = freshRoot();
  try {
    const { scriptsDir, declaration: npm } = nodeFixture(root);
    const runner: EnvironmentRunner = (_command, options) => {
      mkdirSync(join(options.cwd, 'node_modules'), { recursive: true });
      symlinkSync('/definitely/absent', join(options.cwd, 'node_modules', 'link'));
      return { exitCode: 1, stdout: '', stderr: '', ok: false };
    };
    const store = createEnvironmentStore({ root, policy: { offline: true }, runner });
    const result = materialize(store, { skillDigest: 'skill-quiet', scriptsDir, declarations: [npm] });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'E_NODE_PACKAGE_RESOLVE');
    assert.deepEqual(result.problems, ['npm: exit 1']);
    assert.deepEqual(envEntries(root), []);
    assert.deepEqual(readdirSync(join(root, '.tmp')), []);
  } finally {
    forceRemove(root);
  }
});

test('cleanup tolerates a lock path replaced while materializing', () => {
  const root = freshRoot();
  try {
    const { scriptsDir, declaration: npm } = nodeFixture(root);
    const runner: EnvironmentRunner = (_command, options) => {
      const staging = join(options.cwd, '..');
      const envRoot = join(staging, '..', '..');
      const lockPath = join(envRoot, `${basename(staging).slice(0, 64)}.lock`);
      unlinkSync(lockPath);
      mkdirSync(lockPath);
      mkdirSync(join(options.cwd, 'node_modules', 'left-pad'), { recursive: true });
      writeFileSync(join(options.cwd, 'node_modules', 'left-pad', 'package.json'), JSON.stringify({ name: 'left-pad', version: '1.3.0' }));
      return { exitCode: 0, stdout: '', stderr: '', ok: true };
    };
    const store = createEnvironmentStore({ root, policy: { offline: true }, runner });
    const result = materialize(store, { skillDigest: 'skill-lock-dir', scriptsDir, declarations: [npm] });
    assert.equal(result.ok, true, result.problems.join('; '));
    assert.equal(existsSync(join(root, `${result.key as string}.lock`)), true);
  } finally {
    forceRemove(root);
  }
});

test('the base environment falls back to a default PATH when none is provided', () => {
  const root = freshRoot();
  const savedPath = process.env.PATH;
  const seen: RunnerCall[] = [];
  try {
    delete process.env.PATH;
    const { scriptsDir, declaration: npm } = nodeFixture(root);
    const store = createEnvironmentStore({ root, policy: { offline: true }, runner: nodeRunner([['left-pad', '1.3.0']], seen) });
    const result = materialize(store, { skillDigest: 'skill-path', scriptsDir, declarations: [npm] });
    assert.equal(result.ok, true, result.problems.join('; '));
    assert.equal(seen[0]?.env.PATH, '/usr/local/bin:/usr/bin:/bin');
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    forceRemove(root);
  }
});

test('list returns an empty summary for a root that does not exist yet', () => {
  const base = freshRoot();
  try {
    const store = createEnvironmentStore({ root: join(base, 'not-created') });
    assert.deepEqual(store.list(), []);
  } finally {
    forceRemove(base);
  }
});

test('verify reports a manifest whose recorded key disagrees with its directory', () => {
  const root = freshRoot();
  try {
    const key = 'a'.repeat(64);
    mkdirSync(join(root, key), { recursive: true });
    writeFileSync(join(root, key, 'manifest.json'), JSON.stringify({
      schema: 'operon.env.manifest/1', key: 'b'.repeat(64), layout: 'venv', files: [], sbom: [],
    }));
    const store = createEnvironmentStore({ root });
    assert.deepEqual(store.verify(key), {
      ok: false, key, failures: [`manifest key does not match ${key}`],
    });
  } finally {
    forceRemove(root);
  }
});

test('the default runner executes planned argv and maps exits, missing binaries and timeouts', () => {
  const root = freshRoot();
  try {
    const { scriptsDir, declaration: npm } = nodeFixture(root);
    const installScript = "const fs=require('node:fs');fs.mkdirSync('node_modules/left-pad',{recursive:true});fs.writeFileSync('node_modules/left-pad/package.json',JSON.stringify({name:'left-pad',version:'1.3.0'}));";
    const adaptersFor = (command: readonly string[]) => createPackageAdapters({
      npm: {
        id: 'npm',
        ecosystem: 'node',
        plan: () => [{ adapter: 'npm', label: 'install', command, env: {} }],
      },
    });
    const makeStore = (command: readonly string[], timeoutMs = 10_000): EnvironmentStore =>
      createEnvironmentStore({ root, policy: { offline: true, timeoutMs }, adapters: adaptersFor(command) });

    const ok = materialize(makeStore([process.execPath, '-e', installScript]), {
      skillDigest: 'skill-default-ok', scriptsDir, declarations: [npm],
    });
    assert.equal(ok.ok, true, ok.problems.join('; '));
    assert.equal(ok.steps[0]?.exitCode, 0);

    const failed = materialize(makeStore([process.execPath, '-e', 'process.stderr.write("boom");process.exit(3)']), {
      skillDigest: 'skill-default-fail', scriptsDir, declarations: [npm],
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'E_NODE_PACKAGE_RESOLVE');
    assert.deepEqual(failed.problems, ['npm: exit 3', 'boom']);

    const missing = materialize(makeStore([join(root, 'does-not-exist')]), {
      skillDigest: 'skill-default-missing', scriptsDir, declarations: [npm],
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'E_NODE_PACKAGE_MANAGER_MISSING');
    assert.match(missing.problems[0] as string, /exit 127/);

    const slow = materialize(makeStore([process.execPath, '-e', 'setTimeout(() => {}, 5000)'], 20), {
      skillDigest: 'skill-default-slow', scriptsDir, declarations: [npm],
    });
    assert.equal(slow.ok, false);
    assert.equal(slow.code, 'E_NODE_PACKAGE_RESOLVE');
    assert.equal(slow.steps[0]?.exitCode, 124);
  } finally {
    forceRemove(root);
  }
});

test('a non-root process can publish a read-only environment out of its staging directory', (t) => {
  const root = freshRoot();
  try {
    const { scriptsDir, declaration: npm } = nodeFixture(root);
    if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
      // A CI runner is already unprivileged, so the kernel enforces the bits here.
      const store = createEnvironmentStore({ root, runner: nodeRunner() });
      const result = materialize(store, { skillDigest: 'skill-unprivileged', scriptsDir, declarations: [npm] });
      assert.equal(result.ok, true);
      return;
    }
    // Root bypasses permission bits, which hides the real rule: POSIX rename(2)
    // needs write permission on the directory being moved, so a staging tree
    // made read-only before the rename fails for every ordinary user. Run the
    // publish in a child that drops to an unprivileged uid.
    const nodeBin = [process.execPath, '/usr/bin/node', '/usr/local/bin/node', '/bin/node']
      .find((candidate) => existsSync(candidate)
        && spawnSync(candidate, ['-e', 'process.exit(0)'], { uid: 65534, gid: 65534 }).status === 0);
    if (nodeBin === undefined) {
      t.skip('no world-executable node binary is available to drop privileges');
      return;
    }
    chmodSync(root, 0o777);
    const entry = pathToFileURL(join(process.cwd(), 'packages', 'node', 'dist', 'env-store.js')).href;
    const script = `
      import { mkdirSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const { createEnvironmentStore } = await import(${JSON.stringify(entry)});
      const store = createEnvironmentStore({
        root: ${JSON.stringify(root)},
        runner: (command, options) => {
          mkdirSync(join(options.cwd, 'node_modules', 'left-pad'), { recursive: true });
          writeFileSync(join(options.cwd, 'node_modules', 'left-pad', 'package.json'), JSON.stringify({ name: 'left-pad', version: '1.3.0' }));
          mkdirSync(join(options.cwd, 'node_modules', '.bin'), { recursive: true });
          return { exitCode: 0, stdout: '', stderr: '', ok: true };
        },
      });
      const result = store.materialize({
        skillDigest: 'skill-unprivileged',
        scriptsDir: ${JSON.stringify(scriptsDir)},
        declarations: [${JSON.stringify(npm)}],
      });
      console.log(JSON.stringify({ ok: result.ok, code: result.code, problems: result.problems }));
    `;
    const child = spawnSync(nodeBin, ['--input-type=module', '-e', script], {
      cwd: root, uid: 65534, gid: 65534, encoding: 'utf8',
    });
    assert.equal(child.status, 0, child.stderr);
    const verdict = JSON.parse(child.stdout.trim()) as { ok: boolean; code: string | null; problems: string[] };
    assert.deepEqual(verdict.problems, []);
    assert.equal(verdict.ok, true);
  } finally {
    forceRemove(root);
  }
});
