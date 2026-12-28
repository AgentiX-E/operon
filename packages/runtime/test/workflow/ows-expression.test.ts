import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileOpenWorkflowDocument, runOpenWorkflowDocument, validateOpenWorkflowDocument,
  WORKFLOW_ERRORS, WorkflowError,
} from '../../dist/workflow/index.js';
import type {
  FunctionRegistry, OwsExpr, OwsRunResult, OwsTask, OwsValue,
} from '../../dist/workflow/index.js';

const header = { dsl: '1.1.0', namespace: 'test', name: 'ows-expr', version: '1.0.0' };
const doc = (doTasks: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  document: { ...header }, do: doTasks, ...extra,
});
const run = async (
  raw: unknown,
  input: unknown = {},
  functions: FunctionRegistry = {},
): Promise<OwsRunResult> => runOpenWorkflowDocument(compileOpenWorkflowDocument(raw), input, { functions });
const runExpr = async (raw: string, input: unknown = {}): Promise<OwsRunResult> =>
  run(doc([{ setter: { set: { v: raw } } }]), input);
const direct = (raw: string): OwsExpr => {
  const plan = compileOpenWorkflowDocument(doc([{ a: { set: raw } }]));
  const task = plan.tasks[0] as OwsTask & { kind: 'set'; direct: OwsExpr | null };
  assert.equal(task.kind, 'set');
  assert.notEqual(task.direct, null);
  return task.direct!;
};
const directIssues = (raw: string) =>
  validateOpenWorkflowDocument(doc([{ a: { set: raw } }])).issues;
const valueOf = async (raw: string, input: unknown = {}): Promise<unknown> => {
  const result = await runExpr(raw, input);
  assert.equal(result.status, 'completed', `${raw}: ${JSON.stringify(result.fault)}`);
  return (result.output as Record<string, unknown>).v;
};

test('jq constructors, pipes, builtins and interpolation parse into typed AST', () => {
  const objectExpr = direct('{ a: .x, "b": [1, .y] }');
  assert.equal(objectExpr.kind, 'object-expr');
  assert.deepEqual(
    (objectExpr as OwsExpr & { kind: 'object-expr' }).entries.map(([key]) => key),
    ['a', 'b'],
  );
  assert.equal(direct('{}').kind, 'object-expr');
  assert.equal(direct('[]').kind, 'array-expr');
  assert.equal(direct('.a | length').kind, 'pipe');
  const pipedValue = direct('{ a: .x | length }');
  assert.equal(pipedValue.kind, 'object-expr');
  assert.equal((pipedValue as OwsExpr & { kind: 'object-expr' }).entries[0]![1].kind, 'pipe');
  assert.deepEqual(direct('length'), { kind: 'call', name: 'length', args: [] });
  assert.deepEqual(direct('length()'), { kind: 'call', name: 'length', args: [] });
  assert.deepEqual(direct('error'), { kind: 'call', name: 'error', args: [] });
  assert.deepEqual(direct('error("x")'), {
    kind: 'call', name: 'error', args: [{ kind: 'literal', value: 'x' }],
  });
  assert.deepEqual(direct('empty'), { kind: 'empty' });
  assert.deepEqual(direct('$workflow.definition.document.name'), {
    kind: 'path', base: 'workflow', segments: ['definition', 'document', 'name'],
  });
  const interpolated = direct('"hi \\( .name )!"');
  assert.equal(interpolated.kind, 'string');
  assert.equal((interpolated as OwsExpr & { kind: 'string' }).parts.length, 3);
  assert.equal(direct('1, 2').kind, 'comma');
  const sub = direct('.a + 1 - 2');
  assert.equal(sub.kind, 'binary');
  assert.equal((sub as OwsExpr & { kind: 'binary' }).op, '-');
  assert.deepEqual(direct('.a[]'), { kind: 'path', base: 'dot', segments: ['a', null] });
});

test('jq parser rejects malformed constructors, calls and interpolations', () => {
  const cases: Array<[string, string]> = [
    ['{ a: 1', 'expected closing brace'],
    ['{ a 1 }', 'expected object key separator'],
    ['{ 1: 2 }', 'expected object key'],
    ['{ "a\\( .x )": 1 }', 'object keys cannot use interpolation'],
    ['{ a: 1 2 }', 'expected closing brace'],
    ['[1 2', 'expected closing bracket'],
    ['"a\\( .b"', 'unterminated string interpolation'],
    ['"\\(  )"', 'empty string interpolation'],
    ['length(1)', 'length takes no arguments'],
    ['error(1, 2)', 'error takes at most one argument'],
    ['error(1 2)', 'expected closing parenthesis'],
    ['foo', 'unsupported token at f'],
    ['.a[?]', 'unsupported bracket selector'],
  ];
  for (const [raw, fragment] of cases) {
    const issues = directIssues(raw);
    assert.equal(issues.length, 1, raw);
    assert.equal(issues[0]!.code, WORKFLOW_ERRORS.OWS_EXPRESSION, raw);
    assert.ok(issues[0]!.message.includes(fragment), `${raw} -> ${issues[0]!.message}`);
  }
});

