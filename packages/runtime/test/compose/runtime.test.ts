import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOperonRuntime, COMPOSE_ERRORS, ComposeError } from '../../dist/compose/index.js';
import { BehaviorLog } from '../../dist/agent/index.js';
import { createProviderRegistry } from '../../dist/sandbox/index.js';
import { SkillWiki } from '../../dist/skills/index.js';
import { createJournal } from '../../dist/workflow/index.js';
import { OAK_KERNEL_PORT } from '@agentix-e/operon-specs';

const registryWith = () => {
  const registry = createProviderRegistry();
  registry.register('host-tool', {
    run: async (request: unknown) => {
      const { command } = request as { command: string[] };
      return { exitCode: 0, stdout: new TextEncoder().encode(command.join(' ')), artifacts: [] };
    },
  });
  registry.freeze();
  return registry;
};

const environment = () => ({ sandbox: { registry: registryWith(), providerId: 'host-tool' } });

test('createOperonRuntime assembles agent, workflow, sandbox and skills from an environment', async () => {
  const registry = registryWith();
  const runtime = createOperonRuntime({
    sandbox: { registry, providerId: 'host-tool', declaredTier: 'J+D', available: ['J+D'], profile: 'development' },
  });
  assert.equal(typeof runtime.agent.executeEffect, 'function');
  assert.equal(runtime.skills, null);
  assert.equal(runtime.agent.skillIndex, null);
  const result = await runtime.sandbox.run({ opId: 'op-1', command: ['/bin/echo', 'hi'] });
  assert.equal(result.exitCode, 0);
  assert.equal(result.providerId, 'host-tool');
  assert.equal(new TextDecoder().decode(result.stdoutBytes), '/bin/echo hi');
  const effect = await runtime.agent.executeEffect({ type: 'run', command: ['/bin/echo', 'hi'] });
  assert.equal(effect.ok, true);
  assert.equal(effect.kind, 'sandbox');
  assert.equal(effect.result?.exitCode, 0);
});

test('createOperonRuntime rejects malformed environments with a named compose error', () => {
  const bad: unknown[] = [null, 42, [], {}, { sandbox: null }, { sandbox: {} }, { sandbox: { providerId: 'p' } }, { sandbox: { providerId: '', registry: registryWith() } }, { sandbox: { providerId: 'p', registry: {} } }];
  for (const candidate of bad) {
    assert.throws(
      () => createOperonRuntime(candidate as never),
      (error: unknown) => {
        assert.ok(error instanceof ComposeError);
        assert.equal(error.code, COMPOSE_ERRORS.E_COMPOSE_ENVIRONMENT_INVALID);
        return true;
      },
      JSON.stringify(candidate),
    );
  }
});

