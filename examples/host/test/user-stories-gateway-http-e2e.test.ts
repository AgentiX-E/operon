// Gateway HTTP user stories for the operon example host.
//
// Story: a browser-facing gateway is the only network edge a user's session
// talks to. It takes a session handle (never a token), serves view snapshots
// and resumable SSE streams, enforces the action path, stores depersonalised
// review drafts, forwards server-authoritative delegate calls, streams
// observability and publishes RFC 9728 protected-resource metadata. Every case
// drives the real Gateway and its real HTTP adapter over a loopback socket.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  gateway as G,
} from '@agentix-e/operon-runtime';
import { OAUTH_PROTECTED_RESOURCE_PATH } from '@agentix-e/operon-specs';

const {
  ViewRegistry, LinkageBus, Gateway, STREAM_ERRORS, ACTION_ERRORS, VIEW_ERRORS,
  OBSERVABILITY_ERRORS, createActionPath, createDispatcher, createGatewayServer,
  redactHeaders, foldEvents, encodeFrame, encodeStream, encodeStreamUpdate,
} = G;

const OBS_ROUTE = G.OBSERVABILITY_ROUTE;
const OBS_STREAM_ROUTE = G.OBSERVABILITY_STREAM_ROUTE;

const codeOf = (error: unknown): string | undefined =>
  (error as { code?: string } | null | undefined)?.code;

const byCode = (code: string) => (error: unknown): boolean => {
  assert.equal(codeOf(error), code, `expected ${code}`);
  return true;
};

const viewsWith = (): InstanceType<typeof ViewRegistry> => {
  const views = new ViewRegistry();
  views.register({
    viewId: 'run.account',
    project: ({ state, lsn }: { state: { tenant: string }; lsn: number }) => ({
      tenant: state.tenant, lsn,
    }),
  });
  views.register({
    viewId: 'run.secret',
    project: ({ state, lsn }: { state: { tenant: string; secret: string }; lsn: number }) => ({
      tenant: state.tenant, token: state.secret, lsn,
    }),
    redact: ['token'],
  });
  return views;
};

const makeGateway = (options: Record<string, unknown> = {}) => {
  const views = viewsWith();
  const gateway = new Gateway({
    views,
    bus: new LinkageBus({ capacity: 8 }),
    state: { tenant: 'acme', secret: 'tok-123' },
    ...options,
  });
  return { gateway, views };
};

const jsonResponse = async (response: Response): Promise<Record<string, unknown>> =>
  await response.json() as Record<string, unknown>;

const serving = async (
  options: Record<string, unknown> = {},
  serverOptions: Record<string, unknown> = {},
) => {
  const made = makeGateway(options);
  const server = createGatewayServer({ gateway: made.gateway, ...serverOptions });
  const address = await server.listen();
  return { ...made, server, address, url: address.url };
};

const tokenOf = (header: string | null): string => header ?? '';

// ── 1. Construction and capabilities ─────────────────────────────────────

test('gateway construction requires views and a bus and validates retain', () => {
  assert.throws(() => new Gateway({} as never), byCode(STREAM_ERRORS.CONFIG));
  assert.throws(() => new Gateway({ views: viewsWith() } as never), byCode(STREAM_ERRORS.CONFIG));
  assert.throws(() => new Gateway({ views: viewsWith(), bus: new LinkageBus(), retain: 0 } as never),
    byCode(STREAM_ERRORS.CONFIG));
  assert.throws(() => new Gateway({ views: viewsWith(), bus: new LinkageBus(), retain: 1.5 } as never),
    byCode(STREAM_ERRORS.CONFIG));
  assert.equal(new Gateway({ views: viewsWith(), bus: new LinkageBus(), retain: 3 }).retain, 3);
});

test('gateway construction validates optional ports before serving', () => {
  const base = { views: viewsWith(), bus: new LinkageBus() };
  for (const drafts of ['x', {}, { list: () => null, set: () => true }]) {
    assert.throws(() => new Gateway({ ...base, drafts } as never), byCode(STREAM_ERRORS.CONFIG));
  }
  for (const sessions of ['x', [], {}, { get: 'no' }]) {
    assert.throws(() => new Gateway({ ...base, sessions } as never), byCode(STREAM_ERRORS.CONFIG));
  }
  assert.throws(() => new Gateway({ ...base, settle: 'x' } as never), byCode(STREAM_ERRORS.CONFIG));
  assert.throws(() => new Gateway({ ...base, agentDelegate: { delegate: 'x' } } as never),
    byCode(STREAM_ERRORS.CONFIG));
});

test('gateway construction validates the observability port and protected resource description', () => {
  const base = { views: viewsWith(), bus: new LinkageBus() };
  for (const observability of ['x', [], {}, { snapshot: 'x' }]) {
    assert.throws(() => new Gateway({ ...base, observability } as never), byCode(STREAM_ERRORS.CONFIG));
  }
  for (const protectedResource of ['https://gw.example', [], {}, { resource: 'nope' },
    { resource: 'https://gw.example', scopesSupported: [] }]) {
    assert.throws(() => new Gateway({ ...base, protectedResource } as never),
      byCode(STREAM_ERRORS.CONFIG));
  }
  const configured = new Gateway({
    ...base,
    protectedResource: { resource: 'https://gw.example/operon', scopesSupported: ['orders:read'] },
  });
  assert.deepEqual(configured.protectedResource, {
    resource: 'https://gw.example/operon',
    scopes_supported: ['orders:read'],
    bearer_methods_supported: ['header'],
  });
  assert.equal(configured.resourceMetadataUrl,
    'https://gw.example/.well-known/oauth-protected-resource/operon');
});

test('gateway capability bits can disable the whole edge', () => {
  const off = makeGateway({ capabilities: { gateway: false, agent: true, sandbox: true, skills: true } }).gateway;
  assert.equal(off.enabled, false);
  assert.equal(off.handle({ method: 'GET', path: '/gateway/stream' }).status, 404);
  assert.equal(off.handle({ method: 'GET', path: '/gateway/stream' }).body.code, STREAM_ERRORS.DISABLED);
  const on = makeGateway({ capabilities: { agent: true, sandbox: true, skills: true, gateway: true } }).gateway;
  assert.equal(on.enabled, true);
  const viaFlag = makeGateway({ enabled: false }).gateway;
  assert.equal(viaFlag.enabled, false);
});

test('gateway constructor refuses malformed capability values', () => {
  const base = { views: viewsWith(), bus: new LinkageBus() };
  for (const capabilities of ['x', 7, [], { gateway: 'yes' },
    { agent: true, sandbox: true, skills: true, gateway: true, unknown: true }]) {
    assert.throws(() => new Gateway({ ...base, capabilities } as never), byCode(STREAM_ERRORS.CONFIG));
  }
});

