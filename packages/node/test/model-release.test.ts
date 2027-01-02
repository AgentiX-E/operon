import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(HERE, '..', '..', '..', 'scripts', 'publish-model-release.mjs');

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

interface Fixture {
  readonly root: string;
  readonly modelsDir: string;
  readonly files: Array<{ path: string; bytes: Uint8Array; sha256: string; text: string }>;
  cleanup(): void;
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'operon-model-release-'));
  const files = ['tokenizer.json', 'onnx/model.onnx'].map((path) => {
    const text = path === 'tokenizer.json' ? '{"vocab":{}}' : 'ONNX-BYTES-REPEAT-'.repeat(10);
    const bytes = encode(text);
    return { path, bytes, sha256: sha(bytes), text };
  });
  const archiveText = 'ARCHIVE-BYTES';
  const archiveBytes = encode(archiveText);
  const descriptor = {
    schema: 'operon.model.descriptor/1',
    modelId: 'fixture-model',
    family: 'fixture',
    license: 'MIT',
    source: { repo: 'example/fixture', revision: 'd'.repeat(40) },
    files: files.map((file) => ({ path: file.path, sha256: file.sha256, bytes: file.bytes.byteLength })),
    archive: { name: 'fixture-model.zip', sha256: sha(archiveBytes), bytes: archiveBytes.byteLength },
    runtime: { node: { executionProviders: ['cpu'] } },
    capabilities: ['caption'],
  };
  writeFileSync(join(root, 'fixture-model.descriptor.json'), JSON.stringify(descriptor));
  return { root, modelsDir: root, files, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

interface ScriptResult {
  readonly status: number | null;
  readonly payload: Record<string, unknown>;
  readonly stdout: string;
}

function parseOutput(stdout: string): Record<string, unknown> {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return {};
  return JSON.parse(trimmed) as Record<string, unknown>;
}

function runScript(args: string[]): ScriptResult {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return { status: result.status, payload: parseOutput(result.stdout), stdout: result.stdout.trim() };
}

function runScriptAsync(args: string[]): Promise<ScriptResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.on('close', (status) => {
      resolvePromise({ status, payload: parseOutput(stdout), stdout: stdout.trim() });
    });
  });
}

test('publish-model-release plans an immutable release and validates arguments', () => {
  const fixture = makeFixture();
  try {
    const ok = runScript(['--model', 'fixture-model', '--models-dir', fixture.modelsDir, '--dry-run']);
    assert.equal(ok.status, 0, ok.stdout);
    assert.equal(ok.payload.ok, true);
    assert.equal(ok.payload.mode, 'dry-run');
    assert.equal(ok.payload.modelId, 'fixture-model');
    assert.equal(ok.payload.tag, `fixture-model-${'d'.repeat(12)}`);
    assert.equal(ok.payload.immutable, true);
    assert.deepEqual(ok.payload.command, [
      'gh', 'release', 'create', `fixture-model-${'d'.repeat(12)}`,
      '--title', `fixture-model ${'d'.repeat(12)}`,
    ]);
    const badArgs = runScript(['--bogus']);
    assert.equal(badArgs.status, 2);
    assert.equal(badArgs.payload.code, 'E_MODEL_RELEASE_ARGS');
    const noModel = runScript([]);
    assert.equal(noModel.status, 2);
    const missing = runScript(['--model', 'nope', '--models-dir', fixture.modelsDir]);
    assert.equal(missing.status, 1);
    assert.equal(missing.payload.code, 'E_MODEL_RELEASE_CONFIG');
    const badDir = runScript(['--model', 'fixture-model', '--models-dir', join(fixture.root, 'missing')]);
    assert.equal(badDir.status, 1);
  } finally {
    fixture.cleanup();
  }
});

