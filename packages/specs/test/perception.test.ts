import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as specs from '../dist/index.js';

const hash = (canonical: string): string => createHash('sha256').update(canonical).digest('hex');

const base = (): Record<string, unknown> => ({
  schema: 'operon.perception/1',
  tick: 0,
  url: 'https://user:pass@example.test/page?access_token=abc&x=1',
  title: 'Example',
  visibility: 'full',
  text: 'visible text',
  truncated: false,
  changes: {
    text: { added: ['hello'], removed: [], updated: [] },
    controls: [{ ref: 'e1', name: 'Search', value: 'q', disabled: false }],
  },
  keyframe: { digest: '0123456789abcdef', bytes: 16, changed: true },
  signals: { domChanged: true, frameChanged: true, nodeCount: 3, htmlBytes: 512 },
});

const expectTypeError = (fn: () => unknown, label: string): void => {
  assert.throws(fn, TypeError, label);
};

test('perception scaffolding constants are closed and frozen', () => {
  const constants = specs as unknown as Record<string, unknown>;
  assert.equal(specs.PERCEPTION_SCHEMA, 'operon.perception/1');
  assert.equal(specs.PROACTIVE_REQUEST_SCHEMA, 'operon.proactive.request/1');
  assert.equal(specs.PROACTIVE_DECISION_SCHEMA, 'operon.proactive.decision/1');
  assert.equal(specs.SESSION_TURN_SCHEMA, 'operon.session.turn/1');
  assert.deepEqual([...specs.PERCEPTION_VISIBILITIES], ['full', 'partial', 'hidden']);
  assert.equal(Object.isFrozen(specs.PERCEPTION_LIMITS), true);
  for (const key of ['PERCEPTION_VISIBILITIES', 'PERCEPTION_LIMITS', 'PROACTIVE_STATUSES', 'SESSION_ROLES', 'SESSION_ORIGINS', 'SESSION_SCOPES', 'SESSION_LIMITS']) {
    assert.equal(Object.isFrozen(constants[key]), true, `${key} must be frozen`);
  }
});

