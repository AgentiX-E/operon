import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ingestApiSkill, composeSkill } from '../../dist/skills/index.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

interface BinResult { status: number | null; stdout: string; stderr: string }
const runBin = (bin: string, payload: unknown, args: string[] = []): BinResult => {
  const out = spawnSync(process.execPath, [join(root, 'packages', bin), ...args], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
  });
  return { status: out.status, stdout: out.stdout, stderr: out.stderr };
};
const runJson = <T = Record<string, unknown>>(bin: string, payload: unknown, args: string[] = []): { status: number | null; json: T } => {
  const out = runBin(bin, payload, args);
  return { status: out.status, json: JSON.parse(out.stdout) as T };
};

const ows = (tasks: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  document: { dsl: '1.1.0', namespace: 'ops', name: 'worker', version: '1.0.0' },
  do: tasks,
  ...extra,
});
const event = (type: string, data: unknown): Record<string, unknown> => ({
  id: `id-${type}`, specversion: '1.0', time: '2026-12-28T10:00:00.000Z',
  source: 'https://example.test/source', type, data,
});
const definition = {
  document: { dsl: '1.1.0', namespace: 'acme', name: 'flow', version: '1.0.0' },
  do: [{ set: { b: 2, a: 1 } }],
};

interface OwsRunOutput {
  ok: boolean; kind: string; digest: string; status: string; output: unknown;
  fault: { type: string } | null; nextRunAt: string | null; events: number;
}
interface OwsCheckOutput { ok: boolean; kind: string; issues: Array<{ path: string; code: string; message: string }> }
interface PrintErrorOutput { ok: boolean; code: string; message: string }

test('operon-worker runs an OWS document and reports the next fire time of its schedule', () => {
  const every = runJson<OwsRunOutput>('runtime/bin/operon-worker', {
    ows: ows([{ echo: { set: { seen: '${ .n }' } } }], { schedule: { every: { seconds: 30 } } }),
    input: { n: 7 },
    at: '2026-12-28T20:00:00.000Z',
  });
  assert.equal(every.status, 0);
  assert.equal(every.json.ok, true);
  assert.equal(every.json.status, 'completed');
  assert.deepEqual(every.json.output, { seen: 7 });
  assert.match(every.json.digest, /^[0-9a-f]{64}$/);
  assert.equal(every.json.nextRunAt, '2026-12-28T20:00:30.000Z');

  // An `after` schedule counts from the previous completion, not from `at`.
  const after = runJson<OwsRunOutput>('runtime/bin/operon-worker', {
    ows: ows([{ step: { set: { ok: true } } }], { schedule: { after: 'PT5S' } }),
    at: '2026-12-28T20:00:00.000Z',
    completedAt: '2026-12-28T20:00:07.000Z',
  });
  assert.equal(after.status, 0);
  assert.equal(after.json.nextRunAt, '2026-12-28T20:00:12.000Z');

  // Without a completion instant an `after` schedule cannot name its next fire.
  const pending = runJson<OwsRunOutput>('runtime/bin/operon-worker', {
    ows: ows([{ step: { set: { ok: true } } }], { schedule: { after: 'PT5S' } }),
    at: '2026-12-28T20:00:00.000Z',
  });
  assert.equal(pending.status, 0);
  assert.equal(pending.json.nextRunAt, null);
});

test('operon-worker projects the triggering events of an event schedule into the run input', () => {
  const projected = runJson<OwsRunOutput>('runtime/bin/operon-worker', {
    ows: ows([{ collect: { set: { all: '${ . }' } } }], {
      schedule: { on: { one: { with: { type: 'com.example.tick' } } }, read: 'data' },
    }),
    events: [event('com.example.tick', { n: 5 })],
    at: '2026-12-28T20:00:00.000Z',
  });
  assert.equal(projected.status, 0);
  assert.deepEqual(projected.json.output, { all: [{ n: 5 }] });
  assert.equal(projected.json.nextRunAt, null);

  // An envelope read keeps the event attributes; a plain input is ignored
  // whenever the schedule is event-driven.
  const envelope = runJson<OwsRunOutput>('runtime/bin/operon-worker', {
    ows: ows([{ collect: { set: { all: '${ . }' } } }], {
      schedule: { on: { one: { with: { type: 'com.example.tick' } } }, read: 'envelope' },
    }),
    input: { ignored: true },
    events: [event('com.example.tick', { n: 1 })],
    at: '2026-12-28T20:00:00.000Z',
  });
  assert.equal(envelope.status, 0);
  const projectedEvents = (envelope.json.output as { all: Array<Record<string, unknown>> }).all;
  assert.equal(projectedEvents[0]!.type, 'com.example.tick');
});

