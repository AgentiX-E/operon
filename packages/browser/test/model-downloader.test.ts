import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { deflateRawSync } from 'node:zlib';
import { BROWSER_ERRORS } from '@agentix-e/operon-specs';
import {
  BROWSER_ERRORS as VISION_ERRORS, BrowserError, MODEL_DOWNLOADER_DEFAULTS, ModelChecksumError,
  ModelDownloadError, ModelExtractError, ModelProxyAuthError, createBrowserVision,
  createModelDownloader, createModelLoader, extractZipArchive, safeArchiveEntryPath,
} from '../dist/index.js';

const sha = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(typeof bytes === 'string' ? Buffer.from(bytes) : bytes).digest('hex');

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

const file = (path: string, text: string): { path: string; sha256: string; bytes: number; text: string } => {
  const bytes = encode(text);
  return { path, sha256: sha(bytes), bytes: bytes.length, text };
};

const fixtureFiles = (): ReturnType<typeof file>[] => [
  file('tokenizer.json', '{"vocab":{}}'),
  file('onnx/vision_encoder_q4.onnx', 'VISION-ENCODER-BYTES'),
  file('onnx/decoder_model_merged_q4.onnx', 'DECODER-MERGED-BYTES'),
];

const descriptor = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
  const files = fixtureFiles();
  return {
    schema: 'operon.model.descriptor/1',
    modelId: 'florence-2-base-ft',
    family: 'florence',
    license: 'MIT',
    source: { repo: 'onnx-community/Florence-2-base-ft', revision: 'a'.repeat(40) },
    files: files.map((entry) => ({ path: entry.path, sha256: entry.sha256, bytes: entry.bytes })),
    runtime: { browser: { preferred: ['webgpu', 'wasm'] }, node: { executionProviders: ['cpu'] } },
    capabilities: ['caption', 'ocr'],
    tokenizer: { path: 'tokenizer.json', sha256: files[0]!.sha256 },
    ...overrides,
  };
};

const memoryCache = (initial: Record<string, Uint8Array> = {}) => {
  const entries = new Map<string, Uint8Array>(Object.entries(initial));
  return {
    entries,
    get: (path: string) => entries.get(path) ?? null,
    put: (path: string, bytes: Uint8Array) => { entries.set(path, bytes); },
    delete: (path: string) => { entries.delete(path); },
    keys: () => [...entries.keys()],
  };
};

const responseOf = (text: string, status = 200): Response => {
  const bytes = encode(text);
  return new Response(bytes, { status, headers: { 'content-length': String(bytes.length) } });
};

const urlBase = '/models';

test('downloader validates options and exposes frozen defaults', () => {
  assert.equal(MODEL_DOWNLOADER_DEFAULTS.concurrency, 4);
  assert.equal(MODEL_DOWNLOADER_DEFAULTS.retries, 2);
  assert.equal(MODEL_DOWNLOADER_DEFAULTS.timeoutMs, 120000);
  assert.equal(Object.isFrozen(MODEL_DOWNLOADER_DEFAULTS), true);
  const cases: unknown[] = [
    null, [], 'x',
    { descriptor: descriptor(), sources: [], fetchImpl: async () => responseOf('') },
    { descriptor: descriptor(), sources: ['not a url'] },
    { descriptor: descriptor(), sources: ['ftp://example.test'] },
    { descriptor: descriptor(), sources: [7] },
    { descriptor: { ...descriptor(), schema: 'wrong' }, sources: ['https://example.test'] },
    { descriptor: descriptor(), sources: ['https://example.test'], extra: true },
    { descriptor: descriptor(), sources: ['https://example.test'], cache: {} },
    { descriptor: descriptor(), sources: ['https://example.test'], concurrency: 0 },
    { descriptor: descriptor(), sources: ['https://example.test'], concurrency: 33 },
    { descriptor: descriptor(), sources: ['https://example.test'], retries: -1 },
    { descriptor: descriptor(), sources: ['https://example.test'], timeoutMs: 0 },
    { descriptor: descriptor(), sources: ['https://example.test'], headers: 'x' },
    { descriptor: descriptor(), sources: ['https://example.test'], headers: { a: 1 } },
    { descriptor: descriptor(), sources: ['https://example.test'], onProgress: 1 },
  ];
  for (const bad of cases) {
    assert.throws(() => createModelDownloader(bad), (error: unknown) =>
      error instanceof ModelDownloadError && error.code === BROWSER_ERRORS.MODEL_CONFIG);
  }
  const loaderCases: unknown[] = [
    null, [], { downloader: {} }, { downloader: {}, extra: true },
    { downloader: createModelDownloader({ descriptor: descriptor(), sources: ['https://example.test'], fetchImpl: async () => responseOf('') }), modelFactory: 1 },
  ];
  for (const bad of loaderCases) {
    assert.throws(() => createModelLoader(bad), (error: unknown) =>
      error instanceof ModelDownloadError && error.code === BROWSER_ERRORS.MODEL_CONFIG);
  }
});

