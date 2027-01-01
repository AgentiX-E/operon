import test from 'node:test';
import assert from 'node:assert/strict';
import { HOST_ERRORS, createSkillLearnHost } from '../dist/index.js';

const dig = 'sha256:candidate-1';

const host = (over: Record<string, unknown> = {}) => createSkillLearnHost({
  runs: [
    { runId: 'run-1', lsn: 1, outcome: 'completed' },
    { runId: 'run-2', lsn: 2 },
  ],
  candidate: {
    digest: dig,
    steps: [
      { kind: 'get', support: { yes: 2, total: 2 } },
      { kind: 'post', support: { yes: 1, total: 2 } },
    ],
    holdout: { with: 0.75, without: 0.5 },
    refusals: ['E_SKILL_NO_LIFT'],
    contexts: ['refunds'],
  },
  reviewToken: 'token-123',
  ...over,
});

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
const expectInput = (fn: () => unknown, message?: RegExp): void => {
  assert.throws(fn, (error: unknown) => {
    assert.equal(codeOf(error), HOST_ERRORS.INPUT);
    if (message) assert.match((error as Error).message, message);
    return true;
  });
};
const envelopeOf = (reply: { status: number; body: unknown }): {
  results: readonly Record<string, unknown>[];
} => {
  assert.equal(reply.status, 200);
  const body = reply.body as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), ['applied', 'checks', 'degraded', 'explain', 'results']);
  return body as never;
};

test('learn host options are validated once at construction', () => {
  expectInput(() => createSkillLearnHost(null as never), /options/);
  expectInput(() => host({ runs: null }), /runs/);
  expectInput(() => host({ runs: [null] }), /object/);
  expectInput(() => host({ runs: [{ runId: '', lsn: 1 }] }), /runId/);
  expectInput(() => host({ runs: [{ runId: 'a', lsn: 1 }, { runId: 'a', lsn: 2 }] }), /unique/);
  expectInput(() => host({ runs: [{ runId: 'a', lsn: 0 }] }), /lsn/);
  expectInput(() => host({ runs: [{ runId: 'a', lsn: 1, outcome: 5 }] }), /outcome/);
  expectInput(() => host({ candidate: null }), /candidate/);
  expectInput(() => host({ candidate: { digest: '', steps: [] } }), /digest/);
  expectInput(() => host({ candidate: { digest: dig, steps: [] } }), /steps/);
  expectInput(() => host({ candidate: { digest: dig, steps: [null] } }), /step/);
  expectInput(() => host({ candidate: { digest: dig, steps: [{ kind: '', support: { yes: 0, total: 1 } }] } }), /kind/);
  expectInput(() => host({ candidate: { digest: dig, steps: [{ kind: 'get', support: null }] } }), /support/);
  expectInput(() => host({ candidate: { digest: dig, steps: [{ kind: 'get', support: { yes: 1, total: 0 } }] } }), /total/);
  expectInput(() => host({ candidate: { digest: dig, steps: [{ kind: 'get', support: { yes: 2, total: 1 } }] } }), /yes/);
  expectInput(() => host({ candidate: { digest: dig, steps: [{ kind: 'get', support: { yes: 1, total: 1 } }], holdout: null } }), /holdout/);
  expectInput(() => host({ candidate: { digest: dig, steps: [{ kind: 'get', support: { yes: 1, total: 1 } }], holdout: { with: 2, without: 0 } } }), /rate/);
  expectInput(() => host({ candidate: { digest: dig, steps: [{ kind: 'get', support: { yes: 1, total: 1 } }], holdout: { with: 1, without: 0 }, refusals: [5] } }), /refusals/);
  expectInput(() => host({ candidate: { digest: dig, steps: [{ kind: 'get', support: { yes: 1, total: 1 } }], holdout: { with: 1, without: 0 }, contexts: [5] } }), /contexts/);
  expectInput(() => host({ reviewToken: '' }), /reviewToken/);
  // Defaults: absent outcome is null, absent refusals/contexts are empty.
  const defaulted = createSkillLearnHost({
    runs: [{ runId: 'r', lsn: 3 }],
    candidate: { digest: dig, steps: [{ kind: 'get', support: { yes: 0, total: 1 } }], holdout: { with: 0.5, without: 0.5 } },
    reviewToken: 't',
  });
  const history = envelopeOf(defaulted.handle({
    method: 'GET', path: '/agents/agent-1/history', query: { afterLsn: '0' },
  }));
  assert.deepEqual(history.results[0]!.runs, [{ runId: 'r', lsn: 3, outcome: null }]);
  const induced = envelopeOf(defaulted.handle({
    method: 'POST', path: '/skills/candidates:induce', body: { runIds: ['r'], context: null },
  }));
  const candidate = induced.results[0]!.candidate as Record<string, unknown>;
  assert.deepEqual(candidate.refusals, []);
  assert.deepEqual(candidate.contexts, []);
});

