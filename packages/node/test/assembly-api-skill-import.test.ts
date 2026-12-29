import test from 'node:test';
import assert from 'node:assert/strict';
import { skills as __skills } from '@agentix-e/operon-runtime';
import {
  API_SKILL_IMPORT_STAGES, apiSkillMemoryNote, createApiSkillImport, deriveApiSkillOntology,
  NODE_ERRORS,
} from '../dist/index.js';
import type { ApiSkillImportInput, ApiSkillImportOptions } from '../dist/index.js';
import { NodeError } from '../dist/errors.js';

const DOC = {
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

const docWithManyOperations = (count: number): Record<string, unknown> => {
  const paths: Record<string, unknown> = {};
  for (let index = 0; index < count; index += 1) {
    paths[`/items/${String(index)}`] = {
      get: {
        operationId: `getItem${String(index)}`,
        summary: `Get item ${String(index)}`,
        responses: { '200': { description: 'ok' } },
      },
    };
  }
  return {
    openapi: '3.0.3',
    info: { title: 'Items API' },
    servers: [{ url: 'https://items.example.test' }],
    paths,
  };
};

const baseInput = (overrides: Partial<ApiSkillImportInput> = {}): ApiSkillImportInput => ({
  descriptors: { openapi: [DOC] },
  task: 'get an order',
  platform: 'claude-code',
  category: 'api',
  name: 'orders-skill',
  approve: true,
  ...overrides,
});

const makeOptions = (overrides: Partial<ApiSkillImportOptions> = {}): ApiSkillImportOptions & {
  wiki: __skills.SkillWiki;
} => ({ wiki: new __skills.SkillWiki(), ...overrides } as never);

const isNode = (code: string) => (error: unknown): boolean =>
  error instanceof NodeError && error.code === code;

test('createApiSkillImport validates its options', () => {
  assert.throws(() => createApiSkillImport(null as never), isNode(NODE_ERRORS.SKILL_IMPORT_INPUT));
  assert.throws(() => createApiSkillImport({} as never), isNode(NODE_ERRORS.SKILL_IMPORT_INPUT));
  assert.throws(() => createApiSkillImport({ wiki: { put: () => undefined } } as never),
    isNode(NODE_ERRORS.SKILL_IMPORT_INPUT));
  assert.throws(
    () => createApiSkillImport({ wiki: new __skills.SkillWiki(), memory: {} } as never),
    isNode(NODE_ERRORS.SKILL_IMPORT_INPUT),
  );
});

test('api description import projects skill, ontology and memory in stage order', async () => {
  const options = makeOptions();
  const importer = createApiSkillImport(options);
  assert.deepEqual(importer.stages, API_SKILL_IMPORT_STAGES);
  const result = await importer.importFromDescription(baseInput());
  assert.equal(result.ok, true, String(result.detail));
  assert.equal(result.stage, 'memory');
  assert.equal(result.code, null);
  assert.deepEqual(result.stages.map((record) => record.stage), [...API_SKILL_IMPORT_STAGES]);
  assert.ok(result.stages.every((record) => record.ok));
  assert.equal(result.name, 'orders-skill');
  assert.equal(result.steps, 1);
  assert.equal(result.path?.slice(0, 3).join('/'), 'skills/claude-code/api');
  assert.equal(result.path?.length, 4);
  assert.equal(result.catalogDigest?.length, 64);
  assert.equal(result.skillDigest?.length, 64);
  assert.equal(result.digest?.length, 64);
  assert.equal(result.reviewId !== null, true);
  assert.equal(result.retrievalRank, 1);
  assert.equal(result.memory, null);
  assert.equal(result.ontology?.id, `urn:operon:apiskill:${result.path?.[3]}`);
  assert.equal(result.ontology?.frozen, true);
  assert.equal(result.ontology?.records, 1);
  assert.equal(result.ontology?.fingerprint, `sha256:${result.catalogDigest}`);
  const node = options.wiki.get(result.digest!) as { steps: Array<Record<string, unknown>>; compatibility: Record<string, unknown> };
  assert.equal(node.steps[0]!.op, 'fetch');
  assert.equal(node.steps[0]!.tool, 'getOrder');
  assert.equal(node.steps[0]!.method, 'GET');
  assert.equal(node.compatibility.catalogDigest, result.catalogDigest);
  assert.equal(options.wiki.list().length, 1);
});

test('explicit ids, versions and deterministic projection are stable', async () => {
  const options = makeOptions();
  const importer = createApiSkillImport(options);
  const first = await importer.importFromDescription(baseInput({ id: 'abcdef123456', version: '1.2.3' }));
  assert.equal(first.ok, true);
  assert.equal(first.path?.[3], 'abcdef123456');
  const second = await importer.importFromDescription(baseInput());
  const again = await importer.importFromDescription(baseInput());
  assert.equal(second.digest, again.digest);
  assert.equal(second.path?.[3], again.path?.[3]);
  const otherTask = await importer.importFromDescription(baseInput({ task: 'get the order details' }));
  assert.equal(otherTask.ok, true);
  assert.notEqual(otherTask.path?.[3], second.path?.[3]);
  assert.equal(options.wiki.list().length, 3);
});

test('memory notes are proposed synchronously or asynchronously with admitted outcomes', async () => {
  const calls: unknown[] = [];
  const syncOptions = makeOptions({
    memory: { propose: (input: unknown) => { calls.push(input); return { ok: true, admitted: true, id: 'm-1' }; } },
  });
  const syncResult = await createApiSkillImport(syncOptions).importFromDescription(baseInput());
  assert.equal(syncResult.ok, true);
  assert.deepEqual(syncResult.memory, { admitted: true, id: 'm-1', code: null });
  const proposal = calls[0] as { text: string; id: string; context: Record<string, unknown> };
  assert.equal(proposal.id, `api-skill:${syncResult.digest!.slice(0, 16)}`);
  assert.equal(proposal.text.includes('API skill "orders-skill"'), true);
  assert.equal(proposal.text.includes('GET /orders/{orderId} (getOrder)'), true);
  assert.equal(proposal.context.catalog, syncResult.catalogDigest);

  const asyncOptions = makeOptions({
    memory: { propose: async () => ({ ok: true, admitted: false }) },
  });
  const asyncResult = await createApiSkillImport(asyncOptions).importFromDescription(baseInput());
  assert.equal(asyncResult.ok, true);
  assert.deepEqual(asyncResult.memory, { admitted: false, id: null, code: null });
  const stage = asyncResult.stages.find((record) => record.stage === 'memory');
  assert.equal(stage?.detail, 'memory note not admitted');
});

test('memory refusals surface their codes and failures fail closed', async () => {
  const degraded = await createApiSkillImport(makeOptions({
    memory: { propose: () => ({ ok: false, degraded: true, code: 'E_MEMORY_DEGRADED', cause: 'offline' }) },
  })).importFromDescription(baseInput());
  assert.equal(degraded.ok, false);
  assert.equal(degraded.stage, 'memory');
  assert.equal(degraded.code, 'E_MEMORY_DEGRADED');
  assert.equal(degraded.detail, 'offline');
  assert.equal(degraded.digest !== null, true);
  assert.equal(degraded.ontology?.frozen, true);

  const noCause = await createApiSkillImport(makeOptions({
    memory: { propose: () => ({ ok: false }) },
  })).importFromDescription(baseInput());
  assert.equal(noCause.code, NODE_ERRORS.MEMORY_FAILED);
  assert.equal(noCause.detail, 'memory propose degraded');

  const nonObject = await createApiSkillImport(makeOptions({
    memory: { propose: () => null },
  })).importFromDescription(baseInput());
  assert.equal(nonObject.code, NODE_ERRORS.MEMORY_FAILED);
  assert.equal(nonObject.detail, 'memory propose returned a non-object');

  const missingAdmitted = await createApiSkillImport(makeOptions({
    memory: { propose: () => ({ ok: true }) },
  })).importFromDescription(baseInput());
  assert.equal(missingAdmitted.code, NODE_ERRORS.MEMORY_FAILED);
  assert.equal(missingAdmitted.detail, 'memory propose result needs a boolean admitted');

  const thrown = await createApiSkillImport(makeOptions({
    memory: { propose: () => { throw new Error('boom'); } },
  })).importFromDescription(baseInput());
  assert.equal(thrown.code, NODE_ERRORS.MEMORY_FAILED);
  assert.equal(thrown.detail, 'boom');

  const codedThrow = await createApiSkillImport(makeOptions({
    memory: { propose: () => { throw Object.assign(new Error('limit'), { code: 'E_MEMORY_LIMIT' }); } },
  })).importFromDescription(baseInput());
  assert.equal(codedThrow.code, 'E_MEMORY_LIMIT');

  const stringThrow = await createApiSkillImport(makeOptions({
    memory: { propose: () => { throw 'raw-memory-failure'; } },
  })).importFromDescription(baseInput());
  assert.equal(stringThrow.code, NODE_ERRORS.MEMORY_FAILED);
  assert.equal(stringThrow.detail, 'raw-memory-failure');
});

test('input shape refusals happen before any descriptor work', async () => {
  const importer = createApiSkillImport(makeOptions());
  const bad: unknown[] = [
    null, 'x',
    { ...baseInput(), task: '  ' },
    { ...baseInput(), task: 7 },
    { ...baseInput(), platform: 'bad/segment' },
    { ...baseInput(), platform: 3 },
    { ...baseInput(), category: '' },
    { ...baseInput(), category: 9 },
    { ...baseInput(), id: 'XYZ' },
    { ...baseInput(), id: 5 },
    { ...baseInput(), descriptors: [] },
    { ...baseInput(), descriptors: 'openapi' },
  ];
  for (const input of bad) {
    const result = await importer.importFromDescription(input as never);
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'ingest');
    assert.equal(result.code, NODE_ERRORS.SKILL_IMPORT_INPUT);
    assert.equal(result.stages.length, 0);
  }
});

