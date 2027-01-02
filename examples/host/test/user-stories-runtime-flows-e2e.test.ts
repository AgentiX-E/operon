// Runtime, cluster and node contract stories for the operon example host.
//
// This suite complements the contract suite with the engine-side surfaces a
// host composes: the gateway rendering/arbitration/bus/action/stream edges,
// the host-neutral composition root (plan projection, sandbox and skill ports,
// isolated executor and assembled runtime), the cluster control-plane edge
// (authentication, scopes, access replicas, budget ports, decision log and
// transparency configuration) and the node assembly and durable memory host.
// Every case calls the real module over in-memory ports.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createOperonRuntime, planToWorkflowDefinition, planToOpenWorkflowDocument,
  createSandboxPort, createSkillIndexPort, createIsolatedExecutor, COMPOSE_ERRORS,
} from '@agentix-e/operon-runtime';
import {
  gateway as G, sandbox as SB, skills as SK,
} from '@agentix-e/operon-runtime';
import {
  CLUSTER_ROUTES, SCOPES, SCOPE_CATALOG, readHeader, authenticate, authorize,
  createAccessReplicaEntry, createAccessControl,
  CLUSTER_BUDGET_OUTCOMES, CLUSTER_BUDGET_REVOCATION_MODES, createClusterBudgetPorts,
  createClusterDecisionLog, createClusterTransparencyPorts,
  CLUSTER_MEMORY_DEFAULTS, CLUSTER_MEMORY_VISIBILITIES, createClusterMemoryPorts,
  CLUSTER_ERRORS,
} from '@agentix-e/operon-cluster';
import {
  createAssembly, validateStoragePort, CLOCKS, SANDBOX_TIERS,
  createNodeMemoryHost, NODE_MEMORY_KINDS,
  NODE_ERRORS,
} from '@agentix-e/operon-node';
import {
  ACCESS_ERRORS, MEMORY_PROVIDER_CONTRACT, MEMORY_SCHEMA_VERSIONS,
} from '@agentix-e/operon-specs';

const codeOf = (error: unknown): string | undefined =>
  (error as { code?: string } | null | undefined)?.code;

const throwsCode = (fn: () => unknown, code: string): void => {
  assert.throws(fn, (error: unknown) => codeOf(error) === code);
};

// ── 1. Gateway subject derivation ────────────────────────────────────────

test('subjectFromSession derives two identities and drops credential fields', () => {
  const subject = G.subjectFromSession({
    sub: 'user-7', roles: ['admin', 'admin', 'ops'], tenant: 'acme', email: 'u@example.com',
    department: 'eng', token: 'secret', cookie: 'sid=1', actingFor: 'user-9',
  }, { agentId: 'agent-x' });
  assert.equal(subject.type, 'user');
  assert.equal(subject.id, 'user-7');
  assert.deepEqual(subject.roles, ['admin', 'authenticated', 'ops']);
  assert.deepEqual(subject.attrs, { tenant: 'acme', email: 'u@example.com', department: 'eng' });
  assert.deepEqual(subject.actingFor, ['user-9']);
  assert.deepEqual(subject.agent, { id: 'agent-x', roles: ['agent'], actingFor: ['user-7'] });
  assert.equal('token' in subject, false);
  assert.equal('cookie' in subject, false);
});

test('subjectFromSession falls back to an anonymous subject for missing sessions', () => {
  for (const input of [null, undefined, {}, { sub: '' }, 'x', 7]) {
    const subject = G.subjectFromSession(input);
    assert.deepEqual(subject, { type: 'anonymous', id: 'anonymous', roles: ['anonymous'], attrs: {}, actingFor: [] });
  }
  const arrayActing = G.subjectFromSession({ sub: 'u', actingFor: ['a', 'b'] });
  assert.deepEqual(arrayActing.actingFor, ['a', 'b']);
  assert.equal(G.subjectFromSession({ sub: 'u' }).agent?.id, 'operon-agent');
  assert.deepEqual(G.subjectFromSession({ sub: 'u' }).roles, ['authenticated']);
});

// ── 2. Gateway renderer arbitration ──────────────────────────────────────

test('arbitrate picks the highest priority claimant with an id tie-break', () => {
  assert.deepEqual([...G.RENDER_CAPABILITIES], ['patch', 'custom', 'trace']);
  const result = G.arbitrate({
    viewId: 'agent.plan',
    renderers: [
      { id: 'b', views: '*', priority: 1, capabilities: ['patch'] },
      { id: 'a', views: ['agent.plan'], priority: 1, capabilities: ['custom'] },
    ],
  });
  assert.equal(result.owner, 'a');
  assert.equal(result.ownerMode, 'snapshot');
  assert.equal(result.conflict, true);
  assert.equal(result.reason, 'PRIORITY');
  assert.deepEqual(result.losers, [{
    id: 'b', mode: 'snapshot', reason: 'SECONDARY_RENDERER', capability: 'patch-available-but-not-owner',
  }]);
});

test('arbitrate reports the only claimant and the no-renderer cases', () => {
  const only = G.arbitrate({
    viewId: 'v',
    renderers: [{ id: 'r1', views: ['v'], priority: 5, capabilities: ['patch'] }],
  });
  assert.equal(only.owner, 'r1');
  assert.equal(only.ownerMode, 'patch');
  assert.equal(only.conflict, false);
  assert.equal(only.reason, 'ONLY_CLAIMANT');
  assert.deepEqual(only.losers, []);
  const none = G.arbitrate({ viewId: 'v', renderers: [{ id: 'r1', views: ['other'] }] });
  assert.deepEqual(none, { owner: null, ownerMode: 'snapshot', losers: [], conflict: false, reason: 'NO_RENDERER' });
  assert.equal(G.arbitrate({ viewId: 'v' }).owner, null);
});

test('arbitrate validates inputs, capabilities and strict conflicts', () => {
  assert.throws(() => G.arbitrate({ renderers: [] }), (e: unknown) => codeOf(e) === G.ARBITER_ERRORS.INPUT);
  assert.throws(() => G.arbitrate({ viewId: '' }), (e: unknown) => codeOf(e) === G.ARBITER_ERRORS.INPUT);
  assert.throws(() => G.arbitrate({ viewId: 'v', renderers: [{}] }), (e: unknown) => codeOf(e) === G.ARBITER_ERRORS.INPUT);
  assert.throws(() => G.arbitrate({ viewId: 'v', renderers: [{ id: 'r', capabilities: ['bogus'] }] }),
    (e: unknown) => codeOf(e) === G.ARBITER_ERRORS.CAPABILITY);
  throwsCode(() => G.arbitrate({
    viewId: 'v', strict: true,
    renderers: [{ id: 'a', views: ['v'] }, { id: 'b', views: ['v'] }],
  }), G.ARBITER_ERRORS.CONFLICT);
});

// ── 3. Gateway linkage bus ───────────────────────────────────────────────

test('LinkageBus opens sessions, fans out and numbers events per session', () => {
  const bus = new G.LinkageBus();
  assert.equal(bus.capacity, 8);
  assert.deepEqual(bus.open('s1'), { sessionId: 's1', seq: 0 });
  const sub1 = bus.subscribe({ sessionId: 's1', rendererId: 'browser', mode: 'patch' });
  const sub2 = bus.subscribe({ sessionId: 's1' });
  const other = bus.subscribe({ sessionId: bus.open('s2').sessionId });
  assert.equal(sub1.rendererId, 'browser');
  assert.equal(sub1.mode, 'patch');
  const published = bus.publish({ sessionId: 's1', event: { type: 'ViewUpdated', viewId: 'v' } });
  assert.deepEqual(published, { seq: 1, delivered: 2 });
  const drained = bus.drain(sub1.id);
  assert.equal(drained.events.length, 1);
  assert.equal(drained.events[0]?.seq, 1);
  assert.equal(bus.drain(other.id).events.length, 0);
  assert.equal(bus.drain(sub2.id).events.length, 1);
  assert.deepEqual(bus.sessions(), ['s1', 's2']);
  assert.equal(bus.subscriberCount, 3);
});

