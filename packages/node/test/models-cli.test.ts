import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROWSER_ERRORS } from '@agentix-e/operon-specs';
import {
  MODELS_CLI_DEFAULTS, ModelStoreError, createFileModelCache, loadModelDescriptors,
  runModelsCommand, verifyModelCache,
} from '../dist/index.js';

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

interface Fixture {
  readonly root: string;
  readonly modelsDir: string;
  readonly cacheDir: string;
  readonly files: readonly { path: string; text: string; bytes: Uint8Array; sha256: string }[];
  cleanup(): void;
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'operon-models-cli-'));
  const modelsDir = join(root, 'models');
  const cacheDir = join(root, 'cache');
  mkdirSync(modelsDir, { recursive: true });
  const files = ['tokenizer.json', 'onnx/model.onnx'].map((path, index) => {
    const text = index === 0 ? '{"vocab":{}}' : 'ONNX-WEIGHT-BYTES';
    const bytes = encode(text);
    return { path, text, bytes, sha256: sha(bytes) };
  });
  const descriptor = {
    schema: 'operon.model.descriptor/1',
    modelId: 'fixture-model',
    family: 'fixture',
    license: 'MIT',
    source: { repo: 'example/fixture-model', revision: 'c'.repeat(40) },
    files: files.map((file) => ({ path: file.path, sha256: file.sha256, bytes: file.bytes.byteLength })),
    runtime: { browser: { preferred: ['wasm'] }, node: { executionProviders: ['cpu'] } },
    capabilities: ['caption'],
  };
  writeFileSync(join(modelsDir, 'fixture-model.descriptor.json'), JSON.stringify(descriptor));
  return {
    root, modelsDir, cacheDir, files,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

async function run(argv: string[], fixture: Fixture, extra: Parameters<typeof runModelsCommand>[1] = {}) {
  const chunks: string[] = [];
  const stdout = { write: (chunk: string) => { chunks.push(chunk); return true; } };
  const code = await runModelsCommand(argv, {
    stdout, cwd: fixture.root, env: {}, ...extra,
  });
  const text = chunks.join('');
  assert.equal(text.endsWith('\n'), true);
  return { code, payload: JSON.parse(text.trim()) as Record<string, unknown> };
}

test('models command parses arguments and reports invalid usage with exit code 2', async () => {
  const fixture = makeFixture();
  try {
    assert.equal(MODELS_CLI_DEFAULTS.baseUrl, 'https://huggingface.co');
    for (const argv of [
      [],
      ['deploy'],
      ['list', '--unknown', 'x'],
      ['list', '--model'],
      ['list', '--model='],
      ['list', '--model', 'a', '--model', 'b'],
      ['list', 'extra'],
      ['setup', '--models-dir', fixture.modelsDir],
      ['setup', '--models-dir', fixture.modelsDir, '--cache-dir', fixture.cacheDir, '--proxy-url', 'not a url'],
      ['setup', '--models-dir', fixture.modelsDir, '--cache-dir', fixture.cacheDir, '--proxy-url', 'ftp://x'],
      ['setup', '--models-dir', fixture.modelsDir, '--cache-dir', fixture.cacheDir, '--proxy-username', 'u'],
    ]) {
      const result = await run(argv, fixture);
      assert.equal(result.code, 2, JSON.stringify(argv));
      assert.equal(result.payload.ok, false);
      assert.equal(result.payload.code, 'E_NODE_JOB_INVALID');
    }
    const combined = await run(['setup', `--models-dir=${fixture.modelsDir}`, `--cache-dir=${fixture.cacheDir}`], fixture, {
      fetchImpl: async () => new Response('x', { status: 500 }),
    });
    assert.equal(combined.code, 1);
  } finally {
    fixture.cleanup();
  }
});

test('models list reads descriptors from the flag, env or cwd and filters by model', async () => {
  const fixture = makeFixture();
  try {
    const viaFlag = await run(['list', '--models-dir', fixture.modelsDir], fixture);
    assert.equal(viaFlag.code, 0);
    const models = viaFlag.payload.models as Array<Record<string, unknown>>;
    assert.equal(models.length, 1);
    assert.equal(models[0]!.modelId, 'fixture-model');
    assert.equal(models[0]!.files, 2);
    assert.equal(models[0]!.bytes, fixture.files.reduce((sum, file) => sum + file.bytes.byteLength, 0));
    assert.equal(models[0]!.revision, 'c'.repeat(40));
    assert.deepEqual(models[0]!.capabilities, ['caption']);

    const viaCwd = await run(['list'], fixture);
    assert.equal(viaCwd.code, 0);
    const viaEnv = await run(['list', '--model', 'fixture-model'], fixture, {
      env: { OPERON_MODELS_DIR: fixture.modelsDir },
    });
    assert.equal(viaEnv.code, 0);
    const unknown = await run(['list', '--model', 'missing'], fixture);
    assert.equal(unknown.code, 1);
    assert.equal(unknown.payload.code, BROWSER_ERRORS.MODEL_CONFIG);
    const missingDir = await run(['list', '--models-dir', join(fixture.root, 'nope')], fixture);
    assert.equal(missingDir.code, 1);
    assert.equal(missingDir.payload.code, BROWSER_ERRORS.MODEL_CONFIG);
  } finally {
    fixture.cleanup();
  }
});

test('models verify checks descriptors offline and reports cache state', async () => {
  const fixture = makeFixture();
  try {
    const offline = await run(['verify', '--models-dir', fixture.modelsDir], fixture);
    assert.equal(offline.code, 0);
    assert.equal(offline.payload.ok, true);
    const emptyCache = await run(['verify', '--models-dir', fixture.modelsDir, '--cache-dir', fixture.cacheDir], fixture);
    assert.equal(emptyCache.code, 1);
    assert.equal(emptyCache.payload.ok, false);
    const report = (emptyCache.payload.models as Array<Record<string, unknown>>)[0]!;
    assert.equal(report.ok, false);
    assert.deepEqual(report.missing, ['tokenizer.json', 'onnx/model.onnx']);
    assert.deepEqual(report.mismatched, []);

    const cache = createFileModelCache(fixture.cacheDir);
    await cache.put('tokenizer.json', fixture.files[0]!.bytes);
    await cache.put('onnx/model.onnx', encode('tampered'));
    const tampered = await run(['verify', '--models-dir', fixture.modelsDir, '--cache-dir', fixture.cacheDir], fixture);
    assert.equal(tampered.code, 1);
    const tamperedReport = (tampered.payload.models as Array<Record<string, unknown>>)[0]!;
    assert.deepEqual(tamperedReport.missing, []);
    assert.deepEqual(tamperedReport.mismatched, ['onnx/model.onnx']);
  } finally {
    fixture.cleanup();
  }
});

test('models setup downloads through the upstream layout, verifies bytes and reuses the cache', async () => {
  const fixture = makeFixture();
  try {
    const calls: string[] = [];
    const fetchImpl = async (url: string | URL | Request) => {
      const href = String(url);
      calls.push(href);
      const hit = fixture.files.find((file) => href === `https://huggingface.co/example/fixture-model/resolve/${'c'.repeat(40)}/${file.path}`);
      return hit === undefined ? new Response('missing', { status: 404 }) : new Response(hit.bytes, { status: 200 });
    };
    const first = await run(['setup', '--models-dir', fixture.modelsDir, '--cache-dir', fixture.cacheDir], fixture, { fetchImpl });
    assert.equal(first.code, 0, JSON.stringify(first.payload));
    assert.equal(calls.length, 2);
    const models = first.payload.models as Array<Record<string, unknown>>;
    assert.equal(models[0]!.downloaded, 2);
    assert.equal(models[0]!.files, 2);
    const cached = readFileSync(join(fixture.cacheDir, 'tokenizer.json'));
    assert.equal(sha(new Uint8Array(cached)), fixture.files[0]!.sha256);

    calls.length = 0;
    const second = await run(['setup', '--models-dir', fixture.modelsDir, '--cache-dir', fixture.cacheDir], fixture, { fetchImpl });
    assert.equal(second.code, 0);
    assert.equal(calls.length, 0);
    const verify = await run(['verify', '--models-dir', fixture.modelsDir, '--cache-dir', fixture.cacheDir], fixture);
    assert.equal(verify.code, 0);
    assert.equal(verify.payload.ok, true);
  } finally {
    fixture.cleanup();
  }
});

test('models setup downloads through the same-origin proxy with basic credentials from a file', async () => {
  const fixture = makeFixture();
  const passwordFile = join(fixture.root, 'proxy.pass');
  writeFileSync(passwordFile, 's3cret-pass\n');
  try {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(url), headers });
      const hit = fixture.files.find((file) => String(url) === `https://proxy.example.test/node/models/${file.sha256}`);
      return hit === undefined ? new Response('missing', { status: 404 }) : new Response(hit.bytes, { status: 200 });
    };
    const result = await run([
      'setup', '--models-dir', fixture.modelsDir, '--cache-dir', fixture.cacheDir,
      '--proxy-url', 'https://proxy.example.test/',
      '--proxy-username', 'agent',
      '--proxy-password-file', passwordFile,
    ], fixture, { fetchImpl });
    assert.equal(result.code, 0, JSON.stringify(result.payload));
    assert.equal(calls.length, 2);
    assert.ok(calls.every((call) => call.url.startsWith('https://proxy.example.test/node/models/')));
    const expected = `Basic ${Buffer.from('agent:s3cret-pass').toString('base64')}`;
    assert.ok(calls.every((call) => call.headers.authorization === expected));
    assert.equal(JSON.stringify(result.payload).includes('s3cret-pass'), false);

    const missingPassword = await run([
      'setup', '--models-dir', fixture.modelsDir, '--cache-dir', join(fixture.root, 'cache2'),
      '--proxy-url', 'https://proxy.example.test', '--proxy-username', 'agent',
      '--proxy-password-file', join(fixture.root, 'missing.pass'),
    ], fixture, { fetchImpl });
    assert.equal(missingPassword.code, 1);
    assert.equal(missingPassword.payload.code, BROWSER_ERRORS.MODEL_CONFIG);
    writeFileSync(join(fixture.root, 'empty.pass'), '\n');
    const emptyPassword = await run([
      'setup', '--models-dir', fixture.modelsDir, '--cache-dir', join(fixture.root, 'cache3'),
      '--proxy-url', 'https://proxy.example.test', '--proxy-username', 'agent',
      '--proxy-password-file', join(fixture.root, 'empty.pass'),
    ], fixture, { fetchImpl });
    assert.equal(emptyPassword.code, 1);
  } finally {
    fixture.cleanup();
  }
});

