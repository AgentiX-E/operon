import test from 'node:test';
import assert from 'node:assert/strict';
import * as specs from '../dist/index.js';

const expectTypeError = (fn: () => unknown, label: string): void => {
  assert.throws(fn, TypeError, label);
};

const annotation = (): Record<string, unknown> => ({
  schema: 'operon.vision.annotation/1',
  providerId: 'florence-2-base-ft',
  capabilities: ['caption', 'ocr'],
  caption: 'A login page with a form',
  ocr: [{ text: 'Sign in', box: { x: 1, y: 2, width: 3, height: 4 } }, { text: 'Password' }],
  labels: ['button', 'input'],
  regions: [{ label: 'Sign in', box: { x: 0, y: 0, width: 0.5, height: 0.2 } }],
  grounding: [{ label: 'Email field', box: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 } }],
  confidence: 0.9,
});

test('vision contracts expose frozen vocabularies and limits', () => {
  assert.equal(specs.VISION_TEXT_CONTRACT, 'operon.vision.text/1');
  assert.equal(specs.VISION_ANNOTATION_SCHEMA, 'operon.vision.annotation/1');
  assert.equal(Object.isFrozen(specs.VISION_CAPABILITIES), true);
  assert.deepEqual([...specs.VISION_CAPABILITIES], ['caption', 'ocr', 'labels', 'regions', 'grounding']);
  assert.equal(Object.isFrozen(specs.VISION_LIMITS), true);
  assert.equal(specs.VISION_LIMITS.maxFrames, 64);
  assert.equal(Object.isFrozen(specs.VISION_PROVIDER_ERRORS), true);
  assert.equal(specs.VISION_PROVIDER_ERRORS.CONFIG, 'E_VISION_PROVIDER_CONFIG');
  assert.equal(specs.VISION_PROVIDER_ERRORS.DUPLICATE, 'E_VISION_PROVIDER_DUPLICATE');
  assert.equal(specs.VISION_PROVIDER_ERRORS.SHAPE, 'E_VISION_PROVIDER_SHAPE');
  assert.equal(specs.VISION_PROVIDER_ERRORS.FAILED, 'E_VISION_PROVIDER_FAILED');
});

test('normalizeVisionAnnotation accepts a full annotation and freezes it deeply', () => {
  const normalized = specs.normalizeVisionAnnotation(annotation());
  assert.equal(normalized.schema, 'operon.vision.annotation/1');
  assert.equal(normalized.providerId, 'florence-2-base-ft');
  assert.deepEqual([...normalized.capabilities], ['caption', 'ocr']);
  assert.equal(normalized.caption, 'A login page with a form');
  assert.equal(normalized.ocr?.length, 2);
  assert.deepEqual(normalized.labels, ['button', 'input']);
  assert.equal(normalized.regions?.[0]?.label, 'Sign in');
  assert.equal(normalized.grounding?.[0]?.box.height, 0.1);
  assert.equal(normalized.confidence, 0.9);
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(Object.isFrozen(normalized.capabilities), true);
  assert.equal(Object.isFrozen(normalized.ocr), true);
  assert.equal(Object.isFrozen(normalized.ocr?.[0]), true);
  assert.equal(Object.isFrozen(normalized.ocr?.[0]?.box), true);
  assert.equal(Object.isFrozen(normalized.regions?.[0]), true);
  const minimal = specs.normalizeVisionAnnotation({
    schema: 'operon.vision.annotation/1',
    providerId: 'p',
    capabilities: ['caption'],
    caption: 'x'.repeat(20),
  });
  assert.equal(minimal.caption, 'x'.repeat(20));
  const clipped = specs.normalizeVisionAnnotation({
    schema: 'operon.vision.annotation/1',
    providerId: 'p',
    capabilities: ['caption'],
    caption: 'y'.repeat(5000),
  });
  assert.equal(clipped.caption?.length, 4096);
});

