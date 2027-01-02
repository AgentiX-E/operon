import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEnvelope, captureSnapshot, diffSnapshots, dhash, hammingDistance,
} from '../dist/index.js';
import type { BrowserSnapshot, FrameImage } from '../dist/index.js';
import { agent as __agent } from '@agentix-e/operon-runtime';
const { hash } = __agent;

const expectType = (fn: () => unknown, label: string): void => {
  assert.throws(fn, TypeError, label);
};

function gradient(width = 9, height = 8): FrameImage {
  const pixels: number[] = [];
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) pixels.push((x * 17 + y * 3) % 256);
  return { width, height, pixels };
}

function snapshot(overrides: Record<string, unknown> = {}): BrowserSnapshot {
  return captureSnapshot({
    url: 'https://example.test/page',
    title: 'Example',
    lines: ['alpha', 'beta'],
    text: 'alpha\nbeta',
    controls: [{ ref: 'e1', name: 'Search', value: '', disabled: false }],
    nodeCount: 3,
    htmlBytes: 200,
    ...overrides,
  });
}

test('dhash is deterministic, produces 16 hex characters and responds to pixels', () => {
  const uniform: FrameImage = { width: 2, height: 2, pixels: [5, 5, 5, 5] };
  assert.equal(dhash(uniform), '0000000000000000');
  const ascending: FrameImage = { width: 9, height: 8, pixels: Array.from({ length: 72 }, (_, index) => index % 9) };
  const hashA = dhash(ascending);
  assert.match(hashA, /^[0-9a-f]{16}$/);
  assert.equal(hashA, dhash(ascending));
  const descending: FrameImage = { width: 9, height: 8, pixels: Array.from({ length: 72 }, (_, index) => 8 - (index % 9)) };
  assert.notEqual(dhash(descending), hashA);
  assert.equal(hammingDistance(hashA, hashA), 0);
  assert.ok(hammingDistance(hashA, dhash(descending)) > 0);
  assert.equal(hammingDistance('00', 'ff'), 8);
  assert.equal(dhash({ width: 1, height: 1, pixels: [7] }), '0000000000000000');
});

test('dhash and hammingDistance reject malformed inputs', () => {
  for (const bad of [null, [], { width: 0, height: 1, pixels: [] }, { width: 1.5, height: 1, pixels: [1] },
    { width: 1, height: '1', pixels: [1] }, { width: 1, height: 1, pixels: 'x' }, { width: 2, height: 1, pixels: [1] },
    { width: 1, height: 1, pixels: [Number.NaN] }, { width: 1, height: 1, pixels: ['x'] },
    { width: 1, height: 1, pixels: [1], bytes: -1 }]) {
    expectType(() => dhash(bad as never), JSON.stringify(bad));
  }
  for (const [left, right] of [[1, '00'], ['a', 'b'], ['00', '0000'], ['0', '0'], ['zz', '00']] as const) {
    expectType(() => hammingDistance(left as never, right as never), `${String(left)}/${String(right)}`);
  }
});

test('captureSnapshot adapts DOM accessors and fills defaults', () => {
  let textReads = 0;
  const accessor = {
    url: () => 'https://example.test',
    title: () => 'Title',
    visibility: () => 'partial',
    text: () => { textReads += 1; return 'line one\nline two'; },
    controls: () => [{ ref: 'r1', name: 'Go', disabled: true }],
  };
  const captured = captureSnapshot(accessor);
  assert.equal(textReads, 1);
  assert.equal(captured.visibility, 'partial');
  assert.deepEqual(captured.lines, ['line one', 'line two']);
  assert.equal(captured.text, 'line one\nline two');
  assert.deepEqual(captured.controls, [{ ref: 'r1', name: 'Go', disabled: true }]);
  assert.equal(captured.nodeCount, 3);
  assert.equal(captured.htmlBytes, 17);
  assert.equal(Object.isFrozen(captured), true);
  assert.equal(Object.isFrozen(captured.lines), true);
  assert.equal(Object.isFrozen(captured.controls[0]), true);
  const explicit = captureSnapshot({
    url: 'https://x.test', title: 'X', visibility: 'hidden', lines: ['a'], text: 'a',
    controls: [], nodeCount: 9, htmlBytes: 99,
  });
  assert.equal(explicit.visibility, 'hidden');
  assert.equal(explicit.nodeCount, 9);
  const clipped = captureSnapshot({ url: 'https://x.test', title: 'X', lines: ['q'.repeat(1200)], text: 'q'.repeat(1200) });
  assert.equal(clipped.lines[0]?.length, 1000);
  const longLines = captureSnapshot({ url: 'https://x.test', title: 'X', lines: new Array(600).fill('x'), text: 'x' });
  assert.equal(longLines.lines.length, 512);
});

