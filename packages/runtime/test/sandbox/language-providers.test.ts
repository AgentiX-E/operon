import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createJustBashProvider, createMontyProvider, createProviderRegistry, createSandboxGateway,
  justBashCommandLine, justBashLimits, montyLimits, montySourceOf, providerTierClass,
  resolveProviderAdmission, shellJoin, snapshotVirtualFiles,
  SandboxError, SANDBOX_ERRORS, PROVIDER_TIERS, assertProviderTier, JUST_BASH_PROVIDER_ID,
  MONTY_PROVIDER_ID, MONTY_DEFAULT_LIMITS, JUST_BASH_DEFAULT_LIMITS,
} from '../../dist/sandbox/index.js';
import type { MontyPoolLike, SandboxProvider } from '../../dist/sandbox/index.js';

const isCode = (code: string) => (err: unknown): boolean => err instanceof SandboxError && err.code === code;

test('provider tiers map M onto the J admission class and select deterministically', () => {
  assert.deepEqual([...PROVIDER_TIERS], ['M', 'J', 'J+D', 'J+D+R']);
  assert.equal(assertProviderTier('M'), 'M');
  assert.throws(() => assertProviderTier('J+R'), RangeError);
  assert.equal(providerTierClass('M'), 'J');
  assert.equal(providerTierClass('J'), 'J');
  assert.equal(providerTierClass('J+D'), 'J+D');
  assert.equal(providerTierClass('J+D+R'), 'J+D+R');

  const providers = [
    { providerId: 'bash', tier: 'J' as const },
    { providerId: 'monty', tier: 'M' as const },
  ];
  const preferred = resolveProviderAdmission({
    declared: 'J', available: ['J'], profile: 'development', providers,
  });
  assert.equal(preferred.effectiveTier, 'J');
  assert.equal(preferred.providerId, 'monty');
  assert.equal(preferred.providerTier, 'M');

  const onlyBash = resolveProviderAdmission({
    declared: 'J', available: ['J'], profile: 'development', providers: [{ providerId: 'bash', tier: 'J' }],
  });
  assert.equal(onlyBash.providerId, 'bash');

  const lexicographic = resolveProviderAdmission({
    declared: 'J', available: ['J'], profile: 'development',
    providers: [
      { providerId: 'beta', tier: 'M' },
      { providerId: 'alpha', tier: 'M' },
    ],
  });
  assert.equal(lexicographic.providerId, 'alpha');

  assert.throws(() => resolveProviderAdmission({
    declared: 'J+D', available: ['J+D'], providers: [{ providerId: 'm', tier: 'M' }],
  }), isCode(SANDBOX_ERRORS.UNAVAILABLE));
  assert.throws(() => resolveProviderAdmission({
    declared: 'J', available: ['J'], profile: 'production', providers: [{ providerId: 'm', tier: 'M' }],
  }), isCode(SANDBOX_ERRORS.TIER_NOT_PRODUCTION));

  assert.throws(() => resolveProviderAdmission({ declared: 'J', available: ['J'], providers: [] as never }), TypeError);
  assert.throws(() => resolveProviderAdmission({ declared: 'J', available: ['J'], providers: null as never }), TypeError);
  assert.throws(() => resolveProviderAdmission({ declared: 'J', available: ['J'], providers: [null as never] }), TypeError);
  assert.throws(() => resolveProviderAdmission({
    declared: 'J', available: ['J'], providers: [{ providerId: '', tier: 'J' }],
  }), TypeError);
  assert.throws(() => resolveProviderAdmission({
    declared: 'J', available: ['J'],
    providers: [{ providerId: 'a', tier: 'J' }, { providerId: 'a', tier: 'M' }],
  }), TypeError);
  assert.throws(() => resolveProviderAdmission({
    declared: 'J', available: ['J'], providers: [{ providerId: 'a', tier: 'X' as never }],
  }), RangeError);
});

test('shell quoting and command line extraction preserve scripts', () => {
  assert.equal(shellJoin(['echo', 'hello']), 'echo hello');
  assert.equal(shellJoin(['echo', 'a b', "it's", '']), "echo 'a b' 'it'\\''s' ''");
  assert.equal(justBashCommandLine(['bash', '-c', "echo '$HOME' \"x\""]), "echo '$HOME' \"x\"");
  assert.equal(justBashCommandLine(['sh', '-c', 'echo ok']), 'echo ok');
  assert.equal(justBashCommandLine(['-c', 'echo ok']), 'echo ok');
  assert.equal(justBashCommandLine(['echo', 'a b']), "echo 'a b'");
});