test('arithmetic, streams, builtins and interpolation evaluate with jq semantics', async () => {
  assert.equal(await valueOf('${ .a + .b }', { a: null, b: 5 }), 5);
  assert.equal(await valueOf('${ .a + .b }', { a: 5, b: null }), 5);
  assert.equal(await valueOf('${ .a + .b }', { a: 2, b: 3 }), 5);
  assert.equal(await valueOf('${ .a + .b }', { a: 'x', b: 'y' }), 'xy');
  assert.deepEqual(await valueOf('${ .a + .b }', { a: [1], b: [2] }), [1, 2]);
  assert.deepEqual(await valueOf('${ .a + .b }', { a: { x: 1 }, b: { y: 2 } }), { x: 1, y: 2 });
  const plusBad = await runExpr('${ .a + .b }', { a: 1, b: 'x' });
  assert.equal(plusBad.status, 'failed');
  assert.equal(plusBad.fault!.type, WORKFLOW_ERRORS.OWS_EXPRESSION);
  assert.equal(plusBad.fault!.status, 400);
  assert.match(plusBad.fault!.title, /operator \+ requires/);

  assert.equal(await valueOf('${ .a - .b }', { a: 5, b: 2 }), 3);
  const minusBad = await runExpr('${ .a - .b }', { a: 'a', b: 1 });
  assert.equal(minusBad.fault!.type, WORKFLOW_ERRORS.OWS_EXPRESSION);
  assert.match(minusBad.fault!.title, /operator - requires numbers/);

  assert.deepEqual(await valueOf('${ .xs[] | . + 1 }', { xs: [1, 2] }), [2, 3]);
  assert.deepEqual(await valueOf('${ .obj[] }', { obj: { first: 1, second: 2 } }), [1, 2]);
  assert.deepEqual(await valueOf('${ .xs[] }', { xs: [1, 2, 3] }), [1, 2, 3]);
  assert.deepEqual(await valueOf('${ .xs[9] }', { xs: [1] }), null);
  assert.deepEqual(await valueOf('${ .xs[0] }', { xs: [1] }), 1);
  assert.deepEqual(await valueOf('${ .xs[0] }', { xs: 'no' }), null);
  assert.deepEqual(await valueOf('${ .a }', { a: undefined }), null);
  assert.deepEqual(await valueOf('${ .a.b }', { a: null }), null);
  const iterNumber = await runExpr('${ .x[] }', { x: 5 });
  assert.equal(iterNumber.fault!.type, WORKFLOW_ERRORS.OWS_EXPRESSION);
  assert.equal(iterNumber.fault!.title, 'cannot iterate over number');
  const iterNull = await runExpr('${ .missing[] }', {});
  assert.equal(iterNull.fault!.title, 'cannot iterate over null');

  assert.equal(await valueOf('${ .s | length }', { s: 'abcd' }), 4);
  assert.equal(await valueOf('${ .xs | length }', { xs: [1, 2] }), 2);
  assert.equal(await valueOf('${ . | length }', { a: 1, b: 2 }), 2);
  assert.equal(await valueOf('${ .missing | length }', {}), 0);
  const badLength = await runExpr('${ 5 | length }', {});
  assert.equal(badLength.fault!.type, WORKFLOW_ERRORS.OWS_EXPRESSION);
  assert.match(badLength.fault!.title, /length requires/);

  const explicitError = await runExpr('${ error("boom") }', {});
  assert.equal(explicitError.fault!.type, WORKFLOW_ERRORS.OWS_EXPRESSION);
  assert.equal(explicitError.fault!.status, 400);
  assert.equal(explicitError.fault!.title, 'boom');
  const zeroError = await runExpr('${ error }', 'bad');
  assert.equal(zeroError.fault!.title, 'bad');
  const numberError = await runExpr('${ error(5) }', {});
  assert.equal(numberError.fault!.title, '5');

  assert.equal(
    await valueOf('${ "v=\\( .n ) s=\\( .s ) b=\\( .b ) z=\\( .z ) a=\\( .a ) o=\\( .o )" }', {
      n: 2, s: 'x', b: true, z: null, a: [1], o: { k: 1 },
    }),
    'v=2 s=x b=true z=null a=[1] o={"k":1}',
  );
  assert.equal(await valueOf('${ "pre \\( "x)y" ) post" }', {}), 'pre x)y post');
  assert.equal(await valueOf('${ "pre \\( "a\\"b" ) post" }', {}), 'pre a"b post');
  assert.deepEqual(await valueOf('${ [] }', {}), []);
  assert.deepEqual(await valueOf('${ {} }', {}), {});
  assert.deepEqual(await valueOf('${ 1, 2 }', {}), [1, 2]);
  assert.equal(await valueOf('${ "" }', {}), '');
  assert.equal(await valueOf('${ "\\( .a )" }', { a: 'edge' }), 'edge');
  assert.equal(await valueOf('${ "n=\\( (.a + 1) )" }', { a: 1 }), 'n=2');
  assert.equal(await valueOf('${ .xs[0] }', { xs: [null] }), null);
});