test('normalizeVisionAnnotation rejects malformed annotations with invalid-annotation paths', () => {
  const bad: Array<[unknown, string]> = [
    [null, 'annotation'],
    [[], 'annotation'],
    [{ ...annotation(), extra: 1 }, 'annotation'],
    [{ ...annotation(), schema: 'other' }, 'schema'],
    [{ ...annotation(), providerId: 7 }, 'providerId'],
    [{ ...annotation(), providerId: '' }, 'providerId'],
    [{ ...annotation(), capabilities: 'caption' }, 'capabilities'],
    [{ ...annotation(), capabilities: [] }, 'capabilities'],
    [{ ...annotation(), capabilities: ['caption', 'caption'] }, 'capabilities'],
    [{ ...annotation(), capabilities: ['thermal'] }, 'capabilities'],
    [{ ...annotation(), capabilities: ['caption', 'ocr', 'labels', 'regions', 'grounding', 'caption'] }, 'capabilities'],
    [{ ...annotation(), caption: 7 }, 'caption'],
    [{ ...annotation(), caption: '  ' }, 'caption'],
    [{ ...annotation(), caption: 'z'.repeat(4097 * 8 + 1) }, 'caption'],
    [{ ...annotation(), ocr: 'x' }, 'ocr'],
    [{ ...annotation(), ocr: [] }, 'ocr'],
    [{ ...annotation(), ocr: Array.from({ length: 257 }, () => ({ text: 'x' })) }, 'ocr'],
    [{ ...annotation(), ocr: [null] }, 'ocr'],
    [{ ...annotation(), ocr: [{ text: 'x', extra: 1 }] }, 'ocr'],
    [{ ...annotation(), ocr: [{ text: '' }] }, 'ocr'],
    [{ ...annotation(), ocr: [{ text: 'x', box: 'box' }] }, 'ocr'],
    [{ ...annotation(), ocr: [{ text: 'x', box: { x: -1, y: 0, width: 1, height: 1 } }] }, 'box'],
    [{ ...annotation(), ocr: [{ text: 'x', box: { x: 0, y: 0, width: 1, height: 1, z: 2 } }] }, 'box'],
    [{ ...annotation(), labels: 'x' }, 'labels'],
    [{ ...annotation(), labels: [] }, 'labels'],
    [{ ...annotation(), labels: Array.from({ length: 65 }, () => 'a') }, 'labels'],
    [{ ...annotation(), labels: [''] }, 'labels'],
    [{ ...annotation(), regions: 'x' }, 'regions'],
    [{ ...annotation(), regions: [] }, 'regions'],
    [{ ...annotation(), regions: [{ label: 'a' }] }, 'regions'],
    [{ ...annotation(), regions: [{ label: 7, box: { x: 0, y: 0, width: 1, height: 1 } }] }, 'regions'],
    [{ ...annotation(), regions: [{ label: 'a', box: { x: 0, y: 0, width: 1 } }] }, 'box'],
    [{ ...annotation(), grounding: [{ label: 'a', box: { x: 0, y: 0, width: 1, height: 1 }, z: 1 }] }, 'grounding'],
    [{ schema: 'operon.vision.annotation/1', providerId: 'p', capabilities: ['caption'] }, 'annotation'],
    [{ ...annotation(), confidence: 'high' }, 'confidence'],
    [{ ...annotation(), confidence: 1.5 }, 'confidence'],
    [{ ...annotation(), confidence: Number.NaN }, 'confidence'],
  ];
  for (const [input, path] of bad) {
    assert.throws(
      () => specs.normalizeVisionAnnotation(input),
      (error: unknown) => error instanceof TypeError && error.message.startsWith('invalid-annotation:')
        && error.message.includes(path),
      path,
    );
  }
});

