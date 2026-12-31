import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OAK_ERRORS, OakError, codePointCompare, canonicalJson, digestOf, deepFreeze, stableSortBy,
  inspectRecord, buildGraphSnapshot, graphIndex, entityKey, gateGraph, gateRows,
  filterRowsByGate, assertGraphGate,
} from '../../dist/oak/index.js';
import type { OakSchema } from '../../dist/oak/index.js';
import { STAY_SCHEMA, STAY_RECORDS, XSD, staySnapshot } from './fixtures.ts';

const isOakError = (code: string) => (caught: unknown): boolean => caught instanceof OakError && caught.code === code;

test('canonical JSON, digests and freezing are deterministic and refuse unstable values', () => {
  assert.ok(codePointCompare('a', 'b') < 0);
  assert.ok(codePointCompare('b', 'a') > 0);
  assert.equal(codePointCompare('ab', 'a'), 1);
  assert.equal(codePointCompare('a', 'ab'), -1);
  assert.equal(codePointCompare('a', 'a'), 0);
  assert.equal(canonicalJson({ b: 1, a: 2, gone: undefined }), '{"a":2,"b":1}');
  assert.equal(canonicalJson([1, 'x', null, true, false]), '[1,"x",null,true,false]');
  assert.equal(canonicalJson(-0), '0');
  assert.equal(canonicalJson(1.5), '1.5');
  assert.equal(canonicalJson(undefined === undefined ? null : 1), 'null');
  assert.throws(() => canonicalJson(Number.NaN), isOakError(OAK_ERRORS.KERNEL_DIGEST_MISMATCH));
  assert.throws(() => canonicalJson(Number.POSITIVE_INFINITY), isOakError(OAK_ERRORS.KERNEL_DIGEST_MISMATCH));
  assert.throws(() => canonicalJson(1n), isOakError(OAK_ERRORS.KERNEL_DIGEST_MISMATCH));
  assert.throws(() => canonicalJson(() => 1), isOakError(OAK_ERRORS.KERNEL_DIGEST_MISMATCH));
  assert.throws(() => canonicalJson(new Date()), isOakError(OAK_ERRORS.KERNEL_DIGEST_MISMATCH));
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalJson(cyclic), isOakError(OAK_ERRORS.KERNEL_DIGEST_MISMATCH));
  assert.equal(digestOf({ a: 1 }).length, 64);

  const object: Record<string, unknown> = { nested: { a: 1 } };
  assert.equal(deepFreeze(null), null);
  assert.equal(deepFreeze(5), 5);
  assert.equal(Object.isFrozen(deepFreeze(object).nested), true);
  const closed: Record<string, unknown> = {};
  closed.self = closed;
  assert.equal(Object.isFrozen(deepFreeze(closed)), true);
  assert.deepEqual(stableSortBy([{ k: 'b' }, { k: 'a' }], (x) => x.k), [{ k: 'a' }, { k: 'b' }]);
  assert.equal(entityKey('Stay', 1), 'Stay:1');
});

