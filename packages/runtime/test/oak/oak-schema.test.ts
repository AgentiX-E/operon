import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OAK_ERRORS, OakError, fail, codePointCompare, canonicalJson, sha256Hex, digestOf, deepFreeze,
  stableSortBy, XSD, checkDL, assertSemantic, classIndex, propertyVisibleOn, isNumericProperty,
  isBooleanProperty, validateQuery, repairQuery, projectOntologyDocument, projectToOws, schemaDigest,
  QUERY_ALIASES, NUMERIC_XSD,
} from '../../dist/oak/index.js';
import type { OakSchema, OakQuery } from '../../dist/oak/index.js';
import { STAY_SCHEMA, stayQuery } from './fixtures.ts';

const schemaWith = (over: Record<string, unknown>): OakSchema => ({
  id: 'urn:test',
  classes: [{ id: 'A' }],
  properties: [{ id: 'a', kind: 'datatype', domain: 'A', range: `${XSD}string` }],
  ...over,
}) as unknown as OakSchema;

test('errors and canonical identities are deterministic', () => {
  const err = new OakError(OAK_ERRORS.QUERY_INVALID, 'bad query', { path: '$' });
  assert.equal(err.name, 'OakError');
  assert.equal(err.code, OAK_ERRORS.QUERY_INVALID);
  assert.match(err.message, /^E_OAK_QUERY_INVALID: bad query$/);
  assert.deepEqual(err.details, { path: '$' });
  assert.throws(() => fail(OAK_ERRORS.REQUEST_INVALID, 'nope', { x: 1 }), (caught: unknown) => {
    return caught instanceof OakError && caught.code === OAK_ERRORS.REQUEST_INVALID && caught.details.x === 1;
  });

  assert.equal(codePointCompare('a', 'b'), -1);
  assert.equal(codePointCompare('b', 'a'), 1);
  assert.equal(codePointCompare('a', 'a'), 0);
  assert.equal(codePointCompare('a', 'ab'), -1);
  assert.equal(codePointCompare('ab', 'a'), 1);

  assert.equal(canonicalJson(null), 'null');
  assert.equal(canonicalJson(true), 'true');
  assert.equal(canonicalJson(false), 'false');
  assert.equal(canonicalJson(0), '0');
  assert.equal(canonicalJson(-0), '0');
  assert.equal(canonicalJson(1.5), '1.5');
  assert.equal(canonicalJson('x'), '"x"');
  assert.equal(canonicalJson([1, { b: 2, a: 1 }]), '[1,{"a":1,"b":2}]');
  assert.equal(canonicalJson({ b: 1, a: undefined, c: null }), '{"b":1,"c":null}');
  assert.throws(() => canonicalJson(Number.NaN), /non-finite number/);
  assert.throws(() => canonicalJson(Number.POSITIVE_INFINITY), /non-finite number/);
  assert.throws(() => canonicalJson(1n), /cannot enter a kernel digest/);
  assert.throws(() => canonicalJson(new Date(0)), /Date at/);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalJson(cyclic), /cycle at/);

  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(digestOf({ a: 1 }), sha256Hex('{"a":1}'));

  const frozen = deepFreeze({ nested: { list: [1, 2] } });
  assert.equal(Object.isFrozen(frozen.nested.list), true);
  assert.equal(deepFreeze(5), 5);
  const loop: Record<string, unknown> = { a: 1 };
  loop.self = loop;
  assert.equal(deepFreeze(loop), loop);

  assert.deepEqual(stableSortBy([{ k: 'b' }, { k: 'a' }, { k: 'c' }], (x) => x.k), [{ k: 'a' }, { k: 'b' }, { k: 'c' }]);
  assert.equal(NUMERIC_XSD.has(`${XSD}decimal`), true);
  assert.equal(QUERY_ALIASES.price, 'nightlyRate');
});

