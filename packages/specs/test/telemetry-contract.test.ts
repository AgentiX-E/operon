import test from 'node:test';
import assert from 'node:assert/strict';
import * as specs from '../dist/index.js';

const TRACE = 'a'.repeat(32);
const SPAN = 'b'.repeat(16);

test('telemetry vocabulary, limits and metric registry are closed and frozen', () => {
  assert.equal(specs.TELEMETRY_CONTRACT, 'operon.telemetry.port/1');
  assert.equal(specs.TELEMETRY_SCHEMA, 'operon.telemetry/1');
  assert.deepEqual([...specs.TELEMETRY_SPAN_KINDS], ['internal', 'server', 'client']);
  assert.deepEqual([...specs.TELEMETRY_LOG_LEVELS], ['debug', 'info', 'warn', 'error']);
  assert.deepEqual({ ...specs.TELEMETRY_LIMITS }, {
    maxAttributes: 16,
    maxAttributeKeyLength: 64,
    maxAttributeValueLength: 64,
    maxTagKeyLength: 32,
    maxTagValueLength: 64,
    maxTags: 16,
    maxSeriesPerMetric: 256,
    maxLogBodyLength: 96,
    maxReasonLength: 160,
  });
  assert.deepEqual({ ...specs.TELEMETRY_ERRORS }, {
    RECORD: 'E_TELEMETRY_RECORD',
    METRIC: 'E_TELEMETRY_METRIC',
    ATTRIBUTE: 'E_TELEMETRY_ATTRIBUTE',
    TAG: 'E_TELEMETRY_TAG',
    TRACEPARENT: 'E_TELEMETRY_TRACEPARENT',
  });
  assert.equal(Object.isFrozen(specs.TELEMETRY_INSTRUMENTS), true);
  assert.equal(specs.TELEMETRY_METRIC_NAMES.length, 17);
  assert.deepEqual([...specs.TELEMETRY_METRIC_NAMES], [
    'gen_ai.client.token.usage', 'gen_ai.client.operation.duration', 'operon.llm.requests',
    'operon.llm.retries', 'operon.llm.rate_limited', 'operon.validation.failures',
    'operon.agent.steps', 'operon.agent.gate.refusals', 'operon.tool.calls', 'operon.tool.duration',
    'operon.sandbox.runs', 'operon.memory.operations', 'operon.learning.operations',
    'operon.skill.refine.rounds', 'operon.workflow.nodes', 'operon.hooks.errors', 'operon.telemetry.dropped',
  ]);
  const tokens = specs.TELEMETRY_INSTRUMENTS['gen_ai.client.token.usage'];
  assert.deepEqual({
    type: tokens?.type, unit: tokens?.unit, attributes: [...(tokens?.attributes ?? [])],
    values: { ...(tokens?.values ?? {}) },
  }, {
    type: 'histogram',
    unit: '{token}',
    attributes: ['gen_ai.provider.name', 'gen_ai.request.model', 'gen_ai.token.type', 'operon.purpose'],
    values: { 'gen_ai.token.type': ['input', 'output'] },
  });
  assert.equal(Object.isFrozen(tokens), true);
  assert.equal(Object.isFrozen(tokens?.attributes), true);
  assert.equal(Object.isFrozen(tokens?.values), true);
  const duration = specs.TELEMETRY_INSTRUMENTS['gen_ai.client.operation.duration'];
  assert.equal(duration?.values, undefined);
  assert.deepEqual([...specs.TELEMETRY_SCOPE_KEYS], ['tenant_tier', 'workload_class']);
  assert.equal((specs.TELEMETRY_FORBIDDEN_METRIC_KEYS as readonly string[]).includes('operon.run_id'), true);
});

