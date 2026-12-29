import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_TOOL_TURN_GUIDANCE, TOOL_TURN_GUARD_SCHEMA, TOOL_TURN_VERDICT_CODES, createToolTurnGuard,
} from '../../dist/agent/index.js';

const call = (tool: string, args: unknown = {}): { tool: string; args: unknown } => ({ tool, args });

test('tool turn guard schema, verdict codes and guidance are frozen product constants', () => {
  assert.equal(TOOL_TURN_GUARD_SCHEMA, 'operon.agent.tool-turn-guard/v1');
  assert.deepEqual(TOOL_TURN_VERDICT_CODES, {
    ALLOW: 'allow', REPEAT_SUCCESS: 'repeat_success', REPEAT_FAILURE: 'repeat_failure',
  });
  assert.ok(Object.isFrozen(TOOL_TURN_VERDICT_CODES));
  assert.equal(typeof AGENT_TOOL_TURN_GUIDANCE, 'string');
  assert.match(AGENT_TOOL_TURN_GUIDANCE, /Never guess a required parameter/);
  assert.match(AGENT_TOOL_TURN_GUIDANCE, /Do not repeat a call that already succeeded/);
  assert.ok(!/BFCL|multi_turn_base|benchmark/i.test(AGENT_TOOL_TURN_GUIDANCE));
});

test('tool turn guard rejects malformed calls and options with explicit TypeErrors', () => {
  assert.throws(() => createToolTurnGuard(1), /tool turn guard options must be an object/);
  assert.throws(() => createToolTurnGuard([]), /tool turn guard options must be an object/);
  assert.throws(() => createToolTurnGuard({ repeatableTools: 'clock' }), /repeatableTools must be an array of tool names/);
  assert.throws(() => createToolTurnGuard({ repeatableTools: ['ok', ''] }), /repeatableTools must be an array of tool names/);
  const guard = createToolTurnGuard();
  assert.throws(() => guard.inspect(null), /tool turn call must be an object with a non-empty tool name/);
  assert.throws(() => guard.inspect({ tool: '  ' }), /tool turn call must be an object with a non-empty tool name/);
  assert.throws(() => guard.record({ tool: 'clock' }, null), /tool turn outcome must be an object with a boolean ok/);
  assert.throws(() => guard.record({ tool: 'clock' }, { ok: 'yes' }), /tool turn outcome must be an object with a boolean ok/);
  assert.deepEqual(guard.stats(), { inspected: 0, recorded: 0, blocked: 0, failures: 0 });
});

test('tool turn guard allows a first call, blocks an identical successful repeat and ignores key order', () => {
  const guard = createToolTurnGuard();
  const first = guard.inspect(call('read_file', { b: 2, a: 1 }));
  assert.deepEqual(first, { allow: true, code: 'allow', message: null });
  assert.ok(Object.isFrozen(first));
  guard.record(call('read_file', { a: 1, b: 2 }), { ok: true });

  const repeat = guard.inspect(call('read_file', { a: 1, b: 2 }));
  assert.equal(repeat.allow, false);
  assert.equal(repeat.code, 'repeat_success');
  assert.match(repeat.message!, /Tool read_file already succeeded/);
  const reordered = guard.inspect(call('read_file', { b: 2, a: 1 }));
  assert.equal(reordered.code, 'repeat_success', 'canonical arguments ignore key order');

  const otherArgs = guard.inspect(call('read_file', { a: 1, b: 3 }));
  assert.equal(otherArgs.allow, true);
  const otherTool = guard.inspect(call('write_file', { a: 1, b: 2 }));
  assert.equal(otherTool.allow, true);
  assert.deepEqual(guard.stats(), { inspected: 5, recorded: 1, blocked: 2, failures: 0 });
});

test('tool turn guard blocks a verbatim retry after a failure and changes verdict when the outcome changes', () => {
  const guard = createToolTurnGuard();
  guard.record(call('book', { flight: 'SU1' }), { ok: false });
  const blocked = guard.inspect(call('book', { flight: 'SU1' }));
  assert.equal(blocked.allow, false);
  assert.equal(blocked.code, 'repeat_failure');
  assert.match(blocked.message!, /Tool book already failed/);
  assert.equal(guard.inspect(call('book', { flight: 'SU2' })).allow, true);
  assert.deepEqual(guard.stats(), { inspected: 2, recorded: 1, blocked: 1, failures: 1 });

  guard.record(call('book', { flight: 'SU1' }), { ok: true });
  assert.equal(guard.inspect(call('book', { flight: 'SU1' })).code, 'repeat_success');
});

test('tool turn guard never blocks repeatable tools and treats missing args as null', () => {
  const guard = createToolTurnGuard({ repeatableTools: ['get_time'] });
  guard.record(call('get_time'), { ok: true });
  assert.equal(guard.inspect(call('get_time')).allow, true);
  assert.equal(guard.inspect(call('get_time', null)).allow, true);
  assert.deepEqual(guard.stats(), { inspected: 2, recorded: 1, blocked: 0, failures: 0 });
  const strict = createToolTurnGuard();
  strict.record({ tool: 'ping' }, { ok: true });
  assert.equal(strict.inspect({ tool: 'ping' }).code, 'repeat_success', 'omitted args equal null');
  strict.record(call('get_time', null), { ok: true });
  assert.equal(strict.inspect(call('get_time', null)).code, 'repeat_success');
  assert.equal(strict.inspect(call('get_time')).allow, true, 'a different argument shape is a different call');
});

test('tool turn guard reset clears recorded outcomes and counters', () => {
  const guard = createToolTurnGuard();
  guard.record(call('search', { q: 'x' }), { ok: true });
  assert.equal(guard.inspect(call('search', { q: 'x' })).allow, false);
  guard.reset();
  assert.deepEqual(guard.stats(), { inspected: 0, recorded: 0, blocked: 0, failures: 0 });
  assert.equal(guard.inspect(call('search', { q: 'x' })).allow, true);
});