test('captureSnapshot rejects malformed sources and fields', () => {
  for (const bad of [null, 'x', [], 7, {}, { url: 7, title: 'x' }, { url: () => 'u' }, { url: () => 'u', title: 7 }]) {
    expectType(() => captureSnapshot(bad as never), JSON.stringify(bad));
  }
  const valid = { url: 'https://x.test', title: 'X' };
  for (const bad of [
    { ...valid, visibility: 'gone' },
    { ...valid, lines: 'x' },
    { ...valid, lines: [7] },
    { ...valid, text: 7 },
    { ...valid, controls: 'x' },
    { ...valid, controls: [null] },
    { ...valid, controls: [{ ref: '', name: 'n' }] },
    { ...valid, controls: [{ ref: 'r', name: 7 }] },
    { ...valid, controls: [{ ref: 'r', name: 'n', value: 7 }] },
    { ...valid, controls: [{ ref: 'r', name: 'n', disabled: 'x' }] },
    { ...valid, nodeCount: -1 },
    { ...valid, htmlBytes: 1.5 },
  ]) expectType(() => captureSnapshot(bad), JSON.stringify(bad));
  expectType(() => captureSnapshot({ url: () => 'u', title: () => 't', text: 7 }), 'accessor text');
  expectType(() => captureSnapshot({ url: () => 'u', title: () => 't', lines: () => 'x' }), 'accessor lines');
  expectType(() => captureSnapshot({ url: () => 'u', title: () => 't', controls: () => 'x' }), 'accessor controls');
  expectType(() => captureSnapshot({ url: () => 'u', title: () => 7 }), 'accessor title');
  expectType(() => captureSnapshot({ url: () => 7, title: () => 't' }), 'accessor url');
});

test('diffSnapshots computes added, removed, updated lines and changed controls', () => {
  const before = snapshot();
  const same = diffSnapshots(before, snapshot());
  assert.deepEqual(same, { text: { added: [], removed: [], updated: [] }, controls: [], domChanged: false });
  const after = snapshot({
    lines: ['alpha', 'gamma', 'delta'],
    text: 'alpha\ngamma\ndelta',
    controls: [
      { ref: 'e1', name: 'Search', value: 'q', disabled: false },
      { ref: 'e2', name: 'Submit', disabled: false },
    ],
  });
  const diff = diffSnapshots(before, after);
  assert.deepEqual(diff.text, { added: ['delta'], removed: [], updated: ['gamma'] });
  assert.deepEqual(diff.controls, [
    { ref: 'e1', name: 'Search', value: 'q', disabled: false },
    { ref: 'e2', name: 'Submit', disabled: false },
  ]);
  assert.equal(diff.domChanged, true);
  const shorter = snapshot({ lines: ['alpha'], text: 'alpha', controls: [] });
  assert.deepEqual(diffSnapshots(before, shorter).text, { added: [], removed: ['beta'], updated: [] });
  const initial = diffSnapshots(null, before);
  assert.deepEqual(initial.text, { added: ['alpha', 'beta'], removed: [], updated: [] });
  assert.equal(initial.controls.length, 1);
  const bare = snapshot({ controls: [{ ref: 'e9', name: 'Box' }] });
  const filled = snapshot({ controls: [{ ref: 'e9', name: 'Box', value: 'x', disabled: true }] });
  assert.deepEqual(diffSnapshots(bare, filled).controls, [{ ref: 'e9', name: 'Box', value: 'x', disabled: true }]);
  assert.deepEqual(diffSnapshots(filled, bare).controls, [{ ref: 'e9', name: 'Box' }]);
  const enabled = snapshot({ controls: [{ ref: 'e9', name: 'Box', value: 'x' }] });
  const disabled = snapshot({ controls: [{ ref: 'e9', name: 'Box', value: 'x', disabled: true }] });
  assert.deepEqual(diffSnapshots(enabled, disabled).controls, [{ ref: 'e9', name: 'Box', value: 'x', disabled: true }]);
  assert.deepEqual(diffSnapshots(disabled, enabled).controls, [{ ref: 'e9', name: 'Box', value: 'x' }]);
  for (const bad of [undefined, 'x', { lines: 'x', controls: [] }]) {
    expectType(() => diffSnapshots(bad as never, before), 'bad previous');
  }
  expectType(() => diffSnapshots(before, { lines: 'x', controls: [] } as never), 'bad next');
});