test('models setup maps HTTP, transport, byte and digest failures to exit 1', async () => {
  const fixture = makeFixture();
  try {
    const failing: Array<[NonNullable<NonNullable<Parameters<typeof runModelsCommand>[1]>['fetchImpl']>, string]> = [
      [async () => { throw new Error('socket closed'); }, BROWSER_ERRORS.MODEL_DOWNLOAD],
      [async () => new Response('nope', { status: 404 }), BROWSER_ERRORS.MODEL_DOWNLOAD],
      [async () => new Response(encode('short'), { status: 200 }), BROWSER_ERRORS.MODEL_CHECKSUM],
      [async () => new Response(encode('X'.repeat(fixture.files[0]!.bytes.byteLength)), { status: 200 }), BROWSER_ERRORS.MODEL_CHECKSUM],
    ];
    let index = 0;
    for (const [fetchImpl, code] of failing) {
      const cacheDir = join(fixture.root, `cache-fail-${index}`);
      index += 1;
      const result = await run(['setup', '--models-dir', fixture.modelsDir, '--cache-dir', cacheDir], fixture, { fetchImpl });
      assert.equal(result.code, 1);
      assert.equal(result.payload.code, code);
    }
    const failedCache = await run([
      'verify', '--models-dir', fixture.modelsDir,
      '--cache-dir', join(fixture.root, 'cache-fail-2'),
    ], fixture);
    assert.equal(failedCache.code, 1);
  } finally {
    fixture.cleanup();
  }
});

