import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OAK_ERRORS, OAK_OPERATORS, OAK_OPERATOR_SET, spanForVerdict, projectMetrics, readModel, labelCardinality,
  KernelLineage, AuditTrail,
} from '../../dist/oak/index.js';
import type { OakVerdict, OakAuditEvent } from '../../dist/oak/index.js';
import { stayKernel, EVALUATOR } from './fixtures.ts';

const stepAt = (operator: string, rowsOut = 0, rowsIn = 0) => ({
  step: 0, operator, kindIn: 'value', kindOut: 'keys', rowsIn, rowsOut, digest: 'd', elapsedTicks: 1,
});

test('spanForVerdict projects a bounded span with no wall clock', () => {
  assert.deepEqual(spanForVerdict({}), {
    name: 'oak.execute',
    resource: null,
    attributes: {
      'oak.kernel.id': null,
      'oak.kernel.generation': null,
      'oak.result.ok': false,
      'oak.result.refused': false,
      'oak.result.abstained': false,
      'oak.result.code': null,
      'oak.rows.out': 0,
      'oak.operators': [],
      'oak.operators.steps': 0,
      'oak.repairs': [],
    },
    events: [],
  });

  const verdict: Partial<OakVerdict> = {
    kernelId: 'k1', generation: 2, ok: true, refused: false, abstained: true, code: 'E_X',
    rows: [{ __key: 'Stay:s1' }],
    repairs: [{ path: '$.select', why: 'alias' } as OakVerdict['repairs'][number]],
    trace: [{
      step: 0, operator: 'lookup_entities', kindIn: 'value', kindOut: 'keys',
      rowsIn: 0, rowsOut: 3, digest: 'd1', elapsedTicks: 1,
    }],
  };
  const span = spanForVerdict(verdict, { instanceId: 'inst-1' });
  assert.equal(span.resource, 'inst-1');
  assert.equal(span.attributes['oak.kernel.id'], 'k1');
  assert.equal(span.attributes['oak.result.ok'], true);
  assert.equal(span.attributes['oak.result.abstained'], true);
  assert.equal(span.attributes['oak.result.code'], 'E_X');
  assert.equal(span.attributes['oak.rows.out'], 1);
  assert.equal(span.attributes['oak.operators.steps'], 1);
  assert.deepEqual(span.attributes['oak.operators'], ['lookup_entities']);
  assert.deepEqual(span.attributes['oak.repairs'], ['alias']);
  assert.deepEqual(span.events, [{
    name: 'oak.operator.lookup_entities',
    attributes: {
      'oak.operator': 'lookup_entities', 'oak.rows.in': 0, 'oak.rows.out': 3,
      'oak.digest': 'd1', 'oak.ticks': 1,
    },
  }]);
  assert.equal(OAK_OPERATOR_SET.length, 9);
});

test('projectMetrics aggregates bounded labels and flags cardinality escapes', () => {
  const empty = projectMetrics([]);
  assert.deepEqual(empty, {
    executions: 0, refused: 0, abstained: 0,
    operators: {}, refusals: {}, repairs: {}, generations: {}, rowsOut: 0, steps: 0,
    labels: { operators: OAK_OPERATORS, refusalCodes: [], operatorCardinality: 0, maxOperatorSet: 9 },
    bounded: true,
  });

  const metrics = projectMetrics([
    {
      ok: true, abstained: true, generation: 0,
      repairs: [{ why: 'alias' } as never, {} as never],
      trace: [stepAt('lookup_entities', 2), stepAt('filter_numeric', 1)],
    },
    {
      ok: false, generation: 0,
      trace: [stepAt('lookup_entities')],
    },
    {
      ok: false, code: OAK_ERRORS.QUERY_INVALID,
      trace: [],
    },
  ]);
  assert.equal(metrics.executions, 3);
  assert.equal(metrics.refused, 2);
  assert.equal(metrics.abstained, 1);
  assert.deepEqual(metrics.operators, { lookup_entities: 2, filter_numeric: 1 });
  assert.deepEqual(metrics.refusals, { unknown: 1, [OAK_ERRORS.QUERY_INVALID]: 1 });
  assert.deepEqual(metrics.repairs, { alias: 1, unknown: 1 });
  assert.deepEqual(metrics.generations, { '0': 2 });
  assert.equal(metrics.rowsOut, 3);
  assert.equal(metrics.steps, 3);
  assert.equal(metrics.labels.operatorCardinality, 2);
  assert.equal(metrics.bounded, true);

  const stray = projectMetrics([{
    ok: false, code: 'E_CUSTOM',
    trace: [stepAt('made_up')],
  }]);
  assert.equal(stray.bounded, false);
  assert.deepEqual(stray.labels.refusalCodes, ['E_CUSTOM']);
  assert.equal(stray.labels.operatorCardinality, 1);
});

