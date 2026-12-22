import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import net from 'node:net';
import type { Socket } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FEDERATION_ERRORS, SERVE_DEFAULTS, SERVE_SIGNALS, createFederationServer, createReference,
  createSite, loadServeConfig, loadTlsMaterial, parseServeArgs, resolveServeOptions, startServe,
} from '../dist/index.js';
import type { ServeServer } from '../dist/index.js';

const asValue = <T>(value: unknown): T => value as unknown as T;
const isCode = (code: string) => (err: unknown): boolean => {
  const failure = err as { code?: unknown; message?: string } | null | undefined;
  assert.equal(failure?.code, code, `expected ${code}, got ${String(failure?.code)}: ${String(failure?.message)}`);
  return true;
};

const withTempDir = async <T>(fn: (dir: string) => T | Promise<T>): Promise<T> => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-federation-serve-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

interface ServeLine {
  ok?: boolean;
  service?: string;
  event?: string;
  host?: string;
  port?: number;
  url?: string;
  signal?: string;
  forced?: boolean;
  code?: unknown;
  message?: string;
  site?: Record<string, unknown>;
  entries?: Array<Record<string, unknown>>;
  reference?: { epoch?: number; lsn?: number };
  result?: { applied?: boolean; epoch?: number; lsn?: number; role?: string; maxEpoch?: number };
  read?: { degraded?: boolean; watermark?: number; epoch?: number; homeLsn?: number };
}

const capture = () => {
  const chunks: string[] = [];
  return {
    chunks,
    stdout: { write(chunk: string) { chunks.push(chunk); return true; } },
    lines: (): ServeLine[] => chunks.join('').split('\n').filter(Boolean)
      .map((line) => asValue<ServeLine>(JSON.parse(line))),
  };
};

const ADDRESS = Object.freeze({ host: '127.0.0.1', port: 43125, url: 'http://127.0.0.1:43125' });
const fakeServer = (overrides: Partial<ServeServer> = {}): ServeServer => ({
  listen: async () => ADDRESS,
  close: async () => {},
  closeNow: async () => {},
  ...overrides,
});
const OPTIONS = Object.freeze({
  host: '127.0.0.1', port: 0, shutdownTimeoutMs: 50, role: 'home' as const, epoch: 1, tls: null,
});

test('parseServeArgs accepts separated and inline flags, role, epoch and config', () => {
  const parsed = parseServeArgs([
    '--host', '0.0.0.0', '--port=8123', '--shutdown-timeout-ms', '250',
    '--role', 'mirror', '--epoch', '4', '--file', '/tmp/ledger.json', '--config', '/tmp/operon.json',
  ]);
  assert.deepEqual(parsed, {
    config: '/tmp/operon.json',
    overrides: {
      host: '0.0.0.0', port: '8123', shutdownTimeoutMs: '250', role: 'mirror', epoch: '4',
      file: '/tmp/ledger.json',
    },
  });
  assert.equal(Object.isFrozen(parsed) && Object.isFrozen(parsed.overrides), true);
  assert.deepEqual(parseServeArgs(), { config: null, overrides: {} });
  assert.deepEqual(parseServeArgs([]), { config: null, overrides: {} });
});

test('parseServeArgs refuses malformed argument lists with E_FEDERATION_CONFIG', () => {
  const bad: unknown[] = [
    'not-an-array',
    [5],
    ['stray'],
    ['--unknown', '1'],
    ['--port'],
    ['--port', '--host', '1.2.3.4'],
    ['--port='],
    ['--role'],
    ['--role='],
    ['--epoch'],
    ['--file'],
    ['--file='],
    ['--config'],
    ['--config', ''],
    ['--config='],
  ];
  for (const argv of bad) {
    assert.throws(() => parseServeArgs(asValue<Parameters<typeof parseServeArgs>[0]>(argv)), isCode(FEDERATION_ERRORS.CONFIG));
  }
});

