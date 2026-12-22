import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  ACCESS_DENIAL_SCHEMA, ACCESS_ERRORS, buildDenialRecord, normalizeAccessMappingRevision,
} from '@agentix-e/operon-specs';
import { createAccessControl, createCluster } from '../src/index.mjs';
import { CLUSTER_ERRORS } from '../src/index.mjs';

const hashText = (canonicalJson) => createHash('sha256').update(canonicalJson).digest('hex');
const REV1 = Object.freeze({
  id: 'map-1', revision: 1,
  mappingsDigest: 'sha256:m1', policiesDigest: 'sha256:p1', assignmentsDigest: 'sha256:a1',
});
const REV2 = Object.freeze({ ...REV1, revision: 2, policiesDigest: 'sha256:p2' });
const SUBJECT = Object.freeze({ type: 'user', id: 'alice', roles: ['support'], attributes: { tenant: 'acme' }, tenant: 'acme' });
const CATALOG = Object.freeze([
  { id: 'orders.read', kind: 'tool', description: 'Read orders' },
  { id: 'pii.export', kind: 'tool', description: 'Export PII' },
]);
const decide = (request) => (request.action === 'tool:orders.read:invoke' ? { effect: 'permit' } : { effect: 'deny' });
const ALLOW = () => true;

const BASE_DENIAL = Object.freeze({
  schema: ACCESS_DENIAL_SCHEMA,
  stage: 'pre-workflow',
  code: ACCESS_ERRORS.PREPLAN_INSUFFICIENT_AUTHORITY,
  message: 'insufficient authority for conversation task task-1: not granted tool:pii.export; no workflow was generated',
  subject: SUBJECT,
  actor: { kind: 'user', id: 'alice' },
  task: { id: 'task-1', kind: 'conversation', goal: 'export', requires: { tools: ['pii.export'] } },
  missing: { tools: [{ id: 'pii.export', code: ACCESS_ERRORS.EXPLICITLY_DENIED }], skills: [], resources: [] },
  excluded: [{ type: 'tool', id: 'pii.export', code: ACCESS_ERRORS.EXPLICITLY_DENIED, policyIds: ['p-no-pii'] }],
  visible: { tools: 1, skills: 0, resources: 0 },
  accessDigest: 'digest-access',
  mappingsDigest: REV1.mappingsDigest,
  trace: { traceId: 't1', spanId: 's1', at: 6 },
  advisory: true,
  writesToSelectRound: false,
  at: 6,
});
const denialRecord = buildDenialRecord(BASE_DENIAL, hashText);

const isCode = (code) => (error) => error.code === code;

test('createAccessControl validates its closed options and injected ports', () => {
  for (const options of [
    null, {}, { decide, extra: true }, { decide: 'no' },
    { decide, isSuperAdmin: 'yes' }, { decide, onEvent: 5 },
  ]) {
    assert.throws(() => createAccessControl(options), isCode(ACCESS_ERRORS.INVALID));
  }
  const control = createAccessControl({ decide });
  assert.deepEqual(control.stats(), { mappings: 0, revisions: 0, denials: 0, cacheEntries: 0 });
});

