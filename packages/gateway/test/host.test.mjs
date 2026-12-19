import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ViewRegistry, LinkageBus } from '../src/index.mjs';
import {
  createFileSessionStore, createGrantPdp, createFileDecisionStore, createHost,
  HOST_ERRORS, PDP_EFFECTS,
} from '../host/index.mjs';

const isCode = (code) => (err) => {
  assert.equal(err?.code, code, `expected ${code}, got ${err?.code}: ${err?.message}`);
  return true;
};

const withDir = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-host-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const snapshot = (dir, name) => readFileSync(join(dir, name), 'utf8');

test('the file-backed session store issues opaque handles, stores only digests and survives reload', () => {
  withDir((dir) => {
    let at = 1_000;
    const store = createFileSessionStore({ file: join(dir, 'sessions.json'), ttlMs: 500, clock: () => at });
    const issued = store.issue({ sub: 'user-1', roles: ['operator', 'operator', 'auditor'], tenant: 't1' });
    assert.equal(issued.expiresAt, 1_500);
    assert.equal(typeof issued.handle, 'string');
    assert.ok(issued.handle.length >= 32);
    // The handle itself never lands on disk; only its digest does.
    const raw = snapshot(dir, 'sessions.json');
    assert.equal(raw.includes(issued.handle), false);
    assert.equal(raw.includes('operator'), true);
    // The gateway port resolves the live session to a normalized subject.
    assert.deepEqual(store.get(issued.handle), {
      sub: 'user-1',
      roles: ['auditor', 'operator'],
      tenant: 't1',
      email: null,
      department: null,
    });
    assert.equal(Object.isFrozen(store.get(issued.handle)), true);
    assert.equal(store.get('not-a-handle'), null);
    assert.equal(store.get(''), null);
    assert.equal(store.get(null), null);

    // A fresh instance on the same file resolves the same handle (restart).
    const reloaded = createFileSessionStore({ file: join(dir, 'sessions.json'), ttlMs: 500, clock: () => at });
    assert.equal(reloaded.get(issued.handle).sub, 'user-1');

    // Expiry is checked against the injected clock: at expiresAt it is gone.
    at = 1_499;
    assert.equal(reloaded.get(issued.handle).sub, 'user-1');
    at = 1_500;
    assert.equal(reloaded.get(issued.handle), null);
    assert.equal(reloaded.revoke(issued.handle), false);
  });
});

test('sessions can be revoked, the revocation persists, and a per-session ttl overrides the default', () => {
  withDir((dir) => {
    const at = 5_000;
    const store = createFileSessionStore({ file: join(dir, 's.json'), clock: () => at });
    const first = store.issue({ sub: 'u1', roles: ['viewer'] });
    const short = store.issue({ sub: 'u2' }, { ttlMs: 10 });
    assert.equal(first.expiresAt, 5_000 + 8 * 60 * 60 * 1000);
    assert.equal(short.expiresAt, 5_010);
    assert.equal(store.revoke(first.handle), true);
    assert.equal(store.get(first.handle), null);
    assert.equal(store.revoke(first.handle), false);
    const reloaded = createFileSessionStore({ file: join(dir, 's.json'), clock: () => at });
    assert.equal(reloaded.get(first.handle), null);
    assert.equal(reloaded.get(short.handle).sub, 'u2');
    assert.deepEqual(Object.keys(reloaded.get(short.handle)), ['sub', 'roles', 'tenant', 'email', 'department']);
    assert.deepEqual(reloaded.get(short.handle).roles, []);
  });
});