test('operon-worker reports a failed OWS run with its fault and exit code 1', () => {
  const failed = runJson<OwsRunOutput>('runtime/bin/operon-worker', {
    ows: ows([{ boom: { call: 'missing' } }]),
  });
  assert.equal(failed.status, 1);
  assert.equal(failed.json.ok, false);
  assert.equal(failed.json.status, 'failed');
  assert.equal(failed.json.fault?.type, 'E_TOOL_UNRESOLVED');

  const broken = runJson<OwsRunOutput>('runtime/bin/operon-worker', {
    ows: { document: { dsl: '1.1.0' }, do: [] },
  });
  assert.equal(broken.status, 1);
  assert.equal(broken.json.ok, false);
  assert.equal(broken.json.status, undefined);
});

test('operon-worker --check validates an OWS document or a definition without running it', () => {
  const valid = runJson<OwsCheckOutput>('runtime/bin/operon-worker', { ows: ows([{ a: { set: { v: 1 } } }]) }, ['--check']);
  assert.equal(valid.status, 0);
  assert.deepEqual(valid.json, { ok: true, kind: 'ows', issues: [], unsupported: [] });

  const invalid = runJson<OwsCheckOutput>('runtime/bin/operon-worker', { ows: { document: { dsl: '1.1.0' }, do: [] } }, ['--check']);
  assert.equal(invalid.status, 1);
  assert.equal(invalid.json.ok, false);
  assert.equal(invalid.json.kind, 'ows');
  assert.ok(invalid.json.issues.some((issue) => issue.path === '/document/namespace'));

  const definitionCheck = runJson<OwsCheckOutput>('runtime/bin/operon-worker', { definition }, ['--check']);
  assert.equal(definitionCheck.status, 0);
  assert.equal(definitionCheck.json.ok, true);
  assert.equal(definitionCheck.json.kind, 'definition');

  const badDefinition = runJson<OwsCheckOutput>('runtime/bin/operon-worker', {
    definition: { document: { dsl: '1.1.0', namespace: 'acme', name: 'flow', version: '1' }, do: [] },
  }, ['--check']);
  assert.equal(badDefinition.status, 1);
  assert.equal(badDefinition.json.ok, false);

  const neither = runJson<PrintErrorOutput>('runtime/bin/operon-worker', {}, ['--check']);
  assert.equal(neither.status, 2);
  assert.equal(neither.json.code, 'E_WORKER_JOB_INVALID');
});

test('operon-worker --print prints one definition canonically and refuses a bad one', () => {
  const printed = runBin('runtime/bin/operon-worker', { definition }, ['--print']);
  assert.equal(printed.status, 0);
  assert.equal(printed.stdout, '{\n  "do": [\n    {\n      "set": {\n        "a": 1,\n        "b": 2\n      }\n    }\n  ],\n  "document": {\n    "dsl": "1.1.0",\n    "name": "flow",\n    "namespace": "acme",\n    "version": "1.0.0"\n  }\n}\n');

  const bad = runJson<PrintErrorOutput>('runtime/bin/operon-worker', {
    definition: { document: { dsl: '1.1.0', namespace: 'acme', name: 'flow', version: '1' }, do: [] },
  }, ['--print']);
  assert.equal(bad.status, 2);
  assert.equal(bad.json.ok, false);
  assert.equal(bad.json.code, 'E_WORKFLOW_DEFINITION_INVALID');

  const missing = runJson<PrintErrorOutput>('runtime/bin/operon-worker', {}, ['--print']);
  assert.equal(missing.status, 2);
  assert.equal(missing.json.code, 'E_WORKER_JOB_INVALID');
});

