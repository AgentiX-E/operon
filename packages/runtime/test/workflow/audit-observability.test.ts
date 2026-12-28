import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createWorkflowAudit, exportWorkflowAudit, importWorkflowAudit, redactAuditValue,
  AUDIT_DEFAULTS, AUDIT_REDACTED, AUDIT_SCHEMA, AUDIT_SENSITIVE_KEYS,
  WORKFLOW_ERRORS, WorkflowError,
} from '../../dist/workflow/index.js';

const isCode = (code: string) => (error: unknown): boolean =>
  error instanceof WorkflowError && error.code === code;

function auditEvent(type: string, runId: string, data?: Record<string, unknown>) {
  return data === undefined ? { type, runId } : { type, runId, data };
}

test('audit options validate closed integer ranges and defaults', () => {
  assert.equal(AUDIT_SCHEMA, 'operon.workflow.audit/v1');
  assert.deepEqual({ ...AUDIT_DEFAULTS }, { maxEntries: 4096, maxStringChars: 256 });
  assert.equal(AUDIT_REDACTED, '[REDACTED]');
  assert.ok(AUDIT_SENSITIVE_KEYS.includes('authorization'));
  const audit = createWorkflowAudit();
  assert.deepEqual(audit.head(), { seq: 0, digest: 'GENESIS' });
  assert.deepEqual(audit.all(), []);
  assert.deepEqual(audit.verify(), { ok: true, seq: 0 });
  assert.deepEqual(audit.trace('run-1'), {
    runId: 'run-1', status: 'unknown', startedSeq: null, endedSeq: null, spans: [], retries: 0,
  });
  assert.equal(createWorkflowAudit({ maxEntries: 1, maxStringChars: 16 }).head().seq, 0);
  for (const options of [
    { maxEntries: 0 }, { maxEntries: 100001 }, { maxEntries: 1.5 }, { maxEntries: '4' },
    { maxStringChars: 15 }, { maxStringChars: 4097 }, { maxStringChars: 20.5 },
  ]) {
    assert.throws(() => createWorkflowAudit(options as never), isCode(WORKFLOW_ERRORS.AUDIT_INVALID));
  }
});

test('redaction caps strings, strips controls, hides sensitive keys and stops at depth', () => {
  assert.equal(redactAuditValue('hello'), 'hello');
  assert.equal(redactAuditValue('a\u0000b\u001fc'), 'a b c');
  assert.equal(redactAuditValue('x'.repeat(40), 16), 'x'.repeat(16));
  assert.equal(redactAuditValue(null), null);
  assert.equal(redactAuditValue(7), 7);
  assert.equal(redactAuditValue(true), true);
  assert.equal(redactAuditValue(() => 1), '() => 1');
  assert.deepEqual(redactAuditValue(['ok', 3, null]), ['ok', 3, null]);
  assert.deepEqual(redactAuditValue({
    Authorization: 'Bearer secret',
    'X-API-Key': 'k',
    nested: { controller_secret: 'kept', apiKey: 'kept-too', deep: { token: 't' } },
    list: [1, 2],
  }), {
    Authorization: '[REDACTED]',
    'X-API-Key': '[REDACTED]',
    nested: { controller_secret: 'kept', apiKey: 'kept-too', deep: { token: '[REDACTED]' } },
    list: [1, 2],
  });
  // A key is sensitive case-insensitively on its exact lower-cased spelling.
  assert.deepEqual(redactAuditValue({ 'X-Api-Key': 'v', authorization: 'v' }), {
    'X-Api-Key': '[REDACTED]', authorization: '[REDACTED]',
  });
  // Depth zero stops recursion instead of blowing the stack.
  let nested: unknown = 'leaf';
  for (let i = 0; i < 10; i += 1) nested = [nested];
  const redacted = redactAuditValue(nested);
  assert.ok(JSON.stringify(redacted).includes('[DEPTH]'));
});

