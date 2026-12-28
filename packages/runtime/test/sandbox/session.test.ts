import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createProviderRegistry, createSandboxGateway, createSandboxSession, SandboxError, SANDBOX_ERRORS,
} from '../../dist/sandbox/index.js';

function registryWith(provider: { run: (request: unknown) => Promise<Record<string, unknown>> }) {
  const registry = createProviderRegistry();
  registry.register('p', provider);
  registry.freeze();
  return registry;
}

test('sandbox session exposes the port run and returns the gateway result shape', async () => {
  const session = createSandboxSession({
    registry: registryWith({
      run: async (request) => {
        const record = request as { command: string[] };
        return { exitCode: 0, stdout: record.command.join(' '), stderr: 'warn' };
      },
    }),
    providerId: 'p',
    declaredTier: 'J+D',
    available: ['J+D'],
  });
  const result = await session.run({ opId: 'op', command: ['echo', 'hi'] });
  assert.equal(result.exitCode, 0);
  assert.equal(Buffer.from(result.stdoutBytes).toString('utf8'), 'echo hi');
  assert.equal(Buffer.from(result.stderrBytes).toString('utf8'), 'warn');
  assert.equal(result.providerId, 'p');
  assert.deepEqual(result.checks, { effectiveTier: 'J+D', degraded: false, providerId: 'p' });
});

test('sandbox session accepts an existing gateway and preserves its refusals', async () => {
  const gateway = createSandboxGateway({
    registry: registryWith({ run: async () => ({ exitCode: 1 }) }),
    providerId: 'p',
    declaredTier: 'J+D',
    available: ['J+D'],
  });
  const session = createSandboxSession({ gateway });
  const result = await session.run({ opId: 'op', command: ['true'] });
  assert.equal(result.exitCode, 1);

  const disabled = createSandboxSession({
    gateway: createSandboxGateway({
      registry: registryWith({ run: async () => ({ exitCode: 0 }) }),
      providerId: 'p',
      enabled: false,
    }),
  });
  await assert.rejects(disabled.run({ opId: 'op', command: ['true'] }), (error: unknown) =>
    error instanceof SandboxError && error.code === SANDBOX_ERRORS.DISABLED);
});

test('sandbox session validates its own configuration when no gateway is injected', () => {
  assert.throws(() => createSandboxSession({}), TypeError);
});
