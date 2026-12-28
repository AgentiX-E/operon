import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileOpenWorkflowDocument, runOpenWorkflowDocument, validateOpenWorkflowDocument,
  OWS_DEFAULTS, OWS_SCHEMA, OWS_SUPPORTED_KINDS, OWS_UNSUPPORTED_KINDS, OWS_VERSION,
  WORKFLOW_ERRORS, WorkflowError,
} from '../dist/index.js';
import type {
  FunctionRegistry, OwsCompiled, OwsExpr, OwsRunOptions, OwsRunResult, OwsTask, OwsValue,
} from '../dist/index.js';

const header = { dsl: '1.1.0', namespace: 'test', name: 'ows', version: '1.0.0' };
const doc = (doTasks: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  document: { ...header }, do: doTasks, ...extra,
});
const setDoc = (bindings: Record<string, unknown>): Record<string, unknown> => doc([{ setter: { set: bindings } }]);
const issuesOf = (raw: unknown) => validateOpenWorkflowDocument(raw).issues;
const hasIssue = (raw: unknown, path: string, code: string, fragment = ''): boolean => {
  const issues = issuesOf(raw);
  return issues.some((entry) => entry.path === path && entry.code === code && entry.message.includes(fragment));
};
const exprOf = (raw: string): OwsExpr => {
  const plan = compileOpenWorkflowDocument(setDoc({ v: raw }));
  const task = plan.tasks[0] as OwsTask & { bindings: Array<readonly [string, OwsValue]> };
  return task.bindings[0]![1] as OwsExpr;
};
const runExpr = async (expr: string, input: unknown = {}): Promise<unknown> => {
  const result = await runOpenWorkflowDocument(compileOpenWorkflowDocument(setDoc({ v: expr })), input);
  assert.equal(result.status, 'completed');
  return (result.output as Record<string, unknown>).v;
};
const run = async (
  raw: unknown,
  input: unknown = {},
  functions: FunctionRegistry = {},
  options: Omit<OwsRunOptions, 'functions'> = {},
): Promise<OwsRunResult> => runOpenWorkflowDocument(compileOpenWorkflowDocument(raw), input, { functions, ...options });

test('constants and document header validation cover every envelope defect', () => {
  assert.equal(OWS_VERSION, '1.1.0');
  assert.equal(OWS_SCHEMA, 'operon.workflow.ows-document/v1');
  assert.equal(OWS_DEFAULTS.maxSteps, 10000);
  assert.deepEqual([...OWS_SUPPORTED_KINDS], ['call', 'do', 'emit', 'for', 'raise', 'set', 'switch', 'try']);
  assert.deepEqual([...OWS_UNSUPPORTED_KINDS], ['fork', 'listen', 'run', 'wait']);

  assert.equal(issuesOf(null)[0]!.path, '/');
  assert.equal(issuesOf(null)[0]!.message, 'document must be an object');
  assert.ok(hasIssue(doc([], { foo: 1 }), '/foo', WORKFLOW_ERRORS.OWS_INVALID, 'unknown top-level field'));

  for (const key of ['use', 'schedule', 'timeout']) {
    const raw = doc([], { [key]: {} });
    assert.ok(hasIssue(raw, `/${key}`, WORKFLOW_ERRORS.OWS_UNSUPPORTED, `workflow-level ${key} is not supported`));
    assert.deepEqual(validateOpenWorkflowDocument(raw).unsupported, [key]);
  }

  const badDocs: Array<[unknown, string, string]> = [
    [{ do: [] }, '/document', 'document header must be an object'],
    [{ document: { ...header, extra: 1 }, do: [] }, '/document/extra', 'unknown document field extra'],
    [{ document: { ...header, dsl: '1.0.0' }, do: [] }, '/document/dsl', 'document.dsl must be 1.1.0'],
    [{ document: { ...header, namespace: '' }, do: [] }, '/document/namespace', 'document.namespace must be a non-empty string'],
    [{ document: { ...header, name: 5 }, do: [] }, '/document/name', 'document.name must be a non-empty string'],
    [{ document: { ...header, version: '' }, do: [] }, '/document/version', 'document.version must be a non-empty string'],
    [{ document: { ...header } }, '/do', 'do is required'],
  ];
  for (const [raw, path, message] of badDocs) {
    assert.ok(hasIssue(raw, path, WORKFLOW_ERRORS.OWS_INVALID, message), `${path} ${message}`);
  }

  const plan = compileOpenWorkflowDocument(doc([], { input: { schema: { type: 'object' } } }));
  assert.equal(plan.schema, OWS_SCHEMA);
  assert.deepEqual(plan.document, header);
  assert.deepEqual(plan.tasks, []);
  assert.equal(typeof plan.digest, 'string');
  assert.equal(compileOpenWorkflowDocument(doc([])).digest, plan.digest);

  assert.throws(
    () => compileOpenWorkflowDocument({ document: header }),
    (err: unknown) => err instanceof WorkflowError
      && err.code === WORKFLOW_ERRORS.OWS_INVALID
      && (err.details.path as string) === '/do',
  );
});

