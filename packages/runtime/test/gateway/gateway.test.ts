import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canonical, digestOf, ViewRegistry, VIEW_ERRORS,
  arbitrate, ARBITER_ERRORS, RENDER_CAPABILITIES,
  LinkageBus, BUS_ERRORS,
  subjectFromSession, createActionPath, createDispatcher, ACTION_ERRORS, redactHeaders,
  Gateway, foldEvents, STREAM_ERRORS, GATEWAY_ROUTES,
  DRAFT_ERRORS, DRAFT_KEY_MAX, DRAFT_VALUE_MAX,
} from '../../dist/gateway/index.js';
import type { Decision, Frame, GatewayOptions, GatewayResponse } from '../../dist/gateway/index.js';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'gateway');
const isCode = (code: string) => (err: unknown): boolean => Boolean(err) && (err as { code?: string }).code === code;
const frozen = <T>(value: T): T => {
  if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) frozen(v);
    Object.freeze(value);
  }
  return value;
};
const snapshotOf = (response: GatewayResponse): { lsn: number } => response.body.snapshot as { lsn: number };

test('canonical serialisation is order-independent and digests content only', () => {
  assert.equal(canonical({ b: 1, a: [true, null, { d: 4, c: 3 }] }), '{"a":[true,null,{"c":3,"d":4}],"b":1}');
  assert.equal(canonical(undefined), 'null');
  assert.equal(canonical(() => {}), 'null');
  assert.equal(canonical('x'), '"x"');
  assert.equal(canonical(7), '7');
  assert.equal(digestOf({ b: 1, a: 2 }), digestOf({ a: 2, b: 1 }));
  assert.notEqual(digestOf({ a: 1 }), digestOf({ a: 2 }));
  assert.match(digestOf({}), /^sha256:[0-9a-f]{64}$/);
});

test('view registry refuses malformed descriptors at registration', () => {
  const views = new ViewRegistry();
  assert.throws(() => views.register(), isCode(VIEW_ERRORS.DESCRIPTOR));
  assert.throws(() => views.register({ viewId: '', project: () => ({}) }), isCode(VIEW_ERRORS.DESCRIPTOR));
  assert.throws(() => views.register({ viewId: 'v', project: 5 }), isCode(VIEW_ERRORS.DESCRIPTOR));
  assert.throws(() => views.register({ viewId: 'v', project: () => ({}), applicable: 'yes' }), isCode(VIEW_ERRORS.DESCRIPTOR));
  assert.throws(() => views.register({ viewId: 'v', project: () => ({}), redact: 'token' }), isCode(VIEW_ERRORS.REDACTION));
  assert.throws(() => views.register({ viewId: 'v', project: () => ({}), redact: [''] }), isCode(VIEW_ERRORS.REDACTION));
  assert.throws(() => views.register({ viewId: 'v', project: () => ({}), redact: [5] }), isCode(VIEW_ERRORS.REDACTION));
  const descriptor = views.register({ viewId: 'v', project: () => ({ ok: true }) });
  assert.equal(descriptor.kind, 'card');
  assert.deepEqual(descriptor.redact, []);
  assert.throws(() => views.register({ viewId: 'v', project: () => ({}) }), isCode(VIEW_ERRORS.DESCRIPTOR));
  assert.equal(views.size, 1);
});

interface RunState {
  tenant: string;
  steps: Array<{ id: string; kind: string }>;
  diagnostics: Array<{ instancePath: string }>;
  credentials: { token: string };
}

test('views dispatch by applicability predicate and project purely without mutating state', () => {
  const views = new ViewRegistry();
  views.register({
    viewId: 'run.tree',
    kind: 'tree',
    applicable: (s: RunState) => Array.isArray(s.steps) && s.steps.length > 0,
    project: ({ state }: { state: RunState; lsn: number }) => ({ steps: state.steps.map((s) => ({ id: s.id, kind: s.kind })) }),
  });
  views.register({
    viewId: 'run.diagnostics',
    kind: 'table',
    applicable: (s: RunState) => Array.isArray(s.diagnostics) && s.diagnostics.length > 0,
    project: ({ state, lsn }: { state: RunState; lsn: number }) => ({ rows: state.diagnostics.map((d) => d.instancePath), lsn }),
  });
  views.register({
    viewId: 'run.account',
    kind: 'card',
    applicable: () => true,
    project: ({ state }: { state: RunState; lsn: number }) => ({ tenant: state.tenant, token: state.credentials.token, nested: { secret: 'x' } }),
    redact: ['token', 'nested.secret'],
  });
  views.register({
    viewId: 'run.defaulted',
    project: () => ({ plain: 1 }),
  });
  views.register({
    viewId: 'run.broken',
    applicable: () => { throw new Error('predicate failed'); },
    project: () => ({}),
  });
  assert.equal(views.descriptors().map((d) => d.viewId).join(','), 'run.account,run.broken,run.defaulted,run.diagnostics,run.tree');
  assert.equal(views.dispatch({ steps: [], diagnostics: [], tenant: 't1' }).map((d) => d.viewId).join(','), 'run.account,run.defaulted');
  assert.equal(
    views.dispatch({ steps: [{ id: 's1', kind: 'call' }], diagnostics: [], tenant: 't1' }).map((d) => d.viewId).join(','),
    'run.account,run.defaulted,run.tree',
  );
  assert.equal(
    views.dispatch({ steps: [{ id: 's1', kind: 'call' }], diagnostics: [{ instancePath: '/do/0' }], tenant: 't1' }).map((d) => d.viewId).join(','),
    'run.account,run.defaulted,run.diagnostics,run.tree',
  );

  const state = frozen({ tenant: 't1', steps: [{ id: 's1', kind: 'call' }], diagnostics: [], credentials: { token: 'sec_live_1' } });
  const a = views.snapshot({ viewId: 'run.tree', state, lsn: 7 });
  const b = views.snapshot({ viewId: 'run.tree', state, lsn: 7 });
  const c = views.snapshot({ viewId: 'run.tree', state, lsn: 8 });
  assert.equal(a.digest, b.digest);
  assert.notEqual(a.digest, c.digest);
  assert.equal(a.lsn, 7);
  assert.equal('omitted' in a, false);
  assert.equal(state.credentials.token, 'sec_live_1');
  const diagnostics = views.snapshot({ viewId: 'run.diagnostics', state, lsn: 2 });
  assert.deepEqual(diagnostics.payload, { rows: [], lsn: 2 });
  assert.equal((views.snapshot({ viewId: 'run.defaulted', state, lsn: 1 }).payload as { plain: number }).plain, 1);

  const account = views.snapshot({ viewId: 'run.account', state, lsn: 3 });
  assert.deepEqual(account.payload, { tenant: 't1', nested: {} });
  assert.deepEqual(account.omitted, ['token', 'nested.secret']);
  assert.throws(() => views.snapshot({ viewId: 'run.nope', state, lsn: 1 }), isCode(VIEW_ERRORS.UNKNOWN));
});

