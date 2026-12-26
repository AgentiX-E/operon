#!/usr/bin/env node
// Real cortex-memory integration evidence for the node memory host.
//
// Resolves `@agentix-e/cortex-memory` from the linked pre-release checkout
// (CI clones and builds cortex, then links it into node_modules), composes a
// real `CortexSessionProvider` as the node host's content backend, and drives
// the `/node/memory/*` routes of a real loopback node server: propose, remote
// recall, ticketed local recall and a replayed ticket. Exits non-zero when any
// assertion fails; prints one JSON summary line on success.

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

  console.log(JSON.stringify({
    ok: true,
    cortex: '@agentix-e/cortex-memory CortexSessionProvider',
    storedId: decision.id,
    remoteRecallIds: remoteItems.map((item) => item.id),
    localRecallCount: (local.json().items ?? []).length,
    replayedTicket: replayed.json().skipped.code,
  }));
} finally {
  await server.close();
}
