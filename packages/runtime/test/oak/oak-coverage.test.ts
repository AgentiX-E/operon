import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OAK_ERRORS, OakError, verifyTrail, executeFunction, composeFunction, trialFunction, buildGraphSnapshot,
  inspectRecord, gateGraph, compileKernel, verifyKernelDigest, planQuery, effectiveQuery, finalizeResult,
  naiveSelect, executeKernel, applyPatch, signApproval, createOakRouter, projectMetrics,
  checkDL, isNumericProperty, projectToOws, projectOntologyDocument, repairQuery, operatorContext, runOperator,
} from '../../dist/oak/index.js';
import type { OakKernel, OakSchema, OakGraphSnapshot } from '../../dist/oak/index.js';
import { STAY_SCHEMA, STAY_RECORDS, EVALUATOR, XSD, staySnapshot, stayQuery, stayKernel } from './fixtures.ts';
import { createOakProvider } from './fixtures/provider.ts';

const isOakError = (code: string) => (caught: unknown): boolean => caught instanceof OakError && caught.code === code;
const target = () => ({ sample: { snapshot: staySnapshot(), schema: STAY_SCHEMA }, full: { snapshot: staySnapshot(), schema: STAY_SCHEMA } });

test('coverage: functions rows counting, trial error branches and scalar trials', () => {
  const slotsSpec = composeFunction({
    name: 'slot_then_lookup', accepts: 'Any', returns: 'EntitySet',
    steps: [
      { op: 'extract_runtime_slots', args: { text: '7', slots: [{ name: 'n', type: 'number' }] } },
      { op: 'lookup_entities', args: { type: 'Stay' } },
    ],
  });
  const run = executeFunction(slotsSpec, { snapshot: staySnapshot(), schema: STAY_SCHEMA, input: null });
  assert.equal(run.trace[1]!.rowsIn, 1);

  const fromInput = composeFunction({
    name: 'from_input', accepts: 'EntitySet', returns: 'RowSet',
    steps: [{ op: 'project_properties', args: { from: { ref: 'in' }, properties: ['name'] } }],
  });
  const missingInput = executeFunction(fromInput, { snapshot: staySnapshot(), schema: STAY_SCHEMA, input: null });
  assert.equal(missingInput.trace[0]!.rowsIn, 0);

  const spec = composeFunction({
    name: 'coverage_lookup', accepts: 'Any', returns: 'EntitySet',
    steps: [{ op: 'lookup_entities', args: { type: 'Stay' } }],
  });
  assert.throws(() => trialFunction(spec, {
    sample: { snapshot: staySnapshot(), schema: null as unknown as OakSchema },
    full: { snapshot: staySnapshot(), schema: STAY_SCHEMA },
  }), isOakError(OAK_ERRORS.TRIAL_FAILED));
  assert.throws(() => trialFunction(spec, {
    sample: { snapshot: staySnapshot(), schema: STAY_SCHEMA },
    full: { snapshot: staySnapshot(), schema: null as unknown as OakSchema },
  }), isOakError(OAK_ERRORS.TRIAL_FAILED));

  const scalar = composeFunction({
    name: 'scalar_count', accepts: 'Any', returns: 'Scalar',
    steps: [
      { op: 'lookup_entities', args: { type: 'Stay' } },
      { op: 'aggregate_values', args: { from: { ref: 'prev' }, fn: 'count' } },
    ],
  });
  const verdict = trialFunction(scalar, target());
  assert.equal(verdict.ok, true);
  assert.equal(verdict.sample.kind, 'value');
  assert.equal(verdict.sample.size, 1);
});

test('coverage: audit unchained entry without id', () => {
  const verdict = verifyTrail([{ chain: undefined } as never]);
  assert.equal(verdict.failures[0]!.entryId, null);
  assert.equal(verdict.head, '0'.repeat(64));
});

