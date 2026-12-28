import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OAK_ERRORS, OakError, OAK_OPERATORS, runOperator, operatorContext, assertKnownOperator,
  buildGraphSnapshot, graphIndex,
} from '../../dist/oak/index.js';
import type { OakGraphSnapshot, OakOperatorContext, OakSchema } from '../../dist/oak/index.js';
import { STAY_SCHEMA, STAY_RECORDS, XSD, staySnapshot } from './fixtures.ts';

const isOakError = (code: string) => (caught: unknown): boolean => caught instanceof OakError && caught.code === code;

function ctx(schema: OakSchema = STAY_SCHEMA, snapshot: OakGraphSnapshot = staySnapshot()): OakOperatorContext {
  return operatorContext(snapshot, schema);
}

test('the operator table is closed and context builders agree', () => {
  assert.equal(OAK_OPERATORS.length, 9);
  assert.equal(assertKnownOperator('lookup_entities'), 'lookup_entities');
  assert.throws(() => assertKnownOperator('nope'), isOakError(OAK_ERRORS.UNKNOWN_OPERATOR));
  const snapshot = staySnapshot();
  const viaDefault = operatorContext(snapshot, STAY_SCHEMA);
  const viaIndex = operatorContext(snapshot, STAY_SCHEMA, graphIndex(snapshot));
  assert.equal(viaDefault.classByName.size, viaIndex.classByName.size);
  assert.throws(() => runOperator('nope', viaDefault, {}), isOakError(OAK_ERRORS.UNKNOWN_OPERATOR));
});