test('schema check reports every dimension with instance paths and a code', () => {
  const ok = checkDL(STAY_SCHEMA);
  assert.equal(ok.ok, true);
  assert.equal(ok.code, null);
  assert.equal(ok.dimensionFailures, 0);
  assert.equal(ok.five.disjointness.ok, true);
  assert.equal(ok.diagnostics.length, 0);

  const invalid = checkDL(null as unknown as OakSchema);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, OAK_ERRORS.INCONSISTENT_ONTOLOGY);
  assert.equal(invalid.diagnostics[0]!.instancePath, '$');
  assert.equal(invalid.five.disjointness.ok, true);

  const malformed = checkDL(schemaWith({
    classes: [{ id: '' }, { id: 'A' }, { id: 'A' }, { id: 'GhostParent', subClassOf: ['Nope'], disjointWith: ['Nowhere'] }],
    properties: [
      { id: '' },
      { id: 'a', kind: 'datatype', domain: 'Nope', range: `${XSD}string` },
      { id: 'a', kind: 'object', domain: 'A', range: 'Nope' },
    ],
    restrictions: [
      { kind: 'minCount', onProperty: 'ghost' },
      { kind: 'minCount', onProperty: 'a', onClass: 'Ghost' },
      { kind: 'allValuesFrom', onProperty: 'a', value: 'MissingClass' },
    ],
  }));
  assert.equal(malformed.code, OAK_ERRORS.UNKNOWN_CLASS);
  const paths = malformed.diagnostics.map((d) => d.instancePath);
  assert.ok(paths.includes('$.classes[0].id'));
  assert.ok(paths.includes('$.classes[2].id'));
  assert.ok(paths.includes('$.classes[3].subClassOf[0]'));
  assert.ok(paths.includes('$.classes[3].disjointWith[0]'));
  assert.ok(paths.includes('$.properties[0].id'));
  assert.ok(paths.includes('$.properties[1].domain'));
  assert.ok(paths.includes('$.properties[2].id'));
  assert.ok(paths.includes('$.properties[1].domain'));
  assert.ok(paths.includes('$.properties[2].range'));
  assert.ok(paths.includes('$.restrictions[0].onProperty'));
  assert.ok(paths.includes('$.restrictions[1].onClass'));
  assert.ok(paths.includes('$.restrictions[2].value'));
  assert.ok(malformed.diagnostics.some((d) => d.message.includes('duplicate class')));
  assert.ok(malformed.diagnostics.some((d) => d.message.includes('duplicate property')));

  // allValuesFrom with an XSD value and a non-string value are legal at this gate.
  const datatypeAll = checkDL(schemaWith({
    restrictions: [
      { kind: 'allValuesFrom', onProperty: 'a', value: `${XSD}string` },
      { kind: 'allValuesFrom', onProperty: 'a', value: 5 },
      { kind: 'allValuesFrom', onProperty: 'a', value: 'A' },
    ],
  }));
  assert.equal(datatypeAll.diagnostics.filter((d) => d.code === OAK_ERRORS.UNKNOWN_CLASS).length, 0);
});