test('loadServeConfig reads a JSON object and refuses missing, malformed and non-object files', async () => {
  await withTempDir((dir: string) => {
    const good = join(dir, 'serve.json');
    writeFileSync(good, JSON.stringify({ host: '127.0.0.1', port: 0, role: 'home', epoch: 2 }));
    assert.deepEqual(loadServeConfig(good), { host: '127.0.0.1', port: 0, role: 'home', epoch: 2 });
    assert.throws(() => loadServeConfig(join(dir, 'missing.json')), isCode(FEDERATION_ERRORS.CONFIG));
    const malformed = join(dir, 'bad.json');
    writeFileSync(malformed, '{nope');
    assert.throws(() => loadServeConfig(malformed), isCode(FEDERATION_ERRORS.CONFIG));
    const list = join(dir, 'list.json');
    writeFileSync(list, '[1,2]');
    assert.throws(() => loadServeConfig(list), isCode(FEDERATION_ERRORS.CONFIG));
    const empty = join(dir, 'null.json');
    writeFileSync(empty, 'null');
    assert.throws(() => loadServeConfig(empty), isCode(FEDERATION_ERRORS.CONFIG));
    assert.throws(() => loadServeConfig(''), isCode(FEDERATION_ERRORS.CONFIG));
    assert.throws(() => loadServeConfig(asValue<Parameters<typeof loadServeConfig>[0]>(null)), isCode(FEDERATION_ERRORS.CONFIG));
  });
});

test('resolveServeOptions layers flags over env over file over defaults', () => {
  assert.deepEqual(resolveServeOptions(), {
    host: '127.0.0.1', port: 0, shutdownTimeoutMs: 5000, role: 'home', epoch: 1, file: null, tls: null,
  });
  assert.deepEqual(SERVE_DEFAULTS, {
    host: '127.0.0.1', port: 0, shutdownTimeoutMs: 5000, role: 'home', epoch: 1, file: null,
  });
  const layered = resolveServeOptions({
    file: { host: '10.0.0.1', port: 80, shutdownTimeoutMs: 900, role: 'mirror', epoch: 3, file: '/cfg/ledger.json' },
    env: {
      OPERON_SERVE_HOST: '127.0.0.2', OPERON_SERVE_PORT: '8080',
      OPERON_SERVE_ROLE: 'home', OPERON_SERVE_EPOCH: '5',
      OPERON_SERVE_FILE: '/env/ledger.json', OTHER: 'ignored',
    },
    overrides: { port: '9090' },
  });
  assert.deepEqual(layered, {
    host: '127.0.0.2', port: 9090, shutdownTimeoutMs: 900, role: 'home', epoch: 5,
    file: '/env/ledger.json', tls: null,
  });
  assert.equal(Object.isFrozen(layered), true);
  assert.deepEqual(
    resolveServeOptions({ file: { host: '::1', port: 4321, shutdownTimeoutMs: 20, role: 'mirror', epoch: 2 } }),
    { host: '::1', port: 4321, shutdownTimeoutMs: 20, role: 'mirror', epoch: 2, file: null, tls: null },
  );
  assert.deepEqual(
    resolveServeOptions({
      overrides: { host: 'localhost', port: 7, shutdownTimeoutMs: 1, role: 'home', epoch: 1, file: '/flag/ledger.json' },
    }),
    { host: 'localhost', port: 7, shutdownTimeoutMs: 1, role: 'home', epoch: 1, file: '/flag/ledger.json', tls: null },
  );
  assert.equal(resolveServeOptions({ env: { OPERON_SERVE_EPOCH: '7' } }).epoch, 7);
  assert.equal(resolveServeOptions({ file: { file: '/cfg/ledger.json' } }).file, '/cfg/ledger.json');
});