test('buildEnvelope emits on a control-only change and ignores a visibility-only change', () => {
  const before = snapshot();
  const typed = snapshot({ controls: [{ ref: 'e1', name: 'Search', value: 'typed', disabled: false }] });
  const envelope = buildEnvelope({ tick: 1, previous: before, current: typed, hash });
  assert.ok(envelope !== null);
  assert.deepEqual(envelope.changes.controls, [{ ref: 'e1', name: 'Search', value: 'typed', disabled: false }]);
  assert.deepEqual(envelope.changes.text, { added: [], removed: [], updated: [] });
  assert.equal(envelope.signals.domChanged, true);
  assert.equal(envelope.signals.frameChanged, false);
  assert.equal(envelope.visibility, 'full');
  const hidden = snapshot({ visibility: 'hidden' });
  assert.equal(buildEnvelope({ tick: 2, previous: before, current: hidden, hash }), null);
});

test('buildEnvelope treats a null previous snapshot as the initial observation', () => {
  const first = snapshot();
  const envelope = buildEnvelope({ tick: 0, previous: null, current: first, hash });
  assert.ok(envelope !== null);
  assert.equal(envelope.tick, 0);
  assert.deepEqual(envelope.changes.text, { added: ['alpha', 'beta'], removed: [], updated: [] });
  assert.equal(envelope.changes.controls.length, 1);
  assert.equal(envelope.signals.domChanged, true);
  assert.equal(envelope.signals.nodeCount, first.nodeCount);
  assert.equal(envelope.signals.htmlBytes, first.htmlBytes);
  expectType(() => buildEnvelope('x' as never), 'string input');
});

test('buildEnvelope suppresses unchanged ticks and emits only on text, control or keyframe change', () => {
  const first = snapshot();
  assert.equal(buildEnvelope({ tick: 0, previous: first, current: snapshot(), hash }), null);
  const changed = snapshot({ lines: ['alpha', 'beta', 'gamma'], text: 'alpha\nbeta\ngamma' });
  const envelope = buildEnvelope({ tick: 1, previous: first, current: changed, hash });
  assert.ok(envelope !== null);
  assert.equal(envelope.tick, 1);
  assert.equal(envelope.text, 'alpha\nbeta\ngamma');
  assert.deepEqual(envelope.changes.text.added, ['gamma']);
  assert.equal(envelope.keyframe, null);
  assert.equal(envelope.signals.domChanged, true);
  assert.equal(envelope.signals.frameChanged, false);
  assert.match(envelope.digest, /^[0-9a-f]{64}$/);
  const image = gradient();
  const initialFrame = buildEnvelope({
    tick: 2, previous: first, current: first, image, previousImageDigest: null, hash,
  });
  assert.ok(initialFrame !== null);
  assert.equal(initialFrame.keyframe?.changed, true);
  assert.equal(initialFrame.keyframe?.bytes, 72);
  assert.equal(initialFrame.signals.frameChanged, true);
  const suppressed = buildEnvelope({
    tick: 3, previous: first, current: first, image, previousImageDigest: initialFrame.keyframe?.digest, hash,
  });
  assert.equal(suppressed, null);
  const currentDigest = initialFrame.keyframe?.digest as string;
  const farPrevious = currentDigest === 'f'.repeat(16) ? '0'.repeat(16) : 'f'.repeat(16);
  const far = buildEnvelope({
    tick: 4, previous: first, current: first, image, previousImageDigest: farPrevious, hash,
  });
  assert.ok(far !== null);
  assert.equal(far.signals.frameChanged, true);
  const withBytes = buildEnvelope({
    tick: 5, previous: first, current: changed, image: { ...image, bytes: 999 }, hash,
  });
  assert.equal(withBytes?.keyframe?.bytes, 999);
  expectType(() => buildEnvelope(null as never), 'null input');
  expectType(() => buildEnvelope({ tick: 0, previous: first, current: first, hash: 'no' as never }), 'bad hash');
  expectType(() => buildEnvelope({ tick: -1, previous: first, current: first, hash }), 'bad tick');
});
