// Host-level end-to-end story for a materialized Python virtual environment
// executed inside the container provider.
//
// Story: a skill environment is a real virtualenv whose interpreter is a
// symbolic link to the image's `/usr/local/bin/python3`; the host that
// materialised the environment does not have that interpreter at the same
// path. The binding must mount the environment read-only at `/operon/env`,
// resolve the interpreter link inside the image, import the environment's own
// site-packages module, keep `/work` writable, and refuse every write into the
// sealed environment. The image is pinned by digest and `pullPolicy` is
// `never`: a missing image is an environment failure, never a skipped test.
//
// The suite drives the reference container provider against the real Docker
// engine with a Windows/macOS-independent image (`python:3.12-alpine`).

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';

const PYTHON_IMAGE = 'python@sha256:3ed2b2d6f92e4b4fce1ae0ea0e6759f05799626387ec288962e947565ab7d3dc';
const KEY = 'a1'.repeat(32);
const SKILL = 'b2'.repeat(32);
const MANIFEST = 'c3'.repeat(32);

function forceRemove(target: string): void {
  if (!existsSync(target)) return;
  const release = (path: string): void => {
    if (lstatSync(path).isSymbolicLink()) return;
    if (statSync(path).isDirectory()) {
      chmodSync(path, 0o755);
      for (const entry of readdirSync(path)) release(join(path, entry));
    }
  };
  release(target);
  rmSync(target, { recursive: true, force: true });
}

function ensureImage(): void {
  const inspect = spawnSync('docker', ['image', 'inspect', PYTHON_IMAGE], { encoding: 'utf8' });
  if (inspect.status === 0) return;
  const pull = spawnSync('docker', ['pull', PYTHON_IMAGE], { encoding: 'utf8', timeout: 180_000 });
  if (pull.status !== 0) {
    throw new Error(`docker pull ${PYTHON_IMAGE} failed: ${pull.stderr || pull.stdout}`);
  }
}

/** Mirror the sealed environment permissions without touching symlink targets. */
function seal(path: string): void {
  if (lstatSync(path).isSymbolicLink()) return;
  if (statSync(path).isDirectory()) {
    for (const entry of readdirSync(path)) seal(join(path, entry));
    chmodSync(path, 0o555);
  } else {
    chmodSync(path, 0o444);
  }
}