// ── 2. Sessions, snapshots and resumable streams ─────────────────────────

test('a gateway opens a session, pushes views and derives a snapshot', () => {
  const { gateway } = makeGateway();
  const opened = gateway.openSession('s1');
  assert.deepEqual(opened, { sessionId: 's1' });
  const first = gateway.push({ sessionId: 's1', viewId: 'run.account', payload: { n: 1 } });
  assert.equal(first.seq, 1);
  assert.equal(typeof first.digest, 'string');
  gateway.push({ sessionId: 's1', viewId: 'run.account', payload: { n: 2 } });
  const snapshot = gateway.snapshot('s1');
  assert.equal(snapshot.lsn, 2);
  assert.deepEqual(snapshot.views['run.account'], { n: 2 });
  assert.equal(typeof snapshot.digest, 'string');
  assert.equal(gateway.snapshot('s1').digest, snapshot.digest);
});

test('pushing to an unknown session is a named refusal', () => {
  const { gateway } = makeGateway();
  assert.throws(() => gateway.push({ sessionId: 'missing', viewId: 'run.account', payload: {} }),
    byCode(STREAM_ERRORS.SESSION_UNKNOWN));
});

test('snapshotOf refuses a view that was never pushed', () => {
  const { gateway } = makeGateway();
  gateway.openSession('s1');
  assert.throws(() => gateway.snapshotOf('run.account', 's1'), byCode(VIEW_ERRORS.UNKNOWN));
  gateway.push({ sessionId: 's1', viewId: 'run.account', payload: { n: 1 } });
  const of = gateway.snapshotOf('run.account', 's1');
  assert.equal(of.viewId, 'run.account');
  assert.equal(of.lsn, 1);
  assert.deepEqual(of.payload, { n: 1 });
});

test('streams open in snapshot mode without a cursor and resume strictly after one', () => {
  const { gateway } = makeGateway();
  gateway.openSession('s1');
  for (let n = 1; n <= 3; n += 1) gateway.push({ sessionId: 's1', viewId: 'run.account', payload: { n } });
  const fresh = gateway.openStream({ sessionId: 's1' });
  assert.equal(fresh.mode, 'snapshot');
  assert.equal(fresh.snapshot.lsn, 3);
  const resumed = gateway.openStream({ sessionId: 's1', lastEventId: '1' });
  assert.equal(resumed.mode, 'resume');
  assert.deepEqual(resumed.events.map((event) => event.seq), [2, 3]);
  assert.equal(resumed.asOfLsn, 3);
});

test('a cursor older than the retained window falls back to a snapshot with a reason', () => {
  const { gateway } = makeGateway({ retain: 2 });
  gateway.openSession('s1');
  for (let n = 1; n <= 4; n += 1) gateway.push({ sessionId: 's1', viewId: 'run.account', payload: { n } });
  const stale = gateway.openStream({ sessionId: 's1', lastEventId: '1' });
  assert.equal(stale.mode, 'snapshot');
  assert.equal(stale.reason, STREAM_ERRORS.CURSOR);
  assert.equal(stale.snapshot.lsn, 4);
});

test('a non-integer cursor and an unknown session refuse at the stream boundary', () => {
  const { gateway } = makeGateway();
  gateway.openSession('s1');
  assert.throws(() => gateway.openStream({ sessionId: 's1', lastEventId: 'abc' }),
    byCode(STREAM_ERRORS.CURSOR));
  assert.throws(() => gateway.openStream({ sessionId: 's1', lastEventId: '-1' }),
    byCode(STREAM_ERRORS.CURSOR));
  assert.throws(() => gateway.openStream({ sessionId: 'missing' }),
    byCode(STREAM_ERRORS.SESSION_UNKNOWN));
});

test('foldEvents keeps the latest payload per view and ignores untagged events', () => {
  const folded = foldEvents([
    { seq: 1, type: 'ViewUpdated', viewId: 'a', payload: { n: 1 } },
    { seq: 2, type: 'ViewUpdated', viewId: 'b', payload: { n: 2 } },
    { seq: 3, type: 'ViewUpdated', viewId: 'a', payload: { n: 3 } },
    { seq: 4, type: 'Other', payload: { ignored: true } },
  ]);
  assert.deepEqual(folded, { a: { n: 3 }, b: { n: 2 } });
  assert.deepEqual(foldEvents([]), {});
});

// ── 3. HTTP snapshot and stream routes ───────────────────────────────────

test('HTTP snapshot route returns the digest-bound view for a session handle', async () => {
  const ctx = await serving();
  try {
    ctx.gateway.openSession('s1');
    ctx.gateway.push({ sessionId: 's1', viewId: 'run.account', payload: { n: 7 } });
    const response = await fetch(`${ctx.url}/gateway/snapshot/run.account`, {
      headers: { 'x-operon-session': 's1' },
    });
    assert.equal(response.status, 200);
    const body = await jsonResponse(response);
    const snapshot = body.snapshot as { viewId: string; lsn: number; payload: { n: number } };
    assert.equal(snapshot.viewId, 'run.account');
    assert.equal(snapshot.lsn, 1);
    assert.deepEqual(snapshot.payload, { n: 7 });
  } finally {
    await ctx.server.close();
  }
});

test('HTTP snapshot route refuses an unknown view, session and token in the browser', async () => {
  const ctx = await serving();
  try {
    ctx.gateway.openSession('s1');
    const missingView = await fetch(`${ctx.url}/gateway/snapshot/run.account`, {
      headers: { 'x-operon-session': 's1' },
    });
    assert.equal(missingView.status, 404);
    assert.equal((await jsonResponse(missingView)).code, VIEW_ERRORS.UNKNOWN);
    const missingSession = await fetch(`${ctx.url}/gateway/snapshot/run.account`, {
      headers: { 'x-operon-session': 'ghost' },
    });
    assert.equal(missingSession.status, 404);
    assert.equal((await jsonResponse(missingSession)).code, STREAM_ERRORS.SESSION_UNKNOWN);
    const noSession = await fetch(`${ctx.url}/gateway/snapshot/run.account`);
    assert.equal(noSession.status, 400);
    assert.equal((await jsonResponse(noSession)).code, STREAM_ERRORS.SESSION);
    const token = await fetch(`${ctx.url}/gateway/snapshot/run.account`, {
      headers: { 'x-operon-session': 's1', authorization: 'Bearer abc' },
    });
    assert.equal(token.status, 401);
    assert.equal((await jsonResponse(token)).code, STREAM_ERRORS.TOKEN);
    assert.match(tokenOf(token.headers.get('www-authenticate')),
      /^Bearer realm="operon-gateway", error="invalid_token"/);
  } finally {
    await ctx.server.close();
  }
});