test('normalizePerceptionEnvelope produces a frozen envelope with a stable digest', () => {
  const raw = base();
  const envelope = specs.normalizePerceptionEnvelope(raw, hash);
  assert.equal(envelope.schema, 'operon.perception/1');
  assert.equal(envelope.tick, 0);
  assert.equal(envelope.url, 'https://example.test/page?access_token=[redacted]&x=1');
  assert.equal(envelope.visibility, 'full');
  assert.equal(envelope.text, 'visible text');
  assert.equal(envelope.truncated, false);
  assert.deepEqual(envelope.changes.text, { added: ['hello'], removed: [], updated: [] });
  assert.deepEqual(envelope.changes.controls, [{ ref: 'e1', name: 'Search', value: 'q', disabled: false }]);
  assert.deepEqual(envelope.keyframe, { digest: '0123456789abcdef', bytes: 16, changed: true });
  assert.deepEqual(envelope.signals, { domChanged: true, frameChanged: true, nodeCount: 3, htmlBytes: 512 });
  assert.match(envelope.digest, /^[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(envelope), true);
  assert.equal(Object.isFrozen(envelope.changes), true);
  assert.equal(Object.isFrozen(envelope.changes.text), true);
  assert.equal(Object.isFrozen(envelope.changes.controls[0]), true);
  assert.equal(Object.isFrozen(envelope.changes.controls[0] === undefined ? {} : envelope.changes.controls[0]), true);
  assert.equal(Object.isFrozen(envelope.keyframe), true);
  assert.equal(Object.isFrozen(envelope.signals), true);
  const again = specs.normalizePerceptionEnvelope({ ...raw, digest: envelope.digest }, hash);
  assert.deepEqual(again, envelope);
  assert.throws(() => specs.normalizePerceptionEnvelope({ ...raw, digest: 'a'.repeat(64) }, hash), TypeError);
});

test('perception URL credentials and long fields are clipped, truncation is flagged', () => {
  const raw = base();
  raw.text = 'x'.repeat(5000);
  raw.title = 't'.repeat(700);
  raw.url = 'https://u:p@host.test/a?token=secret&id_token=x&api_key=y&password=z&sig=s&keep=1';
  raw.truncated = false;
  const envelope = specs.normalizePerceptionEnvelope(raw, hash);
  assert.equal(envelope.text.length, specs.PERCEPTION_LIMITS.textChars);
  assert.equal(envelope.truncated, true);
  assert.equal(envelope.title.length, specs.PERCEPTION_LIMITS.titleChars);
  assert.equal(envelope.url.includes('u:p@'), false);
  for (const secret of ['secret', 'x&', 'y&', 'z&', 's&']) assert.equal(envelope.url.includes(secret), false);
  assert.equal(envelope.url.includes('keep=1'), true);
  const explicit = specs.normalizePerceptionEnvelope({ ...base(), truncated: true }, hash);
  assert.equal(explicit.truncated, true);
  expectTypeError(() => specs.normalizePerceptionEnvelope({ ...base(), text: 'y'.repeat(40000) }, hash), 'absurdly long text');
});

test('perception envelope rejects malformed top-level fields', () => {
  for (const bad of [null, 'x', []]) expectTypeError(() => specs.normalizePerceptionEnvelope(bad, hash), 'object');
  for (const mutate of [
    (r: Record<string, unknown>) => { r.extra = 1; },
    (r: Record<string, unknown>) => { r.schema = 'operon.perception/2'; },
    (r: Record<string, unknown>) => { r.tick = -1; },
    (r: Record<string, unknown>) => { r.tick = 1.5; },
    (r: Record<string, unknown>) => { r.url = 7; },
    (r: Record<string, unknown>) => { r.title = 7; },
    (r: Record<string, unknown>) => { r.text = 7; },
    (r: Record<string, unknown>) => { r.visibility = 'invisible'; },
    (r: Record<string, unknown>) => { r.truncated = 'no'; },
    (r: Record<string, unknown>) => { delete r.changes; },
  ]) {
    const copy = base();
    mutate(copy);
    expectTypeError(() => specs.normalizePerceptionEnvelope(copy, hash), JSON.stringify(copy));
  }
});

test('perception changes validate arrays, control shapes and item caps', () => {
  const withChanges = (changes: unknown): Record<string, unknown> => ({ ...base(), changes });
  for (const bad of [
    null,
    { text: null, controls: [] },
    { text: { added: [], removed: [], updated: [], extra: [] }, controls: [] },
    { text: { added: 'x', removed: [], updated: [] }, controls: [] },
    { text: { added: [1], removed: [], updated: [] }, controls: [] },
    { text: { added: new Array(specs.PERCEPTION_LIMITS.maxChangeItems + 1).fill('x'), removed: [], updated: [] }, controls: [] },
    { text: { added: [], removed: [], updated: [] }, controls: 'x' },
    { text: { added: [], removed: [], updated: [] }, controls: new Array(specs.PERCEPTION_LIMITS.maxControls + 1).fill({ ref: 'e', name: 'n' }) },
    { text: { added: [], removed: [], updated: [] }, controls: [null] },
    { text: { added: [], removed: [], updated: [] }, controls: [{ ref: '', name: 'n' }] },
    { text: { added: [], removed: [], updated: [] }, controls: [{ ref: 'e', name: 7 }] },
    { text: { added: [], removed: [], updated: [] }, controls: [{ ref: 'e', name: 'n', value: 7 }] },
    { text: { added: [], removed: [], updated: [] }, controls: [{ ref: 'e', name: 'n', disabled: 'no' }] },
    { text: { added: [], removed: [], updated: [] }, controls: [{ ref: 'e', name: 'n', other: 1 }] },
  ]) expectTypeError(() => specs.normalizePerceptionEnvelope(withChanges(bad), hash), JSON.stringify(bad));
  const long = 'q'.repeat(1500);
  const ok = specs.normalizePerceptionEnvelope(withChanges({
    text: { added: [long], removed: [], updated: [] },
    controls: [{ ref: 'e', name: long, value: long, disabled: true }],
  }), hash);
  assert.equal(ok.changes.text.added[0]?.length, specs.PERCEPTION_LIMITS.changeTextChars);
  assert.equal(ok.changes.controls[0]?.name.length, specs.PERCEPTION_LIMITS.controlNameChars);
  assert.equal(ok.changes.controls[0]?.value?.length, specs.PERCEPTION_LIMITS.controlValueChars);
});

test('perception keyframe and signals reject malformed shapes', () => {
  const withKeyframe = (keyframe: unknown): Record<string, unknown> => ({ ...base(), keyframe });
  for (const bad of [
    undefined,
    'x',
    { digest: 'xyz', bytes: 1, changed: true },
    { digest: '0123456789abcdef', bytes: -1, changed: true },
    { digest: '0123456789abcdef', bytes: '1', changed: true },
    { digest: '0123456789abcdef', bytes: 1, changed: 'yes' },
    { digest: '0123456789abcdef', bytes: 1, changed: true, extra: 1 },
  ]) expectTypeError(() => specs.normalizePerceptionEnvelope(withKeyframe(bad), hash), JSON.stringify(bad));
  assert.equal(specs.normalizePerceptionEnvelope(withKeyframe(null), hash).keyframe, null);
  assert.equal(specs.normalizePerceptionEnvelope(withKeyframe({ digest: 'ab'.repeat(32), bytes: 0, changed: false }), hash).keyframe?.bytes, 0);

  const withSignals = (signals: unknown): Record<string, unknown> => ({ ...base(), signals });
  for (const bad of [
    null,
    { domChanged: 'yes', frameChanged: false, nodeCount: 0, htmlBytes: 0 },
    { domChanged: true, frameChanged: 'no', nodeCount: 0, htmlBytes: 0 },
    { domChanged: true, frameChanged: false, nodeCount: -1, htmlBytes: 0 },
    { domChanged: true, frameChanged: false, nodeCount: 0, htmlBytes: 1.5 },
    { domChanged: true, frameChanged: false, nodeCount: 0, htmlBytes: 0, extra: true },
  ]) expectTypeError(() => specs.normalizePerceptionEnvelope(withSignals(bad), hash), JSON.stringify(bad));
});

test('perception visibility and boundary content bind the digest to the envelope', () => {
  const full = specs.normalizePerceptionEnvelope(base(), hash);
  for (const visibility of ['partial', 'hidden'] as const) {
    const variant = specs.normalizePerceptionEnvelope({ ...base(), visibility, text: '' }, hash);
    assert.equal(variant.visibility, visibility);
    assert.equal(variant.text, '');
    assert.notEqual(variant.digest, full.digest);
    assert.equal(specs.normalizePerceptionEnvelope({ ...base(), visibility, text: '', digest: variant.digest }, hash).digest, variant.digest);
  }
  const zeroSignals = specs.normalizePerceptionEnvelope({
    ...base(),
    tick: 0,
    visibility: 'full',
    signals: { domChanged: false, frameChanged: false, nodeCount: 0, htmlBytes: 0 },
  }, hash);
  assert.deepEqual(zeroSignals.signals, { domChanged: false, frameChanged: false, nodeCount: 0, htmlBytes: 0 });
  assert.notEqual(zeroSignals.digest, full.digest);
  const nextTick = specs.normalizePerceptionEnvelope({ ...base(), tick: 1 }, hash);
  assert.notEqual(nextTick.digest, full.digest);
});

test('perception digest rules reject mismatches and missing digests without a hash', () => {
  const raw = base();
  expectTypeError(() => specs.normalizePerceptionEnvelope(raw), 'no digest no hash');
  expectTypeError(() => specs.normalizePerceptionEnvelope({ ...raw, digest: 'zz'.repeat(32) }), 'bad digest');
  const computed = specs.normalizePerceptionEnvelope(raw, hash);
  const withoutHash = specs.normalizePerceptionEnvelope({ ...raw, digest: computed.digest });
  assert.equal(withoutHash.digest, computed.digest);
  expectTypeError(() => specs.normalizePerceptionEnvelope(raw, 'no' as never), 'bad hash');
  expectTypeError(() => specs.normalizePerceptionEnvelope(raw, () => 'short'), 'short digest');
});