test('LinkageBus coalesces paused subscribers into one snapshot marker', () => {
  const bus = new G.LinkageBus({ capacity: 2 });
  bus.open('s');
  const sub = bus.subscribe({ sessionId: 's' });
  bus.pause(sub.id);
  for (let i = 1; i <= 5; i += 1) bus.publish({ sessionId: 's', event: { type: 'ViewUpdated', n: i } });
  const drained = bus.drain(sub.id);
  assert.equal(drained.dropped, 3);
  assert.equal(drained.coalesced, 3);
  assert.deepEqual(drained.events.map((e) => e.type), ['ViewUpdated', 'STATE_SNAPSHOT']);
  assert.equal(drained.events[0]?.n, 5);
  assert.equal(drained.events[1]?.reason, 'BACKPRESSURE');
  assert.equal(bus.drain(sub.id).events.length, 0);
  bus.resume(sub.id);
  bus.publish({ sessionId: 's', event: { type: 'x' } });
  assert.equal(bus.drain(sub.id).events.length, 1);
});

test('LinkageBus refuses bad options, unknown sessions and closed buses', () => {
  assert.throws(() => new G.LinkageBus(null), (e: unknown) => codeOf(e) === G.BUS_ERRORS.CONFIG);
  assert.throws(() => new G.LinkageBus({ capacity: 0 }), (e: unknown) => codeOf(e) === G.BUS_ERRORS.CONFIG);
  assert.throws(() => new G.LinkageBus({ capacity: 1.5 }), (e: unknown) => codeOf(e) === G.BUS_ERRORS.CONFIG);
  const bus = new G.LinkageBus();
  assert.throws(() => bus.open(''), (e: unknown) => codeOf(e) === G.BUS_ERRORS.SESSION);
  assert.throws(() => bus.subscribe({ sessionId: 'missing' }), (e: unknown) => codeOf(e) === G.BUS_ERRORS.SESSION);
  assert.throws(() => bus.pause('missing'), (e: unknown) => codeOf(e) === G.BUS_ERRORS.SUBSCRIBER);
  assert.throws(() => bus.resume('missing'), (e: unknown) => codeOf(e) === G.BUS_ERRORS.SUBSCRIBER);
  assert.throws(() => bus.drain('missing'), (e: unknown) => codeOf(e) === G.BUS_ERRORS.SUBSCRIBER);
  assert.throws(() => bus.publish({ sessionId: 's' }), (e: unknown) => codeOf(e) === G.BUS_ERRORS.SESSION);
  assert.equal(bus.unsubscribe('never'), true);
  assert.equal(bus.close(), true);
  assert.equal(bus.close(), true);
  assert.equal(bus.closed, true);
  assert.throws(() => bus.subscribe({ sessionId: 'x' }), (e: unknown) => codeOf(e) === G.BUS_ERRORS.CLOSED);
  assert.throws(() => bus.publish({ sessionId: 'x' }), (e: unknown) => codeOf(e) === G.BUS_ERRORS.CLOSED);
});

// ── 4. Gateway view registry ─────────────────────────────────────────────

const viewRegistry = (): InstanceType<typeof G.ViewRegistry> => {
  const registry = new G.ViewRegistry();
  registry.register({
    viewId: 'plan', kind: 'agent.plan',
    applicable: (state: unknown) => (state as { hasPlan?: boolean }).hasPlan === true,
    project: ({ state, lsn }: { state: unknown; lsn: number }) => ({ lsn, plan: (state as { plan: unknown }).plan }),
    redact: ['plan.secret'],
  });
  registry.register({ viewId: 'run', kind: 'agent.run', project: () => ({ ok: true }) });
  return registry;
};

test('ViewRegistry registers descriptors, dispatches by predicate and snapshots with redaction', () => {
  const registry = viewRegistry();
  assert.equal(registry.size, 2);
  assert.deepEqual(registry.descriptors().map((d) => d.viewId), ['plan', 'run']);
  const state = { hasPlan: true, plan: { steps: 2, secret: 'token-value' } };
  assert.deepEqual(registry.dispatch(state).map((d) => d.viewId), ['plan', 'run']);
  assert.deepEqual(registry.dispatch({ hasPlan: false }).map((d) => d.viewId), ['run']);
  const snapshot = registry.snapshot({ viewId: 'plan', state, lsn: 3 });
  assert.equal(snapshot.viewId, 'plan');
  assert.equal(snapshot.lsn, 3);
  assert.deepEqual(snapshot.payload, { lsn: 3, plan: { steps: 2 } });
  assert.deepEqual(snapshot.omitted, ['plan.secret']);
  assert.equal(typeof snapshot.digest, 'string');
  const again = registry.snapshot({ viewId: 'plan', state, lsn: 3 });
  assert.equal(again.digest, snapshot.digest);
  assert.deepEqual(state, { hasPlan: true, plan: { steps: 2, secret: 'token-value' } });
});

test('ViewRegistry treats throwing predicates as inapplicable and refuses bad descriptors', () => {
  const registry = new G.ViewRegistry();
  registry.register({ viewId: 'flaky', applicable: () => { throw new Error('boom'); }, project: () => ({}) });
  assert.deepEqual(registry.dispatch({}), []);
  assert.equal(registry.register({ viewId: 'ok', project: () => ({}) }).kind, 'card');
  assert.throws(() => registry.register({ viewId: 'ok', project: () => ({}) }), (e: unknown) => codeOf(e) === G.VIEW_ERRORS.DESCRIPTOR);
  assert.throws(() => registry.register({ project: () => ({}) }), (e: unknown) => codeOf(e) === G.VIEW_ERRORS.DESCRIPTOR);
  assert.throws(() => registry.register({ viewId: 'no-project' }), (e: unknown) => codeOf(e) === G.VIEW_ERRORS.DESCRIPTOR);
  assert.throws(() => registry.register({ viewId: 'bad-pred', applicable: true, project: () => ({}) }),
    (e: unknown) => codeOf(e) === G.VIEW_ERRORS.DESCRIPTOR);
  assert.throws(() => registry.register({ viewId: 'bad-redact', project: () => ({}), redact: ['ok', 7] }),
    (e: unknown) => codeOf(e) === G.VIEW_ERRORS.REDACTION);
  assert.throws(() => registry.register({ viewId: 'ok', project: () => ({}) }), (e: unknown) => codeOf(e) === G.VIEW_ERRORS.DESCRIPTOR);
});

test('ViewRegistry refuses unknown views and absent redaction paths', () => {
  const registry = viewRegistry();
  assert.throws(() => registry.snapshot({ viewId: 'missing', state: {}, lsn: 0 }), (e: unknown) => codeOf(e) === G.VIEW_ERRORS.UNKNOWN);
  assert.equal((registry.snapshot({ viewId: 'run', state: {}, lsn: 0 }).payload as { ok: boolean }).ok, true);
  registry.register({ viewId: 'redacts-missing', project: () => ({ a: 1 }), redact: ['a.b'] });
  assert.throws(() => registry.snapshot({ viewId: 'redacts-missing', state: {}, lsn: 0 }),
    (e: unknown) => codeOf(e) === G.VIEW_ERRORS.REDACTION);
});

// ── 5. Gateway action path and dispatcher ────────────────────────────────

const decisionStore = () => {
  const decisions = new Map<string, Record<string, unknown>>();
  return {
    put: (decision: Record<string, unknown>) => { decisions.set(String(decision.evaluationId), decision); },
    get: (id: string) => decisions.get(id),
    size: () => decisions.size,
  };
};

test('redactHeaders removes credential-named and token-valued headers', () => {
  const redacted = G.redactHeaders({
    Authorization: 'Bearer abc', Cookie: 'sid=1', 'x-api-key': 'k', 'X-Auth-Token': 't',
    'x-other': 'ghp_abcdef', 'x-plain': 'value',
  });
  for (const key of ['Authorization', 'Cookie', 'x-api-key', 'X-Auth-Token', 'x-other']) {
    assert.equal(redacted[key], '<redacted:credential>', key);
  }
  assert.equal(redacted['x-plain'], 'value');
  assert.deepEqual(G.redactHeaders(), {});
});