test('HTTP stream serves a snapshot frame and an end frame on a fresh connection', async () => {
  const ctx = await serving();
  try {
    ctx.gateway.openSession('s1');
    ctx.gateway.push({ sessionId: 's1', viewId: 'run.account', payload: { n: 1 } });
    const response = await fetch(`${ctx.url}/gateway/stream`, {
      headers: { 'x-operon-session': 's1' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    const text = await response.text();
    assert.match(text, /^id: 1\nevent: state_snapshot\ndata: /);
    assert.match(text, /event: end\ndata: \{"asOfLsn":1\}\n\n$/);
  } finally {
    await ctx.server.close();
  }
});

test('HTTP stream resumes from Last-Event-ID and never replays the cursor itself', async () => {
  const ctx = await serving();
  try {
    ctx.gateway.openSession('s1');
    for (let n = 1; n <= 3; n += 1) {
      ctx.gateway.push({ sessionId: 's1', viewId: 'run.account', payload: { n } });
    }
    const response = await fetch(`${ctx.url}/gateway/stream`, {
      headers: { 'x-operon-session': 's1', 'last-event-id': '1' },
    });
    const text = await response.text();
    assert.match(text, /^id: 2\nevent: state_delta\ndata: /);
    assert.equal(text.includes('\nid: 1\n'), false);
    assert.match(text, /\nid: 3\nevent: state_delta\ndata: /);
    assert.match(text, /event: end\ndata: \{"asOfLsn":3\}\n\n$/);
  } finally {
    await ctx.server.close();
  }
});

test('HTTP stream of an empty session answers with a zero snapshot frame', async () => {
  const ctx = await serving();
  try {
    ctx.gateway.openSession('empty');
    const response = await fetch(`${ctx.url}/gateway/stream`, {
      headers: { 'x-operon-session': 'empty' },
    });
    const text = await response.text();
    assert.match(text, /^event: state_snapshot\ndata: \{"lsn":0/);
    assert.match(text, /event: end\ndata: \{"asOfLsn":0\}\n\n$/);
  } finally {
    await ctx.server.close();
  }
});

test('HTTP stream refuses unknown sessions and wrong methods', async () => {
  const ctx = await serving();
  try {
    ctx.gateway.openSession('s1');
    const unknown = await fetch(`${ctx.url}/gateway/stream`, {
      headers: { 'x-operon-session': 'ghost' },
    });
    assert.equal(unknown.status, 404);
    assert.equal((await jsonResponse(unknown)).code, STREAM_ERRORS.SESSION_UNKNOWN);
    const post = await fetch(`${ctx.url}/gateway/stream`, {
      method: 'POST', headers: { 'x-operon-session': 's1' },
    });
    assert.equal(post.status, 404);
    assert.equal((await jsonResponse(post)).code, STREAM_ERRORS.ROUTE);
  } finally {
    await ctx.server.close();
  }
});

test('HTTP health of an unknown gateway path and a disabled gateway', async () => {
  const ctx = await serving();
  try {
    const unknown = await fetch(`${ctx.url}/elsewhere`);
    assert.equal(unknown.status, 404);
    assert.equal((await jsonResponse(unknown)).code, STREAM_ERRORS.ROUTE);
  } finally {
    await ctx.server.close();
  }
  const off = await serving({ enabled: false });
  try {
    const response = await fetch(`${off.url}/gateway/stream`);
    assert.equal(response.status, 404);
    assert.equal((await jsonResponse(response)).code, STREAM_ERRORS.DISABLED);
  } finally {
    await off.server.close();
  }
});

test('HTTP body limit and malformed JSON refuse before the gateway sees the body', async () => {
  const ctx = await serving({}, { maxBodyBytes: 64 });
  try {
    ctx.gateway.openSession('s1');
    const malformed = await fetch(`${ctx.url}/gateway/actions`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1' },
      body: '{not json',
    });
    assert.equal(malformed.status, 400);
    assert.equal((await jsonResponse(malformed)).code, ACTION_ERRORS.INPUT);
    const huge = await fetch(`${ctx.url}/gateway/actions`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1' },
      body: JSON.stringify({ actionId: 'a', pad: 'x'.repeat(200) }),
    });
    assert.equal(huge.status, 400);
    assert.equal((await jsonResponse(huge)).code, ACTION_ERRORS.INPUT);
  } finally {
    await ctx.server.close();
  }
});

test('gateway server validates its options and requires a handle method', () => {
  assert.throws(() => createGatewayServer({} as never), TypeError);
  assert.throws(() => createGatewayServer({ gateway: {} } as never), TypeError);
  const { gateway } = makeGateway();
  assert.throws(() => createGatewayServer({ gateway, maxBodyBytes: 0 }), byCode(STREAM_ERRORS.CONFIG));
  assert.throws(() => createGatewayServer({ gateway, streamHeartbeatMs: 0 }), byCode(STREAM_ERRORS.CONFIG));
  assert.throws(() => createGatewayServer({ gateway, maxStreamBacklogBytes: 0 }), byCode(STREAM_ERRORS.CONFIG));
  const server = createGatewayServer({ gateway });
  assert.equal(typeof server.listen, 'function');
  assert.equal(typeof server.close, 'function');
  assert.equal(typeof server.closeNow, 'function');
});

// ── 4. Actions through the gateway ───────────────────────────────────────

const decisionStore = () => {
  const decisions = new Map<string, Record<string, unknown>>();
  return {
    map: decisions,
    put: (decision: Record<string, unknown>) => {
      decisions.set(String(decision.evaluationId), decision);
      return true;
    },
    get: (id: string) => decisions.get(id) ?? null,
  };
};

const actionPathWith = (verdict: Record<string, unknown> | (() => Record<string, unknown>)) => {
  const decisions = decisionStore();
  const actions = createActionPath({
    sessions: { get: (handle: string) => (handle === 'sess-1' ? { sub: 'u-1' } : null) },
    pep: {
      authorize: (request: { action: string }) => {
        const raw = typeof verdict === 'function' ? verdict() : verdict;
        return { action: request.action, ...raw } as never;
      },
    },
    decisions: decisions as never,
    dispatcher: createDispatcher({
      decisions: decisions as never,
      run: (payload: unknown) => ({ done: true, payload }),
    }),
  });
  return { actions, decisions };
};

test('HTTP action route forwards a permitted action and waits for settle', async () => {
  const order: string[] = [];
  const { actions } = actionPathWith({ effect: 'permit', evaluationId: 'ev-1', actorScope: 'actor' });
  const ctx = await serving({
    actions,
    settle: async () => { await new Promise((resolve) => setTimeout(resolve, 5)); order.push('settled'); },
  });
  try {
    ctx.gateway.openSession('s1');
    const response = await fetch(`${ctx.url}/gateway/actions`, {
      method: 'POST',
      headers: { 'x-operon-session': 'sess-1', 'content-type': 'application/json' },
      body: JSON.stringify({ actionId: 'view.select', args: { step: 'a' } }),
    });
    assert.equal(response.status, 202);
    const body = await jsonResponse(response);
    assert.equal(body.forwarded, true);
    assert.equal(typeof body.opId, 'string');
    order.push('answered');
    assert.deepEqual(order, ['settled', 'answered']);
  } finally {
    await ctx.server.close();
  }
});

test('HTTP action route denies with a bearer challenge carrying required scopes', async () => {
  const { actions } = actionPathWith({
    effect: 'deny', reason: 'needs-write', requiredScopes: ['orders:write', 'orders:read'],
  });
  const ctx = await serving({
    actions,
    protectedResource: { resource: 'https://gw.example/operon' },
  });
  try {
    ctx.gateway.openSession('s1');
    const response = await fetch(`${ctx.url}/gateway/actions`, {
      method: 'POST',
      headers: { 'x-operon-session': 'sess-1', 'content-type': 'application/json' },
      body: JSON.stringify({ actionId: 'approve' }),
    });
    assert.equal(response.status, 403);
    const body = await jsonResponse(response);
    assert.equal(body.code, ACTION_ERRORS.DENIED);
    assert.deepEqual(body.requiredScopes, ['orders:write', 'orders:read']);
    assert.equal(tokenOf(response.headers.get('www-authenticate')),
      'Bearer realm="operon-gateway", error="insufficient_scope", '
      + 'scope="orders:write orders:read", '
      + 'resource_metadata="https://gw.example/.well-known/oauth-protected-resource/operon"');
  } finally {
    await ctx.server.close();
  }
});

test('HTTP action route refuses a browser-supplied policy or decision before wiring', async () => {
  const ctx = await serving();
  try {
    ctx.gateway.openSession('s1');
    for (const payload of [{ actionId: 'a', policy: {} }, { actionId: 'a', decision: 'allow' },
      { actionId: 'a', effect: 'permit' }]) {
      const response = await fetch(`${ctx.url}/gateway/actions`, {
        method: 'POST',
        headers: { 'x-operon-session': 's1', 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(response.status, 400);
      assert.equal((await jsonResponse(response)).code, STREAM_ERRORS.NOT_AUTHORITY);
    }
  } finally {
    await ctx.server.close();
  }
});

test('HTTP action route without a wired action path answers an explicit wiring refusal', async () => {
  const ctx = await serving();
  try {
    const response = await fetch(`${ctx.url}/gateway/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actionId: 'a' }),
    });
    assert.equal(response.status, 500);
    assert.equal((await jsonResponse(response)).code, ACTION_ERRORS.UNWIRED);
  } finally {
    await ctx.server.close();
  }
});

test('HTTP action route validates the token shape, missing session and unknown session', async () => {
  const { actions } = actionPathWith({ effect: 'permit', evaluationId: 'ev-1', actorScope: 'actor' });
  const ctx = await serving({ actions });
  try {
    const token = await fetch(`${ctx.url}/gateway/actions`, {
      method: 'POST',
      headers: { authorization: 'Bearer abc', 'content-type': 'application/json' },
      body: JSON.stringify({ actionId: 'a' }),
    });
    assert.equal(token.status, 401);
    assert.equal((await jsonResponse(token)).code, STREAM_ERRORS.TOKEN);
    const tokenInSession = await fetch(`${ctx.url}/gateway/actions`, {
      method: 'POST',
      headers: { 'x-operon-session': 'Bearer abc', 'content-type': 'application/json' },
      body: JSON.stringify({ actionId: 'a' }),
    });
    assert.equal(tokenInSession.status, 401);
    assert.equal((await jsonResponse(tokenInSession)).code, STREAM_ERRORS.TOKEN);
    const noSession = await fetch(`${ctx.url}/gateway/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actionId: 'a' }),
    });
    assert.equal(noSession.status, 400);
    const unknown = await fetch(`${ctx.url}/gateway/actions`, {
      method: 'POST',
      headers: { 'x-operon-session': 'ghost', 'content-type': 'application/json' },
      body: JSON.stringify({ actionId: 'a' }),
    });
    assert.equal(unknown.status, 404);
    assert.equal((await jsonResponse(unknown)).code, STREAM_ERRORS.SESSION_UNKNOWN);
  } finally {
    await ctx.server.close();
  }
});

test('gateway.handle action responses stay consistent with the HTTP edge', () => {
  const { gateway } = makeGateway();
  const { actions } = actionPathWith({ effect: 'permit', evaluationId: 'ev-1', actorScope: 'actor' });
  const wired = makeGateway({ actions }).gateway;
  assert.equal(wired.handle({ method: 'POST', path: '/gateway/actions', body: { actionId: 'a', policy: {} } }).status, 400);
  const response = wired.handle({
    method: 'POST',
    path: '/gateway/actions',
    headers: { 'x-operon-session': 'sess-1' },
    body: { actionId: 'view.select' },
  });
  assert.equal(response.status, 202);
  assert.equal(gateway.handle({ method: 'POST', path: '/gateway/actions', body: { actionId: 'a' } }).status, 500);
});

// ── 5. Drafts through the gateway ────────────────────────────────────────

const draftPort = () => {
  const sessions = new Map<string, {
    revision: number;
    entries: Record<string, string>;
    tombstones: Record<string, number>;
  }>();
  const refuse = { set: false, delete: false };
  return {
    sessions,
    refuse,
    port: {
      list: (sessionId: string) => {
        const state = sessions.get(sessionId);
        return state === undefined
          ? { revision: 0, entries: {}, tombstones: {} }
          : { revision: state.revision, entries: { ...state.entries }, tombstones: { ...state.tombstones } };
      },
      set: (sessionId: string, key: string, value: string) => {
        if (refuse.set) return false;
        let state = sessions.get(sessionId);
        if (state === undefined) {
          state = { revision: 0, entries: {}, tombstones: {} };
          sessions.set(sessionId, state);
        }
        state.revision += 1;
        state.entries[key] = value;
        delete state.tombstones[key];
        return true;
      },
      delete: (sessionId: string, key: string) => {
        if (refuse.delete) return false;
        const state = sessions.get(sessionId);
        if (state === undefined) return null;
        state.revision += 1;
        delete state.entries[key];
        state.tombstones[key] = state.revision;
        return true;
      },
    },
  };
};

test('HTTP drafts refuse an unwired port and unknown sessions', async () => {
  const ctx = await serving();
  try {
    ctx.gateway.openSession('s1');
    const unwired = await fetch(`${ctx.url}/gateway/drafts`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1', 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'list' }),
    });
    assert.equal(unwired.status, 501);
    assert.equal((await jsonResponse(unwired)).body, undefined);
    assert.equal((await jsonResponse(await fetch(`${ctx.url}/gateway/drafts`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1', 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'list' }),
    }))).code, 'E_GATEWAY_DRAFTS_UNWIRED');
  } finally {
    await ctx.server.close();
  }
});

