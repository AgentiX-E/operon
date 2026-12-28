import test from 'node:test';
import assert from 'node:assert/strict';
import {
  planToWorkflowDefinition, planToOpenWorkflowDocument, COMPOSE_ERRORS, ComposeError,
} from '../../dist/compose/index.js';
import {
  validateDefinition, compileDefinition, validateOpenWorkflowDocument, compileOpenWorkflowDocument,
  runOpenWorkflowDocument,
} from '../../dist/workflow/index.js';

const device = (steps: unknown[], input?: Record<string, unknown>) => ({ goal: 'book a table', ...(input ? { input } : {}), steps });

test('planToWorkflowDefinition projects every supported step kind into a valid executable definition', () => {
  const draft = device([
    { id: 'init', kind: 'set', value: { table: 'A1' } },
    { id: 'pick', kind: 'set', value: 'window' },
    { id: 'lookup', kind: 'call', tool: 'lookupTable', args: { table: 'A1' } },
    { id: 'ping', kind: 'call', tool: 'ping' },
    { id: 'run', kind: 'run', command: ['/bin/echo', 'hi'] },
    { id: 'approve', kind: 'wait', event: 'approval' },
    { id: 'paid', kind: 'emit', event: 'order.paid' },
    { id: 'listen', kind: 'listen', event: 'order.updated' },
  ], { table: 'A1' });
  const definition = planToWorkflowDefinition(draft);
  assert.deepEqual(definition.document, { dsl: '1.1.0', namespace: 'operon.agent', name: 'plan', version: '1' });
  assert.deepEqual(definition.input, { table: 'A1' });
  assert.deepEqual(definition.do, [
    { name: 'init', set: { table: 'A1' } },
    { name: 'pick', set: { pick: 'window' } },
    { name: 'lookup', call: 'lookupTable', with: { table: 'A1' } },
    { name: 'ping', call: 'ping' },
    { name: 'run', run: { shell: { command: ['/bin/echo', 'hi'] } } },
    { name: 'approve', wait: { for: 'approval' } },
    { name: 'paid', emit: { event: { type: 'order.paid' } } },
    { name: 'listen', listen: { on: { type: 'order.updated' } } },
  ]);
  assert.equal(validateDefinition(definition).ok, true);
  const compiled = compileDefinition(definition, {
    functions: { lookupTable: ({ table }) => ({ table, seats: 2 }), ping: () => 'pong' },
  });
  assert.equal(compiled.document.name, 'plan');
  assert.ok(compiled.program.code.length > 0);
});

test('planToWorkflowDefinition defaults an omitted kind to call and projects overrides', () => {
  const draft = device([{ id: 'lookup', tool: 'lookupTable', args: { table: 'C3' } }]);
  const definition = planToWorkflowDefinition(draft, { namespace: 'acme', name: 'hosted', version: '2' });
  assert.deepEqual(definition.document, { dsl: '1.1.0', namespace: 'acme', name: 'hosted', version: '2' });
  assert.deepEqual(definition.do, [{ name: 'lookup', call: 'lookupTable', with: { table: 'C3' } }]);
  assert.equal(validateDefinition(definition).ok, true);
});

test('planToOpenWorkflowDocument projects set, call and emit into a valid Open Workflow 1.1.0 document', async () => {
  const draft = device([
    { id: 'init', kind: 'set', value: { table: 'A1' } },
    { id: 'lookup', kind: 'call', tool: 'lookupTable', args: { table: 'A1' } },
    { id: 'paid', kind: 'emit', event: 'order.paid' },
  ], { table: 'A1' });
  const document = planToOpenWorkflowDocument(draft);
  assert.deepEqual(document, {
    document: { dsl: '1.1.0', namespace: 'operon.agent', name: 'plan', version: '1' },
    do: [
      { init: { set: { table: 'A1' } } },
      { lookup: { call: 'lookupTable', with: { table: 'A1' } } },
      { paid: { emit: { event: { type: 'order.paid' } } } },
    ],
  });
  const validation = validateOpenWorkflowDocument(document);
  assert.equal(validation.ok, true, JSON.stringify(validation.issues));
  const compiled = compileOpenWorkflowDocument(document);
  const result = await runOpenWorkflowDocument(compiled, { table: 'A1' }, {
    functions: { lookupTable: ({ table }) => ({ table, seats: 2 }) },
  });
  assert.equal(result.status, 'completed');
});

test('planToOpenWorkflowDocument refuses a step kind that has no Open Workflow projection', () => {
  const draft = device([{ id: 'run', kind: 'run', command: ['/bin/echo', 'hi'] }]);
  assert.throws(
    () => planToOpenWorkflowDocument(draft),
    (error: unknown) => {
      assert.ok(error instanceof ComposeError);
      assert.equal(error.code, COMPOSE_ERRORS.E_COMPOSE_PLAN_UNSUPPORTED);
      assert.equal(error.details.step, 'run');
      assert.equal(error.details.kind, 'run');
      assert.equal(error.details.surface, 'ows');
      return true;
    },
  );
});

test('projection refusals name the step, kind and field instead of dropping a step', () => {
  const cases: Array<{ draft: unknown; field?: string; kind?: string }> = [
    { draft: device([{ id: 's', kind: 'switch' }]), kind: 'switch' },
    { draft: device([{ id: 's', kind: 'set' }]), field: 'value' },
    { draft: device([{ id: 's', kind: 'set', value: { a: 1 }, event: 'x' }]), field: 'event' },
    { draft: device([{ id: 's', kind: 'call' }]), field: 'tool' },
    { draft: device([{ id: 's', kind: 'call', tool: 'f', args: [1] }]), field: 'args' },
    { draft: device([{ id: 's', kind: 'call', tool: 'f', value: 1 }]), field: 'value' },
    { draft: device([{ id: 's', kind: 'run' }]), field: 'command' },
    { draft: device([{ id: 's', kind: 'run', command: [] }]), field: 'command' },
    { draft: device([{ id: 's', kind: 'run', command: [1] }]), field: 'command' },
    { draft: device([{ id: 's', kind: 'run', command: ['/bin/true'], opId: 'op-1' }]), field: 'opId' },
    { draft: device([{ id: 's', kind: 'wait' }]), field: 'event' },
    { draft: device([{ id: 's', kind: 'emit' }]), field: 'event' },
    { draft: device([{ id: 's', kind: 'listen' }]), field: 'event' },
  ];
  for (const entry of cases) {
    assert.throws(
      () => planToWorkflowDefinition(entry.draft),
      (error: unknown) => {
        assert.ok(error instanceof ComposeError);
        assert.equal(error.code, COMPOSE_ERRORS.E_COMPOSE_PLAN_UNSUPPORTED);
        assert.equal(error.details.step, 's');
        if (entry.field !== undefined) assert.equal(error.details.field, entry.field);
        if (entry.kind !== undefined) assert.equal(error.details.kind, entry.kind);
        return true;
      },
      JSON.stringify(entry),
    );
  }
  assert.throws(
    () => planToWorkflowDefinition({ goal: 'x', steps: [{ id: 's', kind: 'call', tool: '' }] }),
    (error: unknown) => error instanceof ComposeError && error.code === COMPOSE_ERRORS.E_COMPOSE_PLAN_UNSUPPORTED,
  );
});
