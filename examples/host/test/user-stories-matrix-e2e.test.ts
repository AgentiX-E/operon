// Matrix user stories for the operon example host (part four).
//
// The core, extended, contract, scenario, runtime-flow and journey suites each
// tell one story per case. This suite tells the same product stories as
// parameter matrices: a scheduled task fires at the right UTC instant for
// every CRON shape the product accepts, an audit trail redacts every
// credential-shaped key and exports/imports with a verifiable hash chain, the
// host policy decision point answers every subject/action/resource combination
// in a closed truth table, workflow expressions resolve every supported
// reference (and refuse every unsupported one), memory recall ranks entries by
// BM25 and every wire observability query normalises to the closed host port
// shape or is refused. Every case calls the real module; nothing is mocked.

import test from 'node:test';
import assert from 'node:assert/strict';
import { workflow as W } from '@agentix-e/operon-runtime';
import {
  normalizeObservabilityQuery, rankMemoryEntries, rankMemoryEntriesBySimilarity,
  tokenizeMemoryText, OBSERVABILITY_PAGE_LIMIT_DEFAULT, OBSERVABILITY_PAGE_LIMIT_MAX,
} from '@agentix-e/operon-specs';
import { createGrantPdp, HOST_ERRORS } from '../dist/index.js';

const { isValidCronExpression, nextCronTime, nextScheduledRunAt, scheduledWorkflowInput } = W;
const { createWorkflowAudit, exportWorkflowAudit, importWorkflowAudit, redactAuditValue, WORKFLOW_ERRORS } = W;

const codeOf = (error: unknown): unknown => {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    return (error as { code?: unknown }).code;
  }
  return undefined;
};

const throwsCode = (fn: () => unknown, code: string): void => {
  assert.throws(fn, (error: unknown) => codeOf(error) === code);
};

const iso = (value: Date | null): string | null => (value === null ? null : value.toISOString().replace('.000Z', 'Z'));

// ── 1. Scheduled-task CRON truth table ───────────────────────────────────