test('inspectRecord reports every corpus shape refusal', () => {
  assert.equal(inspectRecord(STAY_SCHEMA, { __type: 'City', cityId: 'c1', cityName: 'Shanghai' }), null);
  assert.equal(inspectRecord(STAY_SCHEMA, null)?.code, OAK_ERRORS.GRAPH_MISSING_FIELD);
  assert.equal(inspectRecord(STAY_SCHEMA, [])?.code, OAK_ERRORS.GRAPH_MISSING_FIELD);
  assert.equal(inspectRecord(STAY_SCHEMA, 'x')?.code, OAK_ERRORS.GRAPH_MISSING_FIELD);
  assert.equal(inspectRecord(STAY_SCHEMA, { __type: 'Ghost' })?.code, OAK_ERRORS.UNKNOWN_CLASS);
  const unknown = inspectRecord(STAY_SCHEMA, { __type: 'City', cityId: 'c1', nope: 1 });
  assert.equal(unknown?.code, OAK_ERRORS.UNKNOWN_PROPERTY);
  assert.equal(unknown?.instancePath, '$.nope');
  assert.equal(inspectRecord(STAY_SCHEMA, { __type: 'City', cityId: '' })?.code, OAK_ERRORS.GRAPH_MISSING_FIELD);
  assert.equal(inspectRecord(STAY_SCHEMA, { __type: 'City', cityId: null })?.code, OAK_ERRORS.GRAPH_MISSING_FIELD);
  assert.equal(inspectRecord(STAY_SCHEMA, { __type: 'City' })?.code, OAK_ERRORS.GRAPH_MISSING_FIELD);

  const inherited: OakSchema = {
    id: 'urn:inerit',
    classes: [{ id: 'A' }, { id: 'B', subClassOf: ['A'] }],
    properties: [
      { id: 'id', kind: 'datatype', domain: 'A', range: `${XSD}string`, primaryKey: true },
      { id: 'tag', kind: 'datatype', domain: 'A', range: `${XSD}string` },
    ],
  };
  assert.equal(inspectRecord(inherited, { __type: 'B', id: 'b1', tag: 'x' }), null);
  const cyclic: OakSchema = {
    id: 'urn:cyclic',
    classes: [{ id: 'A', subClassOf: ['A'] }],
    properties: [{ id: 'id', kind: 'datatype', domain: 'A', range: `${XSD}string` }],
  };
  assert.equal(inspectRecord(cyclic, { __type: 'A', id: 'a1' }), null);
});

