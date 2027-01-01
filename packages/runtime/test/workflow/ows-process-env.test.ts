import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  compileOpenWorkflowDocument, createProcessRuntime, runOpenWorkflowDocument, WORKFLOW_ERRORS,
} from '../../dist/workflow/index.js';
import type { OwsProcessRuntime, OwsContainerInvocation } from '../../dist/workflow/index.js';

const HOST_SECRET = 'OPERON_TEST_HOST_SECRET';

function withHostSecret<T>(value: string, body: () => Promise<T>): Promise<T> {
  const previous = process.env[HOST_SECRET];
  process.env[HOST_SECRET] = value;
  return body().finally(() => {
    if (previous === undefined) delete process.env[HOST_SECRET];
    else process.env[HOST_SECRET] = previous;
  });
}

interface StubDocker {
  readonly runtime: OwsProcessRuntime;
  readonly created: Array<Record<string, unknown>>;
}

function stubDocker(): StubDocker {
  const created: Array<Record<string, unknown>> = [];
  const docker = {
    createContainer: async (options: Record<string, unknown>): Promise<Record<string, unknown>> => {
      created.push(options);
      return {
        start: async (): Promise<void> => undefined,
        wait: async (): Promise<{ StatusCode: number }> => ({ StatusCode: 0 }),
        logs: async (): Promise<Buffer> => Buffer.alloc(0),
        remove: async (): Promise<void> => undefined,
        attach: async (): Promise<null> => null,
      };
    },
  };
  return { runtime: createProcessRuntime({ docker: docker as never }), created };
}

function containerInvocation(volumes: OwsContainerInvocation['volumes']): OwsContainerInvocation {
  return {
    image: 'alpine:3.20', name: 'probe', command: null, arguments: [], stdin: null,
    environment: {}, ports: {}, volumes, pullPolicy: 'never', cleanup: 'always', cleanupAfterMs: 0,
  };
}

async function refusal(promise: Promise<unknown>): Promise<{ code: string; message: string; details: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    const refused = error as { code?: string; message?: string; details?: Record<string, unknown> };
    return { code: String(refused.code), message: String(refused.message), details: refused.details ?? {} };
  }
  throw new Error('expected the call to be refused');
}

test('shell and script children never inherit host variables outside the allow-list', async () => {
  await withHostSecret('host-leak', async () => {
    const runtime = createProcessRuntime();
    const shell = await runtime.shell({
      command: 'printf "%s|%s" "${OPERON_TEST_HOST_SECRET-unset}" "${PATH:+set}"',
      arguments: [], stdin: null, directory: null, environment: {},
    });
    assert.equal(shell.code, 0);
    assert.equal(shell.stdout, 'unset|set');

    const script = await runtime.script({
      language: 'js', code: 'console.log(process.env.OPERON_TEST_HOST_SECRET ?? "unset");',
      stdin: null, arguments: {}, environment: {},
    });
    assert.equal(script.stdout, 'unset\n');

    const declared = await runtime.script({
      language: 'python', code: 'import os; print(os.environ["OPERON_TEST_HOST_SECRET"])',
      stdin: null, arguments: {}, environment: { OPERON_TEST_HOST_SECRET: 'declared' },
    });
    assert.equal(declared.stdout, 'declared\n');
  });
});

test('the allow-list and the inherit mode are configurable per runtime', async () => {
  const other = 'OPERON_TEST_HOST_OTHER';
  const previous = process.env[other];
  process.env[other] = 'other-leak';
  try {
    await withHostSecret('host-leak', async () => {
      const probe = 'printf "%s|%s" "${OPERON_TEST_HOST_SECRET-unset}" "${OPERON_TEST_HOST_OTHER-unset}"';
      const allowed = createProcessRuntime({ envPolicy: { inherit: 'allowlist', allow: [HOST_SECRET, HOST_SECRET] } });
      const seen = await allowed.shell({ command: probe, arguments: [], stdin: null, directory: null, environment: {} });
      assert.equal(seen.stdout, 'host-leak|unset');

      const everything = createProcessRuntime({ envPolicy: { inherit: 'all' } });
      const inherited = await everything.shell({ command: probe, arguments: [], stdin: null, directory: null, environment: {} });
      assert.equal(inherited.stdout, 'host-leak|other-leak');

      const nothing = createProcessRuntime({ envPolicy: { inherit: 'none' } });
      const isolated = await nothing.shell({ command: probe, arguments: [], stdin: null, directory: null, environment: {} });
      assert.equal(isolated.stdout, 'unset|unset');

      // The default policy forwards PATH so an ordinary command still resolves.
      const fallback = createProcessRuntime();
      const path = await fallback.shell({
        command: 'test -n "$PATH" && echo resolved',
        arguments: [], stdin: null, directory: null, environment: {},
      });
      assert.equal(path.stdout, 'resolved\n');
    });
  } finally {
    if (previous === undefined) delete process.env[other];
    else process.env[other] = previous;
  }
});

