import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ViewRegistry, LinkageBus, createGatewayServer } from '../src/index.mjs';
import {
  createFileSessionStore, createGrantPdp, createFileDecisionStore, createHost,
  createReviewBoard, REVIEW_BOARD_PENDING_MAX,
  createFileDraftStore, DRAFT_FILE_VERSION, DRAFT_MAX_ENTRIES,
  HOST_ERRORS, PDP_EFFECTS,
} from '../host/index.mjs';
import { DRAFT_KEY_MAX, DRAFT_VALUE_MAX, STREAM_ERRORS } from '../src/index.mjs';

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
    // A subject field with the wrong type must fail at load, not on every
    // later resolve where the gateway would surface it as an internal error.
    for (const subject of [
      { sub: 'u', roles: [], tenant: 7 },
      { sub: 'u', roles: [], email: 5 },
      { sub: 'u', roles: [], department: false },
    ]) {
      writeFileSync(corrupt, JSON.stringify({
        version: 1,
        sessions: { d: { subject, createdAt: 1, expiresAt: 2, revokedAt: null } },
      }));
      assert.throws(
        () => createFileSessionStore({ file: corrupt, clock: () => 1 }),
        isCode(HOST_ERRORS.SESSION_STORE),
        JSON.stringify(subject),
      );
    }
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

const boardDoc = () => ({
  reviewId: 'rev-1',
  revision: 'r2',
  digest: 'd-abc',
  status: 'open',
  agentAlive: true,
  openCount: 99,
  files: [{
    path: 'docs/a.md',
    status: 'modified',
    hunks: [{
      oldStart: 10,
      newStart: 10,
      lines: [
        { kind: 'delete', content: 'old line' },
        { kind: 'context', content: 'same' },
        { kind: 'add', content: 'new line' },
      ],
    }],
  }],
  threads: [
    { id: 'th-2', status: 'closed', anchor: { file: 'docs/a.md', line: 11, quote: 'new line' }, replies: [], resolvedBy: 'bob' },
    { id: 'th-1', status: 'open', anchor: { file: 'docs/a.md', line: 11, quote: 'new line' }, replies: [], resolvedBy: null },
  ],
});

const boardArgs = (extra = {}) => ({ reviewId: 'rev-1', revision: 'r2', digest: 'd-abc', ...extra });
const isReviewCode = isCode(HOST_ERRORS.REVIEW);

test('the review board applies thread, batch, reply, resolve and decide actions to frozen snapshots', () => {
  const board = createReviewBoard({ review: boardDoc() });
  const initial = board.snapshot();
  assert.equal(initial.openCount, 1);
  assert.equal(Object.isFrozen(initial), true);
  assert.equal(Object.isFrozen(initial.threads[0]), true);

  const withThread = board.apply({
    actionId: 'review.thread',
    args: boardArgs({ file: 'docs/a.md', line: 10, body: 'on context' }),
    actor: 'alice',
  });
  assert.equal(withThread.threads.length, 3);
  assert.deepEqual(withThread.threads[2], {
    id: 'th-3',
    status: 'open',
    anchor: { file: 'docs/a.md', line: 10, quote: 'same' },
    replies: [{ author: 'alice', body: 'on context' }],
    resolvedBy: null,
  });
  assert.equal(withThread.openCount, 2);
  assert.equal(board.snapshot().openCount, 2);

  const batched = board.apply({
    actionId: 'review.pending',
    args: boardArgs({
      threads: [
        { file: 'docs/a.md', line: 11, body: 'first' },
        { file: 'docs/a.md', line: 10, body: 'second' },
      ],
    }),
  });
  assert.equal(batched.threads.length, 5);
  assert.deepEqual(batched.threads.slice(3).map((t) => [t.id, t.anchor.line, t.anchor.quote, t.status]), [
    ['th-4', 11, 'new line', 'open'],
    ['th-5', 10, 'same', 'open'],
  ]);
  assert.equal(batched.openCount, 4);

  const replied = board.apply({
    actionId: 'review.reply',
    args: boardArgs({ threadId: 'th-1', body: 'fixed' }),
    actor: 'alice',
  });
  assert.deepEqual(replied.threads[1].replies, [{ author: 'alice', body: 'fixed' }]);

  const anon = board.apply({
    actionId: 'review.reply',
    args: boardArgs({ threadId: 'th-1', body: 'anonymous note' }),
  });
  assert.deepEqual(anon.threads[1].replies[1], { author: null, body: 'anonymous note' });

  const resolved = board.apply({
    actionId: 'review.resolve',
    args: boardArgs({ threadId: 'th-1' }),
    actor: 'bob',
  });
  assert.equal(resolved.threads[1].status, 'closed');
  assert.equal(resolved.threads[1].resolvedBy, 'bob');
  assert.equal(resolved.openCount, 3);

  const decided = board.apply({
    actionId: 'review.decide',
    args: boardArgs({ decision: 'approve' }),
    actor: 'alice',
  });
  assert.equal(decided.status, 'approved');
  assert.throws(() => board.apply({
    actionId: 'review.decide',
    args: boardArgs({ decision: 'comment' }),
  }), isReviewCode);

  const changes = createReviewBoard({ review: boardDoc() });
  assert.equal(changes.apply({
    actionId: 'review.decide',
    args: boardArgs({ decision: 'request-changes' }),
  }).status, 'changes-requested');

  const commented = createReviewBoard({ review: boardDoc() });
  assert.equal(commented.apply({
    actionId: 'review.decide',
    args: boardArgs({ decision: 'comment' }),
  }).status, 'open');

  // A generated id skips an id already used by the existing threads.
  const colliding = createReviewBoard({
    review: {
      ...boardDoc(),
      threads: [{ id: 'th-2', anchor: { file: 'docs/a.md', line: 11, quote: 'new line' } }],
    },
  });
  const added = colliding.apply({
    actionId: 'review.thread',
    args: boardArgs({ file: 'docs/a.md', line: 10, body: 'x' }),
  });
  assert.equal(added.threads[1].id, 'th-3');
});

