import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePerceptionEnvelope } from '@agentix-e/operon-specs';
import {
  NODE_ERRORS, NODE_PROACTIVE_DEFAULTS, NODE_PROACTIVE_ERRORS, NODE_PROACTIVE_KIND,
  NODE_PROACTIVE_SPOKEN_KIND, createNodeProactiveAuthority, createNodeStorage, hash,
  nodeProactiveConsultInvalid, nodeProactiveSpokenInvalid,
} from '../dist/index.js';
import type { NodeProactiveAuthorityOptions } from '../dist/index.js';

const envelopeBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 'operon.perception/1',
  tick: 1,
  url: 'https://example.test/app',
  title: 'App',
  visibility: 'full',
  text: 'deploy status ready',
  truncated: false,
  changes: {
    text: { added: ['deploy status ready'], removed: [], updated: [] },
    controls: [{ ref: 'c1', name: 'deploy' }, { ref: 'c2', name: 'status', value: 'ready' }],
  },
  keyframe: null,
  signals: { domChanged: true, frameChanged: false, nodeCount: 5, htmlBytes: 128 },
  ...overrides,
});

const envelope = (overrides: Record<string, unknown> = {}) =>
  normalizePerceptionEnvelope(envelopeBody(overrides), hash);

const request = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 'operon.proactive.request/1',
  sessionId: 'session-a',
  envelope: envelope(),
  message: 'open loop: deploy status ready',
  confidence: 0.9,
  ...overrides,
});

const opId = (n: number): string => n.toString(16).padStart(64, '0');
const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

const countingStorage = () => {
  const storage = createNodeStorage();
  const calls = { append: 0 };
  return {
    calls,
    storage: {
      append: (req: Parameters<typeof storage.append>[0]) => {
        calls.append += 1;
        return storage.append(req);
      },
      position: () => storage.position(),
    },
    raw: storage,
  };
};

const authorityWith = (extra: Record<string, unknown> = {}) => {
  const base = countingStorage();
  const authority = createNodeProactiveAuthority({ storage: base.storage, ...extra });
  return { authority, calls: base.calls, raw: base.raw };
};

test('createNodeProactiveAuthority validates its closed options eagerly', () => {
  assert.equal(NODE_PROACTIVE_DEFAULTS.minConfidence, 0.8);
  assert.equal(NODE_PROACTIVE_DEFAULTS.openLoopMarker, 'open loop:');
  assert.equal(NODE_PROACTIVE_KIND, 'proactive.decision');
  assert.equal(NODE_PROACTIVE_SPOKEN_KIND, 'proactive.spoken');
  const storage = createNodeStorage();
  const config = (error: unknown): boolean => {
    assert.equal(codeOf(error), NODE_ERRORS.CONFIG);
    return true;
  };
  assert.throws(() => createNodeProactiveAuthority(null), config);
  assert.throws(() => createNodeProactiveAuthority({ storage, extra: 1 }), config);
  assert.throws(() => createNodeProactiveAuthority({}), config);
  assert.throws(() => createNodeProactiveAuthority({ storage: { append: () => null } }), config);
  assert.throws(() => createNodeProactiveAuthority({ storage, memory: 5 }), config);
  assert.throws(() => createNodeProactiveAuthority({ storage, memory: { provider: {}, issueTicket: 1 } }), config);
  assert.throws(() => createNodeProactiveAuthority({ storage, epoch: -1 }), config);
  assert.throws(() => createNodeProactiveAuthority({ storage, maxCached: 1.5 }), config);
  assert.throws(() => createNodeProactiveAuthority({ storage, minConfidence: 2 }), config);
  assert.throws(() => createNodeProactiveAuthority({ storage, minTermCoverage: -0.1 }), config);
  assert.throws(() => createNodeProactiveAuthority({ storage, requireOpenLoop: 'yes' }), config);
  assert.throws(() => createNodeProactiveAuthority({ storage, limit: 0 }), config);
});

