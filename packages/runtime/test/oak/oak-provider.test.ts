import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OAK_ERRORS, OakError, OAK_PROVIDER_CONTRACT, assertOakProvider, kernelView, signApproval, composeFunction, verifyBundle, verifyTrail,
} from '../../dist/oak/index.js';
import type {
  OakKernelProvider, OakFunctionSpec, OakQuery, OakCompileRequest,
} from '../../dist/oak/index.js';
import { STAY_SCHEMA, STAY_RECORDS, EVALUATOR, staySnapshot, stayQuery } from './fixtures.ts';
import { createOakProvider } from './fixtures/provider.ts';
import { stayKernel } from './fixtures.ts';

const isOakError = (code: string) => (caught: unknown): boolean => caught instanceof OakError && caught.code === code;

const COMPILE_REQUEST: OakCompileRequest = {
  schema: STAY_SCHEMA,
  records: [...STAY_RECORDS, { __type: 'Stay', id: 's4', name: 'Yurt', city: 'c1', host: 'h2', nightlyRate: 90, minNights: 2 }],
  deriveRules: [{ from: 'Stay', property: 'minNights', relation: 'sameMinNights' }],
};

const CHEAP: OakFunctionSpec = composeFunction({
  name: 'cheap_stays', accepts: 'Any', returns: 'RowSet',
  steps: [
    { op: 'lookup_entities', args: { type: 'Stay' } },
    { op: 'filter_numeric', args: { from: { ref: 'prev' }, property: 'nightlyRate', op: 'lte', value: 150 } },
    { op: 'project_properties', args: { from: { ref: 'prev' }, properties: ['name', 'nightlyRate'] } },
  ],
});

test('assertOakProvider validates the transport-free contract', () => {
  const provider = createOakProvider();
  assert.equal(assertOakProvider(provider), provider);
  assert.equal(provider.contract, OAK_PROVIDER_CONTRACT);
  assert.equal(provider.name, 'builtin');
  for (const bad of [null, undefined, 5, 'x', true, []]) {
    assert.throws(() => assertOakProvider(bad), isOakError(OAK_ERRORS.PROVIDER_CONTRACT));
  }
  assert.throws(() => assertOakProvider({ contract: 'wrong' }), isOakError(OAK_ERRORS.PROVIDER_CONTRACT));
  const withoutCompile = { ...provider, compile: undefined };
  assert.throws(() => assertOakProvider(withoutCompile), isOakError(OAK_ERRORS.PROVIDER_CONTRACT));
  const withoutRead = { ...provider, readModel: 'nope' };
  assert.throws(() => assertOakProvider(withoutRead), isOakError(OAK_ERRORS.PROVIDER_CONTRACT));
  const missing = {
    contract: OAK_PROVIDER_CONTRACT,
    compile: () => 1, get: () => null, query: () => 1, proposePatch: () => 1, patch: () => null,
    approve: () => 1, lineage: () => 1, auditHead: () => 1, bundle: () => 1,
  };
  assert.throws(() => assertOakProvider(missing), isOakError(OAK_ERRORS.PROVIDER_CONTRACT));
});

test('kernelView exposes the frozen definition without the scoring function', () => {
  const provider = createOakProvider();
  const summary = provider.compile({
    ...COMPILE_REQUEST,
    functions: [CHEAP],
    policy: { minNights: 1, maxRows: 4 },
    toolchain: 'node:oak/test',
    generation: 1,
    parentRef: null,
    chunkSize: 2,
    ows: { custom: true },
  });
  assert.equal(summary.generation, 1);
  assert.equal(summary.frozen, true);
  assert.equal(summary.schemaDigest.length, 64);
  assert.equal(summary.graphFingerprint.length, 64);
  const view = provider.get(summary.kernelId);
  assert.ok(view);
  assert.equal(view!.kernelId, summary.kernelId);
  assert.equal(view!.contract, 'oak-kernel/1');
  assert.equal(view!.generation, 1);
  assert.equal(view!.parentRef, null);
  assert.equal(view!.frozen, true);
  assert.equal(view!.schema.id, STAY_SCHEMA.id);
  assert.equal(view!.schemaDigest, summary.schemaDigest);
  assert.equal(view!.graphFingerprint, summary.graphFingerprint);
  assert.equal(view!.graph.stats.entities, 8);
  assert.deepEqual(view!.functions, [{
    name: 'cheap_stays', digest: CHEAP.digest, accepts: 'Any', returns: 'RowSet',
  }]);
  assert.equal(view!.policy.minNights, 1);
  assert.equal(view!.policy.maxRows, 4);
  assert.deepEqual(view!.evaluator, { id: EVALUATOR.id, digest: EVALUATOR.digest, rules: EVALUATOR.rules });
  assert.equal(view!.toolchain, 'node:oak/test');
  assert.deepEqual(view!.ows, { custom: true });
  assert.equal(provider.get('missing'), null);
  assert.equal(Object.isFrozen(view), true);

  const plain = provider.compile({ schema: STAY_SCHEMA, records: STAY_RECORDS });
  const plainView = provider.get(plain.kernelId)!;
  assert.equal(plainView.toolchain, 'node:oak/1');
  assert.equal(plainView.generation, 0);
  assert.equal(plainView.parentRef, null);
  assert.equal((plainView.ows as { document: { name: string } }).document.name, 'oak-task');
  assert.equal(Object.keys(plainView.evaluator).includes('rules'), true);
  const realView = kernelView(stayKernel());
  assert.equal(realView.contract, 'oak-kernel/1');
  assert.equal(realView.generation, 0);
  assert.equal(realView.frozen, true);
  assert.equal(realView.schemaDigest.length, 64);
  assert.equal(realView.graph.stats.entities, 7);
});

