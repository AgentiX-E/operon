import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileOpenWorkflowDocument, runOpenWorkflowDocument, validateOpenWorkflowDocument,
  WORKFLOW_ERRORS, WorkflowError, OWS_SCHEMA,
} from '../../dist/workflow/index.js';
import type {
  FunctionRegistry, OwsCompiled, OwsRunOptions, OwsRunResult, OwsTask,
} from '../../dist/workflow/index.js';

const header = (name = 'reusable'): Record<string, unknown> => ({
  dsl: '1.1.0', namespace: 'ns', name, version: '1.0.0',
});
const doc = (doTasks: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  document: header(), do: doTasks, ...extra,
});
const useDoc = (use: unknown, doTasks: unknown = []): Record<string, unknown> => doc(doTasks, { use });
const run = (
  raw: unknown,
  input: unknown = {},
  functions: FunctionRegistry = {},
  options: Omit<OwsRunOptions, 'functions'> = {},
): Promise<OwsRunResult> =>
  runOpenWorkflowDocument(compileOpenWorkflowDocument(raw), input, { functions, ...options });
const plain = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
const issuesOf = (raw: unknown): ReturnType<typeof validateOpenWorkflowDocument>['issues'] =>
  validateOpenWorkflowDocument(raw).issues;
const hasIssue = (raw: unknown, path: string, fragment: string): boolean =>
  issuesOf(raw).some((entry) => entry.path === path && entry.message.includes(fragment));

