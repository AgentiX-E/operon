import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizePackagePolicy } from '@agentix-e/operon-specs';
import type { PackageAdapterId, PackageDeclaration, PackagePolicy } from '@agentix-e/operon-specs';
import {
  createPackageAdapters, sbomFromEnvironment, verifyLockSet,
} from '../dist/index.js';
import type { PackageInstallStep, PackageSbomEntry } from '../dist/index.js';
import { NodeError, NODE_ERRORS } from '../dist/errors.js';

const codeIs = (code: string) => (error: unknown): boolean => error instanceof NodeError && error.code === code;
const policy = (overrides: Record<string, unknown> = {}): PackagePolicy =>
  normalizePackagePolicy(overrides as never) as PackagePolicy;
const declaration = (source: PackageAdapterId, extra: Record<string, unknown> = {}): PackageDeclaration => {
  const ecosystem = source === 'npm' || source === 'pnpm' || source === 'yarn' || source === 'bun'
    ? 'node' : source === 'conda' || source === 'mamba' ? 'conda' : 'python';
  return {
    source, ecosystem, manifests: [], lock: null, scripts: [], apps: [], flavor: null, prefix: null, ...extra,
  } as PackageDeclaration;
};
const planOf = (
  adapter: PackageAdapterId,
  overrides: Record<string, unknown> = {},
): readonly PackageInstallStep[] => {
  const adapters = createPackageAdapters();
  const declarationValue = (overrides.declaration ?? declaration(adapter)) as PackageDeclaration;
  return adapters.plan({
    declaration: declarationValue,
    policy: (overrides.policy ?? policy()) as PackagePolicy,
    envRoot: (overrides.envRoot ?? '/env') as string,
    workDir: (overrides.workDir ?? '/work') as string,
    lock: (overrides.lock ?? null) as never,
    ...(overrides.condaBackend === undefined ? {} : { condaBackend: overrides.condaBackend as 'micromamba' }),
  });
};
const lockWith = (digest: string | null) => ({
  ok: true,
  packages: [{ name: 'localpkg', version: '0.1.0', digest }],
  problems: [],
});
const temp = (): string => mkdtempSync(join(tmpdir(), 'operon-adapters-'));

