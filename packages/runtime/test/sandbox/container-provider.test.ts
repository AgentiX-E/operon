import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createContainerSandboxProvider, CONTAINER_PROVIDER_ID, CONTAINER_ENV_MOUNT, CONTAINER_WORKDIR,
  normalizeEnvBinding, SandboxError, SANDBOX_ERRORS,
} from '../../dist/sandbox/index.js';
import type {
  ContainerCreateSpec, ContainerEngine, EnvBinding,
} from '../../dist/sandbox/index.js';

const KEY = 'c3'.repeat(32);
const SKILL = 'd'.repeat(64);
const MANIFEST = 'e'.repeat(64);
const ROOT = `/var/lib/operon/envs/${KEY}`;

const isCode = (code: string) => (err: unknown): boolean => err instanceof SandboxError && err.code === code;

const venvBinding = (overrides: Record<string, unknown> = {}): EnvBinding => normalizeEnvBinding({
  key: KEY,
  root: ROOT,
  layout: 'venv',
  manifestDigest: MANIFEST,
  skillDigest: SKILL,
  pathEntries: [`${ROOT}/python/venv/bin`, `${ROOT}/bin`],
  vars: { VIRTUAL_ENV: `${ROOT}/python/venv`, PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' },
  runtimes: { python: '3.11', node: null },
  ...overrides,
});

const resolverFor = (value: unknown) => ({ resolve: () => value as EnvBinding | null });

const frame = (stream: number, text: string): Buffer => {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
};

interface FakeOptions {
  readonly createError?: string;
  readonly startError?: string;
  readonly waitError?: string;
  readonly removeError?: Error;
  readonly exitCode?: number;
  readonly waitResult?: unknown;
  readonly logs?: unknown;
  readonly pull?: boolean;
  readonly pullError?: string;
}

function fakeEngine(options: FakeOptions = {}) {
  const calls = {
    specs: [] as ContainerCreateSpec[],
    removed: [] as Array<Record<string, unknown> | undefined>,
    pulls: [] as string[],
    starts: 0,
    logs: 0,
  };
  const engine: ContainerEngine = {
    async createContainer(spec) {
      calls.specs.push(spec);
      if (options.createError !== undefined) throw new Error(options.createError);
      return {
        async start() {
          calls.starts += 1;
          if (options.startError !== undefined) throw new Error(options.startError);
        },
        async wait() {
          if (options.waitError !== undefined) throw new Error(options.waitError);
          return (options.waitResult ?? { StatusCode: options.exitCode ?? 0 }) as { readonly StatusCode?: number };
        },
        async logs() {
          calls.logs += 1;
          return options.logs ?? Buffer.alloc(0);
        },
        async remove(spec) {
          calls.removed.push(spec);
          if (options.removeError !== undefined) throw options.removeError;
        },
      };
    },
    ...(options.pull === true
      ? {
        async pull(image: string) {
          calls.pulls.push(image);
          if (options.pullError !== undefined) throw new Error(options.pullError);
        },
      }
      : {}),
  };
  return { engine, calls };
}

const scratchDir = (): string => mkdtempSync(join(tmpdir(), 'operon-container-test-'));

interface FakeDaemon {
  readonly host: string;
  readonly requests: string[];
  close(): Promise<void>;
}

// A minimal Docker HTTP API double spoken to through the real dockerode
// client, so the lazily imported default engine is exercised end to end
// without depending on a host daemon.
function fakeDockerDaemon(options: { readonly pullStatus?: number; readonly logs?: Buffer } = {}): Promise<FakeDaemon> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const method = request.method ?? 'GET';
    const url = request.url ?? '/';
    requests.push(`${method} ${url}`);
    request.resume();
    request.on('end', () => {
      if (method === 'POST' && url.startsWith('/images/create')) {
        const status = options.pullStatus ?? 200;
        if (status !== 200) {
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ message: 'pull denied' }));
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(`${JSON.stringify({ status: 'Pulling' })}\n${JSON.stringify({ status: 'Done' })}\n`);
        return;
      }
      if (method === 'POST' && url.startsWith('/containers/create')) {
        response.writeHead(201, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ Id: 'fake-container' }));
        return;
      }
      if (method === 'POST' && url.startsWith('/containers/fake-container/start')) {
        response.writeHead(204);
        response.end();
        return;
      }
      if (method === 'POST' && url.startsWith('/containers/fake-container/wait')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ StatusCode: 0 }));
        return;
      }
      if (method === 'GET' && url.startsWith('/containers/fake-container/logs')) {
        response.writeHead(200, { 'content-type': 'application/octet-stream' });
        response.end(options.logs ?? frame(1, 'daemon says hi'));
        return;
      }
      if (method === 'DELETE' && url.startsWith('/containers/fake-container')) {
        response.writeHead(204);
        response.end();
        return;
      }
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ message: `unhandled ${method} ${url}` }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolve({
        host: `tcp://127.0.0.1:${address.port}`,
        requests,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

async function withDockerHost<T>(host: string, body: () => Promise<T>): Promise<T> {
  const previous = process.env.DOCKER_HOST;
  process.env.DOCKER_HOST = host;
  try {
    return await body();
  } finally {
    if (previous === undefined) delete process.env.DOCKER_HOST;
    else process.env.DOCKER_HOST = previous;
  }
}

test('container provider validates its options and describes an honest rootfs binding', () => {
  const images = { default: 'operon/node:22' };
  assert.throws(() => createContainerSandboxProvider(null as never), TypeError);
  assert.throws(() => createContainerSandboxProvider([] as never), TypeError);
  assert.throws(() => createContainerSandboxProvider({} as never), TypeError);
  assert.throws(() => createContainerSandboxProvider({ images: { default: '' } }), TypeError);
  assert.throws(() => createContainerSandboxProvider({ images: { default: 'x', python: { '3': 'img' } } }), TypeError);
  assert.throws(() => createContainerSandboxProvider({ images: { default: 'x', python: { '3.11': '' } } }), TypeError);
  assert.throws(() => createContainerSandboxProvider({ images: { default: 'x', node: 'bad' as never } }), TypeError);
  assert.throws(() => createContainerSandboxProvider({ images, network: 'packages' as never }), TypeError);
  assert.throws(() => createContainerSandboxProvider({ images, pullPolicy: 'sometimes' as never }), TypeError);
  assert.throws(() => createContainerSandboxProvider({ images, memoryBytes: 0 }), TypeError);
  assert.throws(() => createContainerSandboxProvider({ images, pidsLimit: 1.5 }), TypeError);
  assert.throws(() => createContainerSandboxProvider({ images, engine: {} as never }), TypeError);
  assert.throws(() => createContainerSandboxProvider({ images, envResolver: {} as never }), TypeError);
  assert.throws(() => createContainerSandboxProvider({ images, scratchRoot: '' }), TypeError);

  const provider = createContainerSandboxProvider({ images });
  assert.deepEqual(provider.describe?.(), {
    providerId: CONTAINER_PROVIDER_ID,
    capabilities: ['shell', 'fs'],
    filesystem: 'rootfs',
    envBinding: true,
    network: false,
  });
  assert.equal(Object.isFrozen(provider.describe?.()), true);
});

test('a bound run mounts the environment read-only, seals the container and maps the environment', async () => {
  const scratchRoot = scratchDir();
  try {
    const { engine, calls } = fakeEngine();
    const provider = createContainerSandboxProvider({
      engine,
      images: { default: 'operon/node:22', python: { '3.11': 'operon/python:3.11' } },
      envResolver: resolverFor(venvBinding()),
      memoryBytes: 268435456,
      pidsLimit: 64,
      scratchRoot,
    });
    const result = await provider.run({
      opId: 'op-1',
      command: ['python', 'script.py', '--flag'],
      skillDigest: SKILL,
      environment: { key: KEY },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(calls.specs.length, 1);
    const spec = calls.specs[0]!;
    assert.equal(spec.Image, 'operon/python:3.11');
    assert.deepEqual(spec.Cmd, [`${CONTAINER_ENV_MOUNT}/python/venv/bin/python`, 'script.py', '--flag']);
    assert.equal(spec.WorkingDir, CONTAINER_WORKDIR);
    assert.equal(spec.HostConfig.ReadonlyRootfs, true);
    assert.deepEqual(spec.HostConfig.CapDrop, ['ALL']);
    assert.deepEqual(spec.HostConfig.SecurityOpt, ['no-new-privileges']);
    assert.equal(spec.HostConfig.NetworkDisabled, true);
    assert.equal(spec.HostConfig.NetworkMode, 'none');
    assert.equal(spec.Tty, false);
    assert.equal(spec.OpenStdin, false);
    assert.equal(spec.HostConfig.Memory, 268435456);
    assert.equal(spec.HostConfig.PidsLimit, 64);
    assert.equal(spec.HostConfig.Binds.length, 2);
    assert.equal(spec.HostConfig.Binds[0], `${ROOT}:${CONTAINER_ENV_MOUNT}:ro`);
    const scratchBind = spec.HostConfig.Binds[1]!;
    assert.match(scratchBind, /:\/work:rw$/);
    const scratch = scratchBind.slice(0, -':/work:rw'.length);
    assert.ok(scratch.startsWith(scratchRoot));
    assert.equal(existsSync(scratch), false, 'scratch must be removed after the run');
    assert.deepEqual(readdirSync(scratchRoot), []);

    const env = Object.fromEntries(spec.Env.map((entry) => {
      const index = entry.indexOf('=');
      return [entry.slice(0, index), entry.slice(index + 1)];
    }));
    assert.equal(env.PATH, `${CONTAINER_ENV_MOUNT}/python/venv/bin:${CONTAINER_ENV_MOUNT}/bin:/usr/local/bin:/usr/bin:/bin`);
    assert.equal(env.HOME, CONTAINER_WORKDIR);
    assert.equal(env.TMPDIR, CONTAINER_WORKDIR);
    assert.equal(env.VIRTUAL_ENV, `${CONTAINER_ENV_MOUNT}/python/venv`);
    assert.equal(env.PYTHONDONTWRITEBYTECODE, '1');
    assert.equal(env.LANG, 'C.UTF-8');
    assert.equal(env.TZ, 'UTC');
    assert.equal('CONDA_PREFIX' in env, false);
    assert.deepEqual(calls.removed, [{ force: true }]);
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
});

test('a conda or node layout uses the default image and maps its prefix', async () => {
  const scratchRoot = scratchDir();
  try {
    const conda = normalizeEnvBinding({
      key: KEY, root: ROOT, layout: 'conda', manifestDigest: MANIFEST, skillDigest: SKILL,
      pathEntries: [`${ROOT}/conda/bin`], vars: { CONDA_PREFIX: `${ROOT}/conda` },
      runtimes: { python: '3.11', node: null },
    });
    const { engine, calls } = fakeEngine();
    const provider = createContainerSandboxProvider({
      engine, images: { default: 'operon/base:1' }, envResolver: resolverFor(conda), scratchRoot,
    });
    await provider.run({ opId: 'op', command: ['python', '-V'], environment: { key: KEY } });
    const spec = calls.specs[0]!;
    assert.equal(spec.Image, 'operon/base:1');
    assert.ok(spec.Env.includes(`CONDA_PREFIX=${CONTAINER_ENV_MOUNT}/conda`));
    assert.ok(spec.Env.includes(`PATH=${CONTAINER_ENV_MOUNT}/conda/bin:/usr/local/bin:/usr/bin:/bin`));

    const nodeOnly = normalizeEnvBinding({
      key: KEY, root: ROOT, layout: 'node_modules', manifestDigest: MANIFEST, skillDigest: SKILL,
      pathEntries: [`${ROOT}/node/node_modules/.bin`], vars: {},
    });
    const second = fakeEngine();
    const bare = createContainerSandboxProvider({
      engine: second.engine, images: { default: 'operon/node:22' }, envResolver: resolverFor(nodeOnly), scratchRoot,
    });
    await bare.run({ opId: 'op', command: ['eslint', '.'], environment: { key: KEY } });
    assert.equal(second.calls.specs[0]!.Image, 'operon/node:22');
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
});

test('a venv-bound request without a matching python image is refused before any container exists', async () => {
  const scratchRoot = scratchDir();
  try {
    const { engine, calls } = fakeEngine();
    const provider = createContainerSandboxProvider({
      engine,
      images: { default: 'operon/node:22' },
      envResolver: resolverFor(venvBinding()),
      scratchRoot,
    });
    await assert.rejects(
      provider.run({ opId: 'op', command: ['python', '-V'], environment: { key: KEY } }),
      (err: unknown) => err instanceof SandboxError
        && err.code === SANDBOX_ERRORS.ENV_MISMATCH
        && err.details.python === '3.11',
    );
    assert.equal(calls.specs.length, 0);

    const versionless = createContainerSandboxProvider({
      engine,
      images: { default: 'operon/node:22', python: { '3.11': 'operon/python:3.11' } },
      envResolver: resolverFor(venvBinding({ runtimes: { python: null, node: null } })),
      scratchRoot,
    });
    await assert.rejects(
      versionless.run({ opId: 'op', command: ['python', '-V'], environment: { key: KEY } }),
      isCode(SANDBOX_ERRORS.ENV_MISMATCH),
    );
    assert.equal(calls.specs.length, 0);

    await assert.rejects(
      provider.run({ opId: 'op', command: ['python', '-V'], environment: { key: KEY } }),
      isCode(SANDBOX_ERRORS.ENV_MISMATCH),
    );
    // A wrong digest and a missing environment fail with their own names.
    const resolver = resolverFor(venvBinding());
    const wrongDigest = createContainerSandboxProvider({
      engine,
      images: { default: 'operon/node:22', python: { '3.11': 'operon/python:3.11' } },
      envResolver: resolver,
      scratchRoot,
    });
    await assert.rejects(
      wrongDigest.run({ opId: 'op', command: ['python', '-V'], skillDigest: 'f'.repeat(64), environment: { key: KEY } }),
      isCode(SANDBOX_ERRORS.ENV_MISMATCH),
    );
    const missing = createContainerSandboxProvider({
      engine, images: { default: 'operon/node:22' }, envResolver: { resolve: () => null }, scratchRoot,
    });
    await assert.rejects(
      missing.run({ opId: 'op', command: ['echo'], environment: { key: KEY } }),
      (err: unknown) => err instanceof SandboxError && err.code === SANDBOX_ERRORS.ENV_MISSING,
    );
    assert.equal(calls.specs.length, 0);
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
});

test('an unbound request runs on the default image with no environment mount', async () => {
  const scratchRoot = scratchDir();
  try {
    const { engine, calls } = fakeEngine();
    const provider = createContainerSandboxProvider({
      engine, images: { default: 'operon/node:22' }, scratchRoot,
    });
    await provider.run({ opId: 'op', command: ['echo', 'hi'] });
    const spec = calls.specs[0]!;
    assert.equal(spec.Image, 'operon/node:22');
    assert.equal(spec.HostConfig.Binds.length, 1);
    assert.match(spec.HostConfig.Binds[0]!, /:\/work:rw$/);
    assert.deepEqual(spec.Cmd, ['echo', 'hi']);
    const env = Object.fromEntries(spec.Env.map((entry) => {
      const index = entry.indexOf('=');
      return [entry.slice(0, index), entry.slice(index + 1)];
    }));
    assert.equal(env.PATH, '/usr/local/bin:/usr/bin:/bin');
    assert.equal(env.HOME, '/work');
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
});

test('exit codes and multiplexed logs map onto stdout and stderr bytes', async () => {
  const scratchRoot = scratchDir();
  try {
    const muxed = Buffer.concat([frame(1, 'hello '), frame(2, 'oops\n'), frame(1, 'world')]);
    const { engine } = fakeEngine({ exitCode: 7, logs: muxed });
    const provider = createContainerSandboxProvider({
      engine,
      images: { default: 'operon/base:1', python: { '3.11': 'operon/python:3.11' } },
      envResolver: resolverFor(venvBinding()),
      scratchRoot,
    });
    const result = await provider.run({ opId: 'op', command: ['python'], environment: { key: KEY } });
    assert.equal(result.exitCode, 7);
    assert.equal(result.stdout, 'hello world');
    assert.equal(result.stderr, 'oops\n');

    const plain = fakeEngine({ exitCode: 0, logs: 'plain text\n' });
    const plainProvider = createContainerSandboxProvider({
      engine: plain.engine, images: { default: 'operon/base:1' }, scratchRoot,
    });
    const plainResult = await plainProvider.run({ opId: 'op', command: ['echo'] });
    assert.equal(plainResult.stdout, 'plain text\n');
    assert.equal(plainResult.stderr, '');

    // A truncated or empty frame falls back to the raw buffer as stdout.
    const truncated = fakeEngine({ exitCode: 0, logs: Buffer.concat([frame(1, 'ok'), Buffer.from([1, 0, 0, 0, 0, 0, 1, 0])]) });
    const truncatedProvider = createContainerSandboxProvider({
      engine: truncated.engine, images: { default: 'operon/base:1' }, scratchRoot,
    });
    const truncatedResult = await truncatedProvider.run({ opId: 'op', command: ['echo'] });
    assert.equal(truncatedResult.exitCode, 0);
    assert.equal(typeof truncatedResult.stdout, 'string');

    const noFrame = fakeEngine({ exitCode: 0, logs: Buffer.from([1, 0, 0, 0, 0, 0, 0, 4, 65]) });
    const noFrameProvider = createContainerSandboxProvider({
      engine: noFrame.engine, images: { default: 'operon/base:1' }, scratchRoot,
    });
    const noFrameResult = await noFrameProvider.run({ opId: 'op', command: ['echo'] });
    assert.equal(noFrameResult.stdout, Buffer.from([1, 0, 0, 0, 0, 0, 0, 4, 65]).toString('utf8'));

    // A plain Uint8Array is decoded as stdout, and trailing bytes after a
    // complete frame make the whole buffer fall back to raw text.
    const bytes = fakeEngine({ logs: new Uint8Array(Buffer.from('bytes\n', 'utf8')) });
    const bytesProvider = createContainerSandboxProvider({
      engine: bytes.engine, images: { default: 'operon/base:1' }, scratchRoot,
    });
    const bytesResult = await bytesProvider.run({ opId: 'op', command: ['echo'] });
    assert.equal(bytesResult.stdout, 'bytes\n');

    const trailingRaw = Buffer.concat([frame(1, 'ok'), Buffer.from([1, 2, 3])]);
    const trailing = fakeEngine({ logs: trailingRaw });
    const trailingProvider = createContainerSandboxProvider({
      engine: trailing.engine, images: { default: 'operon/base:1' }, scratchRoot,
    });
    const trailingResult = await trailingProvider.run({ opId: 'op', command: ['echo'] });
    assert.equal(trailingResult.stdout, trailingRaw.toString('utf8'));

    // A wait reply without a numeric status code defaults to exit code 1.
    const noStatus = fakeEngine({ waitResult: {} });
    const noStatusProvider = createContainerSandboxProvider({
      engine: noStatus.engine, images: { default: 'operon/base:1' }, scratchRoot,
    });
    const noStatusResult = await noStatusProvider.run({ opId: 'op', command: ['echo'] });
    assert.equal(noStatusResult.exitCode, 1);

    // Unknown log payloads decode to no output rather than leaking a type error.
    const opaque = fakeEngine({ logs: { unexpected: true } });
    const opaqueProvider = createContainerSandboxProvider({
      engine: opaque.engine, images: { default: 'operon/base:1' }, scratchRoot,
    });
    const opaqueResult = await opaqueProvider.run({ opId: 'op', command: ['echo'] });
    assert.equal(opaqueResult.stdout, '');
    assert.equal(opaqueResult.stderr, '');
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
});

test('engine, lifecycle and pull failures map to named errors and still clean up', async () => {
  const scratchRoot = scratchDir();
  try {
    const createFailure = fakeEngine({ createError: 'daemon down' });
    const provider = createContainerSandboxProvider({
      engine: createFailure.engine, images: { default: 'operon/base:1' }, scratchRoot,
    });
    await assert.rejects(
      provider.run({ opId: 'op', command: ['echo'] }),
      (err: unknown) => err instanceof SandboxError
        && err.code === SANDBOX_ERRORS.ENGINE_UNAVAILABLE
        && err.details.providerId === CONTAINER_PROVIDER_ID,
    );
    assert.deepEqual(readdirSync(scratchRoot), []);

    const startFailure = fakeEngine({ startError: 'cannot start' });
    const starter = createContainerSandboxProvider({
      engine: startFailure.engine, images: { default: 'operon/base:1' }, scratchRoot,
    });
    await assert.rejects(starter.run({ opId: 'op', command: ['echo'] }), isCode(SANDBOX_ERRORS.ENGINE_UNAVAILABLE));
    assert.deepEqual(startFailure.calls.removed, [{ force: true }]);

    const waitFailure = fakeEngine({ waitError: 'lost container', removeError: new Error('already gone') });
    const waiter = createContainerSandboxProvider({
      engine: waitFailure.engine, images: { default: 'operon/base:1' }, scratchRoot,
    });
    await assert.rejects(waiter.run({ opId: 'op', command: ['echo'] }), isCode(SANDBOX_ERRORS.ENGINE_UNAVAILABLE));
    assert.deepEqual(readdirSync(scratchRoot), []);

    const pullFailure = fakeEngine({ pull: true, pullError: 'registry denied' });
    const puller = createContainerSandboxProvider({
      engine: pullFailure.engine, images: { default: 'operon/base:1' }, pullPolicy: 'always', scratchRoot,
    });
    await assert.rejects(puller.run({ opId: 'op', command: ['echo'] }), isCode(SANDBOX_ERRORS.ENGINE_UNAVAILABLE));
    assert.deepEqual(pullFailure.calls.pulls, ['operon/base:1']);
    assert.equal(pullFailure.calls.specs.length, 0);

    const pullOk = fakeEngine({ pull: true });
    const ifAbsent = createContainerSandboxProvider({
      engine: pullOk.engine, images: { default: 'operon/base:1' }, pullPolicy: 'ifNotPresent', scratchRoot,
    });
    await ifAbsent.run({ opId: 'op', command: ['echo'] });
    assert.deepEqual(pullOk.calls.pulls, ['operon/base:1']);
    assert.equal(pullOk.calls.specs.length, 1);
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
});

test('network, request and binding faults fail closed before any container is created', async () => {
  const scratchRoot = scratchDir();
  try {
    const { engine, calls } = fakeEngine();
    const provider = createContainerSandboxProvider({
      engine, images: { default: 'operon/base:1' }, envResolver: resolverFor(venvBinding()), scratchRoot,
    });
    await assert.rejects(provider.run({ opId: 'op', command: ['echo'], network: 'packages' }),
      isCode(SANDBOX_ERRORS.NETWORK_UNSUPPORTED));
    await assert.rejects(provider.run({ opId: 'op', command: [], environment: { key: KEY } }),
      isCode(SANDBOX_ERRORS.REQUEST_INVALID));
    await assert.rejects(provider.run(null), isCode(SANDBOX_ERRORS.REQUEST_INVALID));

    // A malformed resolver answer and a missing resolver both fail closed.
    const badBinding = createContainerSandboxProvider({
      engine,
      images: { default: 'operon/base:1', python: { '3.11': 'operon/python:3.11' } },
      envResolver: resolverFor({ key: KEY, root: 'relative' }),
      scratchRoot,
    });
    await assert.rejects(
      badBinding.run({ opId: 'op', command: ['python'], environment: { key: KEY } }),
      isCode(SANDBOX_ERRORS.ENV_INVALID),
    );
    const noResolver = createContainerSandboxProvider({ engine, images: { default: 'operon/base:1' }, scratchRoot });
    await assert.rejects(
      noResolver.run({ opId: 'op', command: ['python'], environment: { key: KEY } }),
      isCode(SANDBOX_ERRORS.ENV_INVALID),
    );
    // Executables outside the environment root and the fixed system directories.
    const outside = createContainerSandboxProvider({
      engine,
      images: { default: 'operon/base:1', python: { '3.11': 'operon/python:3.11' } },
      envResolver: resolverFor(venvBinding()),
      scratchRoot,
    });
    await assert.rejects(
      outside.run({ opId: 'op', command: ['/etc/passwd'], environment: { key: KEY } }),
      isCode(SANDBOX_ERRORS.ENV_EXEC_OUTSIDE),
    );
    assert.equal(calls.specs.length, 0);
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
});

test('run times and binding validation are closed for environment metadata', () => {
  const withRuntimes = normalizeEnvBinding({
    key: KEY, root: ROOT, layout: 'venv', manifestDigest: MANIFEST, skillDigest: SKILL,
    pathEntries: [`${ROOT}/bin`], vars: {}, runtimes: { python: '3.11' },
  });
  assert.deepEqual(withRuntimes.runtimes, { node: null, python: '3.11' });
  assert.equal(Object.isFrozen(withRuntimes.runtimes), true);

  const bare = normalizeEnvBinding({
    key: KEY, root: ROOT, layout: 'node_modules', manifestDigest: MANIFEST, skillDigest: SKILL,
    pathEntries: [`${ROOT}/bin`], vars: {},
  });
  assert.equal('runtimes' in bare, false);

  for (const runtimes of ['bad', [], { ruby: '3.2' }, { python: 311 }, { node: '' }]) {
    assert.throws(
      () => normalizeEnvBinding({
        key: KEY, root: ROOT, layout: 'venv', manifestDigest: MANIFEST, skillDigest: SKILL,
        pathEntries: [`${ROOT}/bin`], vars: {}, runtimes,
      }),
      isCode(SANDBOX_ERRORS.ENV_INVALID),
      JSON.stringify(runtimes),
    );
  }
});

test('node images are validated, mixed layouts pick the venv image only with VIRTUAL_ENV and root entries map to the mount', async () => {
  const scratchRoot = scratchDir();
  try {
    const { engine, calls } = fakeEngine();
    const rootBound = createContainerSandboxProvider({
      engine,
      images: { default: 'operon/base:1', python: { '3.11': 'operon/python:3.11' }, node: { '22.0': 'operon/node:22' } },
      envResolver: resolverFor(normalizeEnvBinding({
        key: KEY, root: ROOT, layout: 'mixed', manifestDigest: MANIFEST, skillDigest: SKILL,
        pathEntries: [ROOT], vars: {},
      })),
      scratchRoot,
    });
    await rootBound.run({ opId: 'op', command: ['python', '-V'], environment: { key: KEY } });
    const rootSpec = calls.specs[0]!;
    assert.equal(rootSpec.Image, 'operon/base:1');
    assert.deepEqual(rootSpec.Cmd, [`${CONTAINER_ENV_MOUNT}/python`, '-V']);
    assert.ok(rootSpec.Env.includes(`PATH=${CONTAINER_ENV_MOUNT}:/usr/local/bin:/usr/bin:/bin`));

    const mixedVenv = createContainerSandboxProvider({
      engine,
      images: { default: 'operon/base:1', python: { '3.11': 'operon/python:3.11' }, node: { '22.0': 'operon/node:22' } },
      envResolver: resolverFor(normalizeEnvBinding({
        key: KEY, root: ROOT, layout: 'mixed', manifestDigest: MANIFEST, skillDigest: SKILL,
        pathEntries: [`${ROOT}/python/venv/bin`, `${ROOT}/bin`],
        vars: { VIRTUAL_ENV: `${ROOT}/python/venv` },
        runtimes: { python: '3.11' },
      })),
      scratchRoot,
    });
    await mixedVenv.run({ opId: 'op', command: ['python', '-V'], environment: { key: KEY } });
    assert.equal(calls.specs[1]!.Image, 'operon/python:3.11');
    assert.ok(calls.specs[1]!.Env.includes(`VIRTUAL_ENV=${CONTAINER_ENV_MOUNT}/python/venv`));
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
});

test('a provider-level SandboxError passes through untouched while other failures are wrapped', async () => {
  const scratchRoot = scratchDir();
  try {
    const original = new SandboxError(SANDBOX_ERRORS.NETWORK_UNSUPPORTED, 'engine refused');
    const engine: ContainerEngine = {
      async createContainer() {
        throw original;
      },
    };
    const provider = createContainerSandboxProvider({
      engine, images: { default: 'operon/base:1' }, scratchRoot,
    });
    await assert.rejects(
      provider.run({ opId: 'op', command: ['echo'] }),
      (err: unknown) => err === original,
    );
    assert.deepEqual(readdirSync(scratchRoot), []);
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
});

test('the default docker engine loads lazily, caches its client and pulls through its progress stream', async () => {
  const scratchRoot = scratchDir();
  try {
    const daemon = await fakeDockerDaemon();
    await withDockerHost(daemon.host, async () => {
      const provider = createContainerSandboxProvider({ images: { default: 'operon/base:1' }, scratchRoot });
      const first = await provider.run({ opId: 'op', command: ['echo', 'one'] });
      await provider.run({ opId: 'op', command: ['echo', 'two'] });
      assert.deepEqual(first, { exitCode: 0, stdout: 'daemon says hi', stderr: '' });
      assert.equal(daemon.requests.filter((r) => r.startsWith('POST /containers/create')).length, 2);

      const pulling = createContainerSandboxProvider({
        images: { default: 'operon/base:1' }, pullPolicy: 'always', scratchRoot,
      });
      const pulled = await pulling.run({ opId: 'op', command: ['echo'] });
      assert.equal(pulled.exitCode, 0);
      assert.ok(daemon.requests.some((r) => r.startsWith('POST /images/create')));
    });
    await daemon.close();

    const denying = await fakeDockerDaemon({ pullStatus: 500 });
    try {
      await withDockerHost(denying.host, async () => {
        const provider = createContainerSandboxProvider({
          images: { default: 'operon/base:1' }, pullPolicy: 'always', scratchRoot,
        });
        await assert.rejects(
          provider.run({ opId: 'op', command: ['echo'] }),
          isCode(SANDBOX_ERRORS.ENGINE_UNAVAILABLE),
        );
        assert.ok(denying.requests.some((r) => r.startsWith('POST /images/create')));
        assert.equal(denying.requests.filter((r) => r.startsWith('POST /containers/create')).length, 0);
      });
    } finally {
      await denying.close();
    }
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
});

test('a default engine that cannot construct fails closed and is retried on the next run', async () => {
  const scratchRoot = scratchDir();
  try {
    await withDockerHost('tcp://[bad', async () => {
      const provider = createContainerSandboxProvider({ images: { default: 'operon/base:1' }, scratchRoot });
      await assert.rejects(
        provider.run({ opId: 'op', command: ['echo'] }),
        (err: unknown) => err instanceof SandboxError
          && err.code === SANDBOX_ERRORS.ENGINE_UNAVAILABLE
          && /container engine is unavailable/.test(err.message),
      );
      await assert.rejects(
        provider.run({ opId: 'op', command: ['echo'] }),
        isCode(SANDBOX_ERRORS.ENGINE_UNAVAILABLE),
      );
      assert.deepEqual(readdirSync(scratchRoot), []);
    });
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
});
