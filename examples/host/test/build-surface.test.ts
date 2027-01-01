import test from 'node:test';
import assert from 'node:assert/strict';
import { HOST_ERRORS, createBuildSurfaceHost } from '../dist/index.js';

const run = (over: Record<string, unknown> = {}) => ({
  runId: 'run-1',
  goal: 'triage open tickets',
  usedTokens: 1200,
  steps: [
    { path: '/do/0', kind: 'do' },
    { path: '/do/1', kind: 'do' },
  ],
  diagnostics: {
    items: [{ code: 'E_WORKFLOW_STEP_UNRESOLVED', path: '/do/1', message: 'unknown function tickets.list' }],
    repairRounds: 1,
    repairExhausted: false,
    unresolvedTools: [],
  },
  definitionDigest: 'sha256:def-1',
  generations: [{ g: 1, verdict: 'met' }],
  planDiffs: { '1:2': [{ path: '/do/1', kind: 'replaced' }] },
  ...over,
});

const opts = (over: Record<string, unknown> = {}) => ({
  agentId: 'agent-1',
  sessionId: 'sess-1',
  runs: [run()],
  ...over,
});

const host = (over: Record<string, unknown> = {}) => createBuildSurfaceHost(opts(over) as never);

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

test('build surface options are validated once at construction', () => {
  expectInput(() => createBuildSurfaceHost(null as never), /options/);
  expectInput(() => host({ agentId: '' }), /agentId/);
  expectInput(() => host({ sessionId: undefined }), /sessionId/);
  expectInput(() => host({ runs: null }), /runs/);
  expectInput(() => host({ runs: [] }), /runs/);
  expectInput(() => host({ runs: [null] }), /runs\[0\]/);
  expectInput(() => host({ runs: [run({ runId: '' })] }), /runId/);
  expectInput(() => host({ runs: [run(), run()] }), /unique/);
  expectInput(() => host({ runs: [run({ goal: '' })] }), /goal/);
  expectInput(() => host({ runs: [run(), run({ runId: 'run-2' })] }), /goals must be unique/);
  expectInput(() => host({ runs: [run({ usedTokens: -1 })] }), /usedTokens/);
  expectInput(() => host({ runs: [run({ steps: null })] }), /steps/);
  expectInput(() => host({ runs: [run({ steps: [null] })] }), /steps\[0\]/);
  expectInput(() => host({ runs: [run({ steps: [{ path: '', kind: 'do' }] })] }), /path/);
  expectInput(() => host({ runs: [run({ steps: [{ path: '/do/0' }] })] }), /kind/);
  expectInput(() => host({ runs: [run({ diagnostics: null })] }), /diagnostics/);
  expectInput(() => host({ runs: [run({ diagnostics: { ...run().diagnostics, items: null } })] }), /items/);
  expectInput(() => host({ runs: [run({ diagnostics: { ...run().diagnostics, items: [null] } })] }), /items\[0\]/);
  expectInput(() => host({
    runs: [run({ diagnostics: { ...run().diagnostics, items: [{ code: '', path: '/do/1' }] } })],
  }), /code/);
  expectInput(() => host({
    runs: [run({ diagnostics: { ...run().diagnostics, items: [{ code: 'X' }] } })],
  }), /path/);
  expectInput(() => host({
    runs: [run({ diagnostics: { ...run().diagnostics, items: [{ code: 'X', path: '/do/1', message: 7 }] } })],
  }), /message/);
  expectInput(() => host({ runs: [run({ diagnostics: { ...run().diagnostics, repairRounds: -1 } })] }), /repairRounds/);
  expectInput(() => host({
    runs: [run({ diagnostics: { ...run().diagnostics, repairExhausted: 'no' } })],
  }), /repairExhausted/);
  expectInput(() => host({
    runs: [run({ diagnostics: { ...run().diagnostics, unresolvedTools: 'tickets.list' } })],
  }), /unresolvedTools/);
  expectInput(() => host({
    runs: [run({ diagnostics: { ...run().diagnostics, unresolvedTools: [''] } })],
  }), /unresolvedTools\[0\]/);
  expectInput(() => host({ runs: [run({ definitionDigest: undefined })] }), /definitionDigest/);
  expectInput(() => host({ runs: [run({ generations: null })] }), /generations/);
  expectInput(() => host({ runs: [run({ generations: [null] })] }), /generations\[0\]/);
  expectInput(() => host({ runs: [run({ generations: [{ g: 0, verdict: null }] })] }), /generations\[0\]\.g/);
  expectInput(() => host({ runs: [run({ generations: [{ g: 2, verdict: null }, { g: 2, verdict: null }] })] }), /increase/);
  expectInput(() => host({ runs: [run({ generations: [{ g: 1, verdict: '' }] })] }), /verdict/);
  expectInput(() => host({ runs: [run({ planDiffs: [] })] }), /planDiffs/);
  expectInput(() => host({ runs: [run({ planDiffs: { one: [] } })] }), /from:to/);
  expectInput(() => host({ runs: [run({ planDiffs: { '2:2': [] } })] }), /forward/);
  expectInput(() => host({ runs: [run({ planDiffs: { '1:2': 'changes' } })] }), /array of changes/);
  // Defaults: token count, diagnostic message, unresolved tools, verdict and diffs are optional.
  const minimal = createBuildSurfaceHost({
    agentId: 'agent-1',
    sessionId: 'sess-1',
    runs: [{
      runId: 'run-1',
      goal: 'triage open tickets',
      steps: [],
      diagnostics: { items: [{ code: 'E_WORKFLOW_STEP_UNRESOLVED', path: '/do/0' }], repairRounds: 0, repairExhausted: false },
      definitionDigest: null,
      generations: [{ g: 1 }],
    }],
  });
  const submitted = resultsOf(minimal.handle({
    method: 'POST', path: '/agents/agent-1/sessions/sess-1/messages', body: { goal: 'triage open tickets' },
  }));
  assert.deepEqual(submitted, { runId: 'run-1', usedTokens: 0 });
});