test('publish-model-release verifies archives and refuses to overwrite immutable tags', () => {
  const fixture = makeFixture();
  try {
    const archive = join(fixture.root, 'fixture-model.zip');
    writeFileSync(archive, 'ARCHIVE-BYTES');
    const verified = runScript([
      '--model', 'fixture-model', '--models-dir', fixture.modelsDir, '--archive', archive, '--dry-run',
    ]);
    assert.equal(verified.status, 0, verified.stdout);
    assert.equal(verified.payload.archiveVerified, true);
    assert.equal(verified.payload.archiveBytes, 13);
    assert.match(String(verified.payload.archiveSha256), /^[0-9a-f]{64}$/);

    const wrong = join(fixture.root, 'wrong.zip');
    writeFileSync(wrong, 'OTHER-BYTES!!');
    const mismatch = runScript([
      '--model', 'fixture-model', '--models-dir', fixture.modelsDir, '--archive', wrong,
    ]);
    assert.equal(mismatch.status, 1);
    assert.equal(mismatch.payload.code, 'E_MODEL_RELEASE_CHECKSUM');

    const short = join(fixture.root, 'short.zip');
    writeFileSync(short, 'ARCHIVE');
    const shortMismatch = runScript([
      '--model', 'fixture-model', '--models-dir', fixture.modelsDir, '--archive', short,
    ]);
    assert.equal(shortMismatch.status, 1);
    assert.equal(shortMismatch.payload.code, 'E_MODEL_RELEASE_CHECKSUM');

    const unreadable = runScript([
      '--model', 'fixture-model', '--models-dir', fixture.modelsDir, '--archive', join(fixture.root, 'missing.zip'),
    ]);
    assert.equal(unreadable.status, 1);
    assert.equal(unreadable.payload.code, 'E_MODEL_RELEASE_CONFIG');

    const forcedImmutable = runScript([
      '--model', 'fixture-model', '--models-dir', fixture.modelsDir, '--force',
    ]);
    assert.equal(forcedImmutable.status, 1);
    assert.equal(forcedImmutable.payload.code, 'E_MODEL_RELEASE_TAG');
    const rolling = runScript([
      '--model', 'fixture-model', '--models-dir', fixture.modelsDir,
      '--tag', 'rolling-fixture', '--force',
    ]);
    assert.equal(rolling.status, 0, rolling.stdout);
    assert.equal(rolling.payload.immutable, false);
    assert.equal((rolling.payload.command as string[]).includes('--clobber'), true);
    const executeWithoutArchive = runScript([
      '--model', 'fixture-model', '--models-dir', fixture.modelsDir, '--execute',
    ]);
    assert.equal(executeWithoutArchive.status, 1);
    assert.equal(executeWithoutArchive.payload.code, 'E_MODEL_RELEASE_CONFIG');
  } finally {
    fixture.cleanup();
  }
});

test('publish-model-release downloads and verifies pinned files over HTTP', async () => {
  const fixture = makeFixture();
  let mode: 'ok' | 'short' | 'hash' | 'missing' = 'ok';
  const server = createServer((req, res) => {
    const url = (req.url ?? '').replace(/^\/example\/fixture\/resolve\/d{40}\//, '');
    const hit = fixture.files.find((file) => file.path === url);
    if (hit === undefined || mode === 'missing') {
      res.writeHead(404);
      res.end('missing');
      return;
    }
    if (url === 'onnx/model.onnx' && mode === 'short') {
      res.writeHead(200);
      res.end('TAMPERED');
      return;
    }
    if (url === 'onnx/model.onnx' && mode === 'hash') {
      res.writeHead(200);
      res.end(Buffer.alloc(hit.bytes.byteLength));
      return;
    }
    res.writeHead(200);
    res.end(Buffer.from(hit.bytes));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const outputDir = join(fixture.root, 'fetched');
  try {
    const ok = await runScriptAsync([
      '--model', 'fixture-model', '--models-dir', fixture.modelsDir,
      '--download', outputDir, '--base-url', baseUrl,
    ]);
    assert.equal(ok.status, 0, ok.stdout);
    assert.equal(ok.payload.mode, 'download');
    assert.deepEqual(readFileSync(join(outputDir, 'tokenizer.json')), Buffer.from(fixture.files[0]!.bytes));
    assert.deepEqual(readFileSync(join(outputDir, 'onnx', 'model.onnx')), Buffer.from(fixture.files[1]!.bytes));
    const listed = ok.payload.files as Array<{ path: string }>;
    assert.equal(listed.length, 2);

    mode = 'short';
    const short = await runScriptAsync([
      '--model', 'fixture-model', '--models-dir', fixture.modelsDir,
      '--download', join(fixture.root, 'fetched-short'), '--base-url', baseUrl,
    ]);
    assert.equal(short.status, 1);
    assert.equal(short.payload.code, 'E_MODEL_RELEASE_CHECKSUM');

    mode = 'hash';
    const hash = await runScriptAsync([
      '--model', 'fixture-model', '--models-dir', fixture.modelsDir,
      '--download', join(fixture.root, 'fetched-hash'), '--base-url', baseUrl,
    ]);
    assert.equal(hash.status, 1);
    assert.equal(hash.payload.code, 'E_MODEL_RELEASE_CHECKSUM');

    mode = 'missing';
    const missing = await runScriptAsync([
      '--model', 'fixture-model', '--models-dir', fixture.modelsDir,
      '--download', join(fixture.root, 'fetched-missing'), '--base-url', baseUrl,
    ]);
    assert.equal(missing.status, 1);
    assert.equal(missing.payload.code, 'E_MODEL_RELEASE_DOWNLOAD');

    const missingHost = await runScriptAsync([
      '--model', 'fixture-model', '--models-dir', fixture.modelsDir,
      '--download', join(fixture.root, 'fetched2'), '--base-url', 'http://127.0.0.1:1',
    ]);
    assert.equal(missingHost.status, 1);
    assert.equal(missingHost.payload.code, 'E_MODEL_RELEASE_DOWNLOAD');
  } finally {
    server.close();
    fixture.cleanup();
  }
});