test('validateTelemetryAttributes rejects every malformed shape and accepts a valid bag', () => {
  for (const bad of [null, undefined, [], 'attributes', 42]) {
    assert.deepEqual(specs.validateTelemetryAttributes(bad), {
      ok: false, code: 'E_TELEMETRY_ATTRIBUTE', reason: 'not-object',
    });
  }
  const many: Record<string, string> = {};
  for (let index = 0; index < 17; index += 1) many[`k${index}`] = 'v';
  assert.deepEqual(specs.validateTelemetryAttributes(many), {
    ok: false, code: 'E_TELEMETRY_ATTRIBUTE', reason: 'too-many',
  });
  assert.deepEqual(specs.validateTelemetryAttributes({ Bad: 'x' }), {
    ok: false, code: 'E_TELEMETRY_ATTRIBUTE', reason: 'bad-key:Bad',
  });
  assert.equal((specs.validateTelemetryAttributes({ k: '' }) as { reason: string }).reason, 'empty:k');
  assert.equal((specs.validateTelemetryAttributes({ k: 'x'.repeat(65) }) as { reason: string }).reason, 'too-long:k');
  assert.equal((specs.validateTelemetryAttributes({ k: 'a\nb' }) as { reason: string }).reason, 'control-character:k');
  assert.equal((specs.validateTelemetryAttributes({ k: 'sk-abcdefghijkl12' }) as { reason: string }).reason,
    'credential-shaped:k');
  assert.equal((specs.validateTelemetryAttributes({ k: Number.NaN }) as { reason: string }).reason, 'non-finite:k');
  assert.equal((specs.validateTelemetryAttributes({ k: null }) as { reason: string }).reason, 'not-scalar:k');
  const ok = specs.validateTelemetryAttributes({ s: 'text', n: 3, b: true });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual({ ...ok.attributes }, { s: 'text', n: 3, b: true });
    assert.equal(Object.isFrozen(ok.attributes), true);
  }
});

test('validateTelemetryTags enforces the static host tag policy', () => {
  for (const bad of [null, [], 'tags', 7]) {
    assert.deepEqual(specs.validateTelemetryTags(bad), {
      ok: false, code: 'E_TELEMETRY_TAG', reason: 'not-object',
    });
  }
  const many: Record<string, string> = {};
  for (let index = 0; index < 17; index += 1) many[`k${index}`] = 'v';
  assert.deepEqual(specs.validateTelemetryTags(many), {
    ok: false, code: 'E_TELEMETRY_TAG', reason: 'too-many',
  });
  assert.equal((specs.validateTelemetryTags({ Bad: 'x' }) as { reason: string }).reason, 'bad-key:Bad');
  assert.equal((specs.validateTelemetryTags({ ['a'.repeat(33)]: 'x' }) as { reason: string }).reason,
    `bad-key:${'a'.repeat(33)}`);
  assert.equal((specs.validateTelemetryTags({ region: 3 }) as { reason: string }).reason, 'not-string:region');
  assert.equal((specs.validateTelemetryTags({ region: '' }) as { reason: string }).reason, 'length:region');
  assert.equal((specs.validateTelemetryTags({ region: 'x'.repeat(65) }) as { reason: string }).reason, 'length:region');
  assert.equal((specs.validateTelemetryTags({ region: 'a\tb' }) as { reason: string }).reason,
    'control-character:region');
  assert.equal((specs.validateTelemetryTags({ region: 'github_pat_abcdefghijkl1234' }) as { reason: string }).reason,
    'credential-shaped:region');
  const ok = specs.validateTelemetryTags({ region: 'eu-west', tier: 'gold' });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual({ ...ok.tags }, { region: 'eu-west', tier: 'gold' });
    assert.equal(Object.isFrozen(ok.tags), true);
  }
});

test('redactTelemetryAttributes is total and counts every changed entry', () => {
  assert.deepEqual(specs.redactTelemetryAttributes(null), { attributes: {}, redacted: 0 });
  assert.deepEqual(specs.redactTelemetryAttributes(['x']), { attributes: {}, redacted: 0 });
  const result = specs.redactTelemetryAttributes({
    authorization: 'Bearer abc',
    client_secret: 'value',
    api_key: 'value',
    text: 'a\u0000b',
    tokenish: 'sk-abcdefghijkl12',
    long: 'x'.repeat(70),
    clean: 'plain',
    count: 12,
    bad: Number.POSITIVE_INFINITY,
    flag: true,
    nested: null,
  });
  assert.equal(result.redacted, 8);
  assert.equal(Object.isFrozen(result.attributes), true);
  assert.deepEqual({ ...result.attributes }, {
    authorization: '<redacted>',
    client_secret: '<redacted>',
    api_key: '<redacted>',
    text: 'ab',
    tokenish: '<redacted>',
    long: 'x'.repeat(64),
    clean: 'plain',
    count: 12,
    bad: 0,
    flag: true,
    nested: '<redacted>',
  });
});