test('append validates events, redacts data, chains digests and enforces capacity', () => {
  const audit = createWorkflowAudit({ maxEntries: 3, maxStringChars: 24 });
  for (const bad of [
    null, 'event', 3,
    { type: 'x', runId: 'r', extra: 1 },
    { type: 'Upper', runId: 'r' },
    { type: 'a.b', runId: 'bad run!' },
    { type: 'a.b', runId: 'r', data: 'nope' },
    { type: 'a.b', runId: 'r', data: null },
  ]) {
    assert.throws(() => audit.append(bad as never), isCode(WORKFLOW_ERRORS.AUDIT_INVALID));
  }
  const first = audit.append({
    type: 'custom.event', runId: 'run:1',
    data: { authorization: 'Bearer sk-1', note: 'a\u0000b'.padEnd(80, 'z') },
  });
  assert.equal(first.seq, 1);
  assert.equal(first.prev, 'GENESIS');
  assert.deepEqual(first.data, { authorization: '[REDACTED]', note: ('a b' + 'z'.repeat(80)).slice(0, 24) });
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.data), true);
  const second = audit.append(auditEvent('custom.event', 'run:1'));
  assert.equal(second.seq, 2);
  assert.equal(second.prev, first.digest);
  assert.deepEqual(second.data, {});
  assert.deepEqual(audit.head(), { seq: 2, digest: second.digest });
  assert.equal(audit.all().length, 2);
  assert.equal(Object.isFrozen(audit.all()), true);
  assert.deepEqual(audit.verify(), { ok: true, seq: 2 });
  assert.throws(() => audit.trace('bad run'), isCode(WORKFLOW_ERRORS.AUDIT_INVALID));
  audit.append(auditEvent('custom.event', 'run:2'));
  assert.throws(() => audit.append(auditEvent('custom.event', 'run:2')), isCode(WORKFLOW_ERRORS.AUDIT_LIMIT));
});

test('trace projects step spans, retries and run outcomes in logical sequence time', () => {
  const audit = createWorkflowAudit();
  audit.append(auditEvent('arazzo.run.started', 'run-1', { workflowId: 'main' }));
  audit.append(auditEvent('custom.note', 'run-1'));
  audit.append(auditEvent('arazzo.step.started', 'run-1', { stepId: 'a' }));
  audit.append(auditEvent('arazzo.step.retry', 'run-1', { stepId: 'a' }));
  audit.append(auditEvent('arazzo.step.started', 'run-1', { stepId: 'a' }));
  audit.append(auditEvent('arazzo.step.completed', 'run-1', { stepId: 'a', statusCode: 200 }));
  // A completion without a matching open span is ignored rather than fabricated.
  audit.append(auditEvent('arazzo.step.completed', 'run-1', { stepId: 'ghost', statusCode: 200 }));
  audit.append(auditEvent('arazzo.step.started', 'run-1', { stepId: 'b' }));
  audit.append(auditEvent('arazzo.step.failed', 'run-1', { stepId: 'b' }));
  audit.append(auditEvent('arazzo.run.failed', 'run-1', { code: 'E' }));
  audit.append(auditEvent('arazzo.step.started', 'run-2', { stepId: 'c' }));
  audit.append(auditEvent('arazzo.step.completed', 'run-2', { stepId: 'c', statusCode: 204 }));
  const trace = audit.trace('run-1');
  assert.equal(trace.status, 'failed');
  assert.equal(trace.startedSeq, 1);
  assert.equal(trace.endedSeq, 10);
  assert.equal(trace.retries, 1);
  assert.equal(trace.spans.length, 3);
  assert.deepEqual({ ...trace.spans[0] }, {
    stepId: 'a', startedSeq: 3, endedSeq: null, status: 'open', statusCode: null,
  });
  assert.deepEqual({ ...trace.spans[1] }, {
    stepId: 'a', startedSeq: 5, endedSeq: 6, status: 'completed', statusCode: 200,
  });
  assert.deepEqual({ ...trace.spans[2] }, {
    stepId: 'b', startedSeq: 8, endedSeq: 9, status: 'failed', statusCode: null,
  });
  assert.equal(Object.isFrozen(trace), true);
  assert.equal(Object.isFrozen(trace.spans), true);
  assert.equal(Object.isFrozen(trace.spans[0]), true);

  const completed = createWorkflowAudit();
  completed.append(auditEvent('arazzo.run.started', 'run-9'));
  completed.append(auditEvent('arazzo.run.completed', 'run-9'));
  assert.equal(completed.trace('run-9').status, 'completed');
  assert.equal(completed.trace('run-9').endedSeq, 2);
  // Events without a string step id still fold deterministically.
  const odd = createWorkflowAudit();
  odd.append({ type: 'arazzo.step.started', runId: 'r', data: {} });
  odd.append({ type: 'arazzo.step.completed', runId: 'r', data: {} });
  const oddTrace = odd.trace('r');
  assert.equal(oddTrace.spans.length, 1);
  assert.equal(oddTrace.spans[0]!.stepId, 'undefined');
  assert.equal(oddTrace.spans[0]!.status, 'completed');
  assert.equal(oddTrace.spans[0]!.statusCode, null);
});

