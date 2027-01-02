import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as specs from '../dist/index.js';

const hash = (canonical: string): string => createHash('sha256').update(canonical).digest('hex');

const expectTypeError = (fn: () => unknown, label: string): void => {
  assert.throws(fn, TypeError, label);
};

const turn = (): Record<string, unknown> => ({
  schema: 'operon.session.turn/1',
  sessionId: 'session-1',
  ordinal: 0,
  role: 'user',
  text: 'hello',
  at: 1000,
  origin: 'browser',
  skillRef: { skillId: 'skill-a', op: 'read' },
  meta: { agentId: 'agent-1', model: 'deepseek-chat' },
});

test('session id validation rejects empty, malformed, overlong and secret-like ids', () => {
  assert.equal(specs.sessionIdProblem(7), 'not-a-string');
  assert.equal(specs.sessionIdProblem(''), 'empty');
  assert.equal(specs.sessionIdProblem('a'.repeat(129)), 'too-long');
  assert.equal(specs.sessionIdProblem('has space'), 'invalid-characters');
  assert.equal(specs.sessionIdProblem('user@example.test'), 'invalid-characters');
  assert.equal(specs.sessionIdProblem('sk-secret'), 'secret-like');
  assert.equal(specs.sessionIdProblem('github_pat_abc'), 'secret-like');
  assert.equal(specs.sessionIdProblem('good-session_1'), null);
  assert.equal(specs.sessionIdProblem('s'), null);
});

test('normalizeSessionContext defaults scope and normalizes optional fields', () => {
  const minimal = specs.normalizeSessionContext({ sessionId: 's1' });
  assert.deepEqual(minimal, { sessionId: 's1', scope: 'all' });
  assert.equal(Object.isFrozen(minimal), true);
  const full = specs.normalizeSessionContext({ sessionId: 's1', scope: 'cross-session', turn: 2, beforeTurn: 5 });
  assert.deepEqual(full, { sessionId: 's1', scope: 'cross-session', turn: 2, beforeTurn: 5 });
  assert.equal(Object.isFrozen(full), true);
  for (const bad of [
    null,
    [],
    { sessionId: 's1', extra: true },
    { sessionId: '' },
    { sessionId: 's1', scope: 'global' },
    { sessionId: 's1', turn: -1 },
    { sessionId: 's1', beforeTurn: 1.5 },
    { sessionId: 's1', turn: '2' },
  ]) expectTypeError(() => specs.normalizeSessionContext(bad), JSON.stringify(bad));
});

