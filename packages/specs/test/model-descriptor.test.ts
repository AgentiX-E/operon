import test from 'node:test';
import assert from 'node:assert/strict';
import * as specs from '../dist/index.js';

const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);
const REVISION = '1'.repeat(40);

const descriptor = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 'operon.model.descriptor/1',
  modelId: 'florence-2-base-ft',
  family: 'florence',
  license: 'MIT',
  source: { repo: 'onnx-community/Florence-2-base-ft', revision: REVISION },
  files: [
    { path: 'tokenizer.json', sha256: HEX_A, bytes: 10 },
    { path: 'onnx/vision_encoder_q4.onnx', sha256: HEX_B, bytes: 2048 },
  ],
  archive: { name: 'florence-2-base-ft.zip', sha256: HEX_B, bytes: 4096 },
  runtime: {
    browser: { preferred: ['webgpu', 'wasm'], dtype: 'q4' },
    node: { executionProviders: ['cpu'] },
  },
  capabilities: ['caption', 'ocr'],
  tokenizer: { path: 'tokenizer.json', sha256: HEX_A },
  notes: 'Resident local vision model.',
  ...overrides,
});

test('model descriptor contract exposes frozen constants and browser model error codes', () => {
  assert.equal(specs.MODEL_DESCRIPTOR_SCHEMA, 'operon.model.descriptor/1');
  assert.equal(Object.isFrozen(specs.MODEL_DESCRIPTOR_LIMITS), true);
  assert.equal(specs.MODEL_DESCRIPTOR_LIMITS.files, 64);
  assert.deepEqual([...specs.MODEL_RUNTIME_BROWSER_BACKENDS], ['webgpu', 'wasm']);
  assert.ok(specs.MODEL_NODE_EXECUTION_PROVIDERS.includes('cpu'));
  assert.equal(specs.BROWSER_ERRORS.MODEL_CONFIG, 'E_BROWSER_MODEL_CONFIG');
  assert.equal(specs.BROWSER_ERRORS.MODEL_DOWNLOAD, 'E_BROWSER_MODEL_DOWNLOAD');
  assert.equal(specs.BROWSER_ERRORS.MODEL_CHECKSUM, 'E_BROWSER_MODEL_CHECKSUM');
  assert.equal(specs.BROWSER_ERRORS.MODEL_EXTRACT, 'E_BROWSER_MODEL_EXTRACT');
  assert.equal(specs.BROWSER_ERRORS.MODEL_PROXY_AUTH, 'E_BROWSER_MODEL_PROXY_AUTH');
  assert.equal(specs.BROWSER_ERRORS.MODEL_TIMEOUT, 'E_BROWSER_MODEL_TIMEOUT');
  assert.equal(Object.isFrozen(specs.BROWSER_ERRORS), true);
});

test('normalizeModelDescriptor fills the schema, trims text and deep-freezes the result', () => {
  const normalized = specs.normalizeModelDescriptor({
    ...descriptor(),
    schema: undefined,
    modelId: '  florence-2-base-ft  ',
    family: ' florence ',
    license: ' MIT ',
  });
  assert.equal(normalized.schema, 'operon.model.descriptor/1');
  assert.equal(normalized.modelId, 'florence-2-base-ft');
  assert.equal(normalized.family, 'florence');
  assert.equal(normalized.license, 'MIT');
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(Object.isFrozen(normalized.source), true);
  assert.equal(Object.isFrozen(normalized.files), true);
  assert.equal(Object.isFrozen(normalized.files[0]), true);
  assert.equal(Object.isFrozen(normalized.archive), true);
  assert.equal(Object.isFrozen(normalized.runtime), true);
  assert.equal(Object.isFrozen(normalized.runtime.browser), true);
  assert.equal(Object.isFrozen(normalized.runtime.browser?.preferred), true);
  assert.equal(Object.isFrozen(normalized.capabilities), true);
  assert.equal(Object.isFrozen(normalized.tokenizer), true);
  const minimal = specs.normalizeModelDescriptor(descriptor({
    archive: undefined, tokenizer: undefined, notes: undefined,
  }));
  assert.equal(minimal.archive, undefined);
  assert.equal(minimal.tokenizer, undefined);
  assert.equal(minimal.notes, undefined);
  const nodeOnly = specs.normalizeModelDescriptor(descriptor({
    runtime: { node: { executionProviders: ['cpu', 'cuda'] } },
  }));
  assert.equal(nodeOnly.runtime.browser, undefined);
  assert.deepEqual([...(nodeOnly.runtime.node?.executionProviders ?? [])], ['cpu', 'cuda']);
  const browserOnly = specs.normalizeModelDescriptor(descriptor({
    runtime: { browser: { preferred: ['wasm'] } },
  }));
  assert.equal(browserOnly.runtime.node, undefined);
});