test('an invalid environment policy is refused when the runtime is created', () => {
  assert.throws(
    () => createProcessRuntime({ envPolicy: { inherit: 'sometimes' } as never }),
    (error: unknown) => (error as { code?: string }).code === WORKFLOW_ERRORS.OWS_RUNTIME,
  );
  assert.throws(
    () => createProcessRuntime({ envPolicy: { inherit: 'allowlist', allow: ['not a name'] } }),
    (error: unknown) => (error as { code?: string }).code === WORKFLOW_ERRORS.OWS_RUNTIME,
  );
  assert.throws(
    () => createProcessRuntime({ envPolicy: null as never }),
    (error: unknown) => (error as { code?: string }).code === WORKFLOW_ERRORS.OWS_RUNTIME,
  );
  assert.throws(
    () => createProcessRuntime({ envPolicy: { inherit: 5 } as never }),
    (error: unknown) => (error as { code?: string }).code === WORKFLOW_ERRORS.OWS_RUNTIME,
  );
  assert.throws(
    () => createProcessRuntime({ envPolicy: { inherit: 'allowlist', allow: 'PATH' } as never }),
    (error: unknown) => (error as { code?: string }).code === WORKFLOW_ERRORS.OWS_RUNTIME,
  );
  assert.throws(
    () => createProcessRuntime({ envPolicy: { inherit: 'allowlist', allow: [7] } as never }),
    (error: unknown) => (error as { code?: string }).code === WORKFLOW_ERRORS.OWS_RUNTIME,
  );
  assert.throws(
    () => createProcessRuntime(null as never),
    (error: unknown) => (error as { code?: string }).code === WORKFLOW_ERRORS.OWS_RUNTIME,
  );
  assert.throws(
    () => createProcessRuntime([] as never),
    (error: unknown) => (error as { code?: string }).code === WORKFLOW_ERRORS.OWS_RUNTIME,
  );
});

test('every shell and script call gets a private HOME and TMPDIR that is removed afterwards', async () => {
  const runtime = createProcessRuntime();
  const first = await runtime.shell({
    command: 'printf "%s|%s" "$HOME" "$TMPDIR"',
    arguments: [], stdin: null, directory: null, environment: {},
  });
  const [firstHome, firstTmp] = first.stdout.split('|');
  assert.ok(firstHome !== undefined && firstTmp !== undefined);
  assert.equal(firstHome.endsWith('home'), true);
  assert.equal(firstTmp.endsWith('tmp'), true);
  assert.equal(existsSync(firstHome), false);
  assert.equal(existsSync(firstTmp), false);

  const second = await runtime.shell({
    command: 'printf "%s|%s" "$HOME" "$TMPDIR"',
    arguments: [], stdin: null, directory: null, environment: {},
  });
  assert.notEqual(second.stdout.split('|')[0], firstHome);

  // A failed child is cleaned up as well.
  const failed = await runtime.shell({
    command: 'printf "%s" "$HOME"; exit 3',
    arguments: [], stdin: null, directory: null, environment: {},
  });
  assert.equal(failed.code, 3);
  assert.equal(existsSync(failed.stdout), false);

  // A declared HOME wins over the scratch directory, which is still removed.
  const declared = await runtime.shell({
    command: 'printf "%s" "$HOME"',
    arguments: [], stdin: null, directory: null, environment: { HOME: '/tmp' },
  });
  assert.equal(declared.stdout, '/tmp');
});

