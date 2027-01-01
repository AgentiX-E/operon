import test from 'node:test';
import assert from 'node:assert/strict';
import { workflow as W } from '@agentix-e/operon-runtime';
import {
  HOST_ERRORS,
  createAuditSurfaceHost,
  createBuildSurfaceHost,
  createResourceIngestHost,
  createSkillImproveHost,
  createSkillLearnHost,
  createTaskRunSurfaceHost,
} from '../dist/index.js';
import type { ResourceSource } from '../dist/index.js';

// A request that arrives from an untyped host can carry any JSON value in its
// route fields. Every surface answers such a request with its typed refusal
// (never an untyped TypeError), exactly like a request without a path.

const { createWorkflowAudit, exportWorkflowAudit } = W;

const trail = (): string => {
  const audit = createWorkflowAudit();
  audit.append({ type: 'workflow.run.started', runId: 'run-1' });
  audit.append({ type: 'workflow.run.completed', runId: 'run-1' });
  return exportWorkflowAudit(audit);
};

const resources: Record<string, ResourceSource> = {
  'memory://handbook/refund-policy': {
    kind: 'doc',
    text: '## get\nReads the policy.\n\n## post\nWrites the decision.',
  },
};

type Surface = { handle(request: unknown): { status: number; body: unknown } };
type Route = { method: 'GET' | 'POST'; path: string; query?: Record<string, string>; body?: unknown };

const surfaces = (): Array<[string, Surface, Route]> => [
  ['task-run', createTaskRunSurfaceHost({
    runs: [{
      runId: 'run-1',
      task: 'summarise the open tickets',
      status: 'completed',
      steps: [{ index: 1, kind: 'model', name: 'deepseek-chat', ok: true }],
      result: { ok: true, text: 'done' },
    }],
  } as never), { method: 'GET', path: '/task-runs' }],
  ['audit', createAuditSurfaceHost({
    trails: [{ runId: 'run-1', trail: trail() }],
  } as never), { method: 'GET', path: '/audit/trails' }],
  ['build', createBuildSurfaceHost({
    agentId: 'agent-1',
    sessionId: 'sess-1',
    runs: [{
      runId: 'run-1',
      goal: 'triage open tickets',
      usedTokens: 1200,
      steps: [{ path: '/do/0', kind: 'do' }],
      diagnostics: { items: [], repairRounds: 0, repairExhausted: false, unresolvedTools: [] },
      definitionDigest: 'sha256:def-1',
      generations: [{ g: 1, verdict: 'met' }],
      planDiffs: {},
    }],
  } as never), { method: 'GET', path: '/runs/run-1/diagnostics' }],
  ['skill-improve', createSkillImproveHost({
    digest: 'sha256:skill-1',
    failures: ['run-1'],
    proposal: { editId: 'edit-1', ops: [{ op: 'replace', path: 'steps.0.operationId' }], stepsBefore: 4, stepsAfter: 4 },
    trials: [
      { baseline: 0.5, candidate: 0.75 }, { baseline: 0.5, candidate: 0.75 }, { baseline: 0.5, candidate: 0.75 },
      { baseline: 0.5, candidate: 0.75 }, { baseline: 0.5, candidate: 0.75 },
    ],
    newDigest: 'sha256:skill-v2',
  } as never), { method: 'POST', path: '/skills/sha256:skill-1/edits/edit-1:evaluate', body: { trials: 5 } }],
  ['skill-learn', createSkillLearnHost({
    runs: [{ runId: 'run-1', lsn: 1, outcome: 'completed' }],
    candidate: {
      digest: 'sha256:candidate-1',
      steps: [{ kind: 'get', support: { yes: 1, total: 1 } }],
      holdout: { with: 0.75, without: 0.5 },
      refusals: [],
      contexts: ['refunds'],
    },
    reviewToken: 'token-123',
  } as never), { method: 'GET', path: '/agents/agent-1/history', query: { afterLsn: '0' } }],
  ['resource-ingest', createResourceIngestHost({
    resources,
    registry: ['get', 'post'],
    holdout: { withSkill: 0.75, without: 0.5 },
    sandbox: { tier: 'S1', exitCode: 0, stdoutDigest: 'sha256:stdout' },
  } as never), { method: 'GET', path: '/skills/resources' }],
];

const malformedPaths: readonly unknown[] = [123, {}, [], true, { toString: () => '/task-runs' }];

test('every host surface answers a malformed path with its typed refusal instead of throwing', () => {
  for (const [name, surface, route] of surfaces()) {
    // Sanity: the well-formed route answers 200 on every surface.
    assert.equal(surface.handle(route).status, 200, `${name} well-formed route`);
    for (const path of malformedPaths) {
      let reply: { status: number; body: unknown };
      assert.doesNotThrow(() => {
        reply = surface.handle({ method: 'GET', path });
      }, `${name} threw on path ${String(path)}`);
      assert.equal(reply!.status, 404, `${name} path ${String(path)} status`);
      const body = reply!.body as Record<string, unknown>;
      assert.equal(body.code, HOST_ERRORS.INPUT, `${name} path ${String(path)} code`);
    }
    // A non-string method is a request for a route that does not exist.
    const reply = surface.handle({ method: 123, path: route.path, query: route.query });
    assert.equal(reply.status, 404, `${name} method`);
    assert.equal((reply.body as Record<string, unknown>).code, HOST_ERRORS.INPUT, `${name} method code`);
    // Any JSON request, even a primitive, is refused rather than thrown.
    for (const raw of [null, undefined, 7, 'text', true]) {
      assert.doesNotThrow(() => surface.handle(raw), `${name} request ${String(raw)}`);
    }
  }
});

test('build surface ignores a malformed query instead of spreading it', () => {
  const [, build] = surfaces().find(([name]) => name === 'build')!;
  const reply = build.handle({ method: 'GET', path: '/runs/run-1/diagnostics', query: 'generation=2' });
  assert.equal(reply.status, 200);
  const body = reply.body as { results: unknown[] };
  assert.equal(body.results.length, 1);
});
