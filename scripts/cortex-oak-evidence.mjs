#!/usr/bin/env node
// Real cortex-ontology integration evidence for the OaK host kernel ports.
//
// Resolves `@agentix-e/cortex-memory` from the linked pre-release checkout,
// compiles a declarative ontology with cortex's shipped `createOntologyGate`,
// and projects it through every host kernel-port adapter (node, cluster,
// federation, browser). Each adapter must produce the same frozen kernel id
// when given the same evaluator id and a distinct one under its own default
// evaluator, execute a typed function over the corpus, refuse an unknown tool
// without throwing, and refuse an invalid ontology at construction time.
//
// The same script drives the cluster budget route group over the runtime spend
// ledger, which is the reference single-host ledger a cluster assembly can
// inject without a consensus log. Exits non-zero when any assertion fails and
// prints one JSON summary line on success.

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const fail = (message) => {
  console.error(`cortex-oak evidence failed: ${message}`);
  process.exit(1);
};
const expect = (condition, message) => {
  if (!condition) fail(message);
};

let cortexMemory;
try {
  cortexMemory = await import('@agentix-e/cortex-memory');
} catch (error) {
  console.error('cortex-oak evidence: @agentix-e/cortex-memory is not resolvable; link cortex first');
  console.error(String(error));
  process.exit(2);
}
const { createOntologyGate } = cortexMemory;
if (typeof createOntologyGate !== 'function') fail('cortex-memory does not export createOntologyGate');

const importBuilt = (relative) => import(pathToFileURL(path.join(ROOT, relative)).href);
const nodeHost = await importBuilt('packages/node/dist/index.js');
const clusterHost = await importBuilt('packages/cluster/dist/index.js');
const federationHost = await importBuilt('packages/federation/dist/index.js');
const browserHost = await importBuilt('packages/browser/dist/index.js');
const runtime = await importBuilt('packages/runtime/dist/index.js');
const { composeFunction } = runtime.oak;
const { createSpendLedger } = runtime.sandbox;

const ONTOLOGY = {
  id: 'urn:oak:evidence-stay',
  classes: [{ id: 'Stay', label: 'Stay' }, { id: 'Host', label: 'Host' }],
  properties: [
    {
      id: 'id', kind: 'datatype', domain: 'Stay',
      range: 'http://www.w3.org/2001/XMLSchema#string', required: true, primaryKey: true,
    },
    { id: 'name', kind: 'datatype', domain: 'Stay', range: 'http://www.w3.org/2001/XMLSchema#string' },
    { id: 'host', kind: 'object', domain: 'Stay', range: 'Host', required: true },
    { id: 'hostId', kind: 'datatype', domain: 'Host', range: 'http://www.w3.org/2001/XMLSchema#string', primaryKey: true },
    { id: 'superhost', kind: 'datatype', domain: 'Host', range: 'http://www.w3.org/2001/XMLSchema#boolean' },
  ],
};
const RECORDS = [
  { __type: 'Host', hostId: 'h1', superhost: true },
  { __type: 'Stay', id: 's1', name: 'Loft', host: 'h1' },
];
const NAMES = composeFunction({
  name: 'stay_names',
  accepts: 'Any',
  returns: 'RowSet',
  steps: [
    { op: 'lookup_entities', args: { type: 'Stay' } },
    { op: 'project_properties', args: { from: { ref: 'prev' }, properties: ['name'] } },
  ],
});

// The compiler is the shipped cortex surface: it compiles the declarative
// document into shapes and a content fingerprint; Operon pins the kernel to
// that fingerprint as its evaluator digest.
const cortex = { compileOntology: (document) => createOntologyGate(document) };
expect(typeof cortex.compileOntology(ONTOLOGY).fingerprint === 'string', 'cortex did not fingerprint the ontology');

const adapters = [
  ['node', nodeHost.createNodeOakKernelPort],
  ['cluster', clusterHost.createClusterOakKernelPort],
  ['federation', federationHost.createFederationOakKernelPort],
  ['browser', browserHost.createBrowserOakKernelPort],
];

