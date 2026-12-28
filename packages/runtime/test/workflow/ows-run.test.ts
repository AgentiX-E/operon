import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileOpenWorkflowDocument, createProcessRuntime, runOpenWorkflowDocument, validateOpenWorkflowDocument,
  WORKFLOW_ERRORS,
} from '../../dist/workflow/index.js';
import type {
  OwsContainerInvocation, OwsProcessResult, OwsProcessRuntime,
  OwsRunOptions, OwsRunResult, OwsRunTask, OwsScriptInvocation, OwsShellInvocation,
} from '../../dist/workflow/index.js';

const header = (name = 'run-doc'): Record<string, unknown> => ({
  dsl: '1.1.0', namespace: 'test', name, version: '0.1.0',
});
const doc = (tasks: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  document: header(), do: tasks, ...extra,
});
const run = (
  raw: unknown,
  input: unknown = {},
  options: Omit<OwsRunOptions, 'functions'> = {},
): Promise<OwsRunResult> => runOpenWorkflowDocument(compileOpenWorkflowDocument(raw), input, options);
const hasIssue = (raw: unknown, path: string, fragment: string): boolean =>
  validateOpenWorkflowDocument(raw).issues.some((entry) => entry.path === path && entry.message.includes(fragment));
const taskOf = (raw: unknown): OwsRunTask => compileOpenWorkflowDocument(raw).tasks[0] as OwsRunTask;