test('use section validates reusable retries, errors, functions, authentications and secrets', () => {
  assert.equal(hasIssue(doc([], { use: 5 }), '/use', 'use must be an object'), true);
  assert.equal(hasIssue(useDoc({ bogus: 1 }), '/use/bogus', 'unknown use field bogus'), true);
  for (const key of ['catalogs', 'timeouts']) {
    const raw = useDoc({ [key]: [] });
    assert.equal(hasIssue(raw, `/use/${key}`, `use.${key} is not supported`), true);
    assert.deepEqual(validateOpenWorkflowDocument(raw).unsupported, [key]);
  }

  assert.equal(hasIssue(useDoc({ secrets: 'nope' }), '/use/secrets', 'must be an array of names'), true);
  assert.equal(hasIssue(useDoc({ secrets: [5] }), '/use/secrets/0', 'secret name must be a non-empty string'), true);
  assert.equal(hasIssue(useDoc({ secrets: [''] }), '/use/secrets/0', 'secret name must be a non-empty string'), true);
  assert.equal(hasIssue(useDoc({ secrets: ['a', 'a'] }), '/use/secrets/1', 'duplicate secret a'), true);
  assert.deepEqual(compileOpenWorkflowDocument(useDoc({ secrets: ['a', 'b'] })).use.secrets, ['a', 'b']);

  assert.equal(hasIssue(useDoc({ retries: 5 }), '/use/retries', 'map of retry policies'), true);
  assert.equal(hasIssue(useDoc({ retries: { a: 5 } }), '/use/retries/a', 'retry policy object'), true);
  assert.equal(hasIssue(useDoc({ retries: { a: 'b' } }), '/use/retries/a', 'retry policy b is not defined in use.retries'), true);
  const retryPlan = compileOpenWorkflowDocument(useDoc({ retries: { a: { delay: { seconds: 1 } } } }));
  assert.equal(retryPlan.use.retries.a?.delayMs, 1000);

  assert.equal(hasIssue(useDoc({ errors: 5 }), '/use/errors', 'map of error definitions'), true);
  assert.equal(hasIssue(useDoc({ errors: { e: 5 } }), '/use/errors/e', 'error definition must be an object'), true);
  assert.equal(hasIssue(useDoc({ errors: { e: { bogus: 1, type: 'E' } } }), '/use/errors/e/bogus', 'unknown error field bogus'), true);
  assert.equal(hasIssue(useDoc({ errors: { e: { type: '' } } }), '/use/errors/e/type', 'error type must be a non-empty string'), true);
  assert.equal(hasIssue(useDoc({ errors: { e: { type: 'E', status: 'x' } } }), '/use/errors/e/status', 'error status must be a number'), true);
  assert.equal(hasIssue(useDoc({ errors: { e: { type: 'E', title: 5 } } }), '/use/errors/e/title', 'error title must be a string'), true);
  const errorPlan = compileOpenWorkflowDocument(useDoc({ errors: { e: { type: 'E' } } }));
  assert.deepEqual(errorPlan.use.errors.e, { type: 'E', status: 500, title: 'E', detail: null });

  assert.equal(hasIssue(useDoc({ functions: 5 }), '/use/functions', 'map of function definitions'), true);
  assert.equal(hasIssue(useDoc({ functions: { f: 5 } }), '/use/functions/f', 'function definition must be an object'), true);
  assert.equal(hasIssue(useDoc({ functions: { f: { call: 'http', output: {} } } }), '/use/functions/f/output', 'unknown function field output'), true);
  assert.equal(hasIssue(useDoc({ functions: { f: { call: 5 } } }), '/use/functions/f/call', 'function call must name a function'), true);
  assert.equal(hasIssue(useDoc({ functions: { f: { call: 'http', input: 5 } } }), '/use/functions/f/input', 'function input must be an object'), true);
  assert.equal(hasIssue(useDoc({ functions: { f: { call: 'http', input: { bogus: 1 } } } }), '/use/functions/f/input/bogus', 'unknown function input field bogus'), true);
  assert.equal(hasIssue(useDoc({ functions: { f: { call: 'http', input: { schema: 5 } } } }), '/use/functions/f/input/schema', 'function input schema must be an object'), true);
  assert.equal(hasIssue(useDoc({ functions: { f: { call: 'f' } } }), '/use/functions/f/call', 'function f cannot reference another reusable function'), true);
  assert.equal(
    hasIssue(useDoc({ functions: { f: { call: 'g' }, g: { call: 'http' } } }), '/use/functions/f/call', 'cannot reference another reusable function'),
    true,
  );
  const fnPlan = compileOpenWorkflowDocument(useDoc({
    functions: {
      a: { call: 'http', input: { schema: { type: 'object' } }, with: { method: 'get' } },
      b: { call: 'http', input: {} },
    },
  }));
  assert.deepEqual(fnPlan.use.functions.b?.args, []);
  assert.equal(fnPlan.use.functions.a?.call, 'http');

  assert.equal(hasIssue(useDoc({ authentications: 5 }), '/use/authentications', 'map of authentication definitions'), true);
  assert.equal(hasIssue(useDoc({ authentications: { a: 5 } }), '/use/authentications/a', 'authentication definition must be an object'), true);
  assert.equal(hasIssue(useDoc({ authentications: { a: { use: 'b' } } }), '/use/authentications/a/use', 'use is not allowed'), true);
  assert.equal(hasIssue(useDoc({ authentications: { a: { bogus: {} } } }), '/use/authentications/a/bogus', 'unknown authentication scheme bogus'), true);
  assert.equal(hasIssue(useDoc({ authentications: { a: {} } }), '/use/authentications/a', 'must declare exactly one scheme'), true);
  assert.equal(hasIssue(useDoc({ authentications: { a: { bearer: {}, basic: {} } } }), '/use/authentications/a', 'must declare exactly one scheme'), true);
  assert.equal(hasIssue(useDoc({ authentications: { a: { bearer: 5 } } }), '/use/authentications/a/bearer', 'authentication scheme must be an object'), true);
  assert.equal(hasIssue(useDoc({ authentications: { a: { bearer: { token: 't', extra: 1 } } } }), '/use/authentications/a/bearer/extra', 'unknown bearer authentication field extra'), true);
  assert.equal(hasIssue(useDoc({ authentications: { a: { bearer: { use: 5 } } } }), '/use/authentications/a/bearer/use', 'authentication use must name a secret'), true);
  assert.equal(hasIssue(useDoc({ authentications: { a: { bearer: { use: '' } } } }), '/use/authentications/a/bearer/use', 'authentication use must name a secret'), true);
  assert.equal(hasIssue(useDoc({ authentications: { a: { bearer: { use: 'nope' } } } }), '/use/authentications/a/bearer/use', 'secret nope is not declared in use.secrets'), true);
  assert.equal(hasIssue(useDoc({ authentications: { a: { bearer: {} } } }), '/use/authentications/a/bearer/token', 'bearer authentication requires token'), true);
  assert.equal(hasIssue(useDoc({ authentications: { a: { basic: {} } } }), '/use/authentications/a/basic/username', 'basic authentication requires username'), true);
  assert.equal(hasIssue(useDoc({ authentications: { a: { basic: {} } } }), '/use/authentications/a/basic/password', 'basic authentication requires password'), true);
  assert.equal(hasIssue(useDoc({ authentications: { a: { digest: {} } } }), '/use/authentications/a/digest/username', 'digest authentication requires username'), true);
  assert.equal(hasIssue(useDoc({ authentications: { a: { digest: { username: 'u' } } } }), '/use/authentications/a/digest/password', 'digest authentication requires password'), true);
  assert.equal(hasIssue(useDoc({ authentications: { a: { oauth2: {} } } }), '/use/authentications/a/oauth2/authority', 'oauth2 authentication requires authority'), true);
  assert.equal(hasIssue(useDoc({ authentications: { a: { oidc: {} } } }), '/use/authentications/a/oidc/authority', 'oidc authentication requires authority'), true);

  assert.equal(hasIssue(doc([{ r: { raise: { error: '', bogus: 1 } } }]), '/do/0/r/raise/bogus', 'unknown raise field bogus'), true);
  assert.equal(hasIssue(doc([{ r: { raise: { error: '' } } }]), '/do/0/r/raise/error', 'error reference must be a non-empty string'), true);
  assert.equal(hasIssue(doc([{ r: { raise: { error: 'missing' } } }]), '/do/0/r/raise/error', 'error missing is not defined in use.errors'), true);

  const authPlan = compileOpenWorkflowDocument(useDoc({
    secrets: ['sec'],
    authentications: {
      bearer: { bearer: { token: '${ .token }' } },
      basic: { basic: { username: 'u', password: '${ .p }' } },
      digest: { digest: { username: 'u', password: 'p' } },
      oauth2: { oauth2: { authority: 'https://auth.test', grant: 'client_credentials' } },
      oidc: { oidc: { authority: 'https://auth.test' } },
      fromSecret: { basic: { use: 'sec' } },
    },
  }));
  assert.equal(authPlan.use.authentications.bearer?.scheme, 'bearer');
  assert.equal(authPlan.use.authentications.bearer?.config.length, 1);
  assert.equal(authPlan.use.authentications.fromSecret?.secret, 'sec');
  assert.deepEqual(authPlan.use.authentications.fromSecret?.config, []);
  assert.equal(Object.keys(authPlan.use.authentications).length, 6);
});