test('buildGraphSnapshot sorts, folds, quarantines to a fixed point and derives edges', () => {
  const snapshot = staySnapshot();
  assert.equal(snapshot.stats.records, STAY_RECORDS.length);
  assert.equal(snapshot.stats.entities, 7);
  assert.equal(snapshot.stats.edges, 6);
  assert.equal(snapshot.stats.diagnostics, 0);
  assert.equal(snapshot.fingerprint.length, 64);
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.entities[0]), true);

  const reversed = buildGraphSnapshot({ schema: STAY_SCHEMA, records: [...STAY_RECORDS].reverse(), chunkSize: 2 });
  assert.equal(reversed.fingerprint, snapshot.fingerprint);
  assert.notEqual(reversed.stats.chunks, snapshot.stats.chunks);

  assert.throws(() => buildGraphSnapshot({
    schema: STAY_SCHEMA, records: null as unknown as [],
  }), isOakError(OAK_ERRORS.INCONSISTENT_ONTOLOGY));

  const empty = buildGraphSnapshot({ schema: STAY_SCHEMA, records: [] });
  assert.equal(empty.entities.length, 0);
  assert.equal(empty.edges.length, 0);

  // Duplicate folding: differing values pick the canonical winner, missing
  // fields fill in, repeated sources within one chunk are recorded once.
  const duplicate = buildGraphSnapshot({
    schema: STAY_SCHEMA,
    chunkSize: 10,
    records: [
      { __type: 'City', cityId: 'c1', cityName: 'Shanghai' },
      { __type: 'City', cityId: 'c1', cityName: 'Beijing' },
      { __type: 'City', cityId: 'c1', cityName: 'Shanghai' },
      { __type: 'Stay', id: 's1', city: 'c1', host: 'h1', name: 'Loft' },
      { __type: 'Stay', id: 's1', city: 'c1', host: 'h1', name: 'Loft' },
    ],
  });
  const city = duplicate.entities.find((e) => e.key === 'City:c1')!;
  assert.ok(['Beijing', 'Shanghai'].some((name) => city.properties.cityName === name));
  assert.equal(city.sources.length, 1);
  assert.equal(duplicate.stats.duplicatesFolded, 3);

  const acrossChunks = buildGraphSnapshot({
    schema: STAY_SCHEMA, chunkSize: 1,
    records: [
      { __type: 'City', cityId: 'c1', cityName: 'Shanghai' },
      { __type: 'City', cityId: 'c1', cityName: 'Beijing' },
    ],
  });
  assert.equal(acrossChunks.stats.duplicatesFolded, 1);
  assert.ok(acrossChunks.entities[0]!.sources.length >= 1);

  // Quarantine: invalid records are dropped and dangling references cascade.
  const quarantined = buildGraphSnapshot({
    schema: STAY_SCHEMA,
    records: [
      null as unknown as Record<string, unknown>,
      { __type: 'City', cityId: 'c1', cityName: 'Shanghai' },
      { __type: 'Host', hostId: 'h1', hostName: 'Ada' },
      { __type: 'Stay', id: 's1', city: 'c1', host: 'h1' },
      { __type: 'Stay', id: 's2', city: 'c1' },
      { __type: 'Stay', id: 's3', city: 'c9', host: 'h1' },
      { unknown: 'no type' },
      { __type: 'Stay', host: 'h1' },
    ],
  });
  assert.equal(quarantined.stats.quarantined, 5);
  assert.ok(quarantined.stats.diagnostics >= 5);
  assert.deepEqual(quarantined.entities.map((e) => e.key), ['City:c1', 'Host:h1', 'Stay:s1']);

  // Without quarantine, malformed records still enter when they have a key and
  // their dangling links become diagnostics.
  const loose = buildGraphSnapshot({
    schema: STAY_SCHEMA,
    quarantine: false,
    records: [
      null as unknown as Record<string, unknown>,
      { __type: 'City', cityId: 'c1', cityName: 'Shanghai' },
      { __type: 'Host', hostId: 'h1', hostName: 'Ada', extra: true },
      { __type: 'Stay', id: 's1', city: 'c9', host: 'h1' },
      { unknown: 'no type' },
      { __type: 'Stay', host: 'h1' },
    ],
  });
  assert.equal(loose.stats.quarantined, 0);
  assert.ok(loose.entities.some((e) => e.key === 'Stay:s1'));
  assert.ok(loose.edges.some((e) => e.to === 'City:c9'));
  assert.ok(loose.stats.diagnostics >= 4);

  // Primary key defaults to (type, id) when a class has no primaryKey property.
  const noPk: OakSchema = {
    id: 'urn:nopk',
    classes: [{ id: 'Thing' }],
    properties: [
      { id: 'id', kind: 'datatype', domain: 'Thing', range: `${XSD}string` },
      { id: 'label', kind: 'datatype', domain: 'Thing', range: `${XSD}string` },
    ],
  };
  const defaulted = buildGraphSnapshot({
    schema: noPk,
    records: [{ __type: 'Thing', id: 't1', label: 'x' }, { __type: 'Thing', label: 'no id' }],
  });
  assert.deepEqual(defaulted.entities.map((e) => e.key), ['Thing:t1']);

  // Object links may be written with an explicit typed key.
  const typedLinks = buildGraphSnapshot({
    schema: STAY_SCHEMA,
    records: [
      { __type: 'City', cityId: 'c1' },
      { __type: 'Host', hostId: 'h1' },
      { __type: 'Stay', id: 's1', city: 'City:c1', host: 'h1' },
    ],
  });
  const stay = typedLinks.entities.find((e) => e.key === 'Stay:s1')!;
  assert.equal(stay.links.city, 'City:c1');

  // Derived edges are computed in canonical pair order and respect `from` and
  // missing properties; they never overwrite an existing edge.
  const derived = buildGraphSnapshot({
    schema: STAY_SCHEMA,
    records: [
      ...STAY_RECORDS,
      { __type: 'Host', hostId: 'h3', hostName: 'Cyd', superhost: true },
      { __type: 'Stay', id: 's4', name: 'Yurt', city: 'c1', host: 'h2', nightlyRate: 90, minNights: 2, amenities: ['wifi'] },
    ],
    deriveRules: [
      { from: 'Stay', property: 'minNights', relation: 'sameMinNights' },
      { property: 'superhost', relation: 'sameSuperhost' },
      { property: 'missingProp', relation: 'never' },
    ],
  });
  const shares = derived.edges.filter((e) => e.relation === 'sameMinNights');
  assert.equal(shares.length, 1);
  assert.deepEqual({ ...shares[0] }, {
    from: 'Stay:s1', to: 'Stay:s4', relation: 'sameMinNights', derived: true, via: 'minNights:2',
  });
  const sameHost = derived.edges.filter((e) => e.relation === 'sameSuperhost');
  assert.equal(sameHost.length, 1);
  assert.equal(sameHost[0]!.from, 'Host:h1');
  assert.equal(sameHost[0]!.to, 'Host:h3');
  assert.equal(derived.edges.some((e) => e.relation === 'never'), false);
});