const VALID_SPAN = {
  kind: 'span', traceId: TRACE, spanId: SPAN, parentSpanId: null,
  name: 'operon.agent.step', spanKind: 'internal',
  startEpochMs: 1_700_000_000_000, durationMs: 12.5, status: 'ok',
};

test('validateTelemetryRecord accepts a canonical span, metric and log', () => {
  assert.deepEqual(specs.validateTelemetryRecord(VALID_SPAN), { ok: true });
  assert.deepEqual(specs.validateTelemetryRecord({
    ...VALID_SPAN, parentSpanId: 'c'.repeat(16), spanKind: 'client', traceStartEpochMs: 1_700_000_000_000,
    status: 'error', errorCode: 'E_AGENT_STEP_FAILED', attributes: { 'operon.step.kind': 'tool' },
  }), { ok: true });
  assert.deepEqual(specs.validateTelemetryRecord({
    kind: 'metric', name: 'operon.llm.requests', type: 'counter', value: 1, unit: '{request}',
    attributes: {
      'operon.purpose': 'chat', 'operon.outcome': 'ok',
      'operon.host.region': 'eu-west', 'operon.scope.tenant_tier': 'gold',
    },
  }), { ok: true });
  assert.deepEqual(specs.validateTelemetryRecord({
    kind: 'metric', name: 'gen_ai.client.operation.duration', type: 'histogram', value: 0.25, unit: 's',
    attributes: { 'gen_ai.provider.name': 'deepseek', 'gen_ai.request.model': 'deepseek-chat', 'operon.purpose': 'chat' },
  }), { ok: true });
  assert.deepEqual(specs.validateTelemetryRecord({
    kind: 'log', epochMs: 1_700_000_000_000, level: 'warn', body: 'validation failed',
    traceId: TRACE, spanId: SPAN, attributes: { 'operon.validation.kind': 'schema' },
  }), { ok: true });
  assert.deepEqual(specs.validateTelemetryRecord({
    kind: 'log', epochMs: 1_700_000_000_000, level: 'info', body: 'hook error',
  }), { ok: true });
});

test('validateTelemetryRecord reports every span rejection reason', () => {
  for (const bad of [null, [], 'x', 1]) {
    assert.deepEqual(specs.validateTelemetryRecord(bad), { ok: false, code: 'E_TELEMETRY_RECORD', reason: 'not-object' });
  }
  assert.deepEqual(specs.validateTelemetryRecord({ kind: 'other' }), {
    ok: false, code: 'E_TELEMETRY_RECORD', reason: 'unknown-kind',
  });
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ ...VALID_SPAN, spanKind: 'weird' }, 'span-kind'],
    [{ ...VALID_SPAN, name: 'AgentStep' }, 'span-name'],
    [{ ...VALID_SPAN, traceId: 'zz' }, 'trace-id'],
    [{ ...VALID_SPAN, traceId: '0'.repeat(32) }, 'trace-id'],
    [{ ...VALID_SPAN, spanId: 'short' }, 'span-id'],
    [{ ...VALID_SPAN, spanId: '0'.repeat(16) }, 'span-id'],
    [{ ...VALID_SPAN, parentSpanId: 'nope' }, 'parent-span-id'],
    [{ ...VALID_SPAN, startEpochMs: -1 }, 'start-epoch'],
    [{ ...VALID_SPAN, startEpochMs: 1.5 }, 'start-epoch'],
    [{ ...VALID_SPAN, durationMs: -1 }, 'duration'],
    [{ ...VALID_SPAN, durationMs: Number.POSITIVE_INFINITY }, 'duration'],
    [{ ...VALID_SPAN, traceStartEpochMs: -2 }, 'trace-start-epoch'],
    [{ ...VALID_SPAN, traceStartEpochMs: 1.25 }, 'trace-start-epoch'],
    [{ ...VALID_SPAN, status: 'maybe' }, 'status'],
    [{ ...VALID_SPAN, status: 'error' }, 'error-code'],
    [{ ...VALID_SPAN, status: 'error', errorCode: 'bad' }, 'error-code'],
    [{ ...VALID_SPAN, status: 'ok', errorCode: 'E_X' }, 'unexpected-error-code'],
    [{ ...VALID_SPAN, attributes: { Bad: 'x' } }, 'attributes:bad-key:Bad'],
  ];
  for (const [record, reason] of cases) {
    assert.deepEqual(specs.validateTelemetryRecord(record), { ok: false, code: 'E_TELEMETRY_RECORD', reason }, reason);
  }
});