test('named retry policies and named errors resolve at runtime', async () => {
  const raw = doc([
    {
      attempt: {
        try: [{ flaky: { call: 'flaky' } }],
        catch: {
          as: 'err',
          retry: 'wait',
          do: [{ recover: { set: { recovered: '${ $err.status }' } } }],
        },
      },
    },
    { raiseDenied: { raise: { error: 'denied' } } },
  ], {
    use: {
      retries: {
        wait: { delay: { seconds: 1 }, backoff: { linear: {} }, limit: { attempt: { count: 3 } } },
      },
      errors: {
        denied: { type: 'E_DENIED', status: 403, title: 'Denied', detail: '${ $workflow.input.why }' },
      },
    },
  });
  const sleeps: number[] = [];
  let t = 0;
  const flaky: FunctionRegistry = {
    flaky: () => {
      if (sleeps.length < 2) {
        const err = new WorkflowError('E_T', 'busy');
        err.status = 503;
        throw err;
      }
      return { ok: true };
    },
  };
  const result = await run(raw, { why: 'policy' }, flaky, {
    sleep: async (milliseconds) => { sleeps.push(milliseconds); t += milliseconds; },
    now: () => new Date(t),
  });
  assert.equal(result.status, 'failed');
  assert.deepEqual(sleeps, [1000, 2000]);
  assert.equal(result.trace.filter((entry) => entry.task === 'attempt' && entry.status === 'retried').length, 2);
  assert.deepEqual(result.fault, {
    type: 'E_DENIED', title: 'Denied', status: 403, instance: '/do/1/raiseDenied', detail: 'policy',
  });
});