test('createActionPath refuses tokens, smuggled decisions and unknown sessions', () => {
  const port: Record<string, unknown> = {
    authorize: (request: Record<string, unknown>) => ({ effect: 'permit', evaluationId: 'ev-1', actorScope: 's', action: request.action }),
  };
  const path = G.createActionPath({
    sessions: { get: (handle: string) => (handle === 'sess' ? { sub: 'u1' } : null) },
    pep: port as never,
    decisions: decisionStore() as never,
    dispatcher: { dispatch: () => ({ ok: true }) },
  });
  assert.equal(path.post({ headers: { authorization: 'Bearer x' }, body: { actionId: 'a' } }).status, 401);
  assert.equal(path.post({ headers: { 'x-operon-session': 'sess' }, body: { actionId: 'a', decision: 'allow' } }).status, 400);
  assert.equal(path.post({ headers: {}, body: { actionId: 'a' } }).status, 400);
  assert.equal(path.post({ headers: { 'x-operon-session': 'Bearer abc' }, body: { actionId: 'a' } }).status, 401);
  assert.equal(path.post({ headers: { 'x-operon-session': 'missing' }, body: { actionId: 'a' } }).status, 404);
  assert.equal(path.post({ headers: { 'x-operon-session': 'sess' }, body: {} }).status, 400);
});

test('createActionPath forwards permitted actions and denies with the policy verdict', () => {
  const store = decisionStore();
  let verdict: Record<string, unknown> = { effect: 'permit', evaluationId: 'ev-1', actorScope: 'actor', action: 'view.select' };
  const path = G.createActionPath({
    sessions: { get: (handle: string) => (handle === 'sess' ? { sub: 'u1' } : null) },
    pep: { authorize: () => verdict } as never,
    decisions: store as never,
    dispatcher: { dispatch: () => ({ ok: true, value: 3 }) },
  });
  const allowed = path.post({ headers: { 'x-operon-session': 'sess' }, body: { actionId: 'view.select', args: { x: 1 } } });
  assert.equal(allowed.status, 202);
  assert.equal((allowed.body as { forwarded: boolean }).forwarded, true);
  assert.equal(store.size(), 1);
  assert.equal(path.frames.length, 5);
  verdict = { effect: 'deny', reason: 'policy', requiredScopes: ['read'] };
  const denied = path.post({ headers: { 'x-operon-session': 'sess' }, body: { actionId: 'view.select' } });
  assert.equal(denied.status, 403);
  assert.deepEqual((denied.body as { requiredScopes: string[] }).requiredScopes, ['read']);
  throwsCode(() => G.createActionPath({}), G.ACTION_ERRORS.UNWIRED);
});

test('createDispatcher resolves the decision, checks scope and action, then runs the effect', () => {
  const store = decisionStore();
  store.put({ evaluationId: 'ev-1', effect: 'permit', actorScope: 'actor', action: 'view.select' });
  const dispatched: unknown[] = [];
  const dispatcher = G.createDispatcher({
    decisions: store as never,
    run: (payload: unknown) => {
      dispatched.push(payload);
      return { effect: 'done' };
    },
  });
  const result = dispatcher.dispatch({ evaluationId: 'ev-1', actorScope: 'actor', actionId: 'view.select', args: {} });
  assert.deepEqual(result, { effect: 'done' });
  assert.equal(dispatched.length, 1);
  throwsCode(() => dispatcher.dispatch({}), G.ACTION_ERRORS.UNATTRIBUTED);
  throwsCode(() => dispatcher.dispatch({ evaluationId: 'missing', actorScope: 'actor', actionId: 'x' }), G.ACTION_ERRORS.UNATTRIBUTED);
  throwsCode(() => dispatcher.dispatch({ evaluationId: 'ev-1', actorScope: 'other', actionId: 'view.select' }), G.ACTION_ERRORS.UNATTRIBUTED);
  throwsCode(() => dispatcher.dispatch({ evaluationId: 'ev-1', actorScope: 'actor', actionId: 'other' }), G.ACTION_ERRORS.UNATTRIBUTED);
  store.put({ evaluationId: 'ev-2', effect: 'deny', actorScope: 'actor', action: 'x' });
  throwsCode(() => dispatcher.dispatch({ evaluationId: 'ev-2', actorScope: 'actor', actionId: 'x' }), G.ACTION_ERRORS.DENIED);
  throwsCode(() => G.createDispatcher({}), G.ACTION_ERRORS.UNWIRED);
});

// ── 6. Gateway stream constants and SSE encoding ─────────────────────────

test('gateway routes and stream errors are closed', () => {
  assert.equal(Object.isFrozen(G.GATEWAY_ROUTES), true);
  assert.deepEqual(G.GATEWAY_ROUTES.map((r) => `${r.method} ${r.path}`), [
    'POST /gateway/actions', 'GET /gateway/stream', 'GET /gateway/snapshot/{viewId}',
    'POST /gateway/drafts', 'GET /gateway/observability', 'GET /gateway/observability/stream',
    'POST /gateway/agent/delegate', 'GET /.well-known/oauth-protected-resource',
  ]);
  assert.equal(G.STREAM_ERRORS.TOKEN, 'E_GATEWAY_TOKEN_IN_BROWSER');
  assert.equal(G.STREAM_ERRORS.NOT_AUTHORITY, 'E_GATEWAY_NOT_AUTHORITY');
  assert.equal(G.DRAFT_ERRORS.LIMIT, 'E_GATEWAY_DRAFTS_LIMIT');
  assert.equal(G.DRAFT_KEY_MAX, 240);
  assert.equal(G.DRAFT_VALUE_MAX, 262144);
  assert.equal(G.DELEGATE_ERRORS.FAILED, 'E_GATEWAY_DELEGATE_FAILED');
});

test('foldEvents folds ViewUpdated events by view id in order', () => {
  const folded = G.foldEvents([
    { seq: 1, type: 'ViewUpdated', viewId: 'a', payload: { x: 1 } },
    { seq: 2, type: 'ViewUpdated', viewId: 'b', payload: { y: 2 } },
    { seq: 3, type: 'ViewUpdated', viewId: 'a', payload: { x: 3 } },
    { seq: 4, type: 'Other', payload: { z: 4 } },
  ]);
  assert.deepEqual(folded, { a: { x: 3 }, b: { y: 2 } });
  assert.deepEqual(G.foldEvents(), {});
});

test('encodeFrame and encodeStream render deterministic SSE payloads', () => {
  assert.equal(G.encodeFrame({ event: 'end', data: { n: 1 } }), 'event: end\ndata: {"n":1}\n\n');
  assert.equal(G.encodeFrame({ id: 2, event: 'e', data: { n: 1 } }), 'id: 2\nevent: e\ndata: {"n":1}\n\n');
  assert.equal(G.encodeFrame({ retry: 1000, id: 2, event: 'e', data: {} }), 'retry: 1000\nid: 2\nevent: e\ndata: {}\n\n');
  const snapshot = G.encodeStream({
    mode: 'snapshot', snapshot: { viewId: 'v', lsn: 3, payload: { ok: true }, digest: 'd' },
  } as never);
  assert.equal(snapshot.includes('event: state_snapshot'), true);
  assert.equal(snapshot.includes('event: end'), true);
  assert.equal(snapshot.includes('id: 3'), true);
  const resume = G.encodeStream({
    mode: 'resume',
    events: [{ seq: 4, type: 'ViewUpdated', viewId: 'v', payload: {} }],
    asOfLsn: 4,
  });
  assert.equal(resume.includes('id: 4\nevent: state_delta'), true);
  assert.equal(resume.includes('data: {"asOfLsn":4}'), true);
  assert.equal(typeof G.encodeFrame, 'function');
});

// ── 7. Reusable sandbox and skill ports ──────────────────────────────────

test('createSandboxPort adapts the sandbox gateway to the closed provider contract', () => {
  const registry = SB.createProviderRegistry();
  assert.equal(typeof registry.get, 'function');
  const port = createSandboxPort({ registry, providerId: 'just-bash' });
  assert.equal(typeof port.run, 'function');
});

test('createSkillIndexPort adapts a wiki to the closed SkillIndex port', () => {
  const wiki = new SK.SkillWiki();
  assert.equal(typeof wiki.list, 'function');
  const index = createSkillIndexPort(wiki);
  assert.deepEqual(index.retrieve('missing'), []);
});

test('createIsolatedExecutor rejects container and script forms with a named code', async () => {
  const executor = createIsolatedExecutor({
    run: async () => ({
      exitCode: 0, stdoutBytes: new Uint8Array(), stderrBytes: new Uint8Array(),
    }),
  }) as unknown as (args: Record<string, unknown>) => Promise<unknown>;
  await assert.rejects(
    () => executor({ form: { container: { image: 'x' } }, name: 't', input: null }),
    (e: unknown) => codeOf(e) === COMPOSE_ERRORS.E_COMPOSE_ISOLATED_FORM,
  );
  await assert.rejects(
    () => executor({ form: { script: {} }, name: 't', input: null }),
    (e: unknown) => codeOf(e) === COMPOSE_ERRORS.E_COMPOSE_ISOLATED_FORM,
  );
});

