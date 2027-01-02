import test from 'node:test';
import assert from 'node:assert/strict';
import * as specs from '../dist/index.js';

const file = (path: string, text: string) => ({ path, text });
const hashes = 'a'.repeat(64);
const pinned = `localpkg==0.1.0 --hash=sha256:${hashes}`;

const problemCodes = (result: { problems: readonly { code: string }[] }): string[] =>
  result.problems.map((problem) => problem.code);

test('package policy defaults are strict and frozen', () => {
  const policy = specs.normalizePackagePolicy();
  assert.deepEqual(policy, specs.PACKAGE_POLICY_DEFAULTS);
  assert.equal(policy.mode, 'strict');
  assert.equal(policy.requireLock, true);
  assert.equal(policy.allowScripts, false);
  assert.equal(policy.allowSdist, false);
  assert.equal(policy.requireHashes, 'when-locked');
  assert.equal(policy.allowGitDependencies, false);
  assert.deepEqual(policy.conda, { backend: 'auto', channels: ['conda-forge'] });
  assert.deepEqual(policy.node, { allowPnp: false });
  assert.equal(policy.wheelhouse, null);
  assert.equal(policy.timeoutMs, 600_000);
  assert.equal(Object.isFrozen(policy), true);
  assert.equal(Object.isFrozen(policy.conda), true);
  assert.equal(Object.isFrozen(policy.node), true);
});

test('package policy merges partial overrides onto the defaults', () => {
  const policy = specs.normalizePackagePolicy({
    offline: true,
    requireLock: false,
    requireHashes: 'always',
    wheelhouse: '/tmp/wheelhouse',
    conda: { backend: 'micromamba', channels: ['conda-forge', 'bioconda'] },
    node: { allowPnp: true },
  });
  assert.equal(policy.offline, true);
  assert.equal(policy.requireLock, false);
  assert.equal(policy.requireHashes, 'always');
  assert.equal(policy.wheelhouse, '/tmp/wheelhouse');
  assert.deepEqual(policy.conda, { backend: 'micromamba', channels: ['conda-forge', 'bioconda'] });
  assert.deepEqual(policy.node, { allowPnp: true });
  assert.equal(policy.allowScripts, false);
  assert.equal(policy.mode, 'strict');
});

test('package policy refuses unknown keys, wrong types and out-of-range values', () => {
  const invalid: unknown[] = [
    null,
    [],
    'strict',
    { mode: 'loose' },
    { offline: 'yes' },
    { requireLock: 1 },
    { allowScripts: 0 },
    { allowSdist: 'no' },
    { allowGitDependencies: 'x' },
    { requireHashes: 'sometimes' },
    { conda: null },
    { conda: [] },
    { conda: { backend: 'pixi' } },
    { conda: { channels: [] } },
    { conda: { channels: ['Bad Channel'] } },
    { conda: { channels: ['conda-forge', 'conda-forge'] } },
    { conda: { unexpected: true } },
    { node: null },
    { node: [] },
    { node: { allowPnp: 'yes' } },
    { node: { unexpected: true } },
    { wheelhouse: '' },
    { wheelhouse: 7 },
    { timeoutMs: 0 },
    { timeoutMs: 'fast' },
    { timeoutMs: Number.NaN },
    { unknownKey: true },
  ];
  for (const value of invalid) {
    assert.throws(
      () => specs.normalizePackagePolicy(value),
      (error: unknown) => (error as { code?: string }).code === specs.PACKAGE_ERRORS.PLANE_INVALID,
      `expected PLANE_INVALID for ${JSON.stringify(value)}`,
    );
  }
});

