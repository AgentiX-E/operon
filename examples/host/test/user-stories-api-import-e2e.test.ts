// API-description user stories for the operon example host.
//
// Story: a user hands Operon an API description (OpenAPI schema, curl command
// or sample pair) plus a task statement and expects three usable artifacts
// after an explicit approval: a composed API skill registered in the
// SkillWiki and retrievable by the dispatcher, a frozen OaK ontology kernel
// over the catalog operations, and a memory note proposed through the host's
// injected memory runtime. Every case drives the real node assembly, the real
// SkillWiki, the real OaK kernel and the real reference memory runtime.

import test from 'node:test';
import assert from 'node:assert/strict';
import { agent as __agent, skills as __skills, oak as __oak } from '@agentix-e/operon-runtime';
import {
  API_SKILL_IMPORT_STAGES, apiSkillMemoryNote, createApiSkillImport, deriveApiSkillOntology,
  NODE_ERRORS,
} from '@agentix-e/operon-node';

const OPENAPI = {
  openapi: '3.0.3',
  info: { title: 'Orders API' },
  servers: [{ url: 'https://orders.example.test' }],
  paths: {
    '/orders/{orderId}': {
      get: {
        operationId: 'getOrder',
        summary: 'Get an order',
        parameters: [{ name: 'orderId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'ok' } },
      },
    },
  },
};

const OPENAPI_TWO_STEPS = {
  openapi: '3.0.3',
  info: { title: 'Orders API' },
  servers: [{ url: 'https://orders.example.test' }],
  paths: {
    '/orders': {
      post: {
        operationId: 'createOrder',
        summary: 'Create an order',
        responses: { '201': { description: 'created' } },
      },
    },
    '/orders/{orderId}': {
      get: {
        operationId: 'getOrder',
        summary: 'Get an order',
        parameters: [{ name: 'orderId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'ok' } },
      },
    },
  },
};

const memoryRuntime = () => __agent.createMemoryRuntime({
  provider: __agent.createReferenceMemoryProvider({}),
});

const options = (extra: Record<string, unknown> = {}) => {
  const wiki = new __skills.SkillWiki();
  const runtime = memoryRuntime();
  return {
    wiki,
    runtime,
    importer: createApiSkillImport({
      wiki,
      memory: { propose: (input: unknown) => runtime.propose(input) },
      ...extra,
    }),
  };
};

const input = (overrides: Record<string, unknown> = {}) => ({
  descriptors: { openapi: [OPENAPI] },
  task: 'get an order',
  platform: 'claude-code',
  category: 'orders-api',
  name: 'orders-skill',
  approve: true,
  actor: 'alice',
  ...overrides,
});

test('api import wires skill, ontology and memory through the real host', async () => {
  const { wiki, importer } = options();
  assert.deepEqual(importer.stages, API_SKILL_IMPORT_STAGES);
  const result = await importer.importFromDescription(input() as never);
  assert.equal(result.ok, true, String(result.detail));
  assert.equal(result.stages.every((record) => record.ok), true);
  assert.equal(wiki.list().length, 1);
  const node = wiki.list()[0] as { steps: Array<Record<string, unknown>>; path: string[] };
  assert.equal(node.path.join('/'), `skills/claude-code/orders-api/${result.path?.[3]}`);
  assert.equal(node.steps[0]!.operationId, 'getOrder');
  assert.equal(node.steps[0]!.op, 'fetch');
  assert.equal(result.ontology?.frozen, true);
  assert.equal(result.ontology?.fingerprint, `sha256:${result.catalogDigest}`);
  assert.equal(result.memory?.admitted, true);
  assert.equal(result.memory?.id?.startsWith('api-skill:'), true);
});

test('multi-step tasks compose ordered read and write steps', async () => {
  const { wiki, importer } = options();
  const result = await importer.importFromDescription(input({
    descriptors: { openapi: [OPENAPI_TWO_STEPS] },
    task: 'create an order then get an order',
    name: 'create-then-read',
  }) as never);
  assert.equal(result.ok, true, String(result.detail));
  assert.equal(result.steps, 2);
  const node = wiki.list()[0] as { steps: Array<Record<string, unknown>> };
  assert.deepEqual(node.steps.map((step) => step.op), ['write', 'fetch']);
  assert.deepEqual(node.steps.map((step) => step.operationId), ['createOrder', 'getOrder']);
});

test('curl descriptions import with the same artifacts', async () => {
  const { importer } = options();
  const result = await importer.importFromDescription(input({
    descriptors: { curl: ['curl -X GET https://orders.example.test/orders/ord-1'] },
    task: 'get an order',
    name: 'curl-orders',
  }) as never);
  assert.equal(result.ok, true, String(result.detail));
  assert.equal(result.ontology?.records, 1);
});

test('approval is required before any wiki projection', async () => {
  const { wiki, importer } = options();
  const refused = await importer.importFromDescription(input({ approve: false }) as never);
  assert.equal(refused.ok, false);
  assert.equal(refused.stage, 'review');
  assert.equal(refused.code, 'E_SKILL_REVIEW_REQUIRED');
  assert.equal(wiki.list().length, 0);
  assert.equal(refused.ontology?.frozen, true);
});

test('imports are deterministic and idempotent for identical inputs', async () => {
  const first = options();
  const second = options();
  const a = await first.importer.importFromDescription(input() as never);
  const b = await second.importer.importFromDescription(input() as never);
  assert.equal(a.digest, b.digest);
  assert.deepEqual(a.path, b.path);
  const again = await first.importer.importFromDescription(input() as never);
  assert.equal(again.digest, a.digest);
  assert.equal(first.wiki.list().length, 1);
  assert.equal(first.runtime.providerName.length > 0, true);
});

test('distinct tasks over one catalog project distinct wiki nodes', async () => {
  const { wiki, importer } = options();
  const read = await importer.importFromDescription(input() as never);
  const write = await importer.importFromDescription(input({
    descriptors: { openapi: [OPENAPI_TWO_STEPS] },
    task: 'create an order',
    name: 'orders-write',
  }) as never);
  assert.equal(read.ok, true);
  assert.equal(write.ok, true);
  assert.notEqual(read.path?.[3], write.path?.[3]);
  assert.equal(wiki.list().length, 2);
});

test('explicit namespace, version and id are preserved in the projection', async () => {
  const { wiki, importer } = options();
  const result = await importer.importFromDescription(input({
    platform: 'codex', category: 'commerce', id: '00ff00ff00ff', version: '2.0.0',
  }) as never);
  assert.equal(result.ok, true);
  assert.deepEqual(result.path, ['skills', 'codex', 'commerce', '00ff00ff00ff']);
  const node = wiki.get(result.digest!) as unknown as { compatibility: Record<string, unknown>; version: number };
  assert.equal(node.compatibility.skillDigest, result.skillDigest);
  assert.equal(node.version, 1);
});

test('ontology derivation stays tied to catalog operations', () => {
  const catalog = __skills.ingestApiSkill({ openapi: [OPENAPI_TWO_STEPS] }) as unknown as {
    operations: Array<{ operationId: string; method: string; pathTemplate: string }>;
    digest: string;
  };
  const derived = deriveApiSkillOntology(catalog as never, 'abcdef');
  assert.equal((derived.records as unknown[]).length, 2);
  const kernel = __oak.ontologyKernel({
    ontology: derived.ontology,
    records: derived.records,
    fingerprint: `sha256:${catalog.digest}`,
  }) as { frozen: boolean };
  assert.equal(kernel.frozen, true);
  const note = apiSkillMemoryNote(catalog as never, {
    name: 'two-step', version: '0.1.0', task: 'create then read', schema: 'operon.apiskill.skill/v1',
    steps: [], inputs: {},
  } as never);
  assert.equal(note.includes('createOrder'), true);
  assert.equal(note.length <= 2000, true);
});

test('unmatched tasks and malformed descriptors refuse before projection', async () => {
  const { wiki, importer } = options();
  const unmatched = await importer.importFromDescription(input({ task: 'zzzz qqqq' }) as never);
  assert.equal(unmatched.ok, false);
  assert.equal(unmatched.stage, 'compose');
  assert.equal(unmatched.code, 'E_COMPOSE_NO_OPERATION');
  const malformed = await importer.importFromDescription(input({ descriptors: { openapi: [{ openapi: 'x' }] } }) as never);
  assert.equal(malformed.ok, false);
  assert.equal(malformed.stage, 'ingest');
  const empty = await importer.importFromDescription(input({ descriptors: {} }) as never);
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'E_COMPOSE_NO_OPERATION');
  assert.equal(wiki.list().length, 0);
});

test('memory port refusals refuse the import without losing the projection record', async () => {
  const wiki = new __skills.SkillWiki();
  const importer = createApiSkillImport({
    wiki,
    memory: { propose: () => ({ ok: false, degraded: true, code: 'E_MEMORY_UNAVAILABLE', cause: 'offline' }) },
  });
  const result = await importer.importFromDescription(input() as never);
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'memory');
  assert.equal(result.code, 'E_MEMORY_UNAVAILABLE');
  assert.equal(result.digest !== null, true);
  assert.equal(result.ontology?.frozen, true);
  assert.equal(wiki.list().length, 1);
  const retried = await createApiSkillImport({
    wiki,
    memory: { propose: () => ({ ok: true, admitted: true, id: null }) },
  }).importFromDescription(input() as never);
  assert.equal(retried.ok, true);
  assert.equal(wiki.list().length, 1);
});

test('configuration mistakes surface as node skill-import input errors', () => {
  assert.throws(
    () => createApiSkillImport({} as never),
    (error: unknown) => (error as { code?: string }).code === NODE_ERRORS.SKILL_IMPORT_INPUT,
  );
  assert.throws(
    () => createApiSkillImport({ wiki: new __skills.SkillWiki(), memory: {} } as never),
    (error: unknown) => (error as { code?: string }).code === NODE_ERRORS.SKILL_IMPORT_INPUT,
  );
});

test('import input refusals name their invalid field', async () => {
  const { importer } = options();
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ task: '' }, 'task'],
    [{ platform: 'a/b' }, 'platform'],
    [{ category: 'a/b' }, 'category'],
    [{ id: 'ABCDEF' }, 'id'],
    [{ descriptors: 'nope' }, 'descriptors'],
  ];
  for (const [override, field] of cases) {
    const result = await importer.importFromDescription(input(override) as never);
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'ingest');
    assert.equal(result.code, NODE_ERRORS.SKILL_IMPORT_INPUT);
    assert.equal(result.detail?.includes(field), true, field);
  }
});