// ── 8. Composition root ──────────────────────────────────────────────────

const planDraft = (): Record<string, unknown> => ({
  goal: 'assemble and report',
  steps: [
    { id: 's1', kind: 'set', value: 1 },
    { id: 's2', kind: 'call', tool: 'report', args: { a: 1 } },
  ],
});

test('planToWorkflowDefinition projects set and call steps into a definition', () => {
  const definition = planToWorkflowDefinition(planDraft());
  assert.equal(definition.document.dsl, '1.1.0');
  assert.equal(definition.document.name, 'plan');
  assert.deepEqual(definition.input, { goal: 'assemble and report' });
  assert.deepEqual(definition.do, [
    { name: 's1', set: { s1: 1 } },
    { name: 's2', call: 'report', with: { a: 1 } },
  ]);
  const overridden = planToWorkflowDefinition(planDraft(), { namespace: 'ns', name: 'n', version: '2' });
  assert.equal(overridden.document.namespace, 'ns');
  assert.equal(overridden.document.version, '2');
});

test('planToWorkflowDefinition refuses malformed drafts and unsupported step fields', () => {
  throwsCode(() => planToWorkflowDefinition(null), 'E_PLAN_SCHEMA');
  throwsCode(() => planToWorkflowDefinition({ goal: '', steps: [] }), 'E_PLAN_SCHEMA');
  throwsCode(() => planToWorkflowDefinition({ goal: 'g', steps: {} }), 'E_PLAN_SCHEMA');
  throwsCode(() => planToWorkflowDefinition({ goal: 'g', steps: [{ kind: 'bogus' }] }), COMPOSE_ERRORS.E_COMPOSE_PLAN_UNSUPPORTED);
  throwsCode(() => planToWorkflowDefinition({ goal: 'g', steps: [{ kind: 'call' }] }), COMPOSE_ERRORS.E_COMPOSE_PLAN_UNSUPPORTED);
  throwsCode(() => planToWorkflowDefinition({ goal: 'g', steps: [{ kind: 'set' }] }), COMPOSE_ERRORS.E_COMPOSE_PLAN_UNSUPPORTED);
  throwsCode(() => planToWorkflowDefinition({ goal: 'g', steps: [{ kind: 'call', tool: 't', args: 'x' }] }), COMPOSE_ERRORS.E_COMPOSE_PLAN_UNSUPPORTED);
});

test('planToWorkflowDefinition projects run, wait, emit and listen steps', () => {
  const definition = planToWorkflowDefinition({
    goal: 'g',
    steps: [
      { id: 'r', kind: 'run', command: ['echo', 'hi'] },
      { id: 'w', kind: 'wait', event: 'done' },
      { id: 'e', kind: 'emit', event: 'notify' },
      { id: 'l', kind: 'listen', event: 'incoming' },
    ],
  });
  assert.deepEqual(definition.do, [
    { name: 'r', run: { shell: { command: ['echo', 'hi'] } } },
    { name: 'w', wait: { for: 'done' } },
    { name: 'e', emit: { event: { type: 'notify' } } },
    { name: 'l', listen: { on: { type: 'incoming' } } },
  ]);
  throwsCode(() => planToWorkflowDefinition({ goal: 'g', steps: [{ kind: 'run', command: [] }] }), COMPOSE_ERRORS.E_COMPOSE_PLAN_UNSUPPORTED);
  throwsCode(() => planToWorkflowDefinition({ goal: 'g', steps: [{ kind: 'run', command: [7] }] }), COMPOSE_ERRORS.E_COMPOSE_PLAN_UNSUPPORTED);
  throwsCode(() => planToWorkflowDefinition({ goal: 'g', steps: [{ kind: 'wait' }] }), COMPOSE_ERRORS.E_COMPOSE_PLAN_UNSUPPORTED);
  throwsCode(() => planToWorkflowDefinition({ goal: 'g', steps: [{ kind: 'emit' }] }), COMPOSE_ERRORS.E_COMPOSE_PLAN_UNSUPPORTED);
  throwsCode(() => planToWorkflowDefinition({ goal: 'g', steps: [{ kind: 'listen' }] }), COMPOSE_ERRORS.E_COMPOSE_PLAN_UNSUPPORTED);
});

test('planToOpenWorkflowDocument projects only the OWS-representable kinds', () => {
  const document = planToOpenWorkflowDocument(planDraft()) as unknown as {
    document: { dsl: string }; do: unknown[];
  };
  assert.equal(document.document.dsl, '1.1.0');
  assert.deepEqual(document.do, [
    { s1: { set: { s1: 1 } } },
    { s2: { call: 'report', with: { a: 1 } } },
  ]);
  const emit = planToOpenWorkflowDocument({ goal: 'g', steps: [{ id: 'e', kind: 'emit', event: 'x' }] });
  assert.deepEqual(emit.do, [{ e: { emit: { event: { type: 'x' } } } }]);
  throwsCode(() => planToOpenWorkflowDocument({ goal: 'g', steps: [{ kind: 'run', command: ['echo'] }] }),
    COMPOSE_ERRORS.E_COMPOSE_PLAN_UNSUPPORTED);
  throwsCode(() => planToOpenWorkflowDocument({ goal: 'g', steps: [{ kind: 'wait', event: 'x' }] }),
    COMPOSE_ERRORS.E_COMPOSE_PLAN_UNSUPPORTED);
});

test('createOperonRuntime validates its sandbox environment', () => {
  throwsCode(() => createOperonRuntime(null as never), COMPOSE_ERRORS.E_COMPOSE_ENVIRONMENT_INVALID);
  throwsCode(() => createOperonRuntime({} as never), COMPOSE_ERRORS.E_COMPOSE_ENVIRONMENT_INVALID);
  throwsCode(() => createOperonRuntime({ sandbox: null } as never), COMPOSE_ERRORS.E_COMPOSE_ENVIRONMENT_INVALID);
  throwsCode(() => createOperonRuntime({ sandbox: { providerId: '' } } as never), COMPOSE_ERRORS.E_COMPOSE_ENVIRONMENT_INVALID);
  throwsCode(() => createOperonRuntime({ sandbox: { providerId: 'p', registry: {} } } as never), COMPOSE_ERRORS.E_COMPOSE_ENVIRONMENT_INVALID);
});

// ── 9. Cluster authentication and authorization ──────────────────────────

test('cluster scope catalog describes each scope and its implied grants', () => {
  assert.deepEqual([...SCOPES], ['read', 'admin', 'audit', 'platform']);
  assert.equal(SCOPE_CATALOG.length, 4);
  assert.deepEqual(SCOPE_CATALOG.find((e) => e.scope === 'admin')?.implies, ['read']);
  assert.deepEqual(SCOPE_CATALOG.find((e) => e.scope === 'platform')?.implies, ['read', 'admin', 'audit']);
  assert.deepEqual(SCOPE_CATALOG.find((e) => e.scope === 'read')?.implies, []);
  assert.equal(Object.isFrozen(SCOPE_CATALOG), true);
});

test('readHeader matches header names case-insensitively and unwraps arrays', () => {
  assert.equal(readHeader({ Authorization: 'Bearer x' }, 'authorization'), 'Bearer x');
  assert.equal(readHeader({ authorization: 'Bearer y' }, 'AUTHORIZATION'), 'Bearer y');
  assert.equal(readHeader({ x: ['a', 'b'] }, 'X'), 'a');
  assert.equal(readHeader({ x: 1 }, 'x'), undefined);
  assert.equal(readHeader(null, 'x'), undefined);
  assert.equal(readHeader([], 'x'), undefined);
  assert.equal(readHeader({}, 'x'), undefined);
});