test('parsePep723 reads inline metadata and tolerates malformed blocks', () => {
  const block = [
    '#!/usr/bin/env python3',
    '# /// script',
    '# requires-python = ">=3.11"',
    '# dependencies = [',
    '#   "requests==2.32.3",',
    "#   'httpx==0.27.0'",
    '# ]',
    '# ///',
    'print("hi")',
  ].join('\n');
  assert.deepEqual(specs.parsePep723(block), {
    dependencies: ['requests==2.32.3', 'httpx==0.27.0'],
    requiresPython: '>=3.11',
  });
  assert.equal(specs.parsePep723('print(1)'), null);
  assert.equal(specs.parsePep723('# /// script\n# dependencies = ["a"]\nprint(1)'), null);
  assert.deepEqual(specs.parsePep723('# /// script\n# ///\n'), { dependencies: [], requiresPython: null });
  assert.throws(() => specs.parsePep723(7 as unknown as string), TypeError);
});

test('detect returns no declarations for a skill without package manifests', () => {
  const result = specs.detectPackageDeclarations([
    file('SKILL.md', '# skill'),
    file('scripts/run.py', 'print(1)'),
    file('scripts/nested/requirements.txt', 'not-a-manifest==1.0.0'),
    file('package.json', '{"name":"outside"}'),
  ]);
  assert.deepEqual(result.declarations, []);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.sources, []);
  assert.deepEqual(result.scriptsFiles, ['run.py']);
  assert.deepEqual(result.present, { requirements: false, packageJson: false, pep723: false });
  assert.deepEqual(result.pep723, []);
});

test('detect maps node manifests to the right adapter, lock and flavor', () => {
  const npm = specs.detectPackageDeclarations([
    file('scripts/package.json', '{"name":"fixture","version":"1.0.0"}'),
    file('scripts/package-lock.json', '{"lockfileVersion":3,"packages":{}}'),
  ]);
  assert.deepEqual(npm.problems, []);
  assert.deepEqual(npm.sources, ['npm']);
  assert.deepEqual(npm.declarations, [{
    source: 'npm',
    ecosystem: 'node',
    manifests: ['scripts/package.json', 'scripts/package-lock.json'],
    lock: 'scripts/package-lock.json',
    scripts: [],
    apps: [],
    flavor: null,
    prefix: null,
  }]);
  assert.deepEqual(npm.present, { requirements: false, packageJson: true, pep723: false });

  const pnpm = specs.detectPackageDeclarations([
    file('scripts/package.json', '{}'),
    file('scripts/pnpm-lock.yaml', 'lockfileVersion: 9.0'),
  ]);
  assert.equal(pnpm.declarations[0]?.source, 'pnpm');
  assert.equal(pnpm.declarations[0]?.flavor, null);

  const bun = specs.detectPackageDeclarations([
    file('scripts/package.json', '{}'),
    file('scripts/bun.lockb', 'binary'),
  ]);
  assert.equal(bun.declarations[0]?.source, 'bun');
  assert.equal(bun.declarations[0]?.lock, 'scripts/bun.lockb');

  const yarnV1 = specs.detectPackageDeclarations([
    file('scripts/package.json', '{}'),
    file('scripts/yarn.lock', 'left-pad@^1.0.0:\n  version "1.3.0"\n'),
  ]);
  assert.equal(yarnV1.declarations[0]?.source, 'yarn');
  assert.equal(yarnV1.declarations[0]?.flavor, 'v1');

  const yarnBerry = specs.detectPackageDeclarations([
    file('scripts/package.json', '{}'),
    file('scripts/yarn.lock', '__metadata:\n  version: 8\n'),
    file('scripts/.yarnrc.yml', 'nodeLinker: node-modules\n'),
  ]);
  assert.equal(yarnBerry.declarations[0]?.source, 'yarn');
  assert.equal(yarnBerry.declarations[0]?.flavor, 'berry');
});