test('file cache and descriptor loader are confined and report malformed input', async () => {
  const fixture = makeFixture();
  try {
    assert.throws(() => createFileModelCache(''), (error: unknown) =>
      error instanceof ModelStoreError && error.code === BROWSER_ERRORS.MODEL_CONFIG);
    const cache = createFileModelCache(fixture.cacheDir);
    assert.equal(await cache.get('missing.bin'), null);
    await assert.rejects(() => cache.get('../escape'), (error: unknown) =>
      error instanceof ModelStoreError && error.code === BROWSER_ERRORS.MODEL_CONFIG);
    await assert.rejects(() => cache.put('/abs', encode('x')), (error: unknown) =>
      error instanceof ModelStoreError);
    await assert.rejects(() => cache.put('a\\b', encode('x')), (error: unknown) =>
      error instanceof ModelStoreError);
    await cache.put('nested/dir/file.bin', encode('hello'));
    writeFileSync(join(fixture.cacheDir, 'nested', 'stray.tmp-1-1'), 'tmp');
    assert.deepEqual(await cache.keys(), ['nested/dir/file.bin']);
    await cache.delete('nested/dir/file.bin');
    await cache.delete('never-existed.bin');
    assert.deepEqual(await cache.keys(), []);

    const descriptors = await loadModelDescriptors(fixture.modelsDir);
    assert.equal(descriptors.length, 1);
    const report = await verifyModelCache(cache, descriptors[0]!);
    assert.equal(report.ok, false);
    assert.equal(report.files, 2);

    const emptyDir = join(fixture.root, 'empty-models');
    mkdirSync(emptyDir);
    await assert.rejects(() => loadModelDescriptors(emptyDir), (error: unknown) =>
      error instanceof ModelStoreError && error.code === BROWSER_ERRORS.MODEL_CONFIG);
    await assert.rejects(() => loadModelDescriptors(join(fixture.root, 'nope')), /could not be read/);
    await assert.rejects(() => loadModelDescriptors(''), /non-empty path/);
    const badJsonDir = join(fixture.root, 'bad-json');
    mkdirSync(badJsonDir);
    writeFileSync(join(badJsonDir, 'x.descriptor.json'), 'not json');
    await assert.rejects(() => loadModelDescriptors(badJsonDir), /not valid JSON/);
    const badShapeDir = join(fixture.root, 'bad-shape');
    mkdirSync(badShapeDir);
    writeFileSync(join(badShapeDir, 'x.descriptor.json'), JSON.stringify({ schema: 'nope' }));
    await assert.rejects(() => loadModelDescriptors(badShapeDir), /is invalid/);
  } finally {
    fixture.cleanup();
  }
});