test('resolveServeOptions refuses invalid option values from every source', () => {
  const bad: unknown[] = [
    'not-an-object',
    null,
    { overrides: 'x' },
    { env: [] },
    { file: [] },
    { file: 'x' },
    { overrides: { host: 'a b' } },
    { overrides: { host: '' } },
    { env: { OPERON_SERVE_HOST: ' lead' } },
    { file: { host: 7 } },
    { file: { host: null } },
    { overrides: { port: '65536' } },
    { overrides: { port: '-1' } },
    { overrides: { port: '1.5' } },
    { env: { OPERON_SERVE_PORT: 'http' } },
    { env: { OPERON_SERVE_PORT: '' } },
    { file: { port: 70000 } },
    { file: { port: 1.2 } },
    { overrides: { shutdownTimeoutMs: '0' } },
    { env: { OPERON_SERVE_SHUTDOWN_TIMEOUT_MS: 'soon' } },
    { file: { shutdownTimeoutMs: -5 } },
    { overrides: { shutdownTimeoutMs: '2147483648' } },
    { overrides: { role: 'leader' } },
    { env: { OPERON_SERVE_ROLE: '' } },
    { file: { role: 5 } },
    { overrides: { epoch: '0' } },
    { overrides: { epoch: '-1' } },
    { overrides: { epoch: '1.5' } },
    { env: { OPERON_SERVE_EPOCH: 'first' } },
    { env: { OPERON_SERVE_EPOCH: '0' } },
    { file: { epoch: 0 } },
    { file: { epoch: 2.5 } },
    { overrides: { epoch: '9007199254740992' } },
    { overrides: { file: '' } },
    { env: { OPERON_SERVE_FILE: '' } },
    { file: { file: 7 } },
  ];
  for (const input of bad) {
    assert.throws(() => resolveServeOptions(asValue<Parameters<typeof resolveServeOptions>[0]>(input)), isCode(FEDERATION_ERRORS.CONFIG));
  }
});

test('startServe refuses an incomplete wiring before listening', async () => {
  const out = capture();
  const signals = new EventEmitter();
  const good = fakeServer();
  const bad: unknown[] = [
    { service: '', server: good, options: OPTIONS, signals, stdout: out.stdout },
    { service: 'federation', server: null, options: OPTIONS, signals, stdout: out.stdout },
    { service: 'federation', server: { listen() {} }, options: OPTIONS, signals, stdout: out.stdout },
    { service: 'federation', server: { listen() {}, close() {} }, options: OPTIONS, signals, stdout: out.stdout },
    { service: 'federation', server: good, options: null, signals, stdout: out.stdout },
    { service: 'federation', server: good, options: OPTIONS, signals: {}, stdout: out.stdout },
    { service: 'federation', server: good, options: OPTIONS, signals, stdout: {} },
    { service: 'federation', server: good, options: OPTIONS, signals, stdout: null },
  ];
  for (const input of bad) {
    await assert.rejects(startServe(asValue<Parameters<typeof startServe>[0]>(input)), isCode(FEDERATION_ERRORS.CONFIG));
  }
  assert.deepEqual(out.chunks, []);
});

test('startServe announces listening and drains gracefully on the first termination signal', async () => {
  const out = capture();
  const signals = new EventEmitter();
  let closed = 0;
  const running = await startServe({
    service: 'federation',
    server: fakeServer({ close: async () => { closed += 1; } }),
    options: { shutdownTimeoutMs: 500 },
    signals,
    stdout: out.stdout,
  });
  assert.equal(running.service, 'federation');
  assert.deepEqual(running.address, ADDRESS);
  assert.deepEqual(out.lines(), [{ ok: true, service: 'federation', event: 'listening', ...ADDRESS }]);
  assert.deepEqual([...SERVE_SIGNALS], ['SIGTERM', 'SIGINT']);
  assert.equal(signals.listenerCount('SIGTERM'), 1);
  assert.equal(signals.listenerCount('SIGINT'), 1);

  signals.emit('SIGTERM');
  signals.emit('SIGINT');
  signals.emit('SIGTERM');
  const outcome = await running.stopped;
  assert.deepEqual(outcome, { signal: 'SIGTERM', forced: false });
  assert.equal(closed, 1);
  assert.equal(signals.listenerCount('SIGTERM'), 0);
  assert.equal(signals.listenerCount('SIGINT'), 0);
  assert.deepEqual(out.lines().map((line) => line.event), ['listening', 'shutdown', 'closed']);
  assert.deepEqual(out.lines()[2], {
    ok: true, service: 'federation', event: 'closed', signal: 'SIGTERM', forced: false,
  });
});

