import test from 'node:test';
import assert from 'node:assert/strict';
import { workflow as W } from '@agentix-e/operon-runtime';
import { HOST_ERRORS, createAuditSurfaceHost } from '../dist/index.js';

const { createWorkflowAudit, exportWorkflowAudit } = W;

interface TrailExport {
  schema: string;
  entries: Array<Record<string, unknown>>;
}

const trailFor = (runId = 'run-1', withRetry = false): string => {
  const audit = createWorkflowAudit();
  audit.append({ type: 'workflow.run.started', runId });
  audit.append({ type: 'workflow.step.started', runId, data: { stepId: 'fetch' } });
  if (withRetry) audit.append({ type: 'workflow.step.retry', runId, data: { stepId: 'fetch' } });
  audit.append({ type: 'workflow.step.completed', runId, data: { stepId: 'fetch', statusCode: 200 } });
  audit.append({ type: 'workflow.run.completed', runId });
  return exportWorkflowAudit(audit);
};

const tampered = (runId = 'run-1'): TrailExport => {
  const parsed = JSON.parse(trailFor(runId)) as TrailExport;
  parsed.entries[1]!.type = 'workflow.step.failed';
  return parsed;
};

const host = (over: Record<string, unknown> = {}) => createAuditSurfaceHost({
  trails: [{ runId: 'run-1', trail: trailFor() }],
  ...over,
} as never);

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

test('audit surface options are validated once at construction', () => {
  expectInput(() => createAuditSurfaceHost(null as never), /options/);
  expectInput(() => host({ trails: null }), /trails/);
  expectInput(() => host({ trails: [] }), /trails/);
  expectInput(() => host({ trails: [null] }), /trails\[0\]/);
  expectInput(() => host({ trails: [{ runId: '', trail: trailFor() }] }), /runId/);
  expectInput(() => host({ trails: [{ runId: 5, trail: trailFor() }] }), /runId/);
  expectInput(() => host({ trails: [{ runId: 'run-1', trail: null }] }), /trail/);
  expectInput(() => host({ trails: [{ runId: 'run-1', trail: 5 }] }), /trail/);
  expectInput(() => host({ trails: [{ runId: 'run-1', trail: 'not json' }] }), /readable audit export/);
  expectInput(() => host({ trails: [{ runId: 'run-1', trail: { schema: 'wrong', entries: [] } }] }), /readable audit export/);
  expectInput(() => host({
    trails: [
      { runId: 'run-1', trail: trailFor() },
      { runId: 'run-1', trail: trailFor() },
    ],
  }), /unique/);
  expectInput(() => host({ trails: [{ runId: 'run-2', trail: trailFor('run-1') }] }), /no entry for its run/);
});

test('audit surface lists every trail with its product verification verdict', () => {
  const surface = host({
    trails: [
      { runId: 'run-2', trail: trailFor('run-2') },
      { runId: 'run-1', trail: JSON.parse(trailFor()) as Record<string, unknown> },
    ],
  });
  const listed = resultsOf(surface.handle({ method: 'GET', path: '/audit/trails' }));
  const trails = listed.trails as Array<Record<string, unknown>>;
  assert.deepEqual(trails.map((row) => row.runId), ['run-1', 'run-2']);
  assert.deepEqual(trails[0], {
    runId: 'run-1', entries: 4, verify: { ok: true, seq: 4 }, head: 4, status: 'completed',
  });
  assert.equal((trails[1]!.verify as Record<string, unknown>).ok, true);
});

test('audit surface serves the entries, the verdict and the product trace of one run', () => {
  const surface = host({ trails: [{ runId: 'run-1', trail: trailFor('run-1', true) }] });
  const detail = resultsOf(surface.handle({ method: 'GET', path: '/audit/trails/run-1' }));
  assert.equal(detail.runId, 'run-1');
  assert.deepEqual(detail.verify, { ok: true, seq: 5 });
  const entries = detail.entries as Array<Record<string, unknown>>;
  assert.equal(entries.length, 5);
  assert.deepEqual(entries.map((entry) => entry.seq), [1, 2, 3, 4, 5]);
  assert.equal(entries[1]!.type, 'workflow.step.started');
  assert.equal(entries[1]!.prev, entries[0]!.digest);
  assert.deepEqual(detail.trace, {
    runId: 'run-1',
    status: 'completed',
    startedSeq: 1,
    endedSeq: 5,
    spans: [{ stepId: 'fetch', startedSeq: 2, endedSeq: 4, status: 'completed', statusCode: 200 }],
    retries: 1,
  });
});

test('a tampered trail is still served and names the exact broken sequence position', () => {
  const surface = host({ trails: [{ runId: 'run-1', trail: tampered() }] });
  const listed = resultsOf(surface.handle({ method: 'GET', path: '/audit/trails' }));
  const row = (listed.trails as Array<Record<string, unknown>>)[0]!;
  assert.deepEqual(row.verify, { ok: false, seq: 2, reason: 'digest' });
  assert.equal(row.entries, 4);
  const detail = resultsOf(surface.handle({ method: 'GET', path: '/audit/trails/run-1' }));
  assert.deepEqual(detail.verify, { ok: false, seq: 2, reason: 'digest' });
  assert.equal((detail.entries as unknown[]).length, 4);
});

test('audit surface refuses unknown trails and unknown routes with the host input code', () => {
  const surface = host();
  for (const [method, path] of [
    ['GET', '/audit/trails/unknown'],
    ['GET', '/audit/trails/%E0%A4%A'],
    ['GET', '/audit/trails/run-1/extra'],
    ['GET', '/audit/trails/'],
    ['GET', '/audit/other'],
    ['POST', '/audit/trails'],
  ] as const) {
    const reply = surface.handle({ method, path });
    assert.equal(reply.status, 404, `${method} ${path}`);
    const body = reply.body as Record<string, unknown>;
    assert.equal(body.code, HOST_ERRORS.INPUT);
    assert.equal(body.retryable, false);
  }
  // The query string is parsed off the path, so a query on a known trail still resolves.
  assert.equal(resultsOf(surface.handle({ method: 'GET', path: '/audit/trails/run-1?at=2' })).runId, 'run-1');
  assert.equal(surface.handle({ path: '/audit/trails/run-1' }).status, 200, 'default method is GET');
});