test('redaction refuses a declared path missing at the leaf, after a null or after a non-object', () => {
  const cases = [
    { payload: { a: 1 }, redact: ['b'] },
    { payload: { a: null }, redact: ['a.b.c'] },
    { payload: { a: 5 }, redact: ['a.b.c'] },
  ];
  for (const item of cases) {
    const views = new ViewRegistry();
    views.register({ viewId: 'v', project: () => item.payload, redact: item.redact });
    assert.throws(() => views.snapshot({ viewId: 'v', state: {}, lsn: 1 }), isCode(VIEW_ERRORS.REDACTION));
  }
});

test('renderer arbitration ranks deterministically and tells the loser', () => {
  assert.throws(() => arbitrate({ renderers: [] }), isCode(ARBITER_ERRORS.INPUT));
  assert.throws(() => arbitrate({ renderers: [], viewId: '' }), isCode(ARBITER_ERRORS.INPUT));
  assert.throws(() => arbitrate({ renderers: [null], viewId: 'v' }), isCode(ARBITER_ERRORS.INPUT));
  assert.throws(() => arbitrate({ renderers: [{}], viewId: 'v' }), isCode(ARBITER_ERRORS.INPUT));
  assert.throws(
    () => arbitrate({ renderers: [{ id: 'x', capabilities: ['hologram'], views: ['v'] }], viewId: 'v' }),
    isCode(ARBITER_ERRORS.CAPABILITY),
  );

  const renderers = [
    { id: 'playground', priority: 10, capabilities: [...RENDER_CAPABILITIES], views: ['run.tree', 'run.account'] },
    { id: 'terminal', priority: 5, capabilities: ['custom'], views: ['run.tree'] },
    { id: 'monitor', priority: 5, capabilities: ['patch'], views: [] },
  ];
  const first = arbitrate({ renderers, viewId: 'run.tree' });
  assert.equal(first.owner, 'playground');
  assert.equal(first.ownerMode, 'patch');
  assert.equal(first.conflict, true);
  assert.equal(first.reason, 'PRIORITY');
  assert.deepEqual(first.losers, [{
    id: 'terminal', mode: 'snapshot', reason: 'SECONDARY_RENDERER', capability: 'snapshot-only',
  }]);
  assert.equal(arbitrate({ renderers: [...renderers].reverse(), viewId: 'run.tree' }).owner, 'playground');

  const account = arbitrate({ renderers, viewId: 'run.account' });
  assert.equal(account.owner, 'playground');
  assert.equal(account.conflict, false);
  assert.equal(account.reason, 'ONLY_CLAIMANT');
  assert.deepEqual(account.losers, []);

  const unclaimed = arbitrate({ renderers, viewId: 'run.lineage' });
  assert.deepEqual(unclaimed, { owner: null, ownerMode: 'snapshot', losers: [], conflict: false, reason: 'NO_RENDERER' });

  const wildcard = arbitrate({
    renderers: [
      { id: 'b', priority: 1, views: '*' },
      { id: 'a', capabilities: ['patch'] },
      { id: 'c', priority: 1, views: ['v'] },
    ],
    viewId: 'v',
  });
  assert.equal(wildcard.owner, 'b');
  assert.equal(wildcard.ownerMode, 'snapshot');
  assert.deepEqual(wildcard.losers.map((l) => [l.id, l.capability]), [
    ['c', 'snapshot-only'],
  ]);

  const tie = arbitrate({
    renderers: [
      { id: 'same', priority: 2, capabilities: ['patch'], views: ['v'] },
      { id: 'same', priority: 2, capabilities: ['patch'], views: ['v'] },
    ],
    viewId: 'v',
  });
  assert.equal(tie.owner, 'same');
  assert.equal(tie.losers[0]?.capability, 'patch-available-but-not-owner');

  assert.throws(
    () => arbitrate({ renderers, viewId: 'run.tree', strict: true }),
    isCode(ARBITER_ERRORS.CONFLICT),
  );

  const unpinned = arbitrate({
    renderers: [
      { id: 'z', views: ['v'] },
      { id: 'm', views: ['v'] },
      { id: 'b', priority: 1, views: ['v'] },
      { id: 'a', priority: 1, views: ['v'] },
    ],
    viewId: 'v',
  });
  assert.equal(unpinned.owner, 'a');
  assert.deepEqual(unpinned.losers.map((l) => l.id), ['b', 'm', 'z']);
});

