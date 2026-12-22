import test from 'node:test';
import assert from 'node:assert/strict';
import { SKILL_ERRORS } from '@agentix-e/operon-specs';
import {
  PLAYGROUND_ERRORS,
  createTransport,
  createLearnEntry,
  LEARN_REFUSALS,
  supportLabel,
  judgeCandidate,
} from '../dist/index.js';
import { startHost, ok } from './server.ts';
import type { Handler, Reply, TestServer } from './server.ts';
import type { LearnEntry } from '../dist/index.js';

const bad = (value: unknown): never => value as never;

const code = (expected: unknown) => (error: unknown): boolean => {
  const err = error as { code?: unknown; message?: unknown } | null | undefined;
  assert.equal(err?.code, expected, `expected ${String(expected)}, got ${String(err?.code)}: ${String(err?.message)}`);
  return true;
};

type Route = Reply | Handler;
type Routes = Record<string, Route>;

const candidate = (over: Record<string, unknown> = {}) => ({
  digest: 'cand-1abc',
  steps: [
    { kind: 'do', support: { yes: 3, total: 5 } },
    { kind: 'call', support: { yes: 5, total: 5 } },
  ],
  holdout: { with: 0.75, without: 0.5 },
  ...over,
});

function routesFor(over: Routes = {}): Routes {
  return {
    'GET /agents/agent-1/history': ok({ runs: [{ runId: 'run-1', lsn: 4, outcome: 'pass' }, { runId: 'run-2', lsn: 9 }] }),
    'POST /skills/candidates:induce': ok({ candidate: candidate() }),
    'POST /skills/cand-1abc:register': ok({ digest: 'cand-1abc' }),
    ...over,
  };
}

async function withEntry(
  fn: (ctx: { entry: LearnEntry; host: TestServer & { serve(handler: Handler): void }; routes: Routes }) => Promise<void>,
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
    const entry = createLearnEntry({ transport, agentId: 'agent-1' });
    await fn({ entry, host, routes });
  } finally {
    await host.close();
  }
}

test('support is a fraction and the three refusal codes are closed', () => {
  assert.deepEqual([...LEARN_REFUSALS], ['E_SKILL_NO_LIFT', 'E_SKILL_UNSAFE', 'E_SKILL_INCOMPLETE']);
  assert.equal(supportLabel({ yes: 3, total: 5 }), '3/5');
  assert.throws(() => supportLabel(null), code(PLAYGROUND_ERRORS.ENTRY));
  assert.throws(() => supportLabel({ yes: -1, total: 5 }), code(PLAYGROUND_ERRORS.ENTRY));
  assert.throws(() => supportLabel({ yes: 0, total: 0 }), code(PLAYGROUND_ERRORS.ENTRY));
  assert.throws(() => supportLabel({ yes: 6, total: 5 }), code(PLAYGROUND_ERRORS.ENTRY));
  assert.deepEqual(judgeCandidate({ holdout: { with: 0.5, without: 0.5 } }), { verdict: 'candidate', refusal: null });
  assert.deepEqual(judgeCandidate({ holdout: { with: 0.4, without: 0.5 } }), {
    verdict: 'refused', refusal: SKILL_ERRORS.E_SKILL_NO_LIFT,
  });
  assert.deepEqual(judgeCandidate({ holdout: { with: 0.9, without: 0.5 }, refusals: ['E_SKILL_UNSAFE'] }), {
    verdict: 'refused', refusal: 'E_SKILL_UNSAFE',
  });
});