test('reusable functions bind their input map and keep the host target', async () => {
  const seen: unknown[] = [];
  const functions: FunctionRegistry = {
    echo: (args, ctx) => {
      seen.push({ args, input: ctx.input });
      return { echoed: args.label };
    },
  };
  const raw = useDoc({
    functions: {
      echoFn: {
        call: 'echo',
        input: { schema: { type: 'object' } },
        with: { label: '${ .name }', nested: { value: '${ .n }', keep: '${ .name }' } },
      },
      ping: { call: 'echo' },
      broken: { call: 'missing' },
    },
  }, [
    { callIt: { call: 'echoFn', with: { name: 'ada', n: 5 } } },
    { pingIt: { call: 'ping' } },
    { brokenIt: { call: 'broken' } },
  ]);
  const result = await run(raw, {}, functions);
  assert.equal(result.status, 'failed');
  assert.equal(result.fault!.type, WORKFLOW_ERRORS.TOOL_UNRESOLVED);
  assert.equal(result.fault!.title, 'unknown function broken');
  assert.equal(result.fault!.instance, '/do/2/brokenIt');
  assert.deepEqual(seen, [
    { args: { label: 'ada', nested: { value: 5, keep: 'ada' } }, input: { name: 'ada', n: 5 } },
    { args: {}, input: {} },
  ]);
});