/** CRON expressions and the exact UTC instant their next fire must land on. */
const CRON_NEXT_CASES: ReadonlyArray<readonly [string, string, string | null]> = [
  ['* * * * *', '2026-01-01T00:00:00Z', '2026-01-01T00:01:00Z'],
  ['* * * * *', '2026-01-01T00:00:30Z', '2026-01-01T00:01:00Z'],
  ['0 * * * *', '2026-01-01T00:00:00Z', '2026-01-01T01:00:00Z'],
  ['0 * * * *', '2026-01-01T00:00:01Z', '2026-01-01T01:00:00Z'],
  ['*/15 * * * *', '2026-01-01T10:07:00Z', '2026-01-01T10:15:00Z'],
  ['*/15 * * * *', '2026-01-01T10:45:00Z', '2026-01-01T11:00:00Z'],
  ['*/15 * * * *', '2026-01-01T10:44:59Z', '2026-01-01T10:45:00Z'],
  ['5 4 * * *', '2026-01-01T04:05:00Z', '2026-01-02T04:05:00Z'],
  ['5 4 * * *', '2026-01-01T04:04:59Z', '2026-01-01T04:05:00Z'],
  ['0 0 1 * *', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'],
  ['0 0 1 * *', '2026-01-15T12:00:00Z', '2026-02-01T00:00:00Z'],
  ['0 0 31 2 *', '2026-01-01T00:00:00Z', null],
  ['0 0 29 2 *', '2026-01-01T00:00:00Z', null],
  ['0 0 29 2 *', '2027-03-01T00:00:00Z', '2028-02-29T00:00:00Z'],
  ['0 12 * * 1', '2026-01-01T00:00:00Z', '2026-01-05T12:00:00Z'],
  ['0 12 * * 7', '2026-01-01T00:00:00Z', '2026-01-04T12:00:00Z'],
  ['0 12 * * 0', '2026-01-01T00:00:00Z', '2026-01-04T12:00:00Z'],
  ['0 9-17 * * 1-5', '2026-01-02T18:00:00Z', '2026-01-05T09:00:00Z'],
  ['30 6 * * 0', '2026-01-01T00:00:00Z', '2026-01-04T06:30:00Z'],
  ['0 12 15 * 1', '2026-01-01T00:00:00Z', '2026-01-05T12:00:00Z'],
  ['0 12 15 * 1', '2026-01-08T00:00:00Z', '2026-01-12T12:00:00Z'],
  ['0 12 15 * 1', '2026-01-12T12:00:00Z', '2026-01-15T12:00:00Z'],
  ['0 0 * * 1-5', '2026-01-03T00:00:00Z', '2026-01-05T00:00:00Z'],
  ['0 0 1,15 * *', '2026-01-02T00:00:00Z', '2026-01-15T00:00:00Z'],
  ['0 0 1,15 * *', '2026-01-15T00:00:00Z', '2026-02-01T00:00:00Z'],
  ['10-20/5 * * * *', '2026-01-01T10:06:00Z', '2026-01-01T10:10:00Z'],
  ['10-20/5 * * * *', '2026-01-01T10:10:00Z', '2026-01-01T10:15:00Z'],
  ['10-20/5 * * * *', '2026-01-01T10:20:00Z', '2026-01-01T11:10:00Z'],
  ['59 23 31 12 *', '2026-12-31T23:59:00Z', '2027-12-31T23:59:00Z'],
  ['0 0 * * *', '2026-02-28T23:00:00Z', '2026-03-01T00:00:00Z'],
  ['0 0 * * *', '2028-02-28T23:00:00Z', '2028-02-29T00:00:00Z'],
  ['0 0 * * *', '2028-02-29T00:00:00Z', '2028-03-01T00:00:00Z'],
  ['0 0 * * *', '2026-12-31T23:59:00Z', '2027-01-01T00:00:00Z'],
  ['0 0 1 1 *', '2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z'],
  ['0 0 1 1 *', '2026-06-01T00:00:00Z', '2027-01-01T00:00:00Z'],
  ['15 3 * * 1', '2026-01-04T00:00:00Z', '2026-01-05T03:15:00Z'],
  ['0 0 * * 6', '2026-01-01T00:00:00Z', '2026-01-03T00:00:00Z'],
  ['0 6 1 * 1', '2026-01-01T00:00:00Z', '2026-01-01T06:00:00Z'],
  ['30 23 * * *', '2026-01-01T23:31:00Z', '2026-01-02T23:30:00Z'],
  ['*/30 * * * *', '2026-01-01T10:29:00Z', '2026-01-01T10:30:00Z'],
  ['0-59/20 * * * *', '2026-01-01T10:01:00Z', '2026-01-01T10:20:00Z'],
  ['0 0 * 3 *', '2026-02-01T00:00:00Z', '2026-03-01T00:00:00Z'],
  ['0 0 * 3 *', '2026-03-01T00:00:00Z', '2026-03-02T00:00:00Z'],
  ['0 12 * 6 *', '2026-01-01T00:00:00Z', '2026-06-01T12:00:00Z'],
  ['0 0 15 * *', '2026-02-15T00:00:01Z', '2026-03-15T00:00:00Z'],
  ['30 8 * * 1-5', '2026-01-05T08:30:00Z', '2026-01-06T08:30:00Z'],
  ['0 0 * * 5', '2026-01-02T00:00:00Z', '2026-01-09T00:00:00Z'],
];

for (const [expression, fromIso, nextIso] of CRON_NEXT_CASES) {
  test(`schedule story: "${expression}" from ${fromIso} fires at ${String(nextIso)}`, () => {
    assert.equal(isValidCronExpression(expression), true);
    assert.equal(iso(nextCronTime(expression, new Date(fromIso))), nextIso);
  });
}

/** CRON expressions the product must refuse as syntactically invalid. */
const CRON_INVALID_CASES: readonly string[] = [
  '', ' ', '* * * *', '* * * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *',
  '* * 32 * *', '* * * 0 *', '* * * 13 *', '* * * * 8', '*/0 * * * *',
  '5-1 * * * *', 'a * * * *', '* * * * mon', '1,,2 * * * *', ',1 * * * *',
  '1-2-3 * * * *', '*/ * * * *', '*-5 * * * *', '1/2/3 * * * *', '? * * * *',
  '-1 * * * *', '* * * * 1.5', '1.5 * * * *', '*/x * * * *',
  '1, * * * *', '1- * * * *', '* * * * -1', '00-99 * * * *', '0 0 0 * *',
  '0 0 * 0 *', '0 0 * * -1', '0 0 * * 7-8', '1-60 * * * *', '0 23-24 * * *',
  '0 0 32 * *', '0 0 * 13 *', '*/5/2 * * * *', '1 1 1 1 1 1', 'M H * * *',
];

test('schedule story: a comma list with a star step is still a valid numeric CRON', () => {
  assert.equal(isValidCronExpression('*,1 * * * *'), true);
});

for (const expression of CRON_INVALID_CASES) {
  test(`schedule story: invalid CRON "${expression}" is refused without a next fire time`, () => {
    assert.equal(isValidCronExpression(expression), false);
    assert.equal(nextCronTime(expression, new Date('2026-01-01T00:00:00Z')), null);
  });
}

test('schedule story: every/after/cron/on schedules project through nextScheduledRunAt', () => {
  const base = new Date('2026-01-01T00:00:00Z');
  const completed = new Date('2026-01-01T00:10:00Z');
  assert.equal(iso(nextScheduledRunAt({ kind: 'every', durationMs: 60_000 }, { from: base })), '2026-01-01T00:01:00Z');
  assert.equal(iso(nextScheduledRunAt({ kind: 'after', durationMs: 60_000 }, { from: base, completedAt: completed })),
    '2026-01-01T00:11:00Z');
  assert.equal(nextScheduledRunAt({ kind: 'after', durationMs: 60_000 }, { from: base }), null);
  assert.equal(iso(nextScheduledRunAt({ kind: 'cron', expression: '*/5 * * * *' }, { from: new Date('2026-01-01T00:01:30Z') })),
    '2026-01-01T00:05:00Z');
  assert.equal(nextScheduledRunAt({ kind: 'cron', expression: 'invalid' }, { from: base }), null);
  assert.equal(nextScheduledRunAt({ kind: 'on', strategy: { mode: 'all' }, read: 'data' } as never, { from: base }), null);
});

test('schedule story: an event-triggered task projects only when the schedule reads events', () => {
  const event = { id: 'e1', specversion: '1.0' as const, time: '2026-01-01T00:00:00Z', source: 's', type: 't', data: { n: 1 } };
  const on = (read: 'data' | 'envelope' | 'raw') =>
    ({ kind: 'on', strategy: { mode: 'all' }, read } as never);
  assert.deepEqual(scheduledWorkflowInput(null, [event]), []);
  assert.deepEqual(scheduledWorkflowInput({ kind: 'every', durationMs: 1 }, [event]), []);
  assert.deepEqual(scheduledWorkflowInput(on('data'), [event]), [{ n: 1 }]);
  assert.deepEqual(scheduledWorkflowInput(on('envelope'), [event]), [{ ...event }]);
  assert.deepEqual(scheduledWorkflowInput(on('raw'), [event]), ['{"n":1}']);
  assert.deepEqual(scheduledWorkflowInput(on('raw'), [{ ...event, data: 'plain' }]), ['plain']);
  assert.deepEqual(scheduledWorkflowInput(on('raw'), [{ ...event, data: null }]), ['null']);
});

// ── 2. Audit trail redaction and hash chain ──────────────────────────────

const SENSITIVE = [
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'api-key', 'x-api-key',
  'password', 'secret', 'token', 'access-token', 'refresh-token', 'client-secret',
];

for (const key of SENSITIVE) {
  test(`audit story: credential key "${key}" is redacted in a recorded event`, () => {
    const audit = createWorkflowAudit();
    const entry = audit.append({ type: 'tool.call', runId: 'run-1', data: { [key]: 'super-secret-value', kept: 'ok' } });
    assert.equal((entry.data as Record<string, unknown>)[key], '[REDACTED]');
    assert.equal((entry.data as Record<string, unknown>).kept, 'ok');
    assert.equal(JSON.stringify(entry).includes('super-secret-value'), false);
  });
}

for (const key of ['Authorization', 'X-API-Key', 'Password', 'Set-Cookie', 'Client-Secret']) {
  test(`audit story: mixed-case credential key "${key}" is redacted`, () => {
    const audit = createWorkflowAudit();
    const entry = audit.append({ type: 'tool.call', runId: 'run-1', data: { [key]: 'secret' } });
    assert.equal((entry.data as Record<string, unknown>)[key], '[REDACTED]');
  });
}

test('audit story: nested credential keys are redacted recursively', () => {
  const redacted = redactAuditValue({
    request: { headers: { Authorization: 'Bearer abc', Accept: 'application/json' } },
    list: [{ token: 't1' }, { note: 'plain' }],
  }) as Record<string, unknown>;
  assert.deepEqual(redacted, {
    request: { headers: { Authorization: '[REDACTED]', Accept: 'application/json' } },
    list: [{ token: '[REDACTED]' }, { note: 'plain' }],
  });
});

test('audit story: control characters collapse to spaces and long strings truncate', () => {
  assert.equal(redactAuditValue('a\u0000b\u001fc\u007fd'), 'a b c d');
  assert.equal(redactAuditValue('line1\nline2\tend'), 'line1 line2 end');
  assert.equal(redactAuditValue('0123456789abcdef', 8), '01234567');
  assert.equal(redactAuditValue('short', 8), 'short');
});

test('audit story: redaction keeps JSON scalars and stringifies unexpected leaves', () => {
  assert.equal(redactAuditValue(7), 7);
  assert.equal(redactAuditValue(true), true);
  assert.equal(redactAuditValue(null), null);
  assert.equal(redactAuditValue(undefined), 'undefined');
  assert.equal(redactAuditValue(10n), '10');
  assert.equal(redactAuditValue(Symbol('s')), 'Symbol(s)');
  assert.deepEqual(redactAuditValue([1, 'a', { token: 'x' }]), [1, 'a', { token: '[REDACTED]' }]);
});

test('audit story: deep nesting is cut at the depth ceiling', () => {
  const deep = { a: { b: { c: { d: 1 } } } };
  assert.deepEqual(redactAuditValue(deep, 256, 1), { a: '[DEPTH]' });
  assert.deepEqual(redactAuditValue(deep, 256, 2), { a: { b: '[DEPTH]' } });
  assert.deepEqual(redactAuditValue(deep, 256, 0), '[DEPTH]');
});

test('audit story: an appended trail chains digests and verifies clean', () => {
  const audit = createWorkflowAudit();
  const first = audit.append({ type: 'run.started', runId: 'run-1' });
  const second = audit.append({ type: 'step.completed', runId: 'run-1', data: { stepId: 's1', statusCode: 200 } });
  assert.equal(first.seq, 1);
  assert.equal(second.seq, 2);
  assert.equal(second.prev, first.digest);
  assert.deepEqual(audit.verify(), { ok: true, seq: 2 });
  assert.equal(audit.head().seq, 2);
  assert.equal(audit.all().length, 2);
  assert.deepEqual(first.data, {});
});

test('audit story: export and import round-trip keeps the chain verifiable', () => {
  const audit = createWorkflowAudit();
  audit.append({ type: 'workflow.run.started', runId: 'run-9' });
  audit.append({ type: 'workflow.step.started', runId: 'run-9', data: { stepId: 'fetch' } });
  audit.append({ type: 'workflow.step.completed', runId: 'run-9', data: { stepId: 'fetch', statusCode: 201 } });
  audit.append({ type: 'workflow.run.completed', runId: 'run-9' });
  const raw = exportWorkflowAudit(audit);
  const restored = importWorkflowAudit(raw);
  assert.deepEqual(restored.verify(), { ok: true, seq: 4 });
  assert.deepEqual(restored.all(), audit.all());
  assert.deepEqual(restored.trace('run-9'), {
    runId: 'run-9', status: 'completed', startedSeq: 1, endedSeq: 4,
    spans: [{ stepId: 'fetch', startedSeq: 2, endedSeq: 3, status: 'completed', statusCode: 201 }],
    retries: 0,
  });
});

test('audit story: a tampered trail is detected at the exact sequence position', () => {
  const audit = createWorkflowAudit();
  audit.append({ type: 'run.started', runId: 'run-1' });
  audit.append({ type: 'run.completed', runId: 'run-1' });
  const exported = JSON.parse(exportWorkflowAudit(audit)) as { schema: string; entries: Array<Record<string, unknown>> };
  exported.entries[1]!.type = 'run.failed';
  const tampered = importWorkflowAudit(JSON.stringify(exported));
  assert.deepEqual(tampered.verify(), { ok: false, seq: 2, reason: 'digest' });
});

test('audit story: malformed exports and events name their refusal', () => {
  throwsCode(() => importWorkflowAudit('not json'), WORKFLOW_ERRORS.AUDIT_INVALID);
  throwsCode(() => importWorkflowAudit({ schema: 'wrong', entries: [] }), WORKFLOW_ERRORS.AUDIT_INVALID);
  throwsCode(() => importWorkflowAudit({ schema: W.AUDIT_SCHEMA, entries: [null] }), WORKFLOW_ERRORS.AUDIT_INVALID);
  throwsCode(() => importWorkflowAudit({ schema: W.AUDIT_SCHEMA, entries: [{ seq: 0 }] }), WORKFLOW_ERRORS.AUDIT_INVALID);
  const audit = createWorkflowAudit({ maxEntries: 1 });
  audit.append({ type: 'run.started', runId: 'run-1' });
  throwsCode(() => audit.append({ type: 'run.completed', runId: 'run-1' }), WORKFLOW_ERRORS.AUDIT_LIMIT);
  const strict = createWorkflowAudit();
  throwsCode(() => strict.append({ type: 'BadType', runId: 'run-1' }), WORKFLOW_ERRORS.AUDIT_INVALID);
  throwsCode(() => strict.append({ type: 'run.started', runId: 'bad id!' }), WORKFLOW_ERRORS.AUDIT_INVALID);
  throwsCode(() => strict.append({ type: 'run.started', runId: 'run-1', extra: 1 } as never), WORKFLOW_ERRORS.AUDIT_INVALID);
  throwsCode(() => strict.append({ type: 'run.started', runId: 'run-1', data: [] } as never), WORKFLOW_ERRORS.AUDIT_INVALID);
  throwsCode(() => strict.append('nope' as never), WORKFLOW_ERRORS.AUDIT_INVALID);
  throwsCode(() => strict.trace('bad id!'), WORKFLOW_ERRORS.AUDIT_INVALID);
});

test('audit story: a run trace aggregates retries and open spans', () => {
  const audit = createWorkflowAudit();
  audit.append({ type: 'workflow.run.started', runId: 'run-2' });
  audit.append({ type: 'workflow.step.started', runId: 'run-2', data: { stepId: 'alpha' } });
  audit.append({ type: 'workflow.step.retry', runId: 'run-2', data: { stepId: 'alpha' } });
  audit.append({ type: 'workflow.step.retry', runId: 'run-2', data: { stepId: 'alpha' } });
  audit.append({ type: 'workflow.step.completed', runId: 'run-2', data: { stepId: 'alpha', statusCode: 503 } });
  audit.append({ type: 'workflow.step.started', runId: 'run-2', data: { stepId: 'beta' } });
  const trace = audit.trace('run-2');
  assert.equal(trace.status, 'running');
  assert.equal(trace.retries, 2);
  assert.deepEqual(trace.spans, [
    { stepId: 'alpha', startedSeq: 2, endedSeq: 5, status: 'completed', statusCode: 503 },
    { stepId: 'beta', startedSeq: 6, endedSeq: null, status: 'open', statusCode: null },
  ]);
  assert.equal(audit.trace('run-unknown').status, 'unknown');
  assert.equal(audit.trace('run-unknown').startedSeq, null);
});

// ── 3. Host policy decision point truth table ────────────────────────────

const POLICY_SETS: Readonly<Record<string, readonly Record<string, unknown>[]>> = {
  empty: [],
  basic: [
    { id: 'p.read', effect: 'permit', action: { names: ['read'] } },
    { id: 'p.write', effect: 'permit', subject: { roles: ['editor'] }, action: { names: ['write'] } },
  ],
  denyWins: [
    { id: 'a.allow', effect: 'permit', action: { names: ['read', 'write'] } },
    { id: 'b.deny', effect: 'reject', subject: { roles: ['intern'] }, action: { names: ['write'] } },
  ],
  scoped: [
    { id: 'doc.read', effect: 'permit', subject: { types: ['user'] }, resource: { types: ['document'] }, action: { names: ['read'] } },
    { id: 'doc.delete', effect: 'reject', subject: { notRoles: ['owner'] }, resource: { types: ['document'] }, action: { names: ['delete'] } },
    { id: 'cfg.write', effect: 'permit', subject: { roles: ['admin'] }, resource: { types: ['config'] }, action: { names: ['*'] } },
  ],
  wildcard: [
    { id: 'all.read', effect: 'permit', action: { names: ['*'] } },
  ],
  agent: [
    { id: 'agent.run', effect: 'permit', subject: { types: ['agent'] }, action: { names: ['execute'] } },
    { id: 'agent.deny-prod', effect: 'reject', subject: { types: ['agent'] }, resource: { types: ['production'] }, action: { names: ['execute'] } },
  ],
};

interface PdpCase {
  readonly name: string;
  readonly policies: keyof typeof POLICY_SETS;
  readonly subject: Record<string, unknown>;
  readonly action: string;
  readonly resource: Record<string, unknown>;
  readonly effect: 'permit' | 'reject';
  readonly reason: string;
  readonly policyIds: readonly string[];
}

const PDP_CASES: readonly PdpCase[] = [
  { name: 'no policy rejects', policies: 'empty', subject: { type: 'user', id: 'u1' }, action: 'read', resource: { type: 'doc' }, effect: 'reject', reason: 'NO_MATCHING_POLICY', policyIds: [] },
  { name: 'open read permits', policies: 'basic', subject: { type: 'user', id: 'u1' }, action: 'read', resource: { type: 'doc' }, effect: 'permit', reason: 'PERMIT_POLICY', policyIds: ['p.read'] },
  { name: 'plain user cannot write', policies: 'basic', subject: { type: 'user', id: 'u1' }, action: 'write', resource: { type: 'doc' }, effect: 'reject', reason: 'NO_MATCHING_POLICY', policyIds: [] },
  { name: 'editor writes', policies: 'basic', subject: { type: 'user', id: 'u1', roles: ['editor'] }, action: 'write', resource: { type: 'doc' }, effect: 'permit', reason: 'PERMIT_POLICY', policyIds: ['p.write'] },
  { name: 'unknown action rejects', policies: 'basic', subject: { type: 'user', id: 'u1', roles: ['editor'] }, action: 'delete', resource: { type: 'doc' }, effect: 'reject', reason: 'NO_MATCHING_POLICY', policyIds: [] },
  { name: 'intern write denied', policies: 'denyWins', subject: { type: 'user', id: 'u1', roles: ['intern'] }, action: 'write', resource: { type: 'doc' }, effect: 'reject', reason: 'DENY_POLICY', policyIds: ['a.allow', 'b.deny'] },
  { name: 'intern read still permitted', policies: 'denyWins', subject: { type: 'user', id: 'u1', roles: ['intern'] }, action: 'read', resource: { type: 'doc' }, effect: 'permit', reason: 'PERMIT_POLICY', policyIds: ['a.allow'] },
  { name: 'non-intern write permitted', policies: 'denyWins', subject: { type: 'user', id: 'u1', roles: ['staff'] }, action: 'write', resource: { type: 'doc' }, effect: 'permit', reason: 'PERMIT_POLICY', policyIds: ['a.allow'] },
  { name: 'document read for user', policies: 'scoped', subject: { type: 'user', id: 'u1' }, action: 'read', resource: { type: 'document' }, effect: 'permit', reason: 'PERMIT_POLICY', policyIds: ['doc.read'] },
  { name: 'document read for agent type', policies: 'scoped', subject: { type: 'agent', id: 'a1' }, action: 'read', resource: { type: 'document' }, effect: 'reject', reason: 'NO_MATCHING_POLICY', policyIds: [] },
  { name: 'owner deletes document', policies: 'scoped', subject: { type: 'user', id: 'u1', roles: ['owner'] }, action: 'delete', resource: { type: 'document' }, effect: 'reject', reason: 'NO_MATCHING_POLICY', policyIds: [] },
  { name: 'non-owner delete denied', policies: 'scoped', subject: { type: 'user', id: 'u1' }, action: 'delete', resource: { type: 'document' }, effect: 'reject', reason: 'DENY_POLICY', policyIds: ['doc.delete'] },
  { name: 'admin writes config', policies: 'scoped', subject: { type: 'user', id: 'u1', roles: ['admin'] }, action: 'write', resource: { type: 'config' }, effect: 'permit', reason: 'PERMIT_POLICY', policyIds: ['cfg.write'] },
  { name: 'wildcard read permits any resource', policies: 'wildcard', subject: { type: 'user', id: 'u1' }, action: 'read', resource: { type: 'anything' }, effect: 'permit', reason: 'PERMIT_POLICY', policyIds: ['all.read'] },
  { name: 'wildcard action covers every verb', policies: 'wildcard', subject: { type: 'user', id: 'u1' }, action: 'write', resource: { type: 'anything' }, effect: 'permit', reason: 'PERMIT_POLICY', policyIds: ['all.read'] },
  { name: 'agent executes sandbox', policies: 'agent', subject: { type: 'agent', id: 'a1' }, action: 'execute', resource: { type: 'sandbox' }, effect: 'permit', reason: 'PERMIT_POLICY', policyIds: ['agent.run'] },
  { name: 'agent execute prod denied', policies: 'agent', subject: { type: 'agent', id: 'a1' }, action: 'execute', resource: { type: 'production' }, effect: 'reject', reason: 'DENY_POLICY', policyIds: ['agent.deny-prod', 'agent.run'] },
  { name: 'user cannot execute', policies: 'agent', subject: { type: 'user', id: 'u1' }, action: 'execute', resource: { type: 'sandbox' }, effect: 'reject', reason: 'NO_MATCHING_POLICY', policyIds: [] },
];

for (const c of PDP_CASES) {
  test(`pdp story: ${c.name}`, () => {
    const pdp = createGrantPdp({ policies: [...POLICY_SETS[c.policies]!] });
    const decision = pdp.authorize({ subject: c.subject, action: c.action, resource: c.resource });
    assert.equal(decision.effect, c.effect);
    assert.equal(decision.reason, c.reason);
    assert.deepEqual([...decision.policyIds], [...c.policyIds]);
    assert.equal(typeof decision.evaluationId, 'string');
    assert.equal(decision.action, c.action);
  });
}

for (const c of PDP_CASES) {
  test(`pdp story: ${c.name} is order independent`, () => {
    const forward = createGrantPdp({ policies: [...POLICY_SETS[c.policies]!] });
    const reversed = createGrantPdp({ policies: [...POLICY_SETS[c.policies]!].reverse() });
    const a = forward.authorize({ subject: c.subject, action: c.action, resource: c.resource });
    const b = reversed.authorize({ subject: c.subject, action: c.action, resource: c.resource });
    assert.equal(a.effect, b.effect);
    assert.equal(a.reason, b.reason);
    assert.equal(a.policiesDigest, forward.policiesDigest);
    assert.equal(b.policiesDigest, forward.policiesDigest);
    assert.equal(a.evaluationId, b.evaluationId);
  });
}

test('pdp story: evaluation id changes with the decision inputs but not with policy order', () => {
  const pdp = createGrantPdp({ policies: [...POLICY_SETS.scoped!] });
  const base = { subject: { type: 'user', id: 'u1' }, action: 'read', resource: { type: 'document' } };
  const first = pdp.authorize(base);
  assert.equal(pdp.authorize({ ...base, context: { at: 'now' } }).evaluationId !== first.evaluationId, true);
  assert.equal(pdp.authorize({ ...base, action: 'write' }).evaluationId !== first.evaluationId, true);
  assert.equal(pdp.authorize({ ...base, resource: { type: 'config' } }).evaluationId !== first.evaluationId, true);
  assert.equal(pdp.authorize({ ...base, subject: { type: 'user', id: 'u2' } }).evaluationId !== first.evaluationId, true);
  assert.equal(pdp.authorize(base).evaluationId, first.evaluationId);
});

test('pdp story: tenant scope and actingFor project into the decision', () => {
  const pdp = createGrantPdp({ policies: [...POLICY_SETS.basic!] });
  const tenant = pdp.authorize({
    subject: { type: 'user', id: 'u1', roles: ['editor'], attrs: { tenant: 'acme' } },
    action: 'write', resource: { type: 'doc' },
  });
  assert.equal(tenant.actorScope, 'tenant:acme');
  const personal = pdp.authorize({ subject: { type: 'user', id: 'u1', roles: ['editor'], attrs: {} }, action: 'write', resource: { type: 'doc' } });
  assert.equal(personal.actorScope, 'subject:u1');
  const acting = pdp.authorize({
    subject: { type: 'user', id: 'u1', actingFor: ['b', 'a'], roles: ['editor'] },
    action: 'write', resource: { type: 'doc' },
  });
  const swapped = pdp.authorize({
    subject: { type: 'user', id: 'u1', actingFor: ['a', 'b'], roles: ['editor'] },
    action: 'write', resource: { type: 'doc' },
  });
  assert.equal(acting.evaluationId, swapped.evaluationId);
});

test('pdp story: malformed policies and requests are refused with named codes', () => {
  assert.throws(() => createGrantPdp({ policies: 'nope' as never }), (e: unknown) => codeOf(e) === HOST_ERRORS.PDP_POLICY);
  assert.throws(() => createGrantPdp({ policies: [{ id: '', effect: 'permit', action: { names: ['read'] } }] }),
    (e: unknown) => codeOf(e) === HOST_ERRORS.PDP_POLICY);
  assert.throws(() => createGrantPdp({ policies: [{ id: 'p', effect: 'allow', action: { names: ['read'] } }] }),
    (e: unknown) => codeOf(e) === HOST_ERRORS.PDP_POLICY);
  assert.throws(() => createGrantPdp({ policies: [{ id: 'p', effect: 'permit', action: { names: [] } }] }),
    (e: unknown) => codeOf(e) === HOST_ERRORS.PDP_POLICY);
  assert.throws(() => createGrantPdp({ policies: [
    { id: 'p', effect: 'permit', action: { names: ['read'] } },
    { id: 'p', effect: 'permit', action: { names: ['write'] } },
  ] }), (e: unknown) => codeOf(e) === HOST_ERRORS.PDP_POLICY);
  assert.throws(() => createGrantPdp({ policies: [{ id: 'p', effect: 'permit', action: { names: ['read'] }, extra: 1 }] }),
    (e: unknown) => codeOf(e) === HOST_ERRORS.PDP_POLICY);
  const pdp = createGrantPdp({ policies: [...POLICY_SETS.basic!] });
  assert.throws(() => pdp.authorize(null), (e: unknown) => codeOf(e) === HOST_ERRORS.INPUT);
  assert.throws(() => pdp.authorize({ subject: { type: 'user', id: 'u' }, action: '', resource: { type: 'doc' } }),
    (e: unknown) => codeOf(e) === HOST_ERRORS.INPUT);
  assert.throws(() => pdp.authorize({ subject: { type: 'user', id: 'u' }, action: 'read', resource: {} }),
    (e: unknown) => codeOf(e) === HOST_ERRORS.INPUT);
  assert.throws(() => pdp.authorize({ subject: { type: '', id: 'u' }, action: 'read', resource: { type: 'doc' } }),
    (e: unknown) => codeOf(e) === HOST_ERRORS.INPUT);
  assert.throws(() => pdp.authorize({ subject: { type: 'user', id: 'u', roles: [''] }, action: 'read', resource: { type: 'doc' } }),
    (e: unknown) => codeOf(e) === HOST_ERRORS.INPUT);
  assert.throws(() => pdp.authorize({ subject: { type: 'user', id: 'u' }, action: 'read', resource: { type: 'doc', id: 5 } }),
    (e: unknown) => codeOf(e) === HOST_ERRORS.INPUT);
  assert.throws(() => pdp.authorize({ subject: { type: 'user', id: 'u' }, action: 'read', resource: { type: 'doc' }, context: 5 }),
    (e: unknown) => codeOf(e) === HOST_ERRORS.INPUT);
});

// ── 4. Arazzo expression resolution matrix ───────────────────────────────

const arazzoContext = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  statusCode: 200,
  response: {
    headers: { 'Content-Type': 'application/json', 'X-Trace': 'abc-123' },
    body: {
      items: [{ id: 1, name: 'alpha' }, { id: 2, name: 'beta' }],
      token: 'tok-1',
      nested: { deep: { value: 7 } },
      'a/b': 'slash',
      key: null,
    },
  },
  inputs: { user: { name: 'ann', id: 3 }, tags: ['x', 'y'], empty: null },
  steps: { first: { outputs: { id: 's1', total: 10, list: [4, 5] } } },
  workflows: { main: { inputs: { seed: 9 } } },
  outputs: { answer: 42 },
  ...over,
});

