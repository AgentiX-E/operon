import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAYGROUND_ERRORS,
  createTransport,
  createImproveEntry,
  EDIT_OPS,
  EDIT_STEP_BOUND,
  DEFAULT_TRIALS,
  SUPPRESS_AFTER,
  decideAcceptance,
} from '../dist/index.js';
import { startHost, ok } from './server.ts';
import type { Handler, Reply, TestServer } from './server.ts';
import type { ImproveEntry } from '../dist/index.js';

const bad = (value: unknown): never => value as never;

const code = (expected: unknown) => (error: unknown): boolean => {
  const err = error as { code?: unknown; message?: unknown } | null | undefined;
  assert.equal(err?.code, expected, `expected ${String(expected)}, got ${String(err?.code)}: ${String(err?.message)}`);
  return true;
};

type Route = Reply | Handler;
type Routes = Record<string, Route>;

const rows = (n = 5): Record<string, unknown>[] => Array.from({ length: n }, (_, i) => ({ index: i + 1, baseline: 0.5, candidate: 0.75 }));

const proposal = (over: Record<string, unknown> = {}) => ({
  editId: 'edit-1',
  ops: [{ op: 'replace', path: 'do.0' }],
  stepsBefore: 5,
  stepsAfter: 5,
  ...over,
});

const evaluation = (over: Record<string, unknown> = {}) => ({
  baseline: 0.5,
  candidate: 0.75,
  trials: rows(),
  stepsBefore: 5,
  stepsAfter: 5,
  accepted: true,
  newDigest: 'sha256:new',
  ...over,
});

function routesFor(over: Routes = {}): Routes {
  return {
    'POST /skills/sha256%3Aold/edits:propose': ok(proposal()),
    'POST /skills/sha256%3Aold/edits/edit-1:evaluate': ok(evaluation()),
    ...over,
  };
}

async function withEntry(
  fn: (ctx: { entry: ImproveEntry; host: TestServer & { serve(handler: Handler): void }; routes: Routes }) => Promise<void>,
  over: Routes = {},
): Promise<void> {
  const host = await startHost();
  const routes = routesFor(over);
  host.serve((req) => {
    const key = `${req.method} ${req.path}`;
    if (key in routes) {
      const entry = routes[key]!;
      return typeof entry === 'function' ? entry(req) : entry;
    }
    return { status: 404, body: { code: 'E_CLUSTER_ROUTE_UNKNOWN' } };
  });
  try {
    const transport = createTransport({ baseUrl: host.url, session: 'sess-1' });
    const entry = createImproveEntry({ transport });
    await fn({ entry, host, routes });
  } finally {
    await host.close();
  }
}

test('the bounded-edit constants and the acceptance rule are the documented ones', () => {
  assert.deepEqual([...EDIT_OPS], ['add', 'delete', 'replace']);
  assert.equal(EDIT_STEP_BOUND, 2);
  assert.equal(DEFAULT_TRIALS, 5);
  assert.equal(SUPPRESS_AFTER, 3);
  assert.deepEqual(decideAcceptance({ baseline: 0.5, candidate: 0.75, stepsBefore: 5, stepsAfter: 7 }), {
    accepted: true, reason: 'strict-lift',
  });
  assert.deepEqual(decideAcceptance({ baseline: 0.5, candidate: 0.25, stepsBefore: 5, stepsAfter: 3 }), {
    accepted: false, reason: 'regression',
  });
  assert.deepEqual(decideAcceptance({ baseline: 0.5, candidate: 0.5, stepsBefore: 5, stepsAfter: 4 }), {
    accepted: true, reason: 'fewer-steps',
  });
  assert.deepEqual(decideAcceptance({ baseline: 0.5, candidate: 0.5, stepsBefore: 5, stepsAfter: 5 }), {
    accepted: false, reason: 'no-improvement',
  });
  assert.throws(() => decideAcceptance({ baseline: 2, candidate: 0.5, stepsBefore: 5, stepsAfter: 5 }), code(PLAYGROUND_ERRORS.ENTRY));
  assert.throws(() => decideAcceptance({ baseline: 0.5, candidate: -1, stepsBefore: 5, stepsAfter: 5 }), code(PLAYGROUND_ERRORS.ENTRY));
  assert.throws(() => decideAcceptance({ baseline: 0.5, candidate: 0.5, stepsBefore: 0, stepsAfter: 5 }), code(PLAYGROUND_ERRORS.ENTRY));
  assert.throws(() => decideAcceptance({ baseline: 0.5, candidate: 0.5, stepsBefore: 5, stepsAfter: -1 }), code(PLAYGROUND_ERRORS.ENTRY));
  assert.throws(() => createImproveEntry({ transport: null as never }), code(PLAYGROUND_ERRORS.CONFIG));
  assert.throws(() => createImproveEntry(bad(null)), code(PLAYGROUND_ERRORS.CONFIG));
});