test('authentication resolution expands references and injects secrets into call arguments only', async () => {
  const captured: Array<Record<string, unknown>> = [];
  const capture: FunctionRegistry = {
    sink: (args) => {
      captured.push(args);
      return null;
    },
  };
  const baseUse = {
    secrets: ['sec', 'token'],
    authentications: {
      reusable: { bearer: { token: '${ .token }' } },
      stored: { bearer: { use: 'token', token: 'explicit' } },
    },
  };
  const callWith = (authentication: unknown, holder = 'endpoint', extra: Record<string, unknown> = {}): Record<string, unknown> =>
    useDoc(baseUse, [{
      callIt: {
        call: 'sink',
        with: { method: 'get', [holder]: { uri: 'https://example.test/x', authentication }, ...extra },
      },
    }]);
  const options = {
    secrets: {
      sec: { authority: 'https://auth.test', grant: 'client_credentials' },
      token: { token: 'from-secret' },
      textToken: 'raw-token',
      pair: { password: 'p' },
    },
  };

  const inline = await run(callWith({ bearer: { token: '${ .token }' } }), { token: 'abc' }, capture);
  assert.equal(inline.status, 'completed');
  assert.deepEqual(
    (captured.at(-1)!.endpoint as { authentication: unknown }).authentication,
    { bearer: { token: 'abc' } },
  );

  const referenced = await run(callWith({ use: 'reusable' }), { token: 'xyz' }, capture);
  assert.equal(referenced.status, 'completed');
  assert.deepEqual(
    (captured.at(-1)!.endpoint as { authentication: unknown }).authentication,
    { bearer: { token: 'xyz' } },
  );

  const stored = await run(callWith({ use: 'stored' }), {}, capture, options);
  assert.equal(stored.status, 'completed');
  assert.deepEqual(
    (captured.at(-1)!.endpoint as { authentication: unknown }).authentication,
    { bearer: { token: 'explicit' } },
  );

  const secretScheme = await run(callWith({ oauth2: { use: 'sec' } }), {}, capture, options);
  assert.equal(secretScheme.status, 'completed');
  assert.deepEqual(
    (captured.at(-1)!.endpoint as { authentication: unknown }).authentication,
    { oauth2: { authority: 'https://auth.test', grant: 'client_credentials' } },
  );

  const stringBearer = await run(callWith({ bearer: { use: 'textToken' } }), {}, capture, options);
  assert.equal(stringBearer.status, 'completed');
  assert.deepEqual(
    (captured.at(-1)!.endpoint as { authentication: unknown }).authentication,
    { bearer: { token: 'raw-token' } },
  );

  const merged = await run(callWith({ basic: { use: 'pair', username: 'u' } }), {}, capture, options);
  assert.equal(merged.status, 'completed');
  assert.deepEqual(
    (captured.at(-1)!.endpoint as { authentication: unknown }).authentication,
    { basic: { password: 'p', username: 'u' } },
  );

  const passthrough = await run(callWith({ custom: 'kept', bearer: 'raw', use: 5 }), {}, capture);
  assert.equal(passthrough.status, 'completed');
  assert.deepEqual(
    (captured.at(-1)!.endpoint as { authentication: unknown }).authentication,
    { custom: 'kept', bearer: 'raw', use: 5 },
  );

  const documentAuth = await run(callWith({ use: 'reusable' }, 'document'), { token: 'doc' }, capture);
  assert.equal(documentAuth.status, 'completed');
  assert.deepEqual(
    (captured.at(-1)!.document as { authentication: unknown }).authentication,
    { bearer: { token: 'doc' } },
  );

  const thirdPartyToken = await run(
    useDoc({ secrets: ['token'] }, [{ callIt: { call: 'sink', with: { method: 'get', endpoint: { uri: 'https://x.test', authentication: { use: 'stored' } } } } }]),
    {},
    capture,
    options,
  );
  assert.equal(thirdPartyToken.status, 'failed');
  assert.equal(thirdPartyToken.fault!.title, 'unknown authentication stored');

  const unknown = await run(callWith({ use: 'missing' }), {}, capture);
  assert.equal(unknown.status, 'failed');
  assert.equal(unknown.fault!.type, WORKFLOW_ERRORS.OWS_RUNTIME);
  assert.equal(unknown.fault!.title, 'unknown authentication missing');

  const missingSecret = await run(callWith({ oauth2: { use: 'sec' } }), {}, capture);
  assert.equal(missingSecret.status, 'failed');
  assert.equal(missingSecret.fault!.title, 'secret sec is not available');

  const wrongShape = await run(callWith({ oauth2: { use: 'textToken' } }), {}, capture, options);
  assert.equal(wrongShape.status, 'failed');
  assert.equal(wrongShape.fault!.title, 'secret textToken must resolve to an object for oauth2 authentication');

  const opaqueAuth = await run(callWith('weird'), {}, capture);
  assert.equal(opaqueAuth.status, 'completed');
  assert.equal(plain(captured.at(-1)!.endpoint).authentication, 'weird');

  const noAuth = await run(useDoc({}, [{ callIt: { call: 'sink', with: { method: 'get', endpoint: { uri: 'https://x.test' } } } }]), {}, capture);
  assert.equal(noAuth.status, 'completed');
  assert.deepEqual(captured.at(-1), { method: 'get', endpoint: { uri: 'https://x.test' } });
});

test('compiled documents require a use table and the digest covers reusable components', async () => {
  await assert.rejects(
    () => runOpenWorkflowDocument({ schema: OWS_SCHEMA, tasks: [], use: null } as unknown as OwsCompiled),
    (err: unknown) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.OWS_INVALID,
  );
  const plain = compileOpenWorkflowDocument(useDoc({}, [{ s: { set: { a: 1 } } }]));
  const withUse = compileOpenWorkflowDocument(useDoc({
    retries: { r: { delay: { seconds: 1 } } },
    errors: { e: { type: 'E' } },
  }, [{ s: { set: { a: 1 } } }]));
  assert.equal(plain.digest, compileOpenWorkflowDocument(useDoc({}, [{ s: { set: { a: 1 } } }])).digest);
  assert.notEqual(plain.digest, withUse.digest);
  const task = withUse.tasks[0] as OwsTask;
  assert.equal(task.kind, 'set');
});