const ARAZZO_VALUE_CASES: ReadonlyArray<readonly [string, unknown]> = [
  ['$statusCode', 200],
  ['$response.body', arazzoContext().response && (arazzoContext().response as { body: unknown }).body],
  ['$response.body#/token', 'tok-1'],
  ['$response.body#/items/0/id', 1],
  ['$response.body#/items/1/name', 'beta'],
  ['$response.body#/nested/deep/value', 7],
  ['$response.body#/a~1b', 'slash'],
  ['$response.body#/key', null],
  ['$response.header.Content-Type', 'application/json'],
  ['$response.header.content-type', 'application/json'],
  ['$response.header.x-trace', 'abc-123'],
  ['$response.header.X-TRACE', 'abc-123'],
  ['$inputs.user.name', 'ann'],
  ['$inputs.user.id', 3],
  ['$inputs.tags[0]', 'x'],
  ['$inputs.tags[1]', 'y'],
  ['$inputs.empty', null],
  ['$outputs.answer', 42],
  ['$steps.first.outputs.id', 's1'],
  ['$steps.first.outputs.total', 10],
  ['$steps.first.outputs.list[0]', 4],
  ['$steps.first.outputs.list[1]', 5],
  ['$workflows.main.inputs.seed', 9],
];

for (const [expression, expected] of ARAZZO_VALUE_CASES) {
  test(`arazzo story: expression ${expression} resolves to its documented value`, () => {
    assert.deepEqual(W.evaluateArazzoExpression(expression, arazzoContext() as never), expected);
  });
}