test('normalizeSessionTurn computes a stable digest and freezes the turn', () => {
  const normalized = specs.normalizeSessionTurn(turn(), hash);
  assert.equal(normalized.schema, 'operon.session.turn/1');
  assert.equal(normalized.sessionId, 'session-1');
  assert.equal(normalized.ordinal, 0);
  assert.equal(normalized.role, 'user');
  assert.equal(normalized.text, 'hello');
  assert.equal(normalized.at, 1000);
  assert.equal(normalized.origin, 'browser');
  assert.deepEqual(normalized.skillRef, { skillId: 'skill-a', op: 'read' });
  assert.deepEqual(normalized.meta, { agentId: 'agent-1', model: 'deepseek-chat' });
  assert.match(normalized.digest, /^[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(Object.isFrozen(normalized.skillRef), true);
  assert.equal(Object.isFrozen(normalized.meta), true);
  assert.deepEqual(specs.normalizeSessionTurn({ ...turn(), digest: normalized.digest }, hash), normalized);
  expectTypeError(() => specs.normalizeSessionTurn({ ...turn(), digest: 'b'.repeat(64) }, hash), 'digest mismatch');
  expectTypeError(() => specs.normalizeSessionTurn(turn(), 'no' as never), 'hash function');
  expectTypeError(() => specs.normalizeSessionTurn(turn(), () => 'short'), 'hash result');
  const minimal = specs.normalizeSessionTurn({
    schema: 'operon.session.turn/1', sessionId: 's', ordinal: 1, role: 'assistant', text: 't', at: 0,
  }, hash);
  assert.equal(minimal.origin, undefined);
  assert.equal(minimal.skillRef, undefined);
  assert.equal(minimal.meta, undefined);
});

test('normalizeSessionTurn rejects malformed fields and clips long text', () => {
  for (const mutate of [
    (r: Record<string, unknown>) => { r.extra = 1; },
    (r: Record<string, unknown>) => { r.schema = 'operon.session.turn/2'; },
    (r: Record<string, unknown>) => { r.sessionId = 'bad id'; },
    (r: Record<string, unknown>) => { r.ordinal = -1; },
    (r: Record<string, unknown>) => { r.role = 'robot'; },
    (r: Record<string, unknown>) => { r.text = ''; },
    (r: Record<string, unknown>) => { r.text = 7; },
    (r: Record<string, unknown>) => { r.at = -1; },
    (r: Record<string, unknown>) => { r.origin = 'cloud'; },
    (r: Record<string, unknown>) => { r.skillRef = { skillId: 'a', op: 'write' }; },
    (r: Record<string, unknown>) => { r.skillRef = { skillId: '', op: 'read' }; },
    (r: Record<string, unknown>) => { r.skillRef = { skillId: 'a', op: 'read', extra: 1 }; },
    (r: Record<string, unknown>) => { r.meta = { agentId: 7 }; },
    (r: Record<string, unknown>) => { r.meta = { unknown: 'x' }; },
    (r: Record<string, unknown>) => { r.digest = 'short'; },
  ]) {
    const copy = turn();
    mutate(copy);
    expectTypeError(() => specs.normalizeSessionTurn(copy, hash), JSON.stringify(copy));
  }
  const clipped = specs.normalizeSessionTurn({
    ...turn(), text: 'x'.repeat(9000), meta: { agentId: 'a'.repeat(200), model: 'm'.repeat(200) },
  }, hash);
  assert.equal(clipped.text.length, specs.SESSION_LIMITS.textChars);
  assert.equal(clipped.meta?.agentId?.length, specs.SESSION_LIMITS.metaChars);
  assert.equal(clipped.meta?.model?.length, specs.SESSION_LIMITS.metaChars);
});

test('normalizeProactiveRequest validates the closed request and defaults confidence', () => {
  const envelope = specs.normalizePerceptionEnvelope({
    schema: 'operon.perception/1', tick: 1, url: 'https://x.test', title: 'x', visibility: 'full',
    text: 'alpha beta', truncated: false,
    changes: { text: { added: ['alpha beta'], removed: [], updated: [] }, controls: [] },
    keyframe: null,
    signals: { domChanged: true, frameChanged: false, nodeCount: 1, htmlBytes: 10 },
  }, hash);
  const request = specs.normalizeProactiveRequest({
    schema: 'operon.proactive.request/1',
    sessionId: 'session-1',
    envelope,
    message: 'open loop: alpha beta',
    query: 'alpha',
  });
  assert.equal(request.confidence, 1);
  assert.equal(request.sessionId, 'session-1');
  assert.equal(request.query, 'alpha');
  assert.equal(Object.isFrozen(request), true);
  assert.equal(request.envelope.digest, envelope.digest);
  const computed = specs.normalizeProactiveRequest({
    schema: 'operon.proactive.request/1',
    envelope: { ...envelope, digest: undefined },
    message: 'open loop: alpha',
    confidence: 0.5,
  }, hash);
  assert.equal(computed.confidence, 0.5);
  for (const bad of [
    null,
    { schema: 'operon.proactive.request/2', envelope, message: 'x' },
    { schema: 'operon.proactive.request/1', envelope, message: 'x', confidence: 1.5 },
    { schema: 'operon.proactive.request/1', envelope, message: 'x', confidence: '0.5' },
    { schema: 'operon.proactive.request/1', envelope, message: '' },
    { schema: 'operon.proactive.request/1', envelope, message: 7 },
    { schema: 'operon.proactive.request/1', envelope, message: 'x', sessionId: 'bad id' },
    { schema: 'operon.proactive.request/1', envelope, message: 'x', query: '' },
    { schema: 'operon.proactive.request/1', envelope, message: 'x', extra: true },
  ]) expectTypeError(() => specs.normalizeProactiveRequest(bad), JSON.stringify(bad));
  expectTypeError(() => specs.normalizeProactiveRequest({
    schema: 'operon.proactive.request/1', envelope: { ...envelope, digest: 'a'.repeat(64) }, message: 'x',
  }, hash), 'envelope digest mismatch');
  const long = specs.normalizeProactiveRequest({
    schema: 'operon.proactive.request/1', envelope, message: `open loop: ${'a'.repeat(2000)}`, query: 'q'.repeat(900),
  });
  assert.equal(long.message.length, 1000);
  assert.equal(long.query?.length, 512);
});

test('normalizeProactiveDecision validates status, recalled counts and optional fields', () => {
  const baseDecision = {
    schema: 'operon.proactive.decision/1',
    status: 'speak',
    envelopeDigest: 'a'.repeat(64),
    recalled: { local: 2, remote: 3, total: 5 },
    loopDigest: 'b'.repeat(64),
    message: 'open loop: alpha',
  };
  const decision = specs.normalizeProactiveDecision(baseDecision);
  assert.equal(decision.status, 'speak');
  assert.deepEqual(decision.recalled, { local: 2, remote: 3, total: 5 });
  assert.equal(Object.isFrozen(decision), true);
  assert.equal(Object.isFrozen(decision.recalled), true);
  const minimal = specs.normalizeProactiveDecision({
    schema: 'operon.proactive.decision/1',
    status: 'disabled',
    envelopeDigest: 'c'.repeat(64),
    recalled: { local: 0, remote: 0, total: 0 },
  });
  assert.equal(minimal.loopDigest, undefined);
  assert.equal(minimal.message, undefined);
  for (const bad of [
    null,
    { ...baseDecision, schema: 'operon.proactive.decision/2' },
    { ...baseDecision, status: 'maybe' },
    { ...baseDecision, envelopeDigest: 'short' },
    { ...baseDecision, recalled: null },
    { ...baseDecision, recalled: { local: -1, remote: 0, total: 0 } },
    { ...baseDecision, recalled: { local: 1, remote: 1, total: 3 } },
    { ...baseDecision, recalled: { local: 1, remote: 1, total: 2, extra: 1 } },
    { ...baseDecision, loopDigest: 'xyz' },
    { ...baseDecision, message: 7 },
    { ...baseDecision, message: 'm'.repeat(2500) },
    { ...baseDecision, extra: true },
  ]) {
    const fn = () => specs.normalizeProactiveDecision(bad);
    if (bad !== null && typeof bad === 'object' && (bad as Record<string, unknown>).message === 'm'.repeat(2500)) {
      assert.equal(fn().message?.length, 2000);
    } else {
      expectTypeError(fn, JSON.stringify(bad));
    }
  }
});
