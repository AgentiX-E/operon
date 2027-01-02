#!/usr/bin/env node
// API-skill consistency protocol (benchmark side).
//
// Uses three deterministic, locally inlined OpenAPI 3.0 fixtures modelled on
// the public Petstore 3.0 operation set (pet, store and user resources). No
// network is used. For each fixture the script drives the API2Skill import
// path (`ingestApiSkill` plus the host API-description importer), compares the
// operation set and parameter signatures item-by-item with direct OpenAPI
// ingestion and with the MCP export, and evaluates the product skill gates.

import { skills as __skills } from '../../packages/runtime/dist/index.js';
import { createApiSkillImport } from '../../packages/node/dist/index.js';

const SCHEMA = 'operon.bench.protocol/1';
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

const jsonMedia = (schema) => ({ 'application/json': { schema } });
const okResponse = { '200': { description: 'ok' } };

const PETS_SPEC = {
  openapi: '3.0.3',
  info: { title: 'Petstore Pets API', version: '1.0.0' },
  servers: [{ url: 'https://petstore3.example.test/api/v3' }],
  paths: {
    '/pet': {
      post: {
        operationId: 'addPet',
        summary: 'Add a new pet',
        parameters: [{ name: 'X-Request-Id', in: 'header', required: false, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: jsonMedia({
            type: 'object',
            required: ['name', 'photoUrls'],
            properties: {
              id: { type: 'integer' }, name: { type: 'string' }, category: { type: 'string' },
              photoUrls: { type: 'array', items: { type: 'string' } }, status: { type: 'string' },
            },
          }),
        },
        responses: okResponse,
      },
    },
    '/pet/findByStatus': {
      get: {
        operationId: 'findPetsByStatus',
        summary: 'Find pets by status',
        parameters: [
          { name: 'status', in: 'query', required: true, schema: { type: 'string' } },
          { name: 'limit', in: 'query', required: false, schema: { type: 'integer' } },
        ],
        responses: okResponse,
      },
    },
    '/pet/{petId}': {
      get: {
        operationId: 'getPetById',
        summary: 'Find pet by id',
        parameters: [
          { name: 'petId', in: 'path', required: true, schema: { type: 'integer' } },
          { name: 'includeDetails', in: 'query', required: false, schema: { type: 'boolean' } },
        ],
        responses: okResponse,
      },
      delete: {
        operationId: 'deletePet',
        summary: 'Delete a pet',
        parameters: [
          { name: 'petId', in: 'path', required: true, schema: { type: 'integer' } },
          { name: 'api_key', in: 'header', required: false, schema: { type: 'string' } },
        ],
        responses: { '204': { description: 'deleted' } },
      },
    },
  },
};

const STORE_SPEC = {
  openapi: '3.0.3',
  info: { title: 'Petstore Store API', version: '1.0.0' },
  servers: [{ url: 'https://petstore3.example.test/api/v3' }],
  paths: {
    '/store/inventory': {
      get: { operationId: 'getInventory', summary: 'Return pet inventories by status', responses: okResponse },
    },
    '/store/order': {
      post: {
        operationId: 'placeOrder',
        summary: 'Place an order for a pet',
        requestBody: {
          required: true,
          content: jsonMedia({
            type: 'object',
            required: ['petId', 'quantity'],
            properties: {
              id: { type: 'integer' }, petId: { type: 'integer' }, quantity: { type: 'integer' },
              shipDate: { type: 'string' }, status: { type: 'string' }, complete: { type: 'boolean' },
            },
          }),
        },
        responses: okResponse,
      },
    },
    '/store/order/{orderId}': {
      get: {
        operationId: 'getOrderById',
        summary: 'Find purchase order by id',
        parameters: [{ name: 'orderId', in: 'path', required: true, schema: { type: 'integer' } }],
        responses: okResponse,
      },
      delete: {
        operationId: 'deleteOrder',
        summary: 'Delete purchase order by id',
        parameters: [{ name: 'orderId', in: 'path', required: true, schema: { type: 'integer' } }],
        responses: { '204': { description: 'deleted' } },
      },
    },
  },
};

const USER_SPEC = {
  openapi: '3.0.3',
  info: { title: 'Petstore User API', version: '1.0.0' },
  servers: [{ url: 'https://petstore3.example.test/api/v3' }],
  paths: {
    '/user': {
      post: {
        operationId: 'createUser',
        summary: 'Create user',
        requestBody: {
          required: true,
          content: jsonMedia({
            type: 'object',
            required: ['username'],
            properties: {
              id: { type: 'integer' }, username: { type: 'string' }, firstName: { type: 'string' },
              lastName: { type: 'string' }, email: { type: 'string' }, password: { type: 'string' },
              phone: { type: 'string' }, userStatus: { type: 'integer' },
            },
          }),
        },
        responses: okResponse,
      },
    },
    '/user/login': {
      get: {
        operationId: 'loginUser',
        summary: 'Log user into the system',
        parameters: [
          { name: 'username', in: 'query', required: true, schema: { type: 'string' } },
          { name: 'password', in: 'query', required: true, schema: { type: 'string' } },
        ],
        responses: okResponse,
      },
    },
    '/user/logout': {
      get: { operationId: 'logoutUser', summary: 'Log out current user', responses: okResponse },
    },
    '/user/{username}': {
      get: {
        operationId: 'getUserByName',
        summary: 'Get user by user name',
        parameters: [{ name: 'username', in: 'path', required: true, schema: { type: 'string' } }],
        responses: okResponse,
      },
      put: {
        operationId: 'updateUser',
        summary: 'Update user',
        parameters: [{ name: 'username', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: jsonMedia({
            type: 'object',
            properties: {
              firstName: { type: 'string' }, lastName: { type: 'string' }, email: { type: 'string' },
              password: { type: 'string' }, phone: { type: 'string' }, userStatus: { type: 'integer' },
            },
          }),
        },
        responses: okResponse,
      },
    },
  },
};

// Petstore 3.0 style local replicas of the public pet/store/user operation set.
const FIXTURES = [
  {
    id: 'petstore.pets',
    spec: PETS_SPEC,
    task: 'find pets by status and then add a pet',
    platform: 'bench',
    category: 'petstore-pets',
  },
  {
    id: 'petstore.store',
    spec: STORE_SPEC,
    task: 'get the inventory and then place an order',
    platform: 'bench',
    category: 'petstore-store',
  },
  {
    id: 'petstore.user',
    spec: USER_SPEC,
    task: 'get a user by username and then create a user',
    platform: 'bench',
    category: 'petstore-user',
  },
];

const CASES = [
  ...FIXTURES.map((fixture) => ({ id: fixture.id, kind: 'fixture', fixture })),
  { id: 'assert.operations-exact', kind: 'assert-operations' },
  { id: 'assert.signature-complete', kind: 'assert-signatures' },
  { id: 'assert.gates-pass', kind: 'assert-gates' },
];

const spec = {
  schema: SCHEMA,
  protocol: 'apiskill-consistency',
  needsNetwork: false,
  datasets: ['petstore-3.0 local OpenAPI replicas'],
  cases: CASES.map((entry) => entry.id),
};

const sorted = (values) => [...values].sort();
const sameList = (left, right) => JSON.stringify(sorted(left)) === JSON.stringify(sorted(right));

function expectedOperations(fixtureSpec) {
  const methods = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
  const out = new Map();
  for (const [path, pathItem] of Object.entries(fixtureSpec.paths)) {
    const pathParameters = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];
    for (const method of methods) {
      const operation = pathItem[method];
      if (operation === null || typeof operation !== 'object') continue;
      const operationId = operation.operationId;
      const parameters = [...pathParameters, ...(Array.isArray(operation.parameters) ? operation.parameters : [])];
      const record = {
        operationId,
        method: method.toUpperCase(),
        pathTemplate: path,
        parameters: parameters.map((parameter) => ({
          name: parameter.name,
          in: parameter.in,
          required: parameter.in === 'path' ? true : parameter.required === true,
        })),
      };
      const content = operation.requestBody?.content;
      if (content !== undefined && typeof content === 'object') {
        const mediaType = Object.prototype.hasOwnProperty.call(content, 'application/json')
          ? 'application/json' : Object.keys(content).sort()[0];
        const schema = content[mediaType]?.schema;
        if (schema !== undefined && schema !== null && typeof schema === 'object') {
          const properties = schema.properties !== null && typeof schema.properties === 'object'
            ? Object.keys(schema.properties) : [];
          const required = Array.isArray(schema.required) ? schema.required : [];
          record.requestBody = { contentType: mediaType, properties, required };
        } else {
          record.requestBody = { contentType: mediaType, properties: [], required: [] };
        }
      } else {
        record.requestBody = null;
      }
      const toolParams = parameters.filter((parameter) => parameter.in === 'path' || parameter.in === 'query');
      const toolProperties = [
        ...toolParams.map((parameter) => parameter.name),
        ...(record.requestBody?.properties ?? []),
      ];
      const toolRequired = [
        ...toolParams
          .filter((parameter) => parameter.in === 'path' || parameter.required === true)
          .map((parameter) => parameter.name),
        ...(record.requestBody?.required ?? []),
      ];
      record.toolSignature = {
        properties: sorted(new Set(toolProperties)),
        required: sorted(new Set(toolRequired)),
      };
      out.set(operationId, record);
    }
  }
  return out;
}

function catalogSignature(operation) {
  const parameters = operation.parameters.map((parameter) => ({
    name: parameter.name,
    in: parameter.in,
    required: parameter.required === true,
  }));
  let requestBody = null;
  if (operation.requestBody !== null && operation.requestBody !== undefined) {
    const schema = operation.requestBody.schema;
    const properties = schema !== null && typeof schema === 'object'
      && schema.properties !== null && typeof schema === 'object'
      ? Object.keys(schema.properties) : [];
    const required = schema !== null && typeof schema === 'object'
      && Array.isArray(schema.required) ? schema.required : [];
    requestBody = {
      contentType: operation.requestBody.contentType,
      properties: sorted(properties),
      required: sorted(required),
    };
  }
  return { parameters, requestBody };
}

function signatureEqual(expected, actual) {
  if (!sameList(expected.parameters.map((p) => `${p.in}:${p.name}:${String(p.required)}`),
    actual.parameters.map((p) => `${p.in}:${p.name}:${String(p.required)}`))) return false;
  if ((expected.requestBody === null) !== (actual.requestBody === null)) return false;
  if (expected.requestBody !== null && actual.requestBody !== null) {
    if (expected.requestBody.contentType !== actual.requestBody.contentType) return false;
    if (!sameList(expected.requestBody.properties, actual.requestBody.properties)) return false;
    if (!sameList(expected.requestBody.required, actual.requestBody.required)) return false;
  }
  return true;
}

function toolSignatureEqual(expected, tool) {
  const schema = tool.inputSchema;
  return sameList(expected.toolSignature.properties, Object.keys(schema.properties ?? {}))
    && sameList(expected.toolSignature.required, schema.required ?? []);
}

const createWiki = (impl) => new impl.SkillWiki();

if (args.includes('--list')) {
  process.stdout.write(`${JSON.stringify(spec)}\n`);
} else if (args.includes('--run')) {
  const aggregate = {
    operationsCompared: 0,
    operationsMissing: 0,
    operationsExtra: 0,
    signatureMismatches: 0,
    gateFailures: 0,
    validationFailures: 0,
    parityExact: true,
  };
  const rows = [];
  const perFixture = [];

  for (const fixture of FIXTURES) {
    const expected = expectedOperations(fixture.spec);
    const direct = __skills.ingestApiSkill({ openapi: [fixture.spec] });
    const repeated = __skills.ingestApiSkill({ openapi: [fixture.spec] });
    const directDeterministic = JSON.stringify(direct) === JSON.stringify(repeated);
    const expectedIds = [...expected.keys()];
    const actualIds = direct.operations.map((operation) => operation.operationId);
    const missing = expectedIds.filter((id) => !actualIds.includes(id));
    const extra = actualIds.filter((id) => !expectedIds.includes(id));

    let signatureMismatches = 0;
    const exported = __skills.toMcpTools(direct);
    const toolsById = new Map(exported.tools.map((tool) => [tool.xOperon.operationId, tool]));
    for (const operation of direct.operations) {
      const want = expected.get(operation.operationId);
      if (want === undefined) continue;
      aggregate.operationsCompared += 1;
      if (operation.method !== want.method || operation.pathTemplate !== want.pathTemplate) {
        signatureMismatches += 1;
        continue;
      }
      if (!signatureEqual(want, catalogSignature(operation))) signatureMismatches += 1;
      const tool = toolsById.get(operation.operationId);
      if (tool === undefined || !toolSignatureEqual(want, tool)) signatureMismatches += 1;
      else if (tool.xOperon.method !== operation.method || tool.xOperon.pathTemplate !== operation.pathTemplate) {
        signatureMismatches += 1;
      }
    }

    // API2Skill import path: host importer must ingest the same catalog digest.
    const wiki = createWiki(__skills);
    const importer = createApiSkillImport({ wiki, author: 'operon-api-import' });
    const imported = await importer.importFromDescription({
      descriptors: { openapi: [fixture.spec] },
      task: fixture.task,
      platform: fixture.platform,
      category: fixture.category,
      approve: true,
      actor: 'bench-reviewer',
    });
    const parity = imported.ok === true
      && imported.catalogDigest === direct.digest
      && imported.ontology?.records === direct.operations.length
      && imported.ontology?.frozen === true
      && imported.steps !== null && imported.steps >= 2;

    // Compose, validate and evaluate the product skill gates over the catalog.
    const composed = __skills.composeSkill({ catalog: direct, task: fixture.task });
    let validationOk = false;
    try {
      const validation = __skills.validateSkill(composed, direct);
      validationOk = validation.ok === true && validation.steps === composed.steps.length;
    } catch {
      validationOk = false;
    }
    const gateSkill = {
      steps: composed.steps.map((step) => ({
        op: step.safety === 'read' ? 'fetch' : 'write',
        tool: step.operationId,
        description: `${step.method} ${step.path}`,
      })),
    };
    const gates = __skills.evaluateGates(gateSkill, {
      registry: ['fetch', 'query', 'read', 'write', 'report', 'produce'],
      holdout: { withSkill: 1, without: 0 },
    });

    if (!parity) aggregate.parityExact = false;
    if (!validationOk) aggregate.validationFailures += 1;
    if (!gates.ok) aggregate.gateFailures += 1;
    aggregate.operationsMissing += missing.length;
    aggregate.operationsExtra += extra.length;
    aggregate.signatureMismatches += signatureMismatches;

    const ok = directDeterministic && missing.length === 0 && extra.length === 0
      && signatureMismatches === 0 && parity && validationOk && gates.ok;
    const row = {
      id: fixture.id,
      ok,
      expectedOperations: expected.size,
      actualOperations: direct.operations.length,
      missing,
      extra,
      signatureMismatches,
      directDeterministic,
      parity,
      catalogDigest: direct.digest,
      importedCatalogDigest: imported.catalogDigest,
      importedOk: imported.ok,
      importedStage: imported.stage,
      importedCode: imported.code,
      composedSteps: composed.steps.length,
      validationOk,
      gatesOk: gates.ok,
      gateOrder: gates.gates.map((gate) => gate.gate),
      gateRefusal: gates.ok ? null : gates.code,
    };
    rows.push(row);
    perFixture.push({ fixture: fixture.id, ok, signatureMismatches, gatesOk: gates.ok });
    if (!ok) {
      // Per-fixture failures are measured, but the aggregate cases below keep
      // the report a complete table instead of aborting early.
    }
  }

  const fixturesOk = perFixture.every((item) => item.ok);
  const operationsOk = aggregate.operationsMissing === 0 && aggregate.operationsExtra === 0;
  const signaturesOk = aggregate.signatureMismatches === 0;
  const gatesOk = aggregate.gateFailures === 0 && aggregate.validationFailures === 0;
  for (const entry of CASES) {
    if (entry.kind === 'assert-operations') {
      rows.push({
        id: entry.id, ok: operationsOk,
        operationsCompared: aggregate.operationsCompared,
        operationsMissing: aggregate.operationsMissing,
        operationsExtra: aggregate.operationsExtra,
      });
    } else if (entry.kind === 'assert-signatures') {
      rows.push({
        id: entry.id, ok: signaturesOk,
        operationsCompared: aggregate.operationsCompared,
        signatureMismatches: aggregate.signatureMismatches,
      });
    } else if (entry.kind === 'assert-gates') {
      rows.push({
        id: entry.id, ok: gatesOk,
        gateFailures: aggregate.gateFailures,
        validationFailures: aggregate.validationFailures,
      });
    }
  }

  const passed = fixturesOk && operationsOk && signaturesOk && gatesOk;
  const report = {
    schema: SCHEMA,
    protocol: spec.protocol,
    status: passed ? 'passed' : 'failed',
    cases: rows.length,
    metrics: {
      operationsCompared: aggregate.operationsCompared,
      signatureMismatches: aggregate.signatureMismatches,
      gateFailures: aggregate.gateFailures,
      parityExact: aggregate.parityExact && operationsOk && signaturesOk,
      operationsMissing: aggregate.operationsMissing,
      operationsExtra: aggregate.operationsExtra,
      validationFailures: aggregate.validationFailures,
    },
    rows,
  };
  const out = option('--out');
  if (out !== null) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  }
  process.stdout.write(`${JSON.stringify(report)}\n`);
  if (!passed) process.exitCode = 1;
} else {
  process.stderr.write('usage: node benchmarks/apiskill/run.mjs --list | --run [--out FILE]\n');
  process.exitCode = 2;
}