test('downloader streams every file, reports progress and serves cache hits with zero requests', async () => {
  const files = fixtureFiles();
  const cache = memoryCache();
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  const progress: Array<{ path: string; loaded: number; total: number }> = [];
  const downloader = createModelDownloader({
    descriptor: descriptor(),
    sources: ['https://proxy.example.test/models/', 'https://huggingface.example.test/resolve'],
    cache,
    concurrency: 2,
    retries: 0,
    headers: { 'x-operon-model': '1' },
    onProgress: (entry: { path: string; loaded: number; total: number }) => progress.push(entry),
    fetchImpl: async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      requests.push({ url: href, headers: (init?.headers ?? {}) as Record<string, string> });
      const hit = files.find((entry) => href === `https://proxy.example.test/models/${entry.path}`);
      if (hit === undefined) return responseOf('missing', 404);
      return responseOf(hit.text);
    },
  });
  const ensured = await downloader.ensure();
  assert.equal(ensured.descriptor.modelId, 'florence-2-base-ft');
  assert.equal(ensured.files.size, 3);
  assert.equal(new TextDecoder().decode(ensured.files.get('tokenizer.json')!), files[0]!.text);
  assert.equal(requests.length, 3);
  assert.ok(requests.every((entry) => entry.url.startsWith('https://proxy.example.test/models/')));
  assert.ok(requests.every((entry) => entry.headers['x-operon-model'] === '1'));
  assert.equal(cache.entries.size, 3);
  assert.ok(progress.some((entry) => entry.path === 'tokenizer.json' && entry.loaded === entry.total));
  const report = await downloader.verify();
  assert.equal(report.ok, true);
  assert.deepEqual([...report.missing], []);
  assert.deepEqual([...report.mismatched], []);

  const second = createModelDownloader({
    descriptor: descriptor(), sources: ['https://proxy.example.test/models'], cache,
    fetchImpl: async () => {
      throw new Error('cache hit must not fetch');
    },
  });
  const cached = await second.ensure();
  assert.equal(cached.files.size, 3);
});

test('downloader falls back across sources after HTTP failures and retries transient errors', async () => {
  const files = fixtureFiles();
  const calls: string[] = [];
  let attempts = 0;
  const downloader = createModelDownloader({
    descriptor: descriptor(),
    sources: ['https://one.example.test/m', 'https://two.example.test/m'],
    retries: 1,
    timeoutMs: 5000,
    fetchImpl: async (url: string | URL | Request) => {
      const href = String(url);
      calls.push(href);
      if (href.startsWith('https://one.example.test/m/onnx/')) return responseOf('down', 503);
      if (href.startsWith('https://one.example.test/m/')) {
        attempts += 1;
        return responseOf('missing', 404);
      }
      const hit = files.find((entry) => href === `https://two.example.test/m/${entry.path}`);
      return hit === undefined ? responseOf('missing', 404) : responseOf(hit.text);
    },
  });
  const ensured = await downloader.ensure();
  assert.equal(ensured.files.size, 3);
  assert.ok(calls.some((entry) => entry.startsWith('https://two.example.test/m/')));
  assert.ok(calls.filter((entry) => entry === 'https://one.example.test/m/tokenizer.json').length >= 1);
  assert.ok(attempts >= 1);

  const auth = createModelDownloader({
    descriptor: descriptor(),
    sources: ['https://proxy.example.test/m'],
    fetchImpl: async () => responseOf('auth', 407),
  });
  await assert.rejects(() => auth.ensure(), (error: unknown) =>
    error instanceof ModelProxyAuthError && error.code === BROWSER_ERRORS.MODEL_PROXY_AUTH);

  const exhausted = createModelDownloader({
    descriptor: descriptor(),
    sources: ['https://one.example.test/m'],
    retries: 0,
    fetchImpl: async () => responseOf('gone', 404),
  });
  await assert.rejects(() => exhausted.ensure(), (error: unknown) =>
    error instanceof ModelDownloadError && error.code === BROWSER_ERRORS.MODEL_DOWNLOAD);
});