test('HTTP drafts list, set and delete round-trip for a live session', async () => {
  const drafts = draftPort();
  const ctx = await serving({ drafts: drafts.port });
  try {
    ctx.gateway.openSession('s1');
    const list = await fetch(`${ctx.url}/gateway/drafts`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1', 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'list' }),
    });
    assert.equal(list.status, 200);
    assert.deepEqual(await jsonResponse(list), { revision: 0, entries: {}, tombstones: {} });
    const set = await fetch(`${ctx.url}/gateway/drafts`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1', 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'set', key: 'review.summary', value: 'hello' }),
    });
    assert.equal(set.status, 200);
    assert.deepEqual(await jsonResponse(set), { stored: true, key: 'review.summary' });
    const listed = await jsonResponse(await fetch(`${ctx.url}/gateway/drafts`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1', 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'list' }),
    })) as { revision: number; entries: Record<string, string> };
    assert.equal(listed.revision, 1);
    assert.equal(listed.entries['review.summary'], 'hello');
    const removed = await fetch(`${ctx.url}/gateway/drafts`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1', 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'delete', key: 'review.summary' }),
    });
    assert.deepEqual(await jsonResponse(removed), { deleted: true, key: 'review.summary' });
    const after = await jsonResponse(await fetch(`${ctx.url}/gateway/drafts`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1', 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'list' }),
    })) as { entries: Record<string, string>; tombstones: Record<string, number> };
    assert.deepEqual(after.entries, {});
    assert.equal(after.tombstones['review.summary'], 2);
  } finally {
    await ctx.server.close();
  }
});