test('authenticate requires a bearer token, a verifier and a valid principal', async () => {
  const verify = async (token: string) => {
    if (token === 'good') return { sub: 'u1', scopes: ['read', 'read'], tenant: 'acme' };
    if (token === 'bad-scope') return { sub: 'u1', scopes: ['root'] };
    if (token === 'no-sub') return { scopes: [] };
    if (token === 'bad-tenant') return { sub: 'u1', scopes: [], tenant: '' };
    return { sub: 'u2', scopes: ['read'], tenant: null };
  };
  const principal = await authenticate({ authorization: 'Bearer good' }, { verify });
  assert.deepEqual(principal, { sub: 'u1', tenant: 'acme', scopes: ['read'] });
  assert.equal(Object.isFrozen(principal), true);
  assert.deepEqual(await authenticate({ authorization: 'bearer other' }, { verify }), { sub: 'u2', tenant: null, scopes: ['read'] });
  for (const [headers, expected] of [
    [{}, CLUSTER_ERRORS.UNAUTHENTICATED],
    [{ authorization: 'Basic abc' }, CLUSTER_ERRORS.AUTH_SCHEME],
    [{ authorization: 'Bearer ' }, CLUSTER_ERRORS.AUTH_SCHEME],
  ] as const) {
    await assert.rejects(() => authenticate(headers, { verify }), (e: unknown) => codeOf(e) === expected);
  }
  await assert.rejects(() => authenticate({ authorization: 'Bearer good' }), (e: unknown) => codeOf(e) === CLUSTER_ERRORS.NOT_WIRED);
  await assert.rejects(() => authenticate({ authorization: 'Bearer x' }, { verify: async () => { throw new Error('nope'); } }),
    (e: unknown) => codeOf(e) === CLUSTER_ERRORS.TOKEN_INVALID);
  await assert.rejects(() => authenticate({ authorization: 'Bearer bad-scope' }, { verify }), (e: unknown) => codeOf(e) === CLUSTER_ERRORS.TOKEN_INVALID);
  await assert.rejects(() => authenticate({ authorization: 'Bearer no-sub' }, { verify }), (e: unknown) => codeOf(e) === CLUSTER_ERRORS.TOKEN_INVALID);
  await assert.rejects(() => authenticate({ authorization: 'Bearer bad-tenant' }, { verify }), (e: unknown) => codeOf(e) === CLUSTER_ERRORS.TOKEN_INVALID);
});

test('authorize enforces scope implication and tenant agreement', () => {
  const readRoute = CLUSTER_ROUTES.find((route) => route.scope === 'read' && route.tenantScoped === true)!;
  const platform = { sub: 'u', tenant: 'acme', scopes: ['platform'] };
  assert.equal(authorize(platform, readRoute, { headers: { 'x-tenant-id': 'acme' }, params: { tenant: 'acme' }, multiTenant: true }), platform);
  assert.equal(authorize({ sub: 'u', tenant: null, scopes: ['read'] }, readRoute, { headers: {}, params: {}, multiTenant: false }).sub, 'u');
  throwsCode(() => authorize({ sub: 'u', tenant: null, scopes: ['audit'] }, readRoute, { headers: {}, params: {}, multiTenant: false }), CLUSTER_ERRORS.FORBIDDEN);
  throwsCode(() => authorize(platform, readRoute, { headers: {}, params: {}, multiTenant: true }), CLUSTER_ERRORS.TENANT_SCOPE);
  throwsCode(() => authorize(platform, readRoute, { headers: { 'x-tenant-id': 'acme' }, params: { tenant: 'other' }, multiTenant: true }), CLUSTER_ERRORS.TENANT_SCOPE);
  throwsCode(() => authorize(platform, readRoute, { headers: { 'x-tenant-id': 'other' }, params: {}, multiTenant: true }), CLUSTER_ERRORS.TENANT_SCOPE);
  const admin = { sub: 'u', tenant: 'acme', scopes: ['admin'] };
  assert.equal(authorize(admin, readRoute, { headers: { 'x-tenant-id': 'acme' }, params: {}, multiTenant: true }).sub, 'u');
});

// ── 10. Cluster access replicas and control plane ────────────────────────

test('createAccessReplicaEntry validates every input shape', () => {
  for (const bad of [null, 'x', [], {}, { kind: 'Other' }, { kind: 'AccessMappingRecorded' }, { kind: 'PreplanDenied' }]) {
    assert.throws(() => createAccessReplicaEntry(bad), (e: unknown) => codeOf(e) === ACCESS_ERRORS.INVALID);
  }
  assert.throws(() => createAccessReplicaEntry({ kind: 'AccessMappingRecorded', mapping: null }),
    (e: unknown) => codeOf(e) === ACCESS_ERRORS.MAPPING_INVALID);
  assert.throws(() => createAccessReplicaEntry({ kind: 'PreplanDenied', record: null }),
    (e: unknown) => codeOf(e) === ACCESS_ERRORS.INVALID);
});

test('createAccessControl validates options and requires a decide port', () => {
  throwsCode(() => createAccessControl(null as never), ACCESS_ERRORS.INVALID);
  throwsCode(() => createAccessControl({} as never), ACCESS_ERRORS.INVALID);
  throwsCode(() => createAccessControl({ decide: 'x' } as never), ACCESS_ERRORS.INVALID);
  throwsCode(() => createAccessControl({ decide: () => ({ effect: 'permit' }), isSuperAdmin: 'x' } as never), ACCESS_ERRORS.INVALID);
  throwsCode(() => createAccessControl({ decide: () => ({ effect: 'permit' }), onEvent: 7 } as never), ACCESS_ERRORS.INVALID);
  const control = createAccessControl({ decide: () => ({ effect: 'permit' }) });
  assert.equal(typeof control.ports, 'object');
  assert.equal(typeof control.publishMapping, 'function');
  assert.equal(typeof control.simulate, 'function');
  assert.equal(typeof control.listMappings, 'function');
});

test('cluster access replica kinds are closed', () => {
  const control = createAccessControl({ decide: () => ({ effect: 'permit' }) });
  assert.equal(typeof control.ports, 'object');
  for (const bad of [null, {}, { kind: 'unknown' }]) {
    assert.throws(() => createAccessReplicaEntry(bad), (e: unknown) => codeOf(e) === ACCESS_ERRORS.INVALID);
  }
});

// ── 11. Cluster budget ports ─────────────────────────────────────────────

const budgetLedger = () => {
  const calls: Array<[string, unknown]> = [];
  const record = (name: string) => (input: unknown) => {
    calls.push([name, input]);
    return { ok: true, name, input };
  };
  return {
    calls,
    ledger: {
      register: record('register'), revoke: record('revoke'), reserve: record('reserve'),
      commit: record('commit'), reconcile: record('reconcile'), capability: record('capability'),
      operation: record('operation'),
      state: () => { calls.push(['state', undefined]); return { ok: true }; },
      digest: () => { calls.push(['digest', undefined]); return { ok: true }; },
    },
  };
};

const portContext = (partial: Record<string, unknown>): never => ({
  route: {}, params: {}, query: {}, body: null, headers: {}, principal: {}, expectedLsn: null, idempotencyKey: null,
  ...partial,
}) as never;

test('createClusterBudgetPorts validates its ledger and exposes nine handlers', () => {
  assert.deepEqual([...CLUSTER_BUDGET_OUTCOMES], ['executed', 'indeterminate', 'not-entered']);
  assert.deepEqual([...CLUSTER_BUDGET_REVOCATION_MODES], ['direct', 'cascade']);
  const { ledger } = budgetLedger();
  const ports = createClusterBudgetPorts({ ledger });
  assert.deepEqual(Object.keys(ports.budgets).sort(), [
    'capability', 'commit', 'digest', 'operation', 'reconcile', 'register', 'reserve', 'revoke', 'state',
  ]);
  for (const bad of [null, 'x', {}, { ledger: null }, { ledger: {}, extra: 1 }]) {
    throwsCode(() => createClusterBudgetPorts(bad as never), CLUSTER_ERRORS.CONFIG);
  }
  const partialLedger = { register: () => ({}), revoke: () => ({}) };
  throwsCode(() => createClusterBudgetPorts({ ledger: partialLedger as never }), CLUSTER_ERRORS.CONFIG);
});