test('the session store refuses malformed subjects, invalid options and corrupt files', () => {
  withDir((dir) => {
    const file = join(dir, 'sessions.json');
    const invalidOptions = [
      () => createFileSessionStore(),
      () => createFileSessionStore({ file: '' }),
      () => createFileSessionStore({ file, ttlMs: 0 }),
      () => createFileSessionStore({ file, clock: 'now' }),
      () => createFileSessionStore({ file, handleBytes: 4 }),
    ];
    for (const make of invalidOptions) assert.throws(make, isCode(HOST_ERRORS.INPUT));

    const store = createFileSessionStore({ file, clock: () => 1 });
    assert.throws(() => store.issue(null), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => store.issue({ sub: '' }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => store.issue({ sub: 'u', roles: 'admin' }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => store.issue({ sub: 'u', roles: [''] }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => store.issue({ sub: 'u', tenant: 7 }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => store.issue({ sub: 'u' }, { ttlMs: -1 }), isCode(HOST_ERRORS.INPUT));
    assert.equal(store.revoke(''), false);
    assert.equal(store.revoke(null), false);

    const badClock = createFileSessionStore({ file: join(dir, 'bad-clock.json'), clock: () => Number.NaN });
    assert.throws(() => badClock.issue({ sub: 'u' }), isCode(HOST_ERRORS.SESSION_STORE));

    const corrupt = join(dir, 'corrupt.json');
    writeFileSync(corrupt, 'not json');
    assert.throws(() => createFileSessionStore({ file: corrupt }), isCode(HOST_ERRORS.SESSION_STORE));
    writeFileSync(corrupt, JSON.stringify({ version: 2, sessions: {} }));
    assert.throws(() => createFileSessionStore({ file: corrupt }), isCode(HOST_ERRORS.SESSION_STORE));
    writeFileSync(corrupt, JSON.stringify({
      version: 1,
      sessions: { d: { subject: { sub: '', roles: [] }, createdAt: 1, expiresAt: 2, revokedAt: null } },
    }));
    assert.throws(() => createFileSessionStore({ file: corrupt }), isCode(HOST_ERRORS.SESSION_STORE));
  });
});

test('the reference pdp is total, orderless and deny-overrides', () => {
  assert.deepEqual([...PDP_EFFECTS], ['permit', 'reject']);
  const policies = [
    { id: 'select.operator', effect: 'permit', subject: { roles: ['operator'] }, action: { names: ['view.select'] }, resource: { types: ['view'] } },
    { id: 'archive.deny', effect: 'reject', action: { names: ['view.archive'] } },
    { id: 'run.operator', effect: 'permit', subject: { roles: ['operator'], notRoles: ['suspended'] }, action: { names: ['run'] } },
  ];
  const pdp = createGrantPdp({ policies });
  const operator = { type: 'user', id: 'u1', roles: ['operator'], attrs: { tenant: 't1' } };
  const select = pdp.authorize({ subject: operator, action: 'view.select', resource: { type: 'view', id: 'p1' } });
  assert.equal(select.effect, 'permit');
  assert.equal(select.reason, 'PERMIT_POLICY');
  assert.deepEqual(select.policyIds, ['select.operator']);
  assert.equal(select.actorScope, 'tenant:t1');
  assert.equal(select.action, 'view.select');
  assert.match(select.evaluationId, /^sha256:[0-9a-f]{64}$/);
  assert.match(select.policiesDigest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(select), true);

  // Same request, same snapshot: same decision and the same evaluationId.
  assert.deepEqual(pdp.authorize({ subject: operator, action: 'view.select', resource: { type: 'view', id: 'p1' } }), select);
  // A different resource, action or context is a different evaluation.
  const otherResource = pdp.authorize({ subject: operator, action: 'view.select', resource: { type: 'view', id: 'p2' } });
  assert.notEqual(otherResource.evaluationId, select.evaluationId);
  const otherContext = pdp.authorize({ subject: operator, action: 'view.select', resource: { type: 'view', id: 'p1' }, context: { runId: 'r1' } });
  assert.notEqual(otherContext.evaluationId, select.evaluationId);

  // Permuting the policy list changes neither the digest nor the decision.
  const permuted = createGrantPdp({ policies: [policies[2], policies[0], policies[1]] });
  assert.equal(permuted.policiesDigest, pdp.policiesDigest);
  assert.deepEqual(
    permuted.authorize({ subject: operator, action: 'view.select', resource: { type: 'view', id: 'p1' } }),
    select,
  );

  // No matching rule is a reject, never an allow.
  const missing = pdp.authorize({ subject: { type: 'user', id: 'u2', roles: ['viewer'] }, action: 'view.select', resource: { type: 'view' } });
  assert.equal(missing.effect, 'reject');
  assert.equal(missing.reason, 'NO_MATCHING_POLICY');
  assert.deepEqual(missing.policyIds, []);
  assert.equal(missing.actorScope, 'subject:u2');

  // Explicit deny wins over a permitting rule for the same action.
  const archive = pdp.authorize({ subject: operator, action: 'view.archive', resource: { type: 'view', id: 'p1' } });
  assert.equal(archive.effect, 'reject');
  assert.equal(archive.reason, 'DENY_POLICY');
  assert.deepEqual(archive.policyIds, ['archive.deny']);

  // notRoles narrows a permit: a suspended operator does not match.
  const suspended = pdp.authorize({ subject: { type: 'user', id: 'u3', roles: ['operator', 'suspended'] }, action: 'run', resource: { type: 'view' } });
  assert.equal(suspended.effect, 'reject');
  assert.equal(suspended.reason, 'NO_MATCHING_POLICY');
  const runner = pdp.authorize({ subject: operator, action: 'run', resource: { type: 'view', id: 'p1' } });
  assert.equal(runner.effect, 'permit');

  // A wildcard action matches everything.
  const open = createGrantPdp({ policies: [{ id: 'all.read', effect: 'permit', action: { names: ['*'] } }] });
  assert.equal(open.authorize({ subject: { type: 'user', id: 'u', roles: [] }, action: 'anything', resource: { type: 'x' } }).effect, 'permit');
});

test('the reference pdp validates its policy set and its requests as closed shapes', () => {
  const bad = [
    undefined,
    {},
    [null],
    [{ id: '', effect: 'permit', action: { names: ['a'] } }],
    [{ id: 'p', effect: 'escalate', action: { names: ['a'] } }],
    [{ id: 'p', effect: 'permit', action: { names: [] } }],
    [{ id: 'p', effect: 'permit', action: { names: ['a'], extra: 1 } }],
    [{ id: 'p', effect: 'permit', action: { names: ['a'] }, subject: { roles: [] } }],
    [{ id: 'p', effect: 'permit', action: { names: ['a'] }, subject: { unknown: ['x'] } }],
    [{ id: 'p', effect: 'permit', action: { names: ['a'] }, resource: { types: 'view' } }],
    [{ id: 'p', effect: 'permit', action: { names: ['a'] }, extra: true }],
    [{ id: 'p', effect: 'permit', action: { names: ['a'] } }, { id: 'p', effect: 'reject', action: { names: ['b'] } }],
  ];
  for (const policies of bad) assert.throws(() => createGrantPdp({ policies }), isCode(HOST_ERRORS.PDP_POLICY));

  const empty = createGrantPdp({ policies: [] });
  const denied = empty.authorize({ subject: { type: 'user', id: 'u' }, action: 'a', resource: { type: 'x' } });
  assert.equal(denied.effect, 'reject');
  assert.equal(denied.reason, 'NO_MATCHING_POLICY');

  const pdp = createGrantPdp({ policies: [] });
  assert.throws(() => pdp.authorize(null), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => pdp.authorize({ subject: null, action: 'a', resource: { type: 'x' } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => pdp.authorize({ subject: { type: 'user', id: 'u' }, action: '', resource: { type: 'x' } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => pdp.authorize({ subject: { type: 'user', id: 'u' }, action: 'a', resource: {} }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => pdp.authorize({ subject: { type: '', id: 'u' }, action: 'a', resource: { type: 'x' } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => pdp.authorize({ subject: { type: 'user', id: '' }, action: 'a', resource: { type: 'x' } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => pdp.authorize({ subject: { type: 'user', id: 'u', roles: 'admin' }, action: 'a', resource: { type: 'x' } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => pdp.authorize({ subject: { type: 'user', id: 'u' }, action: 'a', resource: { type: 'x', id: 7 } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => pdp.authorize({ subject: { type: 'user', id: 'u' }, action: 'a', resource: { type: 'x' }, context: 'now' }), isCode(HOST_ERRORS.INPUT));
});

test('the decision authority persists decisions and survives a new instance', () => {
  withDir((dir) => {
    const file = join(dir, 'decisions.json');
    const store = createFileDecisionStore({ file });
    const decision = {
      effect: 'permit',
      action: 'view.select',
      actorScope: 'tenant:t1',
      evaluationId: 'sha256:abc',
      policyIds: ['select.operator'],
    };
    store.put(decision);
    assert.deepEqual(store.get('sha256:abc'), decision);
    assert.equal(Object.isFrozen(store.get('sha256:abc')), true);
    assert.equal(store.get('nope'), null);
    assert.equal(store.get(''), null);
    // Mutating the input after put does not change what was recorded.
    decision.policyIds.push('tampered');
    assert.deepEqual(store.get('sha256:abc').policyIds, ['select.operator']);
    const reloaded = createFileDecisionStore({ file });
    assert.deepEqual(reloaded.get('sha256:abc'), {
      effect: 'permit',
      action: 'view.select',
      actorScope: 'tenant:t1',
      evaluationId: 'sha256:abc',
      policyIds: ['select.operator'],
    });

    assert.throws(() => createFileDecisionStore(), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => store.put(null), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => store.put({ effect: 'permit' }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => store.put({ evaluationId: 'x', effect: '' }), isCode(HOST_ERRORS.INPUT));

    const corrupt = join(dir, 'corrupt.json');
    writeFileSync(corrupt, 'nope');
    assert.throws(() => createFileDecisionStore({ file: corrupt }), isCode(HOST_ERRORS.DECISION_STORE));
    writeFileSync(corrupt, JSON.stringify({ version: 1, decisions: { a: { evaluationId: 'b', effect: 'permit' } } }));
    assert.throws(() => createFileDecisionStore({ file: corrupt }), isCode(HOST_ERRORS.DECISION_STORE));
  });
});

test('an assembled host runs the real gateway over real ports: issue, permit, deny, revoke, reload', () => {
  withDir((dir) => {
    const performed = [];
    const frames = [];
    const host = createHost({
      dir,
      policies: [
        { id: 'select.operator', effect: 'permit', subject: { roles: ['operator'] }, action: { names: ['view.select'] }, resource: { types: ['view'] } },
        { id: 'run.deny', effect: 'reject', action: { names: ['run'] } },
      ],
      views: new ViewRegistry(),
      bus: new LinkageBus({ capacity: 8 }),
      frames,
      dispatch: (payload) => { performed.push(payload); return { performed: true }; },
    });
    const operator = host.openSession({ sub: 'u1', roles: ['operator'], tenant: 't1' });
    const viewer = host.openSession({ sub: 'u2', roles: ['viewer'] });
    host.gateway.push({
      sessionId: operator.handle,
      viewId: 'run.plan',
      payload: { kind: 'agent.plan', lsn: 1, data: { steps: [] } },
    });

    // Permit: the selection reaches the dispatcher with the decision's id.
    const allowed = host.gateway.handle({
      method: 'POST',
      path: '/gateway/actions',
      headers: { 'x-operon-session': operator.handle },
      body: { actionId: 'view.select', resource: { type: 'view', id: 'run.plan' }, args: { stepId: 'do.0' } },
    });
    assert.equal(allowed.status, 202);
    assert.equal(allowed.body.forwarded, true);
    assert.equal(performed.length, 1);
    // The dispatcher reloaded the decision and performed it; the payload over
    // the boundary carried only the reference, never the effect value.
    assert.deepEqual(performed[0], {
      evaluationId: allowed.body.evaluationId,
      actionId: 'view.select',
      args: { stepId: 'do.0' },
    });
    assert.ok(host.decisions.get(allowed.body.evaluationId));

    // Deny: an explicit reject rule answers 403 with the decision's effect and reason.
    const denied = host.gateway.handle({
      method: 'POST',
      path: '/gateway/actions',
      headers: { 'x-operon-session': operator.handle },
      body: { actionId: 'run', resource: { type: 'view', id: 'run.plan' } },
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, 'E_PERMISSION_DENIED');
    assert.equal(denied.body.effect, 'reject');
    assert.equal(denied.body.reason, 'DENY_POLICY');
    assert.equal(performed.length, 1);

    // Default deny: a viewer has no permitting rule for selection.
    const noRule = host.gateway.handle({
      method: 'POST',
      path: '/gateway/actions',
      headers: { 'x-operon-session': viewer.handle },
      body: { actionId: 'view.select', resource: { type: 'view', id: 'run.plan' } },
    });
    assert.equal(noRule.status, 403);
    assert.equal(noRule.body.effect, 'reject');
    assert.equal(noRule.body.reason, 'NO_MATCHING_POLICY');

    // A revoked session no longer resolves at the action path.
    assert.equal(host.sessions.revoke(viewer.handle), true);
    const revoked = host.gateway.handle({
      method: 'POST',
      path: '/gateway/actions',
      headers: { 'x-operon-session': viewer.handle },
      body: { actionId: 'view.select', resource: { type: 'view', id: 'run.plan' } },
    });
    assert.equal(revoked.status, 404);
    assert.equal(revoked.body.code, 'E_GATEWAY_SESSION_UNKNOWN');

    // A second host on the same directory reloads handles and recorded decisions.
    const again = createHost({
      dir,
      policies: [
        { id: 'select.operator', effect: 'permit', subject: { roles: ['operator'] }, action: { names: ['view.select'] }, resource: { types: ['view'] } },
      ],
      views: new ViewRegistry(),
      bus: new LinkageBus({ capacity: 8 }),
      dispatch: () => ({ performed: true }),
    });
    assert.equal(again.sessions.get(operator.handle).sub, 'u1');
    assert.equal(again.sessions.get(viewer.handle), null);
    const reloadedDecision = again.decisions.get(allowed.body.evaluationId);
    assert.equal(reloadedDecision.action, 'view.select');
    // The reloaded dispatcher re-reads that decision and performs the action.
    const redispatch = again.dispatcher.dispatch({
      opId: 'op-1',
      actionId: 'view.select',
      args: null,
      evaluationId: allowed.body.evaluationId,
      actorScope: 'tenant:t1',
    });
    assert.deepEqual(redispatch, { performed: true });

    // Assembly inputs are validated.
    assert.throws(() => createHost(), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => createHost({ dir: '', views: new ViewRegistry(), bus: new LinkageBus() }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => createHost({ dir, policies: [], views: null, bus: new LinkageBus() }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => createHost({ dir, policies: [], views: new ViewRegistry(), bus: new LinkageBus(), dispatch: 'run' }), isCode(HOST_ERRORS.INPUT));
  });
});