test('task list and task entry structure diagnostics', () => {
  assert.ok(hasIssue(doc('nope'), '/do', WORKFLOW_ERRORS.OWS_INVALID, 'task list must be an array'));
  assert.ok(hasIssue(doc([null]), '/do/0', WORKFLOW_ERRORS.OWS_INVALID, 'task entry must be an object'));
  assert.ok(hasIssue(doc([{}]), '/do/0', WORKFLOW_ERRORS.OWS_INVALID, 'exactly one task name'));
  assert.ok(hasIssue(doc([{ a: {}, b: {} }]), '/do/0', WORKFLOW_ERRORS.OWS_INVALID, 'exactly one task name'));
  assert.ok(hasIssue(doc([{ a: 5 }]), '/do/0/a', WORKFLOW_ERRORS.OWS_INVALID, 'task body must be an object'));
  assert.ok(hasIssue(
    doc([{ a: { set: { v: 1 } } }, { a: { set: { v: 2 } } }]),
    '/do/1', WORKFLOW_ERRORS.OWS_INVALID, 'duplicate task name a',
  ));
  assert.ok(hasIssue(doc([{ a: {} }]), '/do/0/a', WORKFLOW_ERRORS.OWS_INVALID, 'no recognised kind'));
  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, call: 'x' } }]), '/do/0/a', WORKFLOW_ERRORS.OWS_INVALID, 'multiple kinds'));
  for (const kind of OWS_UNSUPPORTED_KINDS) {
    const raw = doc([{ a: { [kind]: {} } }]);
    assert.ok(hasIssue(raw, `/do/0/a/${kind}`, WORKFLOW_ERRORS.OWS_UNSUPPORTED, `task kind ${kind} is not supported`));
    assert.deepEqual(validateOpenWorkflowDocument(raw).unsupported, [kind]);
  }
  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, metadata: {} } }]), '/do/0/a/metadata', WORKFLOW_ERRORS.OWS_UNSUPPORTED, 'task field metadata'));
  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, bogus: 1 } }]), '/do/0/a/bogus', WORKFLOW_ERRORS.OWS_INVALID, 'unknown task field bogus'));
  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, input: 5 } }]), '/do/0/a/input', WORKFLOW_ERRORS.OWS_INVALID, 'input must be an object'));
  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, input: { schema: 5 } } }]), '/do/0/a/input/schema', WORKFLOW_ERRORS.OWS_INVALID, 'input schema must be an object'));
  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, input: { bogus: 1 } } }]), '/do/0/a/input/bogus', WORKFLOW_ERRORS.OWS_INVALID, 'unknown input field bogus'));
  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, export: 5 } }]), '/do/0/a/export', WORKFLOW_ERRORS.OWS_INVALID, 'export must be an object'));
  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, export: { schema: 5 } } }]), '/do/0/a/export/schema', WORKFLOW_ERRORS.OWS_INVALID, 'export schema must be an object'));
  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, export: { bogus: 1 } } }]), '/do/0/a/export/bogus', WORKFLOW_ERRORS.OWS_INVALID, 'unknown export field bogus'));
  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, export: {} } }]), '/do/0/a/export', WORKFLOW_ERRORS.OWS_INVALID, 'export must declare as'));
  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, export: { as: 5 } } }]), '/do/0/a/export/as', WORKFLOW_ERRORS.OWS_INVALID, 'export.as must be a string or object'));
});

test('set, call and output shapes validate and compile', () => {
  assert.ok(hasIssue(doc([{ a: { set: 5 } }]), '/do/0/a/set', WORKFLOW_ERRORS.OWS_INVALID, 'object of bindings'));
  assert.ok(hasIssue(doc([{ a: { set: '${  }' } }]), '/do/0/a/set', WORKFLOW_ERRORS.OWS_EXPRESSION, 'expression is empty'));
  assert.ok(hasIssue(doc([{ a: { set: [1] } }]), '/do/0/a/set', WORKFLOW_ERRORS.OWS_INVALID, 'set must be an object of bindings'));
  assert.ok(hasIssue(doc([{ a: { call: 5 } }]), '/do/0/a/call', WORKFLOW_ERRORS.OWS_INVALID, 'call must name a function'));
  assert.ok(hasIssue(doc([{ a: { call: '' } }]), '/do/0/a/call', WORKFLOW_ERRORS.OWS_INVALID, 'call must name a function'));
  assert.ok(hasIssue(doc([{ a: { call: 'f', with: 5 } }]), '/do/0/a/with', WORKFLOW_ERRORS.OWS_INVALID, 'named values'));

  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, output: 5 } }]), '/do/0/a/output', WORKFLOW_ERRORS.OWS_INVALID, 'output must be an object'));
  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, output: { as: '.x', extra: 1 } } }]), '/do/0/a/output/extra', WORKFLOW_ERRORS.OWS_INVALID, 'unknown output field'));
  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, output: {} } }]), '/do/0/a/output', WORKFLOW_ERRORS.OWS_INVALID, 'output must declare as'));
  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, output: { as: '.x', schema: 5 } } }]), '/do/0/a/output/schema', WORKFLOW_ERRORS.OWS_INVALID, 'output schema must be an object'));
  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, output: { as: 5 } } }]), '/do/0/a/output/as', WORKFLOW_ERRORS.OWS_INVALID, 'as filter must be a string or object'));
  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, if: 5 } }]), '/do/0/a/if', WORKFLOW_ERRORS.OWS_INVALID, 'expression must be a string'));

  const plan = compileOpenWorkflowDocument(doc([
    { a: { call: 'noop', with: { n: 1 }, output: { as: '.n' } } },
    { b: { set: { x: [1, true, null, 'plain', { nested: '${ .k }' }] } } },
  ]));
  const call = plan.tasks[0] as OwsTask & { kind: 'call'; target: string; args: Array<readonly [string, OwsValue]> };
  assert.equal(call.kind, 'call');
  assert.equal(call.target, 'noop');
  assert.equal(call.args.length, 1);
  assert.deepEqual(call.output, { kind: 'path', base: 'dot', segments: ['n'] });
  const set = plan.tasks[1] as OwsTask & { kind: 'set'; bindings: Array<readonly [string, OwsValue]> };
  const list = set.bindings[0]![1] as OwsValue & { kind: 'array' };
  assert.deepEqual(list.items.map((item) => item.kind), ['literal', 'literal', 'literal', 'literal', 'object']);
  const nested = list.items[4] as OwsValue & { kind: 'object' };
  assert.deepEqual(nested.entries[0]![1], { kind: 'path', base: 'dot', segments: ['k'] });
});

test('value parsing rejects malformed JSON data and interpolation', () => {
  const fn = () => 1;
  assert.ok(hasIssue(setDoc({ v: fn }), '/do/0/setter/set/v', WORKFLOW_ERRORS.OWS_INVALID, 'must be JSON data'));
  assert.ok(hasIssue(setDoc({ v: 'hi ${ .x }' }), '/do/0/setter/set/v', WORKFLOW_ERRORS.OWS_EXPRESSION, 'string interpolation'));
  assert.ok(hasIssue(setDoc({ v: 'path \\( .x )' }), '/do/0/setter/set/v', WORKFLOW_ERRORS.OWS_EXPRESSION, 'string interpolation'));
  assert.ok(hasIssue(setDoc({ v: { a: fn } }), '/do/0/setter/set/v/a', WORKFLOW_ERRORS.OWS_INVALID, 'must be JSON data'));
  assert.ok(hasIssue(setDoc({ v: [fn] }), '/do/0/setter/set/v/0', WORKFLOW_ERRORS.OWS_INVALID, 'must be JSON data'));

  const nestedInvalid = setDoc({ list: [1, fn], obj: { keep: 2, drop: fn } });
  assert.ok(hasIssue(nestedInvalid, '/do/0/setter/set/list/1', WORKFLOW_ERRORS.OWS_INVALID, 'must be JSON data'));
  assert.ok(hasIssue(nestedInvalid, '/do/0/setter/set/obj/drop', WORKFLOW_ERRORS.OWS_INVALID, 'must be JSON data'));
  assert.throws(
    () => compileOpenWorkflowDocument(nestedInvalid),
    (err: unknown) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.OWS_INVALID,
  );
  const withSkipped = doc([{ callIt: { call: 'f', with: { keep: 1, drop: fn } } }]);
  assert.ok(hasIssue(withSkipped, '/do/0/callIt/with/drop', WORKFLOW_ERRORS.OWS_INVALID, 'must be JSON data'));
});