test('schema dimensions fire independently and carry their dimension name', () => {
  const selfDisjoint = checkDL(schemaWith({ classes: [{ id: 'A', disjointWith: ['A'] }] }));
  assert.equal(selfDisjoint.five.disjointness.ok, false);
  assert.equal(selfDisjoint.five.unsatisfiableClasses.ok, false);
  assert.equal(selfDisjoint.code, OAK_ERRORS.INCONSISTENT_ONTOLOGY);
  assert.ok(selfDisjoint.diagnostics.some((d) => d.dimension === 'disjointness'));
  assert.ok(selfDisjoint.diagnostics.some((d) => d.dimension === 'unsatisfiableClasses'));

  const restriction = checkDL(schemaWith({
    properties: [
      { id: 'a', kind: 'datatype', domain: 'A', range: `${XSD}string`, required: true, maxCount: 0 },
    ],
    restrictions: [
      { kind: 'weird', onProperty: 'a' },
      { kind: 'minCount', onProperty: 'a', value: 1.5 },
      { kind: 'minCount', onProperty: 'a', value: 1 },
      { kind: 'maxCount', onProperty: 'a', value: -1 },
      { kind: 'maxCount', onProperty: 'a', value: 2 },
      { kind: 'allValuesFrom', onProperty: 'a', value: 'not-integer' },
    ],
  }));
  assert.equal(restriction.five.restriction.ok, false);
  assert.ok(restriction.diagnostics.some((d) => d.message.includes('capped at zero')));
  assert.ok(restriction.diagnostics.some((d) => d.message.includes('unknown restriction kind')));
  assert.ok(restriction.diagnostics.some((d) => d.message.includes('non-negative integer')));

  const minOverMax = checkDL(schemaWith({
    restrictions: [
      { kind: 'minCount', onProperty: 'a', value: 3 },
      { kind: 'minCount', onProperty: 'a', value: 2 },
      { kind: 'maxCount', onProperty: 'a', value: 4 },
      { kind: 'maxCount', onProperty: 'a', value: 1 },
    ],
  }));
  assert.ok(minOverMax.diagnostics.some((d) => d.message.includes('minCount 3 exceeds maxCount 1')));
  assert.ok(minOverMax.diagnostics.some((d) => d.message.includes('unknown restriction kind') === false));

  const propertyLevel = checkDL(schemaWith({
    properties: [
      { id: 'a', kind: 'literal', domain: 'A', range: `${XSD}string`, maxCount: 1.5 },
      { id: 'b', kind: 'datatype', domain: 'A', range: 'string', maxCount: 0 },
    ],
  }));
  assert.equal(propertyLevel.five.propertyLevel.ok, false);
  assert.ok(propertyLevel.diagnostics.some((d) => d.message.includes('unsupported kind')));
  assert.ok(propertyLevel.diagnostics.some((d) => d.message.includes('XSD datatype')));
  assert.ok(propertyLevel.diagnostics.some((d) => d.message.includes('positive integer')));
  assert.equal(propertyLevel.diagnostics.filter((d) => d.message.includes('positive integer')).length, 2);

  const globalClash = checkDL(schemaWith({
    classes: [{ id: 'A', disjointWith: ['B'] }, { id: 'B' }, { id: 'C' }],
    properties: [
      { id: 'a', kind: 'datatype', domain: 'A', range: `${XSD}string` },
      { id: 'rel', kind: 'object', domain: 'A', range: 'B' },
      { id: 'rel2', kind: 'object', domain: 'A', range: 'Ghost' },
      { id: 'rel3', kind: 'object', domain: 'A' },
    ],
    restrictions: [
      { kind: 'allValuesFrom', onProperty: 'rel', value: 'A', onClass: 'A' },
      { kind: 'allValuesFrom', onProperty: 'rel', value: 'B' },
      { kind: 'allValuesFrom', onProperty: 'rel2', value: 'A' },
      { kind: 'allValuesFrom', onProperty: 'rel3', value: 'A' },
      { kind: 'allValuesFrom', value: 'A' },
    ],
  }));
  assert.equal(globalClash.five.globalConsistency.ok, false);
  assert.equal(globalClash.diagnostics.filter((d) => d.dimension === 'globalConsistency').length, 1);

  const unknownFill = checkDL(schemaWith({
    classes: [{ id: 'A' }, { id: 'B' }],
    properties: [{ id: 'rel', kind: 'object', domain: 'A', range: 'B' }],
    restrictions: [{ kind: 'allValuesFrom', onProperty: 'rel', value: 'C' }],
  }));
  assert.ok(unknownFill.diagnostics.some((d) => d.code === OAK_ERRORS.UNKNOWN_CLASS));
  assert.equal(unknownFill.five.globalConsistency.ok, true);

  const unsatisfiable = checkDL(schemaWith({
    classes: [
      { id: 'A', disjointWith: ['B'] },
      { id: 'B' },
      { id: 'C', subClassOf: ['A', 'B'] },
    ],
  }));
  assert.equal(unsatisfiable.code, OAK_ERRORS.UNSATISFIABLE_CLASS);
  assert.deepEqual(unsatisfiable.five.unsatisfiableClasses.found, ['C']);
  assert.equal(unsatisfiable.five.unsatisfiableClasses.ok, false);

  const declaredUnsat = checkDL(schemaWith({
    restrictions: [{ kind: 'unsatisfiable', onClass: 'A' }, { kind: 'unsatisfiable', onProperty: 'a' }],
  }));
  assert.equal(declaredUnsat.code, OAK_ERRORS.UNSATISFIABLE_CLASS);
  assert.deepEqual(declaredUnsat.five.unsatisfiableClasses.found, ['A']);

  const cyclic = checkDL(schemaWith({
    classes: [
      { id: 'X', subClassOf: ['Y'] },
      { id: 'Y', subClassOf: ['X'] },
    ],
    properties: [],
  }));
  assert.equal(cyclic.ok, true);
  assert.equal(cyclic.code, null);

  assert.equal(assertSemantic(STAY_SCHEMA).ok, true);
  assert.throws(() => assertSemantic(schemaWith({ classes: [{ id: 'A', disjointWith: ['A'] }] })),
    (caught: unknown) => caught instanceof OakError && caught.code === OAK_ERRORS.INCONSISTENT_ONTOLOGY);
});

