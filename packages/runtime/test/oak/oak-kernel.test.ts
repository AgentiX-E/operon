import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OAK_ERRORS, OakError, OAK_MAX_ROUNDS, OAK_SAMPLE_FRACTION, compileKernel, verifyKernelDigest,
  mutateKernel, parseSigma, proposePatch, signApproval, applyPatch, KernelLineage, planQuery,
  effectiveQuery, finalizeResult, naiveSelect, executeKernel, kernelFromCorpus, buildGraphSnapshot,
  composeFunction, createEvaluator, canonicalJson, sha256Hex, digestOf, FunctionCatalog,
} from '../../dist/oak/index.js';
import type {
  OakKernel, OakPatch, OakApprovalRecord, OakQuery, OakSchema, OakPolicy, OakFunctionSpec,
} from '../../dist/oak/index.js';
import { STAY_SCHEMA, STAY_RECORDS, EVALUATOR, XSD, staySnapshot, stayQuery, stayKernel, SIMPLE_FUNCTION } from './fixtures.ts';

const isOakError = (code: string) => (caught: unknown): boolean => caught instanceof OakError && caught.code === code;

const CHEAP: OakFunctionSpec = composeFunction({
  name: 'cheap_stays',
  accepts: 'Any',
  returns: 'RowSet',
  steps: [
    { op: 'lookup_entities', args: { type: 'Stay' } },
    { op: 'filter_numeric', args: { from: { ref: 'prev' }, property: 'nightlyRate', op: 'lte', value: 150 } },
    { op: 'project_properties', args: { from: { ref: 'prev' }, properties: ['name', 'nightlyRate'] } },
  ],
});

const baseKernel = (policy: OakPolicy = {}, overrides: Partial<Parameters<typeof compileKernel>[0]> = {}): OakKernel => stayKernel({ policy, ...overrides });

const sigma = (overrides: Record<string, unknown> = {}) => ({
  u: 'S', a: 'tighten', delta: { op: 'setProperty', property: 'nightlyRate', field: 'required', value: true }, rho: 0.5,
  ...overrides,
});

const approved = (patch: OakPatch): OakApprovalRecord[] => [signApproval(patch, { actor: 'reviewer' })];

const patchFor = (kernel: OakKernel, changes: unknown[], options: { round?: number } = {}): OakPatch => proposePatch(
  kernel, changes, { round: options.round ?? 1 },
);

test('compileKernel freezes parts into a content-addressed kernel', () => {
  const kernel = stayKernel();
  assert.equal(kernel.contract, 'oak-kernel/1');
  assert.equal(kernel.frozen, true);
  assert.equal(kernel.generation, 0);
  assert.equal(kernel.parentRef, null);
  assert.equal(kernel.toolchain, 'node:oak/1');
  assert.equal(kernel.id.length, 64);
  assert.equal(verifyKernelDigest(kernel), kernel.id);
  assert.equal(kernel.policy.validate, true);
  assert.equal(kernel.policy.repair, true);
  assert.equal(kernel.policy.gate, true);
  assert.equal(kernel.policy.compose, true);
  assert.equal(kernel.policy.finalize, true);
  assert.equal(kernel.policy.minNights, 2);
  assert.equal(kernel.policy.maxRows, 3);
  assert.deepEqual(kernel.policy.queryPatches, []);
  assert.equal(kernel.policy.requireRelation, null);
  assert.equal((kernel.ows as { document: { name: string } }).document.name, 'oak-task');
  assert.equal(Object.isFrozen(kernel), true);
  assert.equal(kernel.evaluator.id, EVALUATOR.id);
  assert.deepEqual(kernel.evaluator, { id: EVALUATOR.id, digest: EVALUATOR.digest, rules: EVALUATOR.rules });
  const bare = compileKernel({ schema: STAY_SCHEMA, graph: staySnapshot(), evaluator: { id: 'bare', digest: 'd' } });
  assert.equal('rules' in bare.evaluator, false);

  const fromCatalog = compileKernel({
    schema: STAY_SCHEMA, graph: staySnapshot(), evaluator: { id: 'e', digest: 'd', rules: ['r'] },
    functions: (() => { const c = new FunctionCatalog(); c.register(CHEAP); return c; })(),
    policy: {
      validate: false, repair: false, gate: false, compose: false, finalize: false, minNights: 1, maxRows: 5,
      queryPatches: [{ property: 'name', slot: 'n' }], requireRelation: 'city',
    },
    toolchain: 'node:oak/2', generation: 2, parentRef: 'parent', ows: { custom: true },
  });
  assert.equal(fromCatalog.policy.validate, false);
  assert.equal(fromCatalog.policy.minNights, 1);
  assert.equal(fromCatalog.policy.maxRows, 5);
  assert.deepEqual(fromCatalog.policy.queryPatches, [{ property: 'name', slot: 'n' }]);
  assert.equal(fromCatalog.policy.requireRelation, 'city');
  assert.equal(fromCatalog.toolchain, 'node:oak/2');
  assert.equal(fromCatalog.generation, 2);
  assert.equal(fromCatalog.parentRef, 'parent');
  assert.deepEqual(fromCatalog.ows, { custom: true });
  assert.deepEqual(fromCatalog.evaluator, { id: 'e', digest: 'd', rules: ['r'] });
  assert.deepEqual(fromCatalog.functions.map((f) => f.name), ['cheap_stays']);

  const sorted = compileKernel({
    schema: STAY_SCHEMA, graph: staySnapshot(), evaluator: EVALUATOR,
    functions: [
      { ...CHEAP, name: 'zeta' }, { ...CHEAP, name: 'alpha' },
    ],
  });
  assert.deepEqual(sorted.functions.map((f) => f.name), ['alpha', 'zeta']);

  assert.throws(() => compileKernel({
    schema: { id: 'urn:bad', classes: [{ id: 'A', disjointWith: ['A'] }], properties: [] },
    graph: staySnapshot(), evaluator: EVALUATOR,
  }), isOakError(OAK_ERRORS.INCONSISTENT_ONTOLOGY));

  assert.throws(() => compileKernel({
    schema: STAY_SCHEMA, graph: null as unknown as ReturnType<typeof staySnapshot>, evaluator: EVALUATOR,
  }), isOakError(OAK_ERRORS.GRAPH_MISSING_FIELD));

  assert.throws(() => compileKernel({
    schema: STAY_SCHEMA, graph: {} as unknown as ReturnType<typeof staySnapshot>, evaluator: EVALUATOR,
  }), isOakError(OAK_ERRORS.GRAPH_MISSING_FIELD));

  // A dangling graph is caught unless the policy disables the gate.
  const looseGraph = buildGraphSnapshot({
    schema: STAY_SCHEMA,
    quarantine: false,
    records: [
      { __type: 'City', cityId: 'c1' },
      { __type: 'Host', hostId: 'h1' },
      { __type: 'Stay', id: 's1', city: 'c9', host: 'h1' },
    ],
  });
  assert.throws(() => compileKernel({
    schema: STAY_SCHEMA, graph: looseGraph, evaluator: EVALUATOR,
  }), isOakError(OAK_ERRORS.GRAPH_DANGLING));
  const gateOff = compileKernel({ schema: STAY_SCHEMA, graph: looseGraph, evaluator: EVALUATOR, policy: { gate: false } });
  assert.equal(gateOff.frozen, true);

  assert.throws(() => compileKernel({
    schema: STAY_SCHEMA, graph: staySnapshot(), evaluator: null as unknown as typeof EVALUATOR,
  }), isOakError(OAK_ERRORS.EVALUATOR_VERSION_MISMATCH));
  assert.throws(() => compileKernel({
    schema: STAY_SCHEMA, graph: staySnapshot(), evaluator: { id: 'x' } as unknown as typeof EVALUATOR,
  }), isOakError(OAK_ERRORS.EVALUATOR_VERSION_MISMATCH));
  assert.throws(() => compileKernel({
    schema: STAY_SCHEMA, graph: staySnapshot(), evaluator: { digest: 'd' } as unknown as typeof EVALUATOR,
  }), isOakError(OAK_ERRORS.EVALUATOR_VERSION_MISMATCH));
});

