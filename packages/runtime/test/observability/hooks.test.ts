import test from 'node:test';
import assert from 'node:assert/strict';
import { observability } from '../../dist/index.js';
import type { PipelineHookEvent } from '@agentix-e/operon-specs';

const { PipelineHookError, createPipelineHooks } = observability;

const TRACE = 'a'.repeat(32);
const SPAN = 'b'.repeat(16);

function event(node: PipelineHookEvent['node'], attributes: Record<string, string | number | boolean> = {}): PipelineHookEvent {
  return { node, atEpochMs: 1_700_000_000_000, runId: 'run-1', traceId: TRACE, spanId: SPAN, attributes };
}

test('hook options and registration are validated with closed error codes', () => {
  assert.throws(() => createPipelineHooks(null as never), (error: unknown) => error instanceof PipelineHookError
    && error.code === 'E_HOOK_INPUT');
  assert.throws(() => createPipelineHooks([] as never), /options must be an object/);
  assert.throws(() => createPipelineHooks({ unknown: true } as never), /unknown hook option: unknown/);
  assert.throws(() => createPipelineHooks({ maxDepth: 0 }), /maxDepth must be an integer/);
  assert.throws(() => createPipelineHooks({ maxDepth: 17 }), /maxDepth must be an integer/);
  assert.throws(() => createPipelineHooks({ maxDepth: 1.5 }), /maxDepth must be an integer/);
  assert.throws(() => createPipelineHooks({ onError: 'nope' as never }), /onError must be a function/);
  const hooks = createPipelineHooks();
  assert.throws(() => hooks.observe('not-a-node' as never, () => {}), /pipeline node or \*/);
  assert.throws(() => hooks.observe('agent.run.before', 'nope' as never), /observer must be a function/);
  assert.throws(() => hooks.intercept('agent.run.before' as never, () => undefined), /vetoable pipeline node/);
  assert.throws(() => hooks.intercept('agent.tool.before', 'nope' as never), /interceptor must be a function/);
});

test('observers receive frozen redacted events in registration order and errors are isolated', () => {
  const failures: unknown[] = [];
  const hooks = createPipelineHooks({ onError: (failure) => { failures.push(failure); } });
  const seen: string[] = [];
  const disposeFirst = hooks.observe('agent.step.after', (received) => {
    seen.push(`first:${String(received.attributes.authorization)}`);
    assert.equal(Object.isFrozen(received), true);
    assert.equal(Object.isFrozen(received.attributes), true);
    assert.equal('unknown' in received, false);
  });
  hooks.observe('*', () => { seen.push('wildcard'); throw new Error('observer failed'); });
  hooks.observe('agent.run.before', () => { seen.push('other-node'); });
  hooks.observe('agent.step.after', () => { seen.push('second'); });
  const input = event('agent.step.after', { authorization: 'plain', 'operon.outcome': 'ok' });
  hooks.emit(input);
  assert.deepEqual(seen, ['first:<redacted>', 'wildcard', 'second']);
  assert.equal(input.attributes.authorization, 'plain');
  assert.deepEqual(failures, [{
    node: 'agent.step.after', kind: 'observer', code: 'E_HOOK_THREW', message: 'observer failed',
  }]);
  assert.deepEqual(hooks.stats(), { observed: 1, errors: 1, denied: 0, dropped: 0 });
  assert.equal(Object.isFrozen(hooks.stats()), true);

  // Disposed entries are removed and repeated disposal is harmless.
  disposeFirst();
  disposeFirst();
  seen.length = 0;
  hooks.emit(event('agent.step.after'));
  assert.deepEqual(seen, ['wildcard', 'second']);

  // A non-Error throw is still isolated with a readable message.
  const other = createPipelineHooks({ onError: () => { throw new Error('diagnostic sink down'); } });
  other.observe('verdict.parsed', () => { throw 'string failure'; });
  other.emit(event('verdict.parsed'));
  assert.deepEqual(other.stats(), { observed: 1, errors: 1, denied: 0, dropped: 0 });
});

test('invalid events and recursive dispatch are dropped without escaping', () => {
  const failures: unknown[] = [];
  const hooks = createPipelineHooks({ onError: (failure) => { failures.push(failure); } });
  hooks.emit(null as never);
  hooks.emit(event('not.a.node' as never));
  hooks.emit({ ...event('agent.step.after'), atEpochMs: -1 });
  assert.deepEqual(failures.length, 3);
  assert.equal(hooks.decide(null as never).allow, false);
  assert.equal(hooks.stats().observed, 0);
  assert.equal(hooks.stats().errors, 4);

  const recursive = createPipelineHooks({ maxDepth: 2 });
  recursive.observe('agent.step.after', () => {
    recursive.emit(event('agent.step.after'));
  });
  recursive.emit(event('agent.step.after'));
  assert.deepEqual(recursive.stats(), { observed: 2, errors: 0, denied: 0, dropped: 1 });
});