test('run task validation covers every form and field constraint', () => {
  const t = (body: unknown): Record<string, unknown> => ({ t: { run: body } });

  assert.equal(hasIssue(doc([t(5)]), '/do/0/t/run', 'run must be an object'), true);
  assert.equal(hasIssue(doc([t({ shell: { command: 'x' }, bogus: 1 })]), '/do/0/t/run/bogus', 'unknown field bogus'), true);
  assert.equal(hasIssue(doc([t({})]), '/do/0/t/run', 'exactly one of container, script, shell or workflow'), true);
  assert.equal(hasIssue(
    doc([t({ shell: { command: 'x' }, script: { language: 'js', code: 'x' } })]),
    '/do/0/t/run', 'exactly one of container, script, shell or workflow',
  ), true);
  assert.equal(hasIssue(doc([t({ shell: { command: 'x' }, await: 'yes' })]), '/do/0/t/run/await', 'must be a boolean'), true);
  assert.equal(hasIssue(doc([t({ shell: { command: 'x' }, return: 'nope' })]), '/do/0/t/run/return', 'must be one of'), true);

  // Container form.
  assert.equal(hasIssue(doc([t({ container: 5 })]), '/do/0/t/run/container', 'must be an object'), true);
  assert.equal(hasIssue(doc([t({ container: { image: 'x', bogus: 1 } })]), '/do/0/t/run/container/bogus', 'unknown field bogus'), true);
  assert.equal(hasIssue(doc([t({ container: {} })]), '/do/0/t/run/container/image', 'non-empty string'), true);
  assert.equal(hasIssue(doc([t({ container: { image: '' } })]), '/do/0/t/run/container/image', 'non-empty string'), true);
  assert.equal(hasIssue(doc([t({ container: { image: 'x', command: 5 } })]), '/do/0/t/run/container/command', 'must be a string'), true);
  assert.equal(hasIssue(
    doc([t({ container: { image: 'x', stdin: '${ 1 + }' } })]),
    '/do/0/t/run/container/stdin', 'expression',
  ), true);
  assert.equal(hasIssue(
    doc([t({ container: { image: 'x', arguments: 'a' } })]),
    '/do/0/t/run/container/arguments', 'array of strings',
  ), true);
  assert.equal(hasIssue(
    doc([t({ container: { image: 'x', arguments: [1] } })]),
    '/do/0/t/run/container/arguments', 'array of strings',
  ), true);
  assert.equal(hasIssue(
    doc([t({ container: { image: 'x', environment: 5 } })]),
    '/do/0/t/run/container/environment', 'object of named values',
  ), true);
  assert.equal(hasIssue(
    doc([t({ container: { image: 'x', ports: 5 } })]),
    '/do/0/t/run/container/ports', 'object of strings',
  ), true);
  assert.equal(hasIssue(
    doc([t({ container: { image: 'x', ports: { '80': 5 } } })]),
    '/do/0/t/run/container/ports/80', 'string value',
  ), true);
  assert.equal(hasIssue(
    doc([t({ container: { image: 'x', volumes: { '/data': 5 } } })]),
    '/do/0/t/run/container/volumes//data', 'string value',
  ), true);
  assert.equal(hasIssue(
    doc([t({ container: { image: 'x', lifetime: 5 } })]),
    '/do/0/t/run/container/lifetime', 'must be an object',
  ), true);
  assert.equal(hasIssue(
    doc([t({ container: { image: 'x', lifetime: { bogus: 1 } } })]),
    '/do/0/t/run/container/lifetime/bogus', 'unknown field bogus',
  ), true);
  assert.equal(hasIssue(
    doc([t({ container: { image: 'x', lifetime: { cleanup: 'sometimes' } } })]),
    '/do/0/t/run/container/lifetime/cleanup', 'always, never, eventually',
  ), true);
  assert.equal(hasIssue(
    doc([t({ container: { image: 'x', lifetime: { cleanup: 'eventually' } } })]),
    '/do/0/t/run/container/lifetime/after', 'after is required',
  ), true);
  assert.equal(hasIssue(
    doc([t({ container: { image: 'x', lifetime: { cleanup: 'always', after: { weeks: 1 } } } })]),
    '/do/0/t/run/container/lifetime/after/weeks', 'unknown duration field weeks',
  ), true);
  assert.equal(hasIssue(
    doc([t({ container: { image: 'x', pullPolicy: 'sometimes' } })]),
    '/do/0/t/run/container/pullPolicy', 'ifNotPresent, always, never',
  ), true);

  const container = taskOf(doc([t({
    container: {
      image: 'img', name: '${ .n }', command: 'echo', stdin: '${ . }', arguments: ['a', 'b'],
      environment: { FOO: 'bar' }, ports: { '80': '18080' }, volumes: { '/data': '/tmp' },
      lifetime: { cleanup: 'always', after: { seconds: 2 } }, pullPolicy: 'never',
    },
  })]));
  assert.equal(container.form, 'container');
  assert.equal(container.awaitCompletion, true);
  assert.equal(container.returnMode, 'stdout');
  assert.deepEqual(container.container, {
    image: 'img', name: { kind: 'path', base: 'dot', segments: ['n'] }, command: 'echo',
    arguments: ['a', 'b'], stdin: { kind: 'path', base: 'dot', segments: [] },
    environment: [['FOO', { kind: 'literal', value: 'bar' }]],
    ports: [['80', '18080']], volumes: [['/data', '/tmp']],
    pullPolicy: 'never', cleanup: 'always', cleanupAfterMs: 2000,
  });
  const defaults = taskOf(doc([t({ container: { image: 'img' } })]));
  assert.equal(defaults.container!.pullPolicy, 'ifNotPresent');
  assert.equal(defaults.container!.cleanup, 'never');
  assert.equal(defaults.container!.cleanupAfterMs, 0);
  assert.equal(defaults.container!.name, null);
  assert.equal(defaults.container!.command, null);
  const eventually = taskOf(doc([t({
    container: { image: 'img', lifetime: { cleanup: 'eventually', after: { milliseconds: 5 } } },
  })]));
  assert.equal(eventually.container!.cleanup, 'eventually');
  assert.equal(eventually.container!.cleanupAfterMs, 5);

  // Script form.
  assert.equal(hasIssue(doc([t({ script: 5 })]), '/do/0/t/run/script', 'must be an object'), true);
  assert.equal(hasIssue(
    doc([t({ script: { language: 'js', code: 'x', bogus: 1 } })]),
    '/do/0/t/run/script/bogus', 'unknown field bogus',
  ), true);
  const sourced = validateOpenWorkflowDocument(doc([t({
    script: { language: 'js', source: { uri: 'https://example.test/a.js' } },
  })]));
  assert.equal(sourced.unsupported.includes('script-source'), true);
  assert.equal(sourced.issues.some((entry) => entry.path === '/do/0/t/run/script/source'), true);
  assert.equal(hasIssue(doc([t({ script: { language: 'ruby', code: 'x' } })]), '/do/0/t/run/script/language', 'js or python'), true);
  assert.equal(hasIssue(doc([t({ script: { language: 'js' } })]), '/do/0/t/run/script/code', 'non-empty string'), true);
  assert.equal(hasIssue(
    doc([t({ script: { language: 'js', arguments: 5, code: 'x' } })]),
    '/do/0/t/run/script/arguments', 'object of named values',
  ), true);
  assert.equal(hasIssue(
    doc([t({ script: { language: 'js', arguments: { class: 'a' }, code: 'x' } })]),
    '/do/0/t/run/script/arguments/class', 'portable variable name',
  ), true);
  assert.equal(hasIssue(
    doc([t({ script: { language: 'js', environment: 5, code: 'x' } })]),
    '/do/0/t/run/script/environment', 'object of named values',
  ), true);
  const scriptTask = taskOf(doc([t({
    script: { language: 'python', code: 'print(1)', stdin: 'x', arguments: { n: '${ .n }' }, environment: { A: 'b' } },
  })]));
  assert.equal(scriptTask.form, 'script');
  assert.equal(scriptTask.script!.language, 'python');
  assert.deepEqual(scriptTask.script!.arguments, [['n', { kind: 'path', base: 'dot', segments: ['n'] }]]);

  // Shell form.
  assert.equal(hasIssue(doc([t({ shell: 5 })]), '/do/0/t/run/shell', 'must be an object'), true);
  assert.equal(hasIssue(
    doc([t({ shell: { command: 'x', bogus: 1 } })]),
    '/do/0/t/run/shell/bogus', 'unknown field bogus',
  ), true);
  assert.equal(hasIssue(doc([t({ shell: {} })]), '/do/0/t/run/shell/command', 'non-empty string'), true);
  assert.equal(hasIssue(
    doc([t({ shell: { command: 'x', arguments: [1] } })]),
    '/do/0/t/run/shell/arguments', 'array of strings',
  ), true);
  assert.equal(hasIssue(
    doc([t({ shell: { command: 'x', directory: 5 } })]),
    '/do/0/t/run/shell/directory', 'non-empty string',
  ), true);
  assert.equal(hasIssue(
    doc([t({ shell: { command: 'x', directory: '' } })]),
    '/do/0/t/run/shell/directory', 'non-empty string',
  ), true);
  assert.equal(hasIssue(
    doc([t({ shell: { command: 'x', environment: 5 } })]),
    '/do/0/t/run/shell/environment', 'object of named values',
  ), true);
  const shellTask = taskOf(doc([t({
    shell: { command: 'echo hi', stdin: '${ .m }', arguments: ['a'], directory: '/tmp', environment: { A: 'b' } },
  })]));
  assert.equal(shellTask.form, 'shell');
  assert.equal(shellTask.shell!.directory, '/tmp');
  const shellDefault = taskOf(doc([t({ shell: { command: 'x' } })]));
  assert.equal(shellDefault.shell!.directory, null);
  assert.equal(shellDefault.shell!.stdin, null);
  assert.deepEqual(shellDefault.shell!.arguments, []);

  // Workflow form.
  assert.equal(hasIssue(doc([t({ workflow: 5 })]), '/do/0/t/run/workflow', 'must be an object'), true);
  assert.equal(hasIssue(
    doc([t({ workflow: { namespace: 'n', name: 'm', bogus: 1 } })]),
    '/do/0/t/run/workflow/bogus', 'unknown field bogus',
  ), true);
  assert.equal(hasIssue(
    doc([t({ workflow: { namespace: '', name: 'm' } })]),
    '/do/0/t/run/workflow/namespace', 'non-empty string',
  ), true);
  assert.equal(hasIssue(
    doc([t({ workflow: { namespace: 'n', name: '' } })]),
    '/do/0/t/run/workflow/name', 'non-empty string',
  ), true);
  assert.equal(hasIssue(
    doc([t({ workflow: { namespace: 'n', name: 'm', version: '' } })]),
    '/do/0/t/run/workflow/version', 'non-empty string',
  ), true);
  const workflowDefault = taskOf(doc([t({ workflow: { namespace: 'n', name: 'm' } })]));
  assert.equal(workflowDefault.workflow!.version, 'latest');
  assert.equal(workflowDefault.workflow!.input, null);
  const workflowTask = taskOf(doc([t({
    workflow: { namespace: 'n', name: 'm', version: '1.0.0', input: { a: '${ .a }' } },
  })]));
  assert.equal(workflowTask.form, 'workflow');
  assert.deepEqual(workflowTask.workflow!.input, {
    kind: 'object', entries: [['a', { kind: 'path', base: 'dot', segments: ['a'] }]],
  });
});

