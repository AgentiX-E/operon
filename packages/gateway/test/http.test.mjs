import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ViewRegistry, LinkageBus, Gateway, GATEWAY_HTTP_DEFAULTS, createGatewayServer, encodeFrame, encodeStream,
  createActionPath, ACTION_ERRORS, STREAM_ERRORS, VIEW_ERRORS,
} from '../src/index.mjs';

const TLS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'tls');
const pem = (name) => readFileSync(join(TLS_DIR, name), 'utf8');
const SERVER_TLS = Object.freeze({ key: pem('server.key'), cert: pem('server.pem'), ca: pem('ca.pem') });
const TLS_ONLY = Object.freeze({ key: pem('server.key'), cert: pem('server.pem') });
const CLIENT = Object.freeze({ key: pem('client.key'), cert: pem('client.pem'), ca: pem('ca.pem') });
const ROGUE = Object.freeze({ key: pem('rogue-client.key'), cert: pem('rogue-client.pem'), ca: pem('ca.pem') });

const httpsRequest = (url, { headers = {}, ...tls } = {}) => new Promise((resolve, reject) => {
  const req = https.request(url, { method: 'GET', headers, ...tls }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
  });
  req.on('error', reject);
  req.end();
});
const isCodeFor = (code) => (err) => {
  assert.equal(err?.code, code, `expected ${code}, got ${err?.code}: ${err?.message}`);
  return true;
};

const frozen = (value) => {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) frozen(v);
    Object.freeze(value);
  }
  return value;
};

function liveGateway({ actions = null } = {}) {
  const views = new ViewRegistry();
  views.register({
    viewId: 'run.account',
    project: ({ state, lsn }) => ({ tenant: state.tenant, lsn }),
  });
  const gateway = new Gateway({
    views,
    bus: new LinkageBus({ capacity: 8 }),
    state: frozen({ tenant: 't1' }),
    actions,
  });
  gateway.openSession('s1');
  return { gateway, views };
}

test('SSE frame encoding is a cursor-bearing wire format with optional retry and id', () => {
  assert.equal(
    encodeFrame({ id: 7, event: 'state_delta', data: { a: 1 } }),
    'id: 7\nevent: state_delta\ndata: {"a":1}\n\n',
  );
  assert.equal(
    encodeFrame({ event: 'end', data: {}, retry: 40 }),
    'retry: 40\nevent: end\ndata: {}\n\n',
  );
  assert.equal(
    encodeStream({ mode: 'snapshot', snapshot: { lsn: 0, views: {}, digest: 'd' }, events: [] }),
    'event: state_snapshot\ndata: {"lsn":0,"views":{},"digest":"d"}\n\nevent: end\ndata: {"asOfLsn":0}\n\n',
  );
  const resumed = encodeStream({
    mode: 'resume',
    events: [
      { seq: 2, type: 'ViewUpdated', viewId: 'v', payload: 1 },
      { seq: 3, type: 'STATE_SNAPSHOT', coalesced: 1 },
    ],
  });
  assert.match(resumed, /id: 2\nevent: state_delta\ndata: /);
  assert.match(resumed, /id: 3\nevent: STATE_SNAPSHOT\ndata: /);
  assert.match(resumed, /event: end\ndata: \{"asOfLsn":3\}\n\n$/);
  assert.equal(encodeStream({ mode: 'resume', events: [], asOfLsn: 4 }), 'event: end\ndata: {"asOfLsn":4}\n\n');
  assert.equal(encodeStream({ mode: 'resume', events: [] }), 'event: end\ndata: {"asOfLsn":0}\n\n');
});