test('detect refuses missing and conflicting node locks', () => {
  const missing = specs.detectPackageDeclarations([
    file('scripts/package.json', '{"dependencies":{"left-pad":"1.3.0"}}'),
  ]);
  assert.deepEqual(problemCodes(missing), ['E_NODE_PACKAGE_LOCK_MISSING']);
  assert.deepEqual(missing.declarations, []);

  const relaxed = specs.detectPackageDeclarations(
    [file('scripts/package.json', '{}')],
    { requireLock: false },
  );
  assert.deepEqual(relaxed.problems, []);
  assert.equal(relaxed.declarations[0]?.source, 'npm');
  assert.equal(relaxed.declarations[0]?.lock, null);

  const conflict = specs.detectPackageDeclarations([
    file('scripts/package.json', '{}'),
    file('scripts/package-lock.json', '{}'),
    file('scripts/pnpm-lock.yaml', 'lockfileVersion: 9.0'),
  ]);
  assert.deepEqual(problemCodes(conflict), ['E_NODE_PACKAGE_LOCK_CONFLICT']);
  assert.deepEqual(conflict.declarations, []);

  const orphanLock = specs.detectPackageDeclarations([
    file('scripts/package-lock.json', '{}'),
  ]);
  assert.deepEqual(problemCodes(orphanLock), ['E_NODE_PACKAGE_LOCK_MISSING']);
});

test('detect refuses plug and play linking unless the policy allows it', () => {
  const pnpFile = specs.detectPackageDeclarations([
    file('scripts/package.json', '{}'),
    file('scripts/package-lock.json', '{}'),
    file('scripts/.pnp.cjs', 'module.exports = {};'),
  ]);
  assert.deepEqual(problemCodes(pnpFile), ['E_NODE_PACKAGE_PNP_UNSUPPORTED']);
  assert.equal(pnpFile.declarations.length, 1);

  const pnprc = specs.detectPackageDeclarations([
    file('scripts/package.json', '{}'),
    file('scripts/yarn.lock', '__metadata:\n'),
    file('scripts/.yarnrc.yml', 'nodeLinker: pnp\n'),
  ]);
  assert.deepEqual(problemCodes(pnprc), ['E_NODE_PACKAGE_PNP_UNSUPPORTED']);

  const allowed = specs.detectPackageDeclarations([
    file('scripts/package.json', '{}'),
    file('scripts/package-lock.json', '{}'),
    file('scripts/.pnp.cjs', 'module.exports = {};'),
  ], { allowPnp: true });
  assert.deepEqual(allowed.problems, []);
});

test('detect keeps at most one python venv source and demands its lock', () => {
  const pip = specs.detectPackageDeclarations([
    file('scripts/requirements.txt', pinned),
  ]);
  assert.deepEqual(pip.problems, []);
  assert.deepEqual(pip.sources, ['pip']);
  assert.equal(pip.declarations[0]?.lock, 'scripts/requirements.txt');
  assert.equal(pip.declarations[0]?.prefix, null);
  assert.deepEqual(pip.present, { requirements: true, packageJson: false, pep723: false });

  const multiple = specs.detectPackageDeclarations([
    file('scripts/requirements.txt', pinned),
    file('scripts/Pipfile', '[packages]\n'),
    file('scripts/Pipfile.lock', '{"default":{}}'),
  ]);
  assert.deepEqual(problemCodes(multiple), ['E_NODE_PACKAGE_MULTIPLE_PYTHON_ENVS']);
  assert.equal(multiple.declarations.length, 2);

  const uv = specs.detectPackageDeclarations([
    file('scripts/pyproject.toml', '[project]\nname = "fixture"\n'),
    file('scripts/uv.lock', '[[package]]\nname = "localpkg"\nversion = "0.1.0"\n'),
  ]);
  assert.deepEqual(uv.problems, []);
  assert.equal(uv.declarations[0]?.source, 'uv');
  assert.deepEqual(uv.declarations[0]?.manifests, ['scripts/pyproject.toml', 'scripts/uv.lock']);

  const lockWithoutProject = specs.detectPackageDeclarations([
    file('scripts/uv.lock', '[[package]]\n'),
  ]);
  assert.deepEqual(problemCodes(lockWithoutProject), ['E_NODE_PACKAGE_LOCK_MISSING']);
  assert.deepEqual(lockWithoutProject.declarations, []);

  const projectWithoutLock = specs.detectPackageDeclarations([
    file('scripts/pyproject.toml', '[project]\n'),
  ]);
  assert.deepEqual(problemCodes(projectWithoutLock), ['E_NODE_PACKAGE_LOCK_MISSING']);

  const pythonConflict = specs.detectPackageDeclarations([
    file('scripts/pyproject.toml', '[project]\n'),
    file('scripts/uv.lock', '[[package]]\n'),
    file('scripts/poetry.lock', '[[package]]\n'),
  ]);
  assert.deepEqual(problemCodes(pythonConflict), ['E_NODE_PACKAGE_LOCK_CONFLICT']);

  const pipfileWithoutLock = specs.detectPackageDeclarations([
    file('scripts/Pipfile', '[packages]\n'),
  ]);
  assert.deepEqual(problemCodes(pipfileWithoutLock), ['E_NODE_PACKAGE_LOCK_MISSING']);

  const lockOnly = specs.detectPackageDeclarations([
    file('scripts/Pipfile.lock', '{"default":{}}'),
  ]);
  assert.deepEqual(lockOnly.problems, []);
  assert.equal(lockOnly.declarations[0]?.source, 'pipenv');
  assert.equal(lockOnly.declarations[0]?.lock, 'scripts/Pipfile.lock');
});