test('downloader rejects byte and digest mismatches and clears bytes written in the failed batch', async () => {
  const files = fixtureFiles();
  const cache = memoryCache();
  const downloader = createModelDownloader({
    descriptor: descriptor(),
    sources: ['https://proxy.example.test/m'],
    cache,
    concurrency: 1,
    retries: 0,
    fetchImpl: async (url: string | URL | Request) => {
      const href = String(url);
      const hit = files.find((entry) => href === `https://proxy.example.test/m/${entry.path}`);
      if (hit === undefined) return responseOf('missing', 404);
      if (hit.path === 'tokenizer.json') return responseOf(hit.text);
      if (hit.path === 'onnx/vision_encoder_q4.onnx') return responseOf('short');
      return responseOf('WRONG-DIGEST-BYTES');
    },
  });
  await assert.rejects(() => downloader.ensure(), (error: unknown) =>
    error instanceof ModelChecksumError && error.code === BROWSER_ERRORS.MODEL_CHECKSUM);
  assert.equal(cache.entries.size, 0);

  const oversize = createModelDownloader({
    descriptor: descriptor(),
    sources: ['https://proxy.example.test/m'],
    retries: 0,
    fetchImpl: async () => responseOf('X'.repeat(500)),
  });
  await assert.rejects(() => oversize.ensure(), (error: unknown) =>
    error instanceof ModelChecksumError && error.code === BROWSER_ERRORS.MODEL_CHECKSUM);

  const corrupted = memoryCache({ 'tokenizer.json': encode('stale-bytes') });
  const repairCalls: string[] = [];
  const repair = createModelDownloader({
    descriptor: descriptor(),
    sources: ['https://proxy.example.test/m'],
    cache: corrupted,
    retries: 0,
    fetchImpl: async (url: string | URL | Request) => {
      const href = String(url);
      repairCalls.push(href);
      const hit = files.find((entry) => href === `https://proxy.example.test/m/${entry.path}`);
      return hit === undefined ? responseOf('missing', 404) : responseOf(hit.text);
    },
  });
  const report = await repair.verify();
  assert.equal(report.ok, false);
  assert.deepEqual([...report.mismatched], ['tokenizer.json']);
  await repair.ensure();
  assert.ok(repairCalls.includes('https://proxy.example.test/m/tokenizer.json'));
});

test('downloader times out a hanging request and maps transport failures', async () => {
  const hanging = createModelDownloader({
    descriptor: descriptor(),
    sources: ['https://slow.example.test/m'],
    retries: 0,
    timeoutMs: 5,
    fetchImpl: (_url: string | URL | Request, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    }),
  });
  await assert.rejects(() => hanging.ensure(), (error: unknown) =>
    error instanceof ModelDownloadError && error.code === BROWSER_ERRORS.MODEL_TIMEOUT);

  const broken = createModelDownloader({
    descriptor: descriptor(),
    sources: ['https://slow.example.test/m'],
    retries: 0,
    fetchImpl: async () => {
      throw new Error('socket closed');
    },
  });
  await assert.rejects(() => broken.ensure(), (error: unknown) =>
    error instanceof ModelDownloadError && error.code === BROWSER_ERRORS.MODEL_DOWNLOAD
    && /socket closed/.test(error.message));
});

test('loader hands verified files to the model factory once and caches the result', async () => {
  const files = fixtureFiles();
  const downloader = createModelDownloader({
    descriptor: descriptor(),
    sources: ['https://proxy.example.test/m'],
    retries: 0,
    fetchImpl: async (url: string | URL | Request) => {
      const href = String(url);
      const hit = files.find((entry) => href === `https://proxy.example.test/m/${entry.path}`);
      return hit === undefined ? responseOf('missing', 404) : responseOf(hit.text);
    },
  });
  let factoryCalls = 0;
  const loader = createModelLoader({
    downloader,
    modelFactory: (input: { modelId: string; files: ReadonlyMap<string, Uint8Array> }) => {
      factoryCalls += 1;
      return { modelId: input.modelId, count: input.files.size };
    },
  });
  assert.equal(loader.modelId, 'florence-2-base-ft');
  const first = await loader.load();
  const second = await loader.load();
  assert.equal(factoryCalls, 1);
  assert.equal(first.modelId, 'florence-2-base-ft');
  assert.deepEqual(first.model, { modelId: 'florence-2-base-ft', count: 3 });
  assert.equal(second.model, first.model);
});

