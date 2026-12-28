import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OAK_ERRORS, OakError, OAK_OPERATORS, OPERATOR_SIGNATURES, OAK_TYPES, checkDsl,
  composeFunction, executeFunction, trialFunction, FunctionCatalog, buildGraphSnapshot,
} from '../../dist/oak/index.js';
import type {
  OakComposeInput, OakFunctionSpec, OakGraphSnapshot, OakSchema,
} from '../../dist/oak/index.js';
import { STAY_SCHEMA, STAY_RECORDS, SIMPLE_FUNCTION, staySnapshot } from './fixtures.ts';

const isOakError = (code: string) => (caught: unknown): boolean => caught instanceof OakError && caught.code === code;

const composed = (overrides: Partial<OakComposeInput> = {}): OakFunctionSpec => composeFunction({
  name: 'cheap_stays',
  accepts: 'Any',
  returns: 'RowSet',
  params: ['b', 'a'],
  steps: [
    { op: 'lookup_entities', args: { type: 'Stay' } },
    { op: 'filter_numeric', args: { from: { ref: 'prev' }, property: 'nightlyRate', op: 'lte', value: 150 } },
    { op: 'project_properties', args: { from: { ref: 'prev' }, properties: ['name', 'nightlyRate'] } },
  ],
  ...overrides,
});

const target = (snapshot: OakGraphSnapshot = staySnapshot(), schema: OakSchema = STAY_SCHEMA) => ({ snapshot, schema });

test('the operator signature table covers every whitelisted operator', () => {
  assert.equal(OAK_OPERATORS.length, 9);
  assert.deepEqual(Object.keys(OPERATOR_SIGNATURES).sort(), [...OAK_OPERATORS].sort());
  assert.deepEqual([...OAK_TYPES], ['Any', 'EntitySet', 'RowSet', 'Scalar', 'Boolean']);
});

test('checkDsl accepts data and refuses code-shaped nodes and references', () => {
  const ok = checkDsl({ a: [1, null, true, 'plain'], nested: { x: 1.5 } });
  assert.equal(ok.ok, true);
  assert.ok(ok.nodes > 5);

  assert.throws(() => checkDsl('eval("x")'), isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));
  assert.throws(() => checkDsl('a => a'), isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));
  assert.throws(() => checkDsl('x${y}'), isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));
  assert.throws(() => checkDsl(() => 1), isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));
  assert.throws(() => checkDsl(undefined), isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));
  assert.throws(() => checkDsl(new Date()), isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));
  assert.throws(() => checkDsl({ __proto__: null, constructor: 1 }), isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));
  assert.throws(() => checkDsl({ $ref: 'x' }), isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));
  assert.throws(() => checkDsl({ ref: 'in', extra: 1 }), isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));
  assert.throws(() => checkDsl({ ref: 'nope' }), isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));
  assert.throws(() => checkDsl({ ref: 'slot', name: 'bad name' }), isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));
  assert.throws(() => checkDsl({ ref: 'slot' }), isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));
  assert.throws(() => checkDsl({ ref: 'step', at: -1 }), isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));
  assert.throws(() => checkDsl({ ref: 'step', at: 1.5 }), isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));
  assert.equal(checkDsl({ ref: 'in' }).ok, true);
  assert.equal(checkDsl({ ref: 'prev' }).ok, true);
  assert.equal(checkDsl({ ref: 'slot', name: 'nights' }).ok, true);
  assert.equal(checkDsl({ ref: 'step', at: 0 }).ok, true);
});

