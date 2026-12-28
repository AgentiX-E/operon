import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OAK_ERRORS, OakError, AUDIT_DOMAIN, GENESIS_DIGEST, AUDIT_OPERATIONS, AUDIT_RESULTS,
  AUDIT_SEVERITIES, chainPreimage, chainDigest, sealEntry, verifyTrail, AuditTrail,
  buildBundle, verifyBundle,
} from '../../dist/oak/index.js';
import type { OakAuditEntry, OakAuditEvent, OakBundle } from '../../dist/oak/index.js';

const isOakError = (code: string) => (caught: unknown): boolean => caught instanceof OakError && caught.code === code;

test('the 13-element chain preimage matches the node audit domain', () => {
  assert.equal(AUDIT_DOMAIN, 'db-node/audit/chain/v1');
  assert.equal(GENESIS_DIGEST, '0'.repeat(64));
  assert.deepEqual([...AUDIT_OPERATIONS], [
    'compile', 'validate', 'approve', 'freeze', 'execute', 'refuse', 'repair', 'abstain', 'replan', 'reject',
  ]);
  assert.deepEqual([...AUDIT_RESULTS], ['success', 'failure', 'denied']);
  assert.deepEqual([...AUDIT_SEVERITIES], ['info', 'warning', 'critical']);

  const entry: OakAuditEntry = {
    id: 'evt-1', timestamp: 1, operation: 'compile', actor: 'provider', resource: 'kernel',
    result: 'success', severity: 'info',
  };
  const preimage = JSON.parse(chainPreimage(entry, 'oak', 0, GENESIS_DIGEST)) as unknown[];
  assert.equal(preimage.length, 13);
  assert.equal(preimage[0], AUDIT_DOMAIN);
  assert.equal(preimage[8], null);
  assert.equal(preimage[9], null);
  assert.equal(preimage[10], 'oak');
  assert.equal(preimage[11], 0);
  assert.equal(preimage[12], GENESIS_DIGEST);
  assert.match(chainDigest(entry, 'oak', 0, GENESIS_DIGEST), /^[0-9a-f]{64}$/);
  const seal = sealEntry(entry, 'oak', 0, GENESIS_DIGEST);
  assert.equal(seal.writer, 'oak');
  assert.equal(seal.seq, 0);
  assert.equal(seal.prev, GENESIS_DIGEST);
  assert.equal(seal.hash, chainDigest(entry, 'oak', 0, GENESIS_DIGEST));

  const rich = { ...entry, details: { a: 1 }, traceId: 't-1' };
  const richPreimage = JSON.parse(chainPreimage(rich, 'oak', 0, GENESIS_DIGEST)) as unknown[];
  assert.deepEqual(richPreimage[8], { a: 1 });
  assert.equal(richPreimage[9], 't-1');
});

