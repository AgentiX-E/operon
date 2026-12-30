import test from 'node:test';
import assert from 'node:assert/strict';
import { createOtelResourceAttributes, OTEL_ADAPTER_SCHEMA, OTEL_ADAPTER_VERSION, OTEL_SCOPE_NAME } from '../dist/index.js';
import { awaitOptional, unrefIfSupported } from '../dist/call.js';

test('resource attributes carry service identity and validated host tags', () => {
  assert.equal(OTEL_ADAPTER_SCHEMA, 'operon.otel.adapter/1');
  assert.equal(OTEL_ADAPTER_VERSION, '0.1.0');
  assert.equal(OTEL_SCOPE_NAME, '@agentix-e/operon-otel');
  const base = createOtelResourceAttributes({ serviceName: 'operon-node', serviceVersion: '0.1.0' });
  assert.deepEqual({ ...base }, {
    'service.name': 'operon-node', 'service.version': '0.1.0', 'operon.otel.adapter': 'operon.otel.adapter/1',
  });
  assert.equal(Object.isFrozen(base), true);
  const tagged = createOtelResourceAttributes({
    serviceName: 'operon-node', serviceVersion: '0.1.0', hostTags: { region: 'eu-west', tier: 'gold' },
  });
  assert.deepEqual({ ...tagged }, {
    'service.name': 'operon-node',
    'service.version': '0.1.0',
    'operon.otel.adapter': 'operon.otel.adapter/1',
    'operon.host.region': 'eu-west',
    'operon.host.tier': 'gold',
  });
  assert.throws(() => createOtelResourceAttributes(null as never), /input must be an object/);
  assert.throws(() => createOtelResourceAttributes({ serviceName: '', serviceVersion: '0.1.0' }),
    /serviceName must be a non-empty string/);
  assert.throws(() => createOtelResourceAttributes({ serviceName: 'x'.repeat(129), serviceVersion: '0.1.0' }),
    /serviceName must be at most 128/);
  assert.throws(() => createOtelResourceAttributes({ serviceName: 'a\nb', serviceVersion: '0.1.0' }),
    /control characters/);
  assert.throws(() => createOtelResourceAttributes({ serviceName: 'svc', serviceVersion: '' }),
    /serviceVersion must be a non-empty string/);
  assert.throws(() => createOtelResourceAttributes({ serviceName: 'svc', serviceVersion: 'x'.repeat(65) }),
    /serviceVersion must be at most 64/);
  assert.throws(() => createOtelResourceAttributes({
    serviceName: 'svc', serviceVersion: '0.1.0', hostTags: { 'Bad Key': 'x' },
  }), /hostTags invalid: bad-key/);
});

test('optional call helpers tolerate missing methods and timer handles', async () => {
  let called = 0;
  const target = {
    flush: () => { called += 1; return Promise.resolve(); },
  };
  await awaitOptional(target, 'flush');
  await awaitOptional(target, 'missing');
  await awaitOptional(null, 'flush');
  await awaitOptional(3, 'flush');
  assert.equal(called, 1);
  let unrefCalled = 0;
  unrefIfSupported({ unref: () => { unrefCalled += 1; } });
  unrefIfSupported({ unref: 3 });
  unrefIfSupported({});
  unrefIfSupported(null);
  unrefIfSupported(7);
  assert.equal(unrefCalled, 1);
});