test('startServe forces the connection closed when the drain window elapses', async () => {
  const out = capture();
  const signals = new EventEmitter();
  let closeNowCalls = 0;
  const running = await startServe({
    service: 'federation',
    server: fakeServer({
      close: () => new Promise(() => {}),
      closeNow: async () => { closeNowCalls += 1; },
    }),
    options: { shutdownTimeoutMs: 10 },
    signals,
    stdout: out.stdout,
  });
  signals.emit('SIGTERM');
  const outcome = await running.stopped;
  assert.deepEqual(outcome, { signal: 'SIGTERM', forced: true });
  assert.equal(closeNowCalls, 1);
  assert.equal(out.lines().at(-1)!.forced, true);
  assert.equal(out.lines().at(-1)!.event, 'closed');
});

test('startServe propagates a listen failure without announcing readiness', async () => {
  const out = capture();
  const failure = Object.assign(new Error('address in use'), { code: 'EADDRINUSE' });
  const signals = new EventEmitter();
  await assert.rejects(startServe({
    service: 'federation',
    server: fakeServer({ listen: async () => { throw failure; } }),
    options: OPTIONS,
    signals,
    stdout: out.stdout,
  }), (err: unknown) => err === failure);
  assert.deepEqual(out.chunks, []);
  assert.equal(signals.listenerCount('SIGTERM'), 0);
});

test('startServe drives a real federation HTTP adapter over a socket and closes on signal', async () => {
  const out = capture();
  const signals = new EventEmitter();
  const site = createSite();
  const server = createFederationServer({ site });
  const running = await startServe({
    service: 'federation',
    server,
    options: { shutdownTimeoutMs: 500 },
    signals,
    stdout: out.stdout,
  });
  const appended = await fetch(`${running.address.url}/federation/append`, {
    method: 'POST', body: JSON.stringify({ content: { step: 1 } }),
  });
  assert.equal(appended.status, 200);
  const appendedBody = await jsonOf(appended);
  assert.equal(appendedBody.reference!.lsn, 1);
  signals.emit('SIGTERM');
  const outcome = await running.stopped;
  assert.equal(outcome.forced, false);
  assert.equal(out.lines().at(-1)!.event, 'closed');
  await server.closeNow();
});

const TLS_DIR = fileURLToPath(new URL('./fixtures/tls/', import.meta.url));
const pem = (name: string): string => readFileSync(join(TLS_DIR, name), 'utf8');

test('resolveServeOptions resolves TLS paths as one layer and refuses partial layers', () => {
  const flags = resolveServeOptions({
    overrides: { tlsKey: 'k.pem', tlsCert: 'c.pem', tlsCa: 'ca.pem' },
  });
  assert.deepEqual(flags.tls, { key: 'k.pem', cert: 'c.pem', ca: 'ca.pem' });
  assert.equal(Object.isFrozen(flags.tls), true);

  const env = resolveServeOptions({
    env: { OPERON_SERVE_TLS_KEY: 'ek.pem', OPERON_SERVE_TLS_CERT: 'ec.pem' },
    file: { tls: { key: 'fk.pem', cert: 'fc.pem', ca: 'fca.pem' } },
  });
  assert.deepEqual(env.tls, { key: 'ek.pem', cert: 'ec.pem', ca: null });

  const file = resolveServeOptions({ file: { tls: { key: 'fk.pem', cert: 'fc.pem', ca: 'fca.pem' } } });
  assert.deepEqual(file.tls, { key: 'fk.pem', cert: 'fc.pem', ca: 'fca.pem' });

  const flagsWin = resolveServeOptions({
    overrides: { tlsKey: 'ok.pem', tlsCert: 'oc.pem' },
    env: { OPERON_SERVE_TLS_KEY: 'ek.pem', OPERON_SERVE_TLS_CERT: 'ec.pem', OPERON_SERVE_TLS_CA: 'eca.pem' },
    file: { tls: { key: 'fk.pem', cert: 'fc.pem' } },
  });
  assert.deepEqual(flagsWin.tls, { key: 'ok.pem', cert: 'oc.pem', ca: null });

  const bad = [
    { overrides: { tlsKey: 'k.pem' } },
    { overrides: { tlsCert: 'c.pem' } },
    { overrides: { tlsCa: 'ca.pem' } },
    { env: { OPERON_SERVE_TLS_KEY: 'k.pem', OPERON_SERVE_TLS_CERT: '' } },
    { env: { OPERON_SERVE_TLS_CA: 'ca.pem' } },
    { file: { tls: 'not-an-object' } },
    { file: { tls: null } },
    { file: { tls: { key: 'k.pem' } } },
    { file: { tls: { key: 5, cert: 'c.pem' } } },
    { file: { tls: { key: 'k.pem', cert: 'c.pem', ca: '' } } },
    { file: { tls: { key: 'k.pem', cert: 'c.pem', ca: 5 } } },
  ];
  for (const input of bad) {
    assert.throws(() => resolveServeOptions(asValue<Parameters<typeof resolveServeOptions>[0]>(input)), isCode(FEDERATION_ERRORS.CONFIG));
  }
});