test('limit maps copy the closed vocabulary and ignore malformed values', () => {
  const defaults = JUST_BASH_DEFAULT_LIMITS;
  const mapped = justBashLimits({
    maxCommandCount: 12, maxLoopIterations: -1, maxCallDepth: Number.NaN, wallMs: 250,
    maxMemory: 'x', maxSourceBytes: 100,
  }, defaults);
  assert.equal(mapped.maxCommandCount, 12);
  assert.equal(mapped.maxExecutionTimeMs, 250);
  assert.equal(mapped.maxSourceBytes, 100);
  assert.equal(mapped.maxLoopIterations, defaults.maxLoopIterations);
  assert.equal(mapped.maxCallDepth, defaults.maxCallDepth);
  assert.equal('wallMs' in mapped, false);
  const monty = montyLimits({ wallMs: 500, memoryBytes: 1024, maxRecursionDepth: 10, maxMemory: 2048 }, MONTY_DEFAULT_LIMITS);
  assert.equal(monty.maxFeedDurationSecs, 0.5);
  assert.equal(monty.maxMemory, 1024);
  assert.equal(monty.maxRecursionDepth, 10);
  const montyFallback = montyLimits({ maxMemory: 4096, maxFeedDurationSecs: -3 }, MONTY_DEFAULT_LIMITS);
  assert.equal(montyFallback.maxMemory, 4096);
  assert.equal(montyFallback.maxFeedDurationSecs, MONTY_DEFAULT_LIMITS.maxFeedDurationSecs);
});

test('just-bash provider executes scripts deterministically with artifacts and stdin', async () => {
  assert.throws(() => createJustBashProvider(null as never), TypeError);
  assert.throws(() => createJustBashProvider([] as never), TypeError);
  assert.throws(() => createJustBashProvider({ mountPoint: 'relative' }), TypeError);

  const provider = createJustBashProvider({ files: { '/workspace/seed.txt': 'seed\n' } });
  const request = { opId: 'op-1', command: ['bash', '-c', 'cat /workspace/seed.txt; echo hi > /workspace/out.txt; echo done'] };
  const first = await provider.run(request);
  const second = await provider.run(request);
  assert.equal(first.exitCode, 0);
  assert.equal(first.stdout, 'seed\ndone\n');
  assert.equal(first.stderr, '');
  assert.equal(first.attestation, second.attestation);
  assert.deepEqual(first.artifacts, second.artifacts);
  const artifacts = first.artifacts as Array<{ path: string; digest: string }>;
  assert.deepEqual(artifacts.map((entry) => entry.path), ['/workspace/out.txt', '/workspace/seed.txt']);
  assert.equal(typeof first.sbomDigest, 'string');

  const piped = await provider.run({ opId: 'op-2', command: ['bash', '-c', 'cat'], stdinBytes: 'from-stdin' });
  assert.equal(piped.stdout, 'from-stdin');
  const bytesPiped = await provider.run({ opId: 'op-3', command: ['bash', '-c', 'cat'], stdinBytes: Buffer.from('bytes') });
  assert.equal(bytesPiped.stdout, 'bytes');

  const limited = await createJustBashProvider({ limits: { maxCommandCount: 10, maxLoopIterations: 10 } })
    .run({ opId: 'op-4', command: ['bash', '-c', 'i=0; while true; do i=$((i+1)); echo $i; done'] });
  assert.equal(limited.exitCode, 126);
  assert.match(limited.stderr as string, /too many commands/);

  const errorCase = await createJustBashProvider().run({ opId: 'op-5', command: ['bash', '-c', 'exit 3'] });
  assert.equal(errorCase.exitCode, 3);
});