test('the review board validates actions, context and documents and rejects invalid ones loudly', () => {
  const board = createReviewBoard({ review: boardDoc() });
  const before = JSON.stringify(board.snapshot());
  assert.throws(() => board.apply(null), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => board.apply({ actionId: '', args: {} }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => board.apply({ actionId: 'review.thread', args: null }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => board.apply({ actionId: 'review.thread', args: boardArgs({ file: 'a' }), actor: 5 }), isCode(HOST_ERRORS.INPUT));

  // Stale or missing review context is refused.
  assert.throws(() => board.apply({
    actionId: 'review.thread', args: { reviewId: 'other', revision: 'r2', digest: 'd-abc', file: 'docs/a.md', line: 10, body: 'x' },
  }), isReviewCode);
  assert.throws(() => board.apply({
    actionId: 'review.thread', args: { reviewId: 'rev-1', revision: 'r3', digest: 'd-abc', file: 'docs/a.md', line: 10, body: 'x' },
  }), isReviewCode);
  assert.throws(() => board.apply({
    actionId: 'review.thread', args: { reviewId: 'rev-1', revision: 'r2', digest: 'd-9', file: 'docs/a.md', line: 10, body: 'x' },
  }), isReviewCode);
  assert.throws(() => board.apply({
    actionId: 'review.thread', args: { file: 'docs/a.md', line: 10, body: 'x' },
  }), isReviewCode);

  // Thread specs must anchor a commentable new line in a known file.
  for (const bad of [
    { file: '', line: 10, body: 'x' },
    { file: 'docs/a.md', line: 0, body: 'x' },
    { file: 'docs/a.md', line: 10, body: '  ' },
    { file: 'docs/a.md', line: 10, body: 5 },
    { file: 'missing.md', line: 10, body: 'x' },
    { file: 'docs/a.md', line: 9, body: 'x' },
  ]) {
    assert.throws(() => board.apply({
      actionId: 'review.thread', args: boardArgs(bad),
    }), isReviewCode, JSON.stringify(bad));
  }

  // A pending batch is atomic: a bad second comment leaves the board intact.
  assert.throws(() => board.apply({
    actionId: 'review.pending',
    args: boardArgs({ threads: [{ file: 'docs/a.md', line: 10, body: 'ok' }, { file: 'docs/a.md', line: 9, body: 'bad' }] }),
  }), isReviewCode);
  assert.throws(() => board.apply({
    actionId: 'review.pending',
    args: boardArgs({ threads: [{ file: 'docs/a.md', line: 10, body: 'a' }, { file: 'docs/a.md', line: 10, body: 'b' }] }),
  }), isReviewCode);
  assert.throws(() => board.apply({
    actionId: 'review.pending', args: boardArgs({ threads: [] }),
  }), isReviewCode);
  assert.throws(() => board.apply({
    actionId: 'review.pending', args: boardArgs({ threads: 'x' }),
  }), isReviewCode);
  assert.throws(() => board.apply({
    actionId: 'review.pending',
    args: boardArgs({
      threads: Array.from({ length: REVIEW_BOARD_PENDING_MAX + 1 }, (_, i) => ({ file: 'docs/a.md', line: 10, body: `n${i}` })),
    }),
  }), isReviewCode);

  // Replies and resolves require an existing open thread and non-blank body.
  assert.throws(() => board.apply({ actionId: 'review.reply', args: boardArgs({ threadId: '', body: 'x' }) }), isReviewCode);
  assert.throws(() => board.apply({ actionId: 'review.reply', args: boardArgs({ threadId: 'th-1', body: ' ' }) }), isReviewCode);
  assert.throws(() => board.apply({ actionId: 'review.reply', args: boardArgs({ threadId: 'missing', body: 'x' }) }), isReviewCode);
  assert.throws(() => board.apply({ actionId: 'review.reply', args: boardArgs({ threadId: 'th-2', body: 'x' }) }), isReviewCode);
  assert.throws(() => board.apply({ actionId: 'review.resolve', args: boardArgs({ threadId: '' }) }), isReviewCode);
  assert.throws(() => board.apply({ actionId: 'review.resolve', args: boardArgs({ threadId: 'missing' }) }), isReviewCode);
  assert.throws(() => board.apply({ actionId: 'review.resolve', args: boardArgs({ threadId: 'th-2' }) }), isReviewCode);
  assert.throws(() => board.apply({ actionId: 'review.decide', args: boardArgs({ decision: 'reject' }) }), isReviewCode);
  assert.throws(() => board.apply({ actionId: 'review.submit', args: boardArgs({ comments: 'x' }) }), isReviewCode);
  assert.equal(JSON.stringify(board.snapshot()), before, 'rejected actions leave the snapshot untouched');

  // Document validation is a closed shape.
  assert.throws(() => createReviewBoard(), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: null }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), reviewId: '' } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), revision: 1.5 } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), digest: '' } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), status: 'done' } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), agentAlive: 'yes' } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), files: 'x' } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), threads: 'x' } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), files: [{ path: '' }] } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), files: [{ path: 'a' }, { path: 'a' }] } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), files: [{ path: 'a', status: 'x' }] } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), files: [{ path: 'a', hunks: 'x' }] } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), files: [{ path: 'a', hunks: [{ oldStart: -1, newStart: 0, lines: [] }] }] } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), files: [{ path: 'a', hunks: [{ oldStart: 0, newStart: 0, lines: 'x' }] }] } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), files: [{ path: 'a', hunks: [{ oldStart: 0, newStart: 0, lines: [{ kind: 'x', content: '' }] }] }] } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), threads: [{ id: '' }] } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), threads: [{ id: 'a' }, { id: 'a' }] } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), threads: [{ id: 'a', status: 'x', anchor: { file: 'f', line: 1, quote: 'q' } }] } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), threads: [{ id: 'a', anchor: { file: '', line: 1, quote: 'q' } }] } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), threads: [{ id: 'a', anchor: { file: 'f', line: 1, quote: 'q' }, replies: 'x' }] } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), threads: [{ id: 'a', anchor: { file: 'f', line: 1, quote: 'q' }, replies: [{ body: '' }] }] } }), isCode(HOST_ERRORS.INPUT));
  assert.throws(() => createReviewBoard({ review: { ...boardDoc(), threads: [{ id: 'a', anchor: { file: 'f', line: 1, quote: 'q' }, replies: [{ body: 'x', author: 5 }] }] } }), isCode(HOST_ERRORS.INPUT));

  // Defaults are applied when optional fields are omitted.
  const empty = createReviewBoard({ review: { reviewId: 'r', revision: 0, digest: 'd' } });
  assert.deepEqual(empty.snapshot(), {
    reviewId: 'r', revision: 0, digest: 'd', status: 'open', agentAlive: true,
    openCount: 0, files: [], threads: [],
  });
  const defaults = createReviewBoard({
    review: {
      reviewId: 'r', revision: 'r1', digest: 'd',
      files: [{ path: 'a' }],
      threads: [{ id: 't', anchor: { file: 'a', line: 1, quote: 'q' }, replies: [{ body: 'hello' }] }],
    },
  });
  const snap = defaults.snapshot();
  assert.equal(snap.files[0].status, 'modified');
  assert.deepEqual(snap.files[0].hunks, []);
  assert.equal(snap.threads[0].status, 'open');
  assert.deepEqual(snap.threads[0].replies, [{ author: null, body: 'hello' }]);
  assert.equal(snap.threads[0].resolvedBy, null);
});


