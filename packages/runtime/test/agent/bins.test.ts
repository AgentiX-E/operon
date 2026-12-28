import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
interface CompileOutput { ok: boolean; mode: string; instructions: number; digest: string; diagnostics: unknown[] }
interface ResolveOutput { stage: string; missing: Array<{ code: string }> }
interface StageOutput { stage: string }
interface RunOutput { ok: boolean; state: { done: boolean; steps: number; values: { a: { x: number } } }; effects: number }
interface GateFailureOutput { stage: string; first: { code: string } }
interface CodeOutput { code: string }
interface DispatchOkOutput { delivered: number; pending: number }
interface DispatchFailOutput { delivered: number; code: string; pending: number }
interface SkillGateOutput { ok: boolean }
interface ExecutedOutput {
  ok: boolean;
  executions: Array<{
    kind: string;
    sandbox?: { exitCode: number; stdout: string; stderr: string; providerId: string };
    workflow?: { runId: string; state: string };
  }>;
}
interface ExecuteFailureOutput { stage: string; code: string; message: string }
interface PortInvalidOutput { code: string }
interface SearchOutput { result: { hits: Array<{ id: string }> } }
interface InduceOutput { result: { admitted: string[] } }
interface IngestOutput { result: { kind: string } }
const runBin = <T = Record<string, unknown>>(bin: string, payload: unknown): { status: number | null; json: T; stderr: string } => {
  const out = spawnSync(process.execPath, [join(root, 'packages', bin)], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
  });
  return { status: out.status, json: JSON.parse(out.stdout) as T, stderr: out.stderr };
};
const definition = {
  document: { dsl: '1.1.0', namespace: 'ops', name: 'demo', version: '1' },
  do: [
    { id: 'a', kind: 'set', value: { x: 1 } },
    { id: 'b', kind: 'call', tool: 'read' },
  ],
};

test('agent-worker compiles a draft, repairs defects and reports the frozen digest', () => {
  const compiled = runBin<CompileOutput>('runtime/bin/agent-worker', {
    draft: { goal: 'read a value', steps: [{ kind: 'call', tool: 'read' }, { kind: 'bogus' }] },
    mode: 'compile',
  });
  assert.equal(compiled.status, 0);
  assert.equal(compiled.json.ok, true);
  assert.equal(compiled.json.mode, 'compile');
  assert.equal(compiled.json.instructions, 1);
  assert.match(compiled.json.digest, /^[0-9a-f]{64}$/);
  assert.equal(compiled.json.diagnostics.length, 1);

  const unresolved = runBin<ResolveOutput>('runtime/bin/agent-worker', {
    definition,
    registry: { tools: ['write'] },
  });
  assert.equal(unresolved.status, 1);
  assert.equal(unresolved.json.stage, 'resolve');
  assert.equal(unresolved.json.missing[0]!.code, 'E_STEP_UNKNOWN_TOOL');

  const unrepairable = runBin<StageOutput>('runtime/bin/agent-worker', { definition: { document: null, do: 5 } });
  assert.equal(unrepairable.status, 1);
  assert.equal(unrepairable.json.stage, 'validate');
});

test('agent-worker runs a definition to terminal state and refuses malformed jobs or gate failures', () => {
  const ran = runBin<RunOutput>('runtime/bin/agent-worker', { definition, input: { q: 'x' }, mode: 'run' });
  assert.equal(ran.status, 0);
  assert.equal(ran.json.ok, true);
  assert.equal(ran.json.state.done, true);
  assert.equal(ran.json.state.steps, 2);
  assert.equal(ran.json.state.values.a.x, 1);
  assert.equal(ran.json.effects, 2);

  const limited = runBin<GateFailureOutput>('runtime/bin/agent-worker', { definition, mode: 'run', limits: { maxSteps: 0 } });
  assert.equal(limited.status, 1);
  assert.equal(limited.json.stage, 'gates');
  assert.equal(limited.json.first.code, 'E_GATE_BUDGET');

  const raised = runBin<GateFailureOutput>('runtime/bin/agent-worker', {
    definition: { document: definition.document, do: [{ id: 'boom', kind: 'raise', error: 'nope' }] },
    mode: 'run',
  });
  assert.equal(raised.status, 1);
  assert.equal(raised.json.stage, 'gates');
  assert.equal(raised.json.first.code, 'E_GATE_VERDICT');

  const bad = runBin<CodeOutput>('runtime/bin/agent-worker', '{not json');
  assert.equal(bad.status, 2);
  assert.equal(bad.json.code, 'E_AGENT_JOB_INVALID');

  const both = runBin<CodeOutput>('runtime/bin/agent-worker', { draft: { goal: 'g', steps: [] }, definition });
  assert.equal(both.status, 2);
  assert.equal(both.json.code, 'E_AGENT_JOB_INVALID');
});