const ARAZZO_ERROR_CASES: readonly string[] = [
  '$response.header.',
  '$response.header.X-Missing',
  '$inputs.user.missing',
  '$inputs.tags[9]',
  '$outputs.missing',
  '$steps.missing.outputs.id',
  '$steps.first.missing',
  '$steps.first',
  '$workflows.missing.inputs.seed',
  '$workflows.main.missing',
  '$unknown',
  '$response.body#token',
  '$response.body#/missing',
  '$response.body#/items/9/id',
  '$response.body#/items/-1/id',
  '$response.body#/a~1b/x',
  '$inputs..name',
];

for (const expression of ARAZZO_ERROR_CASES) {
  test(`arazzo story: expression ${expression} is refused with the expression code`, () => {
    let failed = false;
    try {
      W.evaluateArazzoExpression(expression, arazzoContext() as never);
    } catch (error) {
      failed = true;
      assert.equal(codeOf(error), WORKFLOW_ERRORS.ARAZZO_EXPRESSION);
    }
    assert.equal(failed, true, `${expression} should have thrown`);
  });
}

test('arazzo story: $outputs is refused outside a workflow step', () => {
  const context = arazzoContext();
  delete (context as Record<string, unknown>).outputs;
  throwsCode(() => W.evaluateArazzoExpression('$outputs.answer', context as never), WORKFLOW_ERRORS.ARAZZO_EXPRESSION);
});

