import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  ACCESS_DENIAL_SCHEMA, ACCESS_ERRORS, buildDenialRecord, normalizeAccessMappingRevision,
} from '@agentix-e/operon-specs';
import {
  ACCESS_REPLICA_KINDS, CLUSTER_ROUTES, SCOPES, createAccessControl, createAccessReplicaEntry, createCluster,
} from '../dist/index.js';
import { CLUSTER_ERRORS } from '../dist/index.js';
import type {
  AccessControlContext, AccessControlOptions, AccessDenialList, AccessDenialReplay,
  AccessDenialReplayFound, AccessMappingList, AccessRevisionList,
  AccessReplicaEntry, ClusterResponse, Principal, VerifyResult,
} from '../dist/index.js';
import type { AccessProjection } from '@agentix-e/operon-specs';
type DenialInput = Parameters<typeof buildDenialRecord>[0];

const asValue = <T>(value: unknown): T => value as unknown as T;
const hashText = (canonicalJson: string) => createHash('sha256').update(canonicalJson).digest('hex');
const principalOf = (sub: string): Principal => ({ sub, tenant: null, scopes: [] });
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
const decide = (request: { action: string }) => (request.action === 'tool:orders.read:invoke' ? { effect: 'permit' } : { effect: 'deny' });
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
const denialRecord = buildDenialRecord(asValue<DenialInput>(BASE_DENIAL), hashText);

const isCode = (code: string) => (error: unknown) => (error as { code?: unknown }).code === code;

test('createAccessControl validates its closed options and injected ports', () => {
  for (const options of [
    null, {}, { decide, extra: true }, { decide: 'no' },
    { decide, isSuperAdmin: 'yes' }, { decide, onEvent: 5 },
  ]) {
    assert.throws(() => createAccessControl(asValue<AccessControlOptions>(options)), isCode(ACCESS_ERRORS.INVALID));
  }
  const control = createAccessControl({ decide });
  assert.deepEqual(control.stats(), { mappings: 0, revisions: 0, denials: 0, cacheEntries: 0 });
});