test('expression parser accepts the supported jq subset', () => {
  assert.deepEqual(exprOf('${ .a }'), { kind: 'path', base: 'dot', segments: ['a'] });
  assert.deepEqual(exprOf('${ .a.b[0] }'), { kind: 'path', base: 'dot', segments: ['a', 'b', 0] });
  assert.deepEqual(exprOf('.a'), { kind: 'path', base: 'dot', segments: ['a'] });
  assert.deepEqual(exprOf('${ . }'), { kind: 'path', base: 'dot', segments: [] });
  assert.deepEqual(exprOf('${ .[0] }'), { kind: 'path', base: 'dot', segments: [0] });
  assert.deepEqual(exprOf('${ $input.a }'), { kind: 'path', base: 'input', segments: ['a'] });
  assert.deepEqual(exprOf('${ $context.a }'), { kind: 'path', base: 'context', segments: ['a'] });
  assert.deepEqual(exprOf('${ $error.code }'), { kind: 'path', base: 'context', segments: ['error', 'code'] });
  assert.deepEqual(exprOf('${ "hi" }'), { kind: 'literal', value: 'hi' });
  assert.deepEqual(exprOf("${ 'single' }"), { kind: 'literal', value: 'single' });
  assert.deepEqual(exprOf('${ "a\\"b" }'), { kind: 'literal', value: 'a"b' });
  assert.deepEqual(exprOf('${ 1 }'), { kind: 'literal', value: 1 });
  assert.deepEqual(exprOf('${ -2.5 }'), { kind: 'literal', value: -2.5 });
  assert.deepEqual(exprOf('${ true }'), { kind: 'literal', value: true });
  assert.deepEqual(exprOf('${ false }'), { kind: 'literal', value: false });
  assert.deepEqual(exprOf('${ null }'), { kind: 'literal', value: null });

  for (const op of ['==', '!=', '<=', '>=', '<', '>'] as const) {
    const parsed = exprOf(`\${ .a ${op} 1 }`);
    assert.equal(parsed.kind, 'binary');
    assert.equal((parsed as OwsExpr & { kind: 'binary' }).op, op);
  }
  const logic = exprOf('${ !(.a == 1) and .b == 2 or .c == 3 }');
  assert.equal(logic.kind, 'binary');
  assert.equal((logic as OwsExpr & { kind: 'binary' }).op, 'or');
  const grouped = exprOf('${ (.a == 1 or .b == 2) and !.c }');
  assert.equal((grouped as OwsExpr & { kind: 'binary' }).op, 'and');
});

test('expression parser reports unsupported syntax with the expression tag', () => {
  const bad: Array<[string, string]> = [
    ['${  }', 'expression is empty'],
    ['${ @ }', 'unsupported token at @'],
    ['${ ( }', 'unexpected end of expression'],
    ['${ ( .a }', 'expected closing parenthesis'],
    ['${ "abc }', 'unterminated string literal'],
    ['${ "abc\\}', 'unterminated escape'],
    ['${ ..a }', 'descendant paths are not supported'],
    ['${ .a[0 }', 'expected closing bracket'],
    ['${ .a. }', 'expected path segment'],
    ['${ $ }', 'expected identifier after $'],
    ['${ .a == 1 orx }', 'unsupported trailing input orx'],
    ['${ .a == 1 andy }', 'unsupported trailing input andy'],
    ['${ truex }', 'unsupported token at t'],
  ];
  for (const name of ['secrets', 'task', 'runtime', 'authorization', 'output']) {
    bad.push([`\${ $${name} }`, `unsupported runtime argument $${name}`]);
  }
  for (const [raw, fragment] of bad) {
    const issues = issuesOf(setDoc({ v: raw }));
    assert.equal(issues.length, 1, raw);
    assert.equal(issues[0]!.code, WORKFLOW_ERRORS.OWS_EXPRESSION, raw);
    assert.equal(issues[0]!.feature, 'expression', raw);
    assert.equal(issues[0]!.path, '/do/0/setter/set/v', raw);
    assert.ok(issues[0]!.message.includes(fragment), `${raw} -> ${issues[0]!.message}`);
  }
});

test('switch and flow directive validation', () => {
  const sw = (body: unknown): Record<string, unknown> => doc([
    { router: { switch: body } },
    { target: { set: { hit: true } } },
  ]);
  assert.ok(hasIssue(sw([]), '/do/0/router/switch', WORKFLOW_ERRORS.OWS_INVALID, 'non-empty array'));
  assert.ok(hasIssue(sw({}), '/do/0/router/switch', WORKFLOW_ERRORS.OWS_INVALID, 'non-empty array'));
  assert.ok(hasIssue(sw([1]), '/do/0/router/switch/0', WORKFLOW_ERRORS.OWS_INVALID, 'name exactly one case'));
  assert.ok(hasIssue(sw([{ a: { when: '.x', then: 'target' }, b: {} }]), '/do/0/router/switch/0', WORKFLOW_ERRORS.OWS_INVALID, 'name exactly one case'));
  assert.ok(hasIssue(sw([{ a: 5 }]), '/do/0/router/switch/0/a', WORKFLOW_ERRORS.OWS_INVALID, 'case must be an object'));
  assert.ok(hasIssue(sw([{ a: { when: '.x', then: 'target', bogus: 1 } }]), '/do/0/router/switch/0/a/bogus', WORKFLOW_ERRORS.OWS_INVALID, 'unknown switch case field'));
  assert.ok(hasIssue(sw([{ d: {} }]), '/do/0/router/switch/0/d', WORKFLOW_ERRORS.OWS_INVALID, 'default switch case needs then'));
  assert.ok(hasIssue(
    sw([{ d1: { then: 'target' } }, { d2: { then: 'target' } }]),
    '/do/0/router/switch/1/d2/when', WORKFLOW_ERRORS.OWS_INVALID, 'more than one default case',
  ));
  assert.ok(hasIssue(sw([{ c: { when: '.x' } }]), '/do/0/router/switch/0/c/then', WORKFLOW_ERRORS.OWS_INVALID, 'switch case needs then'));
  assert.ok(hasIssue(sw([{ c: { when: '.x', then: 'ghost' } }]), '/do/0/router/switch/0/c/then', WORKFLOW_ERRORS.OWS_INVALID, 'flow directive ghost is not a task'));
  assert.ok(hasIssue(sw([{ c: { when: 5, then: 'target' } }]), '/do/0/router/switch/0/c/when', WORKFLOW_ERRORS.OWS_INVALID, 'expression must be a string'));

  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, then: 5 } }]), '/do/0/a/then', WORKFLOW_ERRORS.OWS_INVALID, 'flow directive must be a non-empty string'));
  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, then: '' } }]), '/do/0/a/then', WORKFLOW_ERRORS.OWS_INVALID, 'flow directive must be a non-empty string'));
  assert.ok(hasIssue(doc([{ a: { set: { v: 1 }, then: 'ghost' } }]), '/do/0/a/then', WORKFLOW_ERRORS.OWS_INVALID, 'not a task in this scope'));

  for (const directive of ['continue', 'exit', 'end']) {
    const plan = compileOpenWorkflowDocument(doc([{ a: { set: { v: 1 }, then: directive } }]));
    assert.deepEqual((plan.tasks[0] as OwsTask).then, { kind: directive });
  }
  const plan = compileOpenWorkflowDocument(sw([{ c: { when: '.x', then: 'target' } }, { d: { then: 'target' } }]));
  const router = plan.tasks[0] as OwsTask & { kind: 'switch'; cases: readonly unknown[]; fallback: unknown };
  assert.equal(router.cases.length, 1);
  assert.deepEqual(router.fallback, { kind: 'jump', target: 'target' });
});