test('propose sends the failed runs and enforces the two-step bound', async () => {
  await withEntry(async ({ entry, host }) => {
    assert.equal(entry.getState().phase, 'idle');
    await assert.rejects(entry.evaluate(), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.propose(bad({ failureRunIds: ['run-1'] })), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.propose(bad({ digest: 'sha256:old', failureRunIds: 'no' })), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.propose({ digest: 'sha256:old', failureRunIds: [] }), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.propose({ digest: 'sha256:old', failureRunIds: [''] }), code(PLAYGROUND_ERRORS.ENTRY));

    const out = await entry.propose({ digest: 'sha256:old', failureRunIds: ['run-1', 'run-2'] });
    assert.equal(out.editId, 'edit-1');
    assert.deepEqual(out.ops, [{ op: 'replace', path: 'do.0' }]);
    assert.deepEqual(host.requests[0]!.body, { failureRunIds: ['run-1', 'run-2'] });
    assert.equal(entry.getState().phase, 'proposed');
  });
});

test('propose refuses unbounded or malformed proposals', async () => {
  const cases: Reply[] = [
    ok(proposal({ editId: '' })),
    ok(proposal({ stepsBefore: 0 })),
    ok(proposal({ stepsAfter: -1 })),
    ok(proposal({ stepsBefore: 5, stepsAfter: 8 })),
    ok(proposal({ ops: 'no' })),
    ok(proposal({ ops: ['odd'] })),
    ok(proposal({ ops: [{ op: 'move' }] })),
    ok(proposal({ ops: [{ op: 'add', path: 7 }] })),
    ok(proposal({ ops: [] })),
  ];
  for (const response of cases) {
    await withEntry(async ({ entry }) => {
      await assert.rejects(entry.propose({ digest: 'sha256:old', failureRunIds: ['run-1'] }), code(PLAYGROUND_ERRORS.ENTRY));
    }, { 'POST /skills/sha256%3Aold/edits:propose': response });
  }
});

test('evaluate pairs every trial, recomputes acceptance and reports the rejection buffer', async () => {
  await withEntry(async ({ entry, host, routes }) => {
    await entry.propose({ digest: 'sha256:old', failureRunIds: ['run-1'] });
    const out = await entry.evaluate();
    assert.equal(out.accepted, true);
    assert.equal(out.reason, 'strict-lift');
    assert.equal(out.newDigest, 'sha256:new');
    assert.equal(out.lift, 0.25);
    assert.equal((out.trials as unknown[]).length, 5);
    assert.equal(out.suppressed, false);
    assert.equal(entry.getState().phase, 'accepted');
    assert.deepEqual(host.requests.at(-1)!.body, { trials: 5 });

    // accepted on fewer steps with equal accuracy
    routes['POST /skills/sha256%3Aold/edits/edit-1:evaluate'] = ok(evaluation({
      candidate: 0.5, stepsAfter: 4, accepted: true,
    }));
    const fewer = await entry.evaluate({ trials: 5 });
    assert.equal(fewer.reason, 'fewer-steps');

    // rejected: the count reaches three and the direction is suppressed
    routes['POST /skills/sha256%3Aold/edits/edit-1:evaluate'] = ok(evaluation({
      candidate: 0.25, accepted: false, newDigest: null, rejectedCount: 3, suppressed: true, trials: rows(3),
    }));
    const rejected = await entry.evaluate({ trials: 3 });
    assert.equal(rejected.accepted, false);
    assert.equal(rejected.reason, 'regression');
    assert.equal(rejected.newDigest, null);
    assert.equal(rejected.rejectedCount, 3);
    assert.equal(rejected.suppressed, true);
    assert.equal(entry.getState().phase, 'rejected');

    // a later report without rejectedCount keeps the count the buffer reported
    routes['POST /skills/sha256%3Aold/edits/edit-1:evaluate'] = ok(evaluation({
      candidate: 0.5, stepsAfter: 5, accepted: false, newDigest: null,
    }));
    const kept = await entry.evaluate({ digest: 'sha256:old', editId: 'edit-1' });
    assert.equal(kept.rejectedCount, 3);
    assert.equal(kept.suppressed, true);
    assert.equal(kept.reason, 'no-improvement');

    // rejected with an explicit null digest and no suppressed flag
    routes['POST /skills/sha256%3Aold/edits/edit-1:evaluate'] = ok(evaluation({
      candidate: 0.5, stepsAfter: 5, accepted: false, newDigest: null, rejectedCount: 2, suppressed: false,
    }));
    const two = await entry.evaluate({ trials: 5 });
    assert.equal(two.suppressed, false);
  });
});