test('normalizeVisionInput normalizes images and frame sequences', () => {
  const byUrl = specs.normalizeVisionInput({ kind: 'image', source: { url: 'https://example.test/a.png' }, mediaType: 'image/png' });
  assert.equal(byUrl.kind, 'image');
  assert.equal(Object.isFrozen(byUrl), true);
  const byBytes = specs.normalizeVisionInput({ kind: 'image', source: { bytes: Uint8Array.from([1, 2, 3]) } });
  assert.equal(byBytes.kind, 'image');
  if (byBytes.kind === 'image') {
    assert.equal(byBytes.source.bytes?.length, 3);
    assert.notEqual(byBytes.source.bytes, undefined);
    byBytes.source.bytes![0] = 9;
    assert.equal(byBytes.source.bytes![0], 9);
  }
  const byPath = specs.normalizeVisionInput({ kind: 'image', source: { path: '/tmp/shot.png' } });
  assert.equal(byPath.kind, 'image');
  const data = specs.normalizeVisionInput({ kind: 'image', source: { url: 'data:image/png;base64,AAAA' } });
  assert.equal(data.kind, 'image');
  const frames = specs.normalizeVisionInput({
    kind: 'frames',
    frames: [{ kind: 'image', source: { url: 'https://example.test/1.png' } }, { kind: 'image', source: { path: '/tmp/2.png' } }],
    timestamps: [0, 1.5],
  });
  assert.equal(frames.kind, 'frames');
  if (frames.kind === 'frames') {
    assert.equal(frames.frames.length, 2);
    assert.deepEqual([...(frames.timestamps ?? [])], [0, 1.5]);
    assert.equal(Object.isFrozen(frames), true);
    assert.equal(Object.isFrozen(frames.frames), true);
  }
});

test('normalizeVisionInput rejects malformed images and frame sequences', () => {
  const bad: unknown[] = [
    null, [], 'x', { kind: 'video' },
    { kind: 'image' },
    { kind: 'image', source: {} },
    { kind: 'image', source: { path: '/a', url: 'https://x.test/a' } },
    { kind: 'image', source: { path: 7 } },
    { kind: 'image', source: { path: '' } },
    { kind: 'image', source: { url: 'ftp://x.test/a' } },
    { kind: 'image', source: { url: 'javascript:alert(1)' } },
    { kind: 'image', source: { bytes: 'nope' } },
    { kind: 'image', source: { bytes: new Uint8Array(0) } },
    { kind: 'image', source: { bytes: new Uint8Array(1), mediaType: 7 } },
    { kind: 'image', source: { url: 'https://x.test/a' }, mediaType: '' },
    { kind: 'image', source: { url: 'https://x.test/a' }, extra: 1 },
    { kind: 'image', source: { url: 'https://x.test/a', extra: 1 } },
    { kind: 'frames' },
    { kind: 'frames', frames: 'x' },
    { kind: 'frames', frames: [] },
    { kind: 'frames', frames: Array.from({ length: 65 }, () => ({ kind: 'image', source: { path: '/a.png' } })) },
    { kind: 'frames', frames: [{ kind: 'frames', frames: [] }] },
    { kind: 'frames', frames: [{ kind: 'image', source: { path: '/a.png' } }], extra: 1 },
    { kind: 'frames', frames: [{ kind: 'image', source: { path: '/a.png' } }], timestamps: 'x' },
    { kind: 'frames', frames: [{ kind: 'image', source: { path: '/a.png' } }], timestamps: [0, 1] },
    { kind: 'frames', frames: [{ kind: 'image', source: { path: '/a.png' } }], timestamps: [Number.NaN] },
    { kind: 'frames', frames: [{ kind: 'image', source: { path: '/a.png' } }], timestamps: [-1] },
  ];
  for (const input of bad) expectTypeError(() => specs.normalizeVisionInput(input), JSON.stringify(input));
});

test('normalizeVisionRequest defaults to caption and validates overrides', () => {
  const defaults = specs.normalizeVisionRequest(undefined);
  assert.deepEqual([...defaults.tasks], ['caption']);
  assert.equal(Object.isFrozen(defaults), true);
  const explicit = specs.normalizeVisionRequest({ maxTokens: 128, locale: 'zh-CN' });
  assert.deepEqual([...explicit.tasks], ['caption']);
  assert.equal(explicit.maxTokens, 128);
  assert.equal(explicit.locale, 'zh-CN');
  const both = specs.normalizeVisionRequest({ tasks: ['caption', 'ocr', 'labels', 'regions', 'grounding'] });
  assert.equal(both.tasks.length, 5);
  const clippedLocale = specs.normalizeVisionRequest({ locale: 'x'.repeat(33) });
  assert.equal(clippedLocale.locale?.length, 32);
  for (const input of [
    null, [], { extra: 1 }, { tasks: 'caption' }, { tasks: [] }, { tasks: ['thermal'] },
    { tasks: ['caption', 'caption'] }, { maxTokens: 0 }, { maxTokens: 4097 }, { maxTokens: 1.5 },
    { maxTokens: '128' }, { locale: 7 }, { locale: '' }, { locale: 'x'.repeat(257) },
  ]) {
    expectTypeError(() => specs.normalizeVisionRequest(input), JSON.stringify(input));
  }
});