test('adapter registry exposes the twelve closed adapters and their ecosystems', () => {
  const adapters = createPackageAdapters();
  assert.deepEqual([...adapters.ids].sort(), [
    'bun', 'conda', 'mamba', 'npm', 'pdm', 'pip', 'pipenv', 'pipx', 'pnpm', 'poetry', 'uv', 'yarn',
  ]);
  assert.equal(adapters.get('npm').ecosystem, 'node');
  assert.equal(adapters.get('bun').ecosystem, 'node');
  assert.equal(adapters.get('uv').ecosystem, 'python');
  assert.equal(adapters.get('pipx').ecosystem, 'python');
  assert.equal(adapters.get('conda').ecosystem, 'conda');
  assert.equal(adapters.get('mamba').ecosystem, 'conda');
  assert.throws(() => adapters.get('cargo' as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
});

test('adapter overrides are validated instead of merged blindly', () => {
  const adapters = createPackageAdapters();
  const custom = {
    id: 'npm' as const,
    ecosystem: 'node' as const,
    plan: () => [],
  };
  const replaced = createPackageAdapters({ npm: custom });
  assert.notEqual(replaced.get('npm').plan, adapters.get('npm').plan);
  assert.throws(() => createPackageAdapters(null as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
  assert.throws(() => createPackageAdapters([] as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
  assert.throws(() => createPackageAdapters({ cargo: custom } as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
  assert.throws(() => createPackageAdapters({ npm: null } as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
  assert.throws(() => createPackageAdapters({ npm: { id: 'yarn', ecosystem: 'node', plan: () => [] } } as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
  assert.throws(() => createPackageAdapters({ npm: { id: 'npm', ecosystem: 'node', plan: 'x' } } as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
  assert.throws(() => adapters.plan(null as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
  assert.throws(() => adapters.plan({ declaration: null } as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
});

test('npm adapter never runs scripts unless allowed and pins the lock', () => {
  const strict = planOf('npm');
  assert.equal(strict.length, 1);
  assert.deepEqual(strict[0]?.command, ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund']);
  assert.equal(strict[0]?.adapter, 'npm');
  assert.equal(strict[0]?.label, 'install');
  assert.deepEqual(strict[0]?.env, { npm_config_update_notifier: 'false', npm_config_fund: 'false' });

  const allowed = planOf('npm', { policy: policy({ allowScripts: true, offline: true }) });
  assert.deepEqual(allowed[0]?.command, ['npm', 'ci', '--no-audit', '--no-fund', '--offline']);
});

test('pnpm adapter freezes the lockfile into a hoisted store inside the environment', () => {
  const strict = planOf('pnpm');
  assert.deepEqual(strict[0]?.command, [
    'pnpm', 'install', '--frozen-lockfile', '--ignore-scripts',
    '--config.node-linker=hoisted', '--store-dir', '/env/node/.pnpm-store',
  ]);
  assert.deepEqual(strict[0]?.env, { CI: 'true' });

  const relaxed = planOf('pnpm', { policy: policy({ allowScripts: true, offline: true }) });
  assert.deepEqual(relaxed[0]?.command, [
    'pnpm', 'install', '--frozen-lockfile',
    '--config.node-linker=hoisted', '--store-dir', '/env/node/.pnpm-store', '--offline',
  ]);
});

test('yarn adapter distinguishes classic and berry lockfile semantics', () => {
  const v1 = planOf('yarn', { declaration: declaration('yarn', { flavor: 'v1' }) });
  assert.deepEqual(v1[0]?.command, [
    'yarn', 'install', '--frozen-lockfile', '--ignore-scripts',
    '--modules-folder', '/env/node/node_modules', '--cache-folder', '/env/node/.yarn-cache',
  ]);
  assert.deepEqual(v1[0]?.env, {});

  const v1Offline = planOf('yarn', {
    declaration: declaration('yarn', { flavor: 'v1' }),
    policy: policy({ allowScripts: true, offline: true }),
  });
  assert.deepEqual(v1Offline[0]?.command, [
    'yarn', 'install', '--frozen-lockfile',
    '--modules-folder', '/env/node/node_modules', '--cache-folder', '/env/node/.yarn-cache', '--offline',
  ]);

  const berry = planOf('yarn', { declaration: declaration('yarn', { flavor: 'berry' }) });
  assert.deepEqual(berry[0]?.command, ['yarn', 'install', '--immutable']);
  assert.deepEqual(berry[0]?.env, {
    YARN_ENABLE_SCRIPTS: 'false',
    YARN_ENABLE_GLOBAL_CACHE: 'false',
    YARN_CACHE_FOLDER: '/env/node/.yarn-cache',
  });

  const berryScripts = planOf('yarn', {
    declaration: declaration('yarn', { flavor: 'berry' }),
    policy: policy({ allowScripts: true }),
  });
  assert.equal(berryScripts[0]?.env.YARN_ENABLE_SCRIPTS, 'true');
});

test('bun adapter installs from the frozen lock into an isolated cache', () => {
  const strict = planOf('bun');
  assert.deepEqual(strict[0]?.command, ['bun', 'install', '--frozen-lockfile', '--ignore-scripts', '--no-progress']);
  assert.deepEqual(strict[0]?.env, { BUN_INSTALL_CACHE_DIR: '/env/node/.bun-cache' });
  const relaxed = planOf('bun', { policy: policy({ allowScripts: true }) });
  assert.deepEqual(relaxed[0]?.command, ['bun', 'install', '--frozen-lockfile', '--no-progress']);
});

test('pip adapter creates a venv, installs binary-only with hashes and writes a report', () => {
  const strict = planOf('pip');
  assert.equal(strict.length, 2);
  assert.deepEqual(strict[0], {
    adapter: 'pip', label: 'venv', command: ['python3', '-m', 'venv', '/env/python/venv'],
    env: { PYTHONNOUSERSITE: '1' },
  });
  assert.deepEqual(strict[1], {
    adapter: 'pip',
    label: 'install',
    command: [
      '/env/python/venv/bin/python', '-m', 'pip', 'install',
      '--disable-pip-version-check', '--no-input', '--only-binary=:all:',
      '--report', '/env/python/pip-report.json', '-r', '/work/requirements.txt',
    ],
    env: { PYTHONNOUSERSITE: '1' },
  });

  const hashed = planOf('pip', { lock: lockWith('a'.repeat(64)) });
  assert.ok(hashed[1]?.command.includes('--require-hashes'));

  const never = planOf('pip', { lock: lockWith('a'.repeat(64)), policy: policy({ requireHashes: 'never' }) });
  assert.equal(never[1]?.command.includes('--require-hashes'), false);

  const sdist = planOf('pip', { policy: policy({ allowSdist: true }) });
  assert.equal(sdist[1]?.command.includes('--only-binary=:all:'), false);
});

test('pip adapter wires offline wheelhouses and conda prefixes', () => {
  const offline = planOf('pip', { policy: policy({ offline: true, wheelhouse: '/wheels' }) });
  const command = offline[1]?.command as readonly string[];
  const noIndex = command.indexOf('--no-index');
  assert.ok(noIndex > 0);
  assert.deepEqual(command.slice(noIndex, noIndex + 3), ['--no-index', '--find-links', '/wheels']);
  assert.ok(command.indexOf('--report') > noIndex);

  const defaultWheelhouse = planOf('pip', { policy: policy({ offline: true }) });
  assert.deepEqual(
    (defaultWheelhouse[1]?.command as readonly string[]).slice(-6, -4),
    ['--find-links', '/env'],
  );

  const condaPrefix = planOf('pip', { declaration: declaration('pip', { prefix: 'conda' }) });
  assert.equal(condaPrefix.length, 1);
  assert.equal(condaPrefix[0]?.command[0], '/env/conda/bin/python');
  assert.deepEqual(condaPrefix[0]?.command.slice(0, 3), ['/env/conda/bin/python', '-m', 'pip']);
});

test('uv adapter never uses uv run and keeps inline dependencies in the venv', () => {
  const inline = planOf('uv', {
    declaration: declaration('uv', { scripts: ['scripts/tool.py'] }),
  });
  assert.equal(inline.length, 2);
  assert.deepEqual(inline[0]?.command, ['python3', '-m', 'venv', '/env/python/venv']);
  assert.deepEqual(inline[1]?.command, [
    'uv', 'pip', 'install', '--python', '/env/python/venv/bin/python', '--only-binary=:all:',
    '-r', '/work/requirements.txt',
  ]);
  assert.equal(inline[1]?.env.UV_CACHE_DIR, '/env/.cache/uv');
  assert.equal(inline.flatMap((step) => [...step.command]).includes('run'), false);

  const inlineOffline = planOf('uv', {
    declaration: declaration('uv', { scripts: ['scripts/tool.py'] }),
    policy: policy({ allowSdist: true, offline: true }),
  });
  assert.deepEqual(inlineOffline[1]?.command, [
    'uv', 'pip', 'install', '--python', '/env/python/venv/bin/python', '--offline',
    '-r', '/work/requirements.txt',
  ]);

  const project = planOf('uv', {
    declaration: declaration('uv', { lock: 'scripts/uv.lock', manifests: ['scripts/pyproject.toml', 'scripts/uv.lock'] }),
  });
  assert.deepEqual(project[0]?.command, ['uv', 'sync', '--frozen', '--no-install-project']);
  assert.deepEqual(project[0]?.env, {
    UV_PROJECT_ENVIRONMENT: '/env/python/venv',
    UV_CACHE_DIR: '/env/.cache/uv',
    PYTHONNOUSERSITE: '1',
  });

  const projectOffline = planOf('uv', {
    declaration: declaration('uv', { lock: 'scripts/uv.lock', manifests: ['scripts/pyproject.toml', 'scripts/uv.lock'] }),
    policy: policy({ offline: true }),
  });
  assert.deepEqual(projectOffline[0]?.command, ['uv', 'sync', '--frozen', '--no-install-project', '--offline']);
});

test('poetry adapter keeps the virtualenv and cache inside the environment', () => {
  const strict = planOf('poetry', { declaration: declaration('poetry', { lock: 'scripts/poetry.lock' }) });
  assert.deepEqual(strict[0]?.command, ['poetry', 'install', '--no-root', '--no-interaction', '--only', 'main']);
  assert.deepEqual(strict[0]?.env, {
    POETRY_VIRTUALENVS_PATH: '/env/python/venvs',
    POETRY_VIRTUALENVS_IN_PROJECT: 'false',
  });
  const offline = planOf('poetry', { policy: policy({ offline: true }) });
  assert.deepEqual(offline[0]?.command, [
    'poetry', 'install', '--no-root', '--no-interaction', '--only', 'main', '--no-cache',
  ]);
});

test('pipenv and pdm redirect every user-level cache into the environment', () => {
  const pipenv = planOf('pipenv', { declaration: declaration('pipenv', { lock: 'scripts/Pipfile.lock' }) });
  assert.deepEqual(pipenv[0]?.command, ['pipenv', 'sync']);
  assert.deepEqual(pipenv[0]?.env, {
    WORKON_HOME: '/env/python/pipenv-venvs',
    PIPENV_NOSPIN: '1',
    PIPENV_IGNORE_VIRTUALENVS: '1',
  });

  const pdm = planOf('pdm', { declaration: declaration('pdm', { lock: 'scripts/pdm.lock' }) });
  assert.deepEqual(pdm[0]?.command, ['pdm', 'sync', '--prod', '--no-self']);
  assert.deepEqual(pdm[0]?.env, {
    XDG_DATA_HOME: '/env/python/.xdg-data',
    XDG_CACHE_HOME: '/env/python/.xdg-cache',
  });
});

test('pipx adapter plans one pinned install per declared application', () => {
  const apps = [{ name: 'ruff', version: '0.6.1' }, { name: 'httpie', version: '3.2.4' }];
  const steps = planOf('pipx', { declaration: declaration('pipx', { apps }) });
  assert.equal(steps.length, 2);
  assert.deepEqual(steps[0]?.command, [
    'pipx', 'install', 'ruff==0.6.1',
    '--pip-args=--only-binary=:all: --no-input --disable-pip-version-check',
  ]);
  assert.deepEqual(steps[1]?.command, [
    'pipx', 'install', 'httpie==3.2.4',
    '--pip-args=--only-binary=:all: --no-input --disable-pip-version-check',
  ]);
  assert.equal(steps[0]?.label, 'install ruff');
  assert.deepEqual(steps[0]?.env, {
    PIPX_HOME: '/env/pipx/home', PIPX_BIN_DIR: '/env/pipx/bin', PIPX_MAN_DIR: '/env/pipx/man',
  });

  const relaxed = planOf('pipx', {
    declaration: declaration('pipx', { apps: [apps[0]] }),
    policy: policy({ allowSdist: true, offline: true, wheelhouse: '/wheels' }),
  });
  assert.equal(
    relaxed[0]?.command[3],
    '--pip-args=--no-input --disable-pip-version-check --no-index --find-links /wheels',
  );
  const defaultWheelhouse = planOf('pipx', {
    declaration: declaration('pipx', { apps: [apps[0]] }),
    policy: policy({ offline: true }),
  });
  assert.equal(
    defaultWheelhouse[0]?.command[3],
    '--pip-args=--only-binary=:all: --no-input --disable-pip-version-check --no-index --find-links /env',
  );
  assert.deepEqual(planOf('pipx', { declaration: declaration('pipx', { apps: [] }) }), []);
});

test('conda adapters pick micromamba, mamba or conda commands with isolated roots', () => {
  const micromamba = planOf('conda', {
    declaration: declaration('conda', { lock: 'scripts/conda-lock.yml' }),
  });
  assert.deepEqual(micromamba[0]?.command, [
    'micromamba', 'create', '--prefix', '/env/conda', '--file', '/work/conda-lock.yml', '--no-rc', '--no-env',
  ]);
  assert.deepEqual(micromamba[0]?.env, { MAMBA_ROOT_PREFIX: '/env/conda/.mamba-root' });

  const mamba = planOf('mamba', {
    declaration: declaration('mamba', { lock: 'scripts/conda-lock.yml' }),
    condaBackend: 'mamba',
  });
  assert.deepEqual(mamba[0]?.command, [
    'mamba', 'create', '--prefix', '/env/conda', '--file', '/work/conda-lock.yml', '-y',
  ]);

  const conda = planOf('conda', {
    declaration: declaration('conda', { lock: 'scripts/environment.lock' }),
    condaBackend: 'conda',
    policy: policy({ offline: true }),
  });
  assert.deepEqual(conda[0]?.command, [
    'conda', 'create', '--prefix', '/env/conda', '--file', '/work/environment.lock',
    '--no-default-packages', '-y', '--offline',
  ]);
  assert.deepEqual(conda[0]?.env, {});

  const onlineConda = planOf('conda', {
    declaration: declaration('conda', { lock: 'scripts/environment.lock' }),
    condaBackend: 'conda',
  });
  assert.deepEqual(onlineConda[0]?.command, [
    'conda', 'create', '--prefix', '/env/conda', '--file', '/work/environment.lock',
    '--no-default-packages', '-y',
  ]);

  const fallbackLock = planOf('conda', { declaration: declaration('conda') });
  assert.deepEqual(fallbackLock[0]?.command.slice(4, 6), ['--file', '/work/environment.lock']);
});

test('planned argv never embeds shell syntax or credential variables', () => {
  const sources: PackageAdapterId[] = [
    'npm', 'pnpm', 'yarn', 'bun', 'pip', 'uv', 'poetry', 'pipenv', 'pdm', 'pipx', 'conda', 'mamba',
  ];
  for (const source of sources) {
    const steps = planOf(source, {
      declaration: declaration(source, {
        lock: source === 'pip' ? 'scripts/requirements.txt' : `scripts/${source}.lock`,
        apps: [{ name: 'ruff', version: '0.6.1' }],
        scripts: ['scripts/tool.py'],
      }),
    });
    for (const step of steps) {
      for (const token of step.command) {
        assert.equal(/[;&|`$<>]/.test(token), false, `${source}: ${token}`);
      }
      for (const key of Object.keys(step.env)) {
        assert.equal(/TOKEN|SECRET|PASSWORD|CREDENTIAL|KEY/i.test(key), false, `${source}: ${key}`);
      }
    }
  }
});

test('verifyLockSet reports missing, unexpected and version drift deterministically', () => {
  const lock = [
    { name: 'alpha', version: '1.0.0', digest: null },
    { name: 'beta', version: '2.0.0', digest: null },
  ];
  assert.deepEqual(verifyLockSet(lock, lock), { ok: true, code: null, drift: [] });

  const drift = verifyLockSet(lock, [
    { name: 'alpha', version: '1.0.1', digest: null },
    { name: 'gamma', version: '3.0.0', digest: null },
  ]);
  assert.equal(drift.ok, false);
  assert.equal(drift.code, 'E_NODE_PACKAGE_LOCK_DRIFT');
  assert.deepEqual(drift.drift, [
    { name: 'alpha', version: '1.0.1', reason: 'version' },
    { name: 'beta', version: '2.0.0', reason: 'missing' },
    { name: 'gamma', version: '3.0.0', reason: 'unexpected' },
  ]);

  const allowExtra = verifyLockSet(lock, [
    ...lock,
    { name: 'pip', version: '24.0', digest: null },
  ], { allowExtra: true });
  assert.equal(allowExtra.ok, true);

  const duplicate = verifyLockSet(
    [{ name: 'alpha', version: '1.0.0', digest: null }, { name: 'alpha', version: '2.0.0', digest: null }],
    [{ name: 'alpha', version: '2.0.0', digest: null }],
  );
  assert.equal(duplicate.ok, true);
});

test('sbomFromEnvironment reads node_modules including scoped packages', () => {
  const root = temp();
  try {
    mkdirSync(join(root, 'node', 'node_modules', 'left-pad'), { recursive: true });
    writeFileSync(join(root, 'node', 'node_modules', 'left-pad', 'package.json'), '{"name":"left-pad","version":"1.3.0"}');
    mkdirSync(join(root, 'node', 'node_modules', '@scope', 'pkg'), { recursive: true });
    writeFileSync(join(root, 'node', 'node_modules', '@scope', 'pkg', 'package.json'), '{"name":"@scope/pkg","version":"2.0.0"}');
    mkdirSync(join(root, 'node', 'node_modules', 'broken'), { recursive: true });
    writeFileSync(join(root, 'node', 'node_modules', 'broken', 'package.json'), '{');
    mkdirSync(join(root, 'node', 'node_modules', 'no-manifest'), { recursive: true });
    mkdirSync(join(root, 'node', 'node_modules', '.bin'), { recursive: true });
    mkdirSync(join(root, 'node', 'node_modules', 'nameless'), { recursive: true });
    writeFileSync(join(root, 'node', 'node_modules', 'nameless', 'package.json'), '{"version":"3.1.4"}');
    mkdirSync(join(root, 'node', 'node_modules', 'versionless'), { recursive: true });
    writeFileSync(join(root, 'node', 'node_modules', 'versionless', 'package.json'), '{"name":"versionless"}');
    mkdirSync(join(root, 'node', 'node_modules', '@scope', 'anon'), { recursive: true });
    writeFileSync(join(root, 'node', 'node_modules', '@scope', 'anon', 'package.json'), '{"version":"4.0.0"}');
    mkdirSync(join(root, 'node', 'node_modules', 'dup-old'), { recursive: true });
    writeFileSync(join(root, 'node', 'node_modules', 'dup-old', 'package.json'), '{"name":"dup","version":"1.0.0"}');
    mkdirSync(join(root, 'node', 'node_modules', 'dup-new'), { recursive: true });
    writeFileSync(join(root, 'node', 'node_modules', 'dup-new', 'package.json'), '{"name":"dup","version":"2.0.0"}');

    const entries = sbomFromEnvironment('npm', root);
    assert.deepEqual(entries.map((entry) => `${entry.ecosystem}:${entry.name}@${entry.version}`), [
      'node:@scope/anon@4.0.0', 'node:@scope/pkg@2.0.0', 'node:dup@1.0.0', 'node:dup@2.0.0',
      'node:left-pad@1.3.0', 'node:nameless@3.1.4', 'node:versionless@0.0.0',
    ]);
    assert.ok(entries.every((entry) => entry.digest === null && entry.source === 'lock'));
    assert.deepEqual(sbomFromEnvironment('node', root), entries);
    assert.deepEqual(sbomFromEnvironment('pnpm', join(root, 'missing')), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sbomFromEnvironment reads pip reports, dist-info and conda-meta records', () => {
  const root = temp();
  try {
    mkdirSync(join(root, 'python', 'venv', 'lib', 'python3.11', 'site-packages', 'localpkg-0.1.0.dist-info'), { recursive: true });
    mkdirSync(join(root, 'python', 'venv', 'lib', 'python3.11', 'site-packages', 'extra_pkg-2.0.0.dist-info'), { recursive: true });
    mkdirSync(join(root, 'python', 'venv', 'lib', 'python3.11', 'site-packages', 'malformed.dist-info'), { recursive: true });
    writeFileSync(join(root, 'python', 'pip-report.json'), JSON.stringify({
      install: [
        {
          metadata: { name: 'localpkg', version: '0.1.0' },
          download_info: { archive_info: { hashes: { sha256: 'a'.repeat(64) } } },
        },
        { metadata: { name: 'localpkg', version: '0.1.0' }, download_info: {} },
        { metadata: { name: 'nope', version: '' } },
        { metadata: { name: 5, version: '1.0' } },
        { metadata: null },
        'junk',
      ],
    }));
    const python = sbomFromEnvironment('pip', root);
    assert.deepEqual(python.map((entry) => `${entry.name}@${entry.version}:${entry.source}`), [
      'extra-pkg@2.0.0:pip-freeze', 'localpkg@0.1.0:pip-report',
    ]);
    assert.equal(python.find((entry) => entry.name === 'localpkg')?.digest, 'a'.repeat(64));
    assert.deepEqual(sbomFromEnvironment('python', root), python);

    writeFileSync(join(root, 'python', 'pip-report.json'), '[]');
    assert.deepEqual(sbomFromEnvironment('pip', root).map((entry) => `${entry.name}@${entry.version}`), [
      'extra-pkg@2.0.0', 'localpkg@0.1.0',
    ]);
    writeFileSync(join(root, 'python', 'pip-report.json'), JSON.stringify({ install: 'no' }));
    assert.equal(sbomFromEnvironment('pip', root).some((entry) => entry.source === 'pip-report'), false);

    mkdirSync(join(root, 'conda', 'conda-meta'), { recursive: true });
    writeFileSync(join(root, 'conda', 'conda-meta', 'numpy-1.26.0.json'), JSON.stringify({
      name: 'numpy', version: '1.26.0', sha256: 'b'.repeat(64),
    }));
    writeFileSync(join(root, 'conda', 'conda-meta', 'bits-2.0.json'), JSON.stringify({
      name: 'bits', version: '2.0', md5: 'md5value',
    }));
    writeFileSync(join(root, 'conda', 'conda-meta', 'broken.json'), '{');
    writeFileSync(join(root, 'conda', 'conda-meta', 'ignored.txt'), 'x');
    writeFileSync(join(root, 'conda', 'conda-meta', 'incomplete.json'), JSON.stringify({ name: 5, version: '1' }));
    writeFileSync(join(root, 'conda', 'conda-meta', 'plain-1.0.json'), JSON.stringify({ name: 'plain', version: '1.0' }));
    writeFileSync(join(root, 'conda', 'conda-meta', 'dup-2.0.json'), JSON.stringify({ name: 'dup', version: '2.0' }));
    writeFileSync(join(root, 'conda', 'conda-meta', 'z-dup-a.json'), JSON.stringify({ name: 'dup', version: '1.0' }));
    writeFileSync(join(root, 'conda', 'conda-meta', 'z-dup-b.json'), JSON.stringify({ name: 'dup', version: '1.0', sha256: 'e'.repeat(64) }));
    const conda = sbomFromEnvironment('mamba', root);
    assert.deepEqual(conda, [
      { ecosystem: 'conda', name: 'bits', version: '2.0', source: 'conda-meta', digest: 'md5value' },
      { ecosystem: 'conda', name: 'dup', version: '1.0', source: 'conda-meta', digest: 'e'.repeat(64) },
      { ecosystem: 'conda', name: 'dup', version: '2.0', source: 'conda-meta', digest: null },
      { ecosystem: 'conda', name: 'numpy', version: '1.26.0', source: 'conda-meta', digest: 'b'.repeat(64) },
      { ecosystem: 'conda', name: 'plain', version: '1.0', source: 'conda-meta', digest: null },
    ] as PackageSbomEntry[]);

    mkdirSync(join(root, 'pipx', 'home', 'venvs', 'ruff', 'lib', 'python3.11', 'site-packages', 'ruff-0.6.1.dist-info'), {
      recursive: true,
    });
    assert.deepEqual(sbomFromEnvironment('pipx', root).map((entry) => `${entry.name}@${entry.version}`), ['ruff@0.6.1']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sbomFromEnvironment refuses invalid roots and unknown adapters', () => {
  assert.throws(() => sbomFromEnvironment('pip', ''), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
  assert.throws(() => sbomFromEnvironment('pip', null as never), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
  assert.throws(() => sbomFromEnvironment('cargo' as never, '/env'), codeIs(NODE_ERRORS.PACKAGE_PLANE_INVALID));
  assert.deepEqual(sbomFromEnvironment('pip', '/definitely/missing/path'), []);
  assert.deepEqual(sbomFromEnvironment('conda', '/definitely/missing/path'), []);
  assert.deepEqual(sbomFromEnvironment('pipx', '/definitely/missing/path'), []);
});

test('pip report failures fall back to dist-info instead of throwing', () => {
  const root = temp();
  try {
    mkdirSync(join(root, 'python', 'venv', 'lib', 'python3.11', 'site-packages', 'only_dist-1.0.dist-info'), { recursive: true });
    writeFileSync(join(root, 'python', 'pip-report.json'), 'not json');
    const entries = sbomFromEnvironment('pip', root);
    assert.deepEqual(entries.map((entry) => `${entry.name}@${entry.version}`), ['only-dist@1.0']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