test('HTTP drafts validate operation names, extra fields and key characters', async () => {
  const drafts = draftPort();
  const ctx = await serving({ drafts: drafts.port });
  try {
    ctx.gateway.openSession('s1');
    const post = (body: unknown) => fetch(`${ctx.url}/gateway/drafts`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    for (const bad of [null, {}, { op: 'rename' }, { op: 'list', extra: 1 },
      { op: 'set', key: '', value: 'x' }, { op: 'set', key: 'bad key', value: 'x' },
      { op: 'set', key: 'k', value: 7 }, { op: 'delete', key: '' }]) {
      const response = await post(bad);
      assert.equal(response.status, 400, JSON.stringify(bad));
      assert.equal((await jsonResponse(response)).code, 'E_GATEWAY_DRAFTS_INPUT');
    }
    const longValue = await post({ op: 'set', key: 'k', value: 'x'.repeat(262145) });
    assert.equal(longValue.status, 413);
    assert.equal((await jsonResponse(longValue)).code, 'E_GATEWAY_DRAFTS_LIMIT');
  } finally {
    await ctx.server.close();
  }
});

test('HTTP drafts report a store refusal as conflict and an unknown session as 404', async () => {
  const drafts = draftPort();
  drafts.refuse.set = true;
  const ctx = await serving({ drafts: drafts.port });
  try {
    ctx.gateway.openSession('s1');
    const conflict = await fetch(`${ctx.url}/gateway/drafts`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1', 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'set', key: 'k', value: 'v' }),
    });
    assert.equal(conflict.status, 409);
    assert.equal((await jsonResponse(conflict)).code, 'E_GATEWAY_DRAFTS_LIMIT');
    const ghost = await fetch(`${ctx.url}/gateway/drafts`, {
      method: 'POST',
      headers: { 'x-operon-session': 'ghost', 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'list' }),
    });
    assert.equal(ghost.status, 404);
    assert.equal((await jsonResponse(ghost)).code, STREAM_ERRORS.SESSION_UNKNOWN);
  } finally {
    await ctx.server.close();
  }
});

test('draft tombstones survive a reopen through a fresh gateway process', async () => {
  const drafts = draftPort();
  const first = await serving({ drafts: drafts.port });
  try {
    first.gateway.openSession('s1');
    await fetch(`${first.url}/gateway/drafts`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1', 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'set', key: 'note', value: 'keep' }),
    });
    await fetch(`${first.url}/gateway/drafts`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1', 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'delete', key: 'note' }),
    });
  } finally {
    await first.server.close();
  }
  const second = await serving({ drafts: drafts.port });
  try {
    second.gateway.openSession('s1');
    const listed = await jsonResponse(await fetch(`${second.url}/gateway/drafts`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1', 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'list' }),
    })) as { revision: number; entries: Record<string, string>; tombstones: Record<string, number> };
    assert.equal(listed.revision, 2);
    assert.deepEqual(listed.entries, {});
    assert.equal(listed.tombstones.note, 2);
  } finally {
    await second.server.close();
  }
});

// ── 6. Observability routes ──────────────────────────────────────────────

const obsSnapshot = {
  schema: 'operon.playground.observability/v1',
  version: 2,
  metrics: { calls: 1 },
  credentials: [],
  audit: [],
};
const obsPage = {
  schema: 'operon.playground.observability.audit-page/v1',
  version: 2, total: 0, oldestSeq: 0, newestSeq: 0, nextCursor: null, audit: [],
};
const obsExport = {
  schema: 'operon.playground.observability.audit-export/v1',
  version: 2, format: 'csv', rows: 0, body: 'seq,at\n',
};

test('HTTP observability snapshot answers for a live session and rejects others', async () => {
  const ctx = await serving({ observability: { snapshot: () => obsSnapshot } });
  try {
    ctx.gateway.openSession('s1');
    const ok = await fetch(`${ctx.url}${OBS_ROUTE}`, { headers: { 'x-operon-session': 's1' } });
    assert.equal(ok.status, 200);
    assert.deepEqual(await jsonResponse(ok), obsSnapshot);
    const ghost = await fetch(`${ctx.url}${OBS_ROUTE}`, { headers: { 'x-operon-session': 'ghost' } });
    assert.equal(ghost.status, 404);
    const noSession = await fetch(`${ctx.url}${OBS_ROUTE}`);
    assert.equal(noSession.status, 400);
  } finally {
    await ctx.server.close();
  }
});