test('operon-worker refuses unreadable jobs, unknown shapes and impossible schedules', () => {
  const notJson = runJson<PrintErrorOutput>('runtime/bin/operon-worker', '{not json');
  assert.equal(notJson.status, 2);
  assert.equal(notJson.json.code, 'E_WORKER_JOB_INVALID');

  const arrayJob = runJson<PrintErrorOutput>('runtime/bin/operon-worker', '[]');
  assert.equal(arrayJob.status, 2);
  assert.equal(arrayJob.json.code, 'E_WORKER_JOB_INVALID');

  const empty = runJson<PrintErrorOutput>('runtime/bin/operon-worker', {});
  assert.equal(empty.status, 2);
  assert.equal(empty.json.code, 'E_WORKER_JOB_INVALID');

  const badAt = runJson<PrintErrorOutput>('runtime/bin/operon-worker', { ows: ows([]), at: 'yesterday' });
  assert.equal(badAt.status, 2);
  assert.equal(badAt.json.code, 'E_WORKER_JOB_INVALID');

  const badCompletedAt = runJson<PrintErrorOutput>('runtime/bin/operon-worker', {
    ows: ows([]), at: '2026-12-28T20:00:00.000Z', completedAt: 'soon',
  });
  assert.equal(badCompletedAt.status, 2);
  assert.equal(badCompletedAt.json.code, 'E_WORKER_JOB_INVALID');

  const badEvents = runJson<PrintErrorOutput>('runtime/bin/operon-worker', { ows: ows([]), events: 'none' });
  assert.equal(badEvents.status, 2);
  assert.equal(badEvents.json.code, 'E_WORKER_JOB_INVALID');

  const help = runBin('runtime/bin/operon-worker', '', ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /usage: operon-worker/);
});

const MINI_SPEC = {
  openapi: '3.0.3',
  info: { title: 'Orders' },
  servers: [{ url: 'https://sandbox.api.example.com' }],
  paths: {
    '/orders': {
      post: {
        operationId: 'createOrder',
        summary: 'Create an order',
        requestBody: { content: { 'application/json': { schema: { type: 'object' }, example: { item: 'widget' } } } },
        responses: { '201': { description: 'created', content: { 'application/json': { example: { id: 'ord-1' } } } } },
      },
    },
  },
};

test('skill-worker exports a validated API skill as an Arazzo description', () => {
  const catalog = ingestApiSkill({ openapi: [MINI_SPEC] });
  const skill = composeSkill({ catalog, task: 'create an order for widget' });
  const exported = runJson<{ ok: boolean; op: string; result: { arazzo: string; workflows: Array<{ workflowId: string }> } }>(
    'runtime/bin/skill-worker',
    { op: 'arazzo', skill, catalog },
  );
  assert.equal(exported.status, 0);
  assert.equal(exported.json.ok, true);
  assert.equal(exported.json.op, 'arazzo');
  assert.equal(exported.json.result.arazzo, '1.0.1');
  assert.equal(exported.json.result.workflows[0]!.workflowId, (skill as { name: string }).name);

  const refused = runJson<PrintErrorOutput>('runtime/bin/skill-worker', { op: 'arazzo', skill: { schema: 'nope' }, catalog });
  assert.equal(refused.status, 2);
  assert.equal(refused.json.ok, false);
  assert.match(refused.json.code, /^E_/);
});


test('skill-worker groups induced variants by context and projects a resource candidate', () => {
  const variants = runJson<{ ok: boolean; op: string; result: Array<{ context: string; steps: Array<{ op: string }> }> }>(
    'runtime/bin/skill-worker',
    {
      op: 'variants',
      minPerContext: 1,
      traces: [
        { context: 'web', satisfied: true, steps: [{ tool: 'search' }, { tool: 'read' }] },
        { context: 'shell', satisfied: true, steps: [{ tool: 'exec' }] },
      ],
    },
  );
  assert.equal(variants.status, 0);
  assert.equal(variants.json.ok, true);
  assert.equal(variants.json.op, 'variants');
  assert.deepEqual(variants.json.result.map((entry) => entry.context), ['shell', 'web']);
  assert.deepEqual(variants.json.result[1]!.steps.map((step) => step.op), ['search', 'read']);

  const ingested = runJson<{ ok: boolean; result: Record<string, unknown> }>('runtime/bin/skill-worker', {
    op: 'ingest', kind: 'document', source: 'https://example.test/doc', text: '1. Open the form\n2. Submit it',
  });
  assert.equal(ingested.status, 0);
  const candidate = runJson<{ ok: boolean; op: string; result: { path: string[]; steps: Array<{ op: string }>; resources: string[] } }>(
    'runtime/bin/skill-worker',
    { op: 'candidate', resource: ingested.json.result, path: ['ops', 'form'] },
  );
  assert.equal(candidate.status, 0);
  assert.equal(candidate.json.op, 'candidate');
  assert.deepEqual(candidate.json.result.path, ['ops', 'form']);
  assert.equal(candidate.json.result.resources.length, 1);
  assert.ok(candidate.json.result.steps.length > 0);
});