test('try, for, emit, raise and nested do validation', () => {
  const tryTask = (catchRaw: unknown): Record<string, unknown> => doc([{ t: { try: [{ s: { set: { a: 1 } } }], catch: catchRaw } }]);

  assert.ok(hasIssue(doc([{ t: { try: 'nope' } }]), '/do/0/t/try', WORKFLOW_ERRORS.OWS_INVALID, 'task list must be an array'));
  const noCatch = compileOpenWorkflowDocument(doc([{ t: { try: [{ s: { set: { a: 1 } } }] } }]));
  assert.equal((noCatch.tasks[0] as OwsTask & { kind: 'try' }).catcher, null);

  assert.ok(hasIssue(tryTask(5), '/do/0/t/catch', WORKFLOW_ERRORS.OWS_INVALID, 'try.catch must be an object'));
  assert.ok(hasIssue(tryTask({ retry: 'named' }), '/do/0/t/catch/retry', WORKFLOW_ERRORS.OWS_UNSUPPORTED, 'named retry policies require use.retries'));
  const inlineRetry = compileOpenWorkflowDocument(tryTask({
    retry: { delay: { seconds: 3 }, backoff: { exponential: {} }, limit: { attempt: { count: 5 } } },
  }));
  const retryCatch = (inlineRetry.tasks[0] as OwsTask & { kind: 'try' }).catcher!;
  assert.deepEqual(retryCatch.retry, {
    delayMs: 3000, backoff: 'exponential', maxAttempts: 5, maxDurationMs: null,
    jitterMs: null, when: null, exceptWhen: null,
  });
  assert.ok(hasIssue(tryTask({ when: '.x' }), '/do/0/t/catch/when', WORKFLOW_ERRORS.OWS_UNSUPPORTED, 'catch.when is not supported'));
  assert.ok(hasIssue(tryTask({ exceptWhen: '.x' }), '/do/0/t/catch/exceptWhen', WORKFLOW_ERRORS.OWS_UNSUPPORTED, 'catch.exceptWhen is not supported'));
  assert.ok(hasIssue(tryTask({ bogus: 1 }), '/do/0/t/catch/bogus', WORKFLOW_ERRORS.OWS_INVALID, 'unknown catch field'));
  assert.ok(hasIssue(tryTask({ errors: 5 }), '/do/0/t/catch/errors', WORKFLOW_ERRORS.OWS_INVALID, 'errors must be an object'));
  assert.ok(hasIssue(tryTask({ errors: { other: 1 } }), '/do/0/t/catch/errors/other', WORKFLOW_ERRORS.OWS_INVALID, 'unknown error filter field'));
  assert.ok(hasIssue(tryTask({ errors: { with: 5 } }), '/do/0/t/catch/errors/with', WORKFLOW_ERRORS.OWS_INVALID, 'errors.with must be an object'));
  assert.ok(hasIssue(tryTask({ errors: { with: { title: 'x' } } }), '/do/0/t/catch/errors/with/title', WORKFLOW_ERRORS.OWS_INVALID, 'unknown error filter field'));
  assert.ok(hasIssue(tryTask({ errors: { with: { type: 5 } } }), '/do/0/t/catch/errors/with/type', WORKFLOW_ERRORS.OWS_INVALID, 'error filter type must be a string'));
  assert.ok(hasIssue(tryTask({ errors: { with: { status: 'x' } } }), '/do/0/t/catch/errors/with/status', WORKFLOW_ERRORS.OWS_INVALID, 'error filter status must be a number'));
  assert.ok(hasIssue(tryTask({ as: '' }), '/do/0/t/catch/as', WORKFLOW_ERRORS.OWS_INVALID, 'catch.as must be a non-empty string'));
  assert.ok(hasIssue(tryTask({ as: 5 }), '/do/0/t/catch/as', WORKFLOW_ERRORS.OWS_INVALID, 'catch.as must be a non-empty string'));
  const full = compileOpenWorkflowDocument(doc([
    { t: { try: [{ s: { set: { a: 1 } } }], catch: { errors: { with: { type: 'E', status: 404 } }, as: 'failure', do: [{ c: { set: { done: true } } }], then: 'exit' } } },
  ]));
  const catcher = (full.tasks[0] as OwsTask & { kind: 'try' }).catcher!;
  assert.equal(catcher.bind, 'failure');
  assert.equal(catcher.filterType, 'E');
  assert.equal(catcher.filterStatus, 404);
  assert.equal(catcher.tasks.length, 1);
  assert.deepEqual(catcher.then, { kind: 'exit' });
  const defaultCatch = compileOpenWorkflowDocument(doc([
    { t: { try: [{ s: { set: { a: 1 } } }], catch: {} } },
  ]));
  assert.equal((defaultCatch.tasks[0] as OwsTask & { kind: 'try' }).catcher!.bind, 'error');

  assert.ok(hasIssue(doc([{ f: { for: 5, do: [] } }]), '/do/0/f/for', WORKFLOW_ERRORS.OWS_INVALID, 'for must be an object'));
  assert.ok(hasIssue(doc([{ f: { for: { each: 'x', in: '.xs', bogus: 1 }, do: [] } }]), '/do/0/f/for/bogus', WORKFLOW_ERRORS.OWS_INVALID, 'unknown for field'));
  assert.ok(hasIssue(doc([{ f: { for: { each: '', in: '.xs' }, do: [] } }]), '/do/0/f/for/each', WORKFLOW_ERRORS.OWS_INVALID, 'for.each must be a non-empty string'));
  assert.ok(hasIssue(doc([{ f: { for: { each: 'x' }, do: [] } }]), '/do/0/f/for/in', WORKFLOW_ERRORS.OWS_INVALID, 'for.in is required'));
  assert.ok(hasIssue(doc([{ f: { for: { each: 'x', in: '.xs', at: 5 }, do: [] } }]), '/do/0/f/for/at', WORKFLOW_ERRORS.OWS_INVALID, 'for.at must be a non-empty string'));
  assert.ok(hasIssue(doc([{ f: { for: { each: 'x', in: '.xs' }, while: 5, do: [] } }]), '/do/0/f/while', WORKFLOW_ERRORS.OWS_INVALID, 'expression must be a string'));
  assert.ok(hasIssue(doc([{ f: { for: { each: 'x', in: '.xs', while: 5 }, do: [] } }]), '/do/0/f/for/while', WORKFLOW_ERRORS.OWS_INVALID, 'expression must be a string'));
  assert.ok(hasIssue(doc([{ f: { for: { each: 'x', in: '.xs' } } }]), '/do/0/f/do', WORKFLOW_ERRORS.OWS_INVALID, 'task list must be an array'));
  const badItems = doc([{ f: { for: { each: 'x', in: () => 1 }, do: [] } }]);
  assert.ok(hasIssue(badItems, '/do/0/f/for/in', WORKFLOW_ERRORS.OWS_INVALID, 'must be JSON data'));
  const guarded = compileOpenWorkflowDocument(doc([{ f: { for: { each: 'x', in: '.xs', at: 'i', while: '.ok' }, do: [] } }]));
  const guardedTask = guarded.tasks[0] as OwsTask & { kind: 'for'; at: string | null; guard: OwsExpr | null };
  assert.equal(guardedTask.at, 'i');
  assert.deepEqual(guardedTask.guard, { kind: 'path', base: 'dot', segments: ['ok'] });

  assert.ok(hasIssue(doc([{ e: { emit: 5 } }]), '/do/0/e/emit/event', WORKFLOW_ERRORS.OWS_INVALID, 'must declare an event object'));
  assert.ok(hasIssue(doc([{ e: { emit: { event: 5 } } }]), '/do/0/e/emit/event', WORKFLOW_ERRORS.OWS_INVALID, 'must declare an event object'));
  assert.ok(hasIssue(doc([{ e: { emit: { event: { type: 't', bogus: 1 } } } }]), '/do/0/e/emit/event/bogus', WORKFLOW_ERRORS.OWS_INVALID, 'unknown event field'));
  assert.ok(hasIssue(doc([{ e: { emit: { event: {} } } }]), '/do/0/e/emit/event/type', WORKFLOW_ERRORS.OWS_INVALID, 'emit event type is required'));
  const badType = doc([{ e: { emit: { event: { type: () => 1 } } } }]);
  assert.ok(hasIssue(badType, '/do/0/e/emit/event/type', WORKFLOW_ERRORS.OWS_INVALID, 'must be JSON data'));
  const emit = compileOpenWorkflowDocument(doc([
    { e: { emit: { event: { with: { type: 'order.created', source: 'https://x', data: { a: 1 } } } } } },
  ]));
  const emitTask = emit.tasks[0] as OwsTask & { kind: 'emit'; eventSource: OwsValue | null; eventData: OwsValue | null; eventType: OwsValue };
  assert.deepEqual(emitTask.eventType, { kind: 'literal', value: 'order.created' });
  assert.deepEqual(emitTask.eventSource, { kind: 'literal', value: 'https://x' });
  assert.deepEqual(emitTask.eventData, { kind: 'object', entries: [['a', { kind: 'literal', value: 1 }]] });
  const bare = compileOpenWorkflowDocument(doc([{ e: { emit: { event: { type: 'bare' } } } }])) as OwsCompiled;
  const bareTask = bare.tasks[0] as OwsTask & { kind: 'emit'; eventSource: OwsValue | null; eventData: OwsValue | null };
  assert.equal(bareTask.eventSource, null);
  assert.equal(bareTask.eventData, null);

  assert.ok(hasIssue(doc([{ r: { raise: 5 } }]), '/do/0/r/raise/error', WORKFLOW_ERRORS.OWS_INVALID, 'must declare an error object'));
  assert.ok(hasIssue(doc([{ r: { raise: { error: 5 } } }]), '/do/0/r/raise/error', WORKFLOW_ERRORS.OWS_INVALID, 'must declare an error object'));
  assert.ok(hasIssue(doc([{ r: { raise: { error: { type: 'E', bogus: 1 } } } }]), '/do/0/r/raise/error/bogus', WORKFLOW_ERRORS.OWS_INVALID, 'unknown error field'));
  assert.ok(hasIssue(doc([{ r: { raise: { error: { type: '' } } } }]), '/do/0/r/raise/error/type', WORKFLOW_ERRORS.OWS_INVALID, 'error type must be a non-empty string'));
  assert.ok(hasIssue(doc([{ r: { raise: { error: { type: 'E', status: 'x' } } } }]), '/do/0/r/raise/error/status', WORKFLOW_ERRORS.OWS_INVALID, 'error status must be a number'));
  assert.ok(hasIssue(doc([{ r: { raise: { error: { type: 'E', title: 5 } } } }]), '/do/0/r/raise/error/title', WORKFLOW_ERRORS.OWS_INVALID, 'error title must be a string'));
  const raised = compileOpenWorkflowDocument(doc([
    { r: { raise: { error: { type: 'E', detail: '${ .why }' } } } },
  ]));
  const raiseTask = raised.tasks[0] as OwsTask & { kind: 'raise'; status: number; title: string; detail: OwsValue | null };
  assert.equal(raiseTask.status, 500);
  assert.equal(raiseTask.title, 'E');
  assert.deepEqual(raiseTask.detail, { kind: 'path', base: 'dot', segments: ['why'] });
  const titled = compileOpenWorkflowDocument(doc([
    { r: { raise: { error: { type: 'E', status: 418, title: 'Teapot' } } } },
  ]));
  const titledTask = titled.tasks[0] as OwsTask & { kind: 'raise'; status: number; title: string; detail: OwsValue | null };
  assert.equal(titledTask.status, 418);
  assert.equal(titledTask.title, 'Teapot');
  assert.equal(titledTask.detail, null);
});

