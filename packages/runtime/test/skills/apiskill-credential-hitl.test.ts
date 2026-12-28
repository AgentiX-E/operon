import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_SKILL_ERRORS, CREDENTIAL_REAUTH_TASK_KIND, HITL_DECISION_RULES, ProxyError,
  createCredentialGate, createHitlHub, createHitlHttpServer, createStaffProxy,
  fingerprintCredential, hitlTaskAcknowledged,
} from '../../dist/skills/index.js';
import type { HitlTask, StaffProxy } from '../../dist/skills/index.js';

const codeOf = (err: unknown): string | undefined => (err as { code?: string }).code;
const isCode = (code: string) => (err: unknown): boolean => err instanceof Error && codeOf(err) === code;

type ProxyOpen = {
  ok: boolean;
  status: string;
  code?: string;
  interruptId: string;
  taskId?: string;
  remaining?: number;
};

const policy = {
  authorize: () => ({ allowed: false, via: 'deny' }),
};
const transport = {
  request: async () => ({ status: 200, headers: {}, body: {} }),
};

function exhaust(proxy: StaffProxy, sessionId: string, principal: string, token: string): ProxyOpen[] {
  const seen: ProxyOpen[] = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    seen.push(proxy.open({ sessionId, principal, token }) as unknown as ProxyOpen);
  }
  return seen;
}

test('HITL_TASK_ACKNOWLEDGED is true only for an answered acknowledge verdict', () => {
  assert.deepEqual(HITL_DECISION_RULES['credential-reauth'], {
    allowed: ['acknowledge', 'reject'],
    reasonRequiredFor: ['reject'],
  });
  const hub = createHitlHub({ now: () => 1000 });
  const open = hub.open({
    kind: CREDENTIAL_REAUTH_TASK_KIND,
    subjectDigest: 'credential-reauth:unit',
    prompt: { instruction: { action: 'clear-credential-cache', credentialKey: 'alice' } },
  });
  assert.equal(open.kind, 'credential-reauth');
  assert.equal(open.title, 'credential-reauth');
  assert.deepEqual(open.decisionSchema, { allowed: ['acknowledge', 'reject'], reasonRequiredFor: ['reject'] });
  assert.equal(hitlTaskAcknowledged(null), false);
  assert.equal(hitlTaskAcknowledged(undefined), false);
  assert.equal(hitlTaskAcknowledged(open), false);
  const unanswered: HitlTask = { ...open, status: 'answered', answer: null };
  assert.equal(hitlTaskAcknowledged(unanswered), false);

  const refusal = hub.answer(open.id, { answerId: 'u0', revision: 1, verdict: 'approve', by: 'human' });
  assert.equal(refusal.ok, false);
  const rejected = hub.answer(open.id, { answerId: 'u1', revision: 1, verdict: 'reject', by: 'human', reason: 'stolen' });
  assert.equal(rejected.ok, true);
  assert.equal(rejected.ok ? hitlTaskAcknowledged(rejected.task) : true, false);

  const second = hub.open({
    kind: CREDENTIAL_REAUTH_TASK_KIND,
    subjectDigest: 'credential-reauth:unit-2',
  });
  const acknowledged = hub.answer(second.id, { answerId: 'u2', revision: 1, verdict: 'acknowledge', by: 'human' });
  assert.equal(acknowledged.ok, true);
  assert.equal(acknowledged.ok ? hitlTaskAcknowledged(acknowledged.task) : false, true);
});