test('verifyKernelDigest and mutateKernel refuse tampering and writes', () => {
  const kernel = stayKernel();
  assert.equal(verifyKernelDigest(kernel), kernel.id);
  assert.throws(() => verifyKernelDigest({ ...kernel, id: 'f'.repeat(64) }), isOakError(OAK_ERRORS.KERNEL_DIGEST_MISMATCH));
  assert.throws(() => verifyKernelDigest(null as unknown as OakKernel), isOakError(OAK_ERRORS.KERNEL_DIGEST_MISMATCH));
  assert.throws(() => verifyKernelDigest({} as OakKernel), isOakError(OAK_ERRORS.KERNEL_DIGEST_MISMATCH));

  assert.throws(() => mutateKernel(kernel, (k) => k), isOakError(OAK_ERRORS.KERNEL_FROZEN));
  const unfrozen = { id: 'u', frozen: false } as unknown as OakKernel;
  assert.equal(mutateKernel(unfrozen, (k) => k.id), 'u');
  assert.equal(mutateKernel(null as unknown as OakKernel, () => 'ok'), 'ok');
});

test('parseSigma validates the structured feedback tuple', () => {
  const parsed = parseSigma({
    u: 'schema', a: 'add', delta: { op: 'addRestriction', restriction: { kind: 'minCount', value: 1 } },
    rho: 0, rationale: 'because',
  });
  assert.equal(parsed.u, 'S');
  assert.equal(parsed.a, 'add');
  assert.equal(parsed.rho, 0);
  assert.equal(parsed.rationale, 'because');
  assert.equal(Object.isFrozen(parsed), true);
  assert.match(parsed.digest, /^[0-9a-f]{64}$/);

  const aliases = parseSigma({ unit: 'function', action: 'inject', change: { op: 'x' }, score: 1 });
  assert.equal(aliases.u, 'F');
  assert.equal(aliases.a, 'inject');
  assert.equal('rationale' in aliases, false);
  assert.equal(parseSigma({ u: 'query', a: 'rename', d: { op: 'x' }, rho: 0.5 }).u, 'Q');

  assert.throws(() => parseSigma(null), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => parseSigma([]), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => parseSigma('x'), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => parseSigma({ u: 'Z', a: 'add', delta: { op: 'x' }, rho: 0.5 }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => parseSigma({ a: 'add', delta: { op: 'x' }, rho: 0.5 }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => parseSigma({ u: 'S', a: 'destroy', delta: { op: 'x' }, rho: 0.5 }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => parseSigma({ u: 'S', a: 'add', delta: null, rho: 0.5 }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => parseSigma({ u: 'S', a: 'add', delta: [], rho: 0.5 }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => parseSigma({ u: 'S', a: 'add', delta: { noOp: true }, rho: 0.5 }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => parseSigma({ u: 'S', a: 'add', delta: { op: 'x', code: 'eval("1")' }, rho: 0.5 }),
    isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));
  assert.throws(() => parseSigma({ u: 'S', a: 'add', delta: { op: 'x' }, rho: -0.1 }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => parseSigma({ u: 'S', a: 'add', delta: { op: 'x' }, rho: 1.1 }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => parseSigma({ u: 'S', a: 'add', delta: { op: 'x' }, rho: Number.NaN }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => parseSigma({ u: 'S', a: 'add', delta: { op: 'x' } }), isOakError(OAK_ERRORS.QUERY_INVALID));
});

test('proposePatch validates rounds and samples, and signApproval signs the bytes', () => {
  const kernel = stayKernel();
  const patch = proposePatch(kernel, [sigma()], { round: 1, sampleKeys: ['b', 'a', 'b'], judge: 'llm' });
  assert.equal(patch.baseKernelId, kernel.id);
  assert.equal(patch.baseGeneration, 0);
  assert.equal(patch.nextGeneration, 1);
  assert.equal(patch.round, 1);
  assert.equal(patch.sampleFraction, OAK_SAMPLE_FRACTION);
  assert.deepEqual(patch.sampled, ['a', 'b']);
  assert.equal(patch.provenance.judge, 'llm');
  assert.equal(patch.provenance.rounds, 1);
  assert.equal(patch.approved, false);
  assert.equal(patch.changes.length, 1);
  assert.equal(Object.isFrozen(patch), true);
  assert.equal(patch.patchId, digestOf({
    baseKernelId: patch.baseKernelId, baseGeneration: 0, nextGeneration: 1, round: 1,
    sampleFraction: patch.sampleFraction, sampled: ['a', 'b'],
    changes: [{ unit: 'S', action: 'tighten', delta: { op: 'setProperty', property: 'nightlyRate', field: 'required', value: true }, rho: 0.5 }],
    provenance: { judge: 'llm', rounds: 1 },
  }));

  const fromParsed = proposePatch(kernel, [parseSigma(sigma())], { round: 2 });
  assert.equal(fromParsed.provenance.judge, 'judge:deterministic');
  assert.deepEqual(fromParsed.sampled, []);

  assert.throws(() => proposePatch({ ...kernel, id: '0'.repeat(64) }, [sigma()], { round: 1 }),
    isOakError(OAK_ERRORS.KERNEL_DIGEST_MISMATCH));
  assert.throws(() => proposePatch(kernel, [sigma()], { round: 0 }), isOakError(OAK_ERRORS.GENERATION_CAP));
  assert.throws(() => proposePatch(kernel, [sigma()], { round: OAK_MAX_ROUNDS + 1 }), isOakError(OAK_ERRORS.GENERATION_CAP));
  assert.throws(() => proposePatch(kernel, [sigma()], { round: 1.5 }), isOakError(OAK_ERRORS.GENERATION_CAP));
  assert.throws(() => proposePatch(kernel, [], { round: 1 }), isOakError(OAK_ERRORS.QUERY_INVALID));
  assert.throws(() => proposePatch(kernel, null as unknown as unknown[], { round: 1 }), isOakError(OAK_ERRORS.QUERY_INVALID));

  const approval = signApproval(patch, { actor: 'rev' });
  assert.equal(approval.decision, 'approve');
  assert.equal(approval.at, null);
  assert.equal(approval.signature, sha256Hex(canonicalJson([patch.patchId, 'rev', null, 'approve'])));
  const custom = signApproval(patch, { actor: 'rev', at: 7, decision: 'reject' });
  assert.equal(custom.at, 7);
  assert.equal(custom.decision, 'reject');
  assert.equal(custom.signature, sha256Hex(canonicalJson([patch.patchId, 'rev', 7, 'reject'])));
  assert.throws(() => signApproval(patch, { actor: '' }), isOakError(OAK_ERRORS.PATCH_NOT_SIGNED));
  assert.throws(() => signApproval(patch, { actor: 5 as unknown as string }), isOakError(OAK_ERRORS.PATCH_NOT_SIGNED));
});

test('applyPatch enforces base, signature, schema, trial and anchor gates', () => {
  const kernel = stayKernel();
  const patch = patchFor(kernel, [sigma()]);
  const result = applyPatch({ kernel, patch, approvals: approved(patch), lineage: new KernelLineage() });
  assert.equal(result.kernel.generation, 1);
  assert.equal(result.kernel.parentRef, kernel.id);
  assert.notEqual(result.kernel.id, kernel.id);
  assert.equal(verifyKernelDigest(result.kernel), result.kernel.id);
  assert.equal(result.record.from, kernel.id);
  assert.equal(result.record.to, result.kernel.id);
  assert.equal(result.record.generation, 1);
  assert.equal(result.record.approvedBy, 'reviewer');
  assert.equal(result.record.appliedBy, 'compiler');
  assert.equal(result.record.applied.length, 1);
  assert.equal(Object.isFrozen(result.record), true);

  const withActor = applyPatch({ kernel, patch, approvals: approved(patch), actor: 'op' });
  assert.equal(withActor.record.appliedBy, 'op');

  // Base mismatch, generation cap.
  assert.throws(() => applyPatch({ kernel: { ...kernel, id: '0'.repeat(64) }, patch, approvals: approved(patch) }),
    isOakError(OAK_ERRORS.KERNEL_DIGEST_MISMATCH));
  assert.throws(() => applyPatch({
    kernel, patch: { ...patch, baseKernelId: 'other' }, approvals: approved(patch),
  }), isOakError(OAK_ERRORS.KERNEL_DIGEST_MISMATCH));
  assert.throws(() => applyPatch({
    kernel, patch: { ...patch, nextGeneration: OAK_MAX_ROUNDS + 2 }, approvals: approved(patch),
  }), isOakError(OAK_ERRORS.GENERATION_CAP));

  // Approval gate.
  assert.throws(() => applyPatch({ kernel, patch }), isOakError(OAK_ERRORS.PATCH_NOT_SIGNED));
  assert.throws(() => applyPatch({
    kernel, patch, approvals: [signApproval(patch, { actor: 'rev', decision: 'reject' })],
  }), isOakError(OAK_ERRORS.PATCH_NOT_SIGNED));
  assert.throws(() => applyPatch({
    kernel, patch, approvals: [{ ...signApproval(patch, { actor: 'rev' }), patchId: 'other' }],
  }), isOakError(OAK_ERRORS.PATCH_NOT_SIGNED));
  assert.throws(() => applyPatch({
    kernel, patch, approvals: [{ ...signApproval(patch, { actor: 'rev' }), signature: 'bad' }],
  }), isOakError(OAK_ERRORS.PATCH_NOT_SIGNED));
  assert.throws(() => applyPatch({
    kernel, patch, approvals: [null as unknown as OakApprovalRecord],
  }), isOakError(OAK_ERRORS.PATCH_NOT_SIGNED));

  // Schema patch ops and refusals.
  const restriction = patchFor(kernel, [{
    u: 'S', a: 'add', delta: { op: 'addRestriction', restriction: { kind: 'minCount', onClass: 'Stay', onProperty: 'name', value: 1 } }, rho: 1,
  }]);
  const restricted = applyPatch({ kernel, patch: restriction, approvals: approved(restriction) });
  assert.equal(restricted.kernel.schema.restrictions?.length, 1);

  const badProp = patchFor(kernel, [sigma({ delta: { op: 'setProperty', property: 'ghost', field: 'required', value: true } })]);
  assert.throws(() => applyPatch({ kernel, patch: badProp, approvals: approved(badProp) }), isOakError(OAK_ERRORS.UNKNOWN_PROPERTY));

  const badSchemaOp = patchFor(kernel, [sigma({ delta: { op: 'dropClass', property: 'Stay' } })]);
  assert.throws(() => applyPatch({ kernel, patch: badSchemaOp, approvals: approved(badSchemaOp) }), isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));

  const inconsistent = patchFor(kernel, [{
    u: 'S', a: 'tighten', delta: { op: 'setProperty', property: 'nightlyRate', field: 'maxCount', value: 0 }, rho: 0.5,
  }]);
  assert.throws(() => applyPatch({ kernel, patch: inconsistent, approvals: approved(inconsistent) }),
    isOakError(OAK_ERRORS.INCONSISTENT_ONTOLOGY));

  // Function patch ops.
  const addSpec = {
    name: 'cheap_two', accepts: 'Any', returns: 'RowSet',
    steps: [
      { op: 'lookup_entities', args: { type: 'Stay' } },
      { op: 'filter_numeric', args: { from: { ref: 'prev' }, property: 'nightlyRate', op: 'lte', value: 400 } },
      { op: 'project_properties', args: { from: { ref: 'prev' }, properties: ['name'] } },
    ],
  };
  const addFunction = patchFor(kernel, [{ u: 'F', a: 'add', delta: { op: 'addFunction', spec: addSpec }, rho: 0.8 }]);
  const withFunction = applyPatch({ kernel, patch: addFunction, approvals: approved(addFunction) });
  assert.deepEqual(withFunction.kernel.functions.map((f) => f.name), ['cheap_two']);

  const duplicateFunction = patchFor(withFunction.kernel, [{ u: 'function', a: 'add', delta: { op: 'addFunction', spec: addSpec }, rho: 0.8 }]);
  assert.throws(() => applyPatch({ kernel: withFunction.kernel, patch: duplicateFunction, approvals: approved(duplicateFunction) }),
    isOakError(OAK_ERRORS.FUNCTION_DUPLICATE));

  const baseWithFunctions = baseKernel({}, { functions: [CHEAP] });
  const replaceFunction = patchFor(baseWithFunctions, [{
    u: 'F', a: 'relax', delta: { op: 'replaceFunction', spec: { ...addSpec, name: 'cheap_stays' } }, rho: 0.7,
  }]);
  const replaced = applyPatch({ kernel: baseWithFunctions, patch: replaceFunction, approvals: approved(replaceFunction) });
  assert.equal(replaced.kernel.functions[0]!.digest, composeFunction({ ...addSpec, name: 'cheap_stays' } as Parameters<typeof composeFunction>[0]).digest);

  const replaceUnknown = patchFor(kernel, [{ u: 'F', a: 'relax', delta: { op: 'replaceFunction', spec: addSpec }, rho: 0.7 }]);
  assert.throws(() => applyPatch({ kernel, patch: replaceUnknown, approvals: approved(replaceUnknown) }),
    isOakError(OAK_ERRORS.FUNCTION_UNKNOWN));

  const badFunctionOp = patchFor(kernel, [{ u: 'F', a: 'add', delta: { op: 'deleteFunction' }, rho: 0.7 }]);
  assert.throws(() => applyPatch({ kernel, patch: badFunctionOp, approvals: approved(badFunctionOp) }),
    isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));

  // Query patch op and unknown unit.
  const queryPatch = patchFor(kernel, [{ u: 'Q', a: 'inject', delta: { op: 'injectSlotFilter', property: 'name', slot: 'wanted' }, rho: 0.3 }]);
  const injected = applyPatch({ kernel, patch: queryPatch, approvals: approved(queryPatch) });
  assert.deepEqual(injected.kernel.policy.queryPatches, [{ property: 'name', slot: 'wanted' }]);
  const badQueryOp = patchFor(kernel, [{ u: 'Q', a: 'inject', delta: { op: 'dropFilter' }, rho: 0.3 }]);
  assert.throws(() => applyPatch({ kernel, patch: badQueryOp, approvals: approved(badQueryOp) }),
    isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));
  const badUnit = patchFor(kernel, [{ u: 'S', a: 'add', delta: { op: 'anything', unit: 'X' }, rho: 0.3 }]);
  assert.throws(() => applyPatch({ kernel, patch: badUnit, approvals: approved(badUnit) }),
    isOakError(OAK_ERRORS.DSL_FORBIDDEN_NODE));

  // Trial runs only for newly changed functions.
  const trial = { sample: { snapshot: staySnapshot(), schema: STAY_SCHEMA }, full: { snapshot: staySnapshot(), schema: STAY_SCHEMA } };
  const trialed = applyPatch({ kernel, patch: addFunction, approvals: approved(addFunction), trial });
  assert.deepEqual(trialed.kernel.functions.map((f) => f.name), ['cheap_two']);
  const unchangedTrial = applyPatch({ kernel: baseWithFunctions, patch: patchFor(baseWithFunctions, [sigma()]), approvals: approved(patchFor(baseWithFunctions, [sigma()])), trial });
  assert.equal(unchangedTrial.record.generation, 1);

  // Anchor regression gate.
  const anchorQuery: OakQuery = stayQuery({
    select: ['name', 'nightlyRate'],
    filters: [{ kind: 'numeric', property: 'nightlyRate', op: 'lte', value: 150 }],
  });
  const anchorPatch = patchFor(kernel, [sigma({ delta: { op: 'setProperty', property: 'amenities', field: 'maxCount', value: 5 } })]);
  const anchorOk = applyPatch({
    kernel, patch: anchorPatch, approvals: approved(anchorPatch),
    anchor: { query: anchorQuery, slots: { nights: 1, k: 1 }, expected: ['s2'] },
  });
  assert.equal(anchorOk.kernel.generation, 1);
  assert.throws(() => applyPatch({
    kernel, patch: anchorPatch, approvals: approved(anchorPatch),
    anchor: { query: anchorQuery, slots: { nights: 1, k: 1 }, expected: ['s1'] },
  }), isOakError(OAK_ERRORS.TRIAL_FAILED));
});

test('KernelLineage adopts, records and addresses generations as evidence', () => {
  const lineage = new KernelLineage();
  assert.equal(lineage.id, 'oak-lineage');
  const custom = new KernelLineage({ id: 'line-1' });
  assert.equal(custom.id, 'line-1');

  const k0 = stayKernel();
  const k1 = applyPatch({
    kernel: k0, patch: patchFor(k0, [sigma()]), approvals: approved(patchFor(k0, [sigma()])), lineage,
  }).kernel;
  assert.equal(lineage.adopt(k0), k0);
  assert.equal(lineage.adopt(k1), k1);
  assert.equal(lineage.get(k0.id), k0);
  assert.equal(lineage.get(k1.id), k1);
  assert.deepEqual(lineage.generations().map((k) => k.generation), [0, 1]);
  assert.equal(lineage.replannedCount(), 1);

  const record = { from: 'a', to: 'b', generation: 1, patchId: 'p', approvedBy: 'x', appliedBy: 'y', applied: [] };
  assert.equal(lineage.record(record), record);
  assert.equal(lineage.replannedCount(), 2);
  assert.equal(Object.isFrozen(lineage.replans[1]), true);

  assert.throws(() => lineage.get('missing'), isOakError(OAK_ERRORS.KERNEL_DIGEST_MISMATCH));
  assert.throws(() => lineage.adopt({ ...k0, id: 'bad' }), isOakError(OAK_ERRORS.KERNEL_DIGEST_MISMATCH));
});

test('planQuery compiles joins and filters into a linear operator plan', () => {
  const kernel = stayKernel();
  const plan = planQuery(kernel, stayQuery({
    target: 'Stay',
    select: ['name', 'city'],
    related: [
      { target: 'City', property: 'city', filters: [{ kind: 'eq', property: 'cityName', value: 'Shanghai' }] },
      { target: 'Host', property: 'host' },
    ],
    filters: [
      { kind: 'eq', property: 'name', value: 'Loft' },
      { kind: 'neq', property: 'name', value: 'Flat' },
      { kind: 'inSet', property: 'amenities', value: ['wifi'] },
      { kind: 'numeric', property: 'nightlyRate', value: 100 },
      { kind: 'numeric', property: 'rating', op: 'gte', value: 4 },
      { kind: 'mystery', property: 'name', value: 'x' },
    ],
  }));
  assert.equal(plan.skippedPredicates, 0);
  assert.equal(plan.joined, 2);
  assert.equal(plan.spec.name, 'oak_query_plan');
  assert.equal(plan.spec.accepts, 'Any');
  assert.equal(plan.spec.returns, 'RowSet');
  assert.deepEqual(plan.spec.steps.map((s) => s.op), [
    'lookup_entities', 'lookup_entities', 'filter_relation_connected', 'lookup_entities', 'filter_relation_connected',
    'filter_property_categorical', 'filter_property_categorical', 'filter_set_overlap', 'filter_numeric', 'filter_numeric',
    'project_properties',
  ]);

  const defaulted = planQuery(kernel, { target: 'Stay' });
  assert.equal(defaulted.joined, 0);
  const projection = defaulted.spec.steps[defaulted.spec.steps.length - 1]!;
  assert.deepEqual(projection.args.properties, ['id', 'name', 'nightlyRate', 'rating', 'minNights', 'amenities']);

  const noCompose = baseKernel({ compose: false });
  const skipped = planQuery(noCompose, stayQuery({
    related: [{ target: 'City', property: 'city' }],
    filters: [],
  }));
  assert.equal(skipped.joined, 0);
  assert.equal(skipped.spec.steps.some((s) => s.op === 'filter_relation_connected'), false);

  const unknownTarget = planQuery(kernel, { target: 'Ghost' });
  assert.equal(unknownTarget.spec.returns, 'RowSet');
});

test('effectiveQuery injects slot filters once per property', () => {
  const kernel = baseKernel({ queryPatches: [{ property: 'name', slot: 'wanted' }, { property: 'rating', slot: 'minRating' }] });
  const query: OakQuery = { target: 'Stay', params: { wanted: 'Loft' }, filters: [{ kind: 'eq', property: 'rating', value: 5 }] };
  const injected = effectiveQuery(kernel, query);
  assert.deepEqual(injected.query.filters, [
    { kind: 'eq', property: 'rating', value: 5 },
    { property: 'name', kind: 'eq', value: 'Loft' },
  ]);
  assert.deepEqual(injected.changes, [
    { path: '$.filters', why: 'slot-filter', property: 'name', from: { slot: 'wanted' }, to: 'Loft' },
  ]);
  const untouched = effectiveQuery(kernel, { target: 'Stay' });
  assert.deepEqual(untouched.changes, []);
  assert.equal(untouched.query.filters, undefined);
});

test('finalizeResult clamps, dedupes, filters and ranks deterministically', () => {
  const kernel = baseKernel();
  const query = stayQuery({ select: ['name', 'nightlyRate'] });
  const rows = [
    { __key: 'Stay:s3', id: 's3', name: 'Villa', nightlyRate: 300, minNights: 3 },
    { __key: 'Stay:s1', id: 's1', name: 'Loft', nightlyRate: 120, minNights: 2 },
    { __key: 'Stay:s1', id: 's1', name: 'Loft', nightlyRate: 120, minNights: 2 },
    { __key: 'Stay:s2', id: 's2', name: 'Flat', nightlyRate: 80, minNights: 1 },
    { __key: 'Stay:bad', id: 'bad', name: '', nightlyRate: 50 },
    { __key: 'Stay:nan', id: 'nan', name: 'NaN', nightlyRate: 'nope' },
  ];
  const out = finalizeResult(kernel, query, rows, { nights: 1, k: 1 });
  assert.deepEqual(out.rows.map((r) => r.__key), ['Stay:s2']);
  assert.equal(out.rows[0]!.cost, 160);
  assert.equal(out.rows[0]!.nights, 2);
  assert.equal(out.abstained, false);
  assert.ok(out.changes.some((c) => c.why === 'min-nights-clamp'));
  assert.ok(out.changes.some((c) => c.why === 'dedupe'));
  assert.ok(out.changes.some((c) => c.why === 'drop-missing-field'));
  assert.ok(out.changes.some((c) => c.why === 'drop-non-numeric'));
  assert.ok(out.changes.some((c) => c.why === 'top-k'));
  assert.equal(out.issues.length, 2);
  assert.equal(out.issues[0]!.code, OAK_ERRORS.GRAPH_MISSING_FIELD);
  assert.equal(out.issues[1]!.code, OAK_ERRORS.QUERY_INVALID);

  const stayMin = finalizeResult(kernel, query, [
    { __key: 'Stay:s3', id: 's3', name: 'Villa', nightlyRate: 300, minNights: 5 },
  ], { nights: 1 });
  assert.equal(stayMin.rows.length, 0);
  assert.equal(stayMin.abstained, true);
  assert.ok(stayMin.changes.some((c) => c.why === 'policy-min-stay'));

  const budget = finalizeResult(kernel, query, [
    { __key: 'Stay:s1', id: 's1', name: 'Loft', nightlyRate: 120, minNights: 1 },
    { __key: 'Stay:s2', id: 's2', name: 'Flat', nightlyRate: 80, minNights: 1 },
  ], { nights: 1, budget: 200 });
  assert.deepEqual(budget.rows.map((r) => r.__key), ['Stay:s2']);
  assert.ok(budget.changes.some((c) => c.why === 'budget-downgrade'));

  const nonFinite = finalizeResult(kernel, query, [
    { __key: 'Stay:s1', id: 's1', name: 'Loft', nightlyRate: 120, minNights: 1 },
  ], { nights: 'many' });
  assert.equal(nonFinite.rows[0]!.nights, 2);
  assert.equal(nonFinite.changes.some((c) => c.why === 'min-nights-clamp'), false);

  const tie = finalizeResult(kernel, query, [
    { __key: 'Stay:b', id: 'b', name: 'B', nightlyRate: 100, minNights: 1 },
    { __key: 'Stay:a', id: 'a', name: 'A', nightlyRate: 100, minNights: 1 },
  ], { nights: 1 });
  assert.deepEqual(tie.rows.map((r) => r.__key), ['Stay:a', 'Stay:b']);

  const noSelect = finalizeResult(kernel, { target: 'Stay' }, [
    { __key: 'Stay:a', id: 'a', nightlyRate: 100 },
  ], { nights: 1, k: 1 });
  assert.equal(noSelect.rows.length, 1);

  const fallbackRows = finalizeResult(kernel, query, Array.from({ length: 5 }, (_, i) => ({
    __key: `Stay:${i}`, id: String(i), name: 'X', nightlyRate: 100 + i, minNights: 1,
  })), { nights: 1, k: 2.5 });
  assert.equal(fallbackRows.rows.length, 3);

  const defaultMin = finalizeResult(kernel, query, [
    { __key: 'Stay:a', id: 'a', name: 'A', nightlyRate: 100 },
  ], {});
  assert.equal(defaultMin.rows[0]!.nights, 2);
});

test('naiveSelect is the un-finalised ablation selector', () => {
  const rows = [
    { __key: 'Stay:b', id: 'b', nightlyRate: 100 },
    { __key: 'Stay:a', id: 'a', nightlyRate: 100 },
    { __key: 'Stay:c', id: 'c', nightlyRate: 80 },
  ];
  const selected = naiveSelect(rows, { nights: 2 });
  assert.deepEqual(selected.rows.map((r) => r.__key), ['Stay:c', 'Stay:a', 'Stay:b']);
  assert.equal(selected.rows[0]!.cost, 160);
  assert.deepEqual(selected.issues, []);
  assert.deepEqual(selected.changes, []);
  assert.equal(selected.abstained, false);

  const limited = naiveSelect(rows, { nights: 1, k: 1 });
  assert.equal(limited.rows.length, 1);
  const empty = naiveSelect([], {});
  assert.equal(empty.abstained, true);
  const defaulted = naiveSelect([{ __key: 'Stay:a', id: 'a', nightlyRate: 50 }]);
  assert.equal(defaulted.rows[0]!.nights, 1);
});

test('executeKernel returns structured verdicts for success, refusal and gate failures', () => {
  const kernel = stayKernel();
  const verdict = executeKernel(kernel, stayQuery({
    filters: [{ kind: 'numeric', property: 'nightlyRate', op: 'lte', value: 150 }],
  }), { slots: { nights: 1, k: 1 } });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.refused, false);
  assert.equal(verdict.kernelId, kernel.id);
  assert.equal(verdict.generation, 0);
  assert.equal(verdict.contract, 'oak-kernel/1');
  assert.deepEqual(verdict.ids, ['s2']);
  assert.equal(verdict.rows[0]!.cost, 160);
  assert.ok(verdict.trace.length > 0);
  assert.equal(verdict.skippedPredicates, 0);
  assert.deepEqual(verdict.repairs, []);
  assert.equal(verdict.abstained, false);

  assert.throws(() => executeKernel({ ...kernel, frozen: false } as OakKernel, stayQuery()),
    isOakError(OAK_ERRORS.KERNEL_FROZEN));
  assert.throws(() => executeKernel({ ...kernel, id: '0'.repeat(64) }, stayQuery()),
    isOakError(OAK_ERRORS.KERNEL_DIGEST_MISMATCH));

  // A validation failure with repair enabled is repaired and reported.
  const repaired = executeKernel(kernel, stayQuery({ select: ['name', 'price'] }), { slots: { nights: 1 } });
  assert.equal(repaired.ok, true);
  assert.ok(repaired.repairs.some((r) => r.why === 'alias'));

  // Without repair, the refusal is a structured verdict, not a throw.
  const noRepair = baseKernel({ repair: false });
  const refused = executeKernel(noRepair, stayQuery({ select: ['name', 'ghost'] }));
  assert.equal(refused.ok, false);
  assert.equal(refused.refused, true);
  assert.equal(refused.code, OAK_ERRORS.UNKNOWN_PROPERTY);
  assert.equal(refused.rows.length, 0);
  assert.deepEqual(refused.trace, []);

  // A diagnostic outside the repair set remains a refusal even with repair on.
  const unrepairable = executeKernel(kernel, { target: 'Ghost' });
  assert.equal(unrepairable.ok, false);
  assert.equal(unrepairable.refused, true);
  assert.equal(unrepairable.code, OAK_ERRORS.UNKNOWN_CLASS);

  // Validation can be disabled entirely.
  const noValidate = baseKernel({ validate: false });
  const skipped = executeKernel(noValidate, stayQuery({ select: ['name', 'price'] }), { slots: { nights: 1 } });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.refused, true);
  assert.equal(skipped.code, OAK_ERRORS.UNKNOWN_PROPERTY);

  // Query patches are applied before planning.
  const patched = baseKernel({ queryPatches: [{ property: 'name', slot: 'wanted' }] });
  const withSlot = executeKernel(patched, stayQuery({
    params: { wanted: 'Loft' }, select: ['name', 'nightlyRate'], filters: [],
  }), { slots: { nights: 1 } });
  assert.deepEqual(withSlot.ids, ['s1']);
  assert.ok(withSlot.repairs.some((r) => r.why === 'slot-filter'));

  // Gate failure: result rows violate the policy relation requirement.
  const strict = baseKernel({ requireRelation: 'house' });
  const gated = executeKernel(strict, stayQuery({ select: ['name', 'nightlyRate'], filters: [] }));
  assert.equal(gated.ok, false);
  assert.equal(gated.refused, true);
  assert.equal(gated.code, OAK_ERRORS.GRAPH_DISCONNECTED);
  assert.ok(gated.trace.length > 0);
  assert.deepEqual(gated.diagnostics.map((d) => d.instancePath), ['$[0].house', '$[1].house', '$[2].house']);
  assert.ok(gated.diagnostics.every((d) => d.code === OAK_ERRORS.GRAPH_DISCONNECTED));

  // Gate disabled leaves no gate diagnostics.
  const gateOff = baseKernel({ gate: false });
  const ungated = executeKernel(gateOff, stayQuery({ select: ['name', 'nightlyRate'], filters: [] }));
  assert.equal(ungated.ok, true);
  assert.deepEqual(ungated.diagnostics, []);

  // Finaliser switches: explicit false uses the naive selector, null uses policy.
  const naive = executeKernel(kernel, stayQuery({ filters: [] }), { slots: { nights: 1 }, applyFinalizer: false });
  assert.equal(naive.finalizer?.changes.length, 0);
  assert.equal(naive.rows.length, 3);
  const naivePolicy = baseKernel({ finalize: false });
  const policyNaive = executeKernel(naivePolicy, stayQuery({ filters: [] }), { slots: { nights: 1 } });
  assert.equal(policyNaive.finalizer?.changes.length, 0);
  const explicitFinalizer = executeKernel(naivePolicy, stayQuery({ filters: [] }), { slots: { nights: 1 }, applyFinalizer: true });
  assert.ok((explicitFinalizer.finalizer?.changes.length ?? 0) > 0);

  // An empty result is an abstention, not a refusal.
  const abstained = executeKernel(kernel, stayQuery({ filters: [] }), { slots: { nights: 1, k: 0 } });
  assert.equal(abstained.ok, true);
  assert.equal(abstained.abstained, true);
  assert.equal(abstained.rows.length, 0);
  assert.equal(abstained.finalizer?.abstained, true);

  // Gate disabled but validate disabled: a malformed query still flows through
  // the operator layer and yields an empty row set.
  const blind = baseKernel({ validate: false, gate: false });
  const blindRun = executeKernel(blind, { target: 'Stay', select: ['ghost'] }, { slots: { nights: 1 } });
  assert.equal(blindRun.ok, false);
  assert.equal(blindRun.refused, true);
  assert.equal(blindRun.code, OAK_ERRORS.UNKNOWN_PROPERTY);
});

test('kernelFromCorpus compiles a schema, records and functions in one call', () => {
  const kernel = kernelFromCorpus({
    schema: STAY_SCHEMA,
    records: [...STAY_RECORDS, { __type: 'Stay', id: 's4', city: 'c1', host: 'h2', nightlyRate: 90, minNights: 2 }],
    functions: [CHEAP],
    policy: { minNights: 1 },
    evaluator: EVALUATOR,
    deriveRules: [{ from: 'Stay', property: 'minNights', relation: 'sameMinNights' }],
    chunkSize: 2,
    toolchain: 'node:oak/test',
  });
  assert.equal(kernel.toolchain, 'node:oak/test');
  assert.deepEqual(kernel.functions.map((f) => f.name), ['cheap_stays']);
  assert.equal(kernel.graph.stats.chunks, 4);
  assert.ok(kernel.graph.edges.some((e) => e.derived));
  assert.equal(kernel.policy.minNights, 1);

  const minimal = kernelFromCorpus({
    schema: STAY_SCHEMA, records: STAY_RECORDS, evaluator: EVALUATOR,
  });
  assert.equal(minimal.toolchain, 'node:oak/1');
  assert.deepEqual(minimal.functions, []);
  assert.equal(minimal.graph.stats.entities, 7);
  assert.equal(minimal.graph.stats.records, STAY_RECORDS.length);
  assert.equal(minimal.graph.stats.chunks, 2);
  assert.equal(minimal.graph.stats.quarantined, 0);
});

test('the evaluator digest and schema digest feed the kernel id', () => {
  const a = stayKernel();
  const custom = createEvaluator({ id: 'oak-evaluator/other@9' });
  const b = compileKernel({ schema: STAY_SCHEMA, graph: staySnapshot(), evaluator: custom });
  assert.notEqual(a.id, b.id);
  const changedSchema: OakSchema = { ...STAY_SCHEMA, restrictions: [{ kind: 'minCount', onClass: 'Stay', onProperty: 'name', value: 1 }] };
  const c = compileKernel({ schema: changedSchema, graph: staySnapshot(), evaluator: EVALUATOR });
  assert.notEqual(a.id, c.id);
  assert.equal(digestOf(a.schema), digestOf(STAY_SCHEMA));
  assert.equal(SIMPLE_FUNCTION.digest, 'placeholder');
  assert.equal(Object.keys(STAY_SCHEMA).includes('id'), true);
  assert.equal(XSD.length > 0, true);
});