test('validateTelemetryRecord reports every metric rejection reason', () => {
  const base = {
    kind: 'metric', name: 'operon.llm.requests', type: 'counter', value: 1, unit: '{request}',
    attributes: { 'operon.purpose': 'chat', 'operon.outcome': 'ok' },
  };
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ ...base, name: 'operon.unknown' }, 'metric-name'],
    [{ ...base, name: 3 }, 'metric-name'],
    [{ ...base, type: 'histogram' }, 'metric-type'],
    [{ ...base, unit: 'ms' }, 'metric-unit'],
    [{ ...base, value: -1 }, 'metric-value'],
    [{ ...base, value: '1' }, 'metric-value'],
    [{ ...base, value: Number.NaN }, 'metric-value'],
    [{ ...base, attributes: null }, 'metric-attributes'],
    [{ ...base, attributes: ['x'] }, 'metric-attributes'],
    [{ ...base, attributes: { 'operon.purpose': 'chat' } }, 'missing-attribute:operon.outcome'],
    [{ ...base, attributes: { 'operon.purpose': 'chat', 'operon.outcome': 'ok', 'operon.reason': '' } }, 'empty:operon.reason'],
    [{ ...base, attributes: { 'operon.purpose': 'chat', 'operon.outcome': 'ok', extras: 'x' } }, 'unregistered:extras'],
    [{ ...base, attributes: { 'operon.purpose': 'chat', 'operon.outcome': 'ok', 'operon.run_id': 'r1' } }, 'high-cardinality:operon.run_id'],
    [{ ...base, attributes: { 'operon.purpose': 'chat', 'operon.outcome': 'ok', 'operon.host.BAD': 'x' } }, 'unregistered:operon.host.BAD'],
    [{ ...base, attributes: { 'operon.purpose': 'chat', 'operon.outcome': 'ok', 'operon.scope.nope': 'x' } }, 'unregistered:operon.scope.nope'],
    [{ ...base, attributes: { 'operon.purpose': 'chat', 'operon.outcome': 'done' } }, 'invalid-value:operon.outcome'],
    [{ ...base, attributes: { 'operon.purpose': 'chat', 'operon.outcome': 1 } }, 'invalid-value:operon.outcome'],
  ];
  for (const [record, reason] of cases) {
    assert.deepEqual(specs.validateTelemetryRecord(record), { ok: false, code: 'E_TELEMETRY_METRIC', reason }, reason);
  }
});

test('validateTelemetryRecord reports every log rejection reason', () => {
  const base = { kind: 'log', epochMs: 1_700_000_000_000, level: 'info', body: 'hook error' };
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ ...base, epochMs: -1 }, 'log-epoch'],
    [{ ...base, epochMs: 1.5 }, 'log-epoch'],
    [{ ...base, level: 'trace' }, 'log-level'],
    [{ ...base, body: '' }, 'log-body'],
    [{ ...base, body: 3 }, 'log-body'],
    [{ ...base, body: 'x'.repeat(97) }, 'log-body-too-long'],
    [{ ...base, body: 'line\nbreak' }, 'log-body-control'],
    [{ ...base, traceId: 'zz' }, 'trace-id'],
    [{ ...base, spanId: SPAN }, 'span-without-trace'],
    [{ ...base, traceId: TRACE, spanId: 'zz' }, 'span-id'],
    [{ ...base, attributes: { Bad: 'x' } }, 'attributes:bad-key:Bad'],
  ];
  for (const [record, reason] of cases) {
    assert.deepEqual(specs.validateTelemetryRecord(record), { ok: false, code: 'E_TELEMETRY_RECORD', reason }, reason);
  }
});