test('zip extraction accepts stored and deflated entries and rejects unsafe archives', async () => {
  assert.equal(safeArchiveEntryPath('onnx/encoder.onnx'), 'onnx/encoder.onnx');
  for (const bad of ['', 7, '../x', '/abs', 'C:/x', 'a\\b', 'x\0y', 'a'.repeat(513)]) {
    assert.throws(() => safeArchiveEntryPath(bad as string), (error: unknown) =>
      error instanceof ModelExtractError && error.code === BROWSER_ERRORS.MODEL_EXTRACT);
  }
  const entries = [
    { name: 'tokenizer.json', text: '{"a":1}', method: 0 },
    { name: 'onnx/model.onnx', text: 'MODEL-BYTES-'.repeat(20), method: 8 },
  ];
  const zip = buildZip(entries);
  const extracted = await extractZipArchive(zip);
  assert.equal(extracted.size, 2);
  assert.equal(new TextDecoder().decode(extracted.get('tokenizer.json')!), '{"a":1}');
  assert.equal(new TextDecoder().decode(extracted.get('onnx/model.onnx')!), 'MODEL-BYTES-'.repeat(20));

  for (const badInput of [null, 'x', new Uint8Array(4)]) {
    await assert.rejects(() => extractZipArchive(badInput), (error: unknown) =>
      error instanceof ModelExtractError && error.code === BROWSER_ERRORS.MODEL_EXTRACT);
  }
  const noEocd = new Uint8Array(30);
  await assert.rejects(() => extractZipArchive(noEocd), (error: unknown) =>
    error instanceof ModelExtractError && /end-of-central-directory/.test(error.message));
  const traversal = buildZip([{ name: '../escape.txt', text: 'x', method: 0 }]);
  await assert.rejects(() => extractZipArchive(traversal), (error: unknown) =>
    error instanceof ModelExtractError && /escapes the archive/.test(error.message));
  const absolute = buildZip([{ name: '/etc/passwd', text: 'x', method: 0 }]);
  await assert.rejects(() => extractZipArchive(absolute), (error: unknown) =>
    error instanceof ModelExtractError && /must be relative/.test(error.message));
  const duplicate = buildZip([
    { name: 'a.txt', text: 'one', method: 0 },
    { name: 'a.txt', text: 'two', method: 0 },
  ]);
  await assert.rejects(() => extractZipArchive(duplicate), (error: unknown) =>
    error instanceof ModelExtractError && /duplicate entry/.test(error.message));
  const unknownMethod = buildZip([{ name: 'a.txt', text: 'one', method: 0 }]);
  patchMethod(unknownMethod, 99);
  await assert.rejects(() => extractZipArchive(unknownMethod), (error: unknown) =>
    error instanceof ModelExtractError && /compression method 99/.test(error.message));
  const multiDisk = buildZip([{ name: 'a.txt', text: 'one', method: 0 }]);
  const eocd = multiDisk.byteLength - 22;
  multiDisk[eocd + 4] = 1;
  await assert.rejects(() => extractZipArchive(multiDisk), (error: unknown) =>
    error instanceof ModelExtractError && /multi-disk/.test(error.message));
  const truncated = buildZip([{ name: 'a.txt', text: 'one', method: 0 }]).subarray(0, 30);
  await assert.rejects(() => extractZipArchive(truncated), /archive/);
});

test('browser vision accepts downloader and modelFactory as the provider loader', async () => {
  const views: string[] = [];
  const descriptorValue = (await import('@agentix-e/operon-specs')).normalizeModelDescriptor(descriptor());
  let ensures = 0;
  const downloader = {
    descriptor: descriptorValue,
    ensure: async () => {
      ensures += 1;
      return { descriptor: descriptorValue, files: new Map([['tokenizer.json', encode('{}')]]) };
    },
    verify: async () => ({ ok: true, missing: [], mismatched: [] }),
  };
  let loaderCalls = 0;
  const vision = createBrowserVision({
    enabled: true,
    model: 'florence-2-base-ft',
    downloader,
    modelFactory: (input: { modelId: string }) => {
      loaderCalls += 1;
      return { ready: input.modelId };
    },
    annotate: async () => {
      views.push('annotated');
      return {
        schema: 'operon.vision.annotation/1',
        providerId: 'florence-2-base-ft',
        capabilities: ['caption'],
        caption: 'Demo',
      };
    },
  });
  const outcome = await vision.annotate({
    kind: 'image',
    source: { url: 'https://example.test/shot.png' },
  });
  assert.equal(outcome.status, 'ready');
  assert.equal(outcome.annotation?.caption, 'Demo');
  assert.deepEqual(views, ['annotated']);
  assert.equal(loaderCalls, 1);
  assert.equal(ensures, 1);

  for (const bad of [
    { model: 'm', annotate: () => undefined, downloader },
    { model: 'm', annotate: () => undefined, modelFactory: () => undefined },
    { model: 'm', annotate: () => undefined, loader: () => undefined, downloader, modelFactory: () => undefined },
    { annotate: () => undefined, downloader, modelFactory: () => undefined },
    { model: 'm', annotate: () => undefined, downloader: null, modelFactory: () => undefined },
  ]) {
    assert.throws(() => createBrowserVision(bad), (error: unknown) =>
      (error as { code?: string }).code === BROWSER_ERRORS.VISION_CONFIG);
  }
});

function buildZip(entries: Array<{ name: string; text: string; method: number }>): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encode(entry.name);
    const raw = encode(entry.text);
    const body = entry.method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw;
    const local = new Uint8Array(30 + name.length + body.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, entry.method, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    local.set(body, 30 + name.length);
    locals.push(local);
    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, entry.method, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    centrals.push(central);
    offset += local.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(offset + centralSize + 22);
  let cursor = 0;
  for (const part of locals) { out.set(part, cursor); cursor += part.length; }
  for (const part of centrals) { out.set(part, cursor); cursor += part.length; }
  const ev = new DataView(out.buffer);
  ev.setUint32(cursor, 0x06054b50, true);
  ev.setUint16(cursor + 8, entries.length, true);
  ev.setUint16(cursor + 10, entries.length, true);
  ev.setUint32(cursor + 12, centralSize, true);
  ev.setUint32(cursor + 16, offset, true);
  return out;
}