const alice = { sub: 'alice', tenant: 't1' };
const bob = { sub: 'bob', tenant: 't1' };
const DRAFT_KEY = 'operon.review.draft.v1:rev-1:r2:d-abc';

test('the file-backed draft store isolates users, persists drafts and enforces its bounds', () => {
  withDir((dir) => {
    const file = join(dir, 'drafts.json');
    const store = createFileDraftStore({ file });
    assert.equal(Object.isFrozen(store), true);
    const empty = store.list(alice);
    assert.deepEqual(empty, { revision: 0, entries: {}, tombstones: {} });
    assert.equal(Object.isFrozen(empty), true);
    assert.equal(Object.isFrozen(empty.entries), true);
    assert.equal(Object.isFrozen(empty.tombstones), true);

    assert.equal(store.set(alice, DRAFT_KEY, 'first'), true);
    assert.equal(store.set(alice, 'operon.review.pending.v1:rev-1:r2:d-abc', '[]'), true);
    assert.equal(store.set(bob, DRAFT_KEY, 'bob text'), true);
    assert.equal(store.set({ sub: 'alice', tenant: 't2' }, DRAFT_KEY, 'other tenant'), true);
    assert.deepEqual(store.list(alice), {
      revision: 2,
      entries: {
        [DRAFT_KEY]: 'first',
        'operon.review.pending.v1:rev-1:r2:d-abc': '[]',
      },
      tombstones: {},
    });
    assert.deepEqual(store.list(bob), { revision: 1, entries: { [DRAFT_KEY]: 'bob text' }, tombstones: {} });
    assert.deepEqual(store.list({ sub: 'alice', tenant: 't2' }), {
      revision: 1, entries: { [DRAFT_KEY]: 'other tenant' }, tombstones: {},
    });
    assert.deepEqual(store.list({ sub: 'carol', tenant: 't1' }), { revision: 0, entries: {}, tombstones: {} });

    // The file keys users by a digest: no handle, sub or tenant is stored in
    // plaintext, while the draft text itself is the value the user wrote.
    const raw = snapshot(dir, 'drafts.json');
    const parsed = JSON.parse(raw);
    assert.equal(parsed.version, DRAFT_FILE_VERSION);
    assert.equal(parsed.version, 2);
    assert.equal(Object.keys(parsed.users).length, 3);
    for (const key of Object.keys(parsed.users)) assert.match(key, /^[0-9a-f]{64}$/);
    for (const bucket of Object.values(parsed.users)) {
      assert.deepEqual(Object.keys(bucket).sort(), ['entries', 'seq', 'tombstones']);
    }
    const aliceBucket = Object.values(parsed.users).find((bucket) => bucket.entries[DRAFT_KEY]?.value === 'first');
    assert.deepEqual(Object.keys(aliceBucket.entries[DRAFT_KEY]).sort(), ['rev', 'value']);
    assert.equal(aliceBucket.entries[DRAFT_KEY].rev, 1);
    assert.equal(raw.includes('alice'), false);
    assert.equal(raw.includes('"bob"'), false);
    assert.equal(raw.includes('t1'), false);
    assert.equal(raw.includes('first'), true);

    // A second instance on the same file reloads the drafts.
    const reloaded = createFileDraftStore({ file });
    assert.deepEqual(reloaded.list(alice), store.list(alice));
    assert.deepEqual(reloaded.list(bob), { revision: 1, entries: { [DRAFT_KEY]: 'bob text' }, tombstones: {} });

    // Deleting removes a live key, leaves an ordered tombstone so another
    // device converges on the deletion, and re-creating the key clears it.
    assert.equal(reloaded.delete(alice, DRAFT_KEY), true);
    assert.equal(reloaded.delete(alice, DRAFT_KEY), false);
    assert.deepEqual(reloaded.list(alice), {
      revision: 3,
      entries: { 'operon.review.pending.v1:rev-1:r2:d-abc': '[]' },
      tombstones: { [DRAFT_KEY]: 3 },
    });
    assert.equal(reloaded.set(alice, DRAFT_KEY, 'again'), true);
    assert.deepEqual(reloaded.list(alice), {
      revision: 4,
      entries: { 'operon.review.pending.v1:rev-1:r2:d-abc': '[]', [DRAFT_KEY]: 'again' },
      tombstones: {},
    });
    assert.equal(reloaded.delete(alice, 'operon.review.pending.v1:rev-1:r2:d-abc'), true);
    assert.equal(reloaded.delete(alice, DRAFT_KEY), true);
    assert.deepEqual(reloaded.list(alice), {
      revision: 6,
      entries: {},
      tombstones: { 'operon.review.pending.v1:rev-1:r2:d-abc': 5, [DRAFT_KEY]: 6 },
    });
    const remaining = JSON.parse(snapshot(dir, 'drafts.json'));
    assert.equal(JSON.stringify(remaining.users).includes('again'), false);
    const afterDeletes = Object.values(remaining.users).find((bucket) => bucket.tombstones[DRAFT_KEY] === 6);
    assert.deepEqual(afterDeletes.entries, {});
    assert.deepEqual(afterDeletes.tombstones, {
      'operon.review.pending.v1:rev-1:r2:d-abc': 5,
      [DRAFT_KEY]: 6,
    });

    // A per-store entry cap refuses a new key but lets an existing key update.
    const tiny = createFileDraftStore({ file: join(dir, 'tiny.json'), maxEntries: 1 });
    assert.equal(tiny.set(alice, 'k1', 'one'), true);
    assert.equal(tiny.set(alice, 'k2', 'two'), false);
    assert.equal(tiny.set(alice, 'k1', 'updated'), true);
    assert.deepEqual(tiny.list(alice), { revision: 2, entries: { k1: 'updated' }, tombstones: {} });
    assert.equal(tiny.set(bob, 'k1', 'separate cap'), true);

    // Tombstones share the per-user cap: the oldest are pruned first, and a
    // key whose tombstone survives still counts toward the live-entry cap.
    const pruned = createFileDraftStore({ file: join(dir, 'pruned.json'), maxEntries: 2 });
    assert.equal(pruned.set(alice, 'k1', '1'), true);
    assert.equal(pruned.set(alice, 'k2', '2'), true);
    assert.equal(pruned.delete(alice, 'k1'), true);
    assert.equal(pruned.set(alice, 'k3', '3'), true);
    assert.equal(pruned.set(alice, 'k1', 'blocked'), false);
    assert.deepEqual(pruned.list(alice), {
      revision: 4,
      entries: { k2: '2', k3: '3' },
      tombstones: { k1: 3 },
    });
    assert.equal(pruned.delete(alice, 'k2'), true);
    assert.equal(pruned.delete(alice, 'k3'), true);
    assert.deepEqual(pruned.list(alice), {
      revision: 6,
      entries: {},
      tombstones: { k2: 5, k3: 6 },
    });

    // Input validation is a closed check on both paths.
    for (const bad of [
      () => createFileDraftStore(),
      () => createFileDraftStore({ file: '' }),
      () => createFileDraftStore({ file, maxEntries: 0 }),
      () => createFileDraftStore({ file, maxEntries: 1.5 }),
    ]) assert.throws(bad, isCode(HOST_ERRORS.INPUT));
    for (const subject of [null, {}, { sub: '' }, { sub: 'a', tenant: 5 }]) {
      assert.throws(() => store.list(subject), isCode(HOST_ERRORS.INPUT));
      assert.throws(() => store.set(subject, 'k', 'v'), isCode(HOST_ERRORS.INPUT));
      assert.throws(() => store.delete(subject, 'k'), isCode(HOST_ERRORS.INPUT));
    }
    assert.throws(() => store.set(alice, '', 'v'), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => store.set(alice, 'bad key', 'v'), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => store.set(alice, 'k'.repeat(DRAFT_KEY_MAX + 1), 'v'), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => store.set(alice, 'k', 5), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => store.set(alice, 'k', 'v'.repeat(DRAFT_VALUE_MAX + 1)), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => store.delete(alice, 'bad key'), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => store.delete(alice, null), isCode(HOST_ERRORS.INPUT));

    // A damaged or over-capacity file is refused, never read as empty (which
    // would let the next write erase every draft).
    const digest = 'a'.repeat(64);
    const bucket = (fields) => ({ version: 2, users: { [digest]: fields } });
    const entry = (value, rev = 1) => ({ entries: { k: { rev, value } }, seq: 1, tombstones: {} });
    const corrupts = [
      ['not json'],
      [JSON.stringify({ version: 1, users: {} })],
      [JSON.stringify({ version: 2, users: [] })],
      [JSON.stringify({ version: 2, users: {}, extra: true })],
      [JSON.stringify({ version: 1, users: {} }), 1],
      [JSON.stringify(bucket({ seq: 0, entries: {}, tombstones: {} })), 'ok'],
      [JSON.stringify({ version: 2, users: { nothex: { seq: 1, entries: {}, tombstones: {} } } })],
      [JSON.stringify({ version: 2, users: { [digest]: [] } })],
      [JSON.stringify(bucket({ seq: 0, entries: {}, tombstones: {}, extra: 1 }))],
      [JSON.stringify(bucket({ entries: {}, tombstones: {} }))],
      [JSON.stringify(bucket({ seq: -1, entries: {}, tombstones: {} }))],
      [JSON.stringify(bucket({ seq: 1.5, entries: {}, tombstones: {} }))],
      [JSON.stringify(bucket({ seq: 0, entries: [], tombstones: {} }))],
      [JSON.stringify(bucket({ seq: 0, entries: {}, tombstones: [] }))],
      [JSON.stringify(bucket({ seq: 1, entries: { 'bad key': { rev: 1, value: 'v' } }, tombstones: {} }))],
      [JSON.stringify(bucket({ seq: 1, entries: { k: [] }, tombstones: {} }))],
      [JSON.stringify(bucket({ seq: 1, entries: { k: { rev: 1 } }, tombstones: {} }))],
      [JSON.stringify(bucket({ seq: 1, entries: { k: { rev: 1, value: 'v', extra: 1 } }, tombstones: {} }))],
      [JSON.stringify(bucket({ seq: 1, entries: { k: { rev: 0, value: 'v' } }, tombstones: {} }))],
      [JSON.stringify(bucket({ seq: 1, entries: { k: { rev: 2, value: 'v' } }, tombstones: {} }))],
      [JSON.stringify(bucket({ seq: 1, entries: { k: { rev: 1.5, value: 'v' } }, tombstones: {} }))],
      [JSON.stringify(bucket({ seq: 1, entries: { k: { rev: 1, value: 5 } }, tombstones: {} }))],
      [JSON.stringify(bucket({ seq: 1, entries: { k: { rev: 1, value: 'v'.repeat(DRAFT_VALUE_MAX + 1) } }, tombstones: {} }))],
      [JSON.stringify(bucket({ seq: 1, entries: { k1: { rev: 1, value: 'a' }, k2: { rev: 1, value: 'b' } }, tombstones: {} }))],
      [JSON.stringify(bucket({ seq: 1, entries: {}, tombstones: { 'bad key': 1 } }))],
      [JSON.stringify(bucket({ seq: 1, entries: {}, tombstones: { k: 0 } }))],
      [JSON.stringify(bucket({ seq: 1, entries: {}, tombstones: { k: 1.5 } }))],
      [JSON.stringify(bucket({ seq: 1, entries: {}, tombstones: { k: 2 } }))],
      [JSON.stringify(bucket({ seq: 2, entries: { k: { rev: 1, value: 'v' } }, tombstones: { k: 2 } }))],
      [JSON.stringify(bucket({ seq: 2, entries: { k1: { rev: 1, value: 'a' } }, tombstones: { k2: 1 } }))],
      [JSON.stringify(bucket({ seq: 2, entries: { k1: { rev: 1, value: 'a' }, k2: { rev: 2, value: 'b' } }, tombstones: {} })), 1],
      [JSON.stringify(bucket({ seq: 2, entries: {}, tombstones: { k1: 1, k2: 2 } })), 1],
    ];
    corrupts.forEach(([text, cap], index) => {
      const badFile = join(dir, `corrupt-${index}.json`);
      writeFileSync(badFile, text);
      if (cap === 'ok') {
        assert.deepEqual(
          createFileDraftStore({ file: badFile }).list({ sub: 'x', tenant: 'y' }),
          { revision: 0, entries: {}, tombstones: {} },
        );
        return;
      }
      assert.throws(
        () => createFileDraftStore({
          file: badFile,
          maxEntries: typeof cap === 'number' ? cap : DRAFT_MAX_ENTRIES,
        }),
        isCode(HOST_ERRORS.DRAFT_STORE),
        `case ${index}`,
      );
    });
  });
});