function stubRuntime(overrides: Partial<OwsProcessRuntime>): OwsProcessRuntime {
  const zero = async (): Promise<OwsProcessResult> => ({ code: 0, stdout: '', stderr: '' });
  return { shell: zero, script: zero, container: zero, ...overrides };
}

test('run dispatches evaluated shell, script and container invocations', async () => {
  const shells: OwsShellInvocation[] = [];
  const scripts: OwsScriptInvocation[] = [];
  const containers: OwsContainerInvocation[] = [];
  const processes = stubRuntime({
    shell: async (invocation) => { shells.push(invocation); return { code: 0, stdout: 'so', stderr: 'se' }; },
    script: async (invocation) => { scripts.push(invocation); return { code: 0, stdout: 'python-out', stderr: '' }; },
    container: async (invocation) => { containers.push(invocation); return { code: 0, stdout: 'c-out', stderr: '' }; },
  });

  const shellResult = await run(doc([{ t: {
    run: {
      shell: {
        command: 'echo', arguments: ['a', 'b'], stdin: '${ .msg }', directory: '/tmp',
        environment: { FOO: '${ .msg }' },
      },
      return: 'all',
    },
  } }]), { msg: 'hi' }, { processes });
  assert.deepEqual(shellResult.output, { code: 0, stdout: 'so', stderr: 'se' });
  assert.deepEqual(shells[0], {
    command: 'echo', arguments: ['a', 'b'], stdin: 'hi', directory: '/tmp', environment: { FOO: 'hi' },
  });

  const scriptResult = await run(doc([{ t: {
    run: {
      script: {
        language: 'js', code: 'console.log(n)', stdin: '${ . }',
        arguments: { n: '${ .n }', s: 'text' }, environment: { E: 'v' },
      },
    },
  } }]), { n: 4, extra: true }, { processes });
  assert.equal(scriptResult.output, 'python-out');
  assert.deepEqual(scripts[0], {
    language: 'js', code: 'console.log(n)', stdin: '{"n":4,"extra":true}',
    arguments: { n: 4, s: 'text' }, environment: { E: 'v' },
  });

  const containerResult = await run(doc([{ t: {
    run: {
      container: {
        image: 'img', name: 'fixed', command: 'cat', stdin: '${ . }', arguments: ['x'],
        environment: { A: '${ .n }' }, ports: { '80': '18080' }, volumes: { '/data': '/tmp' },
        lifetime: { cleanup: 'always', after: { seconds: 3 } }, pullPolicy: 'always',
      },
      return: 'stderr',
    },
  } }]), { n: 'v' }, { processes });
  assert.equal(containerResult.output, '');
  assert.deepEqual(containers[0], {
    image: 'img', name: 'fixed', command: 'cat', arguments: ['x'], stdin: '{"n":"v"}',
    environment: { A: 'v' }, ports: { '80': '18080' }, volumes: { '/data': '/tmp' },
    pullPolicy: 'always', cleanup: 'always', cleanupAfterMs: 3000,
  });

  const named = await run(doc([{ myRun: {
    run: { container: { image: 'img' } },
  } }]), {}, { processes });
  assert.equal(named.status, 'completed');
  assert.match(containers[1]!.name, /^run-doc-[0-9a-f-]{36}\.test-myRun$/);
  assert.equal(containers[1]!.command, null);
  assert.deepEqual(containers[1]!.arguments, []);
  assert.equal(containers[1]!.stdin, null);

  const badName = await run(doc([{ t: {
    run: { container: { image: 'img', name: '${ .n }' } },
  } }]), { n: 5 }, { processes });
  assert.equal(badName.status, 'failed');
  assert.equal(badName.fault!.type, WORKFLOW_ERRORS.OWS_RUNTIME);
  assert.equal(badName.fault!.title, 'container name must resolve to a non-empty string');
  const emptyName = await run(doc([{ t: {
    run: { container: { image: 'img', name: '${ .n }' } },
  } }]), { n: '' }, { processes });
  assert.equal(emptyName.fault!.title, 'container name must resolve to a non-empty string');

  const noStdin = await run(doc([{ t: {
    run: { script: { language: 'js', code: 'x', stdin: '${ .missing }' } },
  } }]), {}, { processes });
  assert.equal(noStdin.status, 'completed');
  assert.equal(scripts[1]!.stdin, null);

  const badEnv = await run(doc([{ t: {
    run: { shell: { command: 'x', environment: { KEY: '${ .n}' } } },
  } }]), { n: 5 }, { processes });
  assert.equal(badEnv.status, 'failed');
  assert.equal(badEnv.fault!.title, 'environment KEY must resolve to a string');
});