test('cluster budget handlers forward validated inputs to the ledger', () => {
  const { ledger, calls } = budgetLedger();
  const { budgets } = createClusterBudgetPorts({ ledger });
  budgets.register!(portContext({ body: { capabilityId: 'cap', total: 10, parentId: null, revocationMode: 'cascade' } }));
  budgets.revoke!(portContext({ params: { capabilityId: 'cap' }, body: { mode: 'direct' } }));
  budgets.reserve!(portContext({ params: { capabilityId: 'cap' }, body: { operationKey: 'op', amount: 2 } }));
  budgets.commit!(portContext({ params: { capabilityId: 'cap', operationKey: 'op' }, body: { token: 't', outcome: 'executed' } }));
  budgets.reconcile!(portContext({ params: { capabilityId: 'cap', operationKey: 'op' }, body: { outcome: 'not-entered' } }));
  budgets.capability!(portContext({ params: { capabilityId: 'cap' } }));
  budgets.operation!(portContext({ params: { capabilityId: 'cap', operationKey: 'op' } }));
  budgets.state!(portContext({}));
  budgets.digest!(portContext({}));
  assert.deepEqual(calls.map(([name]) => name), [
    'register', 'revoke', 'reserve', 'commit', 'reconcile', 'capability', 'operation', 'state', 'digest',
  ]);
  assert.deepEqual(calls[0]?.[1], { capabilityId: 'cap', total: 10, parentId: null, revocationMode: 'cascade' });
  assert.deepEqual(calls[3]?.[1], { capabilityId: 'cap', operationKey: 'op', token: 't', outcome: 'executed' });
});

const BUDGET_BAD_CONTEXTS: ReadonlyArray<readonly [string, string, Record<string, unknown>, string]> = [
  ['register query', 'register', portContext({ query: { x: '1' }, body: { capabilityId: 'c', total: 1 } }), 'no query'],
  ['register not object', 'register', portContext({ body: 'x' }), 'JSON object'],
  ['register missing total', 'register', portContext({ body: { capabilityId: 'c' } }), 'needs total'],
  ['register unknown field', 'register', portContext({ body: { capabilityId: 'c', total: 1, extra: 1 } }), 'unknown field'],
  ['register bad mode', 'register', portContext({ body: { capabilityId: 'c', total: 1, revocationMode: 'x' } }), 'revocationMode'],
  ['register bad parent', 'register', portContext({ body: { capabilityId: 'c', total: 1, parentId: 5 } }), 'parentId'],
  ['register bad total', 'register', portContext({ body: { capabilityId: 'c', total: '1' } }), 'finite number'],
  ['revoke bad mode', 'revoke', portContext({ params: { capabilityId: 'c' }, body: { mode: 'x' } }), 'mode'],
  ['revoke missing param', 'revoke', portContext({ params: {}, body: { mode: 'direct' } }), 'capabilityId'],
  ['reserve missing amount', 'reserve', portContext({ params: { capabilityId: 'c' }, body: { operationKey: 'op' } }), 'needs amount'],
  ['reserve bad op', 'reserve', portContext({ params: { capabilityId: 'c' }, body: { operationKey: 1, amount: 1 } }), 'operationKey'],
  ['commit bad outcome', 'commit', portContext({ params: { capabilityId: 'c', operationKey: 'op' }, body: { token: 't', outcome: 'x' } }), 'outcome'],
  ['reconcile missing outcome', 'reconcile', portContext({ params: { capabilityId: 'c', operationKey: 'op' }, body: {} }), 'needs outcome'],
];

for (const [name, handler, context, needle] of BUDGET_BAD_CONTEXTS) {
  test(`cluster budget handler refuses: ${name}`, () => {
    const { budgets } = createClusterBudgetPorts({ ledger: budgetLedger().ledger });
    assert.throws(() => (budgets as unknown as Record<string, (c: unknown) => unknown>)[handler]!(context), (e: unknown) => {
      assert.equal(codeOf(e), CLUSTER_ERRORS.BUDGET_INPUT);
      assert.equal(String((e as Error).message).includes(needle), true, String((e as Error).message));
      return true;
    });
  });
}

// ── 12. Cluster decision log, transparency and memory ports ──────────────

test('cluster decision log validates its port and timeout', () => {
  for (const bad of [null, 'x', {}, { port: {} }]) {
    throwsCode(() => createClusterDecisionLog(bad as never), CLUSTER_ERRORS.CONFIG);
  }
  const completePort = { proposeAt: () => ({}), waitForApplied: () => ({}), isLeader: () => true, leaderId: () => null };
  throwsCode(() => createClusterDecisionLog({ port: completePort as never, timeoutMs: 3600001 }), CLUSTER_ERRORS.CONFIG);
  throwsCode(() => createClusterDecisionLog({ port: completePort as never, timeoutMs: -1 }), CLUSTER_ERRORS.CONFIG);
  const log = createClusterDecisionLog({ port: completePort as never, timeoutMs: 1000 });
  assert.equal(typeof log.read, 'function');
  assert.equal(typeof log.compareAndSet, 'function');
  assert.equal(typeof log.absorb, 'function');
  assert.equal(typeof log.absorbProposed, 'function');
  assert.equal(typeof log.state, 'function');
});

test('cluster transparency ports validate their options', () => {
  for (const bad of [null, 'x', {}, { append: () => ({}) }]) {
    throwsCode(() => createClusterTransparencyPorts(bad as never), CLUSTER_ERRORS.CONFIG);
  }
});

test('cluster memory ports validate options and expose write/query/erase', () => {
  assert.deepEqual([...CLUSTER_MEMORY_VISIBILITIES], ['private', 'shared']);
  assert.equal(CLUSTER_MEMORY_DEFAULTS.defaultLimit, 8);
  assert.equal(CLUSTER_MEMORY_DEFAULTS.maxLimit, 32);
  assert.equal(CLUSTER_MEMORY_DEFAULTS.defaultVisibility, 'shared');
  const ports = createClusterMemoryPorts();
  assert.deepEqual(Object.keys(ports.memory).sort(), ['erase', 'query', 'write']);
  for (const bad of [null, 'x', { extra: 1 }, { defaultLimit: 0 }, { maxLimit: 100 }, { defaultVisibility: 'public' }]) {
    throwsCode(() => createClusterMemoryPorts(bad as never), CLUSTER_ERRORS.CONFIG);
  }
});

// ── 13. Node assembly lifecycle and admission ────────────────────────────

test('node assembly exposes the closed clock and sandbox tier vocabularies', () => {
  assert.deepEqual([...CLOCKS], ['logical', 'injected']);
  assert.deepEqual([...SANDBOX_TIERS], ['S0', 'S1', 'S2', 'S3', 'S4']);
});

test('validateStoragePort requires all nine storage methods', () => {
  const storage = new (class {
    append = () => ({}); read = () => ({}); position = () => 0; fold = () => ({}); checkpoint = () => ({});
    fence = () => ({}); mirror = () => ({}); view = () => ({}); promote = () => ({});
  })();
  assert.equal(validateStoragePort(storage), storage);
  for (const bad of [null, 'x', 7, {}, []]) {
    throwsCode(() => validateStoragePort(bad), NODE_ERRORS.STORAGE_PORT);
  }
  const missing = { append: () => ({}) };
  assert.throws(() => validateStoragePort(missing), (e: unknown) => {
    assert.equal(codeOf(e), NODE_ERRORS.STORAGE_PORT);
    assert.equal(String((e as Error).message).includes('read'), true);
    return true;
  });
});

test('createAssembly validates every option and manages its lifecycle', async () => {
  const storage = validateStoragePort({
    append: () => ({}), read: () => ({}), position: () => 0, fold: () => ({}), checkpoint: () => ({}),
    fence: () => ({}), mirror: () => ({}), view: () => ({}), promote: () => ({}),
  });
  throwsCode(() => createAssembly('x' as never), NODE_ERRORS.ASSEMBLY_SCHEMA);
  throwsCode(() => createAssembly({ storage: null } as never), NODE_ERRORS.STORAGE_PORT);
  throwsCode(() => createAssembly({ storage, clock: 'wall' } as never), NODE_ERRORS.ASSEMBLY_SCHEMA);
  throwsCode(() => createAssembly({ storage, sandboxTier: 'S5' } as never), NODE_ERRORS.ASSEMBLY_SCHEMA);
  throwsCode(() => createAssembly({ storage, onReady: 'x' } as never), NODE_ERRORS.ASSEMBLY_SCHEMA);
  throwsCode(() => createAssembly({ storage, onClose: 'x' } as never), NODE_ERRORS.ASSEMBLY_SCHEMA);
  const events: string[] = [];
  const assembly = createAssembly({
    storage,
    capabilities: 'core',
    clock: 'injected',
    sandboxTier: 'S2',
    onReady: async () => { events.push('ready'); },
    onClose: async () => { events.push('close'); },
  });
  assert.equal(assembly.state, 'created');
  assert.equal(assembly.clock, 'injected');
  assert.equal(assembly.sandboxTier, 'S2');
  assert.deepEqual(assembly.capabilities, { agent: true, sandbox: true, skills: false, gateway: false });
  const echoed = await assembly.ready();
  assert.equal(echoed.agent, true);
  assert.equal(assembly.state, 'ready');
  await assembly.ready();
  assert.deepEqual(events, ['ready']);
  assert.deepEqual(assembly.assertEcho(assembly.capabilities), assembly.capabilities);
  await assembly.close();
  assert.equal(assembly.state, 'closed');
  assert.equal(await assembly.close(), false);
  await assert.rejects(() => assembly.ready(), (e: unknown) => codeOf(e) === NODE_ERRORS.STOPPED);
});