test('graphIndex indexes entities and edges; gateGraph catches graph defects', () => {
  const snapshot = staySnapshot();
  const index = graphIndex(snapshot);
  assert.equal(index.byKey.size, 7);
  assert.equal(index.byType.get('Stay')?.length, 3);
  assert.equal(index.out.get('Stay:s1|city')?.length, 1);
  assert.equal(index.incoming.get('City:c1|city')?.length, 2);

  const ok = gateGraph(snapshot, STAY_SCHEMA);
  assert.equal(ok.ok, true);
  assert.equal(ok.checked, 7);
  assert.deepEqual(ok.codes, []);
  assert.equal(assertGraphGate(snapshot, STAY_SCHEMA).ok, true);
  const connected = gateGraph(snapshot, STAY_SCHEMA, { requireRelation: 'city' });
  assert.equal(connected.ok, false);
  assert.deepEqual(connected.codes, [OAK_ERRORS.GRAPH_DISCONNECTED]);

  const broken = buildGraphSnapshot({
    schema: STAY_SCHEMA,
    quarantine: false,
    records: [
      { __type: 'City', cityId: 'c1', cityName: 'Shanghai' },
      { __type: 'Host', hostId: 'h1', hostName: 'Ada' },
      { __type: 'Stay', id: 's1', city: 'c9', host: 'h1', nightlyRate: 120 },
      { __type: 'Stay', id: 's2', city: 'c1', host: 'h1' },
      { __type: 'Stay', id: 's3', host: 'h1' },
    ],
  });
  const bad = gateGraph(broken, STAY_SCHEMA, { requireRelation: 'unknownRel' });
  assert.equal(bad.ok, false);
  assert.ok(bad.codes.includes(OAK_ERRORS.GRAPH_DANGLING));
  assert.ok(bad.codes.includes(OAK_ERRORS.GRAPH_MISSING_FIELD));
  assert.ok(bad.codes.includes(OAK_ERRORS.GRAPH_DISCONNECTED));
  assert.throws(() => assertGraphGate(broken, STAY_SCHEMA), (err: unknown) => err instanceof OakError);

  // A relation whose range does not match the target's type is dangling too.
  const schemaRange: OakSchema = {
    id: 'urn:range',
    classes: [{ id: 'A' }, { id: 'B' }, { id: 'C' }],
    properties: [
      { id: 'id', kind: 'datatype', domain: 'A', range: `${XSD}string`, required: true, primaryKey: true },
      { id: 'id', kind: 'datatype', domain: 'B', range: `${XSD}string`, required: true, primaryKey: true },
      { id: 'id', kind: 'datatype', domain: 'C', range: `${XSD}string`, required: true, primaryKey: true },
      { id: 'link', kind: 'object', domain: 'A', range: 'B' },
      { id: 'weird', kind: 'datatype', domain: 'A', range: `${XSD}string` },
    ],
  };
  const wrongRange = buildGraphSnapshot({
    schema: schemaRange,
    quarantine: false,
    records: [
      { __type: 'A', id: 'a1', link: 'C:c1' },
      { __type: 'B', id: 'b1' },
      { __type: 'C', id: 'c1' },
    ],
  });
  const rangeVerdict = gateGraph(wrongRange, schemaRange);
  assert.equal(rangeVerdict.ok, false);
  assert.equal(rangeVerdict.codes.includes(OAK_ERRORS.GRAPH_DANGLING), true);
});