test('interceptors only decide vetoable nodes and fail closed', () => {
  const hooks = createPipelineHooks();
  const none = hooks.decide(event('agent.run.before'));
  assert.deepEqual(none, { allow: false, code: 'E_HOOK_INPUT', reason: 'node is not vetoable' });
  assert.equal(hooks.stats().errors, 1);

  // No interceptor on a vetoable node allows.
  assert.deepEqual(hooks.decide(event('agent.tool.before')), { allow: true });

  const calls: string[] = [];
  const disposeFirst = hooks.intercept('agent.tool.before', (received) => {
    calls.push('first');
    assert.equal(Object.isFrozen(received), true);
    return undefined;
  });
  hooks.intercept('agent.tool.before', () => {
    calls.push('second');
    return { allow: false, code: 'E_POLICY_DENIED', reason: 'blocked by policy' };
  });
  const thirdDispose = hooks.intercept('agent.tool.before', () => {
    calls.push('third');
    return { allow: false, code: 'E_SECOND' };
  });
  const denied = hooks.decide(event('agent.tool.before', { 'operon.outcome': 'ok' }));
  assert.deepEqual(denied, { allow: false, code: 'E_POLICY_DENIED', reason: 'blocked by policy' });
  assert.deepEqual(calls, ['first', 'second']);
  assert.equal(hooks.stats().denied, 1);

  // First interceptor throw fails closed and later interceptors do not run.
  calls.length = 0;
  const throwing = createPipelineHooks();
  throwing.intercept('agent.llm.before', () => { throw new Error('boom'); });
  throwing.intercept('agent.llm.before', () => { calls.push('after-throw'); });
  assert.deepEqual(throwing.decide(event('agent.llm.before')), {
    allow: false, code: 'E_HOOK_THREW', reason: 'interceptor threw',
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(throwing.stats(), { observed: 0, errors: 1, denied: 1, dropped: 0 });

  // Invalid verdicts and invalid event payloads fail closed with E_HOOK_INPUT.
  const invalid = createPipelineHooks();
  invalid.intercept('sandbox.run.before', () => ({ allow: 'yes' }) as never);
  assert.deepEqual(invalid.decide(event('sandbox.run.before')), {
    allow: false, code: 'E_HOOK_INPUT', reason: 'allow',
  });
  assert.deepEqual(invalid.decide({ ...event('sandbox.run.before'), atEpochMs: -3 }), {
    allow: false, code: 'E_HOOK_INPUT', reason: 'at-epoch',
  });

  // Disposal is idempotent and removing the only interceptor restores allow.
  disposeFirst();
  disposeFirst();
  thirdDispose();
  assert.deepEqual(hooks.decide(event('agent.tool.before')), { allow: false, code: 'E_POLICY_DENIED', reason: 'blocked by policy' });
  hooks.decide(event('agent.llm.before'));
});

test('minimal events omit optional ids and in-flight disposal skips stale hooks', () => {
  const hooks = createPipelineHooks();
  const receivedEvents: PipelineHookEvent[] = [];
  hooks.observe('agent.step.after', (received) => { receivedEvents.push(received); });
  hooks.emit({ node: 'agent.step.after', atEpochMs: 5, attributes: { authorization: 'plain' } });
  assert.equal(receivedEvents.length, 1);
  const minimal = receivedEvents[0]!;
  assert.deepEqual(Object.keys(minimal), ['node', 'atEpochMs', 'attributes']);
  assert.deepEqual(minimal.attributes, { authorization: '<redacted>' });

  const seen: string[] = [];
  let disposeSecond = (): void => {};
  const disposeFirst = hooks.observe('agent.step.after', () => {
    seen.push('first');
    disposeSecond();
  });
  disposeSecond = hooks.observe('agent.step.after', () => { seen.push('second'); });
  hooks.emit(event('agent.step.after'));
  assert.deepEqual(seen, ['first']);
  assert.equal(hooks.stats().observed, 2);
  disposeFirst();

  const order: string[] = [];
  const gate = createPipelineHooks();
  let disposeLater = (): void => {};
  gate.intercept('agent.tool.before', () => {
    order.push('first');
    disposeLater();
    return undefined;
  });
  disposeLater = gate.intercept('agent.tool.before', () => {
    order.push('second');
    return undefined;
  });
  assert.deepEqual(gate.decide(event('agent.tool.before')), { allow: true });
  assert.deepEqual(order, ['first']);
});

test('decide respects the recursion limit and dispatches observers before interceptors', () => {  const order: string[] = [];
  let nested: ReturnType<typeof hooks.decide> | null = null;
  const hooks = createPipelineHooks();
  hooks.observe('agent.tool.before', () => { order.push('observer'); });
  hooks.intercept('agent.tool.before', () => { order.push('interceptor'); return undefined; });
  const verdict = hooks.decide(event('agent.tool.before'));
  assert.deepEqual(verdict, { allow: true });
  assert.deepEqual(order, ['observer', 'interceptor']);
  assert.equal(hooks.stats().observed, 1);

  const recursive = createPipelineHooks({ maxDepth: 1 });
  recursive.intercept('agent.tool.before', () => nested = recursive.decide(event('agent.tool.before')));
  recursive.decide(event('agent.tool.before'));
  assert.deepEqual(nested, { allow: false, code: 'E_HOOK_INPUT', reason: 'hook recursion limit' });
  assert.deepEqual(recursive.stats(), { observed: 0, errors: 0, denied: 1, dropped: 1 });

  // Unknown failure is reported with a generic message.
  const generic = createPipelineHooks({ onError: (failure) => { assert.equal(failure.message, 'non-error thrown'); } });
  generic.observe('agent.run.after', () => { throw {}; });
  generic.emit(event('agent.run.after'));
});