test('AuditTrail appends a frozen logical-clock chain and validates inputs', () => {
  const trail = new AuditTrail();
  assert.equal(trail.writer, 'oak');
  assert.equal(trail.clock, 0);
  assert.equal(trail.seq, 0);
  assert.equal(trail.head(), GENESIS_DIGEST);
  assert.deepEqual(trail.anchor(), { head: GENESIS_DIGEST, length: 0 });
  assert.equal(trail.verify().ok, true);

  const first = trail.append({ operation: 'compile' });
  assert.equal(first.id, 'evt-00001');
  assert.equal(first.timestamp, 1);
  assert.equal(first.actor, 'compiler');
  assert.equal(first.resource, 'kernel');
  assert.equal(first.result, 'success');
  assert.equal(first.severity, 'info');
  assert.equal(first.chain.seq, 0);
  assert.equal(first.chain.prev, GENESIS_DIGEST);
  assert.equal(Object.isFrozen(first), true);
  assert.equal('details' in first, false);
  assert.equal('traceId' in first, false);

  const second = trail.append({
    operation: 'replan', actor: 'judge', resource: 'patch', result: 'denied', severity: 'warning',
    details: { patchId: 'p1' }, traceId: 'trace-1', id: 'custom-id',
  });
  assert.equal(second.id, 'custom-id');
  assert.equal(second.timestamp, 2);
  assert.equal(second.chain.seq, 1);
  assert.equal(second.chain.prev, first.chain.hash);
  assert.deepEqual(second.details, { patchId: 'p1' });
  assert.equal(second.traceId, 'trace-1');

  assert.throws(() => trail.append({ operation: 'nope' }), isOakError(OAK_ERRORS.REQUEST_INVALID));
  assert.throws(() => trail.append({ operation: 'compile', result: 'maybe' }), isOakError(OAK_ERRORS.REQUEST_INVALID));
  assert.throws(() => trail.append({ operation: 'compile', severity: 'debug' }), isOakError(OAK_ERRORS.REQUEST_INVALID));

  assert.equal(trail.verify().ok, true);
  assert.equal(trail.verify().checked, 2);
  const anchor = trail.anchor();
  assert.deepEqual(anchor, { head: second.chain.hash, length: 2 });
  assert.deepEqual(trail.verify({ anchor }), {
    ok: true, checked: 2, failures: [], writers: ['oak'], head: second.chain.hash, anchored: true,
  });
  assert.equal(trail.head(), second.chain.hash);
  assert.equal(trail.toJSON().length, 2);

  const custom = new AuditTrail({ writer: 'node-1', clock: 40 });
  const event = custom.append({ operation: 'execute' });
  assert.equal(event.timestamp, 41);
  assert.equal(event.chain.writer, 'node-1');
});

test('verifyTrail names every tamper: chain, seq, prev, writer, hash and anchor', () => {
  const trail = new AuditTrail({ writer: 'w1' });
  trail.append({ operation: 'compile' });
  trail.append({ operation: 'freeze' });
  const events = trail.toJSON() as OakAuditEvent[];

  const unchained = [{ ...events[0]!, chain: undefined }] as unknown as OakAuditEvent[];
  const unchainedVerdict = verifyTrail(unchained);
  assert.equal(unchainedVerdict.ok, false);
  assert.equal(unchainedVerdict.failures[0]!.reason, 'unchained');

  const wrongSeq = [{ ...events[0]!, chain: { ...events[0]!.chain, seq: 3 } }];
  assert.ok(verifyTrail(wrongSeq).failures.some((f) => f.reason === 'seq-mismatch'));

  const wrongPrev = [{ ...events[0]!, chain: { ...events[0]!.chain, prev: 'f'.repeat(64) } }];
  assert.ok(verifyTrail(wrongPrev).failures.some((f) => f.reason === 'prev-mismatch'));

  const changedWriter = [
    events[0]!,
    { ...events[1]!, chain: { ...events[1]!.chain, writer: 'w2' } },
  ];
  assert.ok(verifyTrail(changedWriter).failures.some((f) => f.reason === 'writer-changed'));

  const wrongHash = [{ ...events[0]!, chain: { ...events[0]!.chain, hash: 'a'.repeat(64) } }];
  assert.ok(verifyTrail(wrongHash).failures.some((f) => f.reason === 'hash-mismatch'));

  const truncated = verifyTrail([events[0]!], { anchor: { head: events[1]!.chain.hash, length: 2 } });
  assert.equal(truncated.ok, false);
  assert.equal(truncated.anchored, false);
  assert.equal(truncated.failures[0]!.reason, 'anchor-mismatch');

  const empty = verifyTrail([], { anchor: { head: GENESIS_DIGEST, length: 0 } });
  assert.equal(empty.ok, true);
  assert.equal(empty.anchored, true);
  assert.equal(empty.head, GENESIS_DIGEST);

  const emptyWrong = verifyTrail([], { anchor: { head: GENESIS_DIGEST, length: 1 } });
  assert.equal(emptyWrong.ok, false);
  assert.equal(emptyWrong.anchored, false);

  const twoWriters = verifyTrail([
    events[0]!,
    { ...events[1]!, chain: { ...events[1]!.chain, writer: 'w2' } },
  ]);
  assert.deepEqual(twoWriters.writers, ['w1', 'w2']);

  assert.equal(verifyTrail(events).ok, true);
  assert.equal(verifyTrail(events).anchored, false);
});