test('loadTlsMaterial reads PEM files and refuses missing files and malformed options', async () => {
  assert.equal(loadTlsMaterial(null), null);
  assert.equal(loadTlsMaterial(undefined), null);
  await withTempDir((dir: string) => {
    const key = join(dir, 'server.key');
    const cert = join(dir, 'server.pem');
    const ca = join(dir, 'ca.pem');
    writeFileSync(key, 'KEY-PEM');
    writeFileSync(cert, 'CERT-PEM');
    writeFileSync(ca, 'CA-PEM');
    const material = loadTlsMaterial({ key, cert, ca });
    assert.deepEqual(material, { key: 'KEY-PEM', cert: 'CERT-PEM', ca: 'CA-PEM' });
    assert.equal(Object.isFrozen(material), true);
    assert.deepEqual(loadTlsMaterial({ key, cert, ca: null }), { key: 'KEY-PEM', cert: 'CERT-PEM', ca: null });
    assert.deepEqual(loadTlsMaterial({ key, cert }), { key: 'KEY-PEM', cert: 'CERT-PEM', ca: null });

    const bad: unknown[] = [
      'not-an-object',
      5,
      [],
      { key: '', cert },
      { key, cert: 7 },
      { key, cert, ca: '' },
      { key: join(dir, 'missing.key'), cert },
      { key, cert: join(dir, 'missing.pem') },
      { key, cert, ca: join(dir, 'missing-ca.pem') },
    ];
    for (const tls of bad) {
      assert.throws(() => loadTlsMaterial(asValue<Parameters<typeof loadTlsMaterial>[0]>(tls)), isCode(FEDERATION_ERRORS.CONFIG));
    }
  });
});

interface HttpsRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  key?: string;
  cert?: string;
  ca?: string;
}

interface HttpsResponse {
  status: number | undefined;
  body: string;
}

const httpsRequest = (url: string, options: HttpsRequestOptions = {}): Promise<HttpsResponse> => {
  const { method = 'GET', headers = {}, body, ...tls } = options;
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, headers, ...tls }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
};
const CLIENT_TLS = Object.freeze({
  key: pem('client.key'), cert: pem('client.pem'), ca: pem('ca.pem'),
});

const BIN = fileURLToPath(new URL('../bin/operon-federation', import.meta.url));

interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

const jsonOf = async (response: Response): Promise<ServeLine> => asValue<ServeLine>(await response.json());

function startChild(args: readonly string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [BIN, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.setEncoding('utf8');
  child.stderr!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr!.on('data', (chunk: string) => { stderr += chunk; });
  const exited = new Promise<ChildExit>((resolve) => {
    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => resolve({ code, signal }));
  });
  const waitForLine = async (predicate: (line: ServeLine) => boolean): Promise<ServeLine> => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const lines = stdout.split('\n').filter(Boolean);
      for (const line of lines) {
        const parsed = asValue<ServeLine>(JSON.parse(line));
        if (predicate(parsed)) return parsed;
      }
      if (child.exitCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`no matching stdout line; got ${JSON.stringify(stdout)} stderr ${stderr}`);
  };
  return { child, exited, waitForLine, output: () => ({ stdout, stderr }) };
}