test('input/output/export filters and direct-expression set bind through runtime', async () => {
  const filtered = await run(doc([
    {
      read: {
        input: { schema: { type: 'object' }, from: '.user.claims.id' },
        set: { id: '${ . }' },
      },
    },
  ]), { user: { claims: { id: 7 } } });
  assert.equal(filtered.status, 'completed');
  assert.deepEqual(filtered.output, { id: 7 });

  const skipped = await run(doc([
    {
      first: {
        if: '.go == true',
        input: { from: '.user.id' },
        set: { seen: '${ . }' },
      },
    },
    { second: { set: { raw: '${ . }' } } },
  ]), { go: false, user: { id: 9 } });
  assert.equal(skipped.status, 'completed');
  assert.equal(skipped.trace[0]!.status, 'skipped');
  assert.deepEqual(skipped.context.raw, { go: false, user: { id: 9 } });

  const compiled = compileOpenWorkflowDocument(doc([
    {
      read: {
        input: { schema: { type: 'object' }, from: '.x' },
        output: { schema: { type: 'string' }, as: '.id' },
        set: { ignored: '${ . }' },
      },
    },
  ]));
  const task = compiled.tasks[0] as OwsTask & { kind: 'set'; input: { schema: unknown; from: OwsValue | null } };
  assert.deepEqual(task.input.schema, { type: 'object' });
  assert.deepEqual(task.input.from, { kind: 'path', base: 'dot', segments: ['x'] });

  const exportMapped = await run(doc([
    {
      produce: {
        set: { x: 1 },
        output: { as: '.x' },
        export: { as: { seen: '${ . }' } },
      },
    },
  ]));
  assert.equal(exportMapped.status, 'completed');
  assert.equal(exportMapped.output, 1);
  assert.equal(exportMapped.context.seen, 1);

  const exportBad = await run(doc([
    { produce: { set: { x: 1 }, export: { as: '.x' } } },
  ]));
  assert.equal(exportBad.status, 'failed');
  assert.equal(exportBad.fault!.type, WORKFLOW_ERRORS.OWS_RUNTIME);
  assert.equal(exportBad.fault!.title, 'export.as must evaluate to an object');

  const exportInvalid = validateOpenWorkflowDocument(doc([
    { produce: { set: { x: 1 }, export: { as: '${  }' } } },
  ]));
  assert.equal(exportInvalid.issues[0]!.code, WORKFLOW_ERRORS.OWS_EXPRESSION);
  assert.equal(exportInvalid.issues[0]!.path, '/do/0/produce/export/as');

  const replaced = await run(doc([
    { seed: { set: { old: 1 } } },
    { produce: { set: { fresh: 2 }, export: { as: '${ . }' } } },
  ]));
  assert.equal(replaced.status, 'completed');
  assert.equal(replaced.context.old, undefined);
  assert.equal(replaced.context.fresh, 2);

  const directObject = await run(doc([
    { seed: { set: { keep: 1 } } },
    { merge: { set: '${ . + { extra: 2 } }' } },
  ]));
  assert.equal(directObject.status, 'completed');
  assert.deepEqual(directObject.output, { keep: 1, extra: 2 });
  assert.equal(directObject.context.extra, 2);

  const directScalar = await run(doc([{ scale: { set: '${ . + 1 }' } }]), 5);
  assert.equal(directScalar.status, 'completed');
  assert.equal(directScalar.output, 6);
  assert.deepEqual(directScalar.context, {});
});

test('workflow metadata, output scope separation and explicit undefined input', async () => {
  const plan = compileOpenWorkflowDocument(doc([
    {
      meta: {
        set: {
          name: '${ $workflow.definition.document.name }',
          version: '${ $workflow.definition.document.version }',
          first: '${ $workflow.input[0] }',
        },
        output: { as: '{ input: $input, raw: . }' },
      },
    },
  ]));
  const withInput = await runOpenWorkflowDocument(plan, [42]);
  assert.equal(withInput.status, 'completed');
  assert.deepEqual(withInput.output, { input: [42], raw: { name: 'ows-expr', version: '1.0.0', first: 42 } });

  const undefinedInput = await runOpenWorkflowDocument(plan, undefined);
  assert.equal(undefinedInput.status, 'completed');
  assert.equal((undefinedInput.output as { raw: Record<string, unknown> }).raw.first, null);

  const schemaInvalid = validateOpenWorkflowDocument(doc([
    { bad: { set: { a: 1 }, input: { from: 5 } } },
  ]));
  assert.equal(schemaInvalid.issues[0]!.code, WORKFLOW_ERRORS.OWS_INVALID);
  assert.equal(schemaInvalid.issues[0]!.path, '/do/0/bad/input/from');

  assert.throws(
    () => compileOpenWorkflowDocument(doc([{ bad: { set: '{' } }])),
    (err: unknown) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.OWS_EXPRESSION,
  );
});
