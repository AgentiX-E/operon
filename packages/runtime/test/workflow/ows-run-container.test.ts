import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Docker from 'dockerode';
import {
  compileOpenWorkflowDocument, createProcessRuntime, runOpenWorkflowDocument, WORKFLOW_ERRORS,
} from '../../dist/workflow/index.js';
import type { OwsRunResult } from '../../dist/workflow/index.js';

const header = (name = 'container-doc'): Record<string, unknown> => ({
  dsl: '1.1.0', namespace: 'test', name, version: '0.1.0',
});
const doc = (tasks: unknown): Record<string, unknown> => ({ document: header(), do: tasks });
const run = (raw: unknown, input: unknown = {}): Promise<OwsRunResult> =>
  runOpenWorkflowDocument(compileOpenWorkflowDocument(raw), input, {});
const docker = new Docker();

async function containerExists(name: string): Promise<boolean> {
  try {
    await docker.getContainer(name).inspect();
    return true;
  } catch {
    return false;
  }
}

async function waitGone(name: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await containerExists(name))) return;
    await new Promise((resolve) => { setTimeout(resolve, 25); });
  }
  throw new Error(`container ${name} was not removed within ${timeoutMs}ms`);
}

test('container tasks execute through the real Docker engine with return modes', async () => {
  const hello = await run(doc([{ t: {
    run: { container: { image: 'hello-world' }, return: 'all' },
  } }]));
  assert.equal(hello.status, 'completed');
  const helloOut = hello.output as { code: number; stdout: string; stderr: string };
  assert.equal(helloOut.code, 0);
  assert.match(helloOut.stdout, /Hello from Docker!/);
  assert.equal(helloOut.stderr, '');

  const multi = await run(doc([
    { all: { run: { container: { image: 'alpine:3.20', command: 'echo out; echo err >&2; exit 5' }, return: 'all' } } },
    { code: { run: { container: { image: 'alpine:3.20', command: 'exit 5' }, return: 'code' } } },
    { err: { run: { container: { image: 'alpine:3.20', command: 'echo err >&2' }, return: 'stderr' } } },
    { none: { run: { container: { image: 'alpine:3.20', command: 'true' }, return: 'none' } } },
  ]));
  assert.equal(multi.status, 'completed');
  assert.deepEqual(multi.output, null);
  assert.equal(multi.trace.length, 4);

  const allResult = await run(doc([{ t: {
    run: { container: { image: 'alpine:3.20', command: 'echo out; echo err >&2; exit 5' }, return: 'all' },
  } }]));
  assert.deepEqual(allResult.output, { code: 5, stdout: 'out\n', stderr: 'err\n' });

  const faulted = await run(doc([{ t: {
    run: { container: { image: 'alpine:3.20', command: 'echo bad >&2; exit 7' } },
  } }]));
  assert.equal(faulted.status, 'failed');
  assert.equal(faulted.fault!.type, WORKFLOW_ERRORS.OWS_RUNTIME);
  assert.equal(faulted.fault!.title, 'run process exited with code 7');
  assert.equal(faulted.fault!.instance, '/do/0/t');
});