test('consult and spoken body validators report the first offending field', () => {
  const valid = { opId: opId(1), request: request() };
  assert.equal(nodeProactiveConsultInvalid(valid), null);
  assert.equal(nodeProactiveConsultInvalid({ ...valid, expectedAuthority: 2 }), null);
  assert.equal(typeof nodeProactiveConsultInvalid(null), 'string');
  assert.equal(typeof nodeProactiveConsultInvalid({ ...valid, extra: 1 }), 'string');
  assert.equal(typeof nodeProactiveConsultInvalid({ ...valid, opId: 'XY' }), 'string');
  assert.equal(typeof nodeProactiveConsultInvalid({ ...valid, expectedAuthority: -1 }), 'string');
  assert.equal(typeof nodeProactiveConsultInvalid({ ...valid, expectedAuthority: 1.5 }), 'string');
  assert.equal(typeof nodeProactiveConsultInvalid({ opId: opId(1) }), 'string');
  const digest = 'a'.repeat(64);
  assert.equal(nodeProactiveSpokenInvalid({ envelopeDigest: digest }), null);
  assert.equal(nodeProactiveSpokenInvalid({
    sessionId: 'session-a', envelopeDigest: digest, loopDigest: digest, expectedAuthority: 0,
  }), null);
  assert.equal(typeof nodeProactiveSpokenInvalid(null), 'string');
  assert.equal(typeof nodeProactiveSpokenInvalid({ envelopeDigest: digest, extra: 1 }), 'string');
  assert.equal(typeof nodeProactiveSpokenInvalid({ envelopeDigest: digest, sessionId: 'a b' }), 'string');
  assert.equal(typeof nodeProactiveSpokenInvalid({ envelopeDigest: 'zz' }), 'string');
  assert.equal(typeof nodeProactiveSpokenInvalid({ envelopeDigest: digest, loopDigest: 'zz' }), 'string');
  assert.equal(typeof nodeProactiveSpokenInvalid({ envelopeDigest: digest, expectedAuthority: -2 }), 'string');
});

test('decide commits four closed states and folds speak into the spoken ledger', async () => {
  const { authority, calls, raw } = authorityWith();
  assert.equal(await authority.authority(), 0);

  const low = await authority.decide({
    opId: opId(1), request: request({ confidence: 0.1 }),
  });
  assert.equal(low.decision.status, 'low-confidence');
  assert.deepEqual(low.branches.local, { branch: 'local-prefilter', outcome: 'declined', reason: 'low-confidence' });
  assert.equal(low.branches.remote.outcome, 'skipped');
  assert.equal(low.branches.remote.reason, null);
  assert.equal(low.authority, 1);
  assert.equal(low.replayed, false);

  const hidden = await authority.decide({
    opId: opId(2), request: request({ envelope: envelope({ visibility: 'partial' }) }),
  });
  assert.equal(hidden.decision.status, 'low-confidence');

  const marker = await authority.decide({
    opId: opId(3), request: request({ message: 'deploy status ready' }),
  });
  assert.equal(marker.decision.status, 'gate-declined');
  assert.deepEqual(marker.branches.local, { branch: 'local-prefilter', outcome: 'declined', reason: 'term-coverage' });
  assert.equal(marker.decision.recalled.total, 0);

  const uncovered = await authority.decide({
    opId: opId(4), request: request({ message: 'open loop: billing invoice total' }),
  });
  assert.equal(uncovered.decision.status, 'gate-declined');

  const speak = await authority.decide({ opId: opId(5), request: request() });
  assert.equal(speak.decision.status, 'speak');
  assert.equal(speak.decision.message, 'open loop: deploy status ready');
  assert.deepEqual(speak.branches.local, { branch: 'local-prefilter', outcome: 'pass', reason: 'admissible' });
  assert.equal(speak.branches.remote.outcome, 'skipped');
  assert.equal(speak.authority, 5);

  const again = await authority.decide({ opId: opId(6), request: request() });
  assert.equal(again.decision.status, 'already-spoken');
  assert.deepEqual(again.decision.recalled, { local: 0, remote: 0, total: 0 });
  assert.equal(again.branches.local.reason, 'already-spoken');
  assert.equal(again.decision.message, undefined);

  const census = authority.census();
  assert.equal(census.decisions, 6);
  assert.equal(census['low-confidence'], 2);
  assert.equal(census['gate-declined'], 2);
  assert.equal(census.speak, 1);
  assert.equal(census['already-spoken'], 1);
  assert.equal(calls.append, 6);
  const report = await raw.position();
  assert.equal(report.position, 6);
});