test('the built-in provider compiles, queries, patches and audits through one seam', () => {
  const provider = createOakProvider({ lineageId: 'line-1', writer: 'oak-test' });
  const compiled = provider.compile({ ...COMPILE_REQUEST, functions: [CHEAP] });
  const kernelId = compiled.kernelId;
  assert.equal(provider.lineage().kernels.length, 1);
  assert.equal(provider.lineage().kernels[0]!.id, kernelId);
  assert.equal(provider.auditHead().length, 2);
  assert.equal(provider.auditHead().head.length, 64);

  const query: OakQuery = stayQuery({
    select: ['name', 'nightlyRate'], filters: [{ kind: 'numeric', property: 'nightlyRate', op: 'lte', value: 150 }],
  });
  const verdict = provider.query(kernelId, query, { slots: { nights: 1, k: 1 } });
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.ids, ['s2']);
  const plainVerdict = provider.query(kernelId, query);
  assert.equal(plainVerdict.ok, true);
  const naiveVerdict = provider.query(kernelId, query, { applyFinalizer: false });
  assert.equal(naiveVerdict.ok, true);
  assert.equal(naiveVerdict.finalizer?.changes.length, 0);
  assert.throws(() => provider.query('missing', query), isOakError(OAK_ERRORS.KERNEL_NOT_FOUND));

  // Querying is read-only with respect to the audit chain.
  assert.equal(provider.auditHead().length, 2);

  assert.equal(provider.patch('missing'), null);
  assert.throws(() => provider.proposePatch('missing', [], { round: 1 }), isOakError(OAK_ERRORS.KERNEL_NOT_FOUND));

  const patch = provider.proposePatch(kernelId, [{
    u: 'S', a: 'relax', delta: { op: 'setProperty', property: 'nightlyRate', field: 'maxCount', value: 5 }, rho: 0.4,
  }], { round: 1, sampleKeys: ['Stay:s1'], judge: 'judge:test' });
  assert.equal(provider.patch(patch.patchId)?.patchId, patch.patchId);
  assert.equal(provider.patch('other'), null);
  assert.equal(provider.lineage().replans, 0);
  assert.equal(provider.auditHead().length, 3);

  const defaultedPatch = provider.proposePatch(kernelId, [{
    u: 'Q', a: 'inject', delta: { op: 'injectSlotFilter', property: 'name', slot: 'wanted' }, rho: 0.2,
  }], { round: 1 });
  assert.equal(defaultedPatch.provenance.judge, 'judge:deterministic');
  assert.deepEqual(defaultedPatch.sampled, []);
  assert.equal(provider.auditHead().length, 4);

  assert.throws(() => provider.approve('missing', { approvals: [] }), isOakError(OAK_ERRORS.PATCH_NOT_FOUND));
  const approval = signApproval(patch, { actor: 'reviewer' });
  const approved = provider.approve(patch.patchId, {
    approvals: [approval],
    anchor: { query, slots: { nights: 1, k: 1 }, expected: ['s2'] },
    trial: { sample: { snapshot: staySnapshot(), schema: STAY_SCHEMA }, full: { snapshot: staySnapshot(), schema: STAY_SCHEMA } },
    actor: 'operator',
  });
  assert.equal(approved.patchId, patch.patchId);
  assert.equal(approved.parentRef, kernelId);
  assert.equal(approved.generation, 1);
  assert.notEqual(approved.kernelId, kernelId);
  assert.equal(provider.lineage().kernels.length, 2);
  assert.equal(provider.lineage().replans, 1);
  assert.equal(provider.auditHead().length, 6);
  assert.ok(provider.get(approved.kernelId));

  const defaultedApprove = provider.proposePatch(kernelId, [{
    u: 'S', a: 'relax', delta: { op: 'setProperty', property: 'rating', field: 'maxCount', value: 2 }, rho: 0.1,
  }], { round: 2 });
  const second = provider.approve(defaultedApprove.patchId, { approvals: [signApproval(defaultedApprove, { actor: 'r' })] });
  assert.equal(second.generation, 1);
  assert.equal(provider.lineage().kernels.length, 3);

  const head = provider.auditHead();
  assert.equal(head.length, 9);
  const bundle = provider.bundle();
  assert.equal(bundle.length, 9);
  assert.equal(bundle.head, head.head);
  assert.equal(bundle.kernels.length, 3);
  assert.equal(bundle.kernels.some((k) => k.id === approved.kernelId && k.schemaDigest.length === 64), true);
  assert.equal(bundle.verdicts.length, 3);
  assert.equal(bundle.verdicts[0]!.ok, true);
  assert.equal(bundle.evaluator?.digest, EVALUATOR.digest);
  const checked = verifyBundle(bundle);
  assert.equal(checked.ok, true);
  assert.equal(checked.trail.ok, true);
  assert.equal(verifyTrail(bundle.trail, { anchor: provider.auditHead() }).ok, true);

  const model = provider.readModel();
  assert.equal(model.generations, 3);
  assert.equal(model.replans, 2);
  assert.equal(model.audit.length, 9);
  assert.equal(model.metrics.executions, 3);
});