test('linkage bus bounds slow subscribers and coalesces them into one snapshot', () => {
  assert.throws(() => new LinkageBus().open(5), isCode(BUS_ERRORS.SESSION));
  assert.throws(() => new LinkageBus().open(''), isCode(BUS_ERRORS.SESSION));
  assert.equal(BUS_ERRORS.CONFIG, 'E_GATEWAY_CONFIG_INVALID');
  for (const capacity of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '8', null, {}]) {
    assert.throws(() => new LinkageBus({ capacity }), isCode(BUS_ERRORS.CONFIG), `capacity ${String(capacity)}`);
  }
  for (const options of [null, 'bus', []]) {
    assert.throws(() => new LinkageBus(options), isCode(BUS_ERRORS.CONFIG), JSON.stringify(options));
  }
  assert.equal(new LinkageBus({ capacity: 1 }).capacity, 1);
  assert.equal(new LinkageBus().capacity, 8);
  const bus = new LinkageBus({ capacity: 2 });
  assert.equal(bus.open('sess-1').seq, 0);
  assert.equal(bus.open('sess-1').seq, 0);
  bus.open('sess-2');

  const fast = bus.subscribe({ sessionId: 'sess-1', rendererId: 'playground' });
  assert.equal(fast.rendererId, 'playground');
  assert.equal(fast.mode, 'patch');
  const defaults = bus.subscribe({ sessionId: 'sess-1' });
  assert.match(defaults.rendererId, /^renderer-\d+$/);
  assert.equal(bus.subscriberCount, 2);
  const other = bus.subscribe({ sessionId: 'sess-2', mode: 'snapshot' });
  assert.equal(other.mode, 'snapshot');

  assert.equal(bus.pause(fast.id), fast.id);
  assert.equal(bus.resume(fast.id), fast.id);
  assert.equal(bus.pause(defaults.id), defaults.id);
  assert.throws(() => bus.pause('ghost'), isCode(BUS_ERRORS.SUBSCRIBER));
  assert.throws(() => bus.resume('ghost'), isCode(BUS_ERRORS.SUBSCRIBER));
  assert.throws(() => bus.drain('ghost'), isCode(BUS_ERRORS.SUBSCRIBER));

  const seqs = [];
  for (let i = 0; i < 4; i += 1) {
    const result = bus.publish({ sessionId: 'sess-1', event: { type: 'ViewUpdated', viewId: 'run.tree', payload: { n: i } } });
    seqs.push(result.seq);
    assert.equal(result.delivered, 2);
  }
  assert.deepEqual(seqs, [1, 2, 3, 4]);
  assert.deepEqual(bus.sessions(), ['sess-1', 'sess-2']);

  const fastDrain = bus.drain(fast.id);
  assert.equal(fastDrain.events.length, 4);
  assert.equal(fastDrain.coalesced, 0);
  const slowDrain = bus.drain(defaults.id);
  assert.ok(slowDrain.events.length <= 2);
  const marker = slowDrain.events[slowDrain.events.length - 1];
  assert.equal(marker?.type, 'STATE_SNAPSHOT');
  assert.equal(marker?.coalesced, slowDrain.dropped);
  assert.ok(slowDrain.dropped > 0);
  assert.equal(bus.drain(defaults.id).dropped, 0);

  // A capacity of one exercises the snapshot-replacement branch during overflow.
  const tight = new LinkageBus({ capacity: 1 });
  tight.open('s');
  const slow = tight.subscribe({ sessionId: 's' });
  tight.pause(slow.id);
  tight.publish({ sessionId: 's', event: { type: 'ViewUpdated', payload: 1 } });
  tight.publish({ sessionId: 's', event: { type: 'ViewUpdated', payload: 2 } });
  tight.publish({ sessionId: 's', event: { type: 'ViewUpdated', payload: 3 } });
  const tightDrain = tight.drain(slow.id);
  assert.equal(tightDrain.events.length, 1);
  assert.equal(tightDrain.events[0]?.type, 'STATE_SNAPSHOT');
  assert.equal(tight.subscriberCount, 1);
  assert.equal(tight.unsubscribe(slow.id), true);
  assert.equal(tight.subscriberCount, 0);

  assert.throws(() => bus.subscribe({ sessionId: 'missing' }), isCode(BUS_ERRORS.SESSION));
  assert.throws(() => bus.publish({ sessionId: 'missing', event: {} }), isCode(BUS_ERRORS.SESSION));
  assert.equal(bus.close(), true);
  assert.equal(bus.close(), true);
  assert.equal(bus.closed, true);
  assert.throws(() => bus.subscribe({ sessionId: 'sess-1' }), isCode(BUS_ERRORS.CLOSED));
  assert.throws(() => bus.publish({ sessionId: 'sess-1', event: {} }), isCode(BUS_ERRORS.CLOSED));
  assert.equal(bus.sessions().length, 0);

  const source = readFileSync(resolve(SRC, 'bus.ts'), 'utf8');
  assert.equal(/commitCAS|DurableRuntime|\/journal\/|journal\.mjs/.test(source), false);
});

test('subjectFromSession isolates the user identity and drops credentials', () => {
  assert.deepEqual(subjectFromSession(null), { type: 'anonymous', id: 'anonymous', roles: ['anonymous'], attrs: {}, actingFor: [] });
  assert.deepEqual(subjectFromSession({}), { type: 'anonymous', id: 'anonymous', roles: ['anonymous'], attrs: {}, actingFor: [] });
  const full = subjectFromSession({
    sub: 'u-1', roles: ['ops'], tenant: 't1', email: 'a@b', department: 'fin', credential: 'sec_live_1', actingFor: ['u-0', 'u-2'],
  });
  assert.deepEqual(full, {
    type: 'user',
    id: 'u-1',
    roles: ['authenticated', 'ops'],
    attrs: { tenant: 't1', email: 'a@b', department: 'fin' },
    actingFor: ['u-0', 'u-2'],
    agent: { id: 'operon-agent', roles: ['agent'], actingFor: ['u-1'] },
  });
  assert.equal(JSON.stringify(full).includes('sec_live_1'), false);
  const minimal = subjectFromSession({ sub: 'u-2', actingFor: 'u-1' }, { agentId: 'custom-agent' });
  assert.deepEqual(minimal.roles, ['authenticated']);
  assert.deepEqual(minimal.attrs, { tenant: null, email: null, department: null });
  assert.deepEqual(minimal.actingFor, ['u-1']);
  assert.equal(minimal.agent?.id, 'custom-agent');
});

test('redactHeaders removes named and credential-shaped values', () => {
  assert.deepEqual(redactHeaders(), {});
  assert.deepEqual(redactHeaders({
    authorization: 'Bearer abc',
    cookie: 'sid=1',
    'x-api-key': 'k',
    'x-auth-token': 't',
    'x-operon-session': 'Bearer leaked',
    'x-safe': 'ok',
    'x-num': 5,
  }), {
    authorization: '<redacted:credential>',
    cookie: '<redacted:credential>',
    'x-api-key': '<redacted:credential>',
    'x-auth-token': '<redacted:credential>',
    'x-operon-session': '<redacted:credential>',
    'x-safe': 'ok',
    'x-num': 5,
  });
  assert.equal(redactHeaders({ 'x-operon-session': 'sess-9' })['x-operon-session'], 'sess-9');
});

function sampleActions({
  permit = true,
  decisionExtras = {},
  session = { sub: 'u-9', roles: ['ops'], tenant: 't1', credential: 'sec_live_1' },
}: { permit?: boolean; decisionExtras?: Record<string, unknown>; session?: Record<string, unknown> } = {}) {
  const store = new Map<string, Decision>();
  const frames: Frame[] = [];
  const actionPath = createActionPath({
    sessions: new Map([['sess-9', session]]),
    frames,
    pep: {
      authorize: ({ action }) => {
        if (!permit) {
          return { effect: 'escalate', action, reason: 'needs-admin', accessRequestId: 'ar-1', ...decisionExtras };
        }
        return { effect: 'permit', evaluationId: 'eval-1', actorScope: 'session:u-9', action, ...decisionExtras };
      },
    },
    decisions: { put: (d) => store.set(d.evaluationId as string, d) },
    dispatcher: { dispatch: ({ opId }) => ({ opId, performed: true }) },
  });
  return { actionPath, store, frames };
}