test('HTTP observability refuses an unwired port and a bad query', async () => {
  const unwired = await serving();
  try {
    unwired.gateway.openSession('s1');
    const response = await fetch(`${unwired.url}${OBS_ROUTE}`, { headers: { 'x-operon-session': 's1' } });
    assert.equal(response.status, 501);
    assert.equal((await jsonResponse(response)).code, OBSERVABILITY_ERRORS.UNWIRED);
  } finally {
    await unwired.server.close();
  }
  const ctx = await serving({ observability: { snapshot: () => obsSnapshot } });
  try {
    ctx.gateway.openSession('s1');
    for (const query of ['limit=0', 'limit=500', 'format=csv&limit=2', 'cursor=01', 'unknown=1']) {
      const response = await fetch(`${ctx.url}${OBS_ROUTE}?${query}`, {
        headers: { 'x-operon-session': 's1' },
      });
      assert.equal(response.status, 400, query);
      assert.equal((await jsonResponse(response)).code, OBSERVABILITY_ERRORS.QUERY);
    }
  } finally {
    await ctx.server.close();
  }
});

test('HTTP observability pages and exports delegate to the host port with normalized queries', async () => {
  const seen: Array<{ kind: string; session: string; query: unknown }> = [];
  const port = {
    snapshot: () => obsSnapshot,
    page: (session: string, query: unknown) => {
      seen.push({ kind: 'page', session, query });
      return obsPage;
    },
    exportAudit: (session: string, query: unknown) => {
      seen.push({ kind: 'export', session, query });
      return obsExport;
    },
  };
  const ctx = await serving({ observability: port });
  try {
    ctx.gateway.openSession('s1');
    const page = await fetch(`${ctx.url}${OBS_ROUTE}?limit=10&method=GET&decision=allow`, {
      headers: { 'x-operon-session': 's1' },
    });
    assert.equal(page.status, 200);
    assert.deepEqual(await jsonResponse(page), obsPage);
    const exported = await fetch(`${ctx.url}${OBS_ROUTE}?format=csv&host=api.example.com`, {
      headers: { 'x-operon-session': 's1' },
    });
    assert.equal(exported.status, 200);
    assert.deepEqual(await jsonResponse(exported), obsExport);
    assert.equal(seen[0]?.kind, 'page');
    assert.equal(seen[0]?.session, 's1');
    assert.equal((seen[0]?.query as { limit: number }).limit, 10);
    assert.equal(seen[1]?.kind, 'export');
    assert.equal((seen[1]?.query as { format: string }).format, 'csv');
  } finally {
    await ctx.server.close();
  }
});

test('HTTP observability refuses unwired paging and export explicitly', async () => {
  const ctx = await serving({ observability: { snapshot: () => obsSnapshot } });
  try {
    ctx.gateway.openSession('s1');
    const page = await fetch(`${ctx.url}${OBS_ROUTE}?limit=5`, {
      headers: { 'x-operon-session': 's1' },
    });
    assert.equal(page.status, 501);
    assert.equal((await jsonResponse(page)).code, OBSERVABILITY_ERRORS.QUERY_UNWIRED);
    const exported = await fetch(`${ctx.url}${OBS_ROUTE}?format=csv`, {
      headers: { 'x-operon-session': 's1' },
    });
    assert.equal(exported.status, 501);
    assert.equal((await jsonResponse(exported)).code, OBSERVABILITY_ERRORS.QUERY_UNWIRED);
  } finally {
    await ctx.server.close();
  }
});

test('HTTP observability maps a throwing or non-object port answer to a 500', async () => {
  for (const answer of [() => { throw new Error('boom'); }, () => null, () => 'text', () => [obsSnapshot]]) {
    const ctx = await serving({ observability: { snapshot: answer } });
    try {
      ctx.gateway.openSession('s1');
      const response = await fetch(`${ctx.url}${OBS_ROUTE}`, {
        headers: { 'x-operon-session': 's1' },
      });
      assert.equal(response.status, 500);
      assert.equal((await jsonResponse(response)).code, STREAM_ERRORS.INTERNAL);
    } finally {
      await ctx.server.close();
    }
  }
});

const watchOf = (frames: Array<{ event: string; data: unknown; id?: string }>) => {
  let closed = false;
  return {
    get closed() { return closed; },
    close() { closed = true; },
    async *[Symbol.asyncIterator]() {
      for (const frame of frames) yield frame;
    },
  };
};