test('export and import round-trip and verify reports tampering at the named sequence', () => {
  const audit = createWorkflowAudit({ maxEntries: 2, maxStringChars: 32 });
  audit.append(auditEvent('arazzo.run.started', 'run-1', { workflowId: 'main' }));
  audit.append(auditEvent('arazzo.step.started', 'run-1', { stepId: 's1', attempt: 1 }));
  const exported = exportWorkflowAudit(audit);
  const parsed = JSON.parse(exported) as { schema: string; entries: Array<Record<string, unknown>> };
  assert.equal(parsed.schema, AUDIT_SCHEMA);
  assert.equal(parsed.entries.length, 2);

  const imported = importWorkflowAudit(exported);
  assert.deepEqual(imported.verify(), { ok: true, seq: 2 });
  assert.equal(imported.all().length, 2);
  // Appending continues the chain.
  const third = imported.append(auditEvent('arazzo.run.completed', 'run-1'));
  assert.equal(third.seq, 3);
  assert.equal(third.prev, audit.all()[1]!.digest);
  assert.equal(imported.verify().ok, true);

  // Direct object input (already parsed) is accepted and explicit options apply.
  const fromObject = importWorkflowAudit(parsed, { maxEntries: 10, maxStringChars: 64 });
  assert.equal(fromObject.all().length, 2);

  const mutated = (mutate: (entries: Array<Record<string, unknown>>) => void) => {
    const copy = structuredClone(parsed);
    mutate(copy.entries);
    return importWorkflowAudit(copy).verify();
  };
  assert.deepEqual(mutated((entries) => { entries[1]!.seq = 9; }), { ok: false, seq: 9, reason: 'seq' });
  assert.deepEqual(mutated((entries) => { entries[1]!.prev = 'WRONG'; }), { ok: false, seq: 2, reason: 'prev' });
  const digestBad = mutated((entries) => {
    (entries[0]!.data as Record<string, unknown>).workflowId = 'tampered';
  });
  assert.deepEqual(digestBad, { ok: false, seq: 1, reason: 'digest' });

  assert.throws(() => importWorkflowAudit('{not json'), isCode(WORKFLOW_ERRORS.AUDIT_INVALID));
  for (const bad of [
    null,
    { schema: 'other', entries: [] },
    { schema: AUDIT_SCHEMA, entries: 'nope' },
    { schema: AUDIT_SCHEMA, entries: [null] },
    { schema: AUDIT_SCHEMA, entries: [{ seq: 0, runId: 'r', type: 'a.b', data: {}, prev: 'p', digest: 'd' }] },
    { schema: AUDIT_SCHEMA, entries: [{ seq: 1, runId: 'bad run', type: 'a.b', data: {}, prev: 'p', digest: 'd' }] },
    { schema: AUDIT_SCHEMA, entries: [{ seq: 1, runId: 'r', type: 'Bad', data: {}, prev: 'p', digest: 'd' }] },
    { schema: AUDIT_SCHEMA, entries: [{ seq: 1, runId: 'r', type: 'a.b', data: 'x', prev: 'p', digest: 'd' }] },
    { schema: AUDIT_SCHEMA, entries: [{ seq: 1, runId: 'r', type: 'a.b', data: {}, prev: 1, digest: 'd' }] },
  ]) {
    assert.throws(() => importWorkflowAudit(bad), isCode(WORKFLOW_ERRORS.AUDIT_INVALID));
  }
});