test('extract_runtime_slots parses typed slots from data patterns', () => {
  const c = ctx();
  const extracted = runOperator('extract_runtime_slots', c, {
    text: 'stay for 4 nights with true pool',
    slots: [
      { name: 'nights', type: 'number' },
      { name: 'pool', type: 'boolean' },
      { name: 'word', type: 'string' },
      { name: 'missing', type: 'string', pattern: 'ZZZ\\d+' },
    ],
  });
  assert.equal(extracted.kind, 'slots');
  assert.deepEqual(extracted.value, { nights: 4, pool: true, word: 'stay' });

  const grouped = runOperator('extract_runtime_slots', c, {
    text: 'nights=3',
    slots: [{ name: 'n', type: 'number', pattern: 'nights=(\\d+)' }],
  });
  assert.deepEqual(grouped.value, { n: 3 });

  const customString = runOperator('extract_runtime_slots', c, {
    text: 'code: ZZ-9',
    slots: [{ name: 'code', type: 'string', pattern: 'ZZ-\\d' }],
  });
  assert.deepEqual(customString.value, { code: 'ZZ-9' });

  const falseBoolean = runOperator('extract_runtime_slots', c, {
    text: 'false',
    slots: [{ name: 'flag', type: 'boolean' }],
  });
  assert.deepEqual(falseBoolean.value, { flag: false });

  assert.throws(() => runOperator('extract_runtime_slots', c, {
    text: 'none', slots: [{ name: 'need', required: true, type: 'number' }],
  }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => runOperator('extract_runtime_slots', c, { text: 5, slots: [] }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => runOperator('extract_runtime_slots', c, { text: 'x', slots: [] }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => runOperator('extract_runtime_slots', c, { text: 'x', slots: [null] }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => runOperator('extract_runtime_slots', c, {
    text: 'abc', slots: [{ name: 'n', type: 'number', pattern: '[a-z]+' }],
  }), isOakError(OAK_ERRORS.QUERY_INVALID));
});

test('lookup_entities filters by keys, class or property value', () => {
  const c = ctx();
  assert.deepEqual(runOperator('lookup_entities', c, { type: 'Stay' }).value, ['Stay:s1', 'Stay:s2', 'Stay:s3']);
  assert.deepEqual(runOperator('lookup_entities', c, {
    type: 'Stay', keys: ['Stay:s1', { __key: 'Stay:s2' }, { key: 'Stay:s3' }, { other: 1 }, 7],
  }).value, ['Stay:s1', 'Stay:s2', 'Stay:s3']);
  assert.deepEqual(runOperator('lookup_entities', c, { type: 'Stay', keys: 'not-an-array' }).value, []);
  assert.deepEqual(runOperator('lookup_entities', c, { type: 'Stay', property: 'nightlyRate', value: 120 }).value, ['Stay:s1']);
  assert.deepEqual(runOperator('lookup_entities', c, { type: 'Stay', property: 'city', value: 'City:c1' }).value, ['Stay:s1', 'Stay:s2']);
  assert.deepEqual(runOperator('lookup_entities', c, { type: 'Stay', property: 'city', value: 'City:c9' }).value, []);
  assert.deepEqual(runOperator('lookup_entities', c, { type: 'Host', property: 'name', value: 'Loft' }).value, []);
  assert.throws(() => runOperator('lookup_entities', c, { type: 'Ghost' }), isOakError(OAK_ERRORS.UNKNOWN_CLASS));
  assert.throws(() => runOperator('lookup_entities', c, { type: 5 }), isOakError(OAK_ERRORS.UNKNOWN_CLASS));
  assert.throws(() => runOperator('lookup_entities', c, { type: 'Stay', property: 7, value: 1 }), isOakError(OAK_ERRORS.UNKNOWN_PROPERTY));
  assert.throws(() => runOperator('lookup_entities', c, { type: 'Stay', property: 'city' }), isOakError(OAK_ERRORS.QUERY_INVALID));

  // A property declared on a superclass is visible on the subclass even though
  // its declared domain differs from the queried class.
  const inherited: OakSchema = {
    id: 'urn:mini',
    classes: [{ id: 'A' }, { id: 'B', subClassOf: ['A'] }],
    properties: [
      { id: 'id', kind: 'datatype', domain: 'A', range: `${XSD}string`, primaryKey: true },
      { id: 'tag', kind: 'datatype', domain: 'A', range: `${XSD}string` },
    ],
  };
  const snapshot = buildGraphSnapshot({
    schema: inherited,
    records: [{ __type: 'B', id: 'b1', tag: 'x' }],
  });
  const miniCtx = operatorContext(snapshot, inherited);
  assert.deepEqual(runOperator('lookup_entities', miniCtx, { type: 'B', property: 'tag', value: 'x' }).value, ['B:b1']);
  assert.deepEqual(runOperator('lookup_entities', miniCtx, { type: 'B', property: 'tag', value: 'y' }).value, []);
});

test('traverse_relations walks declared relations in either direction with bounded depth', () => {
  const c = ctx();
  assert.deepEqual(runOperator('traverse_relations', c, { from: ['Stay:s1'], relation: 'city' }).value, ['City:c1']);
  assert.deepEqual(runOperator('traverse_relations', c, { from: ['Stay:s1'], relation: 'city', direction: 'out', depth: 2 }).value, ['City:c1']);
  assert.deepEqual(runOperator('traverse_relations', c, { from: ['City:c1'], relation: 'city', direction: 'in' }).value, ['Stay:s1', 'Stay:s2']);
  assert.deepEqual(runOperator('traverse_relations', c, { from: ['City:c1'], relation: 'city', direction: 'in', depth: 2 }).value, ['Stay:s1', 'Stay:s2']);
  assert.deepEqual(runOperator('traverse_relations', c, { from: ['Host:h1'], relation: 'host', direction: 'in' }).value, ['Stay:s1', 'Stay:s3']);
  assert.deepEqual(runOperator('traverse_relations', c, { from: ['Stay:s1'], relation: 'city', depth: 3 }).value, ['City:c1']);

  const chain: OakSchema = {
    id: 'urn:mini:chain',
    classes: [{ id: 'A' }],
    properties: [
      { id: 'id', kind: 'datatype', domain: 'A', range: `${XSD}string`, required: true, primaryKey: true },
      { id: 'next', kind: 'object', domain: 'A', range: 'A' },
    ],
  };
  const chainSnapshot = buildGraphSnapshot({
    schema: chain,
    records: [
      { __type: 'A', id: 'a1', next: 'a2' },
      { __type: 'A', id: 'a2', next: 'a3' },
      { __type: 'A', id: 'a3', next: 'a1' },
    ],
  });
  const chainCtx = operatorContext(chainSnapshot, chain);
  assert.deepEqual(runOperator('traverse_relations', chainCtx, { from: ['A:a1'], relation: 'next' }).value, ['A:a2']);
  assert.deepEqual(runOperator('traverse_relations', chainCtx, { from: ['A:a1'], relation: 'next', depth: 2 }).value, ['A:a2', 'A:a3']);
  assert.deepEqual(runOperator('traverse_relations', chainCtx, { from: ['A:a1'], relation: 'next', depth: 3 }).value, ['A:a1', 'A:a2', 'A:a3']);
  assert.deepEqual(runOperator('traverse_relations', chainCtx, { from: ['A:a1'], relation: 'next', direction: 'in', depth: 2 }).value, ['A:a2', 'A:a3']);

  assert.throws(() => runOperator('traverse_relations', c, { relation: 'city' }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => runOperator('traverse_relations', c, { from: ['Stay:s1'], relation: 'ghost' }), isOakError(OAK_ERRORS.UNKNOWN_PROPERTY));
  assert.throws(() => runOperator('traverse_relations', c, { from: ['Stay:s1'], relation: 5 }), isOakError(OAK_ERRORS.UNKNOWN_PROPERTY));
  assert.throws(() => runOperator('traverse_relations', c, { from: ['Stay:s1'], relation: 'city', direction: 'sideways' }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => runOperator('traverse_relations', c, { from: ['Stay:s1'], relation: 'city', depth: 0 }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => runOperator('traverse_relations', c, { from: ['Stay:s1'], relation: 'city', depth: 4 }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => runOperator('traverse_relations', c, { from: ['Stay:s1'], relation: 'city', depth: 1.5 }), isOakError(OAK_ERRORS.QUERY_INVALID));
});

test('project_properties and categorical filters decode rows and links', () => {
  const c = ctx();
  const rows = runOperator('project_properties', c, {
    from: ['Stay:s2', 'Stay:s1', 'Stay:ghost'], properties: ['name', 'nightlyRate', 'city'],
  });
  assert.equal(rows.kind, 'rows');
  assert.deepEqual(rows.value, [
    { __key: 'Stay:s1', id: 's1', type: 'Stay', name: 'Loft', nightlyRate: 120, city: 'City:c1' },
    { __key: 'Stay:s2', id: 's2', type: 'Stay', name: 'Flat', nightlyRate: 80, city: 'City:c1' },
  ]);

  const sparse = staySnapshot({
    records: [
      { __type: 'City', cityId: 'c1', cityName: 'Shanghai' },
      { __type: 'Host', hostId: 'h1', hostName: 'Ada' },
      { __type: 'Stay', id: 's1', city: 'c1', host: 'h1' },
    ],
  });
  const sparseCtx = operatorContext(sparse, STAY_SCHEMA);
  assert.deepEqual(runOperator('project_properties', sparseCtx, { from: ['Stay:s1'], properties: ['name'] }).value,
    [{ __key: 'Stay:s1', id: 's1', type: 'Stay' }]);

  assert.throws(() => runOperator('project_properties', c, { from: [], properties: [] }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => runOperator('project_properties', c, { from: [], properties: 'x' }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => runOperator('project_properties', c, { from: [], properties: ['ghost'] }), isOakError(OAK_ERRORS.UNKNOWN_PROPERTY));

  assert.deepEqual(runOperator('filter_property_categorical', c, {
    from: ['Stay:s1', 'Stay:s2', 'Stay:s3', 'Stay:ghost'], property: 'name', equals: 'Loft',
  }).value, ['Stay:s1']);
  assert.deepEqual(runOperator('filter_property_categorical', c, {
    from: ['Stay:s1', 'Stay:s2', 'Stay:s3'], property: 'name', in: ['Loft', 'Villa'],
  }).value, ['Stay:s1', 'Stay:s3']);
  assert.deepEqual(runOperator('filter_property_categorical', c, {
    from: ['Stay:s1', 'Stay:s2', 'Stay:s3'], property: 'name', notIn: ['Loft'],
  }).value, ['Stay:s2', 'Stay:s3']);
  assert.deepEqual(runOperator('filter_property_categorical', c, {
    from: ['Stay:s1', 'Stay:s2'], property: 'city', equals: 'City:c1',
  }).value, ['Stay:s1', 'Stay:s2']);
  assert.deepEqual(runOperator('filter_property_categorical', c, {
    from: ['Stay:s1', 'Stay:s2'], property: 'name', equals: 'Loft', in: ['Loft'], notIn: ['Flat'],
  }).value, ['Stay:s1']);
  assert.throws(() => runOperator('filter_property_categorical', c, { from: [], property: 'ghost', equals: 1 }), isOakError(OAK_ERRORS.UNKNOWN_PROPERTY));
  assert.throws(() => runOperator('filter_property_categorical', c, { from: [], property: 'name' }), isOakError(OAK_ERRORS.QUERY_INVALID));
});

test('relation, numeric and set filters report named refusals', () => {
  const c = ctx();
  assert.deepEqual(runOperator('filter_relation_connected', c, {
    from: ['Stay:s1', 'Stay:s2', 'Stay:s3'], relation: 'host',
  }).value, ['Stay:s1', 'Stay:s2', 'Stay:s3']);
  assert.deepEqual(runOperator('filter_relation_connected', c, {
    from: ['City:c1'], relation: 'city',
  }).value, []);
  assert.deepEqual(runOperator('filter_relation_connected', c, {
    from: ['Stay:s1', 'Stay:s2', 'Stay:s3'], relation: 'host', to: ['Host:h1'],
  }).value, ['Stay:s1', 'Stay:s3']);
  assert.deepEqual(runOperator('filter_relation_connected', c, {
    from: ['Stay:s1'], relation: 'host', to: [{ key: 'Host:h2' }],
  }).value, []);
  assert.throws(() => runOperator('filter_relation_connected', c, { from: [], relation: 'ghost' }), isOakError(OAK_ERRORS.UNKNOWN_PROPERTY));
  assert.throws(() => runOperator('filter_relation_connected', c, { from: [], relation: 3 }), isOakError(OAK_ERRORS.UNKNOWN_PROPERTY));

  assert.deepEqual(runOperator('filter_numeric', c, {
    from: ['Stay:s1', 'Stay:s2', 'Stay:s3', 'Stay:ghost'], property: 'nightlyRate', op: 'lte', value: '120',
  }).value, ['Stay:s1', 'Stay:s2']);
  assert.deepEqual(runOperator('filter_numeric', c, {
    from: ['Stay:s1', 'Stay:s2'], property: 'nightlyRate', op: 'gt', value: 80,
  }).value, ['Stay:s1']);
  assert.deepEqual(runOperator('filter_numeric', c, {
    from: ['Stay:s1', 'Stay:s2'], property: 'nightlyRate', op: 'gte', value: 80,
  }).value, ['Stay:s1', 'Stay:s2']);
  assert.deepEqual(runOperator('filter_numeric', c, {
    from: ['Stay:s1', 'Stay:s2'], property: 'nightlyRate', op: 'lt', value: 120,
  }).value, ['Stay:s2']);
  assert.deepEqual(runOperator('filter_numeric', c, {
    from: ['Stay:s1', 'Stay:s2'], property: 'nightlyRate', op: 'eq', value: 80,
  }).value, ['Stay:s2']);
  assert.deepEqual(runOperator('filter_numeric', c, {
    from: ['Stay:s1'], property: 'nightlyRate', value: 120,
  }).value, ['Stay:s1']);
  assert.throws(() => runOperator('filter_numeric', c, { from: [], property: 'ghost', value: 1 }), isOakError(OAK_ERRORS.UNKNOWN_PROPERTY));
  assert.throws(() => runOperator('filter_numeric', c, { from: [], property: 'name', value: 1 }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => runOperator('filter_numeric', c, { from: [], property: 'nightlyRate', op: 'between', value: 1 }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => runOperator('filter_numeric', c, { from: [], property: 'nightlyRate', value: 'abc' }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => runOperator('filter_numeric', c, { from: [], property: 'nightlyRate' }), isOakError(OAK_ERRORS.QUERY_INVALID));

  const messy = buildGraphSnapshot({
    schema: STAY_SCHEMA,
    records: [
      { __type: 'City', cityId: 'c1', cityName: 'Shanghai' },
      { __type: 'Host', hostId: 'h1', hostName: 'Ada' },
      { __type: 'Stay', id: 's1', city: 'c1', host: 'h1', nightlyRate: '180' },
      { __type: 'Stay', id: 's2', city: 'c1', host: 'h1', nightlyRate: 'not-a-number' },
      { __type: 'Stay', id: 's3', city: 'c1', host: 'h1' },
    ],
    quarantine: false,
  });
  const messyCtx = operatorContext(messy, STAY_SCHEMA);
  assert.deepEqual(runOperator('filter_numeric', messyCtx, { from: ['Stay:s1', 'Stay:s2', 'Stay:s3'], property: 'nightlyRate', op: 'gte', value: 100 }).value, ['Stay:s1']);
  assert.throws(() => runOperator('filter_numeric', messyCtx, { from: [], property: 'nightlyRate', value: '' }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.deepEqual(runOperator('filter_numeric', messyCtx, { from: ['Stay:s1', 'Stay:s2', 'Stay:s3'], property: 'nightlyRate', op: 'eq', value: '180' }).value, ['Stay:s1']);
  assert.deepEqual(runOperator('filter_set_overlap', c, {
    from: ['Stay:s1', 'Stay:s2', 'Stay:s3', 'Stay:ghost'], property: 'amenities', values: ['wifi'],
  }).value, ['Stay:s1', 'Stay:s2']);
  assert.deepEqual(runOperator('filter_set_overlap', c, {
    from: ['Stay:s1', 'Stay:s2'], property: 'amenities', values: ['wifi', 'kitchen'], mode: 'all',
  }).value, ['Stay:s1']);
  assert.deepEqual(runOperator('filter_set_overlap', c, {
    from: ['Stay:s1', 'Stay:s2'], property: 'amenities', values: ['wifi', 'pool'], mode: 'all',
  }).value, []);
  assert.deepEqual(runOperator('filter_set_overlap', c, {
    from: ['Stay:s1', 'Stay:s2'], property: 'amenities', values: ['wifi'], mode: 'none',
  }).value, []);
  assert.deepEqual(runOperator('filter_set_overlap', c, {
    from: ['Stay:s1', 'Stay:s2'], property: 'amenities', values: [], mode: 'all',
  }).value, []);
  assert.deepEqual(runOperator('filter_set_overlap', c, {
    from: ['Stay:s1'], property: 'name', values: ['Loft'],
  }).value, ['Stay:s1']);
  assert.deepEqual(runOperator('filter_set_overlap', c, {
    from: ['Stay:s1'], property: 'rating', values: [4.8],
  }).value, ['Stay:s1']);
  assert.throws(() => runOperator('filter_set_overlap', c, { from: [], property: 'ghost', values: [] }), isOakError(OAK_ERRORS.UNKNOWN_PROPERTY));
  assert.throws(() => runOperator('filter_set_overlap', c, { from: [], property: 'amenities', values: 'wifi' }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => runOperator('filter_set_overlap', c, { from: [], property: 'amenities', values: [], mode: 'some' }), isOakError(OAK_ERRORS.QUERY_INVALID));
});

test('aggregate_values covers counts, numeric aggregations and top-k ordering', () => {
  const c = ctx();
  assert.deepEqual(runOperator('aggregate_values', c, { from: ['Stay:s1', 'Stay:s2'] }).value, { fn: 'count', value: 2 });
  assert.deepEqual(runOperator('aggregate_values', c, { from: ['Stay:s1'], fn: 'count' }).value, { fn: 'count', value: 1 });
  assert.deepEqual(runOperator('aggregate_values', c, { from: ['Stay:s1', 'Stay:s2', 'Stay:s3'], property: 'nightlyRate', fn: 'sum' }).value, { fn: 'sum', value: 500, n: 3 });
  assert.deepEqual(runOperator('aggregate_values', c, { from: ['Stay:s1', 'Stay:s2', 'Stay:s3'], property: 'nightlyRate', fn: 'mean' }).value, { fn: 'mean', value: 500 / 3, n: 3 });
  assert.deepEqual(runOperator('aggregate_values', c, { from: ['Stay:s2', 'Stay:s3'], property: 'nightlyRate', fn: 'min' }).value, { fn: 'min', value: 80, n: 2 });
  assert.deepEqual(runOperator('aggregate_values', c, { from: ['Stay:s2', 'Stay:s3'], property: 'nightlyRate', fn: 'max' }).value, { fn: 'max', value: 300, n: 2 });
  assert.deepEqual(runOperator('aggregate_values', c, { from: ['Stay:s1'], property: 'nightlyRate', fn: 'topK' }).value, [{ __key: 'Stay:s1', nightlyRate: 120 }]);
  assert.deepEqual(runOperator('aggregate_values', c, {
    from: ['Stay:s1', 'Stay:s2', 'Stay:s3'], property: 'nightlyRate', fn: 'topK', k: 2, order: 'asc',
  }).value, [{ __key: 'Stay:s2', nightlyRate: 80 }, { __key: 'Stay:s1', nightlyRate: 120 }]);
  assert.deepEqual(runOperator('aggregate_values', c, {
    from: ['Stay:s1', 'Stay:s2', 'Stay:s3'], property: 'nightlyRate', fn: 'topK', k: 3, order: 'desc',
  }).value as Array<{ __key: string }>, [{ __key: 'Stay:s3', nightlyRate: 300 }, { __key: 'Stay:s1', nightlyRate: 120 }, { __key: 'Stay:s2', nightlyRate: 80 }]);

  const empty = buildGraphSnapshot({ schema: STAY_SCHEMA, records: [{ __type: 'City', cityId: 'c1', cityName: 'Shanghai' }] });
  const emptyCtx = operatorContext(empty, STAY_SCHEMA);
  assert.deepEqual(runOperator('aggregate_values', emptyCtx, { from: [], property: 'nightlyRate', fn: 'sum' }).value, { fn: 'sum', value: 0, n: 0 });
  assert.deepEqual(runOperator('aggregate_values', emptyCtx, { from: [], property: 'nightlyRate', fn: 'mean' }).value, { fn: 'mean', value: null, n: 0 });
  assert.deepEqual(runOperator('aggregate_values', emptyCtx, { from: [], property: 'nightlyRate', fn: 'min' }).value, { fn: 'min', value: null, n: 0 });
  assert.deepEqual(runOperator('aggregate_values', emptyCtx, { from: [], property: 'nightlyRate', fn: 'max' }).value, { fn: 'max', value: null, n: 0 });

  const tie = buildGraphSnapshot({
    schema: STAY_SCHEMA,
    records: [
      { __type: 'City', cityId: 'c1', cityName: 'Shanghai' },
      { __type: 'Host', hostId: 'h1', hostName: 'Ada' },
      { __type: 'Stay', id: 's2', city: 'c1', host: 'h1', nightlyRate: 100 },
      { __type: 'Stay', id: 's1', city: 'c1', host: 'h1', nightlyRate: 100 },
    ],
  });
  const tieCtx = operatorContext(tie, STAY_SCHEMA);
  assert.deepEqual(runOperator('aggregate_values', tieCtx, {
    from: ['Stay:s1', 'Stay:s2'], property: 'nightlyRate', fn: 'topK', k: 2, order: 'asc',
  }).value, [{ __key: 'Stay:s1', nightlyRate: 100 }, { __key: 'Stay:s2', nightlyRate: 100 }]);
  assert.deepEqual(runOperator('aggregate_values', tieCtx, {
    from: ['Stay:s1', 'Stay:s2'], property: 'nightlyRate', fn: 'topK', k: 2, order: 'desc',
  }).value, [{ __key: 'Stay:s1', nightlyRate: 100 }, { __key: 'Stay:s2', nightlyRate: 100 }]);

  assert.throws(() => runOperator('aggregate_values', c, { from: [], fn: 'median' }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => runOperator('aggregate_values', c, { from: [], fn: 'sum' }), isOakError(OAK_ERRORS.UNKNOWN_PROPERTY));
  assert.throws(() => runOperator('aggregate_values', c, { from: [], fn: 'sum', property: 'name' }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => runOperator('aggregate_values', c, { from: [], fn: 'topK', property: 'nightlyRate', k: 0 }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => runOperator('aggregate_values', c, { from: [], fn: 'topK', property: 'nightlyRate', k: 1.5 }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.equal((runOperator('aggregate_values', c, { from: ['Stay:s1', 'Stay:ghost'], property: 'nightlyRate', fn: 'sum' }).value as { value: number }).value, 120);
  assert.equal(STAY_RECORDS.length, 7);
});