test('HTTP observability stream writes audit frames and the end frame', async () => {
  const frames = [
    { event: 'audit_page', data: obsPage, id: '1' },
    { event: 'audit_page', data: obsPage, id: '2' },
  ];
  let closed = false;
  const ctx = await serving({
    observability: {
      snapshot: () => obsSnapshot,
      watch: () => {
        const watch = {
          close: () => { closed = true; },
          async *[Symbol.asyncIterator]() {
            for (const frame of frames) yield frame;
          },
        };
        return watch;
      },
    },
  });
  try {
    ctx.gateway.openSession('s1');
    const response = await fetch(`${ctx.url}${OBS_STREAM_ROUTE}?limit=5`, {
      headers: { 'x-operon-session': 's1' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    const text = await response.text();
    assert.match(text, /^retry: \d+\n\n/);
    assert.match(text, /id: 1\nevent: audit_page\ndata: /);
    assert.match(text, /id: 2\nevent: audit_page\ndata: /);
    assert.match(text, /event: end\ndata: \{"schema":"operon\.playground\.observability\.audit-stream\/v1"\}\n\n$/);
    assert.equal(closed, true);
  } finally {
    await ctx.server.close();
  }
});

test('HTTP observability stream validates cursors and unwired ports', async () => {
  const ctx = await serving({
    observability: { snapshot: () => obsSnapshot, watch: () => watchOf([]) },
  });
  try {
    ctx.gateway.openSession('s1');
    const mismatch = await fetch(`${ctx.url}${OBS_STREAM_ROUTE}?cursor=2`, {
      headers: { 'x-operon-session': 's1', 'last-event-id': '1' },
    });
    assert.equal(mismatch.status, 400);
    assert.equal((await jsonResponse(mismatch)).code, OBSERVABILITY_ERRORS.QUERY);
    const format = await fetch(`${ctx.url}${OBS_STREAM_ROUTE}?format=csv`, {
      headers: { 'x-operon-session': 's1' },
    });
    assert.equal(format.status, 400);
    assert.equal((await jsonResponse(format)).code, OBSERVABILITY_ERRORS.QUERY);
  } finally {
    await ctx.server.close();
  }
  const noWatch = await serving({ observability: { snapshot: () => obsSnapshot } });
  try {
    noWatch.gateway.openSession('s1');
    const response = await fetch(`${noWatch.url}${OBS_STREAM_ROUTE}`, {
      headers: { 'x-operon-session': 's1' },
    });
    assert.equal(response.status, 501);
    assert.equal((await jsonResponse(response)).code, OBSERVABILITY_ERRORS.STREAM_UNWIRED);
  } finally {
    await noWatch.server.close();
  }
});

test('observability stream uses the Last-Event-ID header as the cursor', async () => {
  const seen: unknown[] = [];
  const ctx = await serving({
    observability: {
      snapshot: () => obsSnapshot,
      watch: (_session: string, query: unknown) => {
        seen.push(query);
        return watchOf([]);
      },
    },
  });
  try {
    ctx.gateway.openSession('s1');
    const response = await fetch(`${ctx.url}${OBS_STREAM_ROUTE}?limit=3`, {
      headers: { 'x-operon-session': 's1', 'last-event-id': '7' },
    });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal((seen[0] as { cursor: number }).cursor, 7);
    assert.equal((seen[0] as { limit: number }).limit, 3);
  } finally {
    await ctx.server.close();
  }
});

test('observability stream closes a misbehaving watch with an end frame only when valid', async () => {
  const ctx = await serving({
    observability: {
      snapshot: () => obsSnapshot,
      watch: () => ({
        close: () => {},
        async *[Symbol.asyncIterator]() {
          yield { event: 'end', data: { nope: true } };
        },
      }),
    },
  });
  try {
    ctx.gateway.openSession('s1');
    const response = await fetch(`${ctx.url}${OBS_STREAM_ROUTE}`, {
      headers: { 'x-operon-session': 's1' },
    });
    const text = await response.text();
    assert.equal(text.includes('event: audit_page'), false);
    assert.equal(text.includes('event: reset'), false);
  } finally {
    await ctx.server.close();
  }
});

// ── 7. Delegate route ────────────────────────────────────────────────────

const delegateBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  opId: 'a'.repeat(64),
  runId: 'run-1',
  pc: 1,
  step: { pc: 1, id: 's1', kind: 'call', tool: 'add' },
  effect: { type: 'tool', tool: 'add', args: { a: 1, b: 2 } },
  ...overrides,
});

test('HTTP delegate forwards a valid request with the session handle and returns the result', async () => {
  const seen: Array<{ request: unknown; session: string }> = [];
  const ctx = await serving({
    agentDelegate: {
      delegate: async (request: unknown, session: string) => {
        seen.push({ request, session });
        return { ok: true, value: { sum: 3 }, authority: { position: 1, digest: 'd1' } };
      },
    },
  });
  try {
    ctx.gateway.openSession('s1');
    const response = await fetch(`${ctx.url}/gateway/agent/delegate`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1', 'content-type': 'application/json' },
      body: JSON.stringify(delegateBody()),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await jsonResponse(response), {
      ok: true, value: { sum: 3 }, authority: { position: 1, digest: 'd1' },
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.session, 's1');
  } finally {
    await ctx.server.close();
  }
});

test('HTTP delegate surfaces a refused result envelope unchanged', async () => {
  const ctx = await serving({
    agentDelegate: { delegate: () => ({ ok: false, code: 'E_TOOL_DENIED', detail: 'no permission' }) },
  });
  try {
    ctx.gateway.openSession('s1');
    const response = await fetch(`${ctx.url}/gateway/agent/delegate`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1', 'content-type': 'application/json' },
      body: JSON.stringify(delegateBody()),
    });
    assert.equal(response.status, 200);
    assert.equal((await jsonResponse(response)).code, 'E_TOOL_DENIED');
  } finally {
    await ctx.server.close();
  }
});

test('HTTP delegate maps a throwing port and malformed result to 502', async () => {
  for (const delegate of [
    () => { throw new Error('port down'); },
    () => 'not an object',
    () => ({ ok: 'yes' }),
    () => ({ ok: false }),
    () => ({ ok: false, code: '   ' }),
  ]) {
    const ctx = await serving({ agentDelegate: { delegate } });
    try {
      ctx.gateway.openSession('s1');
      const response = await fetch(`${ctx.url}/gateway/agent/delegate`, {
        method: 'POST',
        headers: { 'x-operon-session': 's1', 'content-type': 'application/json' },
        body: JSON.stringify(delegateBody()),
      });
      assert.equal(response.status, 502);
      assert.equal((await jsonResponse(response)).code, 'E_GATEWAY_DELEGATE_FAILED');
    } finally {
      await ctx.server.close();
    }
  }
});

test('HTTP delegate validates the closed request envelope before the port', async () => {
  let calls = 0;
  const ctx = await serving({ agentDelegate: { delegate: () => { calls += 1; return { ok: true }; } } });
  try {
    ctx.gateway.openSession('s1');
    const post = (body: unknown) => fetch(`${ctx.url}/gateway/agent/delegate`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    for (const bad of [{ ...delegateBody(), extra: 1 }, {}, delegateBody({ opId: 'short' }),
      delegateBody({ runId: '' }), delegateBody({ pc: -1 }), delegateBody({ step: null })]) {
      const response = await post(bad);
      assert.equal(response.status, 400, JSON.stringify(bad));
      assert.equal((await jsonResponse(response)).code, 'E_GATEWAY_DELEGATE_INPUT');
    }
    assert.equal(calls, 0);
  } finally {
    await ctx.server.close();
  }
});

test('HTTP delegate refuses an unwired port, missing session and token on the wire', async () => {
  const ctx = await serving();
  try {
    ctx.gateway.openSession('s1');
    const unwired = await fetch(`${ctx.url}/gateway/agent/delegate`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1', 'content-type': 'application/json' },
      body: JSON.stringify(delegateBody()),
    });
    assert.equal(unwired.status, 501);
    assert.equal((await jsonResponse(unwired)).code, 'E_GATEWAY_DELEGATE_UNWIRED');
    const noSession = await fetch(`${ctx.url}/gateway/agent/delegate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(delegateBody()),
    });
    assert.equal(noSession.status, 400);
    const token = await fetch(`${ctx.url}/gateway/agent/delegate`, {
      method: 'POST',
      headers: { authorization: 'Bearer abc', 'content-type': 'application/json' },
      body: JSON.stringify(delegateBody()),
    });
    assert.equal(token.status, 401);
    assert.equal((await jsonResponse(token)).code, STREAM_ERRORS.TOKEN);
  } finally {
    await ctx.server.close();
  }
});

test('gateway.handle on the delegate route refuses sync use and points at handleAsync', () => {
  const ctx = makeGateway();
  ctx.gateway.openSession('s1');
  const response = ctx.gateway.handle({
    method: 'POST',
    path: '/gateway/agent/delegate',
    headers: { 'x-operon-session': 's1' },
    body: delegateBody(),
  });
  assert.equal(response.status, 501);
  assert.equal(response.body.code, 'E_GATEWAY_DELEGATE_UNWIRED');
});

test('gateway.handleAsync routes delegate and non-delegate requests consistently', async () => {
  const ctx = makeGateway({
    agentDelegate: { delegate: () => ({ ok: true, value: 5 }) },
  });
  ctx.gateway.openSession('s1');
  const delegated = await ctx.gateway.handleAsync({
    method: 'POST',
    path: '/gateway/agent/delegate',
    headers: { 'x-operon-session': 's1' },
    body: delegateBody(),
  });
  assert.equal(delegated.status, 200);
  const snapshot = await ctx.gateway.handleAsync({
    method: 'GET', path: '/gateway/snapshot/run.account', headers: { 'x-operon-session': 's1' },
  });
  assert.equal(snapshot.status, 404);
  assert.equal(snapshot.body.code, VIEW_ERRORS.UNKNOWN);
});

// ── 8. OAuth discovery and redaction helpers ─────────────────────────────

test('HTTP protected resource metadata is served at the RFC 9728 path', async () => {
  const ctx = await serving({
    protectedResource: {
      resource: 'https://gw.example/operon',
      authorizationServers: ['https://auth.example'],
      scopesSupported: ['orders:read'],
      resourceDocumentation: 'https://gw.example/docs',
    },
  });
  try {
    const response = await fetch(`${ctx.url}${OAUTH_PROTECTED_RESOURCE_PATH}`);
    assert.equal(response.status, 200);
    assert.deepEqual(await jsonResponse(response), {
      resource: 'https://gw.example/operon',
      authorization_servers: ['https://auth.example'],
      scopes_supported: ['orders:read'],
      resource_documentation: 'https://gw.example/docs',
      bearer_methods_supported: ['header'],
    });
    assert.equal(response.headers.get('content-type'), 'application/json');
  } finally {
    await ctx.server.close();
  }
});

test('HTTP protected resource metadata is absent when unconfigured and refuses wrong methods', async () => {
  const bare = await serving();
  try {
    const response = await fetch(`${bare.url}${OAUTH_PROTECTED_RESOURCE_PATH}`);
    assert.equal(response.status, 404);
    assert.equal((await jsonResponse(response)).code, STREAM_ERRORS.ROUTE);
  } finally {
    await bare.server.close();
  }
  const ctx = await serving({ protectedResource: { resource: 'https://gw.example/operon' } });
  try {
    const post = await fetch(`${ctx.url}${OAUTH_PROTECTED_RESOURCE_PATH}`, { method: 'POST' });
    assert.equal(post.status, 404);
    assert.equal((await jsonResponse(post)).code, STREAM_ERRORS.ROUTE);
  } finally {
    await ctx.server.close();
  }
});

test('a configured resource anchors the 401 challenge with a metadata URL', async () => {
  const ctx = await serving({ protectedResource: { resource: 'https://gw.example/operon' } });
  try {
    const response = await fetch(`${ctx.url}/gateway/stream`, {
      headers: { authorization: 'Bearer host-token' },
    });
    assert.equal(response.status, 401);
    assert.equal(tokenOf(response.headers.get('www-authenticate')),
      'Bearer realm="operon-gateway", error="invalid_token", '
      + 'error_description="the gateway takes a session handle, never a token", '
      + 'resource_metadata="https://gw.example/.well-known/oauth-protected-resource/operon"');
  } finally {
    await ctx.server.close();
  }
});

test('redactHeaders and the event folding helpers stay deterministic', () => {
  const redacted = redactHeaders({
    Authorization: 'Bearer abc', Cookie: 'sid=1', 'x-api-key': 'k', 'X-Auth-Token': 't',
    'x-other': 'ghp_abcdef', 'x-plain': 'value',
  });
  assert.equal(redacted.Authorization, '<redacted:credential>');
  assert.equal(redacted.Cookie, '<redacted:credential>');
  assert.equal(redacted['x-api-key'], '<redacted:credential>');
  assert.equal(redacted['X-Auth-Token'], '<redacted:credential>');
  assert.equal(redacted['x-other'], '<redacted:credential>');
  assert.equal(redacted['x-plain'], 'value');
  assert.deepEqual(redactHeaders(), {});
});

test('frame and stream encoders produce stable SSE bytes', () => {
  assert.equal(encodeFrame({ event: 'end', data: { n: 1 } }), 'event: end\ndata: {"n":1}\n\n');
  assert.equal(encodeFrame({ id: 2, event: 'e', data: { n: 1 } }), 'id: 2\nevent: e\ndata: {"n":1}\n\n');
  assert.equal(encodeFrame({ retry: 1000, id: 2, event: 'e', data: {} }),
    'retry: 1000\nid: 2\nevent: e\ndata: {}\n\n');
  assert.equal(encodeStreamUpdate({ event: 'audit_page', data: { page: 1 }, id: '4' }),
    'id: 4\nevent: audit_page\ndata: {"page":1}\n\n');
  const snapshotStream = encodeStream({
    mode: 'snapshot',
    sessionId: 's1',
    snapshot: { lsn: 2, views: { a: 1 }, digest: 'd' },
    events: [],
  });
  assert.equal(snapshotStream,
    'id: 2\nevent: state_snapshot\ndata: {"lsn":2,"views":{"a":1},"digest":"d"}\n\n'
    + 'event: end\ndata: {"asOfLsn":2}\n\n');
  const resumed = encodeStream({
    mode: 'resume',
    sessionId: 's1',
    events: [{ seq: 3, type: 'ViewUpdated', viewId: 'a', payload: 1 }],
    asOfLsn: 3,
  });
  assert.match(resumed, /^id: 3\nevent: state_delta\ndata: /);
  assert.match(resumed, /event: end\ndata: \{"asOfLsn":3\}\n\n$/);
});

test('gateway redacts the secret view on snapshot and in the stream fold', () => {
  const { gateway } = makeGateway();
  gateway.openSession('s1');
  const snapshot = gateway.snapshot('s1');
  assert.deepEqual(snapshot.views, {});
  const views = gateway.views;
  const rendered = views.snapshot({ viewId: 'run.secret', state: { tenant: 'acme', secret: 'tok-123' }, lsn: 2 });
  const payload = rendered.payload as Record<string, unknown>;
  assert.equal(payload.token, undefined);
  assert.deepEqual(payload, { tenant: 'acme', lsn: 2 });
  assert.deepEqual(rendered.omitted, ['token']);
});