test('arazzo story: status codes project through the context', () => {
  for (const code of [200, 201, 204, 400, 404, 500]) {
    assert.equal(W.evaluateArazzoExpression('$statusCode', arazzoContext({ statusCode: code }) as never), code);
  }
});

const CRITERION_CASES: ReadonlyArray<readonly [Record<string, unknown>, boolean]> = [
  [{ type: 'regex', context: '$statusCode', condition: '^2\\d\\d$' }, true],
  [{ type: 'regex', context: '$statusCode', condition: '^4\\d\\d$' }, false],
  [{ type: 'regex', context: '$response.body#/token', condition: '^tok-' }, true],
  [{ type: 'regex', context: '$response.body#/token', condition: '^sk-' }, false],
  [{ type: 'regex', context: '$inputs.user.name', condition: 'an+' }, true],
  [{ type: 'regex', context: '$steps.first.outputs.id', condition: '^s\\d$' }, true],
  [{ type: 'jsonpath', context: '$response.body', condition: '$.token' }, true],
  [{ type: 'jsonpath', context: '$response.body', condition: '$.missing' }, false],
  [{ type: 'jsonpath', context: '$response.body', condition: '$.nested.deep.value' }, true],
  [{ type: 'jsonpath', context: '$response.body', condition: '$.items[0].id' }, true],
  [{ type: 'jsonpath', context: '$response.body', condition: '$.items[?(@.id == 1)]' }, true],
  [{ type: 'jsonpath', context: '$response.body', condition: '$.items[?(@.id == 3)]' }, false],
  [{ type: 'jsonpath', context: '$response.body', condition: '$.items[?(@.id > 1)]' }, true],
  [{ type: 'jsonpath', context: '$response.body', condition: '$.items[?(@.name == "alpha")]' }, true],
  [{ type: 'jsonpath', context: '$response.body', condition: '$.items[*].id' }, true],
];

for (const [criterion, expected] of CRITERION_CASES) {
  test(`arazzo story: ${String(criterion.type)} criterion ${String(criterion.condition)} is ${expected}`, () => {
    assert.equal(W.evaluateArazzoCriterion(criterion as never, arazzoContext() as never), expected);
  });
}

test('arazzo story: xpath criteria are refused as unsupported', () => {
  throwsCode(() => W.evaluateArazzoCriterion({ type: 'xpath', context: '$response.body', condition: '/a' } as never,
    arazzoContext() as never), WORKFLOW_ERRORS.ARAZZO_CRITERION);
});

