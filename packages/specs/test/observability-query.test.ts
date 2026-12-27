import test from 'node:test';
import assert from 'node:assert/strict';
import * as specs from '../dist/index.js';

const DEFAULTS = {
  cursor: null,
  limit: 50,
  decision: null,
  method: null,
  host: null,
  status: null,
  format: null,
};

test('observability audit query vocabulary is closed and frozen', () => {
  assert.equal(specs.OBSERVABILITY_PAGE_SCHEMA, 'operon.playground.observability.audit-page/v1');
  assert.equal(specs.OBSERVABILITY_EXPORT_SCHEMA, 'operon.playground.observability.audit-export/v1');
  assert.deepEqual([...specs.OBSERVABILITY_QUERY_KEYS], [
    'cursor', 'limit', 'decision', 'method', 'host', 'status', 'format',
  ]);
  assert.deepEqual([...specs.OBSERVABILITY_EXPORT_FORMATS], ['csv', 'ndjson']);
  assert.equal(specs.OBSERVABILITY_PAGE_LIMIT_DEFAULT, 50);
  assert.equal(specs.OBSERVABILITY_PAGE_LIMIT_MAX, specs.OBSERVABILITY_LIMIT);
  assert.equal(specs.OBSERVABILITY_PAGE_LIMIT_MAX, 200);
  assert.deepEqual([...specs.OBSERVABILITY_AUDIT_COLUMNS], [
    'seq', 'at', 'decision', 'method', 'host', 'path', 'status', 'attempts', 'retries', 'code',
  ]);
  for (const frozen of [
    specs.OBSERVABILITY_QUERY_KEYS, specs.OBSERVABILITY_EXPORT_FORMATS, specs.OBSERVABILITY_AUDIT_COLUMNS,
  ]) {
    assert.equal(Object.isFrozen(frozen), true);
  }
});

test('observability audit stream vocabulary is closed and frozen', () => {
  assert.equal(specs.OBSERVABILITY_STREAM_SCHEMA, 'operon.playground.observability.audit-stream/v1');
  assert.deepEqual([...specs.OBSERVABILITY_STREAM_EVENTS], ['audit_page', 'reset', 'end']);
  assert.deepEqual([...specs.OBSERVABILITY_STREAM_RESET_REASONS], ['CURSOR_GAP']);
  assert.deepEqual([...specs.OBSERVABILITY_PAGE_QUERY_KEYS], [
    'cursor', 'limit', 'decision', 'method', 'host', 'status',
  ]);
  assert.deepEqual([...specs.OBSERVABILITY_QUERY_KEYS], [...specs.OBSERVABILITY_PAGE_QUERY_KEYS, 'format']);
  assert.equal(specs.OBSERVABILITY_STREAM_RETRY_MS, 3000);
  assert.equal(specs.OBSERVABILITY_STREAM_HEARTBEAT_MS, 15000);
  assert.equal(specs.OBSERVABILITY_STREAM_POLL_MS_DEFAULT, 250);
  assert.equal(specs.OBSERVABILITY_STREAM_POLL_MS_MAX, 60000);
  for (const frozen of [
    specs.OBSERVABILITY_PAGE_QUERY_KEYS, specs.OBSERVABILITY_STREAM_EVENTS,
    specs.OBSERVABILITY_STREAM_RESET_REASONS,
  ]) {
    assert.equal(Object.isFrozen(frozen), true);
  }
});

test('normalizeObservabilityQuery fills defaults and normalises a full query', () => {
  const defaults = specs.normalizeObservabilityQuery({});
  assert.deepEqual({ ...defaults }, DEFAULTS);
  assert.equal(Object.isFrozen(defaults), true);

  const full = specs.normalizeObservabilityQuery({
    cursor: '12',
    limit: '200',
    decision: 'deny',
    method: 'POST',
    host: '[::1]',
    status: '403',
  });
  assert.deepEqual({ ...full }, {
    cursor: 12,
    limit: 200,
    decision: 'deny',
    method: 'POST',
    host: '[::1]',
    status: 403,
    format: null,
  });
  assert.equal(specs.normalizeObservabilityQuery({ cursor: '0' })!.cursor, 0);
  assert.equal(specs.normalizeObservabilityQuery({ limit: '1' })!.limit, 1);
  assert.equal(specs.normalizeObservabilityQuery({ decision: 'allow' })!.decision, 'allow');
  assert.equal(specs.normalizeObservabilityQuery({ host: 'api.example.test' })!.host, 'api.example.test');
  assert.equal(specs.normalizeObservabilityQuery({ status: '599' })!.status, 599);

  const csv = specs.normalizeObservabilityQuery({ format: 'csv', decision: 'allow', status: '200' });
  assert.deepEqual({ ...csv }, { ...DEFAULTS, decision: 'allow', status: 200, format: 'csv' });
  assert.equal(specs.normalizeObservabilityQuery({ format: 'ndjson' })!.format, 'ndjson');
});

test('normalizeObservabilityQuery refuses malformed, unknown, repeated and mixed records', () => {
  for (const badInput of [null, undefined, 'x', 5, [], true]) {
    assert.equal(specs.normalizeObservabilityQuery(badInput), null, String(badInput));
  }
  for (const record of [
    { extra: '1' },
    { limit: 5 },
    { format: ['csv'] },
    { cursor: '1', extra: '2' },
    { cursor: '01' },
    { cursor: '-1' },
    { cursor: '1.5' },
    { cursor: 'x' },
    { cursor: '9'.repeat(20) },
    { limit: '0' },
    { limit: '01' },
    { limit: '201' },
    { limit: 'x' },
    { limit: '-2' },
    { decision: 'maybe' },
    { decision: '' },
    { method: 'get' },
    { method: 'G' },
    { method: 'TOOLONGMETHOD' },
    { method: 5 },
    { host: 'https://api.example.test' },
    { host: 'bad host' },
    { host: '' },
    { status: '99' },
    { status: '600' },
    { status: '200x' },
    { status: '0200' },
    { format: 'xml' },
    { format: 'csv', cursor: '1' },
    { format: 'ndjson', limit: '10' },
    { format: 'csv', limit: '50' },
  ]) {
    assert.equal(specs.normalizeObservabilityQuery(record), null, JSON.stringify(record));
  }
});