test('createOperonRuntime accepts the host journal and worker knobs and writes runs into the given journal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-compose-'));
  const file = join(dir, 'journal.json');
  try {
    const journal = createJournal({ file });
    const runtime = createOperonRuntime({
      sandbox: { registry: registryWith(), providerId: 'host-tool' },
      journal,
      epoch: 2,
      workerId: 'worker-compose',
      leaseTicks: 9,
      nowTick: 1,
      functions: { lookupTable: ({ table }) => ({ table, seats: 2 }) },
    });
    assert.equal(runtime.workflow.worker.workerId, 'worker-compose');
    const submission = await runtime.submitPlan({
      goal: 'book a table',
      input: { table: 'A1' },
      steps: [
        { id: 'init', kind: 'set', value: { table: 'A1' } },
        { id: 'lookup', kind: 'call', tool: 'lookupTable', args: { table: 'A1' } },
      ],
    }, { table: 'A1' }, { start: { trigger: 'compose-test' }, drive: { maxSteps: 50 } });
    assert.equal(submission.run.status, 'completed');
    assert.equal(submission.definition.document.name, 'plan');
    assert.equal(submission.runId.length > 0, true);
    const stored = JSON.parse(readFileSync(file, 'utf8')) as unknown[];
    assert.ok(stored.length > 0);
    const inspection = await runtime.agent.workflow.inspect(submission.runId);
    assert.equal((inspection as { status: string }).status, 'completed');
    assert.equal(runtime.workflow.runtime.position().epoch, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createOperonRuntime wires skills, history, memory, oak and limits into the agent', async () => {
  const wiki = new SkillWiki();
  const node = wiki.put({
    path: ['billing', 'refund'], name: 'refund.policy',
    steps: [{ op: 'fetch', tool: 'orders.get' }, { op: 'produce', tool: 'refunds.create' }],
  });
  const history = new BehaviorLog();
  const remembered: Array<Record<string, unknown>> = [];
  const memory = {
    remember: async (entry: Record<string, unknown>) => { remembered.push(entry); },
    recall: async (query: string) => remembered.filter((entry) => entry.query === query),
  };
  const oak = {
    contract: OAK_KERNEL_PORT,
    list: () => [],
    execute: () => ({ ok: true as const, kind: 'value' as const, value: 1 }),
  };
  const runtime = createOperonRuntime({
    sandbox: { registry: registryWith(), providerId: 'host-tool' },
    skills: wiki,
    history,
    memory,
    oak,
    limits: { maxReplan: 2, maxSteps: 4, maxToolCalls: 5 },
  });
  assert.equal(runtime.agent.history, history);
  assert.equal(runtime.agent.memory, memory);
  assert.equal(runtime.agent.oak, oak);
  assert.deepEqual(runtime.agent.limits, { maxReplan: 2, maxSteps: 4, maxToolCalls: 5 });
  assert.equal(runtime.agent.skillIndex, runtime.skills);
  const entries = runtime.skills!.retrieve('refund', { topK: 1 });
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.id, node.digest);
  assert.deepEqual(entries[0]!.path, ['billing', 'refund']);
  assert.deepEqual(entries[0]!.steps, [{ op: 'fetch', tool: 'orders.get' }, { op: 'produce', tool: 'refunds.create' }]);
  await memory.remember({ query: 'refund' });
  assert.equal((await memory.recall('refund')).length, 1);
});

test('runtime.skills.retrieve returns an empty list for a wiki without matches', () => {
  const wiki = new SkillWiki();
  wiki.put({ path: ['billing'], name: 'refund', steps: [{ op: 'fetch' }] });
  const runtime = createOperonRuntime({
    sandbox: { registry: registryWith(), providerId: 'host-tool' },
    skills: wiki,
  });
  assert.deepEqual(runtime.skills!.retrieve('zzz-unmatched'), []);
  assert.equal(runtime.agent.workflow === runtime.workflow.client, true);
});

test('the async workflow port drives a waiting run through signal and reports completion', async () => {
  const runtime = createOperonRuntime({ sandbox: { registry: registryWith(), providerId: 'host-tool' } });
  const definition = {
    document: { dsl: '1.1.0', namespace: 'compose', name: 'gate', version: '1' },
    do: [{ name: 'gate', wait: { for: 'approval' } }],
  };
  const handle = await runtime.workflow.client.start(definition, null, {});
  const waiting = runtime.workflow.drive(handle.runId, {});
  assert.equal(waiting.status, 'waiting');
  assert.equal((await runtime.workflow.client.inspect(handle.runId) as { status: string }).status, 'waiting');
  await runtime.workflow.client.signal(handle.runId, { key: 'approval', payload: { approved: true } });
  const done = runtime.workflow.drive(handle.runId, { tick: 1 });
  assert.equal(done.status, 'completed');
  assert.equal((await runtime.workflow.client.inspect(handle.runId) as { status: string }).status, 'completed');
});

test('submitPlan and workflow.drive apply their documented defaults', async () => {
  const runtime = createOperonRuntime({ sandbox: { registry: registryWith(), providerId: 'host-tool' } });
  const submission = await runtime.submitPlan({ goal: 'defaults', steps: [{ id: 'one', kind: 'set', value: 1 }] });
  assert.equal(submission.run.status, 'completed');
  const again = runtime.workflow.drive(submission.runId);
  assert.equal(again.status, 'completed');
  assert.equal(submission.digest.length > 0, true);
});