test('action path validates the caller and refuses a graph it cannot resolve', () => {
  assert.throws(() => createActionPath({}), isCode(ACTION_ERRORS.UNWIRED));
  assert.throws(() => createActionPath({ pep: {}, decisions: {} } as never), isCode(ACTION_ERRORS.UNWIRED));
  const { actionPath, frames } = sampleActions();

  assert.deepEqual(actionPath.post(), { status: 400, body: { code: ACTION_ERRORS.SESSION } });
  assert.equal(actionPath.post({ headers: { authorization: 'Bearer tok' } }).status, 401);
  assert.equal(actionPath.post({ headers: { Authorization: 'Basic x' } }).status, 401);
  assert.equal(actionPath.post({ headers: { 'x-operon-session': 'Bearer leaked' } }).status, 401);
  assert.equal(actionPath.post({ headers: { 'x-operon-session': 'ghp_token' } }).status, 401);
  assert.equal(actionPath.post({ headers: { 'x-operon-session': 'sk-live' } }).status, 401);
  assert.equal(actionPath.post({ headers: { 'x-operon-session': 'xoxb-1' } }).status, 401);
  assert.equal(actionPath.post({ headers: { 'x-operon-session': 'eyJhbGciOiJIUzI1NiJ.abc' } }).status, 401);
  assert.equal(actionPath.post({ headers: { 'x-operon-session': 'nope' }, body: { actionId: 'a' } }).status, 404);

  for (const key of ['decision', 'effect', 'policy', 'policies', 'obligations']) {
    const result = actionPath.post({ headers: { 'x-operon-session': 'sess-9' }, body: { actionId: 'a', [key]: true } });
    assert.equal(result.status, 400);
    assert.equal(result.body.code, ACTION_ERRORS.NOT_AUTHORITY);
    assert.deepEqual(result.body.keys, [key]);
  }
  assert.equal(actionPath.post({ headers: { 'x-operon-session': 'sess-9' }, body: null }).body.code, ACTION_ERRORS.INPUT);
  assert.equal(actionPath.post({ headers: { 'x-operon-session': 'sess-9' }, body: {} }).status, 400);
  assert.equal(actionPath.post({ headers: { 'x-operon-session': 'sess-9' }, body: { actionId: 5 } }).status, 400);
  assert.equal(actionPath.post({ headers: { 'x-operon-session': 'sess-9' }, body: { action: { name: 7 } } }).status, 400);

  const allowed = actionPath.post({
    headers: { 'x-operon-session': 'sess-9', cookie: 'sid=1', 'x-safe': 'ok' },
    body: { actionId: 'approve', resource: { type: 'run', id: 'r1' }, runId: 'r1', args: { a: 1 } },
  });
  assert.equal(allowed.status, 202);
  assert.equal(allowed.body.forwarded, true);
  assert.equal(allowed.body.evaluationId, 'eval-1');
  assert.equal(allowed.body.performed, true);
  const viaName = actionPath.post({
    headers: { 'x-operon-session': 'sess-9' },
    body: { action: { name: 'approve' } },
  });
  assert.equal(viaName.status, 202);

  assert.equal(
    frames.some((f) => f.hop === 'browser→gateway'
      && (f.payload as { headers: Record<string, unknown> }).headers.cookie === '<redacted:credential>'),
    true,
  );
  assert.equal(
    frames.some((f) => f.hop === 'browser→gateway'
      && (f.payload as { headers: Record<string, unknown> }).headers.authorization === '<redacted:credential>'),
    true,
  );
  assert.equal(JSON.stringify(frames).includes('sid=1'), false);
  assert.equal(JSON.stringify(frames).includes('Bearer tok'), false);

  const missingEval = sampleActions({ decisionExtras: { evaluationId: undefined } });
  assert.throws(
    () => missingEval.actionPath.post({ headers: { 'x-operon-session': 'sess-9' }, body: { actionId: 'approve' } }),
    isCode(ACTION_ERRORS.UNATTRIBUTED),
  );
  const missingScope = sampleActions({ decisionExtras: { actorScope: undefined } });
  assert.throws(
    () => missingScope.actionPath.post({ headers: { 'x-operon-session': 'sess-9' }, body: { actionId: 'approve' } }),
    isCode(ACTION_ERRORS.UNATTRIBUTED),
  );

  const denied = sampleActions({ permit: false });
  const refusal = denied.actionPath.post({ headers: { 'x-operon-session': 'sess-9' }, body: { actionId: 'refund' } });
  assert.deepEqual(refusal, {
    status: 403,
    body: { code: ACTION_ERRORS.DENIED, effect: 'escalate', reason: 'needs-admin', accessRequestId: 'ar-1' },
  });
  const bareDeny = createActionPath({
    sessions: new Map([['sess-9', { sub: 'u-9' }]]),
    pep: { authorize: () => ({ effect: 'deny' }) },
    decisions: { put: () => {} },
    dispatcher: { dispatch: () => ({}) },
  }).post({ headers: { 'x-operon-session': 'sess-9' }, body: { actionId: 'refund' } });
  assert.deepEqual(bareDeny.body, { code: ACTION_ERRORS.DENIED, effect: 'deny', reason: null, accessRequestId: null });
});

test('dispatcher reloads the decision and checks all four reference facts', () => {
  assert.throws(() => createDispatcher({}), isCode(ACTION_ERRORS.UNWIRED));
  const decisions = new Map<string, Decision>();
  const frames: Frame[] = [];
  const dispatcher = createDispatcher({
    decisions: { get: (id) => decisions.get(id) ?? null },
    frames,
    run: ({ actionId }) => ({ ran: actionId }),
  });
  assert.throws(() => dispatcher.dispatch({ actionId: 'a' }), isCode(ACTION_ERRORS.UNATTRIBUTED));
  assert.throws(
    () => dispatcher.dispatch({ actionId: 'a', evaluationId: 'missing' }),
    isCode(ACTION_ERRORS.UNATTRIBUTED),
  );
  decisions.set('eval-deny', { effect: 'deny', action: 'a', actorScope: 's' });
  assert.throws(
    () => dispatcher.dispatch({ actionId: 'a', evaluationId: 'eval-deny', actorScope: 's' }),
    isCode(ACTION_ERRORS.DENIED),
  );
  decisions.set('eval-1', { effect: 'permit', action: 'a', actorScope: 's' });
  assert.throws(
    () => dispatcher.dispatch({ actionId: 'a', evaluationId: 'eval-1', actorScope: 'other' }),
    isCode(ACTION_ERRORS.UNATTRIBUTED),
  );
  assert.throws(
    () => dispatcher.dispatch({ actionId: 'b', evaluationId: 'eval-1', actorScope: 's' }),
    isCode(ACTION_ERRORS.UNATTRIBUTED),
  );
  assert.deepEqual(dispatcher.dispatch({ actionId: 'a', evaluationId: 'eval-1', actorScope: 's', args: { x: 1 } }), { ran: 'a' });

  const plain = createDispatcher({ decisions: { get: () => ({ effect: 'permit', action: 'a', actorScope: 's' }) } });
  assert.deepEqual(plain.dispatch({ opId: 'op-1', actionId: 'a', evaluationId: 'e', actorScope: 's' }), { opId: 'op-1' });
  assert.equal(frames.some((f) => f.hop === 'dispatcher→effect'), true);
});

function sampleGateway(options: GatewayOptions = {}) {
  const views = new ViewRegistry();
  views.register({
    viewId: 'run.account',
    project: ({ state, lsn }: { state: { tenant: string }; lsn: number }) => ({ tenant: state.tenant, lsn }),
    redact: [],
  });
  const bus = new LinkageBus({ capacity: 8 });
  const gateway = new Gateway({
    views,
    bus,
    state: frozen({ tenant: 't1' }),
    ...options,
  });
  return { views, bus, gateway };
}

