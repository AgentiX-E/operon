import test from 'node:test';
import assert from 'node:assert/strict';
import { COMPOSE_ERRORS, createIsolatedExecutor, createOperonRuntime } from '../../dist/compose/index.js';
import { createProviderRegistry } from '../../dist/sandbox/index.js';
import { ISOLATED_EXECUTOR_KEY } from '../../dist/workflow/index.js';

const doc = { dsl: '1.1.0', namespace: 'acme', name: 'flow', version: '1.0.0' };

const sandboxWith = (onRun: (request: Record<string, unknown>) => Record<string, unknown>) => {
  const registry = createProviderRegistry();
  registry.register('host-tool', {
    run: async (request: unknown) => onRun(request as Record<string, unknown>),
  });
  registry.freeze();
  return { registry, providerId: 'host-tool', declaredTier: 'J+D', available: ['J+D'], profile: 'development' as const };
};

test('the composed runtime runs shell run tasks through the sandbox port and journals the isolated effect', async () => {
  const requests: Array<Record<string, unknown>> = [];
  const runtime = createOperonRuntime({
    sandbox: sandboxWith((request) => {
      requests.push(request);
      return { exitCode: 0, stdout: new TextEncoder().encode('ok') };
    }),
  });
  const definition = {
    document: { ...doc },
    do: [{
      name: 'echo', run: { shell: { command: ['/bin/echo', 'hi'] } }, with: { msg: '$.input.msg' }, output: 'res',
    }],
  };
  const handle = await runtime.workflow.client.start(definition, { msg: 'hi' }, {});
  const run = await runtime.workflow.driveAsync(handle.runId);
  assert.equal(run.status, 'completed');
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.command instanceof Object, true);
  assert.deepEqual(requests[0]!.command, ['/bin/echo', 'hi']);
  assert.equal(typeof requests[0]!.opId, 'string');
  assert.equal((requests[0]!.opId as string).startsWith('isolated:'), true);
  const output = run.output as Record<string, unknown>;
  assert.equal(output.exitCode, 0);
  assert.equal(output.stdout, 'ok');
  assert.equal(output.stderr, '');
  assert.deepEqual(output.artifacts, []);
  assert.equal(output.providerId, 'host-tool');
  const journal = runtime.workflow.local.inspect(handle.runId);
  assert.equal(journal.status, 'completed');
});

test('the default executor refuses container and script forms with a named compose fault', async () => {
  const runtime = createOperonRuntime({
    sandbox: sandboxWith(() => ({ exitCode: 0, stdout: new Uint8Array() })),
  });
  const forms = [
    { container: { image: `alpine@sha256:${'a'.repeat(64)}`, command: ['id'] } },
    { script: { runtime: 'node', source: 'sha256:abc' } },
  ];
  for (const form of forms) {
    const definition = {
      document: { ...doc },
      do: [{ name: 'job', run: form }],
    };
    const handle = await runtime.workflow.client.start(definition, null, {});
    const run = await runtime.workflow.driveAsync(handle.runId);
    assert.equal(run.status, 'failed');
    assert.equal(run.fault!.type, COMPOSE_ERRORS.E_COMPOSE_ISOLATED_FORM);
  }
});

test('a host-supplied isolated executor overrides the sandbox default', async () => {
  let providerCalls = 0;
  const runtime = createOperonRuntime({
    sandbox: sandboxWith(() => {
      providerCalls += 1;
      return { exitCode: 0, stdout: new Uint8Array() };
    }),
    functions: {
      [ISOLATED_EXECUTOR_KEY]: async (args: Record<string, unknown>) => ({ custom: args.name }),
    },
  });
  const definition = {
    document: { ...doc },
    do: [{ name: 'job', run: { shell: { command: ['/bin/true'] } }, output: 'res' }],
  };
  const handle = await runtime.workflow.client.start(definition, null, {});
  const run = await runtime.workflow.driveAsync(handle.runId);
  assert.equal(run.status, 'completed');
  assert.deepEqual(run.output, { custom: 'job' });
  assert.equal(providerCalls, 0);
});

test('createIsolatedExecutor projects sparse and full sandbox results and hashes the task identity', async () => {
  const requests: Array<Record<string, unknown>> = [];
  const sparse = createIsolatedExecutor({
    run: async (request) => {
      requests.push(request as unknown as Record<string, unknown>);
      return {
        exitCode: 3,
        stdoutBytes: new TextEncoder().encode('out'),
        stderrBytes: new TextEncoder().encode('err'),
      };
    },
  });
  const first = await sparse({ name: null, form: { shell: { command: ['echo'] } }, input: {} }, {}) as Record<string, unknown>;
  assert.deepEqual(first, {
    exitCode: 3,
    stdout: 'out',
    stderr: 'err',
    artifacts: [],
    sbomDigest: '',
    attestation: '',
    providerId: '',
    checks: null,
  });
  const second = await sparse({ name: 'job', form: { shell: { command: ['echo'] } }, input: {} }, {}) as Record<string, unknown>;
  assert.equal(second.exitCode, 3);
  assert.notEqual(requests[0]!.opId, requests[1]!.opId);

  const full = createIsolatedExecutor({
    run: async () => ({
      exitCode: 0,
      stdoutBytes: new Uint8Array(),
      stderrBytes: new Uint8Array(),
      artifacts: [{ path: 'a.txt', digest: 'sha256:a' }],
      sbomDigest: 'sbom',
      attestation: 'att',
      providerId: 'p',
      checks: { effectiveTier: 'J+D', degraded: false },
    }),
  });
  const third = await full({ name: 'job', form: { shell: { command: ['x'] } }, input: { a: 1 } }, {}) as Record<string, unknown>;
  assert.deepEqual(third, {
    exitCode: 0,
    stdout: '',
    stderr: '',
    artifacts: [{ path: 'a.txt', digest: 'sha256:a' }],
    sbomDigest: 'sbom',
    attestation: 'att',
    providerId: 'p',
    checks: { effectiveTier: 'J+D', degraded: false },
  });
});