const runSync = (args: readonly string[], env: Record<string, string> = {}): { status: number | null; json: ServeLine | null } => {
  const result = spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8', input: '', env: { ...process.env, ...env },
  });
  return {
    status: result.status,
    json: result.stdout ? asValue<ServeLine>(JSON.parse(result.stdout)) : null,
  };
};

test('the federation binary serves a home site over real HTTP and exits cleanly on SIGTERM', async () => {
  const running = startChild(['--serve', '--host', '127.0.0.1', '--port', '0', '--role', 'home', '--epoch', '2']);
  try {
    const listening = await running.waitForLine((line) => line.event === 'listening');
    assert.equal(listening.ok, true);
    assert.equal(listening.service, 'federation');
    assert.equal(listening.url, `http://127.0.0.1:${listening.port}`);
    const appended = await fetch(`${listening.url}/federation/append`, {
      method: 'POST', body: JSON.stringify({ content: { task: 'a' } }),
    });
    assert.equal(appended.status, 200);
    const reference = (await jsonOf(appended)).reference!;
    assert.equal(reference.epoch, 2);
    assert.equal(reference.lsn, 1);
    const site = await fetch(`${listening.url}/federation/site`);
    assert.deepEqual((await jsonOf(site)).site, { role: 'home', epoch: 2, maxEpoch: 2, lsn: 1 });
    running.child.kill('SIGTERM');
    const result = await running.exited;
    assert.equal(result.code, 0);
    const closed = JSON.parse(running.output().stdout.trim().split('\n').at(-1)!);
    assert.deepEqual(closed, {
      ok: true, service: 'federation', event: 'closed', signal: 'SIGTERM', forced: false,
    });
  } finally {
    if (running.child.exitCode === null) running.child.kill('SIGKILL');
  }
});

test('the federation binary reads role and epoch from a config file', async () => {
  await withTempDir(async (dir: string) => {
    const config = join(dir, 'serve.json');
    writeFileSync(config, JSON.stringify({
      host: '127.0.0.1', port: 0, shutdownTimeoutMs: 500, role: 'mirror', epoch: 3,
    }));
    const running = startChild(['--serve', '--config', config]);
    try {
      const listening = await running.waitForLine((line) => line.event === 'listening');
      const reference = createReference({ epoch: 3, lsn: 1, content: { n: 7 } });
      const accepted = await fetch(`${listening.url}/federation/accept`, {
        method: 'POST', body: JSON.stringify({ reference, content: { n: 7 } }),
      });
      assert.equal(accepted.status, 200);
      assert.equal((await jsonOf(accepted)).result!.applied, true);
      running.child.kill('SIGINT');
      assert.equal((await running.exited).code, 0);
      const closed = JSON.parse(running.output().stdout.trim().split('\n').at(-1)!);
      assert.equal(closed.signal, 'SIGINT');
    } finally {
      if (running.child.exitCode === null) running.child.kill('SIGKILL');
    }
  });
});