const ADMISSION_CASES: ReadonlyArray<readonly [string, unknown, string | null]> = [
  ['not object', 'x', NODE_ERRORS.ASSEMBLY_SCHEMA],
  ['missing resolve', {}, NODE_ERRORS.ASSEMBLY_SCHEMA],
  ['resolve not function', { resolve: 'x' }, NODE_ERRORS.ASSEMBLY_SCHEMA],
  ['available not array', { resolve: () => ({}), available: 'S0' }, NODE_ERRORS.ASSEMBLY_SCHEMA],
  ['available entries', { resolve: () => ({}), available: [1] }, NODE_ERRORS.ASSEMBLY_SCHEMA],
  ['bad profile', { resolve: () => ({}), available: [], profile: 'test' }, NODE_ERRORS.ASSEMBLY_SCHEMA],
  ['resolve throws', { resolve: () => { throw Object.assign(new Error('no'), { code: 'E_TIER' }); }, available: ['S0'] }, NODE_ERRORS.SANDBOX_TIER],
  ['resolve non object', { resolve: () => null, available: ['S0'] }, NODE_ERRORS.SANDBOX_TIER],
  ['inconsistent degrade', {
    resolve: () => ({ declaredTier: 'S2', effectiveTier: 'S1', degraded: false, profile: 'production', isolationTier: 'S1', providerTier: 'M' }),
    available: ['S2'],
  }, NODE_ERRORS.SANDBOX_TIER],
  ['bad isolation tier', {
    resolve: () => ({ declaredTier: 'S2', effectiveTier: 'S2', degraded: false, profile: 'production', isolationTier: 'S9', providerTier: 'M' }),
    available: ['S2'],
  }, NODE_ERRORS.SANDBOX_TIER],
  ['missing provider tier', {
    resolve: () => ({ declaredTier: 'S2', effectiveTier: 'S2', degraded: false, profile: 'production', isolationTier: 'S2' }),
    available: ['S2'],
  }, NODE_ERRORS.SANDBOX_TIER],
];

for (const [name, sandboxAdmission, expected] of ADMISSION_CASES) {
  test(`createAssembly refuses sandbox admission: ${name}`, () => {
    const storage = validateStoragePort({
      append: () => ({}), read: () => ({}), position: () => 0, fold: () => ({}), checkpoint: () => ({}),
      fence: () => ({}), mirror: () => ({}), view: () => ({}), promote: () => ({}),
    });
    assert.throws(
      () => createAssembly({ storage, sandboxAdmission } as never),
      (e: unknown) => codeOf(e) === expected,
    );
  });
}

test('createAssembly records a consistent sandbox admission result', () => {
  const storage = validateStoragePort({
    append: () => ({}), read: () => ({}), position: () => 0, fold: () => ({}), checkpoint: () => ({}),
    fence: () => ({}), mirror: () => ({}), view: () => ({}), promote: () => ({}),
  });
  let seen: unknown = null;
  const assembly = createAssembly({
    storage, sandboxTier: 'S2',
    sandboxAdmission: {
      available: ['S2'],
      resolve: (input: unknown) => {
        seen = input;
        return { declaredTier: 'S2', effectiveTier: 'S2', degraded: false, profile: 'production', isolationTier: 'S2', providerTier: 'M' };
      },
    },
  });
  assert.deepEqual(seen, { declared: 'S2', available: ['S2'], profile: 'production' });
  assert.deepEqual(assembly.sandboxAdmission, {
    declaredTier: 'S2', effectiveTier: 'S2', degraded: false, profile: 'production', isolationTier: 'S2', providerTier: 'M',
  });
  const without = createAssembly({ storage });
  assert.equal(without.sandboxAdmission, null);
  throwsCode(() => assembly.assertEcho({ agent: false, sandbox: true, skills: false, gateway: false }), NODE_ERRORS.CAPABILITY_MISSING);
});

// ── 14. Node durable memory host ─────────────────────────────────────────

const memoryRequest = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  contract: MEMORY_PROVIDER_CONTRACT, schema: MEMORY_SCHEMA_VERSIONS.REQUEST, scope: 'remote',
  query: 'hello', limit: 5, ticket: null, owner: null, deviceId: null, context: null, ...extra,
});

test('node memory host validates options and exposes the provider contract', () => {
  assert.deepEqual(NODE_MEMORY_KINDS, { ENTRY: 'memory.entry', TICKET: 'memory.ticket', REDEEM: 'memory.ticket.redeem' });
  const storage = new (class { entries: unknown[] = []; async append() { return { position: 0, digest: 'd' }; } async read() { return { records: [] }; } })();
  for (const bad of [null, 'x', {}, { storage: null }, { storage, epoch: -1 }, { storage, epoch: 1.5 }, { storage, name: '' },
    { storage, owner: '' }, { storage, deviceId: 7 }, { storage, now: 'x' }, { storage, token: 'x' },
    { storage, backend: {} }, { storage, extra: 1 }]) {
    throwsCode(() => createNodeMemoryHost(bad as never), NODE_ERRORS.CONFIG);
  }
  const host = createNodeMemoryHost({ storage, owner: 'acme', deviceId: 'dev-1', name: 'host-mem' });
  assert.equal(host.provider.name, 'host-mem');
  assert.deepEqual(host.provider.describe(), { localRecall: true });
  assert.equal(host.provider.ownerOf(), 'acme');
  assert.equal(host.provider.deviceId(), 'dev-1');
});

test('node memory host stores, dedupes and recalls entries through the journal backend', async () => {
  const storage = new (class {
    entries: Array<Record<string, unknown>> = [];
    async append(input: { body: Record<string, unknown> }) {
      this.entries.push(input.body);
      return { position: this.entries.length, digest: `d${this.entries.length}` };
    }
    async read() {
      return { records: this.entries.map((body, i) => ({ position: i, body })) };
    }
  })();
  const host = createNodeMemoryHost({ storage });
  const proposal = (text: string, id: string | null = null): Record<string, unknown> => ({
    contract: MEMORY_PROVIDER_CONTRACT, schema: MEMORY_SCHEMA_VERSIONS.REQUEST,
    entry: { id, text }, owner: null, deviceId: null, context: null,
  });
  const propose = (text: string, id: string | null = null): Promise<Record<string, unknown>> =>
    host.provider.propose(proposal(text, id)) as Promise<Record<string, unknown>>;
  const first = await propose('hello world');
  assert.equal(first.admitted, true);
  assert.equal(first.reason, 'stored');
  const duplicate = await propose('hello world');
  assert.equal(duplicate.admitted, false);
  assert.equal(duplicate.reason, 'duplicate');
  assert.equal(duplicate.id, first.id);
  const explicit = await propose('another entry', 'fixed-id');
  assert.equal(explicit.id, 'fixed-id');
  const sameId = await propose('different text', 'fixed-id');
  assert.equal(sameId.admitted, false);
  assert.equal(sameId.id, 'fixed-id');
  const recalled = await host.provider.recall(memoryRequest({ query: 'hello' })) as { items: Array<{ id: string; text: string }> };
  assert.equal(recalled.items.length, 1);
  assert.equal(recalled.items[0]?.id, first.id);
  const miss = await host.provider.recall(memoryRequest({ query: 'hello', limit: 0 }));
  assert.deepEqual(miss, { skipped: { code: 'E_MEMORY_TICKET_INVALID' } });
});

const proposalEnvelope = (extra: Record<string, unknown> = {}, entry: unknown = { id: null, text: 'ok' }): Record<string, unknown> => ({
  contract: MEMORY_PROVIDER_CONTRACT, schema: MEMORY_SCHEMA_VERSIONS.REQUEST,
  entry, owner: null, deviceId: null, context: null, ...extra,
});