function patchMethod(zip: Uint8Array, method: number): void {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const eocd = zip.byteLength - 22;
  const centralOffset = view.getUint32(eocd + 16, true);
  view.setUint16(centralOffset + 10, method, true);
  view.setUint16(10, method, true);
}

void urlBase;

test('downloader restores a verified archive and refuses every unsafe archive path', async () => {
  const files = fixtureFiles();
  const zip = buildZip(files.map((entry) => ({ name: entry.path, text: entry.text, method: 0 })));
  const archive = { name: 'florence.zip', sha256: sha(zip), bytes: zip.length };
  const zipFetch = async () => new Response(zip, { status: 200 });
  const cache = memoryCache();
  const downloader = createModelDownloader({
    descriptor: descriptor({ archive }),
    sources: ['https://models.example.test'],
    cache,
    fetchImpl: zipFetch,
  });
  const restored = await downloader.restoreArchive('https://proxy.example.test/model.zip');
  assert.equal(restored.ok, true);
  assert.equal(cache.entries.get('tokenizer.json')?.byteLength, files[0]!.bytes);
  assert.equal(cache.entries.get('onnx/vision_encoder_q4.onnx')?.byteLength, files[1]!.bytes);

  const isCode = (code: string, type: new (...args: never[]) => Error = ModelDownloadError) =>
    (error: unknown): boolean => error instanceof type && (error as { code?: string }).code === code;

  const noArchive = createModelDownloader({
    descriptor: descriptor(), sources: ['https://models.example.test'], fetchImpl: zipFetch,
  });
  await assert.rejects(() => noArchive.restoreArchive('https://proxy.example.test/model.zip'),
    isCode(VISION_ERRORS.MODEL_CONFIG));
  await assert.rejects(() => downloader.restoreArchive('   '), isCode(VISION_ERRORS.MODEL_CONFIG));

  const rejecting = (status: number) => createModelDownloader({
    descriptor: descriptor({ archive }), sources: ['https://models.example.test'],
    fetchImpl: async () => new Response('denied', { status }),
  });
  await assert.rejects(() => rejecting(407).restoreArchive('https://proxy.example.test/a.zip'),
    isCode(VISION_ERRORS.MODEL_PROXY_AUTH, ModelProxyAuthError));
  await assert.rejects(() => rejecting(500).restoreArchive('https://proxy.example.test/a.zip'),
    isCode(VISION_ERRORS.MODEL_DOWNLOAD));

  const wrongDigest = createModelDownloader({
    descriptor: descriptor({ archive: { ...archive, sha256: 'f'.repeat(64) } }),
    sources: ['https://models.example.test'], fetchImpl: zipFetch,
  });
  await assert.rejects(() => wrongDigest.restoreArchive('https://proxy.example.test/a.zip'),
    isCode(VISION_ERRORS.MODEL_CHECKSUM, ModelChecksumError));

  const partialZip = buildZip(files.slice(0, 2).map((entry) => ({ name: entry.path, text: entry.text, method: 0 })));
  const partial = createModelDownloader({
    descriptor: descriptor({ archive: { name: 'partial.zip', sha256: sha(partialZip), bytes: partialZip.length } }),
    sources: ['https://models.example.test'], fetchImpl: async () => new Response(partialZip, { status: 200 }),
  });
  await assert.rejects(() => partial.restoreArchive('https://proxy.example.test/a.zip'),
    isCode(VISION_ERRORS.MODEL_EXTRACT, ModelExtractError));

  const longerZip = buildZip([{ name: 'tokenizer.json', text: '{"vocab":{}}   ', method: 0 }]
    .concat(files.slice(1).map((entry) => ({ name: entry.path, text: entry.text, method: 0 }))));
  const longer = createModelDownloader({
    descriptor: descriptor({ archive: { name: 'longer.zip', sha256: sha(longerZip), bytes: longerZip.length } }),
    sources: ['https://models.example.test'], fetchImpl: async () => new Response(longerZip, { status: 200 }),
  });
  await assert.rejects(() => longer.restoreArchive('https://proxy.example.test/a.zip'),
    isCode(VISION_ERRORS.MODEL_CHECKSUM, ModelChecksumError));

  const tamperedZip = buildZip([{ name: 'tokenizer.json', text: '{"vocab":[]}', method: 0 }]
    .concat(files.slice(1).map((entry) => ({ name: entry.path, text: entry.text, method: 0 }))));
  const tampered = createModelDownloader({
    descriptor: descriptor({ archive: { name: 'tampered.zip', sha256: sha(tamperedZip), bytes: tamperedZip.length } }),
    sources: ['https://models.example.test'], fetchImpl: async () => new Response(tamperedZip, { status: 200 }),
  });
  await assert.rejects(() => tampered.restoreArchive('https://proxy.example.test/a.zip'),
    isCode(VISION_ERRORS.MODEL_CHECKSUM, ModelChecksumError));

  const stored = new Map<string, Uint8Array>();
  const failingCache = {
    get: (path: string) => stored.get(path) ?? null,
    delete: (path: string) => { stored.delete(path); },
    put: (path: string, bytes: Uint8Array) => {
      if (path.startsWith('onnx/')) throw new Error('disk full');
      stored.set(path, bytes);
    },
  };
  const failing = createModelDownloader({
    descriptor: descriptor({ archive }), sources: ['https://models.example.test'],
    cache: failingCache, fetchImpl: zipFetch,
  });
  await assert.rejects(() => failing.restoreArchive('https://proxy.example.test/a.zip'),
    (error: unknown) => error instanceof ModelDownloadError && error.message.includes('disk full'));
  assert.equal(stored.size, 0);
});