test('agent-dispatcher loads the injected sink module and dispatches real outbox entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-dispatch-'));
  const seen = join(dir, 'seen.txt');
  const okModule = join(dir, 'ok.mjs');
  writeFileSync(okModule, `import { appendFileSync } from 'node:fs';\nexport default function deliver(entry) { appendFileSync(${JSON.stringify(seen)}, entry.idempotencyKey + '\\n'); }\n`);
  const failModule = join(dir, 'fail.mjs');
  writeFileSync(failModule, `export default function deliver() { const e = new Error('down'); e.code = 'E_TEST_DOWN'; throw e; }\n`);
  try {
    const missing = runBin<CodeOutput>('runtime/bin/agent-dispatcher', { entries: [] });
    assert.equal(missing.status, 2);
    assert.equal(missing.json.code, 'E_AGENT_OUTBOX_SINK');

    const entries = [
      { instanceId: 'r', taskPointer: 'a', attempt: 0, payload: { n: 1 } },
      { instanceId: 'r', taskPointer: 'b', attempt: 0, payload: { n: 2 } },
    ];
    const ok = runBin<DispatchOkOutput>('runtime/bin/agent-dispatcher', { entries, deliverModule: okModule });
    assert.equal(ok.status, 0);
    assert.equal(ok.json.delivered, 2);
    assert.equal(ok.json.pending, 0);

    const failed = runBin<DispatchFailOutput>('runtime/bin/agent-dispatcher', { entries, deliverModule: failModule });
    assert.equal(failed.status, 1);
    assert.equal(failed.json.delivered, 0);
    assert.equal(failed.json.code, 'E_TEST_DOWN');
    assert.equal(failed.json.pending, 2);

    const bad = runBin('runtime/bin/agent-dispatcher', { entries: 'nope', deliverModule: okModule });
    assert.equal(bad.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('skill-worker serves gates, search, induction and ingestion from real inputs', () => {
  const gates = runBin<SkillGateOutput>('runtime/bin/skill-worker', {
    op: 'gates',
    skill: { steps: [{ op: 'fetch' }, { op: 'post' }] },
    registry: { ops: ['fetch', 'post'] },
    holdout: { withSkill: 0.8, without: 0.5 },
  });
  assert.equal(gates.status, 0);
  assert.equal(gates.json.ok, true);

  const refused = runBin<CodeOutput>('runtime/bin/skill-worker', {
    op: 'gates',
    skill: { steps: [{ op: 'eval' }, { op: 'post' }] },
    registry: { ops: ['fetch', 'post'] },
  });
  assert.equal(refused.status, 1);
  assert.equal(refused.json.code, 'E_SKILL_UNSAFE');

  const search = runBin<SearchOutput>('runtime/bin/skill-worker', {
    op: 'search',
    query: 'deploy cluster',
    docs: [
      { digest: 'd1', path: ['ops', 'deploy'], name: 'deploy', steps: [{ op: 'fetch' }] },
      { digest: 'd2', path: ['ops', 'audit'], name: 'audit', steps: [{ op: 'read' }] },
    ],
  });
  assert.equal(search.status, 0);
  assert.equal(search.json.result.hits[0]!.id, 'd1');

  const induced = runBin<InduceOutput>('runtime/bin/skill-worker', {
    op: 'induce',
    traces: [
      { satisfied: true, steps: [{ tool: 'fetch' }, { tool: 'post' }] },
      { satisfied: true, steps: [{ tool: 'fetch' }, { tool: 'post' }] },
    ],
  });
  assert.equal(induced.status, 0);
  assert.deepEqual(induced.json.result.admitted, ['fetch', 'post']);

  const ingested = runBin<IngestOutput>('runtime/bin/skill-worker', {
    op: 'ingest',
    kind: 'code',
    source: 'repo://demo',
    text: 'function deploy() {\n  return 1;\n}\n',
  });
  assert.equal(ingested.status, 0);
  assert.equal(ingested.json.result.kind, 'code');

  const unknown = runBin<CodeOutput>('runtime/bin/skill-worker', { op: 'nope' });
  assert.equal(unknown.status, 2);
  assert.equal(unknown.json.code, 'E_SKILL_OP_UNKNOWN');

  const bad = runBin<CodeOutput>('runtime/bin/skill-worker', '{oops');
  assert.equal(bad.status, 2);
  assert.equal(bad.json.code, 'E_SKILL_JOB_INVALID');
});

test('agent-worker executes effects through the composition root loaded from a host module', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-ports-'));
  const runtimeEntry = JSON.stringify(join(root, 'packages', 'runtime', 'dist', 'index.js'));
  const host = (name: string, body: string) => {
    const file = join(dir, name);
    writeFileSync(file, body);
    return file;
  };
  const okModule = host('host-ok.mjs', `import { createOperonRuntime as compose, sandbox } from ${JSON.stringify(`file://${join(root, 'packages', 'runtime', 'dist', 'index.js')}`)};\nexport function createOperonRuntime(environment) {\n  const registry = sandbox.createProviderRegistry();\n  registry.register('test', { run: async (req) => { const enc = new TextEncoder(); return { exitCode: 0, stdout: enc.encode('ran ' + req.command.join(' ')), artifacts: [] }; } });\n  registry.freeze();\n  return compose({ sandbox: { registry, providerId: 'test' }, ...environment });\n}\n`);
  const downModule = host('host-down.mjs', `import { createOperonRuntime as compose, sandbox } from ${JSON.stringify(`file://${join(root, 'packages', 'runtime', 'dist', 'index.js')}`)};\nexport function createOperonRuntime() {\n  const registry = sandbox.createProviderRegistry();\n  registry.register('test', { run: async () => { throw new Error('provider down'); } });\n  registry.freeze();\n  return compose({ sandbox: { registry, providerId: 'test' } });\n}\n`);
  const noFactory = host('no-factory.mjs', 'export const other = 1;\n');
  const badPort = host('bad-port.mjs', 'export function createOperonRuntime() { return {}; }\n');
  const noWorkflow = host('no-workflow.mjs', 'export function createOperonRuntime() { return { sandbox: { run: async () => ({}) } }; }\n');
  const throws = host('throws.mjs', "export function createOperonRuntime() { const e = new Error('boom'); e.code = 'E_HOST_BOOT'; throw e; }\n");
  const configError = host('config-error.mjs', 'export function createOperonRuntime() { throw new TypeError("no message code"); }\n');
  try {
    const runDefinition = {
      document: definition.document,
      do: [{ id: 'ru', kind: 'run', ref: 'child', command: ['echo', 'hi'], opId: 'op-1' }],
    };
    const executed = runBin<ExecutedOutput>('runtime/bin/agent-worker', {
      definition: runDefinition, mode: 'run', execute: { runtimeModule: okModule },
    });
    assert.equal(executed.status, 0);
    assert.equal(executed.json.ok, true);
    assert.deepEqual(executed.json.executions, [{
      kind: 'sandbox',
      sandbox: {
        exitCode: 0, stdout: 'ran echo hi', stderr: '', artifacts: [], providerId: 'test',
        checks: { effectiveTier: 'J+D', degraded: false, providerId: 'test' },
      },
    }]);

    const down = runBin<ExecuteFailureOutput>('runtime/bin/agent-worker', {
      definition: runDefinition, mode: 'run', execute: { runtimeModule: downModule },
    });
    assert.equal(down.status, 1);
    assert.equal(down.json.stage, 'execute');
    assert.equal(down.json.code, 'E_SANDBOX_CRASH');
    assert.equal(down.json.message, 'sandbox provider failed: provider down');

    const noCommand = runBin<ExecuteFailureOutput>('runtime/bin/agent-worker', {
      definition: { document: definition.document, do: [{ id: 'ru', kind: 'run' }] },
      mode: 'run',
      execute: { runtimeModule: okModule },
    });
    assert.equal(noCommand.status, 1);
    assert.equal(noCommand.json.stage, 'execute');
    assert.equal(noCommand.json.code, 'E_EFFECT_INVALID');

    const waitDefinition = { document: definition.document, do: [{ id: 'w', kind: 'wait' }] };
    const inspected = runBin<ExecuteFailureOutput>('runtime/bin/agent-worker', {
      definition: waitDefinition, mode: 'run',
      execute: { runtimeModule: okModule, environment: { nowTick: 0 }, runId: 'run-1' },
    });
    assert.equal(inspected.status, 1);
    assert.equal(inspected.json.stage, 'execute');
    assert.equal(inspected.json.code, 'E_WORKFLOW_NOT_FOUND');

    const noRunId = runBin<ExecuteFailureOutput>('runtime/bin/agent-worker', {
      definition: waitDefinition, mode: 'run', execute: { runtimeModule: okModule },
    });
    assert.equal(noRunId.status, 1);
    assert.equal(noRunId.json.code, 'E_EFFECT_RUN_ID_REQUIRED');

    const portRefusals: Array<[unknown, number, string]> = [
      [true, 2, 'E_AGENT_JOB_INVALID'],
      [{}, 2, 'E_AGENT_PORT_INVALID'],
      [{ runtimeModule: join(dir, 'missing.mjs') }, 2, 'E_AGENT_PORT_INVALID'],
      [{ runtimeModule: noFactory }, 2, 'E_AGENT_PORT_INVALID'],
      [{ runtimeModule: badPort }, 2, 'E_AGENT_PORT_INVALID'],
      [{ runtimeModule: noWorkflow }, 2, 'E_AGENT_PORT_INVALID'],
      [{ runtimeModule: throws }, 2, 'E_HOST_BOOT'],
      [{ runtimeModule: configError }, 2, 'E_AGENT_PORT_INVALID'],
    ];
    for (const [execute, status, code] of portRefusals) {
      const refused = runBin<PortInvalidOutput>('runtime/bin/agent-worker', {
        definition: runDefinition, mode: 'run', execute,
      });
      assert.equal(refused.status, status, JSON.stringify(execute));
      assert.equal(refused.json.code, code, JSON.stringify(execute));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