test('PROXY opens a credential-reauth task, requires acknowledgement and resets through the hub', async () => {
  let clock = 1000;
  const hub = createHitlHub({ now: () => clock });
  const credentials = { alice: fingerprintCredential('alice', 'good') };
  const proxy = createStaffProxy({
    policy, transport, credentials, hub, now: () => { clock += 10; return clock; },
  });

  assert.throws(() => createStaffProxy({
    policy, transport, credentials, hub: { open: () => ({ id: 'x' }) },
  }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createStaffProxy({
    policy, transport, credentials, hub: { get: () => null },
  }), isCode(API_SKILL_ERRORS.INPUT));

  const attempts = exhaust(proxy, 's1', 'alice', 'bad');
  assert.equal(attempts[0]!.status, 'retry');
  assert.equal(attempts[0]!.taskId, undefined);
  assert.equal(attempts[1]!.status, 'retry');
  assert.equal(attempts[2]!.status, 'hitl');
  assert.equal(attempts[2]!.code, API_SKILL_ERRORS.PROXY_CREDENTIAL_HITL);
  const taskId = attempts[2]!.taskId;
  assert.equal(typeof taskId, 'string');
  const interruptId = attempts[2]!.interruptId;

  const task = hub.get(taskId as string);
  assert.notEqual(task, null);
  const opened = task as HitlTask;
  assert.equal(opened.kind, CREDENTIAL_REAUTH_TASK_KIND);
  assert.deepEqual(opened.prompt, { instruction: { action: 'clear-credential-cache', credentialKey: 'alice' } });
  assert.deepEqual(opened.binding, { sessionId: 's1', principal: 'alice', interruptId });
  assert.equal(opened.requestedBy, 'alice');
  assert.equal(JSON.stringify(opened).includes('good'), false);
  assert.equal(JSON.stringify(opened).includes('alice:good'), false);
  assert.equal(hub.list({ kind: 'credential-reauth' }).length, 1);

  // A repeat open while the interrupt waits on a human does not open a second task.
  const waiting = proxy.open({ sessionId: 's1', principal: 'alice', token: 'bad' }) as unknown as ProxyOpen;
  assert.equal(waiting.status, 'awaiting-human');
  assert.equal(waiting.code, API_SKILL_ERRORS.CREDENTIAL_EXHAUSTED);
  assert.equal(waiting.taskId, undefined);
  assert.equal(hub.list({ kind: 'credential-reauth' }).length, 1);

  // Submitting a credential before the hub acknowledgement fails closed.
  const beforeSubmit = proxy.credentialAudit().length;
  assert.throws(() => proxy.submitCredential({
    sessionId: 's1', interruptId, credential: 'new-token', by: 'human:alice',
  }), (err: unknown) => err instanceof ProxyError && codeOf(err) === API_SKILL_ERRORS.PROXY_CREDENTIAL_HITL);
  assert.equal(proxy.credentialAudit().length, beforeSubmit);

  const server = createHitlHttpServer({ hub });
  try {
    const { url } = await server.listen();
    type Listed = { tasks: HitlTask[] };
    const listed = await (await fetch(`${url}/hitl/tasks?kind=credential-reauth`)).json() as Listed;
    assert.equal(listed.tasks.length, 1);
    assert.equal(listed.tasks[0]!.id, taskId);

    const post = (id: string, path: string, body: unknown) => fetch(
      `${url}/hitl/tasks/${id}/${path}`, { method: 'POST', body: JSON.stringify(body) },
    );
    const invalidVerdict = await post(taskId as string, 'answers', {
      answerId: 'a0', revision: 1, verdict: 'approve', by: 'human:alice',
    });
    assert.equal(invalidVerdict.status, 400);
    assert.equal((await invalidVerdict.json() as { code: string }).code, API_SKILL_ERRORS.HITL_ANSWER_INVALID);

    const acknowledged = await post(taskId as string, 'answers', {
      answerId: 'a1', revision: 1, verdict: 'acknowledge', by: 'human:alice',
    });
    assert.equal(acknowledged.status, 201);

    const submitted = proxy.submitCredential({
      sessionId: 's1', interruptId, credential: 'new-token', by: 'human:alice',
    });
    assert.deepEqual({ ...submitted }, {
      ok: true, status: 'reset', fingerprint: fingerprintCredential('alice', 'new-token'),
    });
    assert.equal(proxy.credentialAudit().length, beforeSubmit + 1);
    assert.equal(JSON.stringify(proxy.credentialAudit()).includes('new-token'), false);
    assert.deepEqual({ ...proxy.open({ sessionId: 's1', principal: 'alice', token: 'new-token' }) }, {
      ok: true, sessionId: 's1', principal: 'alice', runId: 'apiskill-eval:s1',
      fingerprint: fingerprintCredential('alice', 'new-token'),
    });

    // A rejected re-auth keeps the credential out: the answered verdict is not an acknowledgement.
    const rejectedAttempts = exhaust(proxy, 's2', 'alice', 'wrong');
    const rejectedTaskId = rejectedAttempts[2]!.taskId as string;
    const rejected = await post(rejectedTaskId, 'answers', {
      answerId: 'r1', revision: 1, verdict: 'reject', by: 'human:alice', reason: 'token rotated',
    });
    assert.equal(rejected.status, 201);
    assert.throws(() => proxy.submitCredential({
      sessionId: 's2', interruptId: rejectedAttempts[2]!.interruptId, credential: 'other', by: 'human:alice',
    }), isCode(API_SKILL_ERRORS.PROXY_CREDENTIAL_HITL));

    // A cancelled task is not an acknowledgement either.
    const cancelledAttempts = exhaust(proxy, 's3', 'alice', 'wrong');
    const cancelledTaskId = cancelledAttempts[2]!.taskId as string;
    const cancelled = await post(cancelledTaskId, 'cancel', { by: 'human:alice', reason: 'no longer needed' });
    assert.equal(cancelled.status, 200);
    assert.throws(() => proxy.submitCredential({
      sessionId: 's3', interruptId: cancelledAttempts[2]!.interruptId, credential: 'other', by: 'human:alice',
    }), isCode(API_SKILL_ERRORS.PROXY_CREDENTIAL_HITL));
    assert.throws(() => proxy.submitCredential({
      sessionId: 's3', interruptId: 'cred_mismatch', credential: 'other', by: 'human:alice',
    }), isCode(API_SKILL_ERRORS.PROXY_CREDENTIAL_HITL));
  } finally {
    await server.closeNow();
  }

  const submitAny = (input: unknown): unknown => (
    proxy.submitCredential as unknown as (input: unknown) => unknown
  )(input);
  assert.throws(() => submitAny(null), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => submitAny({ sessionId: 5 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => proxy.submitCredential({
    sessionId: 's-none', interruptId: 'cred_none', credential: 'other', by: 'human:alice',
  }), isCode(API_SKILL_ERRORS.PROXY_CREDENTIAL_HITL));
});

test('GATE without a hub keeps the standalone credential-reauth contract', () => {
  const gate = createCredentialGate({
    credentials: { alice: fingerprintCredential('alice', 'good') }, now: () => 1000,
  });
  const proxy = createStaffProxy({
    policy, transport, gate, now: () => 1000,
  });
  const attempts = exhaust(proxy, 'solo', 'alice', 'bad');
  assert.equal(attempts[2]!.status, 'hitl');
  assert.equal(attempts[2]!.taskId, undefined);
  const reset = proxy.submitCredential({
    sessionId: 'solo', interruptId: attempts[2]!.interruptId, credential: 'good', by: 'human:alice',
  });
  assert.equal(reset.ok, true);
});
