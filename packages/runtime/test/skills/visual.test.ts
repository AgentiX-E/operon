import test from 'node:test';
import assert from 'node:assert/strict';
import { skills as __skills } from '@agentix-e/operon-runtime';

const {
  VISUAL_RESOURCE_KIND, frameText, visualText, visualResourceFromFrames,
  ingest, IngestError, candidateFromResource, evaluateGates, SkillWiki, createSkillDispatcher,
} = __skills;

const expectIngest = (fn: () => unknown, code: string): void => {
  assert.throws(fn, (error: unknown) => error instanceof IngestError && error.code === code);
};

test('frameText combines plain fields and annotations deterministically', () => {
  assert.equal(frameText('  hello frame  '), 'hello frame');
  assert.equal(frameText({
    caption: 'Login page',
    text: 'Enter credentials',
    ocr: ['Sign in', { text: 'Password' }],
    labels: ['button', 'input'],
  }), 'Login page\nEnter credentials\nSign in\nPassword\nbutton, input');
  const annotation = {
    schema: 'operon.vision.annotation/1',
    providerId: 'florence-2-base-ft',
    capabilities: ['caption', 'ocr', 'labels', 'regions', 'grounding'],
    caption: 'A form',
    ocr: [{ text: 'Email' }, { text: 'Password' }],
    labels: ['form'],
    regions: [{ label: 'Email box', box: { x: 0, y: 0, width: 1, height: 1 } }],
    grounding: [{ label: 'Password box', box: { x: 0, y: 0, width: 1, height: 1 } }],
  };
  assert.equal(frameText({ annotation }), 'A form\nEmail\nPassword\nform\nEmail box\nPassword box');
  assert.equal(frameText({ caption: '   ', text: '', ocr: ['  '], labels: [] }), '');
  assert.equal(VISUAL_RESOURCE_KIND, 'visual');
});

test('frameText rejects malformed frames with E_INGEST_TEXT', () => {
  expectIngest(() => frameText(null), 'E_INGEST_TEXT');
  expectIngest(() => frameText(7), 'E_INGEST_TEXT');
  expectIngest(() => frameText({ caption: 7 }), 'E_INGEST_TEXT');
  expectIngest(() => frameText({ text: 7 }), 'E_INGEST_TEXT');
  expectIngest(() => frameText({ ocr: 'x' }), 'E_INGEST_TEXT');
  expectIngest(() => frameText({ ocr: [7] }), 'E_INGEST_TEXT');
  expectIngest(() => frameText({ labels: 'x' }), 'E_INGEST_TEXT');
  expectIngest(() => frameText({ labels: [7] }), 'E_INGEST_TEXT');
  assert.throws(() => frameText({ annotation: { schema: 'bad' } }), TypeError);
});

test('visualText deduplicates non-empty frames and rejects empty or non-array input', () => {
  assert.deepEqual(
    [...visualText(['alpha', '  alpha  ', '', { caption: 'beta' }, { caption: 'beta', text: '' }])],
    ['alpha', 'beta'],
  );
  expectIngest(() => visualText('not-array'), 'E_INGEST_TEXT');
  expectIngest(() => visualText([null]), 'E_INGEST_TEXT');
  expectIngest(() => visualText(['', { caption: '  ' }]), 'E_INGEST_EMPTY');
});

