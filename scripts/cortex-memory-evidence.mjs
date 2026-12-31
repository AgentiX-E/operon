#!/usr/bin/env node
// Real cortex-memory integration evidence for every host memory adapter.
//
// Resolves `@agentix-e/cortex-memory` from the linked pre-release checkout
// (CI clones and builds cortex, then links it into node_modules), composes a
// real `CortexSessionProvider` as the node host's content backend, and drives
// the `/node/memory/*` routes of a real loopback node server: propose, remote
// recall, ticketed local recall and a replayed ticket. The same provider then
// backs the cluster memory ports (through the cluster cortex adapter), the
// federation memory facade (through the federation cortex adapter), and the
// browser memory runtime (through the browser cortex adapter: proposal
// decisions, ticketed local recall, unticketed refusal and the empty far
// side). Exits non-zero when any assertion fails; prints one JSON summary
// line on success.

import http from 'node:http';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const fail = (message) => {
  console.error(`cortex-memory evidence failed: ${message}`);
  process.exit(1);
};

let cortexMemory;
try {
  cortexMemory = await import('@agentix-e/cortex-memory');
} catch (error) {
  console.error('cortex-memory evidence: @agentix-e/cortex-memory is not resolvable; link cortex first');
  console.error(String(error));
  process.exit(2);
}
const { CortexSessionProvider } = cortexMemory;
if (typeof CortexSessionProvider !== 'function') fail('cortex-memory does not export CortexSessionProvider');

const node = await import(pathToFileURL(path.join(ROOT, 'packages', 'node', 'dist', 'index.js')).href);
const {
  createNodeMemoryHost, createNodeStorage, createNodeServer, createCortexMemoryBackend,
} = node;

const request = (url, payload) => new Promise((resolve, reject) => {
  const body = JSON.stringify(payload);
  const req = http.request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-operon-session': 'cortex-evidence' },
  }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({ status: res.statusCode, json: () => JSON.parse(text) });
    });
  });
  req.on('error', reject);
  req.end(body);
});

const expect = (condition, message) => {
  if (!condition) fail(message);
};

const now = 1_700_000_000_000;
const cortex = new CortexSessionProvider({ now, label: 'cortex-session' });
const backend = createCortexMemoryBackend({ cortex, now: () => now });
const storage = createNodeStorage();
const memory = createNodeMemoryHost({
  storage, backend, deviceId: 'dev-evidence', owner: 'owner-evidence',
  now: () => now, token: (() => { let n = 0; return () => `tkt-evidence-${++n}`; })(),
});
const server = createNodeServer({ storage, memory });
const address = await server.listen();
const base = address.url;

const recallBody = (overrides = {}) => ({
  contract: 'operon.memory.provider',
  schema: 'operon.memory.request/1',
  scope: 'remote',
  query: 'alpha',
  limit: 8,
  ticket: null,
  owner: null,
  deviceId: null,
  context: null,
  ...overrides,
});
const proposeBody = (entry) => ({
  contract: 'operon.memory.provider',
  schema: 'operon.memory.request/1',
  entry,
  owner: null,
  deviceId: null,
  context: null,
});