test('composeFunction validates names, types, steps and type flow', () => {
  const spec = composed();
  assert.equal(spec.name, 'cheap_stays');
  assert.deepEqual(spec.params, ['a', 'b']);
  assert.equal(spec.steps.length, 3);
  assert.match(spec.digest, /^[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(spec), true);
  assert.equal(Object.isFrozen(spec.steps[0]!.args), true);

  const implicitArgs = composeFunction({
    name: 'implicit', accepts: 'Any', returns: 'EntitySet',
    steps: [{ op: 'lookup_entities' }],
  });
  assert.deepEqual(implicitArgs.steps[0]!.args, {});

  const fromIn = composeFunction({
    name: 'from_in', accepts: 'EntitySet', returns: 'EntitySet',
    steps: [{ op: 'traverse_relations', args: { from: { ref: 'in' }, relation: 'city' } }],
  });
  assert.equal(fromIn.accepts, 'EntitySet');

  const fromStep = composeFunction({
    name: 'from_step', accepts: 'Any', returns: 'RowSet',
    steps: [
      { op: 'lookup_entities', args: { type: 'Stay' } },
      { op: 'project_properties', args: { from: { ref: 'step', at: 0 }, properties: ['name'] } },
    ],
  });
  assert.equal(fromStep.returns, 'RowSet');

  const firstPrev = composeFunction({
    name: 'first_prev', accepts: 'EntitySet', returns: 'RowSet',
    steps: [{ op: 'project_properties', args: { from: { ref: 'prev' }, properties: ['name'] } }],
  });
  assert.equal(firstPrev.returns, 'RowSet');

  assert.throws(() => composed({ name: 'BadName' }), isOakError(OAK_ERRORS.FUNCTION_UNTYPED));
  assert.throws(() => composed({ accepts: 'Thing' }), isOakError(OAK_ERRORS.FUNCTION_UNTYPED));
  assert.throws(() => composed({ returns: 'Thing' }), isOakError(OAK_ERRORS.FUNCTION_UNTYPED));
  assert.throws(() => composed({ returns: 'Any' }), isOakError(OAK_ERRORS.FUNCTION_UNTYPED));
  assert.throws(() => composed({ steps: [] }), isOakError(OAK_ERRORS.FUNCTION_UNTYPED));
  assert.throws(() => composed({ steps: 'x' as unknown as OakComposeInput['steps'] }), isOakError(OAK_ERRORS.FUNCTION_UNTYPED));
  assert.throws(() => composed({ steps: [null as unknown as OakComposeInput['steps'][number]] }), isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));
  assert.throws(() => composed({ steps: [{ op: 'no_such', args: {} }] }), isOakError(OAK_ERRORS.UNKNOWN_OPERATOR));
  assert.throws(() => composed({
    steps: [
      { op: 'lookup_entities', args: { type: 'Stay' } },
      { op: 'project_properties', args: { from: { ref: 'step', at: 1 }, properties: ['name'] } },
    ],
  }), isOakError(OAK_ERRORS.FUNCTION_UNTYPED));
  assert.throws(() => composed({
    steps: [{ op: 'project_properties', args: { from: { ref: 'step', at: 0 }, properties: ['name'] } }],
  }), isOakError(OAK_ERRORS.FUNCTION_UNTYPED));
  assert.throws(() => composed({
    accepts: 'Any',
    steps: [
      { op: 'lookup_entities', args: { type: 'Stay' } },
      { op: 'traverse_relations', args: { from: { ref: 'prev' }, relation: 'city' } },
      { op: 'project_properties', args: { from: { ref: 'prev' }, properties: ['name'] } },
      { op: 'filter_numeric', args: { from: { ref: 'step', at: 2 }, property: 'rating', value: 1 } },
      { op: 'project_properties', args: { from: { ref: 'prev' }, properties: ['name'] } },
    ],
  }), isOakError(OAK_ERRORS.FUNCTION_UNTYPED));
  assert.throws(() => composed({
    returns: 'EntitySet',
  }), isOakError(OAK_ERRORS.FUNCTION_UNTYPED));
  assert.throws(() => composed({ params: ['bad name'] }), isOakError(OAK_ERRORS.FUNCTION_UNTYPED));
  assert.throws(() => composed({ params: [5 as unknown as string] }), isOakError(OAK_ERRORS.FUNCTION_UNTYPED));
});