test('readModel projects lineage, trail and metrics consistently', () => {
  const lineage = new KernelLineage();
  const kernel = lineage.adopt(stayKernel());
  const second = lineage.adopt(stayKernel({
    generation: 1, parentRef: kernel.id, ows: { custom: true }, evaluator: { id: 'other', digest: 'd' },
  }));
  assert.equal(second.generation, 1);
  lineage.record({ from: kernel.id, to: second.id, generation: 1, patchId: 'p', approvedBy: 'a', appliedBy: 'b', applied: [] });

  const trail = new AuditTrail();
  trail.append({ operation: 'compile' });
  trail.append({ operation: 'compile' });
  trail.append({ operation: 'freeze' });
  const verdict: Partial<OakVerdict> = {
    ok: true, generation: 0,
    trace: [stepAt('lookup_entities', 2)],
  };
  const model = readModel({ lineage, trail, verdicts: [verdict] });
  assert.equal(model.generations, 2);
  assert.equal(model.replans, 1);
  assert.equal(model.kernels.length, 2);
  const first = model.kernels.find((k) => k.id === kernel.id)!;
  assert.equal(first.functionCount, 0);
  assert.equal(first.operatorSet, 9);
  assert.equal(first.frozen, true);
  assert.equal(first.schemaDigest.length, 64);
  assert.equal(model.byGeneration[0]!.kernelId, kernel.id);
  assert.equal(model.byGeneration[1]!.parentRef, kernel.id);
  assert.deepEqual(model.byGeneration[1]!.policy, second.policy);
  assert.equal(model.audit.length, 3);
  assert.equal(model.audit.head, trail.head());
  assert.deepEqual(model.audit.operations, { compile: 2, freeze: 1 });
  assert.equal(model.metrics.executions, 1);
  assert.equal(model.digest.length, 64);

  const fromArray = readModel({ lineage: { kernels: new Map([[kernel.id, kernel]]) }, trail: trail.toJSON() });
  assert.equal(fromArray.audit.length, 3);
  assert.equal(fromArray.replans, 0);

  const fromObject = readModel({ lineage: { kernels: new Map(), replans: [{}, {}] }, trail: { events: [] } });
  assert.equal(fromObject.replans, 2);
  assert.equal(fromObject.audit.length, 0);
  assert.equal(fromObject.audit.head, null);

  const fromEmpty = readModel({ lineage: { kernels: new Map() }, trail: {} });
  assert.equal(fromEmpty.replans, 0);
  assert.equal(fromEmpty.audit.length, 0);

  const events = trail.toJSON() as OakAuditEvent[];
  const noHead = readModel({ lineage: { kernels: new Map() }, trail: events.slice(0, 0) });
  assert.equal(noHead.audit.head, null);
});

test('labelCardinality checks values against a closed set', () => {
  assert.deepEqual(labelCardinality(['b', 'a', 'b']), { unique: 2, stray: [], bounded: true });
  assert.deepEqual(labelCardinality(['a', 'x'], ['a', 'b']), { unique: 2, stray: ['x'], bounded: false });
  assert.deepEqual(labelCardinality([], ['a']), { unique: 0, stray: [], bounded: true });
  assert.equal(kernelEvaluatorDigest(), EVALUATOR.digest);
});

function kernelEvaluatorDigest(): string {
  return stayKernel().evaluator.digest;
}