test('run maps return modes and treats non-zero exits as faults unless inspected', async () => {
  const failing = stubRuntime({
    shell: async () => ({ code: 2, stdout: 'out', stderr: 'err' }),
  });
  const mode = (returnMode: string): Promise<OwsRunResult> => run(doc([{ t: {
    run: { shell: { command: 'x' }, return: returnMode },
  } }]), {}, { processes: failing });

  const stdout = await mode('stdout');
  assert.equal(stdout.status, 'failed');
  assert.equal(stdout.fault!.type, WORKFLOW_ERRORS.OWS_RUNTIME);
  assert.equal(stdout.fault!.title, 'run process exited with code 2');
  assert.equal(stdout.fault!.instance, '/do/0/t');

  const stderr = await mode('stderr');
  assert.equal(stderr.status, 'failed');
  assert.equal(stderr.fault!.title, 'run process exited with code 2');

  assert.equal((await mode('none')).status, 'failed');
  assert.equal((await mode('code')).output, 2);
  assert.deepEqual((await mode('all')).output, { code: 2, stdout: 'out', stderr: 'err' });

  const ok = stubRuntime({ shell: async () => ({ code: 0, stdout: 'o', stderr: 'e' }) });
  const results: unknown[] = [];
  for (const returnMode of ['stdout', 'stderr', 'code', 'all', 'none']) {
    results.push((await run(doc([{ t: {
      run: { shell: { command: 'x' }, return: returnMode },
    } }]), {}, { processes: ok })).output);
  }
  assert.deepEqual(results, ['o', 'e', 0, { code: 0, stdout: 'o', stderr: 'e' }, null]);
});