test('gateway configuration validates ports, retain and the capability echo', () => {
  const views = new ViewRegistry();
  const bus = new LinkageBus();
  assert.throws(() => new Gateway({ bus }), isCode(STREAM_ERRORS.CONFIG));
  assert.throws(() => new Gateway({ views }), isCode(STREAM_ERRORS.CONFIG));
  assert.throws(() => new Gateway({ views, bus, retain: 0 }), isCode(STREAM_ERRORS.CONFIG));
  assert.throws(() => new Gateway({ views, bus, retain: 1.5 }), isCode(STREAM_ERRORS.CONFIG));
  assert.throws(() => new Gateway({ views, bus, capabilities: 5 }), isCode(STREAM_ERRORS.CONFIG));
  assert.throws(() => new Gateway({ views, bus, capabilities: [] }), isCode(STREAM_ERRORS.CONFIG));
  assert.throws(() => new Gateway({ views, bus, capabilities: { gateway: true } }), isCode(STREAM_ERRORS.CONFIG));
  assert.throws(
    () => new Gateway({ views, bus, capabilities: { agent: true, sandbox: true, skills: true, gateway: 1 } }),
    isCode(STREAM_ERRORS.CONFIG),
  );
  const on = new Gateway({ views, bus, capabilities: { agent: true, sandbox: false, skills: false, gateway: true } });
  assert.equal(on.enabled, true);
  const off = new Gateway({ views, bus, capabilities: { agent: true, sandbox: true, skills: true, gateway: false } });
  assert.equal(off.enabled, false);
  assert.equal(new Gateway({ views, bus }).enabled, true);
  assert.equal(new Gateway({ views, bus, enabled: false }).enabled, false);
  assert.equal(new Gateway({ views, bus, enabled: true }).enabled, true);
  assert.deepEqual(GATEWAY_ROUTES.map((r) => `${r.method} ${r.path}`), [
    'POST /gateway/actions', 'GET /gateway/stream', 'GET /gateway/snapshot/{viewId}', 'POST /gateway/drafts',
    'GET /gateway/observability', 'GET /gateway/observability/stream', 'POST /gateway/agent/delegate',
    'GET /.well-known/oauth-protected-resource',
  ]);
  // A drafts port must expose all three operations; a partial object is a wiring bug.
  for (const bad of ['x', 5, {}, { list() {} }, { list() {}, set() {} }, { list() {}, set() {}, delete: 'no' }]) {
    assert.throws(() => new Gateway({ views, bus, drafts: bad }), isCode(STREAM_ERRORS.CONFIG));
  }
  const drafts = { list: () => ({}), set: () => true, delete: () => false };
  assert.equal(new Gateway({ views, bus, drafts }).handle({ method: 'POST', path: '/gateway/drafts' }).status, 400);
  // A sessions port must expose get(handle); any other shape is a wiring bug.
  for (const bad of ['x', 5, [], {}, { get: 'no' }]) {
    assert.throws(() => new Gateway({ views, bus, sessions: bad }), isCode(STREAM_ERRORS.CONFIG));
  }
  assert.equal(new Gateway({ views, bus, sessions: { get: () => null } }).enabled, true);
});

test('a sessions port makes stream and snapshot verify liveness and adopt live sessions lazily', () => {
  let live = true;
  const checked: string[] = [];
  const sessions = { get(handle: string) { checked.push(handle); return live ? { sub: 'u1' } : null; } };
  const { gateway, bus } = sampleGateway({ sessions });

  // A live session is adopted without an earlier openSession call.
  const adopted = gateway.handle({ method: 'GET', path: '/gateway/stream', headers: { 'x-operon-session': 's1' } });
  assert.equal(adopted.status, 200);
  assert.equal(adopted.body.mode, 'snapshot');
  assert.equal(snapshotOf(adopted).lsn, 0);
  assert.deepEqual(bus.sessions(), ['s1']);
  gateway.push({ sessionId: 's1', viewId: 'run.account', payload: { n: 1 } });
  const snap = gateway.handle({
    method: 'GET', path: '/gateway/snapshot/run.account', headers: { 'x-operon-session': 's1' },
  });
  assert.equal(snap.status, 200);
  assert.equal(snapshotOf(snap).lsn, 1);

  // A port that stops resolving evicts the retained window and refuses.
  live = false;
  const gone = gateway.handle({ method: 'GET', path: '/gateway/stream', headers: { 'x-operon-session': 's1' } });
  assert.equal(gone.status, 404);
  assert.equal(gone.body.code, STREAM_ERRORS.SESSION_UNKNOWN);
  assert.equal(gateway.snapshot('s1').lsn, 0);
  const goneSnap = gateway.handle({
    method: 'GET', path: '/gateway/snapshot/run.account', headers: { 'x-operon-session': 's1' },
  });
  assert.equal(goneSnap.status, 404);
  assert.equal(goneSnap.body.code, STREAM_ERRORS.SESSION_UNKNOWN);

  // A live port with a local window keeps that window's events.
  live = true;
  gateway.openSession('s2');
  gateway.push({ sessionId: 's2', viewId: 'run.account', payload: { n: 2 } });
  const kept = gateway.handle({ method: 'GET', path: '/gateway/stream', headers: { 'x-operon-session': 's2' } });
  assert.equal(kept.status, 200);
  assert.equal(snapshotOf(kept).lsn, 1);
  assert.ok(checked.length >= 5 && checked.includes('s1') && checked.includes('s2')
    && checked.every((handle) => handle === 's1' || handle === 's2'));
  // A null port keeps the local window as the only authority.
  const local = sampleGateway({ sessions: null });
  local.gateway.openSession('s3');
  assert.equal(local.gateway.handle({
    method: 'GET', path: '/gateway/stream', headers: { 'x-operon-session': 's3' },
  }).status, 200);
});

