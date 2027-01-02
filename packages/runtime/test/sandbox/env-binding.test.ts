import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  ENV_SYSTEM_PATH_ENTRIES, ENV_BINDING_LAYOUTS, ENV_BINDING_VARS,
  normalizeEnvBinding, resolveEnvBinding, buildEnvVars, assertExecutableInside,
  createProviderRegistry, createSandboxGateway, createJustBashProvider, createMontyProvider,
  SandboxError, SANDBOX_ERRORS, JUST_BASH_PROVIDER_ID, MONTY_PROVIDER_ID,
} from '../../dist/sandbox/index.js';
import type { EnvBinding, EnvironmentResolver, SandboxProvider } from '../../dist/sandbox/index.js';
import { executeEffect, EFFECT_ERRORS } from '../../dist/agent/index.js';

const KEY = 'a1'.repeat(32);
const SKILL = 's'.repeat(64);
const MANIFEST = 'm'.repeat(64);
const ROOT = `/var/lib/operon/envs/${KEY}`;

const isCode = (code: string) => (err: unknown): boolean => err instanceof SandboxError && err.code === code;

function binding(overrides: Record<string, unknown> = {}): EnvBinding {
  return normalizeEnvBinding({
    key: KEY,
    root: ROOT,
    layout: 'venv',
    manifestDigest: MANIFEST,
    skillDigest: SKILL,
    pathEntries: [`${ROOT}/python/venv/bin`, `${ROOT}/bin`],
    vars: { VIRTUAL_ENV: `${ROOT}/python/venv`, PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' },
    ...overrides,
  });
}

function resolverFor(value: unknown): EnvironmentResolver {
  return { resolve: () => value as EnvBinding | null };
}

test('environment bindings normalize to a frozen closed shape', () => {
  const normalized = binding();
  assert.equal(normalized.key, KEY);
  assert.equal(normalized.root, ROOT);
  assert.equal(normalized.layout, 'venv');
  assert.deepEqual([...normalized.pathEntries], [`${ROOT}/python/venv/bin`, `${ROOT}/bin`]);
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(Object.isFrozen(normalized.pathEntries), true);
  assert.equal(Object.isFrozen(normalized.vars), true);
  assert.deepEqual([...ENV_SYSTEM_PATH_ENTRIES], ['/usr/local/bin', '/usr/bin', '/bin']);
  assert.deepEqual([...ENV_BINDING_LAYOUTS], ['node_modules', 'venv', 'conda', 'pipx', 'mixed']);
  assert.equal(ENV_BINDING_VARS.includes('PATH'), false);
});

test('malformed bindings are refused field by field', () => {
  assert.throws(() => normalizeEnvBinding(null), isCode(SANDBOX_ERRORS.ENV_INVALID));
  assert.throws(() => normalizeEnvBinding([]), isCode(SANDBOX_ERRORS.ENV_INVALID));
  const bad: Array<Record<string, unknown>> = [
    { key: '' },
    { root: 'relative/root' },
    { layout: 'wheel' },
    { manifestDigest: '' },
    { skillDigest: 7 },
    { pathEntries: 'not-an-array' },
    { pathEntries: ['relative/bin'] },
    { pathEntries: ['/etc/bin'] },
    { pathEntries: [`${ROOT}/../escape`] },
    { vars: null },
    { vars: { PATH: '/usr/bin' } },
    { vars: { SECRET: 'value' } },
    { vars: { VIRTUAL_ENV: 7 } },
    { vars: { VIRTUAL_ENV: '/tmp/venv' } },
    { vars: { CONDA_PREFIX: `/tmp/conda` } },
    { vars: { VIRTUAL_ENV: `${ROOT}/python/venv`, CONDA_PREFIX: `${ROOT}/conda` } },
  ];
  for (const patch of bad) {
    assert.throws(
      () => normalizeEnvBinding({
        key: KEY, root: ROOT, layout: 'venv', manifestDigest: MANIFEST, skillDigest: SKILL,
        pathEntries: [`${ROOT}/bin`], vars: {}, ...patch,
      }),
      isCode(SANDBOX_ERRORS.ENV_INVALID),
      `patch ${JSON.stringify(patch)} must be refused`,
    );
  }
  assert.throws(
    () => normalizeEnvBinding({ ...binding(), key: 'b'.repeat(64) }, KEY),
    isCode(SANDBOX_ERRORS.ENV_INVALID),
  );
});

test('resolving a binding fails closed on missing resolver, missing environment and digest mismatch', () => {
  const request = { opId: 'op', command: ['python', 'x.py'], environment: { key: KEY }, skillDigest: SKILL };
  assert.throws(() => resolveEnvBinding({ opId: 'op', command: ['python'] }, resolverFor(binding())),
    isCode(SANDBOX_ERRORS.ENV_INVALID));
  assert.throws(() => resolveEnvBinding(null, resolverFor(binding())), isCode(SANDBOX_ERRORS.ENV_INVALID));
  assert.throws(() => resolveEnvBinding(request, null), isCode(SANDBOX_ERRORS.ENV_INVALID));
  assert.throws(() => resolveEnvBinding(request, {} as never), isCode(SANDBOX_ERRORS.ENV_INVALID));
  assert.throws(() => resolveEnvBinding(request, { resolve: () => { throw new Error('store offline'); } }),
    isCode(SANDBOX_ERRORS.ENV_INVALID));
  assert.throws(() => resolveEnvBinding(request, resolverFor(null)), (err: unknown) =>
    err instanceof SandboxError && err.code === SANDBOX_ERRORS.ENV_MISSING && err.details.key === KEY);
  assert.throws(() => resolveEnvBinding(request, resolverFor({ ...binding(), key: 'c'.repeat(64) })),
    isCode(SANDBOX_ERRORS.ENV_INVALID));
  assert.throws(() => resolveEnvBinding({ ...request, skillDigest: 't'.repeat(64) }, resolverFor(binding())),
    (err: unknown) => err instanceof SandboxError
      && err.code === SANDBOX_ERRORS.ENV_MISMATCH
      && err.details.requestSkillDigest === 't'.repeat(64));
  const matched = resolveEnvBinding(request, resolverFor(binding()));
  assert.equal(matched.key, KEY);
  const digestless = resolveEnvBinding({ opId: 'op', command: ['true'], environment: { key: KEY } }, resolverFor(binding()));
  assert.equal(digestless.skillDigest, SKILL);
});

test('the built environment has an ordered PATH, a scratch home and no host variables', () => {
  const b = binding();
  const vars = buildEnvVars(b, '/run/operon/scratch-1');
  assert.equal(vars.PATH, `${ROOT}/python/venv/bin:${ROOT}/bin:/usr/local/bin:/usr/bin:/bin`);
  assert.equal(vars.HOME, '/run/operon/scratch-1');
  assert.equal(vars.TMPDIR, '/run/operon/scratch-1');
  assert.equal(vars.LANG, 'C.UTF-8');
  assert.equal(vars.TZ, 'UTC');
  assert.equal(vars.PYTHONNOUSERSITE, '1');
  assert.equal(vars.PYTHONDONTWRITEBYTECODE, '1');
  assert.equal(vars.VIRTUAL_ENV, `${ROOT}/python/venv`);
  assert.equal('CONDA_PREFIX' in vars, false);
  assert.equal(Object.isFrozen(vars), true);
  assert.equal('AWS_SECRET_ACCESS_KEY' in vars, false);
  assert.throws(() => buildEnvVars(b, 'relative/scratch'), isCode(SANDBOX_ERRORS.ENV_INVALID));
  assert.throws(() => buildEnvVars(b, ''), isCode(SANDBOX_ERRORS.ENV_INVALID));
  assert.throws(() => buildEnvVars({} as never, '/tmp/s'), isCode(SANDBOX_ERRORS.ENV_INVALID));

  const conda = binding({ layout: 'conda', vars: { CONDA_PREFIX: `${ROOT}/conda` } });
  const condaVars = buildEnvVars(conda, '/tmp/scratch-2');
  assert.equal(condaVars.CONDA_PREFIX, `${ROOT}/conda`);
  assert.equal('VIRTUAL_ENV' in condaVars, false);
});

test('executables must resolve inside the environment root or fixed system directories', () => {
  const b = binding();
  assert.equal(assertExecutableInside(b, 'python'), `${ROOT}/python/venv/bin/python`);
  // Bare names resolve in PATH order: the first entry that holds them wins.
  assert.equal(assertExecutableInside(b, 'sh'), `${ROOT}/python/venv/bin/sh`);
  assert.equal(assertExecutableInside(binding({ pathEntries: [`${ROOT}/bin`], vars: {} }), 'sh'), `${ROOT}/bin/sh`);
  assert.equal(assertExecutableInside(b, `${ROOT}/bin/tool`), `${ROOT}/bin/tool`);
  assert.equal(assertExecutableInside(b, '/bin/sh'), '/bin/sh');
  assert.equal(assertExecutableInside(b, '/usr/bin/env'), '/usr/bin/env');

  const outside = ['.', './tool', '../tool', `${ROOT}/../other/tool`, '/etc/passwd', '/usr/sbin/../../etc/passwd', '..'];
  for (const argv0 of outside) {
    assert.throws(() => assertExecutableInside(b, argv0), isCode(SANDBOX_ERRORS.ENV_EXEC_OUTSIDE), argv0);
  }
  for (const argv0 of ['', 'bad\0name', 'back\\slash', 7]) {
    assert.throws(() => assertExecutableInside(b, argv0 as string), isCode(SANDBOX_ERRORS.ENV_INVALID), String(argv0));
  }

  const empty = binding({ pathEntries: [], vars: {} });
  assert.equal(assertExecutableInside(empty, 'python'), '/usr/local/bin/python');
  assert.throws(() => assertExecutableInside({} as never, 'python'), isCode(SANDBOX_ERRORS.ENV_INVALID));
});

test('providers describe themselves honestly and the registry validates the answer', () => {
  const registry = createProviderRegistry();
  const bare: SandboxProvider = { run: async () => ({ exitCode: 0 }) };
  const malformed: SandboxProvider = { run: async () => ({ exitCode: 0 }), describe: () => ({ providerId: 'x' }) as never };
  registry.register('bare', bare);
  registry.register('malformed', malformed);
  registry.register(JUST_BASH_PROVIDER_ID, createJustBashProvider());
  registry.register(MONTY_PROVIDER_ID, createMontyProvider());
  registry.freeze();

  assert.equal(registry.describe('bare'), null);
  assert.throws(() => registry.describe('malformed'), isCode(SANDBOX_ERRORS.ENV_INVALID));
  assert.throws(() => registry.describe('ghost'), isCode(SANDBOX_ERRORS.PROVIDER_UNKNOWN));

  const justBash = registry.describe(JUST_BASH_PROVIDER_ID);
  assert.deepEqual(justBash, {
    providerId: JUST_BASH_PROVIDER_ID, capabilities: ['shell', 'fs'],
    filesystem: 'memory', envBinding: false, network: false,
  });
  assert.equal(Object.isFrozen(justBash), true);
  assert.equal(registry.describe(MONTY_PROVIDER_ID)?.filesystem, 'memory');
  assert.equal(registry.describe(MONTY_PROVIDER_ID)?.envBinding, false);

  const overlayRegistry = createProviderRegistry();
  overlayRegistry.register(JUST_BASH_PROVIDER_ID, createJustBashProvider({ rootDir: ROOT }));
  overlayRegistry.freeze();
  assert.equal(overlayRegistry.describe(JUST_BASH_PROVIDER_ID)?.filesystem, 'overlay');
});

test('a bound request is refused on providers without a rootfs environment binding', async () => {
  const request = { opId: 'op', command: ['python', 'x.py'], skillDigest: SKILL, environment: { key: KEY } };

  let bareCalls = 0;
  const registry = createProviderRegistry();
  registry.register('bare', { run: async () => { bareCalls += 1; return { exitCode: 0 }; } });
  registry.register('overlay', {
    run: async () => ({ exitCode: 0 }),
    describe: () => ({ providerId: 'overlay', capabilities: [], filesystem: 'overlay', envBinding: true, network: false }),
  });
  registry.register(JUST_BASH_PROVIDER_ID, createJustBashProvider());
  registry.register(MONTY_PROVIDER_ID, createMontyProvider());
  registry.freeze();

  for (const providerId of ['bare', 'overlay', JUST_BASH_PROVIDER_ID, MONTY_PROVIDER_ID]) {
    const gateway = createSandboxGateway({ registry, providerId, declaredTier: 'J+D', available: ['J+D'] });
    await assert.rejects(gateway.run(request), (err: unknown) =>
      err instanceof SandboxError && err.code === SANDBOX_ERRORS.ENV_UNSUPPORTED && err.details.providerId === providerId);
  }
  assert.equal(bareCalls, 0);

  // The same provider keeps serving unbound requests.
  const unbound = createSandboxGateway({ registry, providerId: 'bare', declaredTier: 'J+D', available: ['J+D'] });
  assert.equal((await unbound.run({ opId: 'op', command: ['echo'] })).exitCode, 0);
  assert.equal(bareCalls, 1);
});

test('a rootfs provider with envBinding receives the validated environment request', async () => {
  let received: Record<string, unknown> | null = null;
  const registry = createProviderRegistry();
  registry.register('rootfs', {
    run: async (request) => {
      received = request as Record<string, unknown>;
      return { exitCode: 0, stdout: 'ok' };
    },
    describe: () => ({ providerId: 'rootfs', capabilities: ['shell'], filesystem: 'rootfs', envBinding: true, network: false }),
  });
  registry.freeze();
  const gateway = createSandboxGateway({ registry, providerId: 'rootfs', declaredTier: 'J+D', available: ['J+D'] });
  const result = await gateway.run({
    opId: 'op', command: ['python', 'x.py'], skillDigest: SKILL, environment: { key: KEY },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.providerId, 'rootfs');
  assert.deepEqual(received!.environment, { key: KEY });
  assert.equal(received!.skillDigest, SKILL);
});

test('an effect carrying environmentKey fills the request field and refuses malformed keys', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const ports = {
    sandbox: {
      run: async (request: Record<string, unknown>) => {
        seen.push(request);
        return { exitCode: 0, stdoutBytes: new Uint8Array(), stderrBytes: new Uint8Array() };
      },
    },
    workflow: {},
    oak: {},
  } as never;

  const ok = await executeEffect(ports, {
    type: 'run', opId: 'op-1', command: ['python', 'x.py'], skillDigest: SKILL, environmentKey: KEY,
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(seen[0]!.environment, { key: KEY });
  assert.equal(seen[0]!.opId, 'op-1');
  assert.equal(seen[0]!.skillDigest, SKILL);

  const plain = await executeEffect(ports, { type: 'run', opId: 'op-2', command: ['echo'] });
  assert.equal(plain.ok, true);
  assert.equal('environment' in seen[1]!, false);

  for (const environmentKey of ['short', KEY.toUpperCase(), 42, null]) {
    const rejected = await executeEffect(ports, { type: 'run', opId: 'op-3', command: ['echo'], environmentKey });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, EFFECT_ERRORS.E_EFFECT_INVALID);
  }
  assert.equal(seen.length, 2);
});

test('the environment-bound sandbox path never reads or writes process.env', () => {
  const source = (relativePath: string): string =>
    readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');
  for (const file of ['env.ts', 'request.ts', 'registry.ts', 'gateway.ts', 'container-provider.ts']) {
    assert.equal(/process\.env/.test(source(`../../src/sandbox/${file}`)), false, `${file} must not touch process.env`);
  }
  const write = /(?:process\.env(?:\.[\w$]+|\[[^\]]+\])?\s*=(?!=)|delete\s+process\.env|Object\.assign\(\s*process\.env)/;
  assert.equal(write.test(source('../../src/agent/execute.ts')), false, 'execute.ts must not write process.env');
  const ows = source('../../src/workflow/ows-process.ts');
  assert.equal(write.test(ows), false, 'ows-process.ts may read process.env but never write it');
});