test('a materialized virtualenv runs inside the container provider through its image-relative interpreter link', { timeout: 180_000 }, async () => {
  ensureImage();
  const root = mkdtempSync(join(tmpdir(), 'operon-host-venv-'));
  const scratchRoot = mkdtempSync(join(tmpdir(), 'operon-host-venv-scratch-'));
  try {
    const venv = join(root, 'python', 'venv');
    const sitePackages = join(venv, 'lib', 'python3.12', 'site-packages');
    mkdirSync(join(venv, 'bin'), { recursive: true });
    mkdirSync(sitePackages, { recursive: true });
    writeFileSync(join(venv, 'pyvenv.cfg'), [
      'home = /usr/local/bin',
      'include-system-site-packages = false',
      'version = 3.12.0',
      '',
    ].join('\n'));
    // The interpreter link is the image path, not a host path: the bind mount
    // must resolve it inside the container image.
    symlinkSync('/usr/local/bin/python3', join(venv, 'bin', 'python'));
    writeFileSync(join(sitePackages, 'operon_probe.py'), 'VALUE = "venv-ok"\n');
    seal(root);

    const binding = __sandbox.normalizeEnvBinding({
      key: KEY,
      root,
      layout: 'venv',
      manifestDigest: MANIFEST,
      skillDigest: SKILL,
      pathEntries: [join(venv, 'bin')],
      vars: { VIRTUAL_ENV: venv },
      runtimes: { python: '3.12', node: null },
    });
    const provider = __sandbox.createContainerSandboxProvider({
      images: { default: PYTHON_IMAGE, python: { '3.12': PYTHON_IMAGE } },
      pullPolicy: 'never',
      scratchRoot,
      envResolver: { resolve: (key: string) => (key === KEY ? binding : null) },
    });
    const registry = __sandbox.createProviderRegistry();
    registry.register(__sandbox.CONTAINER_PROVIDER_ID, provider);
    registry.freeze();
    const gateway = __sandbox.createSandboxGateway({
      registry,
      providerId: __sandbox.CONTAINER_PROVIDER_ID,
      declaredTier: 'J+D',
      available: ['J+D'],
    });

    const script = [
      'import os, sys, operon_probe',
      'print(operon_probe.VALUE)',
      'print(sys.prefix)',
      'print(os.environ.get("VIRTUAL_ENV", ""))',
      'print(os.environ.get("HOME", ""))',
      'open("/work/probe.txt", "w").write("work-ok")',
      'print(open("/work/probe.txt").read())',
      'try:',
      '    open("/operon/env/leak", "w").write("x")',
      '    print("env-writable")',
      'except OSError:',
      '    print("env-readonly")',
      'try:',
      '    open("/operon/env/python/venv/lib/python3.12/site-packages/leak.py", "w").write("x")',
      '    print("site-writable")',
      'except OSError:',
      '    print("site-readonly")',
      'print("host-leak" if "OPERON_HOST_SECRET" in os.environ else "no-host-leak")',
      '',
    ].join('\n');
    const result = await gateway.run({
      opId: 'op-venv-container',
      command: ['python', '-c', script],
      skillDigest: SKILL,
      environment: { key: KEY },
    });
    assert.equal(result.exitCode, 0, Buffer.from(result.stderrBytes).toString('utf8'));
    const lines = Buffer.from(result.stdoutBytes).toString('utf8').split('\n').filter((line) => line.length > 0);
    assert.deepEqual(lines, [
      'venv-ok',
      '/operon/env/python/venv',
      '/operon/env/python/venv',
      '/work',
      'work-ok',
      'env-readonly',
      'site-readonly',
      'no-host-leak',
    ]);
    assert.deepEqual([...readdirSync(scratchRoot)], []);

    // A venv binding that names a runtime the provider has no image for must
    // fail closed with the named mismatch instead of falling back to the
    // default image.
    const mismatch = __sandbox.normalizeEnvBinding({
      key: KEY,
      root,
      layout: 'venv',
      manifestDigest: MANIFEST,
      skillDigest: SKILL,
      pathEntries: [join(venv, 'bin')],
      vars: { VIRTUAL_ENV: venv },
      runtimes: { python: '3.11', node: null },
    });
    const mismatchProvider = __sandbox.createContainerSandboxProvider({
      images: { default: PYTHON_IMAGE, python: { '3.12': PYTHON_IMAGE } },
      pullPolicy: 'never',
      scratchRoot,
      envResolver: { resolve: (key: string) => (key === KEY ? mismatch : null) },
    });
    const mismatchRegistry = __sandbox.createProviderRegistry();
    mismatchRegistry.register(__sandbox.CONTAINER_PROVIDER_ID, mismatchProvider);
    mismatchRegistry.freeze();
    const mismatchGateway = __sandbox.createSandboxGateway({
      registry: mismatchRegistry,
      providerId: __sandbox.CONTAINER_PROVIDER_ID,
      declaredTier: 'J+D',
      available: ['J+D'],
    });
    await assert.rejects(
      mismatchGateway.run({
        opId: 'op-venv-mismatch',
        command: ['python', '-c', 'print(1)'],
        skillDigest: SKILL,
        environment: { key: KEY },
      }),
      (error: unknown) => (error as { code?: string }).code === __sandbox.SANDBOX_ERRORS.ENV_MISMATCH,
    );
    assert.equal(existsSync(join(root, 'leak')), false);
  } finally {
    forceRemove(root);
    forceRemove(scratchRoot);
  }
});