test('learn entry validates its wiring and reads history', async () => {
  assert.throws(() => createLearnEntry({ transport: null as never, agentId: 'a' }), code(PLAYGROUND_ERRORS.CONFIG));
  assert.throws(() => createLearnEntry(bad(null)), code(PLAYGROUND_ERRORS.CONFIG));
  await withEntry(async ({ entry, host, routes }) => {
    await assert.rejects(async () => createLearnEntry({ transport: createTransport({ baseUrl: host.url, fetchImpl: async () => new Response('{}') }), agentId: '' }), code(PLAYGROUND_ERRORS.ENTRY));
    const runs = await entry.listHistory();
    assert.deepEqual(runs.map((r) => r.runId), ['run-1', 'run-2']);
    assert.equal(runs[0]!.outcome, 'pass');
    assert.equal(runs[1]!.outcome, null);
    assert.equal(host.requests.at(-1)!.query.afterLsn, '0');
    await entry.listHistory({ afterLsn: 4 });
    assert.equal(host.requests.at(-1)!.query.afterLsn, '4');
    assert.equal(entry.getState().phase, 'history');

    await assert.rejects(entry.listHistory({ afterLsn: -1 }), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.listHistory({ afterLsn: 1.5 }), code(PLAYGROUND_ERRORS.ENTRY));
    routes['GET /agents/agent-1/history'] = ok({ runs: 'no' });
    await assert.rejects(entry.listHistory(), code(PLAYGROUND_ERRORS.ENTRY));
    routes['GET /agents/agent-1/history'] = ok({ runs: ['odd'] });
    await assert.rejects(entry.listHistory(), code(PLAYGROUND_ERRORS.ENTRY));
    routes['GET /agents/agent-1/history'] = ok({ runs: [{ runId: '', lsn: 1 }] });
    await assert.rejects(entry.listHistory(), code(PLAYGROUND_ERRORS.ENTRY));
    routes['GET /agents/agent-1/history'] = ok({ runs: [{ runId: 'r', lsn: -1 }] });
    await assert.rejects(entry.listHistory(), code(PLAYGROUND_ERRORS.ENTRY));
    routes['GET /agents/agent-1/history'] = ok({ runs: [{ runId: 'r', lsn: 1, outcome: '' }] });
    await assert.rejects(entry.listHistory(), code(PLAYGROUND_ERRORS.ENTRY));
    routes['GET /agents/agent-1/history'] = { status: 200, body: { results: [], applied: 0, degraded: false, checks: {}, explain: {} } };
    await assert.rejects(entry.listHistory(), code(PLAYGROUND_ERRORS.ENTRY));
  });
});

test('select dedupes, preserves order and refuses bad selections', async () => {
  await withEntry(async ({ entry }) => {
    assert.throws(() => entry.select(bad('nope')), code(PLAYGROUND_ERRORS.ENTRY));
    assert.throws(() => entry.select(bad([])), code(PLAYGROUND_ERRORS.ENTRY));
    assert.throws(() => entry.select(['run-1', '']), code(PLAYGROUND_ERRORS.ENTRY));
    assert.deepEqual(entry.select(['run-2', 'run-1', 'run-2']), ['run-2', 'run-1']);
  });
});

test('induce returns per-step support, holdout lift and a verdict', async () => {
  await withEntry(async ({ entry, host, routes }) => {
    await assert.rejects(entry.induce(), code(PLAYGROUND_ERRORS.ENTRY), 'nothing selected');
    assert.deepEqual(entry.select(['run-1', 'run-2']), ['run-1', 'run-2']);
    await assert.rejects(entry.induce(bad({ context: 'x' })), code(PLAYGROUND_ERRORS.ENTRY));

    const out = await entry.induce({ context: { domain: 'refund' } });
    assert.equal(out.verdict, 'candidate');
    assert.equal(out.refusal, null);
    assert.equal((out.candidate as { lift?: unknown }).lift, 0.25);
    assert.deepEqual((out.candidate as { steps: { supportLabel?: unknown }[] }).steps.map((s) => s.supportLabel), ['3/5', '5/5']);
    assert.equal((out.candidate as { steps: { kind?: unknown }[] }).steps[0]!.kind, 'do');
    assert.deepEqual((out.candidate as { refusals?: unknown }).refusals, []);
    assert.deepEqual((out.candidate as { contexts?: unknown }).contexts, []);
    const sent = host.requests[0]!;
    assert.deepEqual(sent.body, { runIds: ['run-1', 'run-2'], context: { domain: 'refund' } });
    assert.match(sent.headers['idempotency-key'] as string, /^induce:[0-9a-f]{8}$/);

    routes['POST /skills/candidates:induce'] = ok({
      candidate: candidate({ refusals: ['E_SKILL_UNSAFE'], contexts: ['refund'] }),
    });
    const unsafe = await entry.induce();
    assert.equal(unsafe.verdict, 'refused');
    assert.equal(unsafe.refusal, 'E_SKILL_UNSAFE');
    assert.deepEqual((unsafe.candidate as { contexts?: unknown }).contexts, ['refund']);

    routes['POST /skills/candidates:induce'] = ok({ candidate: candidate({ holdout: { with: 0.5, without: 0.75 } }) });
    const negative = await entry.induce();
    assert.equal(negative.verdict, 'refused');
    assert.equal(negative.refusal, SKILL_ERRORS.E_SKILL_NO_LIFT);
  });
});