test('run with await false returns its input while the process settles in the background', async () => {
  let settled = 0;
  const processes = stubRuntime({
    script: async () => {
      settled += 1;
      throw new Error('background failure is contained');
    },
  });
  const result = await run(doc([{ t: {
    run: { script: { language: 'js', code: 'x' }, await: false },
  } }]), { keep: true }, { processes });
  await new Promise((resolve) => { setTimeout(resolve, 10); });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, { keep: true });
  assert.equal(settled, 1);
});

test('run.workflow resolves, compiles and merges child workflows with a nesting limit', async () => {
  const childRaw = doc([{ mark: { set: { seen: '${ .payload }' } } }, { echo: { set: '${ . }' } }]);
  childRaw.document = { ...header('child'), namespace: 'lib' };
  const rawResult = await run(doc([{ t: {
    run: { workflow: { namespace: 'lib', name: 'child', version: '1.0.0', input: '${ . }' } },
  } }]), { payload: 'p' }, {
    resolveWorkflow: (ref) => {
      assert.deepEqual(ref, { namespace: 'lib', name: 'child', version: '1.0.0' });
      return childRaw;
    },
  });
  assert.equal(rawResult.status, 'completed');
  assert.deepEqual(rawResult.output, { seen: 'p' });
  assert.equal(rawResult.trace.some((entry) => entry.task === 'echo' && entry.path.includes('/do/0/t/run/workflow/1/echo')), true);

  const compiledChild = compileOpenWorkflowDocument(childRaw);
  const compiledResult = await run(doc([{ t: {
    run: { workflow: { namespace: 'lib', name: 'child', version: '1.0.0' } },
  } }]), { payload: 'q' }, { resolveWorkflow: () => compiledChild });
  assert.equal(compiledResult.status, 'completed');
  assert.deepEqual(compiledResult.output, { seen: null });

  const missing = await run(doc([{ t: {
    run: { workflow: { namespace: 'lib', name: 'missing', version: '1.0.0' } },
  } }]), {}, {});
  assert.equal(missing.status, 'failed');
  assert.equal(missing.fault!.type, WORKFLOW_ERRORS.TOOL_UNRESOLVED);
  assert.equal(missing.fault!.title, 'unknown workflow lib/missing@1.0.0');

  const nullResolver = await run(doc([{ t: {
    run: { workflow: { namespace: 'lib', name: 'missing', version: '1.0.0' } },
  } }]), {}, { resolveWorkflow: () => null });
  assert.equal(nullResolver.status, 'failed');
  assert.equal(nullResolver.fault!.type, WORKFLOW_ERRORS.TOOL_UNRESOLVED);

  const nested = doc([{ again: { run: { workflow: { namespace: 'loop', name: 'self', version: '1.0.0' } } } }]);
  nested.document = { ...header('self'), namespace: 'loop' };
  const tooDeep = await run(nested, {}, { resolveWorkflow: () => nested });
  assert.equal(tooDeep.status, 'failed');
  assert.match(tooDeep.fault!.title, /nesting limit exceeded/);

  const singleChild = doc([{ mark: { set: { ok: true } } }]);
  singleChild.document = { ...header('single'), namespace: 'lib' };
  const budget = await run(doc([{ t: {
    run: { workflow: { namespace: 'lib', name: 'single', version: '1.0.0' } },
  } }]), {}, { resolveWorkflow: () => singleChild, maxSteps: 1 });
  assert.equal(budget.status, 'failed');
  assert.equal(budget.fault!.title, 'open workflow step limit exceeded');

  const emittingChild = doc([{ notify: { emit: { event: { type: 'child.notified', data: '${ . }' } } } }]);
  emittingChild.document = { ...header('emitting'), namespace: 'lib' };
  const emitted = await run(doc([{ t: {
    run: { workflow: { namespace: 'lib', name: 'emitting', version: '1.0.0' } },
  } }]), { v: 1 }, { resolveWorkflow: () => emittingChild });
  assert.equal(emitted.status, 'completed');
  assert.equal(emitted.events.length, 1);
  assert.equal(emitted.events[0]!.type, 'child.notified');
});