// ── 5. Memory recall ranking matrix ──────────────────────────────────────

const MEMORY_CORPUS = [
  { id: 'm1', text: 'deploy the billing service to production' },
  { id: 'm2', text: 'billing invoices are generated nightly' },
  { id: 'm3', text: 'production incidents page the on-call engineer' },
  { id: 'm4', text: 'the design system uses tokens for colors' },
  { id: 'm5', text: 'invoice payments retry twice before failing' },
  { id: 'm6', text: 'deploy scripts require an approval gate' },
] as const;

const TOKENIZE_CASES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['Deploy the service', ['deploy', 'servic']],
  ['moves moving moved move', ['mov', 'mov', 'mov', 'mov']],
  ['classes class', ['class', 'class']],
  ['running runs run', ['run', 'run', 'run']],
  ['billing billing billing', ['bil', 'bil', 'bil']],
  ['', []],
  ['the and of to', []],
  ['v2 rollout 2026', ['v2', 'rollout', '2026']],
  ['部署 服务', ['部', '署', '服', '务']],
  ['混合 deploy 部署', ['混', '合', 'deploy', '部', '署']],
];

for (const [text, expected] of TOKENIZE_CASES) {
  test(`memory story: "${text}" tokenizes into its analysed terms`, () => {
    assert.deepEqual([...tokenizeMemoryText(text)], [...expected]);
  });
}

const RANK_CASES: ReadonlyArray<readonly [string, number, readonly string[]]> = [
  ['deploy billing', 3, ['m1', 'm2', 'm6']],
  ['production incident', 3, ['m3', 'm1']],
  ['invoice retry payments', 3, ['m5', 'm2']],
  ['design tokens colors', 2, ['m4']],
  ['approval gate deploy scripts', 2, ['m6', 'm1']],
  ['nonexistentword', 5, []],
  ['', 5, []],
];

for (const [query, limit, expectedIds] of RANK_CASES) {
  test(`memory story: query "${query}" returns [${expectedIds.join(', ')}]`, () => {
    const ranked = rankMemoryEntries(MEMORY_CORPUS, query, limit);
    assert.deepEqual(ranked.map((item) => item.entry.id), [...expectedIds]);
  });
}

test('memory story: empty corpora and non-positive limits return no entries', () => {
  assert.deepEqual(rankMemoryEntries([], 'deploy', 5), []);
  assert.deepEqual(rankMemoryEntries(MEMORY_CORPUS, 'deploy', 0), []);
  assert.deepEqual(rankMemoryEntries([{ id: 'x', text: 'the of and' }], 'deploy', 5), []);
});

test('memory story: equal scores order by ascending id and scores stay positive', () => {
  const corpus = [{ id: 'b', text: 'same words here' }, { id: 'a', text: 'same words here' }];
  const ranked = rankMemoryEntries(corpus, 'same words', 2);
  assert.deepEqual(ranked.map((item) => item.entry.id), ['a', 'b']);
  assert.equal(ranked[0]!.score, ranked[1]!.score);
  assert.equal(ranked[0]!.score > 0, true);
});

test('memory story: similarity ranking keeps only positive cosine matches', () => {
  const query = [1, 0, 0];
  const entries = [
    { id: 'a', text: 'x' },
    { id: 'b', text: 'y' },
    { id: 'c', text: 'z' },
    { id: 'd', text: 'no-vector' },
  ];
  const vectors = new Map<string, readonly number[]>([
    ['a', [1, 0, 0]], ['b', [0, 1, 0]], ['c', [0.6, 0.8, 0]],
  ]);
  const ranked = rankMemoryEntriesBySimilarity(entries, vectors, query, 3);
  assert.deepEqual(ranked.map((item) => item.entry.id), ['a', 'c']);
  assert.equal(ranked[0]!.score, 1);
});

// ── 6. Wire observability query normalisation ────────────────────────────

const QUERY_VALID_CASES: ReadonlyArray<readonly [Record<string, string>, Record<string, unknown>]> = [
  [{}, { cursor: null, limit: OBSERVABILITY_PAGE_LIMIT_DEFAULT, decision: null, method: null, host: null, status: null, format: null }],
  [{ cursor: '0' }, { cursor: 0, limit: OBSERVABILITY_PAGE_LIMIT_DEFAULT, decision: null, method: null, host: null, status: null, format: null }],
  [{ cursor: '17', limit: '5' }, { cursor: 17, limit: 5, decision: null, method: null, host: null, status: null, format: null }],
  [{ limit: String(OBSERVABILITY_PAGE_LIMIT_MAX) }, { cursor: null, limit: OBSERVABILITY_PAGE_LIMIT_MAX, decision: null, method: null, host: null, status: null, format: null }],
  [{ decision: 'allow' }, { cursor: null, limit: OBSERVABILITY_PAGE_LIMIT_DEFAULT, decision: 'allow', method: null, host: null, status: null, format: null }],
  [{ decision: 'deny' }, { cursor: null, limit: OBSERVABILITY_PAGE_LIMIT_DEFAULT, decision: 'deny', method: null, host: null, status: null, format: null }],
  [{ method: 'GET' }, { cursor: null, limit: OBSERVABILITY_PAGE_LIMIT_DEFAULT, decision: null, method: 'GET', host: null, status: null, format: null }],
  [{ method: 'POST' }, { cursor: null, limit: OBSERVABILITY_PAGE_LIMIT_DEFAULT, decision: null, method: 'POST', host: null, status: null, format: null }],
  [{ host: 'api.example.com' }, { cursor: null, limit: OBSERVABILITY_PAGE_LIMIT_DEFAULT, decision: null, method: null, host: 'api.example.com', status: null, format: null }],
  [{ host: '[::1]' }, { cursor: null, limit: OBSERVABILITY_PAGE_LIMIT_DEFAULT, decision: null, method: null, host: '[::1]', status: null, format: null }],
  [{ status: '200' }, { cursor: null, limit: OBSERVABILITY_PAGE_LIMIT_DEFAULT, decision: null, method: null, host: null, status: 200, format: null }],
  [{ status: '503' }, { cursor: null, limit: OBSERVABILITY_PAGE_LIMIT_DEFAULT, decision: null, method: null, host: null, status: 503, format: null }],
  [{ format: 'csv' }, { cursor: null, limit: OBSERVABILITY_PAGE_LIMIT_DEFAULT, decision: null, method: null, host: null, status: null, format: 'csv' }],
  [{ format: 'ndjson' }, { cursor: null, limit: OBSERVABILITY_PAGE_LIMIT_DEFAULT, decision: null, method: null, host: null, status: null, format: 'ndjson' }],
  [{ decision: 'allow', method: 'GET', host: 'api.example.com', status: '201', limit: '25', cursor: '3' },
    { cursor: 3, limit: 25, decision: 'allow', method: 'GET', host: 'api.example.com', status: 201, format: null }],
];

for (const [input, expected] of QUERY_VALID_CASES) {
  test(`observability story: query ${JSON.stringify(input)} normalises to the closed port shape`, () => {
    assert.deepEqual(normalizeObservabilityQuery(input), expected);
  });
}

const QUERY_INVALID_CASES: readonly unknown[] = [
  null, undefined, 'cursor=1', [], 5,
  { cursor: '1', format: 'csv' },
  { limit: '10', format: 'json' },
  { format: 'jsonl' },
  { unknown: 'x' },
  { cursor: '-1' },
  { cursor: '01' },
  { cursor: '1.5' },
  { cursor: 1 },
  { limit: '0' },
  { limit: '-4' },
  { limit: '01' },
  { limit: String(OBSERVABILITY_PAGE_LIMIT_MAX + 1) },
  { decision: 'maybe' },
  { method: 'get' },
  { method: 'G' },
  { method: 'GETPOSTPUTX' },
  { host: '-bad.example' },
  { host: 'bad example' },
  { host: '' },
  { status: '99' },
  { status: '600' },
  { status: '2000' },
  { status: 'abc' },
];