test('decide replays one opId through a single in-flight commit', async () => {
  const { authority, calls } = authorityWith();
  const first = authority.decide({ opId: opId(9), request: request() });
  const second = authority.decide({ opId: opId(9), request: request() });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.replayed, false);
  assert.equal(b.replayed, true);
  assert.equal(a.authority, 1);
  assert.equal(b.authority, 1);
  assert.equal(a.decision.status, 'speak');
  assert.equal(b.decision.status, 'speak');
  assert.equal(calls.append, 1);

  const cached = await authority.decide({ opId: opId(9), request: request() });
  assert.equal(cached.replayed, true);
  assert.equal(cached.authority, 1);
  assert.equal(calls.append, 1);
  assert.equal(authority.census().replayed, 2);
});

test('decide rejects malformed bodies and malformed requests with the input code', async () => {
  const { authority, calls } = authorityWith();
  const input = (error: unknown): boolean => {
    assert.equal(codeOf(error), NODE_ERRORS.PROACTIVE_INPUT);
    return true;
  };
  await assert.rejects(authority.decide(null), input);
  await assert.rejects(authority.decide({ opId: opId(1), request: { schema: 'bad' } }), input);
  assert.equal(calls.append, 0);
});

test('expectedAuthority is a compare-and-swap append and concurrent races have one winner', async () => {
  const { authority, calls } = authorityWith();
  await assert.rejects(
    authority.decide({ opId: opId(1), request: request(), expectedAuthority: 4 }),
    (error) => codeOf(error) === NODE_PROACTIVE_ERRORS.AUTHORITY_STALE,
  );
  assert.equal(calls.append, 1);
  const settled = await Promise.allSettled([
    authority.decide({ opId: opId(2), request: request({ sessionId: 'race-a' }), expectedAuthority: 0 }),
    authority.decide({ opId: opId(3), request: request({ sessionId: 'race-b' }), expectedAuthority: 0 }),
  ]);
  const fulfilled = settled.filter((entry) => entry.status === 'fulfilled');
  const rejected = settled.filter((entry) => entry.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(codeOf((rejected[0] as PromiseRejectedResult).reason), NODE_PROACTIVE_ERRORS.AUTHORITY_STALE);
  const ok = (fulfilled[0] as PromiseFulfilledResult<{ authority: number }>).value;
  assert.equal(ok.authority, 1);
});

test('storage failures outside a CAS conflict map to the failed code and keep coded errors', async () => {
  const coded = createNodeProactiveAuthority({
    storage: {
      append: () => Promise.reject(new Error('socket closed')),
      position: () => Promise.resolve({ position: 0 } as never),
    },
  });
  await assert.rejects(
    coded.decide({ opId: opId(1), request: request() }),
    (error) => codeOf(error) === NODE_ERRORS.PROACTIVE_FAILED,
  );
  const passThrough = createNodeProactiveAuthority({
    storage: {
      append: () => Promise.reject(Object.assign(new Error('read only'), { code: 'E_STORAGE_READ_ONLY' })),
      position: () => Promise.resolve({ position: 0 } as never),
    },
  });
  await assert.rejects(
    passThrough.decide({ opId: opId(2), request: request() }),
    (error) => codeOf(error) === 'E_STORAGE_READ_ONLY',
  );
});

test('maxCached bounds the replay cache and zero disables it', async () => {
  const bounded = authorityWith({ maxCached: 1 });
  await bounded.authority.decide({ opId: opId(1), request: request() });
  await bounded.authority.decide({ opId: opId(2), request: request({ sessionId: 'other' }) });
  const evicted = await bounded.authority.decide({ opId: opId(1), request: request() });
  assert.equal(evicted.replayed, true);
  const zero = authorityWith({ maxCached: 0 });
  await zero.authority.decide({ opId: opId(1), request: request() });
  await zero.authority.decide({ opId: opId(1), request: request() });
  assert.equal(zero.calls.append, 2);
});

test('remote recall counts local and remote items and reports denials', async () => {
  const memory = (recall: () => Promise<unknown>, ticket: () => Promise<unknown> = async () => ({
    schema: 'operon.memory.ticket/1', token: 't1',
  })) => ({
    provider: { recall: recall as never, propose: (async () => ({ admitted: true })) as never },
    issueTicket: ticket as never,
  });
  const withItems = authorityWith({
    memory: memory(async () => ({
      items: [{ id: 'a', text: 'x' }, { id: 'b', text: 'y', origin: 'local' }, { id: 'c', text: 'z' }, 'opaque'],
    })),
  });
  const recalled = await withItems.authority.decide({ opId: opId(1), request: request() });
  assert.equal(recalled.decision.status, 'speak');
  assert.deepEqual(recalled.decision.recalled, { local: 1, remote: 3, total: 4 });
  assert.deepEqual(recalled.branches.remote, {
    branch: 'remote-recall', outcome: 'recalled', reason: null, local: 1, remote: 3, total: 4,
  });

  const ticketless = authorityWith({
    memory: memory(async () => ({ items: [] }), async () => { throw new Error('no ticket'); }),
  });
  const degraded = await ticketless.authority.decide({ opId: opId(2), request: request() });
  assert.equal(degraded.decision.status, 'speak');
  assert.equal(degraded.branches.remote.outcome, 'skipped');
  assert.equal(degraded.branches.remote.reason, NODE_PROACTIVE_ERRORS.TICKET_DEGRADED);
  assert.equal(ticketless.authority.census()['remote-denied'], 0);

  const throwing = authorityWith({
    memory: memory(async () => { throw new Error('denied'); }),
  });
  const denied = await throwing.authority.decide({ opId: opId(3), request: request() });
  assert.equal(denied.decision.status, 'speak');
  assert.equal(denied.branches.remote.outcome, 'declined');
  assert.equal(denied.branches.remote.reason, NODE_PROACTIVE_ERRORS.REMOTE_DENIED);
  assert.equal(denied.decision.recalled.total, 0);
  assert.equal(throwing.authority.census()['remote-denied'], 1);

  const skipped = authorityWith({
    memory: memory(async () => ({ skipped: { code: 'E_MEMORY_TICKET_MISSING' } })),
  });
  const declined = await skipped.authority.decide({ opId: opId(4), request: request() });
  assert.equal(declined.branches.remote.outcome, 'declined');
  assert.equal(declined.branches.remote.reason, NODE_PROACTIVE_ERRORS.REMOTE_DENIED);
});

test('markSpoken validates, records once and reports the authority receipt', async () => {
  const { authority, calls } = authorityWith();
  const digest = 'b'.repeat(64);
  const fresh = await authority.markSpoken({ envelopeDigest: digest });
  assert.equal(fresh.spoken, true);
  assert.equal(fresh.authority, 1);
  assert.equal(fresh.sessionId, 'default');
  assert.equal(fresh.replayed, false);
  const duplicate = await authority.markSpoken({ envelopeDigest: digest });
  assert.equal(duplicate.spoken, false);
  assert.equal(duplicate.replayed, true);
  const explicit = await authority.markSpoken({
    sessionId: 'session-b', envelopeDigest: digest, loopDigest: 'c'.repeat(64),
  });
  assert.equal(explicit.spoken, true);
  assert.equal(explicit.authority, 2);
  const input = (error: unknown): boolean => {
    assert.equal(codeOf(error), NODE_ERRORS.PROACTIVE_INPUT);
    return true;
  };
  await assert.rejects(authority.markSpoken(null), input);
  await assert.rejects(authority.markSpoken({ envelopeDigest: 'bad' }), input);
  await assert.rejects(
    authority.markSpoken({
      envelopeDigest: digest, loopDigest: 'd'.repeat(64), expectedAuthority: 0,
    }),
    (error) => codeOf(error) === NODE_PROACTIVE_ERRORS.AUTHORITY_STALE,
  );
  assert.equal(calls.append, 4);
});

test('requireOpenLoop false scans the whole message and unknown options stay closed', async () => {
  const { authority } = authorityWith({ requireOpenLoop: false, minTermCoverage: 0.5 });
  const loose = await authority.decide({
    opId: opId(1), request: request({ message: 'deploy status ready' }),
  });
  assert.equal(loose.decision.status, 'speak');
  assert.equal(authority.census().speak, 1);
  const missing: NodeProactiveAuthorityOptions = {
    storage: createNodeStorage(),
  };
  assert.equal(typeof createNodeProactiveAuthority(missing).census, 'function');
});