test('a missing python3 or node is refused with a named runtime error', async () => {
  const runtime = createProcessRuntime({ envPolicy: { inherit: 'allowlist', allow: ['PATH', 'LANG', 'TZ'] } });
  const python = await refusal(runtime.script({
    language: 'python', code: 'print(1)', stdin: null, arguments: {}, environment: { PATH: '/nonexistent' },
  }));
  assert.equal(python.code, WORKFLOW_ERRORS.OWS_RUNTIME);
  assert.match(python.message, /python3/);
  assert.equal(python.details.executable, 'python3');

  // An interpreter that exists but cannot be executed is a spawn failure, not a missing one.
  const blocked = mkdtempSync(join(tmpdir(), 'operon-ows-blocked-'));
  try {
    writeFileSync(join(blocked, 'python3'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(blocked, 'python3'), 0o644);
    const spawnFailed = await refusal(runtime.script({
      language: 'python', code: 'print(1)', stdin: null, arguments: {}, environment: { PATH: blocked },
    }));
    assert.equal(spawnFailed.code, WORKFLOW_ERRORS.OWS_RUNTIME);
    assert.match(spawnFailed.message, /python3 could not be started/);
    assert.equal(spawnFailed.details.reason, 'spawn-failed');
  } finally {
    rmSync(blocked, { recursive: true, force: true });
  }

  const document = compileOpenWorkflowDocument({
    document: { dsl: '1.1.0', namespace: 'test', name: 'missing-python', version: '0.1.0' },
    do: [{ t: { run: { script: { language: 'python', code: 'print(1)', environment: { PATH: '/nonexistent' } } } } }],
  });
  const result = await runOpenWorkflowDocument(document, {}, {});
  assert.equal(result.status, 'failed');
  assert.equal(result.fault!.type, WORKFLOW_ERRORS.OWS_RUNTIME);
  assert.match(result.fault!.title, /python3/);
});

test('container binds carry a read-only marker and refuse protected host paths', async () => {
  const { runtime, created } = stubDocker();
  await runtime.container(containerInvocation({
    '/data': '/tmp',
    '/config': '/tmp:ro',
    '/store': { hostPath: '/tmp/store', readOnly: true },
    '/work': { hostPath: '/tmp/work' },
    '/trimmed/': '/tmp:rw',
  }));
  const hostConfig = created[0]!.HostConfig as { Binds?: string[] };
  assert.deepEqual(hostConfig.Binds, [
    '/tmp:/data:rw', '/tmp:/config:ro', '/tmp/store:/store:ro', '/tmp/work:/work:rw', '/tmp:/trimmed:rw',
  ]);

  const { runtime: guarded, created: refused } = stubDocker();
  const etc = await refusal(guarded.container(containerInvocation({ '/etc': '/etc' })));
  assert.match(etc.message, /protected host path/);
  assert.equal(etc.details.hostPath, '/etc');
  const home = await refusal(guarded.container(containerInvocation({ '/keys': join(homedir(), '.ssh') })));
  assert.match(home.message, /protected host path/);
  const homeProfile = await refusal(guarded.container(containerInvocation({ '/profile': homedir() })));
  assert.match(homeProfile.message, /protected host path/);
  const traversal = await refusal(guarded.container(containerInvocation({ '/etc': '/tmp/../etc' })));
  assert.equal(traversal.details.hostPath, '/etc');
  const relative = await refusal(guarded.container(containerInvocation({ '/data': 'relative/path' })));
  assert.match(relative.message, /absolute/);
  const relativeContainer = await refusal(guarded.container(containerInvocation({ data: '/tmp' })));
  assert.match(relativeContainer.message, /absolute/);
  const malformed = await refusal(guarded.container(containerInvocation({ '/data': 5 as never })));
  assert.match(malformed.message, /host path/);
  const badFlag = await refusal(guarded.container(containerInvocation({
    '/data': { hostPath: '/tmp', readOnly: 'yes' } as never,
  })));
  assert.match(badFlag.message, /host path/);
  assert.equal(refused.length, 0);

  // Read-only binds of protected paths stay allowed.
  const readOnly = stubDocker();
  await readOnly.runtime.container(containerInvocation({ '/etc': '/etc:ro' }));
  assert.deepEqual((readOnly.created[0]!.HostConfig as { Binds?: string[] }).Binds, ['/etc:/etc:ro']);

  // A path that only becomes protected after normalization is refused too.
  const dotted = await refusal(guarded.container(containerInvocation({ '/root': '/tmp/./..' })));
  assert.equal(dotted.details.hostPath, '/');
});

test('container environment carries only the declared workflow values', async () => {
  await withHostSecret('host-leak', async () => {
    const { runtime, created } = stubDocker();
    await runtime.container({
      ...containerInvocation({}),
      environment: { FOO: 'bar' },
    });
    assert.deepEqual(created[0]!.Env, ['FOO=bar']);
  });
});