test('expression evaluation follows jq null-on-missing semantics', async () => {
  const input = { a: { b: 2 }, arr: [10, 20], flag: true, text: 'abc', nil: null };
  assert.equal(await runExpr('${ .a.b }', input), 2);
  assert.equal(await runExpr('${ .a.missing.deep }', input), null);
  assert.equal(await runExpr('${ .absent }', input), null);
  assert.equal(await runExpr('${ .arr[1] }', input), 20);
  assert.equal(await runExpr('${ .arr[9] }', input), null);
  assert.equal(await runExpr('${ .arr.x }', input), null);
  assert.equal(await runExpr('${ .text[0] }', input), null);
  assert.equal(await runExpr('${ . }', input), input);
  assert.equal(await runExpr('${ .a == .a }', input), true);
  assert.equal(await runExpr('${ .a != .a }', input), false);
  assert.equal(await runExpr('${ .a.b < 3 }', input), true);
  assert.equal(await runExpr('${ .a.b <= 2 }', input), true);
  assert.equal(await runExpr('${ .a.b > 3 }', input), false);
  assert.equal(await runExpr('${ .a.b >= 2 }', input), true);
  assert.equal(await runExpr('${ .a.b < .text }', input), false);
  assert.equal(await runExpr("${ .text < 'abd' }", input), true);
  assert.equal(await runExpr('${ .flag and .a.b == 2 }', input), true);
  assert.equal(await runExpr('${ .flag and .a.b == 3 }', input), false);
  assert.equal(await runExpr('${ .nil or .a.b == 2 }', input), true);
  assert.equal(await runExpr('${ .nil or .nil }', input), false);
  assert.equal(await runExpr('${ !.nil }', input), true);
  assert.equal(await runExpr('${ !.a }', input), false);
  assert.equal(await runExpr('${ 0 }', input), 0);
  assert.equal(await runExpr('${ "a\\"b" }', input), 'a"b');
  assert.equal(await runExpr('${ $context.x }', input), null);
  assert.equal(await runExpr('${ .present }', { present: undefined }), null);

  const fromContext = await run(doc([
    { first: { set: { x: 1, arr: ['a', 'b'] } } },
    { second: { set: { y: '${ $context.arr[1] }' } } },
  ]));
  assert.equal(fromContext.status, 'completed');
  assert.equal(fromContext.context.y, 'b');
});