for (const input of QUERY_INVALID_CASES) {
  test(`observability story: query ${JSON.stringify(input)} is refused`, () => {
    assert.equal(normalizeObservabilityQuery(input), null);
  });
}

// ── 7. Policy decision property matrix ───────────────────────────────────

const MATRIX_SUBJECTS: ReadonlyArray<Record<string, unknown>> = [
  { type: 'user', id: 'u1' },
  { type: 'user', id: 'u1', roles: ['editor'] },
  { type: 'user', id: 'u1', roles: ['admin', 'owner'] },
  { type: 'user', id: 'u1', roles: ['intern'] },
  { type: 'agent', id: 'a1' },
];
const MATRIX_ACTIONS = ['read', 'write', 'delete'];
const MATRIX_RESOURCES = [{ type: 'document' }, { type: 'config' }, { type: 'production' }];

for (const [setName, policies] of Object.entries(POLICY_SETS)) {
  for (const [index, subject] of MATRIX_SUBJECTS.entries()) {
    for (const action of MATRIX_ACTIONS) {
      test(`pdp matrix: ${setName} / subject#${index} / ${action} keeps the decision contract`, () => {
        const pdp = createGrantPdp({ policies: [...policies] });
        const reversed = createGrantPdp({ policies: [...policies].reverse() });
        for (const resource of MATRIX_RESOURCES) {
          const decision = pdp.authorize({ subject, action, resource });
          assert.equal(['permit', 'reject'].includes(decision.effect), true);
          if (decision.effect === 'permit') assert.equal(decision.reason, 'PERMIT_POLICY');
          else assert.equal(decision.reason, decision.policyIds.length > 0 ? 'DENY_POLICY' : 'NO_MATCHING_POLICY');
          for (const id of decision.policyIds) {
            assert.equal(policies.some((policy) => policy.id === id), true);
          }
          const mirror = reversed.authorize({ subject, action, resource });
          assert.equal(mirror.effect, decision.effect);
          assert.equal(mirror.reason, decision.reason);
          assert.equal(mirror.evaluationId, decision.evaluationId);
          assert.equal(decision.actorScope, `subject:${String(subject.id)}`);
        }
      });
    }
  }
}

// ── 8. Arazzo pointer, header and nested-path matrix ─────────────────────

const BIG_BODY = {
  a: { b: { c: [1, 2, 3] } },
  list: [{ k: 'x' }, { k: 'y' }],
  'we/ird': 5,
  'til~de': 6,
  n: 0,
  f: false,
  e: '',
  nested: { arr: [{ name: 'first' }, { name: 'second' }] },
};

const bigContext = (): Record<string, unknown> => ({
  ...arazzoContext(),
  response: {
    headers: { 'Content-Type': 'application/json', 'X-Trace': 'abc-123', 'Retry-After': '30' },
    body: BIG_BODY,
  },
});

const POINTER_CASES: ReadonlyArray<readonly [string, unknown]> = [
  ['/a/b/c/0', 1],
  ['/a/b/c/2', 3],
  ['/list/1/k', 'y'],
  ['/we~1ird', 5],
  ['/til~0de', 6],
  ['/n', 0],
  ['/f', false],
  ['/e', ''],
  ['/nested/arr/0/name', 'first'],
  ['/nested/arr/1/name', 'second'],
];

for (const [pointer, expected] of POINTER_CASES) {
  test(`arazzo pointer story: #${pointer} resolves inside the response body`, () => {
    assert.deepEqual(W.evaluateArazzoExpression(`$response.body#${pointer}`, bigContext() as never), expected);
  });
}

for (const header of ['Content-Type', 'content-type', 'CONTENT-TYPE']) {
  test(`arazzo story: header lookup is case-insensitive for ${header}`, () => {
    assert.equal(W.evaluateArazzoExpression(`$response.header.${header}`, bigContext() as never), 'application/json');
  });
}

for (const [expression, expected] of [
  ['$steps.first.outputs.list[1]', 5],
  ['$inputs.user.id', 3],
  ['$inputs.tags[1]', 'y'],
  ['$workflows.main.inputs.seed', 9],
] as ReadonlyArray<readonly [string, unknown]>) {
  test(`arazzo story: nested path ${expression} resolves on the big context`, () => {
    assert.deepEqual(W.evaluateArazzoExpression(expression, bigContext() as never), expected);
  });
}

const EXTRA_CRITERION_CASES: ReadonlyArray<readonly [Record<string, unknown>, boolean]> = [
  [{ type: 'regex', context: '$response.header.Content-Type', condition: '^application/' }, true],
  [{ type: 'regex', context: '$response.body#/list/0/k', condition: '^x$' }, true],
  [{ type: 'regex', context: '$response.body#/list/0/k', condition: '^y$' }, false],
  [{ type: 'regex', context: '$inputs.tags[0]', condition: 'x' }, true],
  [{ type: 'jsonpath', context: '$response.body', condition: '$.a.b.c[0]' }, true],
  [{ type: 'jsonpath', context: '$response.body', condition: '$.a.b.c[5]' }, false],
  [{ type: 'jsonpath', context: '$response.body', condition: '$.nested.arr[?(@.name == "second")]' }, true],
  [{ type: 'jsonpath', context: '$response.body', condition: '$.nested.arr[?(@.name == "third")]' }, false],
  [{ type: 'jsonpath', context: '$response.body', condition: '$.list[*].k' }, true],
  [{ type: 'jsonpath', context: '$response.body', condition: '$.n' }, true],
];

for (const [criterion, expected] of EXTRA_CRITERION_CASES) {
  test(`arazzo criterion story: ${String(criterion.type)} ${String(criterion.condition)} is ${expected}`, () => {
    assert.equal(W.evaluateArazzoCriterion(criterion as never, bigContext() as never), expected);
  });
}

// ── 9. Memory ranking properties across probes ───────────────────────────

const PROBE_QUERIES = [
  'deploy', 'billing invoice', 'production on-call', 'design tokens', 'retry payments',
  'approval', 'deploy billing', 'invoice', 'colors', 'drift',
];

for (const query of PROBE_QUERIES) {
  for (const limit of [1, 3]) {
    test(`memory matrix: "${query}" limit ${limit} returns a sorted positive subset`, () => {
      const ranked = rankMemoryEntries(MEMORY_CORPUS, query, limit);
      assert.equal(ranked.length <= limit, true);
      for (let index = 1; index < ranked.length; index += 1) {
        assert.equal(ranked[index - 1]!.score >= ranked[index]!.score, true);
      }
      for (const item of ranked) assert.equal(item.score > 0, true);
      assert.equal(new Set(ranked.map((item) => item.entry.id)).size, ranked.length);
    });
  }
}

const TOKENIZE_EXTRA: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['Database databases', ['databas', 'databas']],
  ['boxed boxes boxing', ['box', 'box', 'box']],
  ['running', ['run']],
  ['classes', ['class']],
  ['quickly', ['quick']],
  ['test tests testing tested', ['test', 'test', 'test', 'test']],
  ['User2 DATA', ['user2', 'data']],
  ['foo-bar_baz', ['foo', 'bar', 'baz']],
  ['a an the', []],
  ['moving moved moves', ['mov', 'mov', 'mov']],
];

for (const [text, expected] of TOKENIZE_EXTRA) {
  test(`memory story: extra tokenization "${text}"`, () => {
    assert.deepEqual([...tokenizeMemoryText(text)], [...expected]);
  });
}

// ── 10. Audit redaction edges ────────────────────────────────────────────