test('pipeline hook vocabulary is closed and veto nodes are a subset', () => {
  assert.equal(specs.PIPELINE_HOOKS_CONTRACT, 'operon.pipeline.hooks/1');
  assert.deepEqual([...specs.PIPELINE_HOOK_MODES], ['observer', 'interceptor']);
  assert.equal(specs.PIPELINE_NODES.length, 33);
  assert.equal(specs.VETO_PIPELINE_NODES.length, 8);
  assert.equal(Object.isFrozen(specs.PIPELINE_NODES), true);
  assert.equal(Object.isFrozen(specs.VETO_PIPELINE_NODES), true);
  for (const veto of specs.VETO_PIPELINE_NODES) {
    assert.equal((specs.PIPELINE_NODES as readonly string[]).includes(veto), true, veto);
    assert.equal(specs.isVetoPipelineNode(veto), true);
  }
  assert.equal(specs.isPipelineNode('agent.step.before'), true);
  assert.equal(specs.isPipelineNode('agent.step.unknown'), false);
  assert.equal(specs.isPipelineNode(3), false);
  assert.equal(specs.isVetoPipelineNode('agent.step.before'), false);
  assert.equal(specs.isVetoPipelineNode(null), false);
  assert.deepEqual({ ...specs.PIPELINE_HOOK_ERRORS }, {
    HOOK_THREW: 'E_HOOK_THREW', HOOK_INPUT: 'E_HOOK_INPUT', HOOK_DENIED: 'E_HOOK_DENIED',
  });
});

test('validatePipelineHookEvent and validatePipelineVerdict enforce the hook contract', () => {
  for (const bad of [null, [], 'event']) {
    assert.deepEqual(specs.validatePipelineHookEvent(bad), {
      ok: false, code: 'E_HOOK_INPUT', reason: 'not-object',
    });
  }
  const base = { node: 'agent.step.before', atEpochMs: 1_700_000_000_000, attributes: { 'operon.step.index': 1 } };
  assert.deepEqual(specs.validatePipelineHookEvent(base), { ok: true });
  assert.deepEqual(specs.validatePipelineHookEvent({
    ...base, node: 'verdict.parsed', runId: 'run-1', traceId: TRACE, spanId: SPAN,
  }), { ok: true });
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ ...base, node: 'nope' }, 'node'],
    [{ ...base, atEpochMs: -1 }, 'at-epoch'],
    [{ ...base, atEpochMs: 2.5 }, 'at-epoch'],
    [{ ...base, runId: 3 }, 'run-id'],
    [{ ...base, runId: '' }, 'run-id'],
    [{ ...base, runId: 'x'.repeat(129) }, 'run-id'],
    [{ ...base, runId: 'a\u0000b' }, 'run-id'],
    [{ ...base, traceId: 'zz' }, 'trace-id'],
    [{ ...base, spanId: 'zz' }, 'span-id'],
    [{ ...base, attributes: null }, 'attributes:not-object'],
  ];
  for (const [event, reason] of cases) {
    assert.deepEqual(specs.validatePipelineHookEvent(event), { ok: false, code: 'E_HOOK_INPUT', reason }, reason);
  }
  const allow = specs.validatePipelineVerdict(undefined);
  assert.equal(allow.ok, true);
  if (allow.ok) {
    assert.deepEqual({ ...allow.verdict }, { allow: true });
    assert.equal(Object.isFrozen(allow.verdict), true);
  }
  for (const bad of [null, [], 'x']) {
    assert.deepEqual(specs.validatePipelineVerdict(bad), { ok: false, code: 'E_HOOK_INPUT', reason: 'not-object' });
  }
  assert.deepEqual(specs.validatePipelineVerdict({ allow: 'yes' }), {
    ok: false, code: 'E_HOOK_INPUT', reason: 'allow',
  });
  assert.deepEqual(specs.validatePipelineVerdict({ allow: false }), {
    ok: false, code: 'E_HOOK_INPUT', reason: 'code',
  });
  assert.deepEqual(specs.validatePipelineVerdict({ allow: false, code: 'BAD' }), {
    ok: false, code: 'E_HOOK_INPUT', reason: 'code',
  });
  assert.deepEqual(specs.validatePipelineVerdict({ allow: false, code: 'E_TOOL_DENIED', reason: 3 }), {
    ok: false, code: 'E_HOOK_INPUT', reason: 'reason',
  });
  assert.deepEqual(specs.validatePipelineVerdict({ allow: false, code: 'E_TOOL_DENIED', reason: 'x'.repeat(161) }), {
    ok: false, code: 'E_HOOK_INPUT', reason: 'reason',
  });
  assert.deepEqual(specs.validatePipelineVerdict({ allow: false, code: 'E_TOOL_DENIED', reason: 'bad\u0000' }), {
    ok: false, code: 'E_HOOK_INPUT', reason: 'reason',
  });
  const refused = specs.validatePipelineVerdict({ allow: false, code: 'E_TOOL_DENIED' });
  assert.equal(refused.ok, true);
  if (refused.ok) {
    assert.deepEqual({ ...refused.verdict }, { allow: false, code: 'E_TOOL_DENIED' });
    assert.equal(Object.isFrozen(refused.verdict), true);
  }
  const explained = specs.validatePipelineVerdict({ allow: false, code: 'E_TOOL_DENIED', reason: 'policy' });
  assert.equal(explained.ok, true);
  if (explained.ok) {
    assert.deepEqual({ ...explained.verdict }, { allow: false, code: 'E_TOOL_DENIED', reason: 'policy' });
    assert.equal(Object.isFrozen(explained.verdict), true);
  }
});