test('detect enforces sha256 hashes on requirements when the policy demands it', () => {
  const bare = [file('scripts/requirements.txt', 'localpkg==0.1.0\n')];
  const always = specs.detectPackageDeclarations(bare, { requireHashes: 'always' });
  assert.deepEqual(problemCodes(always), ['E_NODE_PACKAGE_UNPINNED']);
  const hashed = specs.detectPackageDeclarations(
    [file('scripts/requirements.txt', pinned)],
    { requireHashes: 'always' },
  );
  assert.deepEqual(hashed.problems, []);
  const relaxed = specs.detectPackageDeclarations(bare, { requireHashes: 'when-locked' });
  assert.deepEqual(relaxed.problems, []);
});

test('detect reports pep723 declarations and pinning problems', () => {
  const script = (deps: string): string => [
    '#!/usr/bin/env python3',
    '# /// script',
    `# dependencies = [${deps}]`,
    '# ///',
    'print(1)',
  ].join('\n');
  const ok = specs.detectPackageDeclarations([
    file('scripts/tool.py', script('"localpkg==0.1.0"')),
  ]);
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.sources, ['uv']);
  assert.deepEqual(ok.pep723, [{ script: 'tool.py', dependencies: ['localpkg==0.1.0'], requiresPython: null }]);
  assert.deepEqual(ok.declarations[0], {
    source: 'uv', ecosystem: 'python', manifests: [], lock: null, scripts: ['scripts/tool.py'],
    apps: [], flavor: null, prefix: null,
  });
  assert.deepEqual(ok.present, { requirements: false, packageJson: false, pep723: true });

  const unpinned = specs.detectPackageDeclarations([
    file('scripts/tool.py', script('"localpkg>=0.1.0"')),
  ]);
  assert.deepEqual(problemCodes(unpinned), ['E_NODE_PACKAGE_UNPINNED']);

  const editable = specs.detectPackageDeclarations([
    file('scripts/tool.py', script('"-e ./local"')),
  ]);
  assert.deepEqual(problemCodes(editable), ['E_NODE_PACKAGE_EDITABLE_DENIED']);

  const relaxed = specs.detectPackageDeclarations(
    [file('scripts/tool.py', script('"localpkg>=0.1.0"'))],
    { requireLock: false },
  );
  assert.deepEqual(relaxed.problems, []);
});