test('normalizeVisionAnnotation accepts every optional content field alone and clips text bounds', () => {
  const base = { schema: 'operon.vision.annotation/1', providerId: 'p', capabilities: ['caption'] };
  for (const content of [
    { caption: '  padded  ' },
    { ocr: [{ text: '  short  ' }] },
    { labels: ['  alpha  '] },
    { regions: [{ label: '  box  ', box: { x: 0, y: 0, width: 1, height: 1 } }] },
    { grounding: [{ label: 'ground', box: { x: 0.5, y: 0.5, width: 0.25, height: 0.25 } }] },
  ]) {
    const normalized = specs.normalizeVisionAnnotation({ ...base, ...content });
    assert.equal(Object.isFrozen(normalized), true);
  }
  const clipped = specs.normalizeVisionAnnotation({
    ...base,
    caption: 'a'.repeat(4096 * 8),
    labels: ['b'.repeat(128 * 8)],
    ocr: [{ text: 'c'.repeat(900 * 8) }],
    confidence: 1,
  });
  assert.equal(clipped.caption?.length, 4096);
  assert.equal(clipped.labels?.[0]?.length, 128);
  assert.equal(clipped.ocr?.[0]?.text.length, 900);
  assert.equal(clipped.confidence, 1);
  const zeroConfidence = specs.normalizeVisionAnnotation({ ...base, caption: 'x', confidence: 0 });
  assert.equal(zeroConfidence.confidence, 0);
  const maxRegions = specs.normalizeVisionAnnotation({
    ...base,
    regions: Array.from({ length: 128 }, (_, index) => ({
      label: `r${String(index)}`, box: { x: 0, y: 0, width: 1, height: 1 },
    })),
  });
  assert.equal(maxRegions.regions?.length, 128);
});

test('normalizeVisionAnnotation rejects structural and path violations beyond the basics', () => {
  const base = {
    schema: 'operon.vision.annotation/1',
    providerId: 'p',
    capabilities: ['caption'],
    caption: 'ok',
  };
  const bad: Array<[unknown, string]> = [
    [{ ...base, providerId: ' '.repeat(3) }, 'providerId'],
    [{ ...base, providerId: 'p'.repeat(128 * 8 + 1) }, 'providerId'],
    [{ ...base, capabilities: [null] }, 'capabilities'],
    [{ ...base, ocr: [{ text: 'x', box: null }] }, 'box'],
    [{ ...base, ocr: [{ text: 'x', box: { x: '1', y: 0, width: 1, height: 1 } }] }, 'box'],
    [{ ...base, ocr: [{ text: 'x', box: { x: 0, y: Number.NaN, width: 1, height: 1 } }] }, 'box'],
    [{ ...base, ocr: [{ text: 'x', box: { x: 0, y: 0, width: 1, height: 1, extra: 1 } }] }, 'box'],
    [{ ...base, labels: [7] }, 'labels'],
    [{ ...base, regions: null }, 'regions'],
    [{ ...base, regions: [{ label: 'a', box: { x: 0, y: 0, width: 1, height: 1 }, extra: 1 }] }, 'regions'],
    [{ ...base, regions: [{ label: 'a' }] }, 'regions'],
    [{ ...base, grounding: Array.from({ length: 129 }, () => ({
      label: 'g', box: { x: 0, y: 0, width: 1, height: 1 },
    })) }, 'grounding'],
    [{ schema: 'operon.vision.annotation/1', providerId: 'p', capabilities: ['caption'], confidence: 0.5 }, 'annotation'],
  ];
  for (const [input, path] of bad) {
    assert.throws(
      () => specs.normalizeVisionAnnotation(input),
      (error: unknown) => error instanceof TypeError && error.message.startsWith('invalid-annotation:')
        && error.message.includes(path),
      path,
    );
  }
});

