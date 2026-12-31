import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRuntime, createWorker, createWorkflowClient, toAsyncWorkflowClient,
  WorkflowError, WORKFLOW_ERRORS,
} from '../../dist/workflow/index.js';

const definition = {
  document: { dsl: '1.1.0', namespace: 'acme', name: 'async-port', version: '1.0.0' },
  do: [{ name: 'set', set: { a: 1 } }],
};

test('toAsyncWorkflowClient shares the local idempotency map and refuses a foreign definition', async () => {
  const runtime = createRuntime();
  const worker = createWorker({ runtime });
  const local = createWorkflowClient({ runtime, worker });
  const client = toAsyncWorkflowClient(local);
  const first = await client.start(definition, null, {});
  const second = await client.start(definition, null, {});
  assert.equal(second.runId, first.runId);
  assert.equal(local.inspect(first.runId).runId, first.runId);
  const other = {
    document: definition.document,
    do: [{ name: 'set', set: { a: 2 } }],
  };
  await client.start(definition, null, { idempotencyKey: 'shared' });
  await assert.rejects(
    () => client.start(other, null, { idempotencyKey: 'shared' }),
    (error: unknown) => {
      assert.ok(error instanceof WorkflowError);
      assert.equal(error.code, WORKFLOW_ERRORS.IDEMPOTENT_CONFLICT);
      return true;
    },
  );
});