test('gateRows validates row identity, required fields and relation connectivity', () => {
  const snapshot = staySnapshot();
  const schema = STAY_SCHEMA;
  const good = gateRows(snapshot, schema, [
    { __key: 'Stay:s1', id: 's1', name: 'Loft', nightlyRate: 120 },
  ], { required: ['name', 'nightlyRate', 'id'] });
  assert.equal(good.ok, true);
  assert.equal(good.checked, 1);

  const byKey = gateRows(snapshot, schema, [{ key: 'Stay:s1', name: 'Loft' }]);
  assert.equal(byKey.ok, true);

  const missingKey = gateRows(snapshot, schema, [{ name: 'Loft' }]);
  assert.equal(missingKey.ok, false);
  assert.equal(missingKey.diagnostics[0]!.code, OAK_ERRORS.GRAPH_DANGLING);
  assert.equal(missingKey.diagnostics[0]!.entityKey, null);

  const ghost = gateRows(snapshot, schema, [{ __key: 'Stay:ghost', id: 'ghost' }]);
  assert.equal(ghost.ok, false);
  assert.equal(ghost.diagnostics[0]!.code, OAK_ERRORS.GRAPH_DANGLING);

  const primitiveKey = gateRows(snapshot, schema, [{ __key: 5 as unknown as string }]);
  assert.equal(primitiveKey.ok, false);

  const absent = gateRows(snapshot, schema, [{ __key: 'Stay:s1' }], { required: ['nickname'] });
  assert.equal(absent.ok, false);
  assert.equal(absent.diagnostics[0]!.code, OAK_ERRORS.GRAPH_MISSING_FIELD);

  // A required field supplied on the row satisfies the gate even when the
  // entity does not carry it; null and empty string do not.
  const rowSupplies = gateRows(snapshot, schema, [{ __key: 'Stay:s2', name: 'Flat' }], { required: ['name'] });
  assert.equal(rowSupplies.ok, true);
  const nullField = gateRows(snapshot, schema, [{ __key: 'Stay:s2', nickname: null }], { required: ['nickname'] });
  assert.equal(nullField.ok, false);
  assert.equal(gateRows(snapshot, schema, [{ __key: 'Stay:s2', nickname: '' }], { required: ['nickname'] }).ok, false);

  const disconnected = gateRows(snapshot, schema, [{ __key: 'Stay:s1' }], { relation: 'nope' });
  assert.equal(disconnected.ok, false);
  assert.equal(disconnected.diagnostics[0]!.code, OAK_ERRORS.GRAPH_DISCONNECTED);

  const dangling = buildGraphSnapshot({
    schema,
    quarantine: false,
    records: [
      { __type: 'Host', hostId: 'h1', hostName: 'Ada' },
      { __type: 'Stay', id: 's1', city: 'c9', host: 'h1', nightlyRate: 100 },
    ],
  });
  const danglingRows = gateRows(dangling, schema, [{ __key: 'Stay:s1' }]);
  assert.equal(danglingRows.ok, false);
  assert.ok(danglingRows.diagnostics.some((d) => d.code === OAK_ERRORS.GRAPH_DANGLING && d.relation === 'city'));

  const rows = [{ __key: 'Stay:s1', name: 'Loft' }, { __key: 'Stay:ghost' }];
  const filtered = filterRowsByGate(snapshot, schema, rows, { required: ['name'] });
  assert.equal(filtered.accepted.length, 1);
  assert.equal(filtered.rejected.length, 1);
  assert.equal(filtered.rejected[0]!.diagnostics[0]!.code, OAK_ERRORS.GRAPH_DANGLING);
  assert.equal(filtered.rejected[0]!.diagnostics[0]!.instancePath, '$[1]');
  assert.equal(filtered.index.byKey.size, 7);
});