try {
  const stored = await request(`${base}/node/memory/propose`, proposeBody({ id: null, text: 'alpha beta route' }));
  expect(stored.status === 200, `propose status ${stored.status}`);
  const decision = stored.json();
  expect(decision.admitted === true && decision.reason === 'stored', 'first proposal was not admitted');
  expect(typeof decision.id === 'string' && decision.id.startsWith('cortex-'), 'proposal id lacks the adapter prefix');

  const duplicate = await request(`${base}/node/memory/propose`, proposeBody({ id: decision.id, text: 'alpha beta route' }));
  expect(duplicate.status === 200 && duplicate.json().reason === 'duplicate', 'replayed proposal was not a duplicate');

  const second = await request(`${base}/node/memory/propose`, proposeBody({ id: 'named', text: 'gamma delta route' }));
  expect(second.status === 200 && second.json().admitted === true, 'second proposal was not admitted');

  const remote = await request(`${base}/node/memory/recall`, recallBody({ query: 'alpha beta' }));
  expect(remote.status === 200, `remote recall status ${remote.status}`);
  const remoteItems = remote.json().items ?? [];
  expect(remoteItems.length >= 1 && remoteItems[0].text === 'alpha beta route', 'remote recall did not rank the alpha entry first');
  expect(remoteItems.every((item) => item.state === 'active' && typeof item.score === 'number'), 'recall items lack score/state');

  const ticket = await request(`${base}/node/memory/tickets`, { query: 'alpha beta', deviceId: 'dev-evidence' });
  expect(ticket.status === 200, `ticket status ${ticket.status}`);
  const token = ticket.json().ticket.token;

  const local = await request(`${base}/node/memory/recall`, recallBody({
    scope: 'local', query: 'alpha beta', ticket: { schema: 'operon.memory.ticket/1', token },
  }));
  expect(local.status === 200, `local recall status ${local.status}`);
  expect((local.json().items ?? []).length >= 1, 'local recall returned no items');

  const replayed = await request(`${base}/node/memory/recall`, recallBody({
    scope: 'local', query: 'alpha beta', ticket: { schema: 'operon.memory.ticket/1', token },
  }));
  expect(replayed.status === 200 && replayed.json().skipped?.code === 'E_MEMORY_TICKET_REPLAYED', 'a replayed ticket was not refused');

  const cluster = await import(pathToFileURL(path.join(ROOT, 'packages', 'cluster', 'dist', 'index.js')).href);
  const {
    createCluster, createClusterMemoryPorts, createClusterCortexMemoryBackend,
  } = cluster;
  const clusterNow = 1_700_000_001_000;
  const clusterPorts = createClusterMemoryPorts({
    backend: createClusterCortexMemoryBackend({
      cortex: (scope) => new CortexSessionProvider({ now: clusterNow, label: `cortex-${scope.tenant ?? 'global'}` }),
      now: () => clusterNow,
    }),
  });
  const clusterApp = createCluster({
    ports: clusterPorts,
    verify: async (token) => (token === 'admin'
      ? { sub: 'admin', tenant: 'tenant-a', scopes: ['read', 'admin'] }
      : { sub: 'reader', tenant: 'tenant-a', scopes: ['read'] }),
  });
  const clusterWrite = await clusterApp.handle({
    method: 'POST', path: '/agents/agent-evidence/memory',
    headers: { authorization: 'Bearer admin' },
    body: { entry: { id: null, text: 'cluster alpha memory' } },
  });
  expect(clusterWrite.status === 200, `cluster write status ${clusterWrite.status}`);
  const clusterDecision = clusterWrite.body.results[0];
  expect(clusterDecision.admitted === true && clusterDecision.reason === 'stored', 'cluster write was not admitted');
  expect(typeof clusterDecision.id === 'string' && clusterDecision.id.startsWith('cortex-'), 'cluster write id lacks the adapter prefix');
  const clusterQuery = await clusterApp.handle({
    method: 'GET', path: '/agents/agent-evidence/memory?q=cluster%20alpha',
    headers: { authorization: 'Bearer read' },
  });
  expect(clusterQuery.status === 200, `cluster query status ${clusterQuery.status}`);
  const clusterResult = clusterQuery.body.results[0];
  expect(clusterResult.items.length >= 1 && clusterResult.items[0].text === 'cluster alpha memory',
    'cluster query did not rank the stored entry first');
  expect(typeof clusterResult.disclosure.digest === 'string' && clusterResult.disclosure.digest.length === 64,
    'cluster query disclosure digest is missing');
  const clusterErase = await clusterApp.handle({
    method: 'POST', path: '/agents/agent-evidence/memory/erase',
    headers: { authorization: 'Bearer admin' },
    body: { token: 'cluster-erase' },
  });
  expect(clusterErase.status === 501 && clusterErase.body.code === 'E_CLUSTER_MEMORY_ERASE_UNSUPPORTED',
    'cluster cortex backend reported an erasure it cannot perform');

  const federation = await import(pathToFileURL(path.join(ROOT, 'packages', 'federation', 'dist', 'index.js')).href);
  const { createSite, createFederationMemory, createFederationCortexMemoryBackend } = federation;
  const federationNow = 1_700_000_002_000;
  const federationMemory = createFederationMemory(createSite({ epoch: 1, role: 'home' }), {
    backend: createFederationCortexMemoryBackend({
      cortex: (owner) => new CortexSessionProvider({ now: federationNow, label: `cortex-${owner}` }),
      now: () => federationNow,
    }),
  });
  const federationStored = await federationMemory.propose({
    owner: 'tenant-a', entry: { id: null, text: 'federation alpha memory' },
  });
  expect(federationStored.admitted === true && federationStored.id.startsWith('cortex-'),
    'federation write was not stored with the adapter prefix');
  const federationRecall = await federationMemory.recall({ owner: 'tenant-a', query: 'federation alpha' });
  expect(federationRecall.items.length >= 1 && federationRecall.items[0].text === 'federation alpha memory',
    'federation recall did not rank the stored entry first');
  let federationEraseCode = null;
  try {
    await federationMemory.erase({ owner: 'tenant-a', token: 'federation-erase' });
  } catch (error) {
    federationEraseCode = error.code ?? null;
  }
  expect(federationEraseCode === 'E_FEDERATION_MEMORY_ERASE_UNSUPPORTED',
    'federation cortex backend reported an erasure it cannot perform');

  const browser = await import(pathToFileURL(path.join(ROOT, 'packages', 'browser', 'dist', 'index.js')).href);
  const { createBrowserCortexMemoryBackend } = browser;
  const runtime = await import(pathToFileURL(path.join(ROOT, 'packages', 'runtime', 'dist', 'index.js')).href);
  const { createMemoryRuntime } = runtime.agent;
  const browserNow = 1_700_000_003_000;
  const browserProvider = createBrowserCortexMemoryBackend({
    cortex: new CortexSessionProvider({ now: browserNow, label: 'cortex-browser' }),
    deviceId: 'tab-evidence', owner: 'owner-evidence', now: () => browserNow,
  });
  const browserRuntime = createMemoryRuntime({ provider: browserProvider });
  const browserStored = await browserRuntime.propose({ text: 'browser alpha memory' });
  expect(browserStored.ok === true && browserStored.admitted === true, 'browser write was not admitted');
  expect(typeof browserStored.id === 'string' && browserStored.id.startsWith('cortex-'),
    'browser write id lacks the adapter prefix');
  const browserDuplicate = await browserRuntime.propose({ id: browserStored.id, text: 'browser alpha memory' });
  expect(browserDuplicate.ok === true && browserDuplicate.admitted === false && browserDuplicate.reason === 'duplicate',
    'replayed browser proposal was not a duplicate');
  const browserRecalled = await browserRuntime.recall({
    query: 'browser alpha', ticket: { schema: 'operon.memory.ticket/1', token: 'browser-ticket' },
  });
  expect(browserRecalled.ok === true && browserRecalled.local.status === 'merged',
    'browser local recall did not merge');
  expect(browserRecalled.items.length >= 1 && browserRecalled.items[0].text === 'browser alpha memory'
    && browserRecalled.items[0].origin === 'local', 'browser recall did not rank the stored entry first');
  const browserUnticketed = await browserRuntime.recall({ query: 'browser alpha', ticket: null });
  expect(browserUnticketed.ok === true && browserUnticketed.local.status === 'skipped'
    && browserUnticketed.local.code === 'E_MEMORY_TICKET_MISSING' && browserUnticketed.items.length === 0,
  'browser recall answered without a ticket');
  const browserRemote = await browserProvider.recall({
    contract: 'operon.memory.provider', schema: 'operon.memory.request/1', scope: 'remote',
    query: 'browser alpha', limit: 5, ticket: null, owner: null, deviceId: null, context: null,
  });
  expect(Array.isArray(browserRemote.items) && browserRemote.items.length === 0,
    'browser remote recall returned far items');

  console.log(JSON.stringify({
    ok: true,
    cortex: '@agentix-e/cortex-memory CortexSessionProvider',
    storedId: decision.id,
    remoteRecallIds: remoteItems.map((item) => item.id),
    localRecallCount: (local.json().items ?? []).length,
    replayedTicket: replayed.json().skipped.code,
    clusterStoredId: clusterDecision.id,
    clusterRecallId: clusterResult.items[0].id,
    clusterErase: clusterErase.body.code,
    federationStoredId: federationStored.id,
    federationRecallId: federationRecall.items[0].id,
    federationErase: federationEraseCode,
    browserStoredId: browserStored.id,
    browserRecallId: browserRecalled.items[0].id,
    browserUnticketed: browserUnticketed.local.code,
    browserRemoteCount: browserRemote.items.length,
  }));
} finally {
  await server.close();
}