test('induce refuses malformed candidates', async () => {
  const cases: [Route, unknown][] = [
    [{ status: 200, body: { nope: true } }, PLAYGROUND_ERRORS.ENVELOPE],
    [ok({}), PLAYGROUND_ERRORS.ENTRY],
    [ok({ candidate: [] }), PLAYGROUND_ERRORS.ENTRY],
    [ok({ candidate: candidate({ digest: '' }) }), PLAYGROUND_ERRORS.ENTRY],
    [ok({ candidate: candidate({ steps: 'no' }) }), PLAYGROUND_ERRORS.ENTRY],
    [ok({ candidate: candidate({ steps: ['odd'] }) }), PLAYGROUND_ERRORS.ENTRY],
    [ok({ candidate: candidate({ steps: [{ kind: 'do' }] }) }), PLAYGROUND_ERRORS.ENTRY],
    [ok({ candidate: candidate({ steps: [{ kind: '', support: { yes: 0, total: 1 } }] }) }), PLAYGROUND_ERRORS.ENTRY],
    [ok({ candidate: candidate({ steps: [{ support: { yes: 0, total: 1 } }] }) }), PLAYGROUND_ERRORS.ENTRY],
    [ok({ candidate: candidate({ steps: [{ kind: 'do', support: { yes: 9, total: 1 } }] }) }), PLAYGROUND_ERRORS.ENTRY],
    [ok({ candidate: candidate({ holdout: null }) }), PLAYGROUND_ERRORS.ENTRY],
    [ok({ candidate: candidate({ holdout: { with: 1.5, without: 0.5 } }) }), PLAYGROUND_ERRORS.ENTRY],
    [ok({ candidate: candidate({ holdout: { with: undefined, without: 0.5 } }) }), PLAYGROUND_ERRORS.ENTRY],
    [ok({ candidate: candidate({ holdout: { with: 0.5, without: 'x' } }) }), PLAYGROUND_ERRORS.ENTRY],
    [ok({ candidate: candidate({ refusals: 'E_SKILL_UNSAFE' }) }), PLAYGROUND_ERRORS.ENTRY],
    [ok({ candidate: candidate({ contexts: 'x' }) }), PLAYGROUND_ERRORS.ENTRY],
  ];
  for (const [response, expected] of cases) {
    await withEntry(async ({ entry, routes }) => {
      routes['GET /agents/agent-1/history'] = ok({ runs: [{ runId: 'run-1', lsn: 1 }] });
      entry.select(['run-1']);
      await assert.rejects(entry.induce(), code(expected), JSON.stringify(response).slice(0, 80));
    }, { 'POST /skills/candidates:induce': response });
  }
});

test('register needs a candidate with lift, a human review token and holdout evidence', async () => {
  await withEntry(async ({ entry, host, routes }) => {
    await assert.rejects(entry.register(bad({ reviewToken: 't', evidence: { with: 1 } })), code(PLAYGROUND_ERRORS.ENTRY));
    entry.select(['run-1']);
    await entry.induce();
    await assert.rejects(entry.register(bad({ evidence: { holdout: { with: 0.75, without: 0.5 } } })), code(PLAYGROUND_ERRORS.REVIEW_TOKEN));
    await assert.rejects(entry.register(bad({ reviewToken: '', evidence: { with: 1 } })), code(PLAYGROUND_ERRORS.REVIEW_TOKEN));
    await assert.rejects(entry.register(bad({ reviewToken: 'tok' })), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.register({ reviewToken: 'tok', evidence: {} }), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.register(bad({ reviewToken: 'tok', evidence: [] })), code(PLAYGROUND_ERRORS.ENTRY));

    const evidence = { holdout: { with: 0.75, without: 0.5 } };
    const registered = await entry.register({ reviewToken: 'tok', evidence });
    assert.equal(registered.digest, 'cand-1abc');
    assert.equal(registered.verified, true);
    const sent = host.requests.at(-1)!;
    assert.deepEqual(sent.body, { reviewToken: 'tok', evidence });
    assert.equal(entry.getState().verdict, 'registered');

    routes['POST /skills/cand-1abc:register'] = ok({ digest: 'cand-other' });
    entry.select(['run-1']);
    await entry.induce();
    const other = await entry.register({ reviewToken: 'tok', evidence });
    assert.equal(other.verified, false);

    routes['POST /skills/cand-1abc:register'] = ok({});
    await assert.rejects(entry.register({ reviewToken: 'tok', evidence }), code(PLAYGROUND_ERRORS.ENTRY));

    routes['POST /skills/candidates:induce'] = ok({ candidate: candidate({ refusals: ['E_SKILL_INCOMPLETE'] }) });
    await entry.induce();
    await assert.rejects(entry.register({ reviewToken: 'tok', evidence }), code(PLAYGROUND_ERRORS.ENTRY));
  });
});