test('just-bash provider enforces capabilities, mounts and network policy', async () => {
  const provider = createJustBashProvider();
  await assert.rejects(provider.run({
    opId: 'op', command: ['echo', 'x'], capabilities: ['python-runtime'],
  }), (err: unknown) => err instanceof SandboxError
    && err.code === SANDBOX_ERRORS.CAPABILITY_MISSING
    && err.details.missing === 'python-runtime'
    && err.details.reason === 'monty-unavailable'
    && err.details.suggestedTier === 'J+D');
  await assert.rejects(provider.run({
    opId: 'op', command: ['echo', 'x'], capabilities: ['gpu'],
  }), (err: unknown) => err instanceof SandboxError
    && err.code === SANDBOX_ERRORS.CAPABILITY_MISSING && err.details.reason === 'provider-capability');
  await assert.rejects(provider.run({
    opId: 'op', command: ['echo', 'x'], mounts: ['/workspace'],
  }), isCode(SANDBOX_ERRORS.MOUNT_UNKNOWN));
  await assert.rejects(provider.run({
    opId: 'op', command: ['echo', 'x'], network: 'packages',
  }), isCode(SANDBOX_ERRORS.NETWORK_UNSUPPORTED));

  const root = mkdtempSync(join(tmpdir(), 'operon-just-bash-'));
  try {
    writeFileSync(join(root, 'host.txt'), 'host-data\n');
    const mounted = createJustBashProvider({ rootDir: root, mountPoint: '/workspace' });
    const read = await mounted.run({
      opId: 'op', command: ['bash', '-c', 'cat /workspace/host.txt'], mounts: ['/workspace'],
    });
    assert.equal(read.stdout, 'host-data\n');
    const write = await mounted.run({
      opId: 'op', command: ['bash', '-c', 'echo sandbox > /workspace/new.txt; cat /workspace/new.txt'], mounts: ['/workspace'],
    });
    assert.equal(write.stdout, 'sandbox\n');
    assert.deepEqual(readdirSync(root).sort(), ['host.txt']);
    assert.equal(readFileSync(join(root, 'host.txt'), 'utf8'), 'host-data\n');
    await assert.rejects(mounted.run({
      opId: 'op', command: ['echo', 'x'], mounts: ['/elsewhere'],
    }), isCode(SANDBOX_ERRORS.MOUNT_UNKNOWN));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const server = createServer((_req, res) => { res.end('hello-net'); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  try {
    const networked = createJustBashProvider({
      network: { allowedUrlPrefixes: [`http://127.0.0.1:${port}`], allowedMethods: ['GET'] },
    });
    const fetched = await networked.run({
      opId: 'op', command: ['bash', '-c', `curl -s http://127.0.0.1:${port}/`], network: 'packages',
    });
    assert.equal(fetched.stdout, 'hello-net');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('snapshotVirtualFiles tolerates unreadable entries and hashes bytes', async () => {
  const fs = {
    async readdir(path: string): Promise<string[]> {
      if (path === '/bad') throw new Error('nope');
      if (path !== '/') return [];
      return ['dir', 'statfail', 'readfail', 'file.txt'];
    },
    async stat(path: string): Promise<{ isDirectory: boolean }> {
      if (path === '/statfail') throw new Error('gone');
      return { isDirectory: path === '/dir' };
    },
    async readFileBuffer(path: string): Promise<Uint8Array> {
      if (path === '/readfail') throw new Error('unreadable');
      return Buffer.from('abc');
    },
  };
  const entries = await snapshotVirtualFiles(fs, '/bad');
  assert.deepEqual(entries, []);
  const snap = await snapshotVirtualFiles(fs, '/');
  assert.deepEqual(snap.map((entry) => entry.path), ['/file.txt', '/readfail']);
  assert.notEqual(snap[0]!.digest, snap[1]!.digest);
});

test('just-bash provider passes through the gateway with provider admission and degradation audit', async () => {
  const registry = createProviderRegistry();
  registry.register(JUST_BASH_PROVIDER_ID, createJustBashProvider());
  registry.register(MONTY_PROVIDER_ID, {
    run: async () => ({ exitCode: 0, stdout: 'monty' }),
  });
  registry.freeze();

  const degraded = createSandboxGateway({
    registry,
    declaredTier: 'J+D',
    available: ['J'],
    profile: 'development',
    providers: [
      { providerId: JUST_BASH_PROVIDER_ID, tier: 'J' },
      { providerId: MONTY_PROVIDER_ID, tier: 'M' },
    ],
  });
  const result = await degraded.run({ opId: 'op', command: ['echo', 'hi'] });
  assert.equal(result.exitCode, 0);
  assert.equal(result.providerId, MONTY_PROVIDER_ID);
  assert.equal(result.checks.effectiveTier, 'J');
  assert.equal(result.checks.degraded, true);
  assert.equal(result.checks['degrade.decision'], 'development-fallback');
  assert.equal(result.checks['degrade.missing'], null);
  assert.equal(result.checks['degrade.suggestedTier'], 'J+D');

  const onlyBash = createSandboxGateway({
    registry,
    declaredTier: 'J',
    available: ['J'],
    profile: 'development',
    providers: [{ providerId: JUST_BASH_PROVIDER_ID, tier: 'J' }],
  });
  await assert.rejects(onlyBash.run({
    opId: 'op', command: ['echo', 'hi'], capabilities: ['python-runtime'],
  }), (err: unknown) => err instanceof SandboxError
    && err.code === SANDBOX_ERRORS.CAPABILITY_MISSING
    && err.details.reason === 'monty-unavailable'
    && err.details.missing === 'python-runtime'
    && err.details.suggestedTier === 'J+D');
  const ok = await onlyBash.run({ opId: 'op', command: ['echo', 'hi'] });
  assert.equal(ok.providerId, JUST_BASH_PROVIDER_ID);
  assert.equal(ok.checks.degraded, false);
  assert.equal('degrade.decision' in ok.checks, false);

  assert.throws(() => createSandboxGateway({
    registry, providers: [{ providerId: 'ghost', tier: 'J+D' }],
  }), isCode(SANDBOX_ERRORS.PROVIDER_UNKNOWN));
  assert.throws(() => createSandboxGateway({ registry }), TypeError);
});

test('monty provider source extraction and validation', () => {
  assert.equal(montySourceOf(['python3', '-c', 'print(1)']), 'print(1)');
  assert.equal(montySourceOf(['python', '-c', 'print(2)']), 'print(2)');
  assert.equal(montySourceOf(['-c', 'print(3)']), 'print(3)');
  assert.equal(montySourceOf(['print(4)']), 'print(4)');
  assert.throws(() => montySourceOf(['echo', 'hi']), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  assert.throws(() => createMontyProvider(null as never), TypeError);
  assert.throws(() => createMontyProvider([] as never), TypeError);
});

test('monty provider runs deterministic python with resource and capability refusals', async () => {
  const provider = createMontyProvider({ maxProcesses: 1 });
  try {
    const request = {
      opId: 'op-1',
      command: ['python3', '-c', 'import time, random\nprint(time.time(), random.random(), 6*7)'],
      capabilities: ['python-runtime'],
    };
    const first = await provider.run(request);
    const second = await provider.run(request);
    assert.equal(first.exitCode, 0);
    assert.equal(first.stderr, '');
    assert.equal(first.stdout, second.stdout);
    assert.equal(first.attestation, second.attestation);
    assert.match(first.stdout as string, /0\.0 0\.63942/);
    assert.deepEqual(first.artifacts, []);

    const failing = await provider.run({ opId: 'op-2', command: ['python3', '-c', '1/0'] });
    assert.equal(failing.exitCode, 1);
    assert.match(failing.stderr as string, /ZeroDivisionError/);

    const syntax = await provider.run({ opId: 'op-3', command: ['python3', '-c', 'def f(:'] });
    assert.equal(syntax.exitCode, 1);
    assert.match(syntax.stderr as string, /SyntaxError/);

    const timeout = await provider.run({
      opId: 'op-4', command: ['python3', '-c', 'while True:\n  pass'], limits: { wallMs: 100 },
    });
    assert.equal(timeout.exitCode, 124);
    assert.match(timeout.stderr as string, /TimeoutError/);

    await assert.rejects(provider.run({
      opId: 'op-5', command: ['print(1)'], capabilities: ['gpu'],
    }), (err: unknown) => err instanceof SandboxError
      && err.code === SANDBOX_ERRORS.CAPABILITY_MISSING && err.details.reason === 'provider-capability');
    await assert.rejects(provider.run({
      opId: 'op-5', command: ['print(1)'], mounts: ['/work'],
    }), isCode(SANDBOX_ERRORS.MOUNT_UNKNOWN));
    await assert.rejects(provider.run({
      opId: 'op-5', command: ['print(1)'], network: 'packages',
    }), isCode(SANDBOX_ERRORS.NETWORK_UNSUPPORTED));
  } finally {
    await provider.close();
    await provider.close();
  }
});

test('monty provider maps pool failures and injected sessions to named outcomes', async () => {
  let attempts = 0;
  const unavailable = createMontyProvider({
    createPool: async () => {
      attempts += 1;
      throw new Error('spawn monty ENOENT');
    },
  });
  await assert.rejects(unavailable.run({ opId: 'op', command: ['print(1)'] }),
    (err: unknown) => err instanceof SandboxError
      && err.code === SANDBOX_ERRORS.CAPABILITY_MISSING
      && err.details.missing === 'python-runtime'
      && err.details.suggestedTier === 'J+D'
      && err.details.reason === 'monty-unavailable'
      && /ENOENT/.test(String(err.details.cause)));
  await assert.rejects(unavailable.run({ opId: 'op', command: ['print(1)'] }), isCode(SANDBOX_ERRORS.CAPABILITY_MISSING));
  assert.equal(attempts, 2);
  await unavailable.close();

  let closed = 0;
  const fakePool = (behavior: (options?: Record<string, unknown>) => Promise<unknown>): MontyPoolLike => ({
    async checkout(options) {
      assert.equal(typeof options?.limits, 'object');
      return {
        feedRun: async (code: string, feed?: Record<string, unknown>) => {
          assert.equal(typeof code, 'string');
          const print = feed?.printCallback as (stream: 'stdout' | 'stderr', text: string) => void;
          print('stdout', 'out:');
          print('stderr', 'err:');
          return behavior(options);
        },
        close: async () => {
          closed += 1;
          throw new Error('close refused');
        },
      };
    },
    close: async () => { closed += 1; },
  });

  const injected = createMontyProvider({ createPool: async () => fakePool(async () => 7), deterministic: false });
  const ok = await injected.run({ opId: 'op', command: ['print(7)'], limits: { memoryBytes: 100 } });
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.stdout, 'out:');
  assert.equal(ok.stderr, 'err:');
  assert.equal(closed, 1);
  await injected.close();
  assert.equal(closed, 2);

  class MontyRuntimeError extends Error {}
  const timedOut = createMontyProvider({
    createPool: async () => fakePool(async () => { throw new MontyRuntimeError('TimeoutError: feed time limit'); }),
  });
  const timeoutResult = await timedOut.run({ opId: 'op', command: ['print(1)'] });
  assert.equal(timeoutResult.exitCode, 124);
  assert.match(timeoutResult.stderr as string, /TimeoutError/);
  await timedOut.close();

  const crashed = createMontyProvider({
    createPool: async () => fakePool(async () => { throw new Error('worker died'); }),
  });
  const crashResult = await crashed.run({ opId: 'op', command: ['print(1)'] });
  assert.equal(crashResult.exitCode, 1);
  assert.match(crashResult.stderr as string, /worker died/);
  await crashed.close();

  const thrown = createMontyProvider({
    createPool: async () => fakePool(async () => { throw 'string failure'; }),
  });
  const thrownResult = await thrown.run({ opId: 'op', command: ['print(1)'] });
  assert.equal(thrownResult.exitCode, 1);
  assert.equal(thrownResult.stderr, 'err:Error: string failure');
  await thrown.close();

  const poolCloseThrows = createMontyProvider({
    createPool: async () => ({
      ...fakePool(async () => 1),
      close: async () => { throw new Error('pool close refused'); },
    }),
  });
  await poolCloseThrows.run({ opId: 'op', command: ['print(1)'] });
  await poolCloseThrows.close();

  const defaults = createMontyProvider();
  try {
    const defaultRun = await defaults.run({ opId: 'op-default', command: ['print(41)'] });
    assert.equal(defaultRun.exitCode, 0);
    assert.equal(String(defaultRun.stdout).trim(), '41');
  } finally {
    await defaults.close();
  }

  const checkoutTimeout = createMontyProvider({
    createPool: async () => ({
      checkout: async () => { throw new Error('checkout timeout'); },
      close: async () => {},
    }),
  });
  const checkoutResult = await checkoutTimeout.run({ opId: 'op', command: ['print(1)'] });
  assert.equal(checkoutResult.exitCode, 124);
  await checkoutTimeout.close();

  const checkoutFail = createMontyProvider({
    createPool: async () => ({
      checkout: async () => { throw new Error('worker refused'); },
      close: async () => {},
    }),
  });
  const refused = await checkoutFail.run({ opId: 'op', command: ['print(1)'] });
  assert.equal(refused.exitCode, 1);
  await checkoutFail.close();

  const neverStarted = createMontyProvider({ createPool: async () => { throw new Error('no'); } });
  await neverStarted.close();
  await createMontyProvider().close();
});

test('just-bash provider works through the composition sandbox port', async () => {
  const { createSandboxPort } = await import('../../dist/compose/ports.js');
  const registry = createProviderRegistry();
  const provider: SandboxProvider = createJustBashProvider();
  registry.register(JUST_BASH_PROVIDER_ID, provider);
  registry.freeze();
  const port = createSandboxPort({
    registry,
    providerId: JUST_BASH_PROVIDER_ID,
    declaredTier: 'J',
    available: ['J'],
    profile: 'development',
    providers: [{ providerId: JUST_BASH_PROVIDER_ID, tier: 'J' }],
  });
  const result = await port.run({ opId: 'op', command: ['echo', 'via-port'] });
  assert.equal(Buffer.from(result.stdoutBytes).toString('utf8'), 'via-port\n');
  assert.equal(result.providerId, JUST_BASH_PROVIDER_ID);
});