test('mapping publication is super-admin gated, immutable and monotonic', () => {
  // A missing gate fails closed and writes nothing.
  const closed = createAccessControl({ decide });
  assert.throws(() => closed.publishMapping(REV1, { sub: 'alice', scopes: ['platform'] }),
    isCode(ACCESS_ERRORS.MAPPING_NOT_AUTHORIZED));
  assert.equal(closed.stats().mappings, 0);

  const calls = [];
  const events = [];
  const control = createAccessControl({
    decide,
    isSuperAdmin: (principal, operation) => {
      calls.push([principal?.sub ?? null, operation]);
      if (principal?.sub === 'throws') throw new Error('gate unavailable');
      return principal?.sub === 'root';
    },
    onEvent: (event) => events.push(event),
  });
  assert.throws(() => control.publishMapping(REV1, { sub: 'alice' }), isCode(ACCESS_ERRORS.MAPPING_NOT_AUTHORIZED));
  assert.throws(() => control.publishMapping(REV1, { sub: 'throws' }), isCode(ACCESS_ERRORS.MAPPING_NOT_AUTHORIZED));
  assert.throws(() => control.publishMapping(REV1, undefined), isCode(ACCESS_ERRORS.MAPPING_NOT_AUTHORIZED));
  assert.equal(calls.length, 3);
  assert.equal(calls[0][1], 'access.publishMapping');

  // Malformed header is refused before any mutation.
  assert.throws(() => control.publishMapping({ ...REV1, extra: true }, { sub: 'root' }), isCode(ACCESS_ERRORS.MAPPING_INVALID));

  const first = control.publishMapping(REV1, { sub: 'root' });
  assert.deepEqual(first, { duplicate: false, mapping: REV1, revisionCount: 1 });
  assert.deepEqual(events[0], {
    type: 'access.mapping.published', id: 'map-1', revision: 1,
    mappingsDigest: 'sha256:m1', policiesDigest: 'sha256:p1', assignmentsDigest: 'sha256:a1',
    previousRevision: null,
  });
  const replay = control.publishMapping(REV1, { sub: 'root' });
  assert.deepEqual(replay, { duplicate: true, mapping: REV1, revisionCount: 1 });
  assert.equal(events.length, 1);
  assert.throws(() => control.publishMapping({ ...REV1, policiesDigest: 'sha256:other' }, { sub: 'root' }),
    isCode(ACCESS_ERRORS.MAPPING_INVALID));
  const second = control.publishMapping(REV2, { sub: 'root' });
  assert.equal(second.duplicate, false);
  assert.equal(events[1].previousRevision, 1);
  assert.throws(() => control.publishMapping({ ...REV1, policiesDigest: 'sha256:new' }, { sub: 'root' }),
    isCode(ACCESS_ERRORS.MAPPING_INVALID));

  // Monotonicity also refuses a lower, previously unused revision after a gap.
  const jump = createAccessControl({ decide, isSuperAdmin: ALLOW });
  jump.publishMapping({ ...REV1, revision: 5 }, { sub: 'root' });
  assert.throws(() => jump.publishMapping({ ...REV1, revision: 3 }, { sub: 'root' }),
    isCode(ACCESS_ERRORS.MAPPING_INVALID));

  assert.deepEqual(control.listMappings(), {
    mappings: [{ id: 'map-1', revisionCount: 2, latest: REV2 }],
    count: 1,
  });
  assert.deepEqual(control.listRevisions('map-1'), { id: 'map-1', revisions: [REV1, REV2] });
  assert.throws(() => control.listRevisions(''), isCode(ACCESS_ERRORS.INVALID));
  assert.throws(() => control.listRevisions('missing'), isCode(ACCESS_ERRORS.MAPPING_REQUIRED));
  assert.deepEqual(control.stats(), { mappings: 1, revisions: 2, denials: 0, cacheEntries: 0 });
});