test('set, call, do and output transforms execute through the registry', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const functions: FunctionRegistry = {
    echo: (args) => {
      seen.push(args);
      return { received: args, nested: { inner: (args.payload as Record<string, unknown>).deep } };
    },
    descriptor: { handler: (args) => ({ wrapped: args.value }) },
    asyncCall: async (args) => ({ later: args.v }),
    undefinedCall: () => undefined,
    boom: () => {
      throw new Error('exploded');
    },
    boomString: () => {
      throw 'plain failure';
    },
  };
  const result = await run(doc([
    {
      callStep: {
        call: 'echo',
        with: { payload: { deep: '${ .message }', items: ['${ .message }', 2] } },
        output: { as: { picked: '.nested.inner', list: ['${ .received }', 'x'] } },
      },
    },
    { desc: { call: 'descriptor', with: { value: '${ .picked }' }, output: { as: '.wrapped' } } },
  ]), { message: 'hi' }, functions);
  assert.equal(result.status, 'completed');
  assert.deepEqual(seen[0], { payload: { deep: 'hi', items: ['hi', 2] } });
  assert.equal(result.output, 'hi');
  assert.equal(result.context.desc, undefined);
  assert.equal(result.trace[0]!.status, 'completed');
  assert.equal(result.trace[0]!.task, 'callStep');

  const asyncResult = await run(doc([{ a: { call: 'asyncCall', with: { v: 5 }, output: { as: '.later' } } }]), {}, functions);
  assert.equal(asyncResult.status, 'completed');
  assert.equal(asyncResult.output, 5);

  const missing = await run(doc([{ a: { call: 'nope' } }]), {}, functions);
  assert.equal(missing.status, 'failed');
  assert.deepEqual(missing.fault, {
    type: WORKFLOW_ERRORS.TOOL_UNRESOLVED, title: 'unknown function nope', status: 500,
    instance: '/do/0/a', detail: null,
  });
  assert.equal(missing.trace[0]!.status, 'failed');
  assert.equal(missing.output, null);

  const error = await run(doc([{ a: { call: 'boom' } }]), {}, functions);
  assert.equal(error.fault!.type, WORKFLOW_ERRORS.OWS_RUNTIME);
  assert.equal(error.fault!.title, 'exploded');
  const text = await run(doc([{ a: { call: 'boomString' } }]), {}, functions);
  assert.equal(text.fault!.title, 'open workflow runtime failure');

  const chained = await run(doc([
    { a: { call: 'undefinedCall', output: { as: '.' } } },
    { b: { set: { after: '${ . }' } } },
  ]), {}, functions);
  assert.equal(chained.status, 'completed');
  assert.equal(chained.context.after, null);
  assert.deepEqual(chained.output, { after: null });
});

test('nested do scopes, switch jumps and flow directives behave distinctly', async () => {
  const exitPlan = doc([
    {
      outer: {
        do: [
          { first: { set: { outer: 1 }, then: 'exit' } },
          { second: { set: { unreachable: true } } },
        ],
      },
    },
    { after: { set: { after: true } } },
  ]);
  const exited = await run(exitPlan);
  assert.equal(exited.status, 'completed');
  assert.equal(exited.context.after, true);
  assert.equal(exited.context.unreachable, undefined);
  assert.equal(exited.trace.some((entry) => entry.task === 'second'), false);

  const endPlan = doc([
    { outer: { do: [{ first: { set: { outer: 1 }, then: 'end' } }] } },
    { after: { set: { after: true } } },
  ]);
  const ended = await run(endPlan);
  assert.equal(ended.status, 'completed');
  assert.equal(ended.context.after, undefined);
  assert.deepEqual(ended.output, { outer: 1 });

  const jump = await run(doc([
    { start: { set: { a: 1 }, then: 'finish' } },
    { skipped: { set: { bad: true } } },
    { finish: { set: { done: true } } },
  ]));
  assert.equal(jump.context.bad, undefined);
  assert.equal(jump.context.done, true);

  const branched = await run(doc([
    { pick: { switch: [{ one: { when: '.kind == "a"', then: 'left' } }, { fall: { then: 'right' } }] } },
    { left: { set: { branch: 'left' }, then: 'exit' } },
    { right: { set: { branch: 'right' }, then: 'exit' } },
  ]), { kind: 'a' });
  assert.equal(branched.context.branch, 'left');

  const fallthrough = await run(doc([
    { pick: { switch: [{ only: { when: '.kind == "x"', then: 'hit' } }] } },
    { hit: { set: { branch: 'hit' } } },
    { next: { set: { continued: true } } },
  ]), { kind: 'y' });
  assert.equal(fallthrough.context.branch, 'hit');
  assert.equal(fallthrough.context.continued, true);

  const continueFlow = await run(doc([
    { a: { set: { a: 1 }, then: 'continue' } },
    { b: { set: { b: 2 } } },
  ]));
  assert.equal(continueFlow.context.b, 2);
});