test('the assembled host wires the draft route to per-user storage across sessions and restarts', () => {
  withDir((dir) => {
    const makeHost = () => createHost({
      dir,
      policies: [],
      views: new ViewRegistry(),
      bus: new LinkageBus(),
    });
    assert.throws(
      () => createHost({ dir, policies: [], views: new ViewRegistry(), bus: new LinkageBus(), drafts: {} }),
      isCode(HOST_ERRORS.INPUT),
    );
    const host = makeHost();
    const first = host.openSession({ sub: 'u1', roles: ['operator'], tenant: 't1' });
    const second = host.openSession({ sub: 'u1', roles: ['operator'], tenant: 't1' });
    const other = host.openSession({ sub: 'u2', roles: ['operator'], tenant: 't1' });
    assert.notEqual(first.handle, second.handle);
    assert.equal(Object.isFrozen(host.drafts), true);

    const post = (session, body) => host.gateway.handle({
      method: 'POST',
      path: '/gateway/drafts',
      headers: { 'x-operon-session': session },
      body,
    });
    assert.equal(post(first.handle, { op: 'set', key: DRAFT_KEY, value: 'across sessions' }).status, 200);
    assert.deepEqual(post(second.handle, { op: 'list' }).body, {
      revision: 1,
      entries: { [DRAFT_KEY]: 'across sessions' },
      tombstones: {},
    });
    assert.deepEqual(post(other.handle, { op: 'list' }).body, { revision: 0, entries: {}, tombstones: {} });

    const raw = snapshot(dir, 'drafts.json');
    assert.equal(raw.includes(first.handle), false);
    assert.equal(raw.includes(second.handle), false);
    assert.equal(raw.includes('"u1"'), false);

    // A revocation on the host store makes the still-open gateway session a
    // named 404 through the same port instead of serving or writing drafts.
    assert.equal(host.sessions.revoke(other.handle), true);
    assert.equal(post(other.handle, { op: 'list' }).status, 404);
    assert.equal(post(other.handle, { op: 'list' }).body.code, STREAM_ERRORS.SESSION_UNKNOWN);
    assert.equal(post(other.handle, { op: 'set', key: 'k', value: 'v' }).status, 404);
    assert.equal(post(other.handle, { op: 'delete', key: 'k' }).status, 404);

    // A new host process on the same directory keeps the session and the draft.
    const restarted = makeHost();
    restarted.gateway.openSession(second.handle);
    assert.deepEqual(restarted.gateway.handle({
      method: 'POST',
      path: '/gateway/drafts',
      headers: { 'x-operon-session': second.handle },
      body: { op: 'list' },
    }).body, { revision: 1, entries: { [DRAFT_KEY]: 'across sessions' }, tombstones: {} });
    assert.equal(post(second.handle, { op: 'delete', key: DRAFT_KEY }).body.deleted, true);
    assert.deepEqual(post(first.handle, { op: 'list' }).body, {
      revision: 2,
      entries: {},
      tombstones: { [DRAFT_KEY]: 2 },
    });

    // The tombstone survives another restart so a stale device converges.
    const afterDelete = makeHost();
    afterDelete.gateway.openSession(second.handle);
    assert.deepEqual(afterDelete.gateway.handle({
      method: 'POST',
      path: '/gateway/drafts',
      headers: { 'x-operon-session': second.handle },
      body: { op: 'list' },
    }).body, { revision: 2, entries: {}, tombstones: { [DRAFT_KEY]: 2 } });
  });
});