test('two federation site processes replicate, promote and demote over real mutual TLS', async () => {
  await withTempDir(async (dir: string) => {
    const keyFile = join(dir, 'server.key');
    const certFile = join(dir, 'server.pem');
    const caFile = join(dir, 'ca.pem');
    writeFileSync(keyFile, pem('server.key'));
    writeFileSync(certFile, pem('server.pem'));
    writeFileSync(caFile, pem('ca.pem'));
    const tlsFlags = ['--tls-key', keyFile, '--tls-cert', certFile, '--tls-ca', caFile];
    const home = startChild(['--serve', '--host', '127.0.0.1', '--port', '0', '--role', 'home', ...tlsFlags]);
    const mirror = startChild(['--serve', '--host', '127.0.0.1', '--port', '0', '--role', 'mirror', ...tlsFlags]);
    try {
      const homeLine = await home.waitForLine((line) => line.event === 'listening');
      const mirrorLine = await mirror.waitForLine((line) => line.event === 'listening');
      assert.match(homeLine.url!, /^https:\/\/127\.0\.0\.1:\d+$/);
      assert.match(mirrorLine.url!, /^https:\/\/127\.0\.0\.1:\d+$/);

      // Anonymous clients are refused by mutual TLS.
      await assert.rejects(httpsRequest(`${homeLine.url}/federation/site`, { ca: pem('ca.pem') }));
      await assert.rejects(httpsRequest(`${mirrorLine.url}/federation/site`, {
        key: pem('rogue-client.key'), cert: pem('rogue-client.pem'), ca: pem('ca.pem'),
      }));

      const appended = await httpsRequest(`${homeLine.url}/federation/append`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: { order: 1 } }), ...CLIENT_TLS,
      });
      assert.equal(appended.status, 200);
      const reference = JSON.parse(appended.body).reference;

      const accepted = await httpsRequest(`${mirrorLine.url}/federation/accept`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reference, content: { order: 1 } }), ...CLIENT_TLS,
      });
      assert.equal(accepted.status, 200);
      assert.equal(JSON.parse(accepted.body).result.applied, true);

      // Promote the caught-up mirror to epoch 2, then fence the old home as a mirror at epoch 2.
      const promoted = await httpsRequest(`${mirrorLine.url}/federation/promote`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ epoch: 2 }), ...CLIENT_TLS,
      });
      assert.equal(JSON.parse(promoted.body).result.role, 'home');

      const demoted = await httpsRequest(`${homeLine.url}/federation/mirror`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ maxEpoch: 2 }), ...CLIENT_TLS,
      });
      assert.equal(JSON.parse(demoted.body).result.role, 'mirror');
      assert.equal(JSON.parse(demoted.body).result.maxEpoch, 2);

      const fenced = await httpsRequest(`${homeLine.url}/federation/append`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: { order: 2 } }), ...CLIENT_TLS,
      });
      assert.equal(fenced.status, 409);
      assert.equal(JSON.parse(fenced.body).code, FEDERATION_ERRORS.EPOCH_FENCED);

      home.child.kill('SIGTERM');
      mirror.child.kill('SIGTERM');
      assert.equal((await home.exited).code, 0);
      assert.equal((await mirror.exited).code, 0);
    } finally {
      if (home.child.exitCode === null) home.child.kill('SIGKILL');
      if (mirror.child.exitCode === null) mirror.child.kill('SIGKILL');
    }
  });
});

test('the federation binary restores a file-backed site ledger across restarts and refuses a corrupt one', async () => {
  await withTempDir(async (dir: string) => {
    const ledger = join(dir, 'home-ledger.json');
    const first = startChild(['--serve', '--host', '127.0.0.1', '--port', '0', '--role', 'home', '--epoch', '2', '--file', ledger]);
    let stored;
    try {
      const listening = await first.waitForLine((line) => line.event === 'listening');
      const appended = await fetch(`${listening.url}/federation/append`, {
        method: 'POST', body: JSON.stringify({ content: { task: 'durable' } }),
      });
      assert.equal(appended.status, 200);
      stored = (await jsonOf(appended)).reference;
      first.child.kill('SIGTERM');
      assert.equal((await first.exited).code, 0);
    } finally {
      if (first.child.exitCode === null) first.child.kill('SIGKILL');
    }

    const second = startChild(['--serve', '--host', '127.0.0.1', '--port', '0', '--file', ledger]);
    try {
      const listening = await second.waitForLine((line) => line.event === 'listening');
      const site = await fetch(`${listening.url}/federation/site`);
      assert.deepEqual((await jsonOf(site)).site, { role: 'home', epoch: 2, maxEpoch: 2, lsn: 1 });
      const entries = await fetch(`${listening.url}/federation/entries`);
      assert.deepEqual((await jsonOf(entries)).entries, [{ reference: stored, content: { task: 'durable' } }]);
      const next = await fetch(`${listening.url}/federation/append`, {
        method: 'POST', body: JSON.stringify({ content: { task: 'second' } }),
      });
      assert.equal((await jsonOf(next)).reference!.lsn, 2);
      second.child.kill('SIGTERM');
      assert.equal((await second.exited).code, 0);
    } finally {
      if (second.child.exitCode === null) second.child.kill('SIGKILL');
    }

    const corrupt = join(dir, 'corrupt.json');
    writeFileSync(corrupt, '{"version":1}');
    const refused = runSync(['--serve', '--file', corrupt]);
    assert.equal(refused.status, 2);
    assert.equal(refused.json!.code, FEDERATION_ERRORS.SCHEMA);
  });
});