test('mapping publication is super-admin gated, immutable and monotonic', () => {
  // A missing gate fails closed and writes nothing.
  const closed = createAccessControl({ decide });
  assert.throws(() => closed.publishMapping(REV1, principalOf('alice')),
    isCode(ACCESS_ERRORS.MAPPING_NOT_AUTHORIZED));
  assert.equal(closed.stats().mappings, 0);

  const calls: Array<[string | null, string]> = [];
  const events: Array<Record<string, unknown>> = [];
  const control = createAccessControl({
    decide,
    isSuperAdmin: (principal, operation) => {
      calls.push([principal?.sub ?? null, operation]);
      if (principal?.sub === 'throws') throw new Error('gate unavailable');
      return principal?.sub === 'root';
    },
    onEvent: (event) => events.push(event),
  });
  assert.throws(() => control.publishMapping(REV1, principalOf('alice')), isCode(ACCESS_ERRORS.MAPPING_NOT_AUTHORIZED));
  assert.throws(() => control.publishMapping(REV1, principalOf('throws')), isCode(ACCESS_ERRORS.MAPPING_NOT_AUTHORIZED));
  assert.throws(() => control.publishMapping(REV1, undefined), isCode(ACCESS_ERRORS.MAPPING_NOT_AUTHORIZED));
  assert.equal(calls.length, 3);
  assert.equal(calls[0]![1], 'access.publishMapping');

  // Malformed header is refused before any mutation.
  assert.throws(() => control.publishMapping({ ...REV1, extra: true }, principalOf('root')), isCode(ACCESS_ERRORS.MAPPING_INVALID));

  const first = control.publishMapping(REV1, principalOf('root'));
  assert.deepEqual(first, { duplicate: false, mapping: REV1, revisionCount: 1 });
  assert.deepEqual(events[0], {
    type: 'access.mapping.published', id: 'map-1', revision: 1,
    mappingsDigest: 'sha256:m1', policiesDigest: 'sha256:p1', assignmentsDigest: 'sha256:a1',
    previousRevision: null,
  });
  const replay = control.publishMapping(REV1, principalOf('root'));
  assert.deepEqual(replay, { duplicate: true, mapping: REV1, revisionCount: 1 });
  assert.equal(events.length, 1);
  assert.throws(() => control.publishMapping({ ...REV1, policiesDigest: 'sha256:other' }, principalOf('root')),
    isCode(ACCESS_ERRORS.MAPPING_INVALID));
  const second = control.publishMapping(REV2, principalOf('root'));
  assert.equal(second.duplicate, false);
  assert.equal(events[1]!.previousRevision, 1);
  assert.throws(() => control.publishMapping({ ...REV1, policiesDigest: 'sha256:new' }, principalOf('root')),
    isCode(ACCESS_ERRORS.MAPPING_INVALID));

  // Monotonicity also refuses a lower, previously unused revision after a gap.
  const jump = createAccessControl({ decide, isSuperAdmin: ALLOW });
  jump.publishMapping({ ...REV1, revision: 5 }, principalOf('root'));
  assert.throws(() => jump.publishMapping({ ...REV1, revision: 3 }, principalOf('root')),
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
  const events: Array<Record<string, unknown>> = [];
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
  control.publishMapping(REV1, principalOf('root'));
  control.publishMapping(REV2, principalOf('root'));
  assert.throws(() => control.simulate({ subject: SUBJECT, catalog: CATALOG, mappingId: 'map-1', mappingRevision: 9 }),
    isCode(ACCESS_ERRORS.MAPPING_REQUIRED));

  const inline = control.simulate({ subject: SUBJECT, catalog: CATALOG, mappings: REV1 });
  assert.deepEqual(inline.visible, { tools: ['orders.read'], skills: [], resources: [] });
  assert.equal(events.at(-1)!.cached, false);
  const again = control.simulate({ subject: SUBJECT, catalog: CATALOG, mappings: REV1 });
  assert.equal(again.accessDigest, inline.accessDigest);
  assert.equal(events.at(-1)!.cached, true);
  assert.equal(control.stats().cacheEntries, 1);

  const latest = control.simulate({ subject: SUBJECT, catalog: CATALOG, mappingId: 'map-1', context: { channel: 'web' } });
  assert.equal(latest.mappingsDigest, REV2.mappingsDigest);
  const pinned = control.simulate({ subject: SUBJECT, catalog: CATALOG, mappingId: 'map-1', mappingRevision: 1 });
  assert.equal(pinned.mappingsDigest, REV1.mappingsDigest);

  // Publishing a new revision clears the projection cache.
  assert.equal(control.stats().cacheEntries, 2);
  control.publishMapping({ ...REV2, revision: 3 }, principalOf('root'));
  assert.equal(control.stats().cacheEntries, 0);
  const after = control.simulate({ subject: SUBJECT, catalog: CATALOG, mappingId: 'map-1', mappingRevision: 1 });
  assert.equal(after.accessDigest, inline.accessDigest);
  assert.equal(events.at(-1)!.cached, false);
});

test('denial ledger records, folds, lists and replays verified records without writes', () => {
  const events: Array<Record<string, unknown>> = [];
  const control = createAccessControl({ decide, isSuperAdmin: ALLOW, onEvent: (event) => events.push(event) });
  assert.throws(() => control.recordDenial(asValue(null)), isCode(ACCESS_ERRORS.INVALID));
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
  assert.equal(listed.head!.seq, 1);
  assert.equal(listed.entries[0]!.record.recordId, denialRecord.recordId);

  assert.throws(() => control.replayDenial(''), isCode(ACCESS_ERRORS.INVALID));
  assert.deepEqual(control.replayDenial('missing'), { found: false, recordId: 'missing', verified: true });
  const replay = control.replayDenial(denialRecord.recordId);
  assert.equal(replay.found, true);
  assert.equal(replay.verified, true);
  const found = asValue<AccessDenialReplayFound>(replay);
  assert.equal(found.span.verb, 'guardrail.check');
  assert.equal(found.span.advisory, true);
  assert.equal(found.span.writesToSelectRound, false);
  assert.equal(found.skillOptSignal.advisory, true);
  assert.equal(found.skillLensVerdict.verdict, 'veto');
  assert.equal(found.skillLensVerdict.reason, 'AUTHORITY_GAP');
  assert.throws(() => control.replayDenial(denialRecord.recordId, { extra: 1 }),
    isCode(ACCESS_ERRORS.INVALID));
  const due = asValue<AccessDenialReplayFound>(control.replayDenial(denialRecord.recordId, {
    minSamples: 1, now: 10, cooldownMs: 0, skillId: 'order-triage',
  }));
  assert.equal(due.skillOptSignal.due, true);
  assert.equal(due.skillOptSignal.skillId, 'order-triage');
  assert.equal(control.stats().denials, 1);
});

test('control-plane routes enforce scope, super-admin gate and typed problem mapping', async () => {
  const events: Array<Record<string, unknown>> = [];
  const control = createAccessControl({ decide, isSuperAdmin: (principal) => principal?.sub === 'root', onEvent: (e) => events.push(e) });
  const principals: Record<string, Principal> = {
    user: { sub: 'alice', tenant: null, scopes: ['read'] },
    auditor: { sub: 'audit', tenant: null, scopes: ['audit'] },
    admin: { sub: 'admin', tenant: null, scopes: ['admin'] },
    root: { sub: 'root', tenant: null, scopes: ['admin'] },
  };
  const verify = (token: string): VerifyResult => principals[token];
  const cluster = createCluster({ ports: { access: control.ports }, verify });
  const call = (method: string, path: string, token: string, body?: unknown) => cluster.handle({
    method, path, headers: { authorization: `Bearer ${token}` }, body,
  });
  interface TestBody {
    code?: unknown;
    results?: Array<{
      revisionCount?: number;
      revisions?: Array<unknown>;
      visible?: { tools: string[] };
      count?: number;
      found?: boolean;
      span?: { status?: string };
    }>;
  }
  const bodyOf = (response: ClusterResponse): TestBody => asValue<TestBody>(response.body);

  assert.equal((await call('GET', '/control/access/mappings', 'user')).status, 200);
  const deniedPublish = await cluster.handle({
    method: 'POST', path: '/control/access/mappings',
    headers: { authorization: 'Bearer admin', 'idempotency-key': 'pub-1' },
    body: REV1,
  });
  assert.equal(deniedPublish.status, 403);
  assert.equal(bodyOf(deniedPublish).code, ACCESS_ERRORS.MAPPING_NOT_AUTHORIZED);
  assert.equal(control.stats().mappings, 0);

  const published = await cluster.handle({
    method: 'POST', path: '/control/access/mappings',
    headers: { authorization: 'Bearer root', 'idempotency-key': 'pub-2' },
    body: REV1,
  });
  assert.equal(published.status, 200);
  assert.equal(bodyOf(published).results![0]!.revisionCount, 1);

  const revisions = await call('GET', '/control/access/mappings/map-1/revisions', 'user');
  assert.equal(bodyOf(revisions).results![0]!.revisions!.length, 1);
  const missingMapping = await call('GET', '/control/access/mappings/ghost/revisions', 'user');
  assert.equal(missingMapping.status, 400);
  assert.equal(bodyOf(missingMapping).code, ACCESS_ERRORS.MAPPING_REQUIRED);

  const simulated = await call('POST', '/control/access/simulate', 'user', {
    subject: SUBJECT, catalog: CATALOG, mappingId: 'map-1',
  });
  assert.equal(bodyOf(simulated).results![0]!.visible!.tools[0], 'orders.read');
  const unauthenticated = await cluster.handle({ method: 'GET', path: '/control/access/mappings', headers: {} });
  assert.equal(unauthenticated.status, 401);
  assert.equal(bodyOf(unauthenticated).code, CLUSTER_ERRORS.UNAUTHENTICATED);
  assert.equal((await call('GET', '/control/access/denials', 'user')).status, 403);
  assert.equal((await call('POST', '/control/access/denials/x/replay', 'user')).status, 403);

  control.recordDenial(denialRecord);
  const denials = await call('GET', '/control/access/denials', 'auditor');
  assert.equal(bodyOf(denials).results![0]!.count, 1);
  const replay = await call('POST', `/control/access/denials/${denialRecord.recordId}/replay`, 'auditor');
  assert.equal(bodyOf(replay).results![0]!.found, true);
  assert.equal(bodyOf(replay).results![0]!.span!.status, 'denied');
  const unknownReplay = await call('POST', '/control/access/denials/ghost/replay', 'auditor');
  assert.equal(bodyOf(unknownReplay).results![0]!.found, false);
  assert.ok(events.some((event) => event.type === 'access.projection.computed'));
});

test('ports work without an event sink and normalization re-export matches', () => {
  const control = createAccessControl({ decide, isSuperAdmin: ALLOW });
  const ports = control.ports;
  const ctx = (value: unknown): AccessControlContext => asValue<AccessControlContext>(value);
  assert.deepEqual(ports.publishMapping!(ctx({ body: REV1, principal: { sub: 'root' } })),
    { duplicate: false, mapping: REV1, revisionCount: 1 });
  assert.equal(asValue<AccessMappingList>(ports.listMappings!(ctx({}))).count, 1);
  assert.equal(asValue<AccessRevisionList>(ports.listRevisions!(ctx({ params: { id: 'map-1' } }))).revisions.length, 1);
  assert.equal(asValue<AccessProjection>(ports.simulate!(ctx({
    body: { subject: SUBJECT, catalog: CATALOG, mappingId: 'map-1' },
  }))).mappingsDigest, REV1.mappingsDigest);
  assert.equal(ports.recordDenial, undefined);
  assert.equal(asValue<AccessDenialList>(ports.listDenials!(ctx({}))).count, 0);
  const replayed = asValue<AccessDenialReplay>(ports.replayDenial!(ctx({ params: { id: 'none' }, body: null })));
  assert.equal(replayed.found, false);
  assert.deepEqual(normalizeAccessMappingRevision(REV1), REV1);
});


test('replica entries are deterministic closed facts for mappings and denials', () => {
  assert.deepEqual(ACCESS_REPLICA_KINDS, ['AccessMappingRecorded', 'PreplanDenied']);
  const bad = (value: unknown) => assert.throws(
    () => createAccessReplicaEntry(value), isCode(ACCESS_ERRORS.INVALID),
  );
  bad(null);
  bad({});
  bad({ kind: 'Nope' });
  bad({ kind: 'AccessMappingRecorded' });
  bad({ kind: 'AccessMappingRecorded', mapping: REV1, extra: true });
  bad({ kind: 'AccessMappingRecorded', mapping: REV1, record: denialRecord });
  assert.throws(() => createAccessReplicaEntry({ kind: 'AccessMappingRecorded', mapping: { id: 'map-1' } }),
    isCode(ACCESS_ERRORS.MAPPING_INVALID));
  bad({ kind: 'PreplanDenied' });
  bad({ kind: 'PreplanDenied', record: denialRecord, mapping: REV1 });
  bad({ kind: 'PreplanDenied', record: {} });

  const mappingEntry = createAccessReplicaEntry({ kind: 'AccessMappingRecorded', mapping: REV1 });
  assert.equal(mappingEntry.kind, 'AccessMappingRecorded');
  assert.equal(mappingEntry.idemKey, 'access:mapping:map-1:1');
  assert.equal(mappingEntry.runId, null);
  assert.equal(mappingEntry.taskPath, '/access/mappings/map-1/1');
  assert.deepEqual(mappingEntry.payload, { mapping: REV1 });
  assert.match(mappingEntry.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(createAccessReplicaEntry({ kind: 'AccessMappingRecorded', mapping: { ...REV1 } }), mappingEntry);

  const denialEntry = createAccessReplicaEntry({ kind: 'PreplanDenied', record: denialRecord });
  assert.equal(denialEntry.kind, 'PreplanDenied');
  assert.equal(denialEntry.idemKey, `access:denial:${denialRecord.recordId}`);
  assert.equal(denialEntry.runId, denialRecord.task.id);
  assert.equal(denialEntry.taskPath, `/access/denials/${denialRecord.recordId}`);
  assert.deepEqual(denialEntry.payload, { record: denialRecord });
  assert.match(denialEntry.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(createAccessReplicaEntry({ kind: 'PreplanDenied', record: denialRecord }), denialEntry);
});

test('applyReplica is idempotent, conflict-safe and needs no super-admin gate', () => {
  const events: Array<Record<string, unknown>> = [];
  const control = createAccessControl({ decide, onEvent: (event) => events.push(event) });
  const mappingEntry = createAccessReplicaEntry({ kind: 'AccessMappingRecorded', mapping: REV1 });
  const denialEntry = createAccessReplicaEntry({ kind: 'PreplanDenied', record: denialRecord });
  const invalid = (value: unknown) => assert.throws(
    () => control.applyReplica(value), isCode(ACCESS_ERRORS.INVALID),
  );
  invalid(null);
  invalid({});
  invalid({ kind: 'Nope', idemKey: 'k', payload: {} });
  invalid({ kind: 'AccessMappingRecorded', idemKey: 'access:mapping:map-1:1', payload: null });
  invalid({ kind: 'AccessMappingRecorded', idemKey: 'access:mapping:map-1:1', payload: { extra: 1 } });
  invalid({ kind: 'AccessMappingRecorded', idemKey: 'access:mapping:map-1:1', payload: {} });
  invalid({
    kind: 'AccessMappingRecorded', idemKey: 'access:mapping:map-1:1',
    payload: { mapping: REV1, record: denialRecord },
  });
  invalid({ kind: 'PreplanDenied', idemKey: 'access:denial:x', payload: { extra: 1 } });
  invalid({ kind: 'PreplanDenied', idemKey: 'access:denial:x', payload: {} });
  invalid({
    kind: 'PreplanDenied', idemKey: `access:denial:${denialRecord.recordId}`,
    payload: { mapping: REV1, record: denialRecord },
  });
  invalid({ kind: 'AccessMappingRecorded', idemKey: '', payload: { mapping: REV1 } });
  invalid({
    kind: 'AccessMappingRecorded', idemKey: 'access:mapping:map-1:2',
    payload: { mapping: REV1 },
  });
  invalid({
    kind: 'AccessMappingRecorded', idemKey: mappingEntry.idemKey,
    payload: { mapping: REV1 }, digest: 'not-the-digest',
  });
  invalid({
    kind: 'AccessMappingRecorded', idemKey: mappingEntry.idemKey,
    payload: { mapping: REV1 }, digest: 42,
  });

  // A journaled entry without our digest and with the transport-only fields.
  const fromJournal = {
    kind: mappingEntry.kind, idemKey: mappingEntry.idemKey, payload: mappingEntry.payload,
    runId: mappingEntry.runId, taskPath: mappingEntry.taskPath, originPos: 7,
  };
  const first = control.applyReplica(fromJournal);
  assert.deepEqual(first, {
    kind: 'AccessMappingRecorded', idemKey: 'access:mapping:map-1:1',
    duplicate: false, digest: mappingEntry.digest, seq: 1,
  });
  assert.deepEqual(control.stats(), { mappings: 1, revisions: 1, denials: 0, cacheEntries: 0 });
  const duplicate = control.applyReplica(mappingEntry);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.digest, mappingEntry.digest);
  assert.equal(duplicate.seq, 1);
  assert.throws(() => control.applyReplica({
    kind: 'AccessMappingRecorded', idemKey: mappingEntry.idemKey,
    payload: { mapping: { ...REV1, policiesDigest: 'sha256:other' } },
  }), isCode(CLUSTER_ERRORS.IDEMPOTENCY_CONFLICT));
  assert.ok(events.some((event) => event.type === 'access.replica.applied'
    && event.idemKey === mappingEntry.idemKey && event.duplicate === false));

  const denied = control.applyReplica(denialEntry);
  assert.deepEqual(denied, {
    kind: 'PreplanDenied', idemKey: `access:denial:${denialRecord.recordId}`,
    duplicate: false, digest: denialEntry.digest, seq: 1,
  });
  const deniedAgain = control.applyReplica({
    kind: denialEntry.kind, idemKey: denialEntry.idemKey, payload: denialEntry.payload,
  });
  assert.equal(deniedAgain.duplicate, true);
  assert.equal(deniedAgain.seq, 1);
  const listed = control.listDenials();
  assert.equal(listed.count, 1);
  assert.equal(listed.verified, true);
  assert.equal(listed.entries[0]!.digest, control.listDenials().entries[0]!.digest);
  assert.equal(control.stats().denials, 1);

  // Replica entries for facts already held locally fold without duplicating.
  const local = createAccessControl({ decide, isSuperAdmin: ALLOW });
  local.publishMapping(REV1, principalOf('root'));
  local.recordDenial(denialRecord);
  const localMapping = local.applyReplica(mappingEntry);
  assert.equal(localMapping.duplicate, true);
  assert.equal(localMapping.seq, 1);
  const localDenial = local.applyReplica(denialEntry);
  assert.equal(localDenial.duplicate, true);
  assert.equal(localDenial.seq, 1);
  assert.equal(local.stats().denials, 1);
  const typed: AccessReplicaEntry = mappingEntry;
  assert.equal(typed.kind, 'AccessMappingRecorded');
});

test('policy shape: every route declares a scope and a super-admin cannot bypass PDP visibility or audit scope', async () => {
  const allowed = [...SCOPES] as readonly string[];
  assert.ok(CLUSTER_ROUTES.length > 0);
  for (const route of CLUSTER_ROUTES) {
    assert.ok(allowed.includes(route.scope), `${route.method} ${route.path} scope ${route.scope}`);
  }
  const accessScopes = new Map(CLUSTER_ROUTES
    .filter((route) => route.path.startsWith('/control/access/'))
    .map((route) => [`${route.method} ${route.path}`, route.scope]));
  assert.deepEqual([...accessScopes.entries()].sort(), [
    ['GET /control/access/denials', 'audit'],
    ['GET /control/access/mappings', 'read'],
    ['GET /control/access/mappings/{id}/revisions', 'read'],
    ['POST /control/access/denials/{id}/replay', 'audit'],
    ['POST /control/access/mappings', 'admin'],
    ['POST /control/access/simulate', 'read'],
  ]);

  let decisionCalls = 0;
  const control = createAccessControl({
    decide: () => { decisionCalls += 1; return 'deny'; },
    isSuperAdmin: () => true,
  });
  const principals: Record<string, Principal> = {
    root: { sub: 'root', tenant: null, scopes: ['admin'] },
    auditor: { sub: 'audit', tenant: null, scopes: ['audit'] },
  };
  const cluster = createCluster({
    ports: { access: control.ports },
    verify: (token) => principals[token]!,
  });

  const published = await cluster.handle({
    method: 'POST', path: '/control/access/mappings',
    headers: { authorization: 'Bearer root', 'idempotency-key': 'shape-pub' },
    body: REV1,
  });
  assert.equal(published.status, 200);

  // Super-admin publication never widens what a subject may see: the PDP still decides.
  const simulated = await cluster.handle({
    method: 'POST', path: '/control/access/simulate',
    headers: { authorization: 'Bearer root' },
    body: { subject: SUBJECT, catalog: CATALOG, mappingId: 'map-1' },
  });
  const body = asValue<{ results?: Array<{ visible?: { tools: string[]; skills: string[]; resources: string[] }; excluded?: unknown[] }> }>(simulated.body);
  assert.equal(simulated.status, 200);
  assert.deepEqual(body.results![0]!.visible, { tools: [], skills: [], resources: [] });
  assert.equal(body.results![0]!.excluded!.length, CATALOG.length);
  assert.ok(decisionCalls >= CATALOG.length);

  // The same super-admin subject without the audit scope cannot read denial records.
  const deniedList = await cluster.handle({
    method: 'GET', path: '/control/access/denials', headers: { authorization: 'Bearer root' },
  });
  assert.equal(deniedList.status, 403);
  const audited = await cluster.handle({
    method: 'GET', path: '/control/access/denials', headers: { authorization: 'Bearer auditor' },
  });
  assert.equal(audited.status, 200);
});