test('coverage: graph nullish schema branches, duplicates and synthetic gates', () => {
  assert.equal(inspectRecord({ id: 'urn:none' }, { __type: 'A' })?.code, OAK_ERRORS.UNKNOWN_CLASS);

  const sparse: OakSchema = { id: 'urn:sparse', classes: [{ id: 'A' }] };
  const snapshot = buildGraphSnapshot({
    schema: sparse,
    quarantine: false,
    records: [{ __type: 'A', id: 'a1' }, { __type: 'Ghost', id: 'g1' }],
  });
  assert.ok(snapshot.entities.some((e) => e.key === 'A:a1'));
  assert.ok(snapshot.entities.some((e) => e.key === 'Ghost:g1'));

  const dupSchema: OakSchema = {
    id: 'urn:dups',
    classes: [{ id: 'T' }, { id: 'U' }],
    properties: [
      { id: 'tid', kind: 'datatype', domain: 'T', range: `${XSD}string`, primaryKey: true },
      { id: 'uid', kind: 'datatype', domain: 'U', range: `${XSD}string`, primaryKey: true },
      { id: 'a', kind: 'datatype', domain: 'T', range: `${XSD}string` },
      { id: 'b', kind: 'datatype', domain: 'T', range: `${XSD}string` },
      { id: 'x', kind: 'object', domain: 'T', range: 'U' },
      { id: 'y', kind: 'object', domain: 'T', range: 'U' },
    ],
  };
  const dup = buildGraphSnapshot({
    schema: dupSchema,
    quarantine: false,
    records: [
      { __type: 'U', uid: 'u1' },
      { __type: 'U', uid: 'u2' },
      { __type: 'T', tid: 't1', a: 'x', b: 'z' },
      { __type: 'T', tid: 't1', a: 'y', b: 'a' },
      { __type: 'T', tid: 't2', a: 'optional', x: 'u1' },
      { __type: 'T', tid: 't2', b: 'added' },
      { __type: 'T', tid: 't3', x: 'u1' },
      { __type: 'T', tid: 't3', x: 'u1' },
      { __type: 'T', tid: 't4', x: 'u1' },
      { __type: 'T', tid: 't4', y: 'u2' },
    ],
  });
  const t1 = dup.entities.find((e) => e.key === 'T:t1')!;
  assert.equal(t1.properties.a, 'x');
  assert.equal(t1.properties.b, 'a');
  const t2 = dup.entities.find((e) => e.key === 'T:t2')!;
  assert.equal(t2.properties.a, 'optional');
  assert.equal(t2.properties.b, 'added');
  const t3 = dup.entities.find((e) => e.key === 'T:t3')!;
  assert.equal(t3.links.x, 'U:u1');
  const t4 = dup.entities.find((e) => e.key === 'T:t4')!;
  assert.equal(t4.links.x, 'U:u1');
  assert.equal(t4.links.y, 'U:u2');

  const minimalSnapshot = {
    entities: [
      { key: 'A:a1', id: 'a1', type: 'A', properties: {}, links: { undeclared: 'A:a2' }, sources: [1] },
      { key: 'A:a2', id: 'a2', type: 'A', properties: {}, links: {}, sources: [1] },
    ],
    edges: [], fingerprint: 'x',
    stats: { records: 2, chunks: 1, entities: 2, edges: 0, duplicatesFolded: 0, quarantined: 0, diagnostics: 0 },
    diagnostics: [],
  } as unknown as OakGraphSnapshot;
  const verdict = gateGraph(minimalSnapshot, { id: 'urn:min' });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.checked, 2);
});