test('a sessions port is checked without materializing a stream window on draft and unknown routes', () => {
  let live = true;
  const sessions = { get: () => (live ? { sub: 'u1' } : null) };
  const drafts = {
    list: () => ({ revision: 0, entries: {}, tombstones: {} }),
    set: () => true,
    delete: () => false,
  };
  const { gateway, bus } = sampleGateway({ sessions, drafts });

  // A live handle may write drafts after a restart without opening a stream.
  const draft = gateway.handle({
    method: 'POST', path: '/gateway/drafts', headers: { 'x-operon-session': 's1' }, body: { op: 'list' },
  });
  assert.equal(draft.status, 200);
  assert.deepEqual(bus.sessions(), []);
  assert.throws(
    () => gateway.push({ sessionId: 's1', viewId: 'run.account', payload: { n: 1 } }),
    isCode(STREAM_ERRORS.SESSION_UNKNOWN),
  );

  // An unknown route stays a route refusal and also does not adopt a window.
  const unknown = gateway.handle({
    method: 'GET', path: '/gateway/unknown', headers: { 'x-operon-session': 's1' },
  });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, STREAM_ERRORS.ROUTE);
  assert.deepEqual(bus.sessions(), []);

  // The stream route still adopts the live handle on demand.
  const stream = gateway.handle({
    method: 'GET', path: '/gateway/stream', headers: { 'x-operon-session': 's1' },
  });
  assert.equal(stream.status, 200);
  assert.deepEqual(bus.sessions(), ['s1']);
  assert.equal(gateway.push({ sessionId: 's1', viewId: 'run.account', payload: { n: 1 } }).seq, 1);

  // Drafts on the adopted session keep the window, while a handle the port
  // stops resolving is refused and its retained window is evicted.
  assert.equal(gateway.handle({
    method: 'POST', path: '/gateway/drafts', headers: { 'x-operon-session': 's1' }, body: { op: 'list' },
  }).status, 200);
  assert.equal(gateway.snapshot('s1').lsn, 1);
  live = false;
  const refused = gateway.handle({
    method: 'POST', path: '/gateway/drafts', headers: { 'x-operon-session': 's1' }, body: { op: 'list' },
  });
  assert.equal(refused.status, 404);
  assert.equal(refused.body.code, STREAM_ERRORS.SESSION_UNKNOWN);
  assert.equal(gateway.snapshot('s1').lsn, 0);

  // A dead handle on an unknown route is refused by session, not by route,
  // and without re-opening anything.
  live = true;
  assert.equal(gateway.handle({
    method: 'GET', path: '/gateway/stream', headers: { 'x-operon-session': 's1' },
  }).status, 200);
  live = false;
  const deadUnknown = gateway.handle({
    method: 'GET', path: '/gateway/unknown', headers: { 'x-operon-session': 's1' },
  });
  assert.equal(deadUnknown.status, 404);
  assert.equal(deadUnknown.body.code, STREAM_ERRORS.SESSION_UNKNOWN);
  assert.equal(gateway.snapshot('s1').lsn, 0);
});

test('gateway retains a bounded cursor window and folds one consistent world', () => {
  const { gateway, views, bus } = sampleGateway({ retain: 2 });
  assert.deepEqual(new Gateway({ views, bus }).snapshot(), { lsn: 0, views: {}, digest: digestOf({ lsn: 0, views: {} }) });
  assert.deepEqual(gateway.openSession('s1'), { sessionId: 's1' });
  assert.deepEqual(gateway.openSession('s1'), { sessionId: 's1' });
  gateway.openSession('s0');
  assert.throws(
    () => gateway.push({ sessionId: 'missing', viewId: 'run.account', payload: {} }),
    isCode(STREAM_ERRORS.SESSION_UNKNOWN),
  );
  for (let i = 1; i <= 3; i += 1) {
    const pushed = gateway.push({ sessionId: 's1', viewId: 'run.account', payload: { n: i } });
    assert.equal(pushed.seq, i);
  }
  // Session-less snapshot takes the first session in sorted order.
  assert.deepEqual(gateway.snapshot(), { lsn: 0, views: {}, digest: digestOf({ lsn: 0, views: {} }) });
  gateway.push({ sessionId: 's0', viewId: 'run.account', payload: { n: 99 } });
  assert.deepEqual(gateway.snapshot().views, { 'run.account': { n: 99 } });
  const explicit = gateway.snapshot('s1');
  assert.equal(explicit.lsn, 3);
  assert.deepEqual(explicit.views, { 'run.account': { n: 3 } });
  assert.equal(gateway.snapshot('missing').lsn, 0);

  const view = gateway.snapshotOf('run.account', 's1');
  assert.equal(view.viewId, 'run.account');
  assert.equal(view.lsn, 3);
  assert.deepEqual(view.payload, { n: 3 });
  assert.equal(view.digest, digestOf({ viewId: 'run.account', lsn: 3, payload: { n: 3 } }));
  assert.throws(() => gateway.snapshotOf('run.nope', 's1'), isCode(VIEW_ERRORS.UNKNOWN));

  assert.throws(() => gateway.openStream(), isCode(STREAM_ERRORS.SESSION_UNKNOWN));
  const fresh = gateway.openStream({ sessionId: 's1' });
  assert.equal(fresh.mode, 'snapshot');
  assert.equal(fresh.snapshot.lsn, 3);
  assert.equal(fresh.events.length, 2);
  assert.equal(gateway.openStream({ sessionId: 's1', lastEventId: '' }).mode, 'snapshot');
  assert.equal(gateway.openStream({ sessionId: 's1', lastEventId: undefined }).mode, 'snapshot');
  const resumed = gateway.openStream({ sessionId: 's1', lastEventId: '1' });
  assert.equal(resumed.mode, 'resume');
  assert.deepEqual(resumed.events.map((e) => e.seq), [2, 3]);
  assert.equal(resumed.asOfLsn, 3);
  const caughtUp = gateway.openStream({ sessionId: 's1', lastEventId: '3' });
  assert.equal(caughtUp.mode, 'resume');
  assert.deepEqual(caughtUp.events, []);
  assert.equal(caughtUp.asOfLsn, 3);
  const boundary = gateway.openStream({ sessionId: 's1', lastEventId: '2' });
  assert.equal(boundary.mode, 'resume');
  assert.deepEqual(boundary.events.map((e) => e.seq), [3]);
  const stale = gateway.openStream({ sessionId: 's1', lastEventId: '0' });
  assert.equal(stale.mode, 'snapshot');
  assert.equal(stale.reason, STREAM_ERRORS.CURSOR);
  assert.equal(stale.snapshot.lsn, 3);
  assert.throws(() => gateway.openStream({ sessionId: 's1', lastEventId: 'abc' }), isCode(STREAM_ERRORS.CURSOR));
  assert.throws(() => gateway.openStream({ sessionId: 's1', lastEventId: '-1' }), isCode(STREAM_ERRORS.CURSOR));
  assert.throws(() => gateway.openStream({ sessionId: 's1', lastEventId: '1.5' }), isCode(STREAM_ERRORS.CURSOR));
  gateway.openSession('s2');
  const empty = gateway.openStream({ sessionId: 's2', lastEventId: '0' });
  assert.equal(empty.mode, 'resume');
  assert.deepEqual(empty.events, []);
  assert.equal(empty.asOfLsn, 0);
  assert.deepEqual(foldEvents(), {});
  assert.deepEqual(foldEvents([
    { type: 'STATE_SNAPSHOT', viewId: 'x', payload: 1 },
    { type: 'ViewUpdated', payload: 2 },
    { type: 'ViewUpdated', viewId: 'a', payload: 1 },
    { type: 'ViewUpdated', viewId: 'a', payload: 3 },
  ]), { a: 3 });
});