test('the assembled host enforces session liveness on stream and snapshot routes across revoke, expiry and restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-host-live-'));
  try {
    let at = 10_000;
    const makeHost = () => createHost({
      dir,
      clock: () => at,
      sessionTtlMs: 10_000,
      policies: [],
      views: new ViewRegistry(),
      bus: new LinkageBus({ capacity: 8 }),
    });
    const host = makeHost();
    const streamOf = (gateway, handle) => gateway.handle({
      method: 'GET', path: '/gateway/stream', headers: { 'x-operon-session': handle },
    });
    const snapOf = (gateway, handle) => gateway.handle({
      method: 'GET', path: '/gateway/snapshot/run.account', headers: { 'x-operon-session': handle },
    });

    const live = host.openSession({ sub: 'u1', roles: ['operator'], tenant: 't1' });
    host.gateway.push({ sessionId: live.handle, viewId: 'run.account', payload: { tenant: 't1', n: 1 } });
    const ok = streamOf(host.gateway, live.handle);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.mode, 'snapshot');
    assert.equal(ok.body.snapshot.lsn, 1);
    assert.equal(snapOf(host.gateway, live.handle).status, 200);

    // Revocation is enforced on every session-addressed route and evicts the retained window.
    assert.equal(host.sessions.revoke(live.handle), true);
    for (const refused of [streamOf(host.gateway, live.handle), snapOf(host.gateway, live.handle)]) {
      assert.equal(refused.status, 404);
      assert.equal(refused.body.code, STREAM_ERRORS.SESSION_UNKNOWN);
    }
    assert.equal(host.gateway.snapshot(live.handle).lsn, 0);

    // Expiry is judged by the host clock, not by whether the gateway opened it.
    const expiring = host.openSession({ sub: 'u2', roles: ['viewer'] }, { ttlMs: 500 });
    host.gateway.push({ sessionId: expiring.handle, viewId: 'run.account', payload: { n: 2 } });
    assert.equal(streamOf(host.gateway, expiring.handle).status, 200);
    at += 500;
    const expired = streamOf(host.gateway, expiring.handle);
    assert.equal(expired.status, 404);
    assert.equal(expired.body.code, STREAM_ERRORS.SESSION_UNKNOWN);

    // A second host on the same directory adopts a still-live handle with a fresh
    // local window, because the host session store is the authority.
    const survivor = host.openSession({ sub: 'u3', roles: ['operator'], tenant: 't1' });
    host.gateway.push({ sessionId: survivor.handle, viewId: 'run.account', payload: { n: 3 } });
    const restarted = makeHost();
    const adopted = streamOf(restarted.gateway, survivor.handle);
    assert.equal(adopted.status, 200);
    assert.equal(adopted.body.mode, 'snapshot');
    assert.equal(adopted.body.snapshot.lsn, 0);
    restarted.gateway.push({ sessionId: survivor.handle, viewId: 'run.account', payload: { n: 4 } });
    const afterPush = streamOf(restarted.gateway, survivor.handle);
    assert.equal(afterPush.body.snapshot.lsn, 1);
    assert.deepEqual(afterPush.body.snapshot.views, { 'run.account': { n: 4 } });
    // The drafts route uses the same adopted session after a restart.
    const draft = restarted.gateway.handle({
      method: 'POST',
      path: '/gateway/drafts',
      headers: { 'x-operon-session': survivor.handle },
      body: { op: 'set', key: 'k', value: 'v' },
    });
    assert.equal(draft.status, 200);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the gateway HTTP edge refuses a revoked session and serves a live one over a real socket', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-host-http-'));
  let server = null;
  try {
    const host = createHost({
      dir,
      policies: [],
      views: new ViewRegistry(),
      bus: new LinkageBus({ capacity: 8 }),
    });
    const live = host.openSession({ sub: 'u1', roles: ['operator'], tenant: 't1' });
    const doomed = host.openSession({ sub: 'u2', roles: ['operator'], tenant: 't1' });
    host.gateway.push({ sessionId: live.handle, viewId: 'run.account', payload: { tenant: 't1', n: 1 } });
    assert.equal(host.sessions.revoke(doomed.handle), true);
    server = createGatewayServer({ gateway: host.gateway, port: 0 });
    const listening = await server.listen();
    const get = (path, handle) => fetch(`${listening.url}${path}`, { headers: { 'x-operon-session': handle } });

    const ok = await get('/gateway/stream', live.handle);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type') ?? '', /text\/event-stream/);
    const text = await ok.text();
    assert.match(text, /event: state_snapshot/);
    assert.match(text, /"n":1/);

    const revoked = await get('/gateway/stream', doomed.handle);
    assert.equal(revoked.status, 404);
    assert.deepEqual(await revoked.json(), { code: STREAM_ERRORS.SESSION_UNKNOWN });
    const revokedSnap = await get('/gateway/snapshot/run.account', doomed.handle);
    assert.equal(revokedSnap.status, 404);
    assert.deepEqual(await revokedSnap.json(), { code: STREAM_ERRORS.SESSION_UNKNOWN });
  } finally {
    if (server) await server.closeNow();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the host accepts injected session, decision and draft stores without a directory', () => {
  withDir((dir) => {
    const files = {
      sessions: join(dir, 'injected-sessions.json'),
      decisions: join(dir, 'injected-decisions.json'),
      drafts: join(dir, 'injected-drafts.json'),
    };
    let at = 50_000;
    const sessions = createFileSessionStore({ file: files.sessions, ttlMs: 60_000, clock: () => at });
    const decisions = createFileDecisionStore({ file: files.decisions });
    const drafts = createFileDraftStore({ file: files.drafts });
    const performed = [];
    const host = createHost({
      policies: [{
        id: 'select', effect: 'permit', subject: { roles: ['operator'] },
        action: { names: ['view.select'] }, resource: { types: ['view'] },
      }],
      views: new ViewRegistry(),
      bus: new LinkageBus(),
      dispatch: (payload) => { performed.push(payload); return { performed: true }; },
      sessions,
      decisions,
      drafts,
    });
    assert.equal(host.sessions, sessions);
    assert.equal(host.decisions, decisions);
    assert.equal(host.drafts, drafts);

    const issued = host.openSession({ sub: 'u1', roles: ['operator'], tenant: 't1' });
    assert.equal(sessions.get(issued.handle).sub, 'u1');
    const post = (body) => host.gateway.handle({
      method: 'POST',
      path: '/gateway/drafts',
      headers: { 'x-operon-session': issued.handle },
      body,
    });
    assert.equal(post({ op: 'set', key: 'k', value: 'injected' }).status, 200);
    assert.deepEqual(post({ op: 'list' }).body, { revision: 1, entries: { k: 'injected' }, tombstones: {} });
    const allowed = host.gateway.handle({
      method: 'POST',
      path: '/gateway/actions',
      headers: { 'x-operon-session': issued.handle },
      body: { actionId: 'view.select', resource: { type: 'view', id: 'run.plan' } },
    });
    assert.equal(allowed.status, 202);
    assert.equal(performed.length, 1);
    assert.equal(decisions.get(allowed.body.evaluationId).action, 'view.select');

    // Only the injected files exist: the server keeps no hidden default state directory.
    assert.deepEqual(readdirSync(dir).sort(), ['injected-decisions.json', 'injected-drafts.json', 'injected-sessions.json']);
    assert.equal(host.sessions.revoke(issued.handle), true);
    assert.equal(sessions.get(issued.handle), null);
    at += 1;

    // A host with no directory must inject every store; malformed ports are refused.
    const base = { policies: [], views: new ViewRegistry(), bus: new LinkageBus() };
    assert.throws(() => createHost({ ...base, sessions }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => createHost({ ...base, sessions, decisions }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => createHost({ ...base, decisions, drafts }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => createHost({ ...base, sessions: {}, decisions, drafts }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => createHost({ ...base, sessions: { get() {}, issue() {} }, decisions, drafts }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => createHost({ ...base, sessions: { get() {}, revoke() {} }, decisions, drafts }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => createHost({ ...base, sessions, decisions: { put() {} }, drafts }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => createHost({ ...base, sessions, decisions: { get() {} }, drafts }), isCode(HOST_ERRORS.INPUT));
    assert.throws(() => createHost({ ...base, sessions, decisions, drafts: { list() {} } }), isCode(HOST_ERRORS.INPUT));
  });
});
