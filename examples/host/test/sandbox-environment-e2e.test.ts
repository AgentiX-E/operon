// Host-level end-to-end story for request-bound sandbox environments.
//
// Story: a skill has been materialized into an immutable environment directory;
// a sandbox run naming that environment must execute on a rootfs-capable
// provider with the environment mounted read-only, a per-run writable scratch
// directory, no host environment leakage, and complete cleanup afterwards.
// This suite drives the reference container provider against the real Docker
// engine with a pinned image digest and `pullPolicy: 'never'`: the image is
// prepared by the test setup (pull failure is an environment failure, never a
// silently skipped assertion).

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';

const IMAGE = 'alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc';
const KEY = 'e1'.repeat(32);
const SKILL = 'f2'.repeat(32);
const MANIFEST = 'a3'.repeat(32);

function ensureImage(): void {
  const inspect = spawnSync('docker', ['image', 'inspect', IMAGE], { encoding: 'utf8' });
  if (inspect.status === 0) return;
  const pull = spawnSync('docker', ['pull', IMAGE], { encoding: 'utf8', timeout: 180_000 });
  if (pull.status !== 0) {
    throw new Error(`docker pull ${IMAGE} failed: ${pull.stderr || pull.stdout}`);
  }
}

test('a materialized environment runs through the container provider on real Docker with a read-only mount', { timeout: 180_000 }, async () => {
  ensureImage();
  const root = mkdtempSync(join(tmpdir(), 'operon-host-env-binding-'));
  const scratchRoot = mkdtempSync(join(tmpdir(), 'operon-host-env-scratch-'));
  try {
    mkdirSync(join(root, 'bin'), { recursive: true });
    mkdirSync(join(root, 'node_modules'), { recursive: true });
    const probe = join(root, 'bin', 'probe');
    writeFileSync(probe, [
      '#!/bin/sh',
      'set -e',
      'echo bound-ok',
      'echo work-ok > /work/marker.txt',
      'cat /work/marker.txt',
      'if touch /operon/env/leak 2>/dev/null; then echo env-writable; exit 9; fi',
      'if touch /rootfs-probe 2>/dev/null; then echo rootfs-writable; exit 8; fi',
      'if chown 1000:1000 /work/marker.txt 2>/dev/null; then echo cap-kept; exit 6; fi',
      'if [ -d /sys/class/net/eth0 ]; then echo network-open; exit 7; fi',
      'exit 0',
      '',
    ].join('\n'));
    chmodSync(probe, 0o755);

    const binding = __sandbox.normalizeEnvBinding({
      key: KEY,
      root,
      layout: 'node_modules',
      manifestDigest: MANIFEST,
      skillDigest: SKILL,
      pathEntries: [join(root, 'bin')],
      vars: {},
    });
    const provider = __sandbox.createContainerSandboxProvider({
      images: { default: IMAGE },
      pullPolicy: 'never',
      scratchRoot,
      envResolver: { resolve: (key: string) => (key === KEY ? binding : null) },
    });
    assert.equal(provider.describe?.().envBinding, true);
    assert.equal(provider.describe?.().filesystem, 'rootfs');

    const registry = __sandbox.createProviderRegistry();
    registry.register(__sandbox.CONTAINER_PROVIDER_ID, provider);
    registry.freeze();
    const gateway = __sandbox.createSandboxGateway({
      registry,
      providerId: __sandbox.CONTAINER_PROVIDER_ID,
      declaredTier: 'J+D',
      available: ['J+D'],
    });

    const result = await gateway.run({
      opId: 'op-env-container',
      command: ['probe'],
      skillDigest: SKILL,
      environment: { key: KEY },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(Buffer.from(result.stdoutBytes).toString('utf8'), 'bound-ok\nwork-ok\n');
    assert.deepEqual([...readdirSync(scratchRoot)], []);

    await assert.rejects(
      gateway.run({
        opId: 'op-env-mismatch',
        command: ['probe'],
        skillDigest: 'b4'.repeat(32),
        environment: { key: KEY },
      }),
      (error: unknown) => (error as { code?: string }).code === __sandbox.SANDBOX_ERRORS.ENV_MISMATCH,
    );
    assert.equal(existsSync(join(root, 'leak')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(scratchRoot, { recursive: true, force: true });
  }
});