test('executeFunction resolves references and records deterministic traces', () => {
  const spec = composed();
  const run = executeFunction(spec, { snapshot: staySnapshot(), schema: STAY_SCHEMA, input: null, slots: { nights: 2 } });
  assert.equal(run.kind, 'rows');
  assert.deepEqual(run.value, [
    { __key: 'Stay:s1', id: 's1', type: 'Stay', name: 'Loft', nightlyRate: 120 },
    { __key: 'Stay:s2', id: 's2', type: 'Stay', name: 'Flat', nightlyRate: 80 },
  ]);
  assert.equal(run.trace.length, 3);
  assert.deepEqual(run.trace.map((t) => [t.step, t.operator, t.kindOut, t.rowsIn, t.rowsOut, t.elapsedTicks]), [
    [0, 'lookup_entities', 'keys', 1, 3, 1],
    [1, 'filter_numeric', 'keys', 3, 2, 1],
    [2, 'project_properties', 'rows', 2, 2, 1],
  ]);
  assert.equal(run.trace[0]!.digest.length, 64);

  const slotSpec = composeFunction({
    name: 'slot_lookup', accepts: 'Any', returns: 'EntitySet',
    steps: [{ op: 'lookup_entities', args: { type: { ref: 'slot', name: 'type' }, keys: { ref: 'in' } } }],
  });
  const viaSlot = executeFunction(slotSpec, {
    snapshot: staySnapshot(), schema: STAY_SCHEMA, input: ['Stay:s1'], slots: { type: 'Stay' },
  });
  assert.deepEqual(viaSlot.value, ['Stay:s1']);
  assert.equal(viaSlot.trace[0]!.rowsIn, 1);

  const prevInput = composeFunction({
    name: 'prev_input', accepts: 'EntitySet', returns: 'RowSet',
    steps: [{ op: 'project_properties', args: { from: { ref: 'prev' }, properties: ['name'] } }],
  });
  const rowRun = executeFunction(prevInput, { snapshot: staySnapshot(), schema: STAY_SCHEMA, input: ['Stay:s1'] });
  assert.equal(rowRun.kind, 'rows');
  assert.equal((rowRun.value as unknown[]).length, 1);

  const inputRows = composeFunction({
    name: 'rows_in', accepts: 'RowSet', returns: 'RowSet',
    steps: [{ op: 'lookup_entities', args: { type: 'Stay' } }, { op: 'project_properties', args: { from: { ref: 'prev' }, properties: ['name'] } }],
  });
  const rowsInBand = executeFunction(inputRows, { snapshot: staySnapshot(), schema: STAY_SCHEMA, input: [{ x: 1 }] });
  assert.equal(rowsInBand.trace[0]!.kindIn, 'rows');
  assert.equal(rowsInBand.trace[0]!.rowsIn, 1);

  const scalarIn = composeFunction({
    name: 'scalar_in', accepts: 'Scalar', returns: 'EntitySet',
    steps: [{ op: 'lookup_entities', args: { type: 'Stay' } }],
  });
  const scalarRun = executeFunction(scalarIn, { snapshot: staySnapshot(), schema: STAY_SCHEMA, input: 'x' });
  assert.equal(scalarRun.trace[0]!.kindIn, 'value');
  assert.equal(scalarRun.trace[0]!.rowsIn, 1);

  assert.throws(() => executeFunction(slotSpec, {
    snapshot: staySnapshot(), schema: STAY_SCHEMA, input: [], slots: {},
  }), isOakError(OAK_ERRORS.QUERY_INVALID));

  const slotAt = composeFunction({
    name: 'step_at', accepts: 'Any', returns: 'RowSet',
    steps: [
      { op: 'lookup_entities', args: { type: 'Stay' } },
      { op: 'project_properties', args: { from: { ref: 'step', at: 0 }, properties: { ref: 'slot', name: 'field' } } },
    ],
  });
  assert.equal((executeFunction(slotAt, {
    snapshot: staySnapshot(), schema: STAY_SCHEMA, input: null, slots: { field: ['name'] },
  }).value as unknown[]).length, 3);

  const bypass: OakFunctionSpec = {
    name: 'bypass', accepts: 'Any', returns: 'EntitySet', params: [], digest: 'x',
    steps: [
      { op: 'lookup_entities', args: { type: 'Stay' } },
      { op: 'lookup_entities', args: { type: { ref: 'bogus' } as unknown as string } },
    ],
  };
  assert.throws(() => executeFunction(bypass, { snapshot: staySnapshot(), schema: STAY_SCHEMA, input: null }),
    isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));

  const futureStep: OakFunctionSpec = {
    name: 'future', accepts: 'Any', returns: 'EntitySet', params: [], digest: 'x',
    steps: [{ op: 'lookup_entities', args: { type: 'Stay', keys: { ref: 'step', at: 2 } as unknown as string[] } }],
  };
  assert.throws(() => executeFunction(futureStep, { snapshot: staySnapshot(), schema: STAY_SCHEMA, input: null }),
    isOakError(OAK_ERRORS.QUERY_INVALID));
});