test('detect validates pipx declarations', () => {
  const ok = specs.detectPackageDeclarations([
    file('scripts/pipx.json', JSON.stringify({
      schema: 'operon.pipx/1',
      apps: [{ name: 'ruff', version: '0.6.1' }, { name: 'httpie', version: '3.2.4' }],
    })),
  ]);
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.declarations, [{
    source: 'pipx', ecosystem: 'python', manifests: ['scripts/pipx.json'], lock: null,
    scripts: [], apps: [{ name: 'ruff', version: '0.6.1' }, { name: 'httpie', version: '3.2.4' }],
    flavor: null, prefix: null,
  }]);

  const bad = (text: string): specs.PackageDetectResult => specs.detectPackageDeclarations([
    file('scripts/pipx.json', text),
  ]);
  assert.deepEqual(problemCodes(bad('{')), ['E_NODE_PACKAGE_PLANE_INVALID']);
  assert.deepEqual(problemCodes(bad('{"schema":"operon.pipx/1","apps":[]}')), ['E_NODE_PACKAGE_PLANE_INVALID']);
  assert.deepEqual(problemCodes(bad('{"schema":"other","apps":[{"name":"ruff","version":"0.6.1"}]}')), ['E_NODE_PACKAGE_PLANE_INVALID']);
  assert.deepEqual(problemCodes(bad('{"schema":"operon.pipx/1","extra":1,"apps":[{"name":"ruff","version":"0.6.1"}]}')), ['E_NODE_PACKAGE_PLANE_INVALID']);
  assert.deepEqual(problemCodes(bad('{"schema":"operon.pipx/1","apps":[{"name":"ruff","version":"0.6.1","extra":1}]}')), ['E_NODE_PACKAGE_PLANE_INVALID']);
  assert.deepEqual(problemCodes(bad('{"schema":"operon.pipx/1","apps":[{"name":"ruff"}]}')), ['E_NODE_PACKAGE_UNPINNED']);
  assert.deepEqual(problemCodes(bad('{"schema":"operon.pipx/1","apps":[{"name":"ruff","version":"latest"}]}')), ['E_NODE_PACKAGE_UNPINNED']);
  assert.deepEqual(problemCodes(bad('{"schema":"operon.pipx/1","apps":[{"name":"ruff","version":"git+https://x/y"}]}')), ['E_NODE_PACKAGE_EDITABLE_DENIED']);
  assert.deepEqual(problemCodes(bad('{"schema":"operon.pipx/1","apps":[{"name":"ruff","version":"0.6.1"},3]}')), ['E_NODE_PACKAGE_PLANE_INVALID']);
});

test('detect reads conda locks and enforces the channel allowlist', () => {
  const lockText = [
    'version: 1',
    'package:',
    '  - name: numpy',
    '    version: 1.26.0',
    '    url: https://conda.anaconda.org/conda-forge/linux-64/numpy-1.26.0-0.tar.bz2',
  ].join('\n');
  const allowed = specs.detectPackageDeclarations([file('scripts/conda-lock.yml', lockText)]);
  assert.deepEqual(allowed.problems, []);
  assert.equal(allowed.declarations[0]?.source, 'conda');
  assert.equal(allowed.declarations[0]?.ecosystem, 'conda');
  assert.equal(allowed.declarations[0]?.lock, 'scripts/conda-lock.yml');

  const denied = specs.detectPackageDeclarations([
    file('scripts/conda-lock.yml', lockText.replace('conda-forge', 'bioconda')),
  ]);
  assert.deepEqual(problemCodes(denied), ['E_NODE_PACKAGE_CHANNEL_DENIED']);

  const custom = specs.detectPackageDeclarations(
    [file('scripts/conda-lock.yml', lockText.replace('conda-forge', 'bioconda'))],
    { channels: ['bioconda'] },
  );
  assert.deepEqual(custom.problems, []);

  const pipSection = specs.detectPackageDeclarations([
    file('scripts/conda-lock.yml', `${lockText}\npip:\n  - localpkg\n`),
  ]);
  assert.ok(problemCodes(pipSection).includes('E_NODE_PACKAGE_CONDA_PIP_SECTION'));

  const conflict = specs.detectPackageDeclarations([
    file('scripts/conda-lock.yml', lockText),
    file('scripts/environment.lock', 'version: 1\n'),
  ]);
  assert.deepEqual(problemCodes(conflict), ['E_NODE_PACKAGE_LOCK_CONFLICT']);

  const dm = specs.detectPackageDeclarations([
    file('scripts/environment.yml', 'name: fixture\ndependencies:\n  - numpy\n'),
  ]);
  assert.deepEqual(problemCodes(dm), ['E_NODE_PACKAGE_LOCK_MISSING']);

  const withPip = specs.detectPackageDeclarations([
    file('scripts/conda-lock.yml', lockText),
    file('scripts/requirements.txt', pinned),
  ]);
  assert.deepEqual(withPip.problems, []);
  const pip = withPip.declarations.find((entry) => entry.source === 'pip');
  assert.equal(pip?.prefix, 'conda');
});