test('browser vision builds a downloader from declarative model sources', async () => {
  const files = fixtureFiles();
  const server = createServer((req, res) => {
    const hit = files.find((entry) => req.url === `/${entry.path}`);
    if (hit === undefined) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200);
    res.end(Buffer.from(encode(hit.text)));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as { port: number };
  try {
    let factoryCalls = 0;
    const vision = createBrowserVision({
      enabled: true,
      model: 'florence-2-base-ft',
      modelDescriptor: descriptor(),
      sources: [`http://127.0.0.1:${address.port}`],
      modelFactory: (input: { modelId: string }) => {
        factoryCalls += 1;
        return { modelId: input.modelId };
      },
      annotate: async () => ({
        schema: 'operon.vision.annotation/1',
        providerId: 'florence-2-base-ft',
        capabilities: ['caption'],
        caption: 'Declarative',
      }),
    });
    const outcome = await vision.annotate({ kind: 'image', source: { url: 'https://example.test/shot.png' } });
    assert.equal(outcome.status, 'ready');
    assert.equal(outcome.annotation?.caption, 'Declarative');
    assert.equal(factoryCalls, 1);

    for (const bad of [
      { model: 'm', annotate: () => undefined, modelDescriptor: descriptor(), modelFactory: () => undefined },
      { model: 'm', annotate: () => undefined, sources: ['https://x.test'], modelFactory: () => undefined },
      {
        model: 'm', annotate: () => undefined, sources: ['https://x.test'], modelDescriptor: descriptor(),
        downloader: { ensure: () => undefined, descriptor: descriptor() }, modelFactory: () => undefined,
      },
      { model: 'm', annotate: () => undefined, sources: [], modelDescriptor: descriptor(), modelFactory: () => undefined },
      { model: 'm', annotate: () => undefined, modelDescriptor: descriptor() },
      { annotate: () => undefined, sources: ['https://x.test'], modelDescriptor: descriptor(), modelFactory: () => undefined },
      { model: 'm', annotate: () => undefined, modelFactory: () => undefined },
    ]) {
      assert.throws(() => createBrowserVision(bad), (error: unknown) =>
        error instanceof BrowserError && error.code === VISION_ERRORS.VISION_CONFIG);
    }
  } finally {
    server.close();
  }
});

test('downloader covers body-less responses, digest mismatches and concurrent failures', async () => {
  const files = fixtureFiles();
  const progress: Array<{ path: string; loaded: number; total: number }> = [];
  const bodyless = (hit: { text: string }): Response => ({
    status: 200,
    body: null,
    arrayBuffer: async () => encode(hit.text),
  }) as unknown as Response;
  const okDownloader = createModelDownloader({
    descriptor: descriptor(),
    sources: ['https://proxy.example.test/m'],
    retries: 0,
    onProgress: (entry: { path: string; loaded: number; total: number }) => progress.push(entry),
    fetchImpl: async (url: string | URL | Request) => {
      const hit = files.find((entry) => String(url).endsWith(`/${entry.path}`));
      return hit === undefined ? bodyless({ text: '' }) : bodyless(hit);
    },
  });
  const ensured = await okDownloader.ensure();
  assert.equal(ensured.files.size, 3);
  assert.equal(progress.length, 3);

  const short = createModelDownloader({
    descriptor: descriptor(),
    sources: ['https://proxy.example.test/m'],
    retries: 0,
    fetchImpl: async () => bodyless({ text: 'short' }),
  });
  await assert.rejects(() => short.ensure(), (error: unknown) =>
    error instanceof ModelChecksumError && /bytes, expected/.test(error.message));

  const sameLength = createModelDownloader({
    descriptor: descriptor(),
    sources: ['https://proxy.example.test/m'],
    cache: memoryCache(),
    concurrency: 1,
    retries: 0,
    fetchImpl: async (url: string | URL | Request) => {
      const href = String(url);
      if (href.endsWith('/tokenizer.json')) return responseOf('{"vocab":[]}');
      const hit = files.find((entry) => href.endsWith(`/${entry.path}`));
      return hit === undefined ? responseOf('missing', 404) : responseOf(hit.text);
    },
  });
  await assert.rejects(() => sameLength.ensure(), (error: unknown) =>
    error instanceof ModelChecksumError && /SHA-256/.test(error.message));

  assert.throws(() => createModelDownloader({
    descriptor: descriptor(), sources: ['https://proxy.example.test/m'], fetchImpl: 0 as unknown as typeof fetch,
  }), (error: unknown) => error instanceof ModelDownloadError && error.code === BROWSER_ERRORS.MODEL_CONFIG);

  const concurrentCache = memoryCache();
  const concurrent = createModelDownloader({
    descriptor: descriptor(),
    sources: ['https://proxy.example.test/m'],
    cache: concurrentCache,
    concurrency: 3,
    retries: 0,
    fetchImpl: (url: string | URL | Request) => {
      const href = String(url);
      if (href.endsWith('/tokenizer.json')) return Promise.reject(new Error('boom'));
      return new Promise((resolve) => {
        setTimeout(() => {
          const hit = files.find((entry) => href.endsWith(`/${entry.path}`));
          resolve(hit === undefined ? responseOf('missing', 404) : responseOf(hit.text));
        }, 10);
      });
    },
  });
  await assert.rejects(() => concurrent.ensure(), (error: unknown) =>
    error instanceof ModelDownloadError && /boom/.test(error.message));
  assert.equal(concurrentCache.entries.size, 0);

  const throwingCache = {
    get: () => null,
    delete: () => { throw new Error('gone'); },
    put: () => { throw new Error('disk full'); },
  };
  const failedPut = createModelDownloader({
    descriptor: descriptor(),
    sources: ['https://proxy.example.test/m'],
    cache: throwingCache,
    concurrency: 1,
    retries: 0,
    fetchImpl: async (url: string | URL | Request) => {
      const hit = files.find((entry) => String(url).endsWith(`/${entry.path}`));
      return hit === undefined ? responseOf('missing', 404) : responseOf(hit.text);
    },
  });
  await assert.rejects(() => failedPut.ensure(), (error: unknown) =>
    error instanceof ModelDownloadError && /disk full/.test(error.message));

  const stringCache = {
    get: () => null,
    delete: () => undefined,
    put: () => { throw 'offline'; },
  };
  const stringFailure = createModelDownloader({
    descriptor: descriptor(),
    sources: ['https://proxy.example.test/m'],
    cache: stringCache,
    concurrency: 1,
    retries: 0,
    fetchImpl: async (url: string | URL | Request) => {
      const hit = files.find((entry) => String(url).endsWith(`/${entry.path}`));
      return hit === undefined ? responseOf('missing', 404) : responseOf(hit.text);
    },
  });
  await assert.rejects(() => stringFailure.ensure(), (error: unknown) =>
    error instanceof ModelDownloadError && /offline/.test(error.message));

  const reads = new Map<string, number>();
  const poisoned = {
    get: (path: string) => {
      const seen = (reads.get(path) ?? 0) + 1;
      reads.set(path, seen);
      if (path === 'tokenizer.json') return null;
      const hit = files.find((entry) => entry.path === path);
      if (seen > 1) return null;
      return hit === undefined ? null : encode(hit.text);
    },
    put: () => undefined,
    delete: () => undefined,
  };
  const vanished = createModelDownloader({
    descriptor: descriptor(),
    sources: ['https://proxy.example.test/m'],
    cache: poisoned,
    concurrency: 1,
    retries: 0,
    fetchImpl: async (url: string | URL | Request) => {
      const hit = files.find((entry) => String(url).endsWith(`/${entry.path}`));
      return hit === undefined ? responseOf('missing', 404) : responseOf(hit.text);
    },
  });
  await assert.rejects(() => vanished.ensure(), (error: unknown) =>
    error instanceof ModelChecksumError && /missing after download/.test(error.message));

  const cachedPartial = memoryCache({
    'onnx/vision_encoder_q4.onnx': encode(files[1]!.text),
    'onnx/decoder_model_merged_q4.onnx': encode(files[2]!.text),
  });
  const partial = createModelDownloader({
    descriptor: descriptor(),
    sources: ['https://proxy.example.test/m'],
    cache: cachedPartial,
    concurrency: 1,
    retries: 0,
    fetchImpl: async (url: string | URL | Request) => {
      const hit = files.find((entry) => String(url).endsWith(`/${entry.path}`));
      return hit === undefined ? responseOf('missing', 404) : responseOf(hit.text);
    },
  });
  const partialResult = await partial.ensure();
  assert.equal(partialResult.files.size, 3);
  assert.deepEqual([...cachedPartial.entries.keys()].sort(), [
    'onnx/decoder_model_merged_q4.onnx', 'onnx/vision_encoder_q4.onnx', 'tokenizer.json',
  ]);
});

test('zip extraction rejects every structural corruption guard', async () => {
  const stored = buildZip([{ name: 'a.txt', text: 'one', method: 0 }]);
  const deflated = buildZip([{ name: 'a.txt', text: 'one two three four five six seven eight', method: 8 }]);
  const mutate = (source: Uint8Array, change: (view: DataView, zip: Uint8Array) => void): Uint8Array => {
    const copy = new Uint8Array(source);
    change(new DataView(copy.buffer, copy.byteOffset, copy.byteLength), copy);
    return copy;
  };
  const eocd = (zip: Uint8Array): number => zip.byteLength - 22;
  const central = (zip: Uint8Array): number => new DataView(zip.buffer, zip.byteOffset, zip.byteLength).getUint32(eocd(zip) + 16, true);
  const expectExtract = async (zip: Uint8Array, pattern: RegExp): Promise<void> => {
    await assert.rejects(() => extractZipArchive(zip), (error: unknown) =>
      error instanceof ModelExtractError && pattern.test(error.message));
  };
  await expectExtract(mutate(stored, (view) => { view.setUint32(eocd(stored) + 16, 0xffffffff, true); }), /ZIP64/);
  await expectExtract(mutate(stored, (view) => { view.setUint16(eocd(stored) + 10, 300, true); }), /too many entries/);
  await expectExtract(mutate(stored, (view) => { view.setUint32(eocd(stored) + 12, 0xfffffff0, true); }), /outside the archive/);
  await expectExtract(mutate(stored, (view, zip) => { view.setUint32(central(zip), 0, true); }), /malformed/);
  await expectExtract(mutate(stored, (view, zip) => { view.setUint16(central(zip) + 28, 60000, true); }), /name is truncated/);
  await expectExtract(mutate(stored, (_view, zip) => { zip[central(zip) + 46] = 0xff; }), /not valid UTF-8/);
  await expectExtract(mutate(stored, (view, zip) => { view.setUint32(central(zip) + 42, 1, true); }), /local entry header is malformed/);
  await expectExtract(mutate(stored, (view, zip) => {
    const at = central(zip);
    const size = view.getUint32(at + 20, true);
    view.setUint32(at + 20, size + 100, true);
    view.setUint32(at + 24, size + 100, true);
  }), /data is truncated/);
  await expectExtract(mutate(stored, (view, zip) => {
    const at = central(zip);
    const size = view.getUint32(at + 24, true);
    view.setUint32(at + 24, size + 5, true);
  }), /sizes disagree/);
  await expectExtract(mutate(deflated, (view, zip) => {
    const at = central(zip);
    const size = view.getUint32(at + 24, true);
    view.setUint32(at + 24, size + 5, true);
  }), /size mismatch/);
  const corruptDeflate = mutate(deflated, (view, zip) => {
    const nameLength = view.getUint16(26, true);
    const extraLength = view.getUint16(28, true);
    const start = 30 + nameLength + extraLength;
    const compressed = view.getUint32(central(zip) + 20, true);
    for (let offset = start; offset < start + compressed; offset += 1) zip[offset] = 0xff;
  });
  await assert.rejects(() => extractZipArchive(corruptDeflate), (error: unknown) =>
    error instanceof ModelExtractError && /inflated|size mismatch/.test(error.message));

  const holder = globalThis as unknown as { DecompressionStream?: unknown };
  const saved = holder.DecompressionStream;
  holder.DecompressionStream = undefined;
  try {
    await expectExtract(deflated, /needs DecompressionStream/);
  } finally {
    holder.DecompressionStream = saved;
  }
});

test('model downloader trims arbitrarily many trailing slashes from a source', async () => {
  const files = fixtureFiles();
  const requested: string[] = [];
  const downloader = createModelDownloader({
    descriptor: descriptor(),
    sources: [`https://proxy.example.test/models${'/'.repeat(500)}`],
    retries: 0,
    fetchImpl: async (url: string | URL | Request) => {
      const href = String(url);
      requested.push(href);
      const hit = files.find((entry) => href === `https://proxy.example.test/models/${entry.path}`);
      return hit === undefined ? responseOf('missing', 404) : responseOf(hit.text);
    },
  });
  const ensured = await downloader.ensure();
  assert.equal(ensured.files.size, 3);
  assert.equal(requested.length, 3);
  assert.ok(requested.every((url) => url.startsWith('https://proxy.example.test/models/')));
});