test('evaluate refuses inconsistent or malformed evaluations', async () => {
  const cases: [Route][] = [
    [{ status: 200, body: { nope: 1 } }],
  ];
  const withProposal: [Route, ...unknown[]][] = [
    [ok(evaluation({ baseline: 2 })), {}],
    [ok(evaluation({ baseline: undefined })), {}],
    [ok(evaluation({ candidate: -1 })), {}],
    [ok(evaluation({ stepsBefore: 0 })), {}],
    [ok(evaluation({ stepsAfter: -1 })), {}],
    [ok(evaluation({ accepted: 'yes' })), {}],
    [ok(evaluation({ trials: 'no' })), {}],
    [ok(evaluation({ trials: rows(2) })), {}],
    [ok(evaluation({ trials: ['odd', ...rows(4)] })), {}],
    [ok(evaluation({ trials: [{ index: 2, baseline: 0.5, candidate: 0.5 }, ...rows(4).slice(1)] })), {}],
    [ok(evaluation({ trials: [{ index: 1, baseline: 9, candidate: 0.5 }, ...rows(4).slice(1)] })), {}],
    [ok(evaluation({ accepted: false, newDigest: null })), {}],
    [ok(evaluation({ accepted: true, newDigest: undefined })), {}],
    [ok(evaluation({ candidate: 0.5, accepted: false, newDigest: 'sha256:leak' })), {}],
    [ok(evaluation({ candidate: 0.5, accepted: false, newDigest: null, rejectedCount: -1 })), {}],
    [ok(evaluation({ candidate: 0.5, accepted: false, newDigest: null, rejectedCount: 3, suppressed: false })), {}],
  ];
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.evaluate({ trials: 0 }), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.evaluate({ trials: 1.5 }), code(PLAYGROUND_ERRORS.ENTRY));
  });
  for (const [response] of cases) {
    await withEntry(async ({ entry }) => {
      await entry.propose({ digest: 'sha256:old', failureRunIds: ['run-1'] });
      await assert.rejects(entry.evaluate(), code(PLAYGROUND_ERRORS.ENVELOPE));
    }, { 'POST /skills/sha256%3Aold/edits/edit-1:evaluate': response });
  }
  for (const [response] of withProposal) {
    await withEntry(async ({ entry }) => {
      await entry.propose({ digest: 'sha256:old', failureRunIds: ['run-1'] });
      await assert.rejects(entry.evaluate(), code(PLAYGROUND_ERRORS.ENTRY), JSON.stringify(response).slice(0, 90));
    }, { 'POST /skills/sha256%3Aold/edits/edit-1:evaluate': response });
  }
  await withEntry(async ({ entry }) => {
    await entry.propose({ digest: 'sha256:old', failureRunIds: ['run-1'] });
    await assert.rejects(entry.evaluate({ digest: '' }), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.evaluate({ editId: '' }), code(PLAYGROUND_ERRORS.ENTRY));
  });
});
