import test from 'node:test';
import assert from 'node:assert/strict';
import { agent as __agent, skills as __skills } from '@agentix-e/operon-runtime';
import {
  HOST_ERRORS, HostError, createSessionHost, createSkillsPlaneHost, createVisionHost,
} from '../dist/index.js';

const visionProvider = (id = 'stub-vision') => ({
  id,
  contract: 'operon.vision.text/1',
  kind: 'custom',
  capabilities: ['caption'],
  annotate: async (_input: unknown, request: { tasks: string[] }) => ({
    schema: 'operon.vision.annotation/1',
    providerId: id,
    capabilities: request.tasks,
    caption: `seen by ${id}`,
  }),
});

const ARTICLE = {
  kind: 'article',
  source: 'https://example.test/orders',
  title: 'Order guide',
  text: [
    '# Order guide',
    '',
    'Fetch the orders from the API endpoint.',
    '',
    'Read the order fields carefully.',
    '',
    'Report the summary to the user.',
    '',
  ].join('\n'),
};

const hostError = (code: string) => (error: unknown): boolean =>
  error instanceof HostError && error.code === code && error.message.length > 0;

test('vision host annotates through injected custom providers and refuses bad options', async () => {
  const defaulted = createVisionHost();
  assert.deepEqual([...defaulted.providerIds], []);
  const host = createVisionHost({ providers: [visionProvider('local-vlm')] });
  assert.deepEqual([...host.providerIds], ['local-vlm']);
  const outcome = await host.annotate(
    { kind: 'image', source: { url: 'https://example.test/shot.png' } },
    { tasks: ['caption'] },
  );
  assert.equal(outcome.status, 'ready');
  assert.equal(outcome.providerId, 'local-vlm');
  assert.equal(outcome.annotation?.caption, 'seen by local-vlm');

  const empty = createVisionHost({});
  assert.deepEqual([...empty.providerIds], []);
  const absent = await empty.annotate(
    { kind: 'image', source: { url: 'https://example.test/shot.png' } },
    { tasks: ['caption'] },
  );
  assert.equal(absent.status, 'absent');

  const tuned = createVisionHost({
    providers: [visionProvider('ranked')],
    loadTimeoutMs: 1500,
    taskTimeoutMs: 2500,
    ranker: (candidates: readonly unknown[]) => candidates,
  });
  assert.deepEqual([...tuned.providerIds], ['ranked']);

  const hostileProvider = {
    annotate: async () => null,
    get id(): string {
      throw 'raw provider failure';
    },
  };
  assert.throws(
    () => createVisionHost({ providers: [hostileProvider] }),
    hostError(HOST_ERRORS.INPUT),
    'a provider that throws a raw value maps to E_HOST_INPUT',
  );

  for (const bad of [
    null, 5, 'x', [], { providers: [visionProvider('a'), visionProvider('a')] },
    { providers: 'x' }, { bogus: 1 }, { loadTimeoutMs: 0 },
  ]) {
    assert.throws(() => createVisionHost(bad as never), hostError(HOST_ERRORS.INPUT), JSON.stringify(bad));
  }
});