test('normalizeVisionInput clips path, url and media type at their limits', () => {
  const longUrl = `https://example.test/${'a'.repeat(2048 * 8)}`;
  assert.throws(() => specs.normalizeVisionInput({ kind: 'image', source: { url: longUrl } }), TypeError);
  const padded = specs.normalizeVisionInput({
    kind: 'image',
    source: { url: `https://example.test/${'a'.repeat(3000)}` },
  });
  if (padded.kind === 'image') assert.equal(padded.source.url?.length, 2048);
  const clippedPath = specs.normalizeVisionInput({
    kind: 'image',
    source: { path: '/tmp/'.padEnd(1500, 'p') },
  });
  if (clippedPath.kind === 'image') assert.equal(clippedPath.source.path?.length, 1024);
  const clippedMedia = specs.normalizeVisionInput({
    kind: 'image',
    source: { url: 'https://example.test/a.png' },
    mediaType: 'image/png'.padEnd(100, 'x'),
  });
  if (clippedMedia.kind === 'image') assert.equal(clippedMedia.mediaType?.length, 64);
  const framesNoTimes = specs.normalizeVisionInput({
    kind: 'frames',
    frames: [{ kind: 'image', source: { url: 'https://example.test/a.png' } }],
  });
  assert.equal(framesNoTimes.kind, 'frames');
  if (framesNoTimes.kind === 'frames') assert.equal(framesNoTimes.timestamps, undefined);
});

test('normalizeVisionInput rejects malformed source and frame combinations', () => {
  const bad: unknown[] = [
    { kind: 'image', source: null },
    { kind: 'image', source: 'x' },
    { kind: 'image', source: { url: 'https://x.test/a', path: '/a', bytes: new Uint8Array([1]) } },
    { kind: 'image', source: { url: 'https://x.test/a', extra: 1 } },
    { kind: 'image', source: { path: '   ' } },
    { kind: 'image', source: { url: `https://x.test/${'a'.repeat(2048 * 8)}` } },
    { kind: 'image', source: { bytes: new Uint8Array(1), mediaType: '' } },
    { kind: 'image', source: { bytes: new Uint8Array(1) }, mediaType: 'm'.repeat(64 * 8 + 1) },
    { kind: 'frames', frames: [null] },
    { kind: 'frames', frames: [{ kind: 'image', source: { url: 'https://x.test/a' } }], timestamps: [0, 1] },
    { kind: 'frames', frames: [{ kind: 'image', source: { url: 'https://x.test/a' } }], timestamps: ['0'] },
    { kind: 'frames', frames: [{ kind: 'image', source: { url: 'https://x.test/a' } }], timestamps: [Number.POSITIVE_INFINITY] },
  ];
  for (const input of bad) expectTypeError(() => specs.normalizeVisionInput(input), JSON.stringify(input));
});

test('normalizeVisionRequest keeps task order and accepts boundary token budgets', () => {
  const ordered = specs.normalizeVisionRequest({ tasks: ['ocr', 'caption', 'ocr'.replace('ocr', 'labels')], maxTokens: 1 });
  assert.deepEqual([...ordered.tasks], ['ocr', 'caption', 'labels']);
  assert.equal(ordered.maxTokens, 1);
  const max = specs.normalizeVisionRequest({ maxTokens: 4096 });
  assert.equal(max.maxTokens, 4096);
  assert.equal(max.tasks[0], 'caption');
  assert.throws(() => specs.normalizeVisionRequest({ tasks: [null] }), TypeError);
  assert.throws(() => specs.normalizeVisionRequest({ locale: '  ' }), TypeError);
  assert.throws(() => specs.normalizeVisionRequest({ maxTokens: 4096.5 }), TypeError);
});