test('bundles are self-addressed and verifiable by a third party', () => {
  const trail = new AuditTrail();
  trail.append({ operation: 'compile', details: { kernelId: 'k1' } });
  const emptyBundle = buildBundle({ trail });
  assert.equal(emptyBundle.trail.length, 1);
  assert.equal(emptyBundle.head, trail.head());
  assert.equal(emptyBundle.length, 1);
  assert.deepEqual(emptyBundle.kernels, []);
  assert.deepEqual(emptyBundle.verdicts, []);
  assert.equal(emptyBundle.evaluator, null);
  assert.deepEqual(emptyBundle.anchors, []);
  assert.equal(Object.isFrozen(emptyBundle), true);
  const emptyVerified = verifyBundle(emptyBundle);
  assert.equal(emptyVerified.ok, true);
  assert.equal(emptyVerified.bundleId, emptyBundle.bundleId);
  assert.equal(emptyVerified.recomputed, emptyBundle.bundleId);

  const trail2 = new AuditTrail();
  trail2.append({ operation: 'compile', details: { kernelId: 'k1' } });
  trail2.append({ operation: 'approve' });
  const bundle = buildBundle({
    trail: trail2,
    kernels: [{
      id: 'k1', generation: 1, parentRef: null, schemaDigest: 's1',
      graph: { fingerprint: 'g1' }, functions: [{ digest: 'f1' }, { digest: 'f2' }],
    }],
    verdicts: [
      {
        kernelId: 'k1', generation: 1, ok: true, refused: false, ids: ['a', 'b'],
        trace: [{ operator: 'lookup_entities', rowsIn: 0, rowsOut: 2, digest: 'd1' }],
      },
      { kernelId: 'k2' },
    ],
    evaluator: { id: 'eval', digest: 'e1' },
    anchors: [{ query: { target: 'Stay' }, expected: ['a'] }],
  });
  assert.equal(bundle.kernels.length, 1);
  assert.deepEqual(bundle.kernels[0]!.functions, ['f1', 'f2']);
  assert.deepEqual(bundle.verdicts[0]!.ids, ['a', 'b']);
  assert.equal(bundle.verdicts[0]!.code, null);
  assert.deepEqual(bundle.verdicts[0]!.trace, [
    { operator: 'lookup_entities', rowsIn: 0, rowsOut: 2, digest: 'd1' },
  ]);
  assert.equal(bundle.verdicts[1]!.code, null);
  assert.deepEqual(bundle.verdicts[1]!.ids, []);
  assert.deepEqual(bundle.verdicts[1]!.trace, []);
  assert.equal(bundle.verdicts[1]!.ok, undefined);
  assert.deepEqual(bundle.evaluator, { id: 'eval', digest: 'e1' });
  assert.equal(bundle.anchors.length, 1);
  assert.equal(verifyBundle(bundle).ok, true);

  const tampered: OakBundle = { ...bundle, bundleId: 'f'.repeat(64) };
  const bad = verifyBundle(tampered);
  assert.equal(bad.ok, false);
  assert.equal(bad.bundleId, null);
  assert.equal(bad.recomputed, bundle.bundleId);

  const shortBody: OakBundle = { ...bundle, length: bundle.length + 1 };
  assert.equal(verifyBundle(shortBody).ok, false);

  const wrongHead: OakBundle = { ...bundle, head: '0'.repeat(64) };
  assert.equal(verifyBundle(wrongHead).ok, false);

  const explicitAnchor = verifyBundle(bundle, { anchor: { head: bundle.head, length: bundle.length } });
  assert.equal(explicitAnchor.ok, true);
});