test('skills plane host wires a default wiki with injected providers and closed options', async () => {
  const emptyPlane = createSkillsPlaneHost();
  assert.equal(emptyPlane.searchWiki({ q: 'nothing' }).hits.length, 0);
  const providedWiki = new __skills.SkillWiki();
  const withWiki = createSkillsPlaneHost({ wiki: providedWiki });
  assert.equal(withWiki.searchWiki({ q: 'nothing' }).topK, 5);
  const plane = createSkillsPlaneHost({
    platform: 'demo',
    category: 'orders',
    approve: true,
    lift: { withSkill: 1, without: 0 },
    visionProvider: visionProvider('host-vision'),
  });
  const imported = await plane.importResource({ resource: ARTICLE, actor: 'demo', query: 'orders' });
  assert.equal(imported.ok, true);
  const search = plane.searchWiki({ q: 'orders', topK: 3 });
  assert.equal(search.hits.length >= 1, true);
  const vision = await plane.annotateVision({
    image: { kind: 'image', source: { url: 'https://example.test/shot.png' } },
    tasks: ['caption'],
  });
  assert.equal(vision.status, 'ready');
  assert.equal(vision.providerId, 'host-vision');
  const validated = plane.validateSkill({
    text: '---\nname: demo-skill\ndescription: Fetch orders\n---\n\n1. Fetch orders\n2. Report summary\n',
  });
  assert.equal(validated.ok, true);
  assert.throws(() => createSkillsPlaneHost({ bogus: true }), hostError(HOST_ERRORS.INPUT));
  assert.throws(() => createSkillsPlaneHost(null as never), hostError(HOST_ERRORS.INPUT));
  assert.throws(() => createSkillsPlaneHost('x' as never), hostError(HOST_ERRORS.INPUT));
  assert.throws(() => createSkillsPlaneHost([] as never), hostError(HOST_ERRORS.INPUT));
  assert.equal(providedWiki.list().length, 0);
});

test('session host replays scripted two-turn sessions and refuses malformed turns', async () => {
  const requests: Record<string, unknown>[] = [];
  const memory = {
    provider: {
      recall: async (request: Record<string, unknown>) => {
        requests.push(request);
        return { items: [{ id: 'm1', text: 'orders live in the warehouse' }] };
      },
    },
    issueTicket: async () => ({ schema: 'operon.memory.ticket/1', token: 'ticket' }),
  };
  const host = createSessionHost({ memory });
  const turns = await host.runTurns('demo-session', [
    { role: 'user', text: 'Where are the orders?' },
    { role: 'assistant', text: 'They live in the warehouse.' },
  ]);
  assert.equal(turns.length, 2);
  assert.equal((turns[0] as { ordinal: number }).ordinal, 0);
  assert.equal((turns[1] as { ordinal: number }).ordinal, 1);
  const summary = host.summary('demo-session') as { turns: number; nextOrdinal: number };
  assert.equal(summary.turns, 2);
  assert.equal(summary.nextOrdinal, 2);
  const recalled = await host.recall({ sessionId: 'demo-session', query: 'warehouse', scope: 'session' }) as {
    recalled: { items: unknown[] };
  };
  assert.equal(recalled.recalled.items.length, 1);
  assert.equal((requests[0]!.context as { sessionId: string }).sessionId, 'demo-session');
  const empty = host.summary('unknown-session') as { turns: number };
  assert.equal(empty.turns, 0);

  const manual = await host.turn({ sessionId: 'manual-session', role: 'user', text: 'third turn' }) as {
    ordinal: number;
  };
  assert.equal(manual.ordinal, 0);
  const ledger = __agent.createSessionLedger();
  const shared = createSessionHost({ ledger, memory: null });
  const sharedTurns = await shared.runTurns('shared-session', [{ role: 'user', text: 'hi' }]);
  assert.equal(sharedTurns.length, 1);
  assert.equal((shared.summary('shared-session') as { turns: number }).turns, 1);

  await assert.rejects(host.runTurns('', []), hostError(HOST_ERRORS.INPUT));
  await assert.rejects(host.runTurns('s', {} as never), hostError(HOST_ERRORS.INPUT));
  await assert.rejects(host.runTurns('s', [null as never]), hostError(HOST_ERRORS.INPUT));
  await assert.rejects(host.runTurns('s', [{ role: 5, text: 'x' } as never]), hostError(HOST_ERRORS.INPUT));
  await assert.rejects(host.runTurns('s', [{ role: 'user', text: 5 } as never]), hostError(HOST_ERRORS.INPUT));
  assert.throws(() => createSessionHost({ bogus: 1 } as never), hostError(HOST_ERRORS.INPUT));
  assert.throws(() => createSessionHost(null as never), hostError(HOST_ERRORS.INPUT));
  assert.throws(() => createSessionHost(5 as never), hostError(HOST_ERRORS.INPUT));
  assert.throws(() => createSessionHost([] as never), hostError(HOST_ERRORS.INPUT));
});
