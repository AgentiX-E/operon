import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const runBin = (bin, payload) => {
  const out = spawnSync(process.execPath, [join(root, 'packages', bin)], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
  });
  return { status: out.status, json: JSON.parse(out.stdout), stderr: out.stderr };
};
const definition = {
  document: { dsl: '1.1.0', namespace: 'ops', name: 'demo', version: '1' },
  do: [
    { id: 'a', kind: 'set', value: { x: 1 } },
    { id: 'b', kind: 'call', tool: 'read' },
  ],
};

test('agent-worker compiles a draft, repairs defects and reports the frozen digest', () => {
  const compiled = runBin('agent/bin/agent-worker', {
    draft: { goal: 'read a value', steps: [{ kind: 'call', tool: 'read' }, { kind: 'bogus' }] },
    mode: 'compile',
  });
  assert.equal(compiled.status, 0);
  assert.equal(compiled.json.ok, true);
  assert.equal(compiled.json.mode, 'compile');
  assert.equal(compiled.json.instructions, 1);
  assert.match(compiled.json.digest, /^[0-9a-f]{64}$/);
  assert.equal(compiled.json.diagnostics.length, 1);

  const unresolved = runBin('agent/bin/agent-worker', {
    definition,
    registry: { tools: ['write'] },
  });
  assert.equal(unresolved.status, 1);
  assert.equal(unresolved.json.stage, 'resolve');
  assert.equal(unresolved.json.missing[0].code, 'E_STEP_UNKNOWN_TOOL');

  const unrepairable = runBin('agent/bin/agent-worker', { definition: { document: null, do: 5 } });
  assert.equal(unrepairable.status, 1);
  assert.equal(unrepairable.json.stage, 'validate');
});

test('agent-worker runs a definition to terminal state and refuses malformed jobs or gate failures', () => {
  const ran = runBin('agent/bin/agent-worker', { definition, input: { q: 'x' }, mode: 'run' });
  assert.equal(ran.status, 0);
  assert.equal(ran.json.ok, true);
  assert.equal(ran.json.state.done, true);
  assert.equal(ran.json.state.steps, 2);
  assert.equal(ran.json.state.values.a.x, 1);
  assert.equal(ran.json.effects, 2);

  const limited = runBin('agent/bin/agent-worker', { definition, mode: 'run', limits: { maxSteps: 0 } });
  assert.equal(limited.status, 1);
  assert.equal(limited.json.stage, 'gates');
  assert.equal(limited.json.first.code, 'E_GATE_BUDGET');

  const raised = runBin('agent/bin/agent-worker', {
    definition: { document: definition.document, do: [{ id: 'boom', kind: 'raise', error: 'nope' }] },
    mode: 'run',
  });
  assert.equal(raised.status, 1);
  assert.equal(raised.json.stage, 'gates');
  assert.equal(raised.json.first.code, 'E_GATE_VERDICT');

  const bad = runBin('agent/bin/agent-worker', '{not json');
  assert.equal(bad.status, 2);
  assert.equal(bad.json.code, 'E_AGENT_JOB_INVALID');

  const both = runBin('agent/bin/agent-worker', { draft: { goal: 'g', steps: [] }, definition });
  assert.equal(both.status, 2);
  assert.equal(both.json.code, 'E_AGENT_JOB_INVALID');
});

test('agent-dispatcher loads the injected sink module and dispatches real outbox entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-dispatch-'));
  const seen = join(dir, 'seen.txt');
  const okModule = join(dir, 'ok.mjs');
  writeFileSync(okModule, `import { appendFileSync } from 'node:fs';\nexport function deliver(entry) { appendFileSync(${JSON.stringify(seen)}, entry.idempotencyKey + '\\n'); }\n`);
  const failModule = join(dir, 'fail.mjs');
  writeFileSync(failModule, `export function deliver() { const e = new Error('down'); e.code = 'E_TEST_DOWN'; throw e; }\n`);
  try {
    const missing = runBin('agent/bin/agent-dispatcher', { entries: [] });
    assert.equal(missing.status, 2);
    assert.equal(missing.json.code, 'E_AGENT_OUTBOX_SINK');

    const entries = [
      { instanceId: 'r', taskPointer: 'a', attempt: 0, payload: { n: 1 } },
      { instanceId: 'r', taskPointer: 'b', attempt: 0, payload: { n: 2 } },
    ];
    const ok = runBin('agent/bin/agent-dispatcher', { entries, deliverModule: okModule });
    assert.equal(ok.status, 0);
    assert.equal(ok.json.delivered, 2);
    assert.equal(ok.json.pending, 0);

    const failed = runBin('agent/bin/agent-dispatcher', { entries, deliverModule: failModule });
    assert.equal(failed.status, 1);
    assert.equal(failed.json.delivered, 0);
    assert.equal(failed.json.code, 'E_TEST_DOWN');
    assert.equal(failed.json.pending, 2);

    const bad = runBin('agent/bin/agent-dispatcher', { entries: 'nope', deliverModule: okModule });
    assert.equal(bad.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('skill-worker serves gates, search, induction and ingestion from real inputs', () => {
  const gates = runBin('skills/bin/skill-worker', {
    op: 'gates',
    skill: { steps: [{ op: 'fetch' }, { op: 'post' }] },
    registry: { ops: ['fetch', 'post'] },
    holdout: { withSkill: 0.8, without: 0.5 },
  });
  assert.equal(gates.status, 0);
  assert.equal(gates.json.ok, true);

  const refused = runBin('skills/bin/skill-worker', {
    op: 'gates',
    skill: { steps: [{ op: 'eval' }, { op: 'post' }] },
    registry: { ops: ['fetch', 'post'] },
  });
  assert.equal(refused.status, 1);
  assert.equal(refused.json.code, 'E_SKILL_UNSAFE');

  const search = runBin('skills/bin/skill-worker', {
    op: 'search',
    query: 'deploy cluster',
    docs: [
      { digest: 'd1', path: ['ops', 'deploy'], name: 'deploy', steps: [{ op: 'fetch' }] },
      { digest: 'd2', path: ['ops', 'audit'], name: 'audit', steps: [{ op: 'read' }] },
    ],
  });
  assert.equal(search.status, 0);
  assert.equal(search.json.result.hits[0].id, 'd1');

  const induced = runBin('skills/bin/skill-worker', {
    op: 'induce',
    traces: [
      { satisfied: true, steps: [{ tool: 'fetch' }, { tool: 'post' }] },
      { satisfied: true, steps: [{ tool: 'fetch' }, { tool: 'post' }] },
    ],
  });
  assert.equal(induced.status, 0);
  assert.deepEqual(induced.json.result.admitted, ['fetch', 'post']);

  const ingested = runBin('skills/bin/skill-worker', {
    op: 'ingest',
    kind: 'code',
    source: 'repo://demo',
    text: 'function deploy() {\n  return 1;\n}\n',
  });
  assert.equal(ingested.status, 0);
  assert.equal(ingested.json.result.kind, 'code');

  const unknown = runBin('skills/bin/skill-worker', { op: 'nope' });
  assert.equal(unknown.status, 2);
  assert.equal(unknown.json.code, 'E_SKILL_OP_UNKNOWN');

  const bad = runBin('skills/bin/skill-worker', '{oops');
  assert.equal(bad.status, 2);
  assert.equal(bad.json.code, 'E_SKILL_JOB_INVALID');
});