test('parsePackageLock reads npm locks in packages and dependencies shapes', () => {
  const v3 = specs.parsePackageLock('npm', JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { name: 'fixture', version: '1.0.0' },
      'node_modules/left-pad': { version: '1.3.0', integrity: 'sha512-left' },
      'node_modules/@scope/pkg': { version: '2.0.0', integrity: 'sha512-scope' },
      'node_modules/@scope/pkg/node_modules/nested': { version: '0.1.0' },
    },
  }));
  assert.equal(v3.ok, true);
  assert.deepEqual(v3.problems, []);
  assert.deepEqual(v3.packages, [
    { name: '@scope/pkg', version: '2.0.0', digest: 'sha512-scope' },
    { name: 'left-pad', version: '1.3.0', digest: 'sha512-left' },
    { name: 'nested', version: '0.1.0', digest: null },
  ]);

  const v1 = specs.parsePackageLock('npm', JSON.stringify({
    lockfileVersion: 1,
    dependencies: {
      'left-pad': { version: '1.3.0', integrity: 'sha512-left', dependencies: { nested: { version: '0.1.0' } } },
      broken: { version: 3 },
    },
  }));
  assert.equal(v1.ok, true);
  assert.deepEqual(v1.packages, [
    { name: 'left-pad', version: '1.3.0', digest: 'sha512-left' },
    { name: 'nested', version: '0.1.0', digest: null },
  ]);

  assert.deepEqual(specs.parsePackageLock('npm', '{'), { ok: false, packages: [], problems: ['package-lock.json is not valid JSON'] });
  assert.deepEqual(specs.parsePackageLock('npm', '[]'), { ok: false, packages: [], problems: ['package-lock.json must be an object'] });
  assert.deepEqual(specs.parsePackageLock('npm', '{}'), {
    ok: false, packages: [], problems: ['package-lock.json has neither packages nor dependencies'],
  });
  assert.deepEqual(specs.parsePackageLock('npm', '{"packages":{"node_modules/x":{}}}'), {
    ok: false, packages: [], problems: ['no locked packages found'],
  });
});