test('schema indexes, visibility and type helpers', () => {
  const { classes, properties } = classIndex(STAY_SCHEMA);
  assert.equal(classes.get('Stay')?.label, 'Stay');
  assert.equal(properties.get('nightlyRate')?.kind, 'datatype');
  assert.equal(classIndex(schemaWith({ classes: undefined, properties: undefined })).classes.size, 0);

  const visible = schemaWith({
    classes: [
      { id: 'A', properties: ['p1'] },
      { id: 'B' },
    ],
    properties: [
      { id: 'p1', kind: 'datatype', domain: 'Elsewhere', range: `${XSD}string` },
      { id: 'p2', kind: 'datatype', domain: 'A', range: `${XSD}string` },
      { id: 'p3', kind: 'datatype', domain: 'Z', range: `${XSD}string` },
    ],
  });
  const idx = classIndex(visible);
  assert.equal(propertyVisibleOn(idx.classes, idx.properties.get('p1')!, 'A'), true);
  assert.equal(propertyVisibleOn(idx.classes, idx.properties.get('p2')!, 'A'), true);
  assert.equal(propertyVisibleOn(idx.classes, idx.properties.get('p3')!, 'A'), false);
  assert.equal(propertyVisibleOn(idx.classes, idx.properties.get('p3')!, 'Z'), true);
  assert.equal(propertyVisibleOn(idx.classes, idx.properties.get('p2')!, 'Missing'), false);

  assert.equal(isNumericProperty(idx.properties.get('p1')), false);
  assert.equal(isNumericProperty(undefined), false);
  assert.equal(isNumericProperty({ id: 'n', kind: 'datatype', domain: 'A', range: `${XSD}decimal` }), true);
  assert.equal(isBooleanProperty({ id: 'b', kind: 'datatype', domain: 'A', range: `${XSD}boolean` }), true);
  assert.equal(isBooleanProperty({ id: 'b', kind: 'datatype', domain: 'A', range: `${XSD}decimal` }), false);
  assert.equal(isBooleanProperty(undefined), false);
});