test('the operon-node binary exposes models list and exits 2 on bad usage', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const bin = resolve(here, '..', 'bin', 'operon-node');
  const modelsDir = resolve(here, '..', '..', '..', 'models');
  const output = execFileSync(process.execPath, [bin, 'models', 'list', '--models-dir', modelsDir], { encoding: 'utf8' });
  const parsed = JSON.parse(output.trim()) as { ok: boolean; models: Array<{ modelId: string }> };
  assert.equal(parsed.ok, true);
  const ids = parsed.models.map((model) => model.modelId);
  assert.ok(ids.includes('florence-2-base-ft'));
  assert.ok(ids.includes('florence-2-base-ft-fp16'));
  let exitCode = 0;
  try {
    execFileSync(process.execPath, [bin, 'models', 'nope'], { encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    exitCode = (error as { status?: number }).status ?? -1;
  }
  assert.equal(exitCode, 2);
});

test('models command aborts stalled downloads and maps unexpected setup errors', async () => {
  const fixture = makeFixture();
  try {
    const stalled = await run(['setup', '--models-dir', fixture.modelsDir, '--cache-dir', join(fixture.root, 'stalled')], fixture, {
      timeoutMs: 5,
      fetchImpl: (_url: string | URL | Request, init?: RequestInit) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      }),
    });
    assert.equal(stalled.code, 1);
    assert.equal(stalled.payload.code, BROWSER_ERRORS.MODEL_DOWNLOAD);
    assert.match(String(stalled.payload.message), /download failed/);

    const nonString = await run(['list', 7 as unknown as string], fixture);
    assert.equal(nonString.code, 2);
  } finally {
    fixture.cleanup();
    rmSync(join(fixture.root, 'stalled'), { recursive: true, force: true });
  }

  const second = makeFixture();
  try {
    const cacheDir = join(second.root, 'blocked');
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(join(cacheDir, `tokenizer.json.tmp-${process.pid}-1`), { recursive: true });
    const blocked = await run(['setup', '--models-dir', second.modelsDir, '--cache-dir', cacheDir], second, {
      fetchImpl: async (url: string | URL | Request) => {
        const hit = second.files.find((entry) => String(url).endsWith(`/${entry.path}`));
        return hit === undefined ? new Response('missing', { status: 404 }) : new Response(hit.bytes, { status: 200 });
      },
    });
    assert.equal(blocked.code, 1);
    assert.equal(blocked.payload.code, BROWSER_ERRORS.MODEL_CONFIG);
  } finally {
    second.cleanup();
  }
});

test('file cache guards paths, rejects unreadable entries and non-root caches', async () => {
  const fixture = makeFixture();
  try {
    const cache = createFileModelCache(fixture.cacheDir);
    await assert.rejects(() => cache.get(42 as unknown as string), /invalid cache path/);
    for (const bad of ['', 'a//b', './a', 'a\\b']) {
      await assert.rejects(() => cache.get(bad), (error: unknown) =>
        error instanceof ModelStoreError && error.code === BROWSER_ERRORS.MODEL_CONFIG, bad);
    }
    mkdirSync(join(fixture.cacheDir, 'plain-dir'), { recursive: true });
    await assert.rejects(() => cache.get('plain-dir'), (error: unknown) =>
      error instanceof ModelStoreError && error.code === BROWSER_ERRORS.MODEL_DOWNLOAD);

    const rootCache = createFileModelCache('/');
    await assert.rejects(() => rootCache.get('etc'), (error: unknown) =>
      error instanceof ModelStoreError && /escapes the root/.test(error.message));

    const blocker = join(fixture.root, 'blocker');
    writeFileSync(blocker, 'x');
    const fileRoot = createFileModelCache(blocker);
    await assert.rejects(() => fileRoot.keys(), /ENOTDIR/);

    const absent = createFileModelCache(join(fixture.root, 'absent-cache'));
    assert.deepEqual(await absent.keys(), []);
  } finally {
    fixture.cleanup();
  }
});
