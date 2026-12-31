import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OAK_KERNEL_PORT } from '@agentix-e/operon-specs';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { SkillWiki } = __skills;
import { HOST_ERRORS, HostError, createRuntimeHost } from '../dist/index.js';

const opId = (seed: string): string => createHash('sha256').update(seed).digest('hex');

test('createRuntimeHost composes the runtime with node storage, assembly, delegate and server', async () => {
  let calls = 0;
  const provider = {
    run: async (request: unknown) => {
      calls += 1;
      const { command } = request as { command: string[] };
      return { exitCode: 0, stdout: new TextEncoder().encode(command.join(' ')), artifacts: [] };
    },
  };
  const host = createRuntimeHost({
    providerId: 'echo',
    provider,
    tools: { add: (args) => Number(args.a) + Number(args.b) },
  });
  assert.equal(host.assembly.state, 'created');
  const echo = await host.assembly.ready();
  assert.deepEqual(echo, { agent: true, gateway: true, sandbox: true, skills: true });
  assert.equal(host.assembly.sandboxAdmission?.effectiveTier, 'J+D');
  assert.equal(host.assembly.sandboxAdmission?.isolationTier, 'S2');
  assert.equal(host.runtime.agent.skillIndex, null);

  const runRequest = {
    opId: opId('run-1'), runId: 'run-1', pc: 0, step: {}, effect: { type: 'run', command: ['echo', 'hi'] },
  };
  const first = await host.agentDelegate.delegate(runRequest, 'sess-1');
  assert.ok(first.ok);
  assert.equal((first.value as Record<string, unknown>).providerId, 'echo');
  assert.equal((first.value as Record<string, unknown>).stdout, 'echo hi');
  assert.equal(first.authority.position, 1);
  assert.match(first.authority.digest, /^[0-9a-f]{64}$/);

  const replay = await host.agentDelegate.delegate(runRequest, 'sess-1');
  assert.deepEqual(replay, first);
  assert.equal(calls, 1);

  const tool = await host.agentDelegate.delegate({
    opId: opId('tool-1'), runId: 'run-1', pc: 1, step: {},
    effect: { type: 'tool', tool: 'add', args: { a: 2, b: 5 } },
  }, 'sess-1');
  assert.ok(tool.ok);
  assert.equal(tool.value, 7);
  assert.equal(tool.authority.position, 2);

  const address = await host.server.listen();
  assert.match(address.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const position = await (await fetch(`${address.url}/node/position`)).json() as {
    ok: boolean; storage: { committedPosition: number };
  };
  assert.equal(position.ok, true);
  assert.equal(position.storage.committedPosition, 2);

  const http = await fetch(`${address.url}/node/agent/delegate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-operon-session': 'sess-1' },
    body: JSON.stringify({
      opId: opId('run-2'), runId: 'run-1', pc: 2, step: {}, effect: { type: 'run', command: ['/bin/true'] },
    }),
  });
  const receipt = await http.json() as {
    ok: boolean; value: Record<string, unknown>; authority: { position: number };
  };
  assert.equal(http.status, 200);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.value.exitCode, 0);
  assert.equal(receipt.authority.position, 3);
  assert.equal(calls, 2);

  await host.server.close();
  assert.equal(await host.assembly.close(), true);
  assert.equal(host.assembly.state, 'closed');
});

test('createRuntimeHost threads optional ports, files, development admission and server settings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-runtime-host-'));
  const storageFile = join(dir, 'storage.json');
  const journalFile = join(dir, 'journal.json');
  try {
    const wiki = new SkillWiki();
    wiki.put({ path: ['ops'], name: 'echo', steps: [{ op: 'fetch' }] });
    const memory = { remember: async () => {}, recall: async () => [] };
    const oak = {
      contract: OAK_KERNEL_PORT, list: () => [],
      execute: () => ({ ok: true as const, kind: 'value' as const, value: 1 }),
    };
    const host = createRuntimeHost({
      providerId: 'dev',
      provider: { run: async () => ({ exitCode: 0 }) },
      tools: {},
      sandboxTier: 'S0',
      available: ['J'],
      profile: 'development',
      capabilities: 'core',
      storageFile,
      journalFile,
      functions: { lookupTable: (args: Record<string, unknown>) => ({ table: args.table, seats: 2 }) },
      memory,
      oak,
      skills: wiki,
      limits: { maxReplan: 1, maxSteps: 2, maxToolCalls: 3 },
      server: { host: '127.0.0.1', port: 0, maxBodyBytes: 4096 },
    });
    const echo = await host.assembly.ready();
    assert.deepEqual(echo, { agent: true, gateway: false, sandbox: true, skills: false });
    assert.equal(host.assembly.sandboxAdmission?.effectiveTier, 'J');
    assert.equal(host.assembly.sandboxAdmission?.isolationTier, 'S0');
    assert.equal(host.runtime.agent.skillIndex !== null, true);
    assert.equal(host.runtime.agent.memory, memory);
    assert.equal(host.runtime.agent.oak, oak);
    assert.deepEqual(host.runtime.agent.limits, { maxReplan: 1, maxSteps: 2, maxToolCalls: 3 });

    const delegated = await host.agentDelegate.delegate({
      opId: opId('dev-run'), runId: 'run-dev', pc: 0, step: {}, effect: { type: 'run', command: ['true'] },
    }, 'sess-dev');
    assert.ok(delegated.ok);
    assert.equal(existsSync(storageFile), true);

    const submission = await host.runtime.submitPlan({
      goal: 'persist a workflow',
      steps: [{ id: 'one', kind: 'set', value: 1 }],
    });
    assert.equal(submission.run.status, 'completed');
    assert.equal(existsSync(journalFile), true);
    assert.ok((JSON.parse(readFileSync(journalFile, 'utf8')) as unknown[]).length > 0);

    await host.assembly.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createRuntimeHost defaults to an empty tool table and S2 production admission', async () => {
  const host = createRuntimeHost({ providerId: 'min', provider: { run: async () => ({ exitCode: 0 }) } });
  assert.equal(host.assembly.sandboxAdmission?.effectiveTier, 'J+D');
  const refused = await host.agentDelegate.delegate({
    opId: opId('missing-tool'), runId: 'run-min', pc: 0, step: {},
    effect: { type: 'tool', tool: 'absent' },
  }, 'sess-min');
  assert.deepEqual(refused, { ok: false, code: HOST_ERRORS.TOOL_UNKNOWN });
  await host.assembly.close();
});

test('createRuntimeHost refuses missing or malformed provider options', () => {
  const invalid: unknown[] = [
    null, [], 'options', {},
    { providerId: '' }, { providerId: 'p' },
    { providerId: 'p', provider: null }, { providerId: 'p', provider: { run: 'x' } },
  ];
  for (const candidate of invalid) {
    assert.throws(
      () => createRuntimeHost(candidate as never),
      (error: unknown) => error instanceof HostError && error.code === HOST_ERRORS.INPUT,
      JSON.stringify(candidate),
    );
  }
});


test('createRuntimeHost builds the oak port from injected cortex options', () => {
  const ontology = {
    id: 'urn:test:host',
    classes: [{ id: 'Item' }],
    properties: [{ id: 'name', kind: 'datatype', domain: 'Item', range: 'http://www.w3.org/2001/XMLSchema#string' }],
  };
  const seen: unknown[] = [];
  const host = createRuntimeHost({
    providerId: 'echo',
    provider: { run: async () => ({ exitCode: 0 }) },
    oakCortex: {
      cortex: { compileOntology: (doc: unknown) => { seen.push(doc); return { fingerprint: 'cortex-fp' }; } },
      ontology,
      records: [{ __type: 'Item', name: 'x' }],
    },
  });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], ontology);
  assert.equal(host.runtime.agent.oak?.contract, OAK_KERNEL_PORT);
  assert.deepEqual(host.runtime.agent.oak?.list(), []);
  assert.throws(
    () => createRuntimeHost({
      providerId: 'echo', provider: { run: async () => ({ exitCode: 0 }) },
      oak: host.runtime.agent.oak ?? undefined, oakCortex: {},
    }),
    (error: unknown) => error instanceof HostError && error.code === HOST_ERRORS.INPUT,
  );
});