test('query validation names each bad field with a path', () => {
  const check = (query: unknown) => validateQuery(STAY_SCHEMA, query as OakQuery);
  assert.equal(check(null).ok, false);
  assert.equal(check(null).diagnostics[0]!.instancePath, '$');

  const unknownTarget = check({ target: 'Ghost' });
  assert.equal(unknownTarget.diagnostics[0]!.code, OAK_ERRORS.UNKNOWN_CLASS);

  const schema = schemaWith({
    classes: [{ id: 'A' }, { id: 'B' }],
    properties: [
      { id: 'p1', kind: 'datatype', domain: 'A', range: `${XSD}string` },
      { id: 'p2', kind: 'datatype', domain: 'B', range: `${XSD}string` },
      { id: 'n', kind: 'datatype', domain: 'A', range: `${XSD}decimal` },
    ],
  });
  const bad = validateQuery(schema, {
    target: 'A',
    match: { ghost: 1, p1: 'x' },
    filters: [
      null,
      { property: 'ghost', kind: 'eq', value: 1 },
      { property: 'p2', kind: 'eq', value: 1 },
      { property: 'p1', kind: 'numeric', value: 5 },
      { property: 'n', kind: 'numeric', value: 'abc' },
      { property: 'n', kind: 'weird', value: 1 },
      { property: 'n', kind: 'numeric', op: 'gte', value: 10 },
      { property: 'n', kind: 'numeric', op: 'lte', value: 2 },
    ],
    select: ['p1', 'ghost'],
    params: 'not-an-object' as unknown as Record<string, unknown>,
    required: { p1: { required: true }, p2: { required: false } },
  } as unknown as OakQuery);
  assert.equal(bad.ok, false);
  const paths = bad.diagnostics.map((d) => d.instancePath);
  assert.ok(paths.includes('$.match.ghost'));
  assert.ok(paths.includes('$.filters[0]'));
  assert.ok(paths.includes('$.filters[1].property'));
  assert.ok(paths.includes('$.filters[2].property'));
  assert.ok(paths.includes('$.filters[3].property'));
  assert.ok(paths.includes('$.filters[4].value'));
  assert.ok(paths.includes('$.filters[5].kind'));
  assert.ok(paths.includes('$.filters[7].value'));
  assert.ok(paths.includes('$.select[1]'));
  assert.ok(paths.includes('$.params'));
  assert.ok(paths.includes('$.params.p1'));
  assert.ok(bad.diagnostics.some((d) => d.code === OAK_ERRORS.UNKNOWN_PROPERTY));
  assert.ok(bad.diagnostics.some((d) => d.message.includes('is inverted')));

  const good = validateQuery(STAY_SCHEMA, stayQuery({
    filters: [{ property: 'nightlyRate', kind: 'numeric', op: 'gte', value: 100 }, { property: 'city', kind: 'eq', value: 'c1' }],
    params: { budget: 500 },
    required: { budget: { required: true } },
  }));
  assert.equal(good.ok, true);
  const satisfied = validateQuery(STAY_SCHEMA, stayQuery({ params: { budget: 500 }, required: { budget: { required: true } } }));
  assert.equal(satisfied.ok, true);

  // Boolean properties accept only boolean match and equality filter values.
  const flagSchema = schemaWith({
    properties: [{ id: 'flag', kind: 'datatype', domain: 'A', range: `${XSD}boolean` }],
  });
  assert.equal(validateQuery(flagSchema, { target: 'A', match: { flag: true } }).ok, true);
  assert.equal(validateQuery(flagSchema, { target: 'A', filters: [{ property: 'flag', kind: 'eq', value: false }] }).ok, true);
  assert.equal(validateQuery(flagSchema, { target: 'A', filters: [{ property: 'flag', kind: 'neq', value: true }] }).ok, true);
  for (const bad of [
    { target: 'A', match: { flag: 'true' } },
    { target: 'A', filters: [{ property: 'flag', kind: 'eq', value: 'yes' }] },
    { target: 'A', filters: [{ property: 'flag', kind: 'neq', value: 1 }] },
  ] as unknown as OakQuery[]) {
    const result = validateQuery(flagSchema, bad);
    assert.equal(result.ok, false);
    assert.ok(result.diagnostics.some((d) => d.message.includes('is boolean')));
  }
});