test('learning contract normalizes recall, record and distill inputs', () => {
  assert.equal(specs.LEARNING_PORT_CONTRACT, 'operon.learning.port/1');
  assert.deepEqual([...specs.LEARNING_FEEDBACK_KINDS], ['rating', 'edit', 'outcome', 'clarify', 'abstain', 'preference']);
  assert.deepEqual([...specs.LEARNING_OPERATIONS], ['recall', 'record', 'distill']);
  assert.deepEqual({ ...specs.LEARNING_ERRORS }, {
    QUERY: 'E_LEARNING_QUERY', RECORD: 'E_LEARNING_RECORD', DISTILL: 'E_LEARNING_DISTILL',
  });
  assert.equal(Object.isFrozen(specs.LEARNING_LIMITS), true);

  for (const bad of [null, [], 'q']) {
    assert.deepEqual(specs.normalizeLearningRecallQuery(bad), {
      ok: false, code: 'E_LEARNING_QUERY', reason: 'not-object',
    });
  }
  const query = specs.normalizeLearningRecallQuery({ query: 'how to deploy', taskId: 'task-1', attributes: { a: 'b' } });
  assert.equal(query.ok, true);
  if (query.ok) {
    assert.deepEqual({ ...query.value }, {
      query: 'how to deploy', taskId: 'task-1', limit: 5, attributes: { a: 'b' },
    });
    assert.equal(Object.isFrozen(query.value), true);
  }
  const queryCases: Array<[Record<string, unknown>, string]> = [
    [{ query: 3 }, 'query:empty'],
    [{ query: '   ' }, 'query:empty'],
    [{ query: 'x'.repeat(2001) }, 'query:too-long'],
    [{ query: 'a\nb' }, 'query:control-character'],
    [{ query: 'ok', taskId: 3 }, 'taskId:empty'],
    [{ query: 'ok', taskId: 'x'.repeat(129) }, 'taskId:too-long'],
    [{ query: 'ok', taskId: 'a\u0000' }, 'taskId:control-character'],
    [{ query: 'ok', limit: 0 }, 'limit'],
    [{ query: 'ok', limit: 21 }, 'limit'],
    [{ query: 'ok', limit: 1.5 }, 'limit'],
    [{ query: 'ok', attributes: { Bad: 'x' } }, 'attributes:bad-key:Bad'],
  ];
  for (const [input, reason] of queryCases) {
    assert.deepEqual(specs.normalizeLearningRecallQuery(input), {
      ok: false, code: 'E_LEARNING_QUERY', reason,
    }, reason);
  }
  const limited = specs.normalizeLearningRecallQuery({ query: 'ok', limit: 3 });
  assert.equal(limited.ok, true);
  if (limited.ok) assert.equal(limited.value.limit, 3);

  for (const bad of [null, [], 'r']) {
    assert.deepEqual(specs.normalizeLearningRecordInput(bad), {
      ok: false, code: 'E_LEARNING_RECORD', reason: 'not-object',
    });
  }
  const record = specs.normalizeLearningRecordInput({
    kind: 'edit', taskId: 'task-1', text: 'fixed answer', value: 0.5, attributes: { a: 'b' },
  });
  assert.equal(record.ok, true);
  if (record.ok) {
    assert.deepEqual({ ...record.value }, {
      kind: 'edit', taskId: 'task-1', text: 'fixed answer', value: 0.5, attributes: { a: 'b' },
    });
    assert.equal(Object.isFrozen(record.value), true);
  }
  const minimalRecord = specs.normalizeLearningRecordInput({ kind: 'outcome', taskId: 'task-2' });
  assert.equal(minimalRecord.ok, true);
  const recordCases: Array<[Record<string, unknown>, string]> = [
    [{ kind: 'other', taskId: 't' }, 'kind'],
    [{ kind: 'rating', taskId: '' }, 'taskId:empty'],
    [{ kind: 'rating', taskId: 't', text: '' }, 'text:empty'],
    [{ kind: 'rating', taskId: 't', text: 'x'.repeat(4001) }, 'text:too-long'],
    [{ kind: 'rating', taskId: 't', text: 'a\nb' }, 'text:control-character'],
    [{ kind: 'rating', taskId: 't', value: 'high' }, 'value'],
    [{ kind: 'rating', taskId: 't', value: 1001 }, 'value'],
    [{ kind: 'rating', taskId: 't', value: -1001 }, 'value'],
    [{ kind: 'rating', taskId: 't', value: Number.NaN }, 'value'],
    [{ kind: 'rating', taskId: 't', attributes: [] }, 'attributes:not-object'],
  ];
  for (const [input, reason] of recordCases) {
    assert.deepEqual(specs.normalizeLearningRecordInput(input), {
      ok: false, code: 'E_LEARNING_RECORD', reason,
    }, reason);
  }

  for (const bad of [null, [], 'd']) {
    assert.deepEqual(specs.normalizeLearningDistillInput(bad), {
      ok: false, code: 'E_LEARNING_DISTILL', reason: 'not-object',
    });
  }
  const distill = specs.normalizeLearningDistillInput({
    taskId: 'task-1', examples: ['one', 'two'], attributes: { a: 'b' },
  });
  assert.equal(distill.ok, true);
  if (distill.ok) {
    assert.deepEqual({ ...distill.value }, { taskId: 'task-1', examples: ['one', 'two'], attributes: { a: 'b' } });
    assert.equal(Object.isFrozen(distill.value), true);
    assert.equal(Object.isFrozen(distill.value.examples), true);
  }
  assert.equal(specs.normalizeLearningDistillInput({ taskId: 'task-1' }).ok, true);
  const distillCases: Array<[Record<string, unknown>, string]> = [
    [{ taskId: 3 }, 'taskId:empty'],
    [{ taskId: 't', examples: 'one' }, 'examples'],
    [{ taskId: 't', examples: Array.from({ length: 17 }, () => 'x') }, 'examples'],
    [{ taskId: 't', examples: ['ok', ''] }, 'example:empty'],
    [{ taskId: 't', examples: ['x'.repeat(4001)] }, 'example:too-long'],
    [{ taskId: 't', examples: ['a\nb'] }, 'example:control-character'],
    [{ taskId: 't', attributes: 'bad' }, 'attributes:not-object'],
  ];
  for (const [input, reason] of distillCases) {
    assert.deepEqual(specs.normalizeLearningDistillInput(input), {
      ok: false, code: 'E_LEARNING_DISTILL', reason,
    }, reason);
  }
});