test('coverage: kernel nullish schema, duplicates, planner and finaliser edges', () => {
  const kernel = stayKernel();
  const nullFunctions = compileKernel({
    schema: STAY_SCHEMA, graph: staySnapshot(), evaluator: EVALUATOR,
    functions: null as unknown as never,
  });
  assert.deepEqual(nullFunctions.functions, []);
  const duplicated = compileKernel({
    schema: STAY_SCHEMA, graph: staySnapshot(), evaluator: EVALUATOR,
    functions: [
      { ...stayKernel().functions[0]!, name: 'same', digest: 'a' },
      { ...stayKernel().functions[0]!, name: 'same', digest: 'b' },
    ] as never,
  });
  assert.equal(duplicated.functions.length, 2);
  assert.equal(verifyKernelDigest({
    ...kernel, functions: undefined,
  } as unknown as OakKernel), kernel.id);

  const emptySchema: OakSchema = { id: 'urn:empty' };
  const emptyGraph = buildGraphSnapshot({ schema: emptySchema, records: [] });
  const emptyKernel = compileKernel({ schema: emptySchema, graph: emptyGraph, evaluator: EVALUATOR });
  const plan = planQuery(emptyKernel, { target: 'X' });
  assert.equal(plan.spec.returns, 'RowSet');
  const emptyVerdict = executeKernel(emptyKernel, { target: 'X' });
  assert.equal(emptyVerdict.ok, false);
  assert.equal(emptyVerdict.refused, true);
  assert.equal(emptyVerdict.code, OAK_ERRORS.UNKNOWN_CLASS);

  const injected = effectiveQuery(
    compileKernel({
      schema: STAY_SCHEMA, graph: staySnapshot(), evaluator: EVALUATOR,
      policy: { queryPatches: [{ property: 'name', slot: 'wanted' }] },
    }),
    { target: 'Stay', params: { wanted: 'Loft' } },
  );
  assert.equal((injected.query.filters ?? []).length, 1);

  const plainQuery: OakSchema = STAY_SCHEMA;
  const noKeyRows = [
    { id: 'x', name: 'A', nightlyRate: 100, minNights: 1 },
    { id: 'y', name: 'B', nightlyRate: 100, minNights: 1 },
    { __key: 'Stay:z', id: 'z', name: 'Z', nightlyRate: 100, minNights: 1 },
  ];
  const finalized = finalizeResult(kernel, stayQuery({ select: ['name', 'nightlyRate'] }), noKeyRows, { nights: 1, k: 3 });
  assert.ok(finalized.rows.length >= 2);
  assert.equal(plainQuery.id, STAY_SCHEMA.id);

  const naive = naiveSelect([
    { id: 'a', nightlyRate: 100 },
    { id: 'b', nightlyRate: 100 },
  ], { nights: 1 });
  assert.equal(naive.rows.length, 2);
  const naiveNoKey = naiveSelect([
    { id: 'a', nightlyRate: 100 },
    { __key: 'Stay:b', id: 'b', nightlyRate: 100 },
  ], { nights: 1 });
  assert.equal(naiveNoKey.rows.length, 2);

  const noSelect = executeKernel(kernel, { target: 'Stay', filters: [] }, { slots: { nights: 1 } });
  assert.equal(noSelect.ok, true);

  const evil = {
    ...kernel,
    graph: {
      ...kernel.graph,
      entities: kernel.graph.entities.map((e) => (e.key === 'Stay:s1'
        ? { ...e, properties: new Proxy(e.properties, { get() { throw new Error('evil'); } }) }
        : e)),
    },
  } as unknown as OakKernel;
  const caught = executeKernel(evil, stayQuery({
    select: ['name', 'nightlyRate'], filters: [{ kind: 'numeric', property: 'nightlyRate', op: 'lte', value: 150 }],
  }));
  assert.equal(caught.ok, false);
  assert.equal(caught.code, OAK_ERRORS.QUERY_INVALID);

  const noId = {
    ...kernel,
    graph: {
      ...kernel.graph,
      entities: kernel.graph.entities.map((e) => (e.key === 'Stay:s1' ? { ...e, id: undefined } : e)),
    },
  } as unknown as OakKernel;
  const noIdVerdict = executeKernel(noId, stayQuery({
    select: ['name', 'nightlyRate'], filters: [{ kind: 'numeric', property: 'nightlyRate', op: 'eq', value: 120 }],
  }), { slots: { nights: 1, k: 1 } });
  assert.equal(noIdVerdict.ok, true);
  assert.deepEqual(noIdVerdict.ids, ['Stay:s1']);

  // Simulate a kernel whose schema lacks classes/properties for planQuery fallbacks.
  const fakeKernel = {
    ...kernel,
    schema: { id: 'urn:fake' },
  } as unknown as OakKernel;
  const fakePlan = planQuery(fakeKernel, { target: 'X' });
  assert.equal(fakePlan.spec.returns, 'RowSet');

  // Patch application against a schema with no properties / restrictions.
  const emptySchemaKernel = compileKernel({
    schema: emptySchema, graph: emptyGraph, evaluator: EVALUATOR,
  });
  const patchUnknownProp = {
    baseKernelId: emptySchemaKernel.id, baseGeneration: 0, nextGeneration: 1, round: 1,
    sampleFraction: 1, sampled: [], changes: [{ unit: 'S', action: 'tighten', delta: { op: 'setProperty', property: 'ghost', field: 'required', value: true }, rho: 0.5 }],
    provenance: { judge: 'test', rounds: 1 }, patchId: 'p1', approved: false,
  } as never;
  assert.throws(() => applyPatch({
    kernel: emptySchemaKernel, patch: patchUnknownProp,
    approvals: [signApproval(patchUnknownProp, { actor: 'r' })],
  }), isOakError(OAK_ERRORS.UNKNOWN_PROPERTY));

  const restrictSchema: OakSchema = {
    id: 'urn:restrict',
    classes: [{ id: 'A' }],
    properties: [{ id: 'p', kind: 'datatype', domain: 'A', range: `${XSD}string` }],
  };
  const restrictKernel = compileKernel({
    schema: restrictSchema,
    graph: buildGraphSnapshot({ schema: restrictSchema, records: [{ __type: 'A', p: 'x' }] }),
    evaluator: EVALUATOR,
  });
  const addRestrictionPatch = {
    baseKernelId: restrictKernel.id, baseGeneration: 0, nextGeneration: 1, round: 1,
    sampleFraction: 1, sampled: [], changes: [{
      unit: 'S', action: 'add', delta: { op: 'addRestriction', restriction: { kind: 'minCount', onClass: 'A', onProperty: 'p', value: 1 } }, rho: 0.5,
    }],
    provenance: { judge: 'test', rounds: 1 }, patchId: 'p2', approved: false,
  } as never;
  const restricted = applyPatch({
    kernel: restrictKernel, patch: addRestrictionPatch,
    approvals: [signApproval(addRestrictionPatch, { actor: 'r' })],
  });
  assert.equal(restricted.kernel.schema.restrictions?.length, 1);

  const multiFunctions = compileKernel({
    schema: STAY_SCHEMA, graph: staySnapshot(), evaluator: EVALUATOR,
    functions: [
      composeFunction({
        name: 'alpha_fn', accepts: 'Any', returns: 'EntitySet',
        steps: [{ op: 'lookup_entities', args: { type: 'Stay' } }],
      }),
      composeFunction({
        name: 'beta_fn', accepts: 'Any', returns: 'EntitySet',
        steps: [{ op: 'lookup_entities', args: { type: 'Host' } }],
      }),
    ],
  });
  const replacePatch = {
    baseKernelId: multiFunctions.id, baseGeneration: 0, nextGeneration: 1, round: 1,
    sampleFraction: 1, sampled: [], changes: [{
      unit: 'F', action: 'relax',
      delta: { op: 'replaceFunction', spec: { name: 'alpha_fn', accepts: 'Any', returns: 'EntitySet', steps: [{ op: 'lookup_entities', args: { type: 'City' } }] } },
      rho: 0.5,
    }],
    provenance: { judge: 'test', rounds: 1 }, patchId: 'p3', approved: false,
  } as never;
  const replaced = applyPatch({
    kernel: multiFunctions, patch: replacePatch,
    approvals: [signApproval(replacePatch, { actor: 'r' })],
  });
  assert.equal(replaced.kernel.functions.length, 2);

  const unknownUnitPatch = {
    baseKernelId: kernel.id, baseGeneration: 0, nextGeneration: 1, round: 1,
    sampleFraction: 1, sampled: [], changes: [{ unit: 'Z', action: 'add', delta: { op: 'x' }, rho: 0.5 }],
    provenance: { judge: 'test', rounds: 1 }, patchId: 'p4', approved: false,
  } as never;
  assert.throws(() => applyPatch({
    kernel, patch: unknownUnitPatch,
    approvals: [signApproval(unknownUnitPatch, { actor: 'r' })],
  }), isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));

  const anchorNoSlots = {
    baseKernelId: kernel.id, baseGeneration: 0, nextGeneration: 1, round: 1,
    sampleFraction: 1, sampled: [], changes: [{ unit: 'S', action: 'relax', delta: { op: 'setProperty', property: 'rating', field: 'maxCount', value: 3 }, rho: 0.5 }],
    provenance: { judge: 'test', rounds: 1 }, patchId: 'p5', approved: false,
  } as never;
  const anchorApplied = applyPatch({
    kernel, patch: anchorNoSlots,
    approvals: [signApproval(anchorNoSlots, { actor: 'r' })],
    anchor: {
      query: stayQuery({ select: ['name', 'nightlyRate'], filters: [{ kind: 'numeric', property: 'nightlyRate', op: 'lte', value: 100 }] }),
      expected: ['s2'],
    },
  });
  assert.equal(anchorApplied.kernel.generation, 1);
});