const IDs = {};
const DEFAULTS = {};
for (const [name, createPort] of adapters) {
  const port = createPort({
    cortex, ontology: ONTOLOGY, records: RECORDS, functions: [NAMES], evaluatorId: 'cortex:evidence',
  });
  expect(port.contract === 'operon.oak.port/1', `${name} port contract drifted`);
  const listed = port.list();
  expect(listed.length === 1 && listed[0].name === 'stay_names', `${name} port list is wrong`);
  expect(/^[0-9a-f]{64}$/.test(listed[0].kernelId), `${name} port kernel id is not a digest`);
  expect(listed[0].generation === 0, `${name} port generation is not zero`);
  const executed = port.execute('stay_names', null);
  expect(executed.ok === true && Array.isArray(executed.value) && executed.value.length === 1,
    `${name} kernel function did not return the seeded stay`);
  expect(executed.value[0].name === 'Loft', `${name} kernel function returned the wrong row`);
  expect(Array.isArray(executed.trace) && executed.trace.length === 2, `${name} kernel trace is incomplete`);
  const unknown = port.execute('missing', null);
  expect(unknown.ok === false && unknown.code === 'E_OAK_TOOL_UNKNOWN', `${name} unknown tool was not refused`);
  IDs[name] = listed[0].kernelId;

  const defaultPort = createPort({ cortex, ontology: ONTOLOGY, records: RECORDS, functions: [NAMES] });
  DEFAULTS[name] = defaultPort.list()[0].kernelId;

  let refused = false;
  try {
    createPort({
      cortex: { compileOntology: () => { throw new Error('DL violation'); } },
      ontology: ONTOLOGY, records: RECORDS,
    });
  } catch {
    refused = true;
  }
  expect(refused, `${name} adapter accepted a cortex refusal`);
}
const shared = new Set(Object.values(IDs));
expect(shared.size === 1, `host adapters disagree on the kernel id: ${JSON.stringify(IDs)}`);
expect(new Set(Object.values(DEFAULTS)).size === 4, 'default evaluator ids did not stay host-specific');

// Cluster budget routes over the runtime spend ledger satisfy the ledger seam
// without a consensus log (the single-host reference wiring).
const ledger = createSpendLedger();
const cluster = clusterHost.createCluster({
  verify: (token) => {
    if (token === 'admin') return { sub: 'admin', scopes: ['admin'] };
    if (token === 'reader') return { sub: 'reader', scopes: ['read'] };
    return null;
  },
  ports: clusterHost.createClusterBudgetPorts({ ledger }),
});
const callCluster = (method, requestPath, body, token = 'admin') => cluster.handle({
  method,
  path: requestPath,
  headers: {
    authorization: `Bearer ${token}`,
    ...(method === 'GET' ? {} : { 'idempotency-key': `evidence-${method}-${requestPath}-${body?.capabilityId ?? body?.operationKey ?? ''}` }),
  },
  ...(body === undefined ? {} : { body }),
});
const registered = await callCluster('POST', '/control/budgets/capabilities', { capabilityId: 'evidence', total: 5 });
expect(registered.status === 200, 'cluster budget register failed');
expect(registered.body.results[0].remaining === 5, 'cluster budget register did not allocate');
const reserved = await callCluster('POST', '/control/budgets/capabilities/evidence/reserve', {
  operationKey: 'op-1', amount: 2,
});
expect(reserved.status === 200, 'cluster budget reserve failed');
const token = reserved.body.results[0].token;
const committed = await callCluster('POST', '/control/budgets/capabilities/evidence/operations/op-1/commit', {
  token, outcome: 'executed',
});
expect(committed.status === 200 && committed.body.results[0].state === 'executed', 'cluster budget commit failed');
const state = await callCluster('GET', '/control/budgets/state', undefined, 'reader');
expect(state.status === 200 && state.body.results[0].capabilities.evidence.consumed === 2,
  'cluster budget state did not show the charge');

console.log(JSON.stringify({
  ok: true,
  cortex: '@agentix-e/cortex-memory createOntologyGate',
  sharedKernelId: [...shared][0],
  defaultKernelIds: DEFAULTS,
  clusterBudget: { remaining: registered.body.results[0].remaining, consumed: 2 },
}));