test('messages route maps a goal to the planned run and refuses unknown requests', () => {
  const h = host();
  const reply = h.handle({
    method: 'POST',
    path: '/agents/agent-1/sessions/sess-1/messages',
    body: { goal: 'triage open tickets' },
  });
  assert.deepEqual(resultsOf(reply), { runId: 'run-1', usedTokens: 1200 });
  assert.equal(h.handle({ method: 'GET', path: '/agents/agent-1/sessions/sess-1/messages' }).status, 404);
  assert.equal(h.handle({
    method: 'POST', path: '/agents/agent-2/sessions/sess-1/messages', body: { goal: 'triage open tickets' },
  }).status, 404);
  assert.equal(h.handle({
    method: 'POST', path: '/agents/agent-1/sessions/sess-2/messages', body: { goal: 'triage open tickets' },
  }).status, 404);
  assert.equal(h.handle({
    method: 'POST', path: '/agents/agent-1/sessions/%E0%A4%A/messages', body: { goal: 'triage open tickets' },
  }).status, 404);
  expectInput(() => h.handle({ method: 'POST', path: '/agents/agent-1/sessions/sess-1/messages', body: null }), /body/);
  expectInput(() => h.handle({
    method: 'POST', path: '/agents/agent-1/sessions/sess-1/messages', body: { goal: '' },
  }), /goal/);
  expectInput(() => h.handle({
    method: 'POST', path: '/agents/agent-1/sessions/sess-1/messages', body: { goal: 'unknown goal' },
  }), /no run was planned/);
});

test('run projections answer steps, diagnostics, definition and lineage', () => {
  const h = host({ runs: [run({ runId: 'run 1' })] });
  const base = '/runs/run%201';
  const steps = resultsOf(h.handle({ method: 'GET', path: `${base}/steps` }));
  assert.deepEqual(steps, { steps: [{ path: '/do/0', kind: 'do' }, { path: '/do/1', kind: 'do' }] });
  const diagnostics = resultsOf(h.handle({ method: 'GET', path: `${base}/diagnostics` }));
  assert.deepEqual(diagnostics, {
    items: [{ code: 'E_WORKFLOW_STEP_UNRESOLVED', path: '/do/1', message: 'unknown function tickets.list' }],
    repairRounds: 1,
    repairExhausted: false,
    unresolvedTools: [],
  });
  const definition = resultsOf(h.handle({ method: 'GET', path: `${base}/definition` }));
  assert.deepEqual(definition, { digest: 'sha256:def-1' });
  const lineage = resultsOf(h.handle({ method: 'GET', path: `${base}/lineage` }));
  assert.deepEqual(lineage, { generations: [{ g: 1, verdict: 'met' }] });
  assert.equal(h.handle({ method: 'GET', path: '/runs/missing/steps' }).status, 404);
  assert.equal(h.handle({ method: 'GET', path: '/runs/%E0%A4%A/steps' }).status, 404);
  assert.equal(h.handle({ method: 'POST', path: `${base}/steps` }).status, 404);
  assert.equal(h.handle({ method: 'GET', path: `${base}/unknown` }).status, 404);
});

