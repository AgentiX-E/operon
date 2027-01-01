import test from 'node:test';
import assert from 'node:assert/strict';
import { HOST_ERRORS, createSkillImproveHost } from '../dist/index.js';

const dig = 'sha256:skill-1';

const opts = (over: Record<string, unknown> = {}) => ({
  digest: dig,
  failures: ['run-1', 'run-2'],
  proposal: {
    editId: 'edit-1',
    ops: [{ op: 'replace', path: 'steps.0.operationId' }],
    stepsBefore: 4,
    stepsAfter: 4,
  },
  trials: [
    { baseline: 0.5, candidate: 0.75 },
    { baseline: 0.5, candidate: 0.75 },
    { baseline: 0.5, candidate: 0.75 },
    { baseline: 0.5, candidate: 0.75 },
    { baseline: 0.5, candidate: 0.75 },
  ],
  newDigest: 'sha256:skill-v2',
  ...over,
});

const host = (over: Record<string, unknown> = {}) => createSkillImproveHost(opts(over) as never);

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
const expectInput = (fn: () => unknown, message?: RegExp): void => {
  assert.throws(fn, (error: unknown) => {
    assert.equal(codeOf(error), HOST_ERRORS.INPUT);
    if (message) assert.match((error as Error).message, message);
    return true;
  });
};
const resultsOf = (reply: { status: number; body: unknown }): Record<string, unknown> => {
  assert.equal(reply.status, 200);
  const body = reply.body as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), ['applied', 'checks', 'degraded', 'explain', 'results']);
  return (body.results as Record<string, unknown>[])[0]!;
};

test('improve host options are validated once at construction', () => {
  expectInput(() => createSkillImproveHost(null as never), /options/);
  expectInput(() => host({ digest: '' }), /digest/);
  expectInput(() => host({ failures: null }), /failures/);
  expectInput(() => host({ failures: [] }), /failures/);
  expectInput(() => host({ failures: [''] }), /failure run id/);
  expectInput(() => host({ failures: ['a', 'a'] }), /unique/);
  expectInput(() => host({ proposal: null }), /proposal/);
  expectInput(() => host({ proposal: { ...opts().proposal, editId: '' } }), /editId/);
  expectInput(() => host({ proposal: { ...opts().proposal, ops: [] } }), /ops/);
  expectInput(() => host({ proposal: { ...opts().proposal, ops: [null] } }), /object/);
  expectInput(() => host({ proposal: { ...opts().proposal, ops: [{ op: 'move' }] } }), /add, delete or replace/);
  expectInput(() => host({ proposal: { ...opts().proposal, ops: [{ op: 'add', path: '' }] } }), /non-empty string/);
  expectInput(() => host({ proposal: { ...opts().proposal, stepsBefore: 0 } }), /stepsBefore/);
  expectInput(() => host({ proposal: { ...opts().proposal, stepsAfter: -1 } }), /stepsAfter/);
  expectInput(() => host({ proposal: { ...opts().proposal, stepsAfter: 9 } }), /at most two steps/);
  expectInput(() => host({ trials: null }), /trials/);
  expectInput(() => host({ trials: [{ baseline: 0.5, candidate: 0.5 }] }), /at least 5/);
  expectInput(() => host({ trials: [null, ...opts().trials.slice(1)] }), /trials\[0\]/);
  expectInput(() => host({ trials: [{ baseline: 2, candidate: 0.5 }, ...opts().trials.slice(1)] }), /rate/);
  expectInput(() => host({ trials: [{ baseline: 0.5, candidate: 0.75 }, { baseline: 0.4, candidate: 0.75 }, ...opts().trials.slice(2)] }), /agree/);
  expectInput(() => host({ newDigest: '' }), /newDigest/);
  expectInput(() => host({ priorRejections: -1 }), /priorRejections/);
  // Minimal proposal without an op path and default prior rejections.
  const minimal = createSkillImproveHost({
    digest: dig,
    failures: ['r'],
    proposal: { editId: 'e', ops: [{ op: 'delete' }], stepsBefore: 2, stepsAfter: 1 },
    trials: opts().trials as never,
    newDigest: 'sha256:v2',
  });
  const proposed = resultsOf(minimal.handle({
    method: 'POST', path: `/skills/${dig}/edits:propose`, body: { failureRunIds: ['r'] },
  }));
  assert.deepEqual(proposed.ops, [{ op: 'delete' }]);
});