const MEMORY_BAD_PROPOSALS: ReadonlyArray<readonly [string, unknown]> = [
  ['null', null],
  ['string', 'x'],
  ['missing contract', { schema: MEMORY_SCHEMA_VERSIONS.REQUEST, entry: { id: null, text: 'ok' } }],
  ['bad contract', proposalEnvelope({ contract: 'other' })],
  ['bad schema', proposalEnvelope({ schema: 'operon.memory.request/2' })],
  ['missing entry', { contract: MEMORY_PROVIDER_CONTRACT, schema: MEMORY_SCHEMA_VERSIONS.REQUEST, owner: null, deviceId: null, context: null }],
  ['empty text', proposalEnvelope({}, { id: null, text: '   ' })],
  ['long text', proposalEnvelope({}, { id: null, text: 'x'.repeat(2001) })],
  ['bad id', proposalEnvelope({}, { id: 7, text: 'ok' })],
  ['extra field', proposalEnvelope({ extra: 1 })],
];

for (const [name, request] of MEMORY_BAD_PROPOSALS) {
  test(`node memory propose reports invalid entry: ${name}`, async () => {
    const storage = { async append() { return { position: 0, digest: 'd' }; }, async read() { return { records: [] }; } };
    const host = createNodeMemoryHost({ storage });
    assert.deepEqual(await host.provider.propose(request), { admitted: false, id: null, reason: 'invalid-entry' });
  });
}

const MEMORY_BAD_RECALLS: ReadonlyArray<readonly [string, unknown]> = [
  ['null', null],
  ['string', 'x'],
  ['bad contract', { ...memoryRequest(), contract: 'x' }],
  ['bad schema', { ...memoryRequest(), schema: 'x' }],
  ['bad scope', { ...memoryRequest(), scope: 'near' }],
  ['empty query', { ...memoryRequest(), query: '' }],
  ['bad limit', { ...memoryRequest(), limit: 0 }],
  ['extra field', { ...memoryRequest(), extra: 1 }],
  ['bad ticket', { ...memoryRequest(), ticket: { schema: 'x', token: 't' } }],
];

for (const [name, request] of MEMORY_BAD_RECALLS) {
  test(`node memory recall reports invalid request: ${name}`, async () => {
    const storage = { async append() { return { position: 0, digest: 'd' }; }, async read() { return { records: [] }; } };
    const host = createNodeMemoryHost({ storage });
    const result = await host.provider.recall(request);
    assert.deepEqual(result, { skipped: { code: 'E_MEMORY_TICKET_INVALID' } });
  });
}

test('node memory ticket issue, validation, expiry and single-use redemption', async () => {
  let tick = 1000;
  const receipt = () => {
    throw new Error('unused');
  };
  assert.equal(typeof receipt, 'function');
  const storage = new (class {
    entries: Array<Record<string, unknown>> = [];
    async append(input: { body: Record<string, unknown> }) {
      this.entries.push(input.body);
      return { position: this.entries.length, digest: `d${this.entries.length}` };
    }
    async read() {
      return { records: this.entries.map((body, i) => ({ position: i, body })) };
    }
  })();
  let counter = 0;
  const host = createNodeMemoryHost({ storage, deviceId: 'dev-1', token: () => `tok-${++counter}`, now: () => tick });
  const ticket = await host.issueTicket({ query: 'hello', deviceId: 'dev-1', expiresAt: tick + 100 });
  assert.deepEqual(ticket, { schema: MEMORY_SCHEMA_VERSIONS.TICKET, token: 'tok-1' });
  await host.provider.propose({
    contract: MEMORY_PROVIDER_CONTRACT, schema: MEMORY_SCHEMA_VERSIONS.REQUEST,
    entry: { id: null, text: 'hello world' }, owner: null, deviceId: 'dev-1', context: null,
  });
  const local = (t: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> =>
    ({ ...memoryRequest({ scope: 'local', ticket: t }), ...extra });
  const first = await host.provider.recall(local(ticket)) as { items: unknown[] };
  assert.equal(first.items.length, 1);
  const replay = await host.provider.recall(local(ticket));
  assert.deepEqual(replay, { skipped: { code: 'E_MEMORY_TICKET_REPLAYED' } });
  const missing = await host.provider.recall({ ...memoryRequest({ scope: 'local' }) });
  assert.deepEqual(missing, { skipped: { code: 'E_MEMORY_TICKET_MISSING' } });
  const queryTicket = await host.issueTicket({ query: 'hello', deviceId: 'dev-1' });
  const wrongQuery = await host.provider.recall(local(queryTicket, { query: 'other' }));
  assert.deepEqual(wrongQuery, { skipped: { code: 'E_MEMORY_TICKET_INVALID' } });
  const deviceTicket = await host.issueTicket({ query: 'hello', deviceId: 'dev-1' });
  const otherDevice = await host.provider.recall(local(deviceTicket, { deviceId: 'dev-2' })) as { items: unknown[] };
  assert.equal(otherDevice.items.length, 1);
  const expiring = await host.issueTicket({ query: 'hello', deviceId: 'dev-1', expiresAt: tick + 10 });
  tick = 2000;
  const expired = await host.provider.recall(local(expiring));
  assert.deepEqual(expired, { skipped: { code: 'E_MEMORY_TICKET_EXPIRED' } });
  const unknown = await host.provider.recall(local({ schema: MEMORY_SCHEMA_VERSIONS.TICKET, token: 'missing' }));
  assert.deepEqual(unknown, { skipped: { code: 'E_MEMORY_TICKET_INVALID' } });
  await assert.rejects(() => host.issueTicket({ extra: 1 }), (e: unknown) => codeOf(e) === NODE_ERRORS.MEMORY_INPUT);
  await assert.rejects(() => host.issueTicket({ query: '' }), (e: unknown) => codeOf(e) === NODE_ERRORS.MEMORY_INPUT);
  await assert.rejects(() => host.issueTicket({ expiresAt: -1 }), (e: unknown) => codeOf(e) === NODE_ERRORS.MEMORY_INPUT);
  await assert.rejects(() => host.issueTicket('x'), (e: unknown) => codeOf(e) === NODE_ERRORS.MEMORY_INPUT);
  const a = await host.issueTicket();
  const b = await host.issueTicket();
  assert.notEqual(a.token, b.token);
});

test('node memory host accepts an injected backend and reports provider failures', async () => {
  const storage = { async append() { return { position: 0, digest: 'd' }; }, async read() { return { records: [] }; } };
  const seen: string[] = [];
  const backend = {
    recall: (request: { query: string }) => { seen.push(`recall:${request.query}`); return [{ id: 'i1', text: 't', score: 1, state: 'active' as const }]; },
    propose: (request: { text: string }) => { seen.push(`propose:${request.text}`); return { admitted: true, id: 'i1', reason: 'stored' }; },
  };
  const host = createNodeMemoryHost({ storage, backend });
  const proposed = await host.provider.propose({
    contract: MEMORY_PROVIDER_CONTRACT, schema: MEMORY_SCHEMA_VERSIONS.REQUEST,
    entry: { id: null, text: 'abc' }, owner: null, deviceId: null, context: null,
  });
  assert.deepEqual(proposed, { admitted: true, id: 'i1', reason: 'stored' });
  const recalled = await host.provider.recall(memoryRequest());
  assert.equal((recalled as { items: unknown[] }).items.length, 1);
  assert.deepEqual(seen, ['propose:abc', 'recall:hello']);
  const failing = createNodeMemoryHost({
    storage,
    backend: { recall: () => { throw new Error('down'); }, propose: () => { throw new Error('down'); } },
  });
  assert.deepEqual(await failing.provider.recall(memoryRequest()), { skipped: { code: 'E_MEMORY_PROVIDER_FAILED' } });
  assert.deepEqual(await failing.provider.propose({
    contract: MEMORY_PROVIDER_CONTRACT, schema: MEMORY_SCHEMA_VERSIONS.REQUEST,
    entry: { id: null, text: 'x' }, owner: null, deviceId: null, context: null,
  }), { admitted: false, id: null, reason: 'provider-failed' });
  throwsCode(() => createNodeMemoryHost({ storage, backend, embedder: { embed: () => [] } }), NODE_ERRORS.CONFIG);
});