test('container stdin, arguments, environment and bind mounts map onto Docker', async () => {
  const stdinRun = await run(doc([{ t: {
    run: {
      container: {
        image: 'alpine:3.20',
        command: 'input=$(cat)\necho "STDIN was: $input"\necho "ARGS are $1 $2"\n',
        stdin: '${ . }',
        arguments: ['Foo', 'Bar'],
        environment: { OPERON_TEST: 'env-value' },
        lifetime: { cleanup: 'always' },
      },
    },
  } }]), 'Hello World');
  assert.equal(stdinRun.status, 'completed');
  assert.equal(stdinRun.output, 'STDIN was: Hello World\nARGS are Foo Bar\n');

  const envRun = await run(doc([{ t: {
    run: {
      container: { image: 'alpine:3.20', command: 'echo "$OPERON_TEST"', environment: { OPERON_TEST: 'env-value' } },
    },
  } }]));
  assert.equal(envRun.output, 'env-value\n');

  const dir = mkdtempSync(join(tmpdir(), 'operon-run-'));
  try {
    writeFileSync(join(dir, 'msg.txt'), 'mounted', 'utf8');
    const mounted = await run(doc([{ t: {
      run: {
        container: {
          image: 'alpine:3.20', command: 'cat /data/msg.txt', volumes: { '/data': dir },
          lifetime: { cleanup: 'always' },
        },
      },
    } }]));
    assert.equal(mounted.status, 'completed');
    assert.equal(mounted.output, 'mounted');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('container naming, port bindings and cleanup policies are honored', async () => {
  const named = 'operon-run-never';
  await docker.getContainer(named).remove({ force: true }).catch(() => undefined);
  const never = await run(doc([{ t: {
    run: { container: { image: 'alpine:3.20', name: named, command: 'true' } },
  } }]));
  assert.equal(never.status, 'completed');
  assert.equal(await containerExists(named), true);
  await docker.getContainer(named).remove({ force: true });

  const portName = 'operon-run-ports';
  await docker.getContainer(portName).remove({ force: true }).catch(() => undefined);
  const ports = await run(doc([{ t: {
    run: {
      container: {
        image: 'alpine:3.20', name: portName, command: 'true', ports: { '80': '18080' },
      },
    },
  } }]));
  assert.equal(ports.status, 'completed');
  const inspected = await docker.getContainer(portName).inspect();
  assert.equal(inspected.HostConfig.PortBindings?.['80/tcp']?.[0]?.HostPort, '18080');
  await docker.getContainer(portName).remove({ force: true });

  const alwaysName = 'operon-run-always';
  await docker.getContainer(alwaysName).remove({ force: true }).catch(() => undefined);
  const always = await run(doc([{ t: {
    run: { container: { image: 'alpine:3.20', name: alwaysName, command: 'true', lifetime: { cleanup: 'always' } } },
  } }]));
  assert.equal(always.status, 'completed');
  assert.equal(await containerExists(alwaysName), false);

  const eventualName = 'operon-run-eventually';
  await docker.getContainer(eventualName).remove({ force: true }).catch(() => undefined);
  const eventual = await run(doc([{ t: {
    run: {
      container: {
        image: 'alpine:3.20', name: eventualName, command: 'true',
        lifetime: { cleanup: 'eventually', after: { milliseconds: 80 } },
      },
    },
  } }]));
  assert.equal(eventual.status, 'completed');
  await waitGone(eventualName);

  const doubleName = 'operon-run-double';
  await docker.getContainer(doubleName).remove({ force: true }).catch(() => undefined);
  const doubled = await run(doc([{ t: {
    run: {
      container: {
        image: 'alpine:3.20', name: doubleName, command: 'true',
        lifetime: { cleanup: 'eventually', after: { milliseconds: 120 } },
      },
    },
  } }]));
  assert.equal(doubled.status, 'completed');
  await docker.getContainer(doubleName).remove({ force: true });
  await new Promise((resolve) => { setTimeout(resolve, 220); });
});

test('container pull policies drive image pulls and surface engine failures', async () => {
  const always = await run(doc([{ t: {
    run: {
      container: {
        image: 'hello-world', pullPolicy: 'always', lifetime: { cleanup: 'always' },
      },
    },
  } }]));
  assert.equal(always.status, 'completed');
  assert.match(always.output as string, /Hello from Docker!/);

  const missing = await run(doc([{ t: {
    run: {
      container: {
        image: 'operon-missing-image:latest', pullPolicy: 'never', lifetime: { cleanup: 'always' },
      },
    },
  } }]));
  assert.equal(missing.status, 'failed');
  assert.equal(missing.fault!.type, WORKFLOW_ERRORS.OWS_RUNTIME);
  assert.equal(missing.fault!.instance, '/do/0/t');
  assert.match(missing.fault!.title, /404|no such image/i);

  await docker.getImage('busybox:latest').remove({ force: true }).catch(() => undefined);
  const ifMissing = await run(doc([{ t: {
    run: {
      container: {
        image: 'busybox', lifetime: { cleanup: 'always' }, command: 'echo ifmissing',
      },
    },
  } }]));
  assert.equal(ifMissing.status, 'completed');
  assert.equal(ifMissing.output, 'ifmissing\n');

  const unpullable = await run(doc([{ t: {
    run: {
      container: {
        image: 'operon-missing-image:latest', lifetime: { cleanup: 'always' },
      },
    },
  } }]));
  assert.equal(unpullable.status, 'failed');
  assert.equal(unpullable.fault!.type, WORKFLOW_ERRORS.OWS_RUNTIME);

});

test('a registry stream error surfaces as a runtime fault', async () => {
  const docker = new Docker();
  docker.pull = (() => {
    const stream = new Readable({ read() {} });
    setTimeout(() => { stream.destroy(new Error('registry reset')); }, 5);
    return Promise.resolve(stream as unknown as NodeJS.ReadableStream);
  }) as unknown as typeof docker.pull;
  const runtime = createProcessRuntime({ docker });
  await assert.rejects(
    () => runtime.container({
      image: 'anything', name: 'anything', command: null, arguments: [], stdin: null,
      environment: {}, ports: {}, volumes: {}, pullPolicy: 'always', cleanup: 'always', cleanupAfterMs: 0,
    }),
    /registry reset/,
  );
});