test('simulation projects by inline or stored revision, caches and invalidates on publish', () => {
  const events = [];
  const control = createAccessControl({ decide, isSuperAdmin: ALLOW, onEvent: (event) => events.push(event) });
  const malformed = [
    null,
    {},
    { subject: SUBJECT, catalog: CATALOG, mappings: REV1, mappingId: 'map-1' },
    { subject: SUBJECT, catalog: CATALOG, mappings: REV1, extra: true },
    { subject: SUBJECT, catalog: CATALOG, mappingId: '' },
    { subject: SUBJECT, catalog: CATALOG, mappingId: 'map-1', mappingRevision: 0 },
    { subject: SUBJECT, catalog: CATALOG, mappingId: 'map-1', mappingRevision: 1.5 },
    { subject: SUBJECT, catalog: CATALOG, mappings: REV1, mappingRevision: 1 },
  ];
  for (const input of malformed) assert.throws(() => control.simulate(input), isCode(ACCESS_ERRORS.INVALID));
  assert.throws(() => control.simulate({ subject: SUBJECT, catalog: CATALOG }),
    isCode(ACCESS_ERRORS.MAPPING_REQUIRED));
  assert.throws(() => control.simulate({ subject: SUBJECT, catalog: CATALOG, mappingId: 'map-1' }),
    isCode(ACCESS_ERRORS.MAPPING_REQUIRED));
  control.publishMapping(REV1, { sub: 'root' });
  control.publishMapping(REV2, { sub: 'root' });
  assert.throws(() => control.simulate({ subject: SUBJECT, catalog: CATALOG, mappingId: 'map-1', mappingRevision: 9 }),
    isCode(ACCESS_ERRORS.MAPPING_REQUIRED));

  const inline = control.simulate({ subject: SUBJECT, catalog: CATALOG, mappings: REV1 });
  assert.deepEqual(inline.visible, { tools: ['orders.read'], skills: [], resources: [] });
  assert.equal(events.at(-1).cached, false);
  const again = control.simulate({ subject: SUBJECT, catalog: CATALOG, mappings: REV1 });
  assert.equal(again.accessDigest, inline.accessDigest);
  assert.equal(events.at(-1).cached, true);
  assert.equal(control.stats().cacheEntries, 1);

  const latest = control.simulate({ subject: SUBJECT, catalog: CATALOG, mappingId: 'map-1', context: { channel: 'web' } });
  assert.equal(latest.mappingsDigest, REV2.mappingsDigest);
  const pinned = control.simulate({ subject: SUBJECT, catalog: CATALOG, mappingId: 'map-1', mappingRevision: 1 });
  assert.equal(pinned.mappingsDigest, REV1.mappingsDigest);

  // Publishing a new revision clears the projection cache.
  assert.equal(control.stats().cacheEntries, 2);
  control.publishMapping({ ...REV2, revision: 3 }, { sub: 'root' });
  assert.equal(control.stats().cacheEntries, 0);
  const after = control.simulate({ subject: SUBJECT, catalog: CATALOG, mappingId: 'map-1', mappingRevision: 1 });
  assert.equal(after.accessDigest, inline.accessDigest);
  assert.equal(events.at(-1).cached, false);
});

test('denial ledger records, folds, lists and replays verified records without writes', () => {
  const events = [];
  const control = createAccessControl({ decide, isSuperAdmin: ALLOW, onEvent: (event) => events.push(event) });
  assert.throws(() => control.recordDenial(null), isCode(ACCESS_ERRORS.INVALID));
  const first = control.recordDenial(denialRecord);
  assert.equal(first.duplicate, false);
  assert.equal(first.seq, 1);
  const replayRecord = control.recordDenial(denialRecord);
  assert.equal(replayRecord.duplicate, true);
  assert.equal(replayRecord.seq, 1);
  assert.equal(events.filter((event) => event.type === 'access.denied').length, 1);

  const listed = control.listDenials();
  assert.equal(listed.count, 1);
  assert.equal(listed.verified, true);
  assert.equal(listed.head.seq, 1);
  assert.equal(listed.entries[0].record.recordId, denialRecord.recordId);

  assert.throws(() => control.replayDenial(''), isCode(ACCESS_ERRORS.INVALID));
  assert.deepEqual(control.replayDenial('missing'), { found: false, recordId: 'missing', verified: true });
  const replay = control.replayDenial(denialRecord.recordId);
  assert.equal(replay.found, true);
  assert.equal(replay.verified, true);
  assert.equal(replay.span.verb, 'guardrail.check');
  assert.equal(replay.span.advisory, true);
  assert.equal(replay.span.writesToSelectRound, false);
  assert.equal(replay.skillOptSignal.advisory, true);
  assert.equal(replay.skillLensVerdict.verdict, 'veto');
  assert.equal(replay.skillLensVerdict.reason, 'AUTHORITY_GAP');
  assert.throws(() => control.replayDenial(denialRecord.recordId, null ?? { extra: 1 }),
    isCode(ACCESS_ERRORS.INVALID));
  const due = control.replayDenial(denialRecord.recordId, {
    minSamples: 1, now: 10, cooldownMs: 0, skillId: 'order-triage',
  });
  assert.equal(due.skillOptSignal.due, true);
  assert.equal(due.skillOptSignal.skillId, 'order-triage');
  assert.equal(control.stats().denials, 1);
});