test('the HTTP adapter serves snapshots, resumable streams and action refusals over a socket', async () => {
  assert.throws(() => createGatewayServer(), TypeError);
  assert.throws(() => createGatewayServer({ gateway: {} }), TypeError);

  const { gateway } = liveGateway();
  for (let i = 1; i <= 3; i += 1) {
    gateway.push({ sessionId: 's1', viewId: 'run.account', payload: { n: i } });
  }
  const server = createGatewayServer({ gateway });
  const { url } = await server.listen();
  try {
    const snapshot = await fetch(`${url}/gateway/snapshot/run.account?ignored=1`, {
      headers: { 'x-operon-session': 's1' },
    });
    assert.equal(snapshot.status, 200);
    const snapshotBody = await snapshot.json();
    assert.equal(snapshotBody.snapshot.lsn, 3);
    assert.deepEqual(snapshotBody.snapshot.payload, { n: 3 });

    const fresh = await fetch(`${url}/gateway/stream`, { headers: { 'x-operon-session': 's1' } });
    assert.equal(fresh.status, 200);
    assert.equal(fresh.headers.get('content-type'), 'text/event-stream');
    const freshText = await fresh.text();
    assert.match(freshText, /^id: 3\nevent: state_snapshot\ndata: /);
    assert.match(freshText, /event: end\ndata: \{"asOfLsn":3\}\n\n$/);

    const resumed = await fetch(`${url}/gateway/stream`, {
      headers: { 'x-operon-session': 's1', 'last-event-id': '1' },
    });
    const resumedText = await resumed.text();
    assert.match(resumedText, /^id: 2\nevent: state_delta\ndata: /);
    assert.match(resumedText, /\nid: 3\nevent: state_delta\ndata: /);
    assert.equal(resumedText.includes('\nid: 1\n'), false);
    assert.match(resumedText, /event: end\ndata: \{"asOfLsn":3\}\n\n$/);

    const beyond = await fetch(`${url}/gateway/stream`, {
      headers: { 'x-operon-session': 's1', 'last-event-id': '99' },
    });
    // A cursor ahead of the log sees the session's real latest position, so
    // the client detects the divergence and asks for a snapshot.
    assert.match(await beyond.text(), /event: end\ndata: \{"asOfLsn":3\}\n\n$/);

    gateway.openSession('empty');
    const empty = await fetch(`${url}/gateway/stream`, { headers: { 'x-operon-session': 'empty' } });
    assert.match(await empty.text(), /^event: state_snapshot\ndata: \{"lsn":0/);

    const token = await fetch(`${url}/gateway/stream`, {
      headers: { 'x-operon-session': 's1', authorization: 'Bearer host-token' },
    });
    assert.equal(token.status, 401);
    assert.equal((await token.json()).code, STREAM_ERRORS.TOKEN);

    const forbidden = await fetch(`${url}/gateway/actions`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1', 'content-type': 'application/json' },
      body: JSON.stringify({ actionId: 'approve', policy: { rules: [] } }),
    });
    assert.equal(forbidden.status, 400);
    assert.equal((await forbidden.json()).code, STREAM_ERRORS.NOT_AUTHORITY);

    const emptyBody = await fetch(`${url}/gateway/actions`, { method: 'POST', headers: { 'x-operon-session': 's1' } });
    assert.equal(emptyBody.status, 500);
    assert.equal((await emptyBody.json()).code, ACTION_ERRORS.UNWIRED);

    const invalid = await fetch(`${url}/gateway/actions`, {
      method: 'POST',
      headers: { 'x-operon-session': 's1' },
      body: '{not json',
    });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).code, ACTION_ERRORS.INPUT);

    const head = await fetch(`${url}/gateway/snapshot/run.account`, {
      method: 'HEAD',
      headers: { 'x-operon-session': 's1' },
    });
    assert.equal(head.status, 404);
    assert.equal(head.headers.get('content-type'), 'application/json');

    const missing = await fetch(`${url}/gateway/snapshot/run.nope`, { headers: { 'x-operon-session': 's1' } });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).code, VIEW_ERRORS.UNKNOWN);
  } finally {
    await server.close();
  }
});

test('the HTTP adapter forwards a wired action and normalises failures to JSON', async () => {
  const decisions = new Map();
  const actions = createActionPath({
    sessions: new Map([['sess-9', { sub: 'u-9', roles: ['ops'] }]]),
    pep: { authorize: ({ action }) => ({ effect: 'permit', evaluationId: 'eval-1', actorScope: 'session:u-9', action }) },
    decisions: { put: (d) => decisions.set(d.evaluationId, d) },
    dispatcher: { dispatch: ({ opId }) => ({ opId, performed: true }) },
  });
  const { gateway } = liveGateway({ actions });
  const server = createGatewayServer({ gateway });
  const { url } = await server.listen();
  try {
    const allowed = await fetch(`${url}/gateway/actions`, {
      method: 'POST',
      headers: { 'x-operon-session': 'sess-9', 'content-type': 'application/json' },
      body: JSON.stringify({ actionId: 'approve', args: {} }),
    });
    assert.equal(allowed.status, 202);
    const body = await allowed.json();
    assert.equal(body.forwarded, true);
    assert.equal(body.evaluationId, 'eval-1');
  } finally {
    await server.close();
  }

  const disabled = new Gateway({ views: new ViewRegistry(), bus: new LinkageBus(), enabled: false });
  const offServer = createGatewayServer({ gateway: disabled });
  const off = await offServer.listen();
  try {
    const response = await fetch(`${off.url}/gateway/stream`);
    assert.equal(response.status, 404);
    assert.equal((await response.json()).code, STREAM_ERRORS.DISABLED);
  } finally {
    await offServer.close();
  }

  const broken = createGatewayServer({ gateway: { handle: () => { throw new Error('boom'); } } });
  const down = await broken.listen();
  try {
    const response = await fetch(`${down.url}/gateway/stream`);
    assert.equal(response.status, 500);
    assert.equal((await response.json()).code, STREAM_ERRORS.INTERNAL);
  } finally {
    await broken.close();
  }
});