test('real shell tasks run through /bin/sh with stdin, arguments, environment and directory', async () => {
  const result = await run(doc([{ t: {
    run: {
      shell: {
        command: 'input=$(cat); echo "in=$input arg=$1 env=$FOO dir=$(pwd)"',
        arguments: ['A'], stdin: '${ .msg }', directory: '/tmp', environment: { FOO: 'bar' },
      },
      return: 'all',
    },
  } }]), { msg: 'hi' });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, {
    code: 0, stdout: 'in=hi arg=A env=bar dir=/tmp\n', stderr: '',
  });

  const stderr = await run(doc([{ t: {
    run: { shell: { command: 'echo err >&2; exit 3' }, return: 'all' },
  } }]));
  assert.deepEqual(stderr.output, { code: 3, stdout: '', stderr: 'err\n' });

  const failed = await run(doc([{ t: { run: { shell: { command: 'echo nope >&2; exit 3' } } } }]));
  assert.equal(failed.status, 'failed');
  assert.equal(failed.fault!.title, 'run process exited with code 3');

  const signaled = await run(doc([{ t: {
    run: { shell: { command: 'kill -TERM $$' }, return: 'code' },
  } }]));
  assert.equal(signaled.status, 'completed');
  assert.equal(signaled.output, 1);

  const missingPython = await run(doc([{ t: {
    run: { script: { language: 'python', code: 'print(1)', environment: { PATH: '/nonexistent' } } },
  } }]));
  assert.equal(missingPython.status, 'failed');
  assert.equal(missingPython.fault!.type, WORKFLOW_ERRORS.OWS_RUNTIME);
});