test('visualResourceFromFrames builds a frozen deterministic resource with steps', () => {
  const frames = [
    { timestamp: 0, caption: 'Open dashboard', act: 'click search' },
    { timestamp: 1, caption: 'Search results' },
    { caption: 'Search results' },
  ];
  const resource = visualResourceFromFrames(frames, {
    title: 'dashboard walkthrough',
    source: 'video://demo',
  });
  assert.equal(resource.kind, 'visual');
  assert.equal(resource.title, 'dashboard walkthrough');
  assert.equal(resource.source, 'video://demo');
  assert.equal(resource.chunks.length, 3);
  assert.equal(resource.chunks[0]!.heading, 'frame@0');
  assert.equal(resource.chunks[1]!.heading, 'frame@1');
  assert.deepEqual(resource.chunks[0]!.steps.map((step) => step.op), ['read', 'act']);
  assert.equal(resource.chunks[0]!.steps[1]!.action, 'click search');
  assert.equal(resource.chunks[1]!.steps.length, 1);
  assert.equal(resource.chunks[2]!.heading, 'summary');
  assert.equal(resource.chunks[2]!.steps[0]!.op, 'report');
  assert.equal(Object.isFrozen(resource), true);
  assert.equal(Object.isFrozen(resource.chunks), true);
  assert.equal(Object.isFrozen(resource.chunks[0]!.steps), true);
  assert.match(resource.id, /^res-[0-9a-f]{12}$/);
  const again = visualResourceFromFrames(frames, { title: 'dashboard walkthrough', source: 'video://demo' });
  assert.equal(again.digest, resource.digest);
  const plain = visualResourceFromFrames(['plain frame']);
  assert.equal(plain.title, 'visual frames');
  assert.equal(plain.source, 'frames://visual');
  assert.equal(plain.chunks[0]!.heading, 'frame-0');
  const other = visualResourceFromFrames(['plain frame'], { source: 'other://source' });
  assert.notEqual(other.digest, plain.digest);
});

test('visualResourceFromFrames rejects malformed options and frame metadata', () => {
  expectIngest(() => visualResourceFromFrames([], {}), 'E_INGEST_EMPTY');
  expectIngest(() => visualResourceFromFrames('x'), 'E_INGEST_TEXT');
  expectIngest(() => visualResourceFromFrames(['a'], null), 'E_INGEST_TEXT');
  expectIngest(() => visualResourceFromFrames(['a'], { title: 7 }), 'E_INGEST_TEXT');
  expectIngest(() => visualResourceFromFrames(['a'], { source: 7 }), 'E_INGEST_TEXT');
  expectIngest(() => visualResourceFromFrames([{ caption: 'x', timestamp: -1 }]), 'E_INGEST_TEXT');
  expectIngest(() => visualResourceFromFrames([{ caption: 'x', timestamp: Number.NaN }]), 'E_INGEST_TEXT');
  expectIngest(() => visualResourceFromFrames([{ caption: 'x', timestamp: '0' }]), 'E_INGEST_TEXT');
  expectIngest(() => visualResourceFromFrames([{ caption: 'x', act: '  ' }]), 'E_INGEST_TEXT');
  expectIngest(() => visualResourceFromFrames([{ caption: 'x', act: 7 }]), 'E_INGEST_TEXT');
});

test('a visual resource passes all four gates and dispatches at top-1', () => {
  const resource = visualResourceFromFrames([
    { timestamp: 0, caption: 'Open the checkout page and enters the coupon code' },
    { timestamp: 1, caption: 'Apply coupon and confirm the discounted total' },
  ], { title: 'checkout coupon walkthrough' });
  const candidate = candidateFromResource(resource, { path: ['skills', 'web', 'shopping', 'checkout-coupon'] });
  const gates = evaluateGates(candidate, {
    registry: ['read', 'act', 'report'],
    holdout: { withSkill: 0.9, without: 0.4 },
  });
  assert.equal(gates.ok, true);
  assert.equal(gates.gates.length, 4);
  assert.deepEqual(gates.gates.map((gate) => gate.gate), ['safety', 'executability', 'completeness', 'lift']);
  const wiki = new SkillWiki();
  wiki.put(candidate);
  const dispatcher = createSkillDispatcher(wiki);
  const hits = dispatcher.retrieve('apply coupon checkout total', { topK: 3 });
  assert.equal(hits[0]?.name, 'checkout coupon walkthrough');
  const ingested = ingest({ kind: 'document', text: '# doc\nbody' });
  assert.equal(ingested.kind, 'document');
});