test('createGatewayServer refuses malformed TLS material with E_GATEWAY_CONFIG_INVALID', () => {
  const { gateway } = liveGateway();
  const bad = [
    'not-tls',
    [],
    {},
    { key: '', cert: SERVER_TLS.cert },
    { key: SERVER_TLS.key, cert: '' },
    { key: 5, cert: SERVER_TLS.cert },
    { key: SERVER_TLS.key, cert: SERVER_TLS.cert, ca: '' },
    { key: SERVER_TLS.key, cert: SERVER_TLS.cert, ca: 5 },
  ];
  for (const tls of bad) {
    assert.throws(() => createGatewayServer({ gateway, tls }), isCodeFor(STREAM_ERRORS.CONFIG));
  }
});

test('a mutual-TLS gateway requires a client certificate signed by the configured CA', async () => {
  const { gateway } = liveGateway();
  gateway.push({ sessionId: 's1', viewId: 'run.account', payload: { n: 1 } });
  const server = createGatewayServer({ gateway, tls: SERVER_TLS });
  const address = await server.listen();
  try {
    assert.match(address.url, /^https:\/\/127\.0\.0\.1:\d+$/);
    const ok = await httpsRequest(`${address.url}/gateway/snapshot/run.account`, {
      headers: { 'x-operon-session': 's1' }, ...CLIENT,
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.body).snapshot.payload, { n: 1 });

    await assert.rejects(httpsRequest(`${address.url}/gateway/snapshot/run.account`, {
      headers: { 'x-operon-session': 's1' }, ca: CLIENT.ca,
    }));
    await assert.rejects(httpsRequest(`${address.url}/gateway/snapshot/run.account`, {
      headers: { 'x-operon-session': 's1' }, ...ROGUE,
    }));
  } finally {
    await server.close();
  }
});

test('a server-only TLS gateway encrypts without demanding a client certificate', async () => {
  const { gateway } = liveGateway();
  gateway.push({ sessionId: 's1', viewId: 'run.account', payload: { n: 1 } });
  const server = createGatewayServer({ gateway, tls: TLS_ONLY });
  const address = await server.listen();
  try {
    assert.match(address.url, /^https:\/\/127\.0\.0\.1:\d+$/);
    const response = await httpsRequest(`${address.url}/gateway/snapshot/run.account`, {
      headers: { 'x-operon-session': 's1' }, ca: CLIENT.ca,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body).snapshot.payload, { n: 1 });
  } finally {
    await server.close();
  }
});

test('createGatewayServer bounds JSON bodies, refuses oversize requests by name and keeps the exact limit', async () => {
  assert.deepEqual(GATEWAY_HTTP_DEFAULTS, { host: '127.0.0.1', port: 0, maxBodyBytes: 1048576 });
  const decisions = new Map();
  const actions = createActionPath({
    sessions: new Map([['sess-bound', { sub: 'u-bound', roles: ['ops'] }]]),
    pep: { authorize: ({ action }) => ({ effect: 'permit', evaluationId: 'eval-bound', actorScope: 'session:u-bound', action }) },
    decisions: { put: (d) => decisions.set(d.evaluationId, d) },
    dispatcher: { dispatch: ({ opId }) => ({ opId, performed: true }) },
  });
  const { gateway } = liveGateway({ actions });
  for (const maxBodyBytes of [0, -1, 1.5, '64', null]) {
    assert.throws(() => createGatewayServer({ gateway, maxBodyBytes }), isCodeFor(STREAM_ERRORS.CONFIG));
  }
  const exact = JSON.stringify({ actionId: 'approve', args: {} });
  const server = createGatewayServer({ gateway, maxBodyBytes: Buffer.byteLength(exact) });
  const { url } = await server.listen();
  try {
    const headers = { 'x-operon-session': 'sess-bound', 'content-type': 'application/json' };
    const ok = await fetch(`${url}/gateway/actions`, { method: 'POST', headers, body: exact });
    assert.equal(ok.status, 202);
    assert.equal((await ok.json()).forwarded, true);

    const tooLarge = await fetch(`${url}/gateway/actions`, { method: 'POST', headers, body: `${exact} ` });
    assert.equal(tooLarge.status, 400);
    assert.equal(tooLarge.headers.get('content-type'), 'application/json');
    assert.deepEqual(await tooLarge.json(), {
      code: ACTION_ERRORS.INPUT,
      detail: 'request body exceeds the byte limit',
    });
  } finally {
    await server.close();
  }
});