test('history returns runs past the cursor and rejects malformed lookups', () => {
  const h = host();
  const all = envelopeOf(h.handle({ method: 'GET', path: '/agents/agent-1/history', query: { afterLsn: '0' } }));
  assert.deepEqual(all.results[0]!.runs, [
    { runId: 'run-1', lsn: 1, outcome: 'completed' },
    { runId: 'run-2', lsn: 2, outcome: null },
  ]);
  const past = envelopeOf(h.handle({ method: 'GET', path: '/agents/agent-1/history', query: { afterLsn: '1' } }));
  assert.deepEqual(past.results[0]!.runs, [{ runId: 'run-2', lsn: 2, outcome: null }]);
  expectInput(() => h.handle({ method: 'GET', path: '/agents//history', query: { afterLsn: '0' } }), /agent id/);
  expectInput(() => h.handle({ method: 'GET', path: '/agents/agent-1/history' }), /afterLsn/);
  expectInput(() => h.handle({ method: 'GET', path: '/agents/agent-1/history', query: { afterLsn: '-1' } }), /afterLsn/);
  expectInput(() => h.handle({ method: 'GET', path: '/agents/agent-1/history', query: { afterLsn: '1.5' } }), /afterLsn/);
});

test('induce returns the candidate and validates the selected runs', () => {
  const h = host();
  const reply = envelopeOf(h.handle({
    method: 'POST', path: '/skills/candidates:induce', body: { runIds: ['run-1'], context: { note: 'x' } },
  }));
  const candidate = reply.results[0]!.candidate as Record<string, unknown>;
  assert.equal(candidate.digest, dig);
  assert.equal((candidate.steps as unknown[]).length, 2);
  assert.deepEqual(candidate.holdout, { with: 0.75, without: 0.5 });
  expectInput(() => h.handle({ method: 'POST', path: '/skills/candidates:induce' }), /body/);
  expectInput(() => h.handle({ method: 'POST', path: '/skills/candidates:induce', body: { runIds: [] } }), /runId/);
  expectInput(() => h.handle({ method: 'POST', path: '/skills/candidates:induce', body: { runIds: ['nope'] } }), /unknown run/);
  expectInput(() => h.handle({ method: 'POST', path: '/skills/candidates:induce', body: { runIds: ['run-1'], context: [] } }), /context/);
});

test('register needs the review token, the candidate digest and non-empty evidence', () => {
  const h = host();
  const path = `/skills/${dig}:register`;
  const wrong = h.handle({ method: 'POST', path, body: { reviewToken: 'nope', evidence: { holdout: {} } } });
  assert.equal(wrong.status, 403);
  assert.equal((wrong.body as Record<string, unknown>).code, HOST_ERRORS.REVIEW);
  const unknown = h.handle({ method: 'POST', path: '/skills/other:register', body: {} });
  assert.equal(unknown.status, 404);
  // Missing or empty evidence is refused before registration is recorded.
  assert.throws(
    () => h.handle({ method: 'POST', path, body: { reviewToken: 'token-123', evidence: {} } }),
    (error: unknown) => codeOf(error) === HOST_ERRORS.INPUT && /evidence/.test((error as Error).message),
  );
  assert.throws(
    () => h.handle({ method: 'POST', path, body: null }),
    (error: unknown) => codeOf(error) === HOST_ERRORS.INPUT && /body/.test((error as Error).message),
  );
  const ok = envelopeOf(h.handle({
    method: 'POST', path, body: { reviewToken: 'token-123', evidence: { holdout: { with: 0.75, without: 0.5 } } },
  }));
  assert.deepEqual(ok.results[0], { digest: dig, registered: true });
  const other = h.handle({ method: 'GET', path: '/skills/unknown' });
  assert.equal(other.status, 404);
  assert.equal((other.body as Record<string, unknown>).code, HOST_ERRORS.INPUT);
  const defaults = h.handle({});
  assert.equal(defaults.status, 404);
});