test('parsePackageLock reads pnpm, yarn and bun locks', () => {
  const pnpm = specs.parsePackageLock('pnpm', [
    "lockfileVersion: '9.0'",
    'importers:',
    '  .: {}',
    'packages:',
    '  left-pad@1.3.0:',
    '    resolution: {integrity: sha512-left}',
    "  '@scope/pkg@2.0.0':",
    '    resolution: {integrity: sha512-scope}',
    '  local@file:../local:',
  ].join('\n'));
  assert.equal(pnpm.ok, true);
  assert.deepEqual(pnpm.packages, [
    { name: '@scope/pkg', version: '2.0.0', digest: null },
    { name: 'left-pad', version: '1.3.0', digest: null },
  ]);
  assert.equal(specs.parsePackageLock('pnpm', 'packages: {}\n').ok, false);

  const yarnV1 = specs.parsePackageLock('yarn', [
    '# yarn lockfile v1',
    'left-pad@^1.0.0:',
    '  version "1.3.0"',
    '  resolved "https://registry.yarnpkg.com/left-pad/-/left-pad-1.3.0.tgz"',
    '  integrity sha512-left',
    '',
    '"@scope/pkg@^2.0.0":',
    '  version "2.0.0"',
    '  integrity sha512-scope',
  ].join('\n'));
  assert.equal(yarnV1.ok, true);
  assert.deepEqual(yarnV1.packages, [
    { name: '@scope/pkg', version: '2.0.0', digest: 'sha512-scope' },
    { name: 'left-pad', version: '1.3.0', digest: 'sha512-left' },
  ]);

  const berry = specs.parsePackageLock('yarn', [
    '__metadata:',
    '  version: 8',
    '"left-pad@npm:^1.0.0":',
    '  version: 1.3.0',
    '  resolution: "left-pad@npm:1.3.0"',
    '  checksum: 10c0/abc',
  ].join('\n'));
  assert.equal(berry.ok, true);
  assert.deepEqual(berry.packages, [{ name: 'left-pad', version: '1.3.0', digest: '10c0/abc' }]);
  assert.equal(specs.parsePackageLock('yarn', '# empty\n').ok, false);

  const bun = specs.parsePackageLock('bun', [
    '{',
    '  "lockfileVersion": 1,',
    '  "packages": {',
    '    "left-pad@1.3.0": ["left-pad@1.3.0", "", {}, "sha512-left"],',
    '    "@scope/pkg@2.0.0": ["@scope/pkg@2.0.0", "", {}, ""],',
    '  }',
    '}',
  ].join('\n'));
  assert.equal(bun.ok, true);
  assert.deepEqual(bun.packages, [
    { name: '@scope/pkg', version: '2.0.0', digest: null },
    { name: 'left-pad', version: '1.3.0', digest: 'sha512-left' },
  ]);
  assert.equal(specs.parsePackageLock('bun', '{}').ok, false);
});

test('parsePackageLock reads python requirements with hashes and problems', () => {
  const parsed = specs.parsePackageLock('pip', [
    '# comment',
    pinned,
    'other===1.2.3',
    'third==4.5.6  # trailing comment',
    '',
  ].join('\n'));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.packages, [
    { name: 'localpkg', version: '0.1.0', digest: hashes },
    { name: 'other', version: '1.2.3', digest: null },
    { name: 'third', version: '4.5.6', digest: null },
  ]);

  const bad = specs.parsePackageLock('pip', [
    pinned,
    'unpinned>=1.0',
    '-r other.txt',
  ].join('\n'));
  assert.equal(bad.ok, false);
  assert.equal(bad.packages.length, 1);
  assert.deepEqual(bad.problems, [
    'unpinned requirement: unpinned>=1.0',
    'unsupported requirement option: -r other.txt',
  ]);

  assert.deepEqual(specs.parsePackageLock('pip', ''), {
    ok: false, packages: [], problems: ['no locked packages found'],
  });
});