test('the provider uses a custom evaluator and rejects a missing one', () => {
  const provider = createOakProvider({ evaluator: { ...EVALUATOR, id: 'custom', digest: 'custom-digest' } });
  const compiled = provider.compile({ schema: STAY_SCHEMA, records: STAY_RECORDS, policy: { gate: true } });
  const view = provider.get(compiled.kernelId)!;
  assert.equal(view.evaluator.id, 'custom');
  assert.equal(view.evaluator.digest, 'custom-digest');
  assert.equal(provider.bundle().evaluator?.digest, 'custom-digest');

  const direct = createOakProvider();
  const custom = direct.compile({
    schema: STAY_SCHEMA, records: STAY_RECORDS,
    evaluator: { id: 'override', digest: 'override-digest' },
  });
  assert.equal(direct.get(custom.kernelId)!.evaluator.digest, 'override-digest');

  const nullEval = direct.compile({
    schema: STAY_SCHEMA, records: STAY_RECORDS, evaluator: null as unknown as NonNullable<OakCompileRequest['evaluator']>,
  });
  assert.equal(direct.get(nullEval.kernelId)!.evaluator.digest, EVALUATOR.digest);

  const failing = createOakProvider();
  assert.throws(() => failing.compile({
    schema: STAY_SCHEMA, records: STAY_RECORDS, evaluator: {} as unknown as NonNullable<OakCompileRequest['evaluator']>,
  }), isOakError(OAK_ERRORS.EVALUATOR_VERSION_MISMATCH));
  assert.throws(() => failing.compile({
    schema: { id: 'urn:bad', classes: [{ id: 'A', disjointWith: ['A'] }] } as never, records: [],
  }), isOakError(OAK_ERRORS.INCONSISTENT_ONTOLOGY));
  assert.throws(() => failing.compile({
    schema: STAY_SCHEMA, records: 'bad' as never,
  }), isOakError(OAK_ERRORS.INCONSISTENT_ONTOLOGY));
  // A failed compile appends nothing to the audit chain.
  assert.equal(failing.auditHead().length, 0);
  assert.equal(failing.lineage().kernels.length, 0);

  const check = (input: unknown) => assertOakProvider(input);
  assert.throws(() => check({ contract: OAK_PROVIDER_CONTRACT }), isOakError(OAK_ERRORS.PROVIDER_CONTRACT));
  const partial: Partial<Record<keyof OakKernelProvider, unknown>> = { contract: OAK_PROVIDER_CONTRACT };
  assert.throws(() => assertOakProvider(partial), isOakError(OAK_ERRORS.PROVIDER_CONTRACT));
});