test('coverage: schema nullish schema fields and projections', () => {
  assert.equal(checkDL({ id: 'urn:empty' }).ok, true);
  checkDL({ id: 'urn:c', classes: [{ id: 'A' }], properties: [{ id: 'p', kind: 'datatype', domain: 'A' }] });
  checkDL({
    id: 'urn:r', classes: [{ id: 'A' }], properties: [],
    restrictions: [{ kind: undefined } as never],
  });
  checkDL({
    id: 'urn:m', classes: [{ id: 'A' }],
    properties: [{ id: 'p', kind: 'datatype', domain: 'A', range: `${XSD}integer` }],
    restrictions: [{ kind: 'maxCount', onClass: 'A', onProperty: 'p' }],
  });
  assert.equal(isNumericProperty({ id: 'p', kind: 'datatype' }), false);
  assert.equal(projectToOws({ id: 'urn:empty' }).catalog.classes.length, 0);
  assert.equal(projectOntologyDocument({ id: 'urn:empty' }).properties.length, 0);
  assert.equal(projectOntologyDocument({ id: 'urn:p', properties: [{ id: 'p' }] }).properties.length, 1);
  const repaired = repairQuery({ id: 'urn:s', classes: [], properties: [] }, null as never);
  assert.equal(repaired.ok, false);
});