test('descriptor ingest and composition refusals carry their upstream codes', async () => {
  const importer = createApiSkillImport(makeOptions());
  const unknownKey = await importer.importFromDescription(baseInput({
    descriptors: { unknown: [] },
  }));
  assert.equal(unknownKey.ok, false);
  assert.equal(unknownKey.stage, 'ingest');
  assert.equal(unknownKey.code, __skills.API_SKILL_ERRORS.INPUT);

  const empty = await importer.importFromDescription(baseInput({ descriptors: {} }));
  assert.equal(empty.ok, false);
  assert.equal(empty.stage, 'ingest');
  assert.equal(empty.code, __skills.API_SKILL_ERRORS.NO_OPERATION);
  assert.equal(empty.detail, 'descriptor map produced no operations');

  const malformed = await importer.importFromDescription(baseInput({
    descriptors: { openapi: [{ openapi: 'x' }] },
  }));
  assert.equal(malformed.ok, false);
  assert.equal(malformed.stage, 'ingest');
  assert.equal(malformed.code !== NODE_ERRORS.SKILL_IMPORT_INPUT, true);

  const unmatched = await importer.importFromDescription(baseInput({ task: 'zzzz qqqq' }));
  assert.equal(unmatched.ok, false);
  assert.equal(unmatched.stage, 'compose');
  assert.equal(unmatched.code, __skills.API_SKILL_ERRORS.NO_OPERATION);
  assert.equal(unmatched.catalogDigest?.length, 64);
});