test('narrow repair fixes only the four documented shapes', () => {
  const repaired = repairQuery(STAY_SCHEMA, stayQuery({
    match: { price: 100, name: 'Loft' },
    filters: [
      { property: 'price', kind: 'numeric', op: 'gte', value: '300' },
      { property: 'price', kind: 'numeric', op: 'lte', value: '100' },
      { property: 'nightlyRate', kind: 'numeric', op: 'eq', value: '130' },
    ],
    select: ['price', 'name', 'name', 'ghost', 'rating'],
  } as unknown as OakQuery));
  assert.equal(repaired.ok, true);
  assert.ok(repaired.changes.some((c) => c.why === 'alias' && c.to === 'nightlyRate'));
  assert.ok(repaired.changes.some((c) => c.why === 'numeric-coercion'));
  assert.ok(repaired.changes.some((c) => c.why === 'range-swap'));
  assert.ok(repaired.changes.some((c) => c.why === 'projection-cleanup'));
  assert.deepEqual(repaired.query.select, ['nightlyRate', 'name', 'rating']);
  assert.equal((repaired.query.filters as unknown as Array<{ property: string; value: unknown }>)[0]!.value, 100);
  assert.deepEqual(repaired.remaining, []);

  const untouched = repairQuery(STAY_SCHEMA, stayQuery({
    filter: undefined,
    filters: [
      { property: 'nightlyRate', kind: 'numeric', op: 'gte', value: 100 },
      { property: 'rating', kind: 'numeric', op: 'lte', value: 5 },
      { property: 'nightlyRate', kind: 'numeric', op: 'eq', value: 120 },
    ],
    select: ['name'],
  } as unknown as OakQuery));
  assert.equal(untouched.ok, true);
  assert.deepEqual(untouched.changes, []);

  const cannot = repairQuery(STAY_SCHEMA, {
    target: 'Stay',
    match: { ghost: 1 },
    filters: [null, { property: 'nightlyRate', kind: 'numeric', op: 'gte', value: 'abc' }],
  } as unknown as OakQuery);
  assert.equal(cannot.ok, false);
  assert.ok(cannot.remaining.length > 0);

  const noMatch = repairQuery(STAY_SCHEMA, stayQuery());
  assert.equal(noMatch.ok, true);
  assert.deepEqual(noMatch.changes, []);
});

test('ontology and workflow projections are deterministic', () => {
  const doc = projectOntologyDocument(STAY_SCHEMA);
  assert.equal(doc.id, STAY_SCHEMA.id);
  assert.deepEqual(doc.classes.map((c) => c.id), ['Stay', 'Host', 'City']);
  assert.equal(doc.classes[0]!.label, 'Stay');
  assert.deepEqual(doc.classes[0]!.subClassOf, undefined);
  assert.equal(doc.properties.find((p) => p.id === 'nightlyRate')!.required, undefined);
  assert.equal(doc.properties.find((p) => p.id === 'id')!.required, true);
  assert.equal(doc.properties.find((p) => p.id === 'id')!.maxCount, undefined);

  const minimal = projectOntologyDocument(schemaWith({
    classes: [{ id: 'A', subClassOf: ['B'] }, { id: 'B' }],
    properties: [{ id: 'a', domain: 'A', required: true, maxCount: 2 }],
  }));
  assert.deepEqual(minimal.classes[0]!.subClassOf, ['B']);
  assert.equal(minimal.properties[0]!.kind, undefined);
  assert.equal(minimal.properties[0]!.range, undefined);
  assert.equal(minimal.properties[0]!.maxCount, 2);

  const ows = projectToOws(STAY_SCHEMA);
  assert.equal(projectToOws(STAY_SCHEMA).input.schema.type, 'object');
  assert.deepEqual(projectToOws(STAY_SCHEMA), ows);
  assert.deepEqual(projectToOws(STAY_SCHEMA, 'custom').document.name, 'custom');
  assert.equal(ows.document.namespace, 'oak');
  assert.ok(ows.catalog.classes.includes('Stay'));
  assert.equal(ows.catalog.properties.find((p) => p.id === 'city')!.required, true);
  const withUndefined = projectToOws(schemaWith({ properties: [{ id: 'a' }] }));
  assert.equal(withUndefined.catalog.properties[0]!.kind, undefined);

  assert.equal(schemaDigest(STAY_SCHEMA), schemaDigest(STAY_SCHEMA));
  assert.notEqual(schemaDigest(STAY_SCHEMA), schemaDigest(schemaWith({ id: 'other' })));
});