test('gateway router refuses tokens, missing sessions, unknown routes and unwired actions', () => {
  const { gateway } = sampleGateway();
  const off = new Gateway({ views: gateway.views, bus: new LinkageBus(), enabled: false });
  assert.equal(off.handle({ method: 'GET', path: '/gateway/stream' }).status, 404);
  assert.equal(off.handle({ method: 'GET', path: '/gateway/stream' }).body.code, STREAM_ERRORS.DISABLED);

  assert.equal(gateway.handle({ method: 'GET', path: null }).body.code, STREAM_ERRORS.ROUTE);
  assert.equal(gateway.handle({ method: 'GET', path: '/elsewhere' }).body.code, STREAM_ERRORS.ROUTE);
  assert.equal(gateway.handle({ method: 'GET', path: '/gateway/elsewhere' }).body.code, STREAM_ERRORS.SESSION);
  for (const headers of [{ authorization: 'Bearer host-token' }, { Authorization: 'Bearer host-token' }]) {
    const refused = gateway.handle({ method: 'GET', path: '/gateway/stream', headers });
    assert.equal(refused.status, 401);
    assert.equal(refused.body.code, STREAM_ERRORS.TOKEN);
  }
  assert.equal(gateway.handle({ method: 'GET', path: '/gateway/stream' }).body.code, STREAM_ERRORS.SESSION);
  assert.equal(
    gateway.handle({ method: 'GET', path: '/gateway/stream', headers: { 'x-operon-session': 'ghost' } }).body.code,
    STREAM_ERRORS.SESSION_UNKNOWN,
  );

  gateway.openSession('s1');
  gateway.push({ sessionId: 's1', viewId: 'run.account', payload: { n: 1 } });
  const stream = gateway.handle({ method: 'GET', path: '/gateway/stream', headers: { 'x-operon-session': 's1' } });
  assert.equal(stream.status, 200);
  assert.equal(stream.headers?.['content-type'], 'text/event-stream');
  assert.equal(stream.body.mode, 'snapshot');
  const resumed = gateway.handle({
    method: 'GET', path: '/gateway/stream', headers: { 'x-operon-session': 's1', 'last-event-id': '0' },
  });
  assert.equal(resumed.body.mode, 'resume');
  assert.equal((resumed.body.events as unknown[]).length, 1);

  const snapshot = gateway.handle({
    method: 'GET', path: '/gateway/snapshot/run.account', headers: { 'x-operon-session': 's1' },
  });
  assert.equal(snapshot.status, 200);
  assert.equal(snapshotOf(snapshot).lsn, 1);
  const unknownView = gateway.handle({
    method: 'GET', path: '/gateway/snapshot/run.missing', headers: { 'x-operon-session': 's1' },
  });
  assert.equal(unknownView.status, 404);
  assert.equal(unknownView.body.code, VIEW_ERRORS.UNKNOWN);
  assert.equal(
    gateway.handle({ method: 'GET', path: '/gateway/snapshot/bad%20id', headers: { 'x-operon-session': 's1' } }).body.code,
    STREAM_ERRORS.ROUTE,
  );
  assert.equal(
    gateway.handle({ method: 'GET', path: '/gateway/elsewhere', headers: { 'x-operon-session': 's1' } }).body.code,
    STREAM_ERRORS.ROUTE,
  );
  assert.equal(
    gateway.handle({ method: 'POST', path: '/gateway/snapshot/run.account', headers: { 'x-operon-session': 's1' } }).body.code,
    STREAM_ERRORS.ROUTE,
  );

  // Actions are refused for forbidden bodies before any action path is required.
  const post = (body: unknown) => gateway.handle({ method: 'POST', path: '/gateway/actions', headers: {}, body });
  assert.equal(post({ policy: {} }).status, 400);
  assert.equal(post({ policy: {} }).body.code, STREAM_ERRORS.NOT_AUTHORITY);
  assert.equal(post({ decision: { effect: 'permit' } }).status, 400);
  assert.equal(post({ effect: 'permit' }).status, 400);
  assert.equal(post({ effect: 'permit' }).body.code, STREAM_ERRORS.NOT_AUTHORITY);
  assert.equal(post({ actionId: 'approve' }).status, 500);
  assert.equal(post({ actionId: 'approve' }).body.code, ACTION_ERRORS.UNWIRED);
  assert.equal(gateway.handle({ method: 'POST', path: '/gateway/actions' }).body.code, ACTION_ERRORS.UNWIRED);
});

test('gateway router forwards a wired action path without requiring an open stream', () => {
  const { actionPath } = sampleActions();
  const { gateway } = sampleGateway({ actions: actionPath });
  const allowed = gateway.handle({
    method: 'POST',
    path: '/gateway/actions',
    headers: { 'x-operon-session': 'sess-9' },
    body: { actionId: 'approve', args: { x: 1 } },
  });
  assert.equal(allowed.status, 202);
  assert.equal(allowed.body.forwarded, true);
  const denied = gateway.handle({
    method: 'POST',
    path: '/gateway/actions',
    headers: { 'x-operon-session': 'ghost' },
    body: { actionId: 'approve' },
  });
  assert.equal(denied.status, 404);
  assert.equal(denied.body.code, ACTION_ERRORS.SESSION_UNKNOWN);
});


interface SampleDraftBucket {
  revision: number;
  entries: Map<string, string>;
  tombstones: Map<string, number>;
}

function sampleDrafts({ capacity = Infinity }: { capacity?: number } = {}) {
  const users = new Map<string, SampleDraftBucket>([['s1', {
    revision: 1,
    entries: new Map([['operon.review.draft.v1:r:1:d', 'kept']]),
    tombstones: new Map(),
  }]]);
  const calls: unknown[][] = [];
  return {
    calls,
    users,
    list(sessionId: string) {
      calls.push(['list', sessionId]);
      const bucket = users.get(sessionId);
      return bucket === undefined ? null : {
        revision: bucket.revision,
        entries: Object.fromEntries(bucket.entries),
        tombstones: Object.fromEntries(bucket.tombstones),
      };
    },
    set(sessionId: string, key: string, value: string) {
      calls.push(['set', sessionId, key, value]);
      const bucket = users.get(sessionId);
      if (bucket === undefined) return null;
      if (!bucket.entries.has(key) && bucket.entries.size >= capacity) return false;
      bucket.tombstones.delete(key);
      bucket.revision += 1;
      bucket.entries.set(key, value);
      return true;
    },
    delete(sessionId: string, key: string) {
      calls.push(['delete', sessionId, key]);
      const bucket = users.get(sessionId);
      if (bucket === undefined) return null;
      if (!bucket.entries.has(key)) return false;
      bucket.entries.delete(key);
      bucket.revision += 1;
      bucket.tombstones.set(key, bucket.revision);
      return true;
    },
  };
}