test('propose route validates digest, body and failure run ids', () => {
  const h = host();
  assert.equal(h.handle({ method: 'GET', path: `/skills/${dig}/edits:propose` }).status, 404);
  assert.equal(h.handle({ method: 'POST', path: `/skills/other/edits:propose`, body: { failureRunIds: ['run-1'] } }).status, 404);
  expectInput(() => h.handle({ method: 'POST', path: `/skills/${dig}/edits:propose`, body: null }), /body/);
  expectInput(() => h.handle({ method: 'POST', path: `/skills/${dig}/edits:propose`, body: {} }), /failureRunId/);
  expectInput(() => h.handle({ method: 'POST', path: `/skills/${dig}/edits:propose`, body: { failureRunIds: ['nope'] } }), /unknown failure run/);
  const reply = h.handle({
    method: 'POST', path: `/skills/${dig}/edits:propose`, body: { failureRunIds: ['run-2'] },
  });
  assert.deepEqual(resultsOf(reply), {
    editId: 'edit-1',
    ops: [{ op: 'replace', path: 'steps.0.operationId' }],
    stepsBefore: 4,
    stepsAfter: 4,
  });
});

test('evaluate accepts a strict lift and reports the new digest', () => {
  const h = host();
  const reply = h.handle({
    method: 'POST', path: `/skills/${dig}/edits/edit-1:evaluate`, body: { trials: 3 },
  });
  const result = resultsOf(reply);
  assert.equal(result.accepted, true);
  assert.equal(result.newDigest, 'sha256:skill-v2');
  assert.equal(result.rejectedCount, 0);
  assert.equal(result.suppressed, false);
  assert.equal((result.trials as unknown[]).length, 3);
  assert.deepEqual((result.trials as unknown[])[0], { index: 1, baseline: 0.5, candidate: 0.75 });
  // Default trial count is five.
  const full = resultsOf(h.handle({
    method: 'POST', path: `/skills/${dig}/edits/edit-1:evaluate`, body: {},
  }));
  assert.equal((full.trials as unknown[]).length, 5);
});

test('evaluate rejects malformed requests and unknown targets', () => {
  const h = host();
  expectInput(() => h.handle({ method: 'POST', path: `/skills/${dig}/edits/edit-1:evaluate`, body: null }), /body/);
  assert.equal(h.handle({ method: 'POST', path: '/skills/x/edits/unknown:evaluate', body: {} }).status, 404);
  assert.equal(h.handle({ method: 'POST', path: `/skills/${dig}/whatever` }).status, 404);
  assert.equal(h.handle({ method: 'POST', path: `/skills/${dig}/edits/edit-9:evaluate`, body: {} }).status, 404);
  assert.equal(h.handle({ method: 'POST', path: `/skills/${dig}:evaluate`, body: {} }).status, 404);
  expectInput(() => h.handle({ method: 'POST', path: `/skills/${dig}/edits/edit-1:evaluate`, body: { trials: 0 } }), /trials/);
  expectInput(() => h.handle({ method: 'POST', path: `/skills/${dig}/edits/edit-1:evaluate`, body: { trials: 6 } }), /more trials/);
});

test('rejected evaluations increment the counter and suppress at three', () => {
  const rejected = host({
    trials: opts().trials.map(() => ({ baseline: 0.5, candidate: 0.5 })),
  });
  const first = resultsOf(rejected.handle({
    method: 'POST', path: `/skills/${dig}/edits/edit-1:evaluate`, body: {},
  }));
  assert.equal(first.accepted, false);
  assert.equal(first.newDigest, undefined);
  assert.equal(first.rejectedCount, 1);
  assert.equal(first.suppressed, false);
  const prior = host({
    trials: opts().trials.map(() => ({ baseline: 0.5, candidate: 0.5 })),
    priorRejections: 2,
  });
  const third = resultsOf(prior.handle({
    method: 'POST', path: `/skills/${dig}/edits/edit-1:evaluate`, body: {},
  }));
  assert.equal(third.rejectedCount, 3);
  assert.equal(third.suppressed, true);
  // Equal score with fewer steps is accepted under the shared rule.
  const fewer = host({
    trials: opts().trials.map(() => ({ baseline: 0.5, candidate: 0.5 })),
    proposal: { ...opts().proposal, stepsAfter: 3 },
  });
  const result = resultsOf(fewer.handle({
    method: 'POST', path: `/skills/${dig}/edits/edit-1:evaluate`, body: {},
  }));
  assert.equal(result.accepted, true);
  assert.equal(result.newDigest, 'sha256:skill-v2');
});