test('control-plane routes enforce scope, super-admin gate and typed problem mapping', async () => {
  const events = [];
  const control = createAccessControl({ decide, isSuperAdmin: (principal) => principal.sub === 'root', onEvent: (e) => events.push(e) });
  const verify = (token) => ({
    user: { sub: 'alice', scopes: ['read'] },
    auditor: { sub: 'audit', scopes: ['audit'] },
    admin: { sub: 'admin', scopes: ['admin'] },
    root: { sub: 'root', scopes: ['admin'] },
  })[token];
  const cluster = createCluster({ ports: { access: control.ports }, verify });
  const call = (method, path, token, body) => cluster.handle({
    method, path, headers: { authorization: `Bearer ${token}` }, body,
  });

  assert.equal((await call('GET', '/control/access/mappings', 'user')).status, 200);
  const deniedPublish = await cluster.handle({
    method: 'POST', path: '/control/access/mappings',
    headers: { authorization: 'Bearer admin', 'idempotency-key': 'pub-1' },
    body: REV1,
  });
  assert.equal(deniedPublish.status, 403);
  assert.equal(deniedPublish.body.code, ACCESS_ERRORS.MAPPING_NOT_AUTHORIZED);
  assert.equal(control.stats().mappings, 0);

  const published = await cluster.handle({
    method: 'POST', path: '/control/access/mappings',
    headers: { authorization: 'Bearer root', 'idempotency-key': 'pub-2' },
    body: REV1,
  });
  assert.equal(published.status, 200);
  assert.equal(published.body.results[0].revisionCount, 1);

  const revisions = await call('GET', '/control/access/mappings/map-1/revisions', 'user');
  assert.equal(revisions.body.results[0].revisions.length, 1);
  const missingMapping = await call('GET', '/control/access/mappings/ghost/revisions', 'user');
  assert.equal(missingMapping.status, 400);
  assert.equal(missingMapping.body.code, ACCESS_ERRORS.MAPPING_REQUIRED);

  const simulated = await call('POST', '/control/access/simulate', 'user', {
    subject: SUBJECT, catalog: CATALOG, mappingId: 'map-1',
  });
  assert.equal(simulated.body.results[0].visible.tools[0], 'orders.read');
  const unauthenticated = await cluster.handle({ method: 'GET', path: '/control/access/mappings', headers: {} });
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.body.code, CLUSTER_ERRORS.UNAUTHENTICATED);
  assert.equal((await call('GET', '/control/access/denials', 'user')).status, 403);
  assert.equal((await call('POST', '/control/access/denials/x/replay', 'user')).status, 403);

  control.recordDenial(denialRecord);
  const denials = await call('GET', '/control/access/denials', 'auditor');
  assert.equal(denials.body.results[0].count, 1);
  const replay = await call('POST', `/control/access/denials/${denialRecord.recordId}/replay`, 'auditor');
  assert.equal(replay.body.results[0].found, true);
  assert.equal(replay.body.results[0].span.status, 'denied');
  const unknownReplay = await call('POST', '/control/access/denials/ghost/replay', 'auditor');
  assert.equal(unknownReplay.body.results[0].found, false);
  assert.ok(events.some((event) => event.type === 'access.projection.computed'));
});

test('ports work without an event sink and normalization re-export matches', () => {
  const control = createAccessControl({ decide, isSuperAdmin: ALLOW });
  assert.deepEqual(control.ports.publishMapping({ body: REV1, principal: { sub: 'root' } }),
    { duplicate: false, mapping: REV1, revisionCount: 1 });
  assert.equal(control.ports.listMappings().count, 1);
  assert.equal(control.ports.listRevisions({ params: { id: 'map-1' } }).revisions.length, 1);
  assert.equal(control.ports.simulate({
    body: { subject: SUBJECT, catalog: CATALOG, mappingId: 'map-1' },
  }).mappingsDigest, REV1.mappingsDigest);
  assert.equal(control.ports.recordDenial, undefined);
  assert.equal(control.ports.listDenials().count, 0);
  const replayed = control.ports.replayDenial({ params: { id: 'none' }, body: null });
  assert.equal(replayed.found, false);
  assert.deepEqual(normalizeAccessMappingRevision(REV1), REV1);
});