test('real js and python scripts receive arguments, stdin and environment', async () => {
  const js = await run(doc([{ t: {
    run: {
      script: {
        language: 'js',
        stdin: 'Hello Workflow',
        environment: { foo: 'bar' },
        arguments: { arg: 'hello' },
        code: [
          'console.log(readLine());',
          'console.log(arg);',
          'console.log(process.env.foo);',
        ].join('\n'),
      },
    },
  } }]));
  assert.equal(js.status, 'completed');
  assert.equal(js.output, 'Hello Workflow\nhello\nbar\n');

  const lines = await run(doc([{ t: {
    run: {
      script: { language: 'js', stdin: 'first\nsecond', code: 'console.log(readLine()); console.log(readLine());' },
    },
  } }]));
  assert.equal(lines.output, 'first\nsecond\n');

  const jsExit = await run(doc([{ t: {
    run: { script: { language: 'js', code: 'process.exit(4)' }, return: 'code' },
  } }]));
  assert.equal(jsExit.output, 4);

  const jsUndefined = await run(doc([{ t: {
    run: { script: { language: 'js', code: 'console.log(missing)', arguments: { missing: '${ .missing }' } } },
  } }]));
  assert.equal(jsUndefined.output, 'null\n');

  const python = await run(doc([{ t: {
    run: {
      script: {
        language: 'python',
        stdin: 'pystdin',
        environment: { foo: 'bar' },
        arguments: { value: 'v', count: 3 },
        code: [
          'print(readLine())',
          'print(value)',
          'print(count)',
          'import os',
          'print(os.environ["foo"])',
        ].join('\n'),
      },
    },
  } }]));
  assert.equal(python.status, 'completed');
  assert.equal(python.output, 'pystdin\nv\n3\nbar\n');

  const pythonUndefined = await run(doc([{ t: {
    run: { script: { language: 'python', code: 'print(missing)', arguments: { missing: '${ .missing }' } } },
  } }]));
  assert.equal(pythonUndefined.output, 'None\n');
});

test('process runtime binds explicit undefined script arguments as null', async () => {
  const runtime = createProcessRuntime();
  const js = await runtime.script({
    language: 'js', code: 'console.log(missing)', stdin: null,
    arguments: { missing: undefined }, environment: {},
  });
  assert.equal(js.code, 0);
  assert.equal(js.stdout, 'null\n');
  const python = await runtime.script({
    language: 'python', code: 'print(missing)', stdin: null,
    arguments: { missing: undefined }, environment: {},
  });
  assert.equal(python.code, 0);
  assert.equal(python.stdout, 'None\n');
});