test('the federation binary forces shutdown and exits 1 when a drain exceeds the window', async () => {
  const running = startChild(['--serve', '--host', '127.0.0.1', '--port', '0', '--shutdown-timeout-ms', '60']);
  let socket: Socket | undefined;
  try {
    const listening = await running.waitForLine((line) => line.event === 'listening');
    const connection = net.connect(listening.port!, '127.0.0.1');
    socket = connection;
    await new Promise<void>((resolve, reject) => {
      connection.once('connect', resolve);
      connection.once('error', reject);
    });
    connection.write('POST /federation/append HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 10\r\n\r\n{');
    await new Promise((resolve) => setTimeout(resolve, 50));
    running.child.kill('SIGTERM');
    const result = await running.exited;
    assert.equal(result.code, 1);
    const closed = JSON.parse(running.output().stdout.trim().split('\n').at(-1)!);
    assert.equal(closed.event, 'closed');
    assert.equal(closed.forced, true);
  } finally {
    if (socket) socket.destroy();
    if (running.child.exitCode === null) running.child.kill('SIGKILL');
  }
});

test('the federation binary refuses malformed serve invocations, bad role and bad TLS', async () => {
  await withTempDir((dir: string) => {
    const badFlag = runSync(['--serve', '--bogus', '1']);
    assert.equal(badFlag.status, 2);
    assert.equal(badFlag.json!.code, FEDERATION_ERRORS.CONFIG);

    const stray = runSync(['--other']);
    assert.equal(stray.status, 2);
    assert.equal(stray.json!.code, FEDERATION_ERRORS.JOB_INVALID);

    const badRole = runSync(['--serve', '--role', 'leader']);
    assert.equal(badRole.status, 2);
    assert.equal(badRole.json!.code, FEDERATION_ERRORS.CONFIG);

    const badEpoch = runSync(['--serve', '--epoch', '0']);
    assert.equal(badEpoch.status, 2);
    assert.equal(badEpoch.json!.code, FEDERATION_ERRORS.CONFIG);

    const badPort = runSync(['--serve', '--port', '70000']);
    assert.equal(badPort.status, 2);
    assert.equal(badPort.json!.code, FEDERATION_ERRORS.CONFIG);

    const missingConfig = runSync(['--serve', '--config', join(dir, 'absent.json')]);
    assert.equal(missingConfig.status, 2);
    assert.equal(missingConfig.json!.code, FEDERATION_ERRORS.CONFIG);

    const incomplete = runSync(['--serve', '--tls-key', join(TLS_DIR, 'server.key')]);
    assert.equal(incomplete.status, 2);
    assert.equal(incomplete.json!.code, FEDERATION_ERRORS.CONFIG);

    const missingKey = runSync([
      '--serve', '--tls-key', join(dir, 'no.key'), '--tls-cert', join(TLS_DIR, 'server.pem'),
    ]);
    assert.equal(missingKey.status, 2);
    assert.equal(missingKey.json!.code, FEDERATION_ERRORS.CONFIG);

    const missingCa = runSync([
      '--serve', '--tls-key', join(TLS_DIR, 'server.key'), '--tls-cert', join(TLS_DIR, 'server.pem'),
      '--tls-ca', join(dir, 'no-ca.pem'),
    ]);
    assert.equal(missingCa.status, 2);
    assert.equal(missingCa.json!.code, FEDERATION_ERRORS.CONFIG);

    // Environment variables configure the listener as well.
    const badEnv = runSync(['--serve'], { OPERON_SERVE_ROLE: 'leader' });
    assert.equal(badEnv.status, 2);
    assert.equal(badEnv.json!.code, FEDERATION_ERRORS.CONFIG);
  });
});