for (const [key, expected] of [
  ['Token', '[REDACTED]'],
  ['SECRET', '[REDACTED]'],
  ['Refresh-Token', '[REDACTED]'],
  ['Proxy-Authorization', '[REDACTED]'],
  ['Api-Key', '[REDACTED]'],
] as ReadonlyArray<readonly [string, string]>) {
  test(`audit edge story: key ${key} redacts`, () => {
    const redacted = redactAuditValue({ [key]: 'v' }) as Record<string, unknown>;
    assert.equal(redacted[key], expected);
  });
}

test('audit edge story: redaction keeps the exact max length and truncates one past it', () => {
  assert.equal(redactAuditValue('abcdefgh', 8), 'abcdefgh');
  assert.equal(redactAuditValue('abcdefghi', 8), 'abcdefgh');
  assert.equal(redactAuditValue('😀😀', 8), '😀😀');
});

test('audit edge story: nested arrays of objects redact deeply and keep scalars', () => {
  const value = { outer: { rows: [{ Authorization: 'Bearer z', count: 2, ok: true, none: null }] } };
  assert.deepEqual(redactAuditValue(value), {
    outer: { rows: [{ Authorization: '[REDACTED]', count: 2, ok: true, none: null }] },
  });
});

test('audit edge story: an audit append redacts secrets inside nested data', () => {
  const audit = createWorkflowAudit();
  const entry = audit.append({
    type: 'workflow.step.completed',
    runId: 'run-r',
    data: { stepId: 'call', response: { headers: { authorization: 'Bearer s' }, body: { token: 't' } } },
  });
  assert.deepEqual(entry.data, {
    stepId: 'call',
    response: { headers: { authorization: '[REDACTED]' }, body: { token: '[REDACTED]' } },
  });
});

// ── 11. Additional CRON schedule matrix ──────────────────────────────────

const CRON_EXTRA_NEXT: ReadonlyArray<readonly [string, string, string]> = [
  ['0 0 2 * *', '2026-01-01T05:00:00Z', '2026-01-02T00:00:00Z'],
  ['0 0 * * 2', '2026-01-01T00:00:00Z', '2026-01-06T00:00:00Z'],
  ['0 0 * * 3', '2026-01-01T00:00:00Z', '2026-01-07T00:00:00Z'],
  ['45 23 * * *', '2026-01-01T23:45:00Z', '2026-01-02T23:45:00Z'],
  ['45 23 * * *', '2026-01-01T23:44:59Z', '2026-01-01T23:45:00Z'],
  ['0 0 10 * *', '2026-01-01T00:00:00Z', '2026-01-10T00:00:00Z'],
  ['12 0 * * *', '2026-01-01T00:12:00Z', '2026-01-02T00:12:00Z'],
  ['*/45 * * * *', '2026-01-01T00:10:00Z', '2026-01-01T00:45:00Z'],
  ['*/45 * * * *', '2026-01-01T00:45:00Z', '2026-01-01T01:00:00Z'],
  ['5-59/10 * * * *', '2026-01-01T00:05:00Z', '2026-01-01T00:15:00Z'],
  ['5-59/10 * * * *', '2026-01-01T00:55:00Z', '2026-01-01T01:05:00Z'],
  ['0 0 * * 4', '2026-01-01T00:00:00Z', '2026-01-08T00:00:00Z'],
  ['0 0 5 * *', '2026-01-05T00:00:00Z', '2026-02-05T00:00:00Z'],
  ['0 0 31 * *', '2026-01-31T00:00:00Z', '2026-03-31T00:00:00Z'],
  ['0 0 30 * *', '2026-01-30T00:00:00Z', '2026-03-30T00:00:00Z'],
  ['30 12 * * *', '2026-06-01T12:30:00Z', '2026-06-02T12:30:00Z'],
  ['30 12 * * *', '2026-06-01T12:29:59Z', '2026-06-01T12:30:00Z'],
  ['0 0 * * 5', '2026-01-07T00:00:00Z', '2026-01-09T00:00:00Z'],
  ['0 0 * * 5', '2026-01-09T00:00:00Z', '2026-01-16T00:00:00Z'],
  ['0 0 1 * *', '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z'],
];

for (const [expression, fromIso, nextIso] of CRON_EXTRA_NEXT) {
  test(`schedule matrix: "${expression}" from ${fromIso} fires at ${nextIso}`, () => {
    assert.equal(iso(nextCronTime(expression, new Date(fromIso))), nextIso);
  });
}

const CRON_EXTRA_VALID = [
  '0 0 1 1 0', '59 23 31 12 7', '0-0 0-0 1-1 1-1 0-0', '*/59 * * * *',
  '1-59/1 * * * *', '0 0 * * 00', '0 0 * * 007',
];
for (const expression of CRON_EXTRA_VALID) {
  test(`schedule matrix: "${expression}" is a valid CRON`, () => {
    assert.equal(isValidCronExpression(expression), true);
  });
}

const CRON_EXTRA_INVALID = [
  '* * * * 3-2', '5-5-5 * * * *', '*/5x * * * *', 'x/5 * * * *', '1-2/x * * * *',
  '--1 * * * *', '+1 * * * *', '* * * * *1', '1 ,2 * * *', '100 * * * *',
  '* 100 * * *', '0 0 1 13 *', ' 0 0 * * * *', '0 0 * * * *',
];
for (const expression of CRON_EXTRA_INVALID) {
  test(`schedule matrix: "${expression}" is refused as a CRON`, () => {
    assert.equal(isValidCronExpression(expression), false);
  });
}

test('schedule matrix: surrounding spaces are ignored by the parser', () => {
  assert.equal(isValidCronExpression('0 0 * * * '), true);
  assert.equal(isValidCronExpression(' 0 0 * * *'), true);
});

// ── 12. Observability query edge matrix ──────────────────────────────────

test('observability edge story: host shapes normalise or are refused', () => {
  for (const host of ['localhost', '127.0.0.1', 'api-1.example.com', 'a', 'a.b', 'a_b', 'api..example.com']) {
    assert.equal(normalizeObservabilityQuery({ host })?.host, host);
  }
  for (const host of ['-bad.example', 'bad.example-', 'bad example']) {
    assert.equal(normalizeObservabilityQuery({ host }), null);
  }
});

test('observability edge story: decision and method vocabularies are closed', () => {
  for (const decision of ['allow', 'deny']) {
    assert.equal(normalizeObservabilityQuery({ decision })?.decision, decision);
  }
  for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']) {
    assert.equal(normalizeObservabilityQuery({ method })?.method, method);
  }
  for (const method of ['', 'G', 'GET ', ' get', 'GETPOSTPUTX1']) {
    assert.equal(normalizeObservabilityQuery({ method }), null);
  }
});

test('observability edge story: limit defaults and maximum boundary', () => {
  assert.equal(normalizeObservabilityQuery({})?.limit, OBSERVABILITY_PAGE_LIMIT_DEFAULT);
  assert.equal(normalizeObservabilityQuery({ limit: '1' })?.limit, 1);
  assert.equal(normalizeObservabilityQuery({ limit: String(OBSERVABILITY_PAGE_LIMIT_MAX) })?.limit,
    OBSERVABILITY_PAGE_LIMIT_MAX);
  assert.equal(normalizeObservabilityQuery({ limit: String(OBSERVABILITY_PAGE_LIMIT_MAX + 1) }), null);
});

test('observability edge story: export format refuses pagination fields', () => {
  assert.deepEqual(normalizeObservabilityQuery({ format: 'csv' })?.format, 'csv');
  assert.equal(normalizeObservabilityQuery({ format: 'csv', cursor: '1' }), null);
  assert.equal(normalizeObservabilityQuery({ format: 'csv', limit: '1' }), null);
  assert.equal(normalizeObservabilityQuery({ format: 'ndjson', cursor: '0' }), null);
});