test('plan diff reads query ranges and refuses malformed ones', () => {
  const h = host();
  const fromPath = resultsOf(h.handle({ method: 'GET', path: '/runs/run-1/plan-diff?from=1&to=2' }));
  assert.deepEqual(fromPath, { changes: [{ path: '/do/1', kind: 'replaced' }] });
  const fromQuery = resultsOf(h.handle({
    method: 'GET', path: '/runs/run-1/plan-diff', query: { from: '1', to: '2' },
  }));
  assert.deepEqual(fromQuery, fromPath);
  expectInput(() => h.handle({ method: 'GET', path: '/runs/run-1/plan-diff?from=0&to=2' }), /from/);
  expectInput(() => h.handle({ method: 'GET', path: '/runs/run-1/plan-diff?from=1' }), /to/);
  expectInput(() => h.handle({ method: 'GET', path: '/runs/run-1/plan-diff?from=2&to=1' }), /forward/);
  expectInput(() => h.handle({ method: 'GET', path: '/runs/run-1/plan-diff?from=2&to=3' }), /unknown plan diff range/);
  assert.equal(h.handle({ method: 'GET', path: '/runs/missing/plan-diff?from=1&to=2' }).status, 404);
});

test('replan and trigger validate their body and the frozen definition', () => {
  const h = host();
  const replanned = resultsOf(h.handle({
    method: 'POST', path: '/runs/run-1/replan', body: { reason: 'diagnostics remain' },
  }));
  assert.deepEqual(replanned, { runId: 'run-1', reason: 'diagnostics remain', accepted: true });
  expectInput(() => h.handle({ method: 'POST', path: '/runs/run-1/replan', body: null }), /body/);
  expectInput(() => h.handle({ method: 'POST', path: '/runs/run-1/replan', body: { reason: '' } }), /reason/);
  assert.equal(h.handle({ method: 'POST', path: '/runs/missing/replan', body: { reason: 'x' } }).status, 404);
  const triggered = resultsOf(h.handle({
    method: 'POST', path: '/runs', body: { runId: 'run-1', definitionDigest: 'sha256:def-1' },
  }));
  assert.deepEqual(triggered, { runId: 'run-1', definitionDigest: 'sha256:def-1', started: true });
  expectInput(() => h.handle({ method: 'POST', path: '/runs', body: null }), /body/);
  expectInput(() => h.handle({
    method: 'POST', path: '/runs', body: { runId: 'missing', definitionDigest: 'sha256:def-1' },
  }), /unknown run/);
  expectInput(() => h.handle({
    method: 'POST', path: '/runs', body: { runId: 'run-1', definitionDigest: 'sha256:other' },
  }), /does not match/);
  assert.equal(h.handle({ method: 'GET', path: '/runs' }).status, 404);
  assert.equal(h.handle({ method: 'POST', path: '/elsewhere' }).status, 404);
});


test('a frozen run exports its definition and an unmet run rolls back to a recorded generation', () => {
  const h = host();
  const exported = resultsOf(h.handle({ method: 'GET', path: '/runs/run-1/export' }));
  assert.deepEqual(exported, {
    runId: 'run-1',
    definitionDigest: 'sha256:def-1',
    steps: [{ path: '/do/0', kind: 'do' }, { path: '/do/1', kind: 'do' }],
  });
  const unfrozen = host({ runs: [run({ definitionDigest: null })] });
  expectInput(() => unfrozen.handle({ method: 'GET', path: '/runs/run-1/export' }), /no frozen definition/);
  assert.equal(h.handle({ method: 'POST', path: '/runs/run-1/export' }).status, 404);
  assert.equal(h.handle({ method: 'GET', path: '/runs/missing/export' }).status, 404);
  const rolledBack = resultsOf(h.handle({
    method: 'POST', path: '/runs/run-1/rollback', body: { toGeneration: 1 },
  }));
  assert.deepEqual(rolledBack, { runId: 'run-1', generation: 1, accepted: true });
  expectInput(() => h.handle({ method: 'POST', path: '/runs/run-1/rollback', body: null }), /body/);
  expectInput(() => h.handle({
    method: 'POST', path: '/runs/run-1/rollback', body: { toGeneration: 0 },
  }), /toGeneration/);
  expectInput(() => h.handle({
    method: 'POST', path: '/runs/run-1/rollback', body: { toGeneration: 2 },
  }), /not a recorded generation/);
  assert.equal(h.handle({ method: 'POST', path: '/runs/missing/rollback', body: { toGeneration: 1 } }).status, 404);
  assert.equal(h.handle({ method: 'GET', path: '/runs/run-1/rollback' }).status, 404);
});