test('normalizeModelDescriptor rejects missing and malformed core fields', () => {
  assert.throws(() => specs.normalizeModelDescriptor(null), /model descriptor must be an object/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({ schema: 'operon.model.descriptor/2' })),
    /schema must be operon\.model\.descriptor\/1/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({ extra: true })),
    /unknown field extra/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({ modelId: 'Florence 2' })),
    /lowercase slug/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({ modelId: 'a'.repeat(129) })),
    /modelId/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({ family: '' })), /family/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({ license: '' })), /license/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({ source: { repo: 'no-slash', revision: REVISION } })),
    /owner\/name/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({ source: { repo: 'a/b', revision: 'HEAD' } })),
    /pinned 40- or 64-character/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({ source: { repo: 'a/b', revision: REVISION, x: 1 } })),
    /unknown field x/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({ runtime: {} })),
    /runtime must declare/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({ capabilities: [] })), /capabilities/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({ capabilities: ['smell'] })), /capabilities entries/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({ capabilities: ['ocr', 'ocr'] })), /duplicates/);
});

test('normalizeModelDescriptor rejects malformed file entries and unsafe paths', () => {
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({ files: [] })), /files must be a non-empty array/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({ files: 'x' })), /files must be a non-empty array/);
  const many = Array.from({ length: 65 }, (_, index) => ({
    path: `f${index}.bin`, sha256: HEX_A, bytes: 1,
  }));
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({ files: many })), /at most 64/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({
    files: [{ path: '/abs.bin', sha256: HEX_A, bytes: 1 }],
  })), /relative POSIX path/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({
    files: [{ path: 'a/../b.bin', sha256: HEX_A, bytes: 1 }],
  })), /parent segments/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({
    files: [{ path: 'a//b.bin', sha256: HEX_A, bytes: 1 }],
  })), /empty, dot or parent/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({
    files: [{ path: 'a\\b.bin', sha256: HEX_A, bytes: 1 }],
  })), /relative POSIX path/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({
    files: [{ path: 'model.onnx', sha256: 'XYZ', bytes: 1 }],
  })), /64 lowercase hex/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({
    files: [{ path: 'model.onnx', sha256: HEX_A, bytes: 0 }],
  })), /positive integer/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({
    files: [{ path: 'model.onnx', sha256: HEX_A, bytes: 1.5 }],
  })), /positive integer/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({
    files: [
      { path: 'model.onnx', sha256: HEX_A, bytes: 1 },
      { path: 'model.onnx', sha256: HEX_B, bytes: 2 },
    ],
  })), /duplicate file path/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({
    files: [{ path: 'model.onnx', sha256: HEX_A, bytes: 1, mode: '0644' }],
  })), /unknown field mode/);
});

test('normalizeModelDescriptor validates archive, runtime backends and tokenizer consistency', () => {
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({
    archive: { name: '../evil.zip', sha256: HEX_A, bytes: 1 },
  })), /plain file name/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({
    archive: { name: 'model.zip', sha256: 'bad', bytes: 1 },
  })), /64 lowercase hex/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({
    runtime: { browser: { preferred: [] } },
  })), /non-empty array/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({
    runtime: { browser: { preferred: ['vulkan'] } },
  })), /webgpu, wasm/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({
    runtime: { browser: { preferred: ['wasm', 'wasm'] } },
  })), /duplicates/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({
    runtime: { node: { executionProviders: ['tensorrt'] } },
  })), /executionProviders entries/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({
    tokenizer: { path: 'tokenizer.json', sha256: HEX_B },
  })), /same sha256/);
  assert.throws(() => specs.normalizeModelDescriptor(descriptor({
    tokenizer: { path: 'missing.json', sha256: HEX_A },
  })), /same sha256/);
  const withCustomRuntimeFields = specs.normalizeModelDescriptor(descriptor({
    runtime: { node: { executionProviders: ['cpu'] }, browser: { preferred: ['webgpu'] } },
    notes: '  note  ',
  }));
  assert.equal(withCustomRuntimeFields.notes, 'note');
});

test('normalizeModelDescriptor is independent of the input object and deterministic', () => {
  const input = descriptor();
  const snapshot = JSON.stringify(input);
  const first = specs.normalizeModelDescriptor(input);
  const second = specs.normalizeModelDescriptor(input);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(input), snapshot);
  assert.notEqual(first.files, (input.files as unknown[]));
});