test('review requires explicit approval and records the actor', async () => {
  const wiki = new __skills.SkillWiki();
  const importer = createApiSkillImport({ wiki });
  const unapproved = await importer.importFromDescription(baseInput({ approve: false }));
  assert.equal(unapproved.ok, false);
  assert.equal(unapproved.stage, 'review');
  assert.equal(unapproved.code, 'E_SKILL_REVIEW_REQUIRED');
  assert.equal(wiki.list().length, 0);
  assert.equal(unapproved.ontology?.frozen, true);
  assert.equal(unapproved.reviewId !== null, true);
  assert.equal(unapproved.path?.length, 4);

  const approved = await importer.importFromDescription(
    baseInput({ approve: true, actor: 'carol', note: 'looks right' }),
  );
  assert.equal(approved.ok, true);
  assert.equal(approved.stages.find((record) => record.stage === 'review')?.detail, 'approved by carol');
  assert.equal(wiki.list().length, 1);

  const authored = makeOptions();
  const custom = await createApiSkillImport({ ...authored, author: 'dave' }).importFromDescription(baseInput());
  assert.equal(custom.ok, true);
  const node = authored.wiki.list()[0] as unknown as { provenance: { author: string } };
  assert.equal(node.provenance.author, 'dave');
});

test('index stage records a missing rank without refusing the import', async () => {
  const options = makeOptions({ dispatcher: { retrieve: () => [] } });
  const result = await createApiSkillImport(options).importFromDescription(baseInput());
  assert.equal(result.ok, true);
  assert.equal(result.retrievalRank, null);
  const index = result.stages.find((record) => record.stage === 'index');
  assert.equal(index?.ok, false);
  assert.equal(index?.detail, 'not returned by the dispatcher');
  const queryless = await createApiSkillImport(makeOptions({
    dispatcher: { retrieve: (query: string) => [{ digest: query.length > 0 ? '' : '' }] },
  })).importFromDescription(baseInput({ query: 'orders' }));
  assert.equal(queryless.ok, true);
  assert.equal(queryless.retrievalRank, null);
});

test('ontology derivation is deterministic over every catalog operation', async () => {
  const catalog = __skills.ingestApiSkill({ openapi: [DOC, docWithManyOperations(3)] }) as unknown as {
    operations: Array<{ operationId: string; method: string; pathTemplate: string }>;
    digest: string;
  };
  const derived = deriveApiSkillOntology(catalog as never, 'abcdef');
  assert.equal(derived.ontology.id, 'urn:operon:apiskill:abcdef');
  assert.equal((derived.records as unknown[]).length, catalog.operations.length);
  assert.deepEqual(derived.records[0], {
    __type: 'ApiOperation',
    operationId: catalog.operations[0]!.operationId,
    method: catalog.operations[0]!.method,
    path: catalog.operations[0]!.pathTemplate,
  });

  const many = __skills.ingestApiSkill({ openapi: [docWithManyOperations(14)] }) as unknown as never;
  const skill = {
    name: 'items', version: '0.1.0', task: 'list items', schema: 'operon.apiskill.skill/v1',
    steps: [], inputs: {},
  };
  const note = apiSkillMemoryNote(many, skill as never);
  assert.equal(note.includes('and 2 more'), true);
  assert.equal(note.length <= 2000, true);
  const small = __skills.ingestApiSkill({ openapi: [DOC] }) as unknown as never;
  const short = apiSkillMemoryNote(small, skill as never);
  assert.equal(short.includes('more'), false);
  assert.equal(short.includes('getOrder'), true);
});