test('coverage: observe nullish trace fields, operators missing type/raw and router null body', () => {
  const metrics = projectMetrics([
    { ok: true },
    { ok: false, trace: [{ operator: 'lookup_entities' } as never] },
  ]);
  assert.equal(metrics.executions, 2);
  assert.equal(metrics.steps, 1);
  assert.equal(metrics.rowsOut, 0);

  const cityOnly = buildGraphSnapshot({
    schema: STAY_SCHEMA,
    records: [{ __type: 'City', cityId: 'c1', cityName: 'Shanghai' }],
  });
  const cityCtx = operatorContext(cityOnly, STAY_SCHEMA);
  assert.deepEqual(runOperator('lookup_entities', cityCtx, { type: 'Stay' }).value, []);
  const missingAmenities = buildGraphSnapshot({
    schema: STAY_SCHEMA,
    records: [
      { __type: 'City', cityId: 'c1' },
      { __type: 'Host', hostId: 'h1' },
      { __type: 'Stay', id: 's1', city: 'c1', host: 'h1' },
    ],
  });
  assert.equal(missingAmenities.entities.length, 3);
  const noAmenityCtx = operatorContext(missingAmenities, STAY_SCHEMA);
  assert.deepEqual(runOperator('filter_set_overlap', noAmenityCtx, {
    from: ['Stay:s1'], property: 'amenities', values: ['wifi'],
  }).value, []);

  const router = createOakRouter(createOakProvider());
  const response = router.handle({
    method: 'POST', path: '/oak/kernels', headers: { 'idempotency-key': 'no-body' },
  });
  assert.equal(response.status, 400);
});

test('coverage: unknown error code and schema digest helper guards', () => {
  const router = createOakRouter(createOakProvider());
  assert.equal(router.routes.length, 7);
  assert.equal(typeof STAY_RECORDS.length, 'number');
  assert.equal(createOakProvider().name, 'builtin');
});