test('the drafts route requires an open session, validates its body and maps port refusals', () => {
  const drafts = sampleDrafts();
  const { gateway } = sampleGateway({ drafts });
  gateway.openSession('s1');

  const post = (body: unknown, session: string | null = 's1') => gateway.handle({
    method: 'POST',
    path: '/gateway/drafts',
    headers: session === null ? {} : { 'x-operon-session': session },
    body,
  });

  // Session errors mirror the stream: a handle is required and must be open.
  assert.equal(post({ op: 'list' }, null).status, 400);
  assert.equal(post({ op: 'list' }, null).body.code, STREAM_ERRORS.SESSION);
  assert.equal(post({ op: 'list' }, 'ghost').status, 404);
  assert.equal(post({ op: 'list' }, 'ghost').body.code, STREAM_ERRORS.SESSION_UNKNOWN);

  // A gateway without a drafts port answers 501, never a silent success.
  const bare = sampleGateway().gateway;
  bare.openSession('s1');
  assert.equal(
    bare.handle({ method: 'POST', path: '/gateway/drafts', headers: { 'x-operon-session': 's1' }, body: { op: 'list' } }).status,
    501,
  );
  assert.equal(
    bare.handle({ method: 'POST', path: '/gateway/drafts', headers: { 'x-operon-session': 's1' }, body: { op: 'list' } }).body.code,
    DRAFT_ERRORS.UNWIRED,
  );

  // Only POST is routed; other methods fall through to the route refusal.
  assert.equal(
    gateway.handle({ method: 'GET', path: '/gateway/drafts', headers: { 'x-operon-session': 's1' } }).body.code,
    STREAM_ERRORS.ROUTE,
  );

  // Body shape: an object with one of three closed operations and no extra keys.
  for (const bad of [
    null, [], 'list', {}, { op: 'sync' }, { op: 'list', key: 'x' },
    { op: 'set', key: 'k' }, { op: 'set', value: 'v' },
    { op: 'set', key: '', value: 'v' }, { op: 'set', key: 'bad key', value: 'v' },
    { op: 'set', key: 'bad/slash', value: 'v' }, { op: 'set', key: 'k'.repeat(DRAFT_KEY_MAX + 1), value: 'v' },
    { op: 'set', key: 'k', value: 5 }, { op: 'set', key: 'k', value: 'v', extra: true },
    { op: 'delete', key: 'bad key' }, { op: 'delete' }, { op: 'delete', key: 'k', value: 'v' },
  ]) {
    const refused = post(bad);
    assert.equal(refused.status, 400, JSON.stringify(bad));
    assert.equal(refused.body.code, DRAFT_ERRORS.INPUT, JSON.stringify(bad));
  }
  const tooLong = post({ op: 'set', key: 'k', value: 'v'.repeat(DRAFT_VALUE_MAX + 1) });
  assert.equal(tooLong.status, 413);
  assert.equal(tooLong.body.code, DRAFT_ERRORS.LIMIT);

  // list returns the port's entries for the named session.
  const listed = post({ op: 'list' });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body, {
    revision: 1,
    entries: { 'operon.review.draft.v1:r:1:d': 'kept' },
    tombstones: {},
  });
  assert.deepEqual(drafts.calls.at(-1), ['list', 's1']);

  // set stores a bounded string; a full store is a 409, never a silent drop.
  const stored = post({ op: 'set', key: 'operon.review.pending.v1:r:1:d', value: '[]' });
  assert.equal(stored.status, 200);
  assert.deepEqual(stored.body, { stored: true, key: 'operon.review.pending.v1:r:1:d' });
  assert.deepEqual(drafts.calls.at(-1), ['set', 's1', 'operon.review.pending.v1:r:1:d', '[]']);
  assert.equal((post({ op: 'list' }).body as { revision: number }).revision, 2);
  assert.equal((post({ op: 'list' }).body as { entries: Record<string, string> }).entries['operon.review.pending.v1:r:1:d'], '[]');
  const full = sampleGateway({ drafts: sampleDrafts({ capacity: 1 }) }).gateway;
  full.openSession('s1');
  const capped = full.handle({
    method: 'POST',
    path: '/gateway/drafts',
    headers: { 'x-operon-session': 's1' },
    body: { op: 'set', key: 'another', value: 'v' },
  });
  assert.equal(capped.status, 409);
  assert.equal(capped.body.code, DRAFT_ERRORS.LIMIT);
  // Refreshing a key that already exists still succeeds at capacity.
  assert.equal(full.handle({
    method: 'POST', path: '/gateway/drafts', headers: { 'x-operon-session': 's1' },
    body: { op: 'set', key: 'operon.review.draft.v1:r:1:d', value: 'changed' },
  }).status, 200);

  // delete reports whether the key existed.
  assert.deepEqual(post({ op: 'delete', key: 'missing' }).body, { deleted: false, key: 'missing' });
  assert.deepEqual(post({ op: 'delete', key: 'operon.review.draft.v1:r:1:d' }).body, {
    deleted: true, key: 'operon.review.draft.v1:r:1:d',
  });
  assert.equal((post({ op: 'list' }).body as { revision: number }).revision, 3);
  assert.equal((post({ op: 'list' }).body as { entries: Record<string, string> }).entries['operon.review.draft.v1:r:1:d'], undefined);
  assert.deepEqual(post({ op: 'list' }).body.tombstones, { 'operon.review.draft.v1:r:1:d': 3 });

  // A session open in the gateway whose user the host no longer resolves is 404,
  // not a 500 and not an empty list.
  const gone = sampleDrafts();
  gone.users.delete('s1');
  const orphan = sampleGateway({ drafts: gone }).gateway;
  orphan.openSession('s1');
  for (const body of [
    { op: 'list' }, { op: 'set', key: 'k', value: 'v' }, { op: 'delete', key: 'k' },
  ]) {
    const refused = orphan.handle({
      method: 'POST', path: '/gateway/drafts', headers: { 'x-operon-session': 's1' }, body,
    });
    assert.equal(refused.status, 404, JSON.stringify(body));
    assert.equal(refused.body.code, STREAM_ERRORS.SESSION_UNKNOWN, JSON.stringify(body));
  }
});

test('redactHeaders keeps a hostile __proto__ header as own data and leaves the prototype alone', () => {
  const hostile = JSON.parse('{"__proto__":{"x-api-key":"sec_live_hidden"},"x-safe":"ok"}');
  const out = redactHeaders(hostile);
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.equal(Object.hasOwn(out, '__proto__'), true);
  assert.equal(out['x-api-key'], undefined);
  assert.equal(out['x-safe'], 'ok');
  assert.deepEqual(Object.getOwnPropertyDescriptor(out, '__proto__')?.value, { 'x-api-key': 'sec_live_hidden' });
  assert.deepEqual(Object.keys(out), ['__proto__', 'x-safe']);
});