test('if guards, skip semantics and trace entries', async () => {
  const result = await run(doc([
    { first: { set: { one: 1 } } },
    { guarded: { if: '.go == true', set: { ran: true } } },
    { skipJump: { if: '.go == true', set: { jumped: true }, then: 'last' } },
    { marker: { set: { marker: true } } },
    { last: { set: { last: true } } },
  ]), { go: false });
  assert.equal(result.status, 'completed');
  assert.equal(result.context.ran, undefined);
  assert.equal(result.context.jumped, undefined);
  assert.equal(result.context.marker, true);
  assert.equal(result.context.last, true);
  assert.deepEqual(
    result.trace.map((entry) => [entry.task, entry.status]),
    [['first', 'completed'], ['guarded', 'skipped'], ['skipJump', 'skipped'], ['marker', 'completed'], ['last', 'completed']],
  );
  const guardedRun = await run(doc([
    { guarded: { if: '.go == true', set: { ran: true } } },
  ]), { go: true });
  assert.equal(guardedRun.context.ran, true);
});

test('try catches matching faults, exposes the error and honors catch directives', async () => {
  const functions: FunctionRegistry = {
    fail: () => {
      const err = new WorkflowError('E_COMM', 'unavailable');
      err.status = 503;
      throw err;
    },
    failSoft: () => {
      throw new WorkflowError('E_OTHER', 'mismatch');
    },
  };
  const caught = await run(doc([
    {
      attempt: {
        try: [{ callIt: { call: 'fail' } }],
        catch: {
          errors: { with: { type: 'E_COMM', status: 503 } },
          as: 'fault',
          do: [{ record: { set: { recorded: '${ $fault.type }', status: '${ $context.fault.status }' } } }],
        },
      },
    },
    { after: { set: { after: true } } },
  ]), {}, functions);
  assert.equal(caught.status, 'completed');
  assert.equal(caught.context.recorded, 'E_COMM');
  assert.equal(caught.context.status, 503);
  assert.equal(caught.context.after, true);
  assert.equal((caught.context.fault as Record<string, unknown>).title, 'unavailable');

  const wrongStatus = await run(doc([
    {
      attempt: {
        try: [{ callIt: { call: 'fail' } }],
        catch: { errors: { with: { status: 500 } }, do: [{ record: { set: { caught: true } } }] },
      },
    },
  ]), {}, functions);
  assert.equal(wrongStatus.status, 'failed');
  assert.equal(wrongStatus.fault!.type, 'E_COMM');
  assert.equal(wrongStatus.fault!.status, 503);

  const mismatchType = await run(doc([
    {
      attempt: {
        try: [{ callIt: { call: 'failSoft' } }],
        catch: { errors: { with: { type: 'E_COMM' } }, do: [] },
      },
    },
  ]), {}, functions);
  assert.equal(mismatchType.status, 'failed');
  assert.equal(mismatchType.fault!.type, 'E_OTHER');

  const noCatcher = await run(doc([{ attempt: { try: [{ callIt: { call: 'failSoft' } }] } }]), {}, functions);
  assert.equal(noCatcher.status, 'failed');

  const ok = await run(doc([
    {
      attempt: {
        try: [{ setIt: { set: { inside: true } } }],
        catch: { do: [{ never: { set: { bad: true } } }] },
      },
    },
  ]), {}, functions);
  assert.equal(ok.status, 'completed');
  assert.equal(ok.context.inside, true);
  assert.equal(ok.context.bad, undefined);

  const catchThen = await run(doc([
    {
      attempt: {
        try: [{ callIt: { call: 'fail' } }],
        catch: { then: 'recover', do: [{ mark: { set: { tried: true } } }] },
      },
    },
    { skipped: { set: { skipped: true } } },
    { recover: { set: { recovered: true } } },
  ]), {}, functions);
  assert.equal(catchThen.context.tried, true);
  assert.equal(catchThen.context.skipped, undefined);
  assert.equal(catchThen.context.recovered, true);

  const catchEndInner = await run(doc([
    {
      attempt: {
        try: [{ callIt: { call: 'fail' } }],
        catch: { do: [{ mark: { set: { handled: true }, then: 'end' } }] },
      },
    },
    { after: { set: { after: true } } },
  ]), {}, functions);
  assert.equal(catchEndInner.context.handled, true);
  assert.equal(catchEndInner.context.after, undefined);

  const catchEnd = await run(doc([
    {
      attempt: {
        try: [{ callIt: { call: 'fail' } }],
        catch: { then: 'end', do: [{ mark: { set: { tried: true } } }] },
      },
    },
    { skipped: { set: { skipped: true } } },
  ]), {}, functions);
  assert.equal(catchEnd.context.tried, true);
  assert.equal(catchEnd.context.skipped, undefined);

  const tryEnd = await run(doc([
    { attempt: { try: [{ inner: { set: { inner: 1 }, then: 'end' } }] } },
    { after: { set: { after: true } } },
  ]), {}, functions);
  assert.equal(tryEnd.context.after, undefined);

  const tryTaskThen = await run(doc([
    {
      attempt: {
        try: [{ callIt: { call: 'fail' } }],
        catch: { do: [{ mark: { set: { handled: true } } }] },
        then: 'finish',
      },
    },
    { skipped: { set: { skipped: true } } },
    { finish: { set: { finished: true } } },
  ]), {}, functions);
  assert.equal(tryTaskThen.context.handled, true);
  assert.equal(tryTaskThen.context.skipped, undefined);
  assert.equal(tryTaskThen.context.finished, true);

  const raised = await run(doc([{ r: { raise: { error: { type: 'E_RAISE', status: 418, title: 'Nope', detail: { why: 'test' } } } } }]));
  assert.equal(raised.status, 'failed');
  assert.deepEqual(raised.fault, {
    type: 'E_RAISE', title: 'Nope', status: 418, instance: '/do/0/r', detail: { why: 'test' },
  });
});