test('parsePackageLock reads toml, pipenv and conda locks', () => {
  const toml = [
    '[[package]]',
    'name = "localpkg"',
    'version = "0.1.0"',
    'sha256 = "' + hashes + '"',
    '',
    '[[package]]',
    'name = "other"',
    'version = "1.2.3"',
  ].join('\n');
  for (const adapter of ['uv', 'poetry', 'pdm'] as const) {
    const parsed = specs.parsePackageLock(adapter, toml);
    assert.equal(parsed.ok, true, adapter);
    assert.deepEqual(parsed.packages, [
      { name: 'localpkg', version: '0.1.0', digest: hashes },
      { name: 'other', version: '1.2.3', digest: null },
    ], adapter);
  }
  const uvRequirements = specs.parsePackageLock('uv', pinned);
  assert.equal(uvRequirements.ok, true);
  assert.equal(uvRequirements.packages[0]?.name, 'localpkg');
  assert.equal(specs.parsePackageLock('poetry', '').ok, false);

  const pipenv = specs.parsePackageLock('pipenv', JSON.stringify({
    default: {
      requests: { version: '==2.32.3', hashes: ['sha256:' + hashes] },
      bare: { version: '1.0.0' },
    },
    develop: { pytest: { version: '==8.3.0', hashes: [] } },
  }));
  assert.equal(pipenv.ok, true);
  assert.deepEqual(pipenv.packages, [
    { name: 'bare', version: '1.0.0', digest: null },
    { name: 'pytest', version: '8.3.0', digest: null },
    { name: 'requests', version: '2.32.3', digest: hashes },
  ]);
  assert.deepEqual(specs.parsePackageLock('pipenv', 'nope'), {
    ok: false, packages: [], problems: ['Pipfile.lock is not valid JSON'],
  });
  assert.deepEqual(specs.parsePackageLock('pipenv', '[]'), {
    ok: false, packages: [], problems: ['Pipfile.lock must be an object'],
  });
  assert.equal(specs.parsePackageLock('pipenv', '{}').ok, false);

  const explicit = specs.parsePackageLock('conda', [
    '# This file may be used to create an environment using:',
    '@EXPLICIT',
    'https://conda.anaconda.org/conda-forge/linux-64/numpy-1.26.0-0.tar.bz2#abcd1234',
    'https://conda.anaconda.org/conda-forge/linux-64/pip-24.0-pyhd0.tar.bz2',
  ].join('\n'));
  assert.equal(explicit.ok, true);
  assert.deepEqual(explicit.packages, [
    { name: 'numpy', version: '1.26.0', digest: 'abcd1234' },
    { name: 'pip', version: '24.0', digest: null },
  ]);

  const yml = specs.parsePackageLock('mamba', [
    '- name: numpy',
    '  version: 1.26.0',
    '  sha256: ' + hashes,
    '- name: bits',
    '  version: 2.0',
  ].join('\n'));
  assert.equal(yml.ok, true);
  assert.deepEqual(yml.packages, [
    { name: 'bits', version: '2.0', digest: null },
    { name: 'numpy', version: '1.26.0', digest: hashes },
  ]);
});

test('parsePackageLock refuses unsupported adapters, pipx and non-string text', () => {
  assert.deepEqual(specs.parsePackageLock('pipx', '{}'), {
    ok: false, packages: [], problems: ['pipx declarations pin apps in pipx.json, not in a lock file'],
  });
  assert.deepEqual(specs.parsePackageLock('cargo' as never, '{}'), {
    ok: false, packages: [], problems: ['unsupported package adapter cargo'],
  });
  assert.deepEqual(specs.parsePackageLock('npm', 3 as unknown as string), {
    ok: false, packages: [], problems: ['lock text must be a string'],
  });
});

test('detect advertises its closed vocabularies', () => {
  assert.deepEqual([...specs.PACKAGE_SOURCES], [
    'npm', 'pnpm', 'yarn', 'bun', 'pip', 'uv', 'poetry', 'pipenv', 'pdm', 'pipx', 'conda',
  ]);
  assert.deepEqual([...specs.PACKAGE_ADAPTERS], [
    'npm', 'pnpm', 'yarn', 'bun', 'pip', 'uv', 'poetry', 'pipenv', 'pdm', 'pipx', 'conda', 'mamba',
  ]);
  assert.deepEqual([...specs.PACKAGE_ECOSYSTEMS], ['node', 'python', 'conda']);
  assert.equal(specs.PACKAGE_PLAN_CONTRACT, 'operon.package.plan/1');
  assert.equal(specs.ENV_MANIFEST_SCHEMA, 'operon.env.manifest/1');
  assert.equal(specs.ENV_ERRORS.TAMPERED, 'E_NODE_ENV_TAMPERED');
});