test('trialFunction runs a two-graph trial and refuses each failure mode', () => {
  const spec = composed();
  const verdict = trialFunction(spec, { sample: target(), full: target() });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.sample.kind, 'rows');
  assert.equal(verdict.full.size, 2);
  assert.equal(verdict.sample.digest, verdict.full.digest);

  const sampleOnly = trialFunction(spec, { sample: target(), full: target(), sampleOnly: false });
  assert.equal(sampleOnly.ok, true);

  const sampleFail = composeFunction({
    name: 'needs_prop', accepts: 'Any', returns: 'RowSet',
    steps: [{ op: 'project_properties', args: { from: { ref: 'in' }, properties: ['name'] } }],
  });
  assert.throws(() => trialFunction(sampleFail, {
    sample: { snapshot: staySnapshot(), schema: { id: 'urn:none', classes: [], properties: [] } },
    full: target(),
  }), isOakError(OAK_ERRORS.TRIAL_FAILED));

  assert.throws(() => trialFunction(sampleFail, {
    sample: target(), full: { snapshot: staySnapshot(), schema: { id: 'urn:none', classes: [], properties: [] } },
  }), isOakError(OAK_ERRORS.TRIAL_FAILED));

  const wrongKind = {
    name: 'wrong_kind', accepts: 'Any', returns: 'EntitySet', params: [], digest: 'x',
    steps: [{ op: 'project_properties', args: { from: { ref: 'in' }, properties: ['name'] } }],
  } as OakFunctionSpec;
  assert.throws(() => trialFunction(wrongKind, { sample: target(), full: target() }), isOakError(OAK_ERRORS.TRIAL_FAILED));

  const loose = buildGraphSnapshot({
    schema: STAY_SCHEMA,
    records: STAY_RECORDS.map((r) => (r.__type === 'Stay' && r.id === 's1' ? { ...r, city: 'c9' } : r)),
    quarantine: false,
  });
  const traversing = composeFunction({
    name: 'traverse_city', accepts: 'Any', returns: 'EntitySet',
    steps: [
      { op: 'lookup_entities', args: { type: 'Stay', keys: ['Stay:s1'] } },
      { op: 'traverse_relations', args: { from: { ref: 'prev' }, relation: 'city' } },
    ],
  });
  assert.throws(() => trialFunction(traversing, {
    sample: { snapshot: loose, schema: STAY_SCHEMA }, full: target(),
  }), isOakError(OAK_ERRORS.TRIAL_FAILED));

  // A caller-supplied snapshot object with a mutable property getter makes the
  // two runs disagree, which the determinism gate must refuse.
  const base = JSON.parse(JSON.stringify(staySnapshot())) as OakGraphSnapshot;
  let reads = 0;
  const flicker = {
    ...base,
    entities: base.entities.map((e) => (e.key === 'Stay:s1'
      ? {
        ...e,
        properties: new Proxy(e.properties, {
          get(target, prop, receiver) {
            if (prop === 'nightlyRate') { reads += 1; return 100 + reads; }
            return Reflect.get(target, prop, receiver);
          },
        }),
      }
      : e)),
  } as OakGraphSnapshot;
  assert.throws(() => trialFunction(spec, {
    sample: { snapshot: base, schema: STAY_SCHEMA },
    full: { snapshot: flicker, schema: STAY_SCHEMA },
  }), isOakError(OAK_ERRORS.TRIAL_FAILED));
  assert.ok(reads >= 2);
});

test('FunctionCatalog registers, trials, freezes and reports deterministically', () => {
  const catalog = new FunctionCatalog({ schema: STAY_SCHEMA });
  assert.equal(catalog.schema?.id, STAY_SCHEMA.id);
  assert.equal(new FunctionCatalog().schema, null);
  assert.equal(catalog.size(), 0);
  const spec = composed();
  const registered = catalog.register(spec, { trial: { sample: target(), full: target() } });
  assert.equal(registered, spec);
  assert.equal(catalog.has('cheap_stays'), true);
  assert.equal(catalog.has('other'), false);
  assert.equal(catalog.get('cheap_stays'), spec);
  assert.equal(catalog.trials.size, 1);
  assert.deepEqual(catalog.names(), ['cheap_stays']);
  assert.deepEqual(catalog.toJSON(), [spec]);
  assert.match(catalog.digest(), /^[0-9a-f]{64}$/);
  assert.throws(() => catalog.get('nope'), isOakError(OAK_ERRORS.FUNCTION_UNKNOWN));
  assert.throws(() => catalog.register(spec), isOakError(OAK_ERRORS.FUNCTION_DUPLICATE));
  assert.throws(() => catalog.register(null as unknown as OakFunctionSpec), isOakError(OAK_ERRORS.FUNCTION_UNTYPED));
  assert.throws(() => catalog.register({ name: 'x' } as unknown as OakFunctionSpec), isOakError(OAK_ERRORS.FUNCTION_UNTYPED));
  assert.equal(catalog.freeze(), catalog);
  assert.equal(catalog.frozen, true);
  assert.throws(() => catalog.register({ ...spec, name: 'later' }), isOakError(OAK_ERRORS.KERNEL_FROZEN));

  const plain = new FunctionCatalog();
  plain.register(SIMPLE_FUNCTION);
  assert.equal(plain.size(), 1);
});