test('for loops iterate, bind variables, guard and honor end', async () => {
  const result = await run(doc([
    {
      loop: {
        for: { each: 'item', in: '.items', at: 'idx' },
        do: [{ capture: { set: { seen: '${ $item }', lastIndex: '${ $context.idx }' } } }],
      },
    },
  ]), { items: ['a', 'b', 'c'] });
  assert.equal(result.status, 'completed');
  assert.equal(result.context.seen, 'c');
  assert.equal(result.context.lastIndex, 2);
  assert.deepEqual(result.output, { seen: 'c', lastIndex: 2 });

  const literal = await run(doc([
    { loop: { for: { each: 'n', in: [1, 2] }, do: [{ ping: { call: 'record', with: { n: '${ $n }' } } }] } },
  ]), {}, { record: (args) => ({ got: args.n }) });
  assert.equal(literal.status, 'completed');
  assert.deepEqual(literal.output, { got: 2 });

  const guarded = await run(doc([
    { loop: { for: { each: 'n', in: [1, 2, 3, 4], at: 'i' }, while: '$context.i < 2', do: [{ ping: { set: { n: '${ $n }' } } }] } },
  ]));
  assert.equal(guarded.status, 'completed');
  assert.deepEqual(guarded.output, { n: 2 });
  assert.equal(guarded.context.n, 2);
  assert.equal(guarded.context.i, 1);
  assert.equal(guarded.trace.filter((entry) => entry.task === 'ping').length, 2);

  const stopped = await run(doc([
    { loop: { for: { each: 'n', in: [1, 2] }, do: [{ ping: { set: { n: '${ $n }' }, then: 'end' } }] } },
    { after: { set: { after: true } } },
  ]));
  assert.equal(stopped.context.after, undefined);
  assert.deepEqual(stopped.output, { n: 1 });

  const empty = await run(doc([
    { loop: { for: { each: 'n', in: [] }, do: [{ never: { set: { bad: true } } }] } },
  ]), { seed: 1 });
  assert.deepEqual(empty.output, { seed: 1 });
  assert.equal(empty.context.bad, undefined);

  const notArray = await run(doc([
    { loop: { for: { each: 'n', in: '.items' }, do: [] } },
  ]), { items: 'nope' });
  assert.equal(notArray.status, 'failed');
  assert.equal(notArray.fault!.title, 'for.in must evaluate to an array');
  assert.equal(notArray.fault!.type, WORKFLOW_ERRORS.OWS_RUNTIME);
});

test('emit appends CloudEvents envelopes and validates resolved type and source', async () => {
  const at = new Date('2026-01-02T03:04:05.000Z');
  const result = await run(doc([
    { emitIt: { emit: { event: { with: { type: 'order.created', source: 'https://x', data: { id: '${ .id }' } } } } } },
  ]), { id: 7 }, {}, { now: () => at });
  assert.equal(result.status, 'completed');
  assert.equal(result.events.length, 1);
  const envelope = result.events[0]!;
  assert.deepEqual(Object.keys(envelope), ['id', 'specversion', 'time', 'source', 'type', 'data']);
  assert.equal(envelope.specversion, '1.0');
  assert.equal(envelope.time, '2026-01-02T03:04:05.000Z');
  assert.equal(envelope.type, 'order.created');
  assert.equal(envelope.source, 'https://x');
  assert.deepEqual(envelope.data, { id: 7 });
  assert.match(envelope.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(result.output, envelope);

  const defaulted = await run(doc([
    { emitIt: { emit: { event: { type: 'bare' } } } },
  ]), { count: 3 }, {}, { now: () => at });
  assert.equal(defaulted.events[0]!.source, '/test/ows/1.0.0');
  assert.equal(defaulted.events[0]!.data, null);
  assert.notEqual(defaulted.events[0]!.id, envelope.id);

  const noSource = await run(doc([{ emitIt: { emit: { event: { type: 'only-type' } } } }]), {}, {}, { now: () => at });
  assert.equal(noSource.status, 'completed');
  assert.equal(noSource.events[0]!.source, '/test/ows/1.0.0');
  assert.equal(noSource.events[0]!.data, null);
  assert.equal(noSource.events[0]!.time, '2026-01-02T03:04:05.000Z');

  const badType = await run(doc([
    { emitIt: { emit: { event: { type: '${ .count }' } } } },
  ]), { count: 3 });
  assert.equal(badType.status, 'failed');
  assert.equal(badType.fault!.title, 'emit event type must resolve to a non-empty string');
  assert.equal(badType.fault!.instance, '/do/0/emitIt');

  const badSource = await run(doc([
    { emitIt: { emit: { event: { with: { type: 't', source: '${ .count }' } } } } },
  ]), { count: 3 });
  assert.equal(badSource.status, 'failed');
  assert.equal(badSource.fault!.title, 'emit event source must resolve to a non-empty string');
  assert.equal(badSource.fault!.instance, '/do/0/emitIt');
});

test('step budget, compiled guard and input handling', async () => {
  const loop = doc([
    { spin: { set: { n: 1 }, then: 'start' } },
    { start: { set: { m: 2 }, then: 'spin' } },
  ]);
  const limited = await run(loop, {}, {}, { maxSteps: 3 });
  assert.equal(limited.status, 'failed');
  assert.equal(limited.fault!.title, 'open workflow step limit exceeded');
  assert.equal(limited.fault!.type, WORKFLOW_ERRORS.OWS_RUNTIME);

  await assert.rejects(
    () => runOpenWorkflowDocument({} as unknown as OwsCompiled),
    (err: unknown) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.OWS_INVALID,
  );
  await assert.rejects(
    () => runOpenWorkflowDocument({ schema: 'wrong', tasks: [] } as unknown as OwsCompiled),
    (err: unknown) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.OWS_INVALID,
  );
  await assert.rejects(
    () => runOpenWorkflowDocument({ schema: OWS_SCHEMA, tasks: null } as unknown as OwsCompiled),
    (err: unknown) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.OWS_INVALID,
  );

  const compiled = compileOpenWorkflowDocument(doc([{ a: { set: { v: '${ . }' } } }]));
  const defaultInput = await runOpenWorkflowDocument(compiled);
  assert.equal(defaultInput.status, 'completed');
  assert.deepEqual(defaultInput.context, { v: null });
  assert.deepEqual(defaultInput.output, { v: null });
  assert.deepEqual(defaultInput.trace, [{ task: 'a', kind: 'set', status: 'completed', path: '/do/0/a' }]);
  const scalar = await runOpenWorkflowDocument(compiled, 'plain');
  assert.equal(scalar.status, 'completed');
  assert.deepEqual(scalar.output, { v: 'plain' });
});
