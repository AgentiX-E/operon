import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BoundAddress, ResolveServeOptionsInput, ServeServer } from '../dist/index.js';
import {
  CLUSTER_ERRORS, SERVE_DEFAULTS, SERVE_SIGNALS,
  createCluster, createClusterServer, loadServeConfig, loadTlsMaterial, parseServeArgs,
  resolveServeOptions, startServe,
} from '../dist/index.js';

const asValue = <T>(value: unknown): T => value as unknown as T;
const isCode = (code: string) => (err: unknown) => {
  const failure = err as { code?: unknown; message?: string } | null | undefined;
  assert.equal(failure?.code, code, `expected ${code}, got ${String(failure?.code)}: ${String(failure?.message)}`);
  return true;
};

const withTempDir = async <T>(fn: (dir: string) => T | Promise<T>): Promise<T> => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-cluster-serve-'));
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

const ADDRESS: BoundAddress = Object.freeze({ host: '127.0.0.1', port: 43123, url: 'http://127.0.0.1:43123' });
const fakeServer = (overrides: Partial<ServeServer> = {}): ServeServer => ({
  listen: async () => ADDRESS,
  close: async () => {},
  closeNow: async () => {},
  ...overrides,
});
const OPTIONS = Object.freeze({ host: '127.0.0.1', port: 0, shutdownTimeoutMs: 50 });

test('parseServeArgs accepts separated and inline flags and separates the config path', () => {
  const parsed = parseServeArgs([
    '--host', '0.0.0.0', '--port=8123', '--shutdown-timeout-ms', '250', '--config', '/tmp/operon.json',
  ]);
  assert.deepEqual(parsed, {
    config: '/tmp/operon.json',
    overrides: { host: '0.0.0.0', port: '8123', shutdownTimeoutMs: '250' },
  });
  assert.equal(Object.isFrozen(parsed) && Object.isFrozen(parsed.overrides), true);
  assert.deepEqual(parseServeArgs(), { config: null, overrides: {} });
  assert.deepEqual(parseServeArgs([]), { config: null, overrides: {} });
});

test('parseServeArgs refuses malformed argument lists with E_CLUSTER_CONFIG', () => {
  const bad = [
    'not-an-array',
    [5],
    ['stray'],
    ['--unknown', '1'],
    ['--port'],
    ['--port', '--host', '1.2.3.4'],
    ['--port='],
    ['--config'],
    ['--config', ''],
    ['--config='],
  ];
  for (const argv of bad) assert.throws(() => parseServeArgs(argv), isCode(CLUSTER_ERRORS.CONFIG));
});

test('loadServeConfig reads a JSON object and refuses missing, malformed and non-object files', async () => {
  await withTempDir((dir) => {
    const good = join(dir, 'serve.json');
    writeFileSync(good, JSON.stringify({ host: '127.0.0.1', port: 0, assembly: './a.mjs' }));
    assert.deepEqual(loadServeConfig(good), { host: '127.0.0.1', port: 0, assembly: './a.mjs' });
    assert.throws(() => loadServeConfig(join(dir, 'missing.json')), isCode(CLUSTER_ERRORS.CONFIG));
    const malformed = join(dir, 'bad.json');
    writeFileSync(malformed, '{nope');
    assert.throws(() => loadServeConfig(malformed), isCode(CLUSTER_ERRORS.CONFIG));
    const list = join(dir, 'list.json');
    writeFileSync(list, '[1,2]');
    assert.throws(() => loadServeConfig(list), isCode(CLUSTER_ERRORS.CONFIG));
    const empty = join(dir, 'null.json');
    writeFileSync(empty, 'null');
    assert.throws(() => loadServeConfig(empty), isCode(CLUSTER_ERRORS.CONFIG));
    assert.throws(() => loadServeConfig(''), isCode(CLUSTER_ERRORS.CONFIG));
    assert.throws(() => loadServeConfig(asValue<string>(null)), isCode(CLUSTER_ERRORS.CONFIG));
  });
});

test('resolveServeOptions layers flags over env over file over defaults', () => {
  assert.deepEqual(resolveServeOptions(), { host: '127.0.0.1', port: 0, shutdownTimeoutMs: 5000, tls: null });
  assert.deepEqual(SERVE_DEFAULTS, { host: '127.0.0.1', port: 0, shutdownTimeoutMs: 5000 });
  const layered = resolveServeOptions({
    file: { host: '10.0.0.1', port: 80, shutdownTimeoutMs: 900, dir: 'ignored', assembly: 'x.mjs' },
    env: { OPERON_SERVE_HOST: '127.0.0.2', OPERON_SERVE_PORT: '8080', OTHER: 'ignored' },
    overrides: { port: '9090' },
  });
  assert.deepEqual(layered, { host: '127.0.0.2', port: 9090, shutdownTimeoutMs: 900, tls: null });
  assert.equal(Object.isFrozen(layered), true);
  assert.deepEqual(
    resolveServeOptions({ file: { host: '::1', port: 4321, shutdownTimeoutMs: 20 } }),
    { host: '::1', port: 4321, shutdownTimeoutMs: 20, tls: null },
  );
  assert.deepEqual(
    resolveServeOptions({ overrides: { host: 'localhost', port: 7, shutdownTimeoutMs: 1 } }),
    { host: 'localhost', port: 7, shutdownTimeoutMs: 1, tls: null },
  );
});

test('resolveServeOptions refuses invalid option values from every source', () => {
  const bad = [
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
  ];
  for (const input of bad) assert.throws(() => resolveServeOptions(asValue<ResolveServeOptionsInput>(input)), isCode(CLUSTER_ERRORS.CONFIG));
});

test('startServe refuses an incomplete wiring before listening', async () => {
  const out = capture();
  const signals = new EventEmitter();
  const good = fakeServer();
  const bad = [
    { service: '', server: good, options: OPTIONS, signals, stdout: out.stdout },
    { service: 'cluster', server: null, options: OPTIONS, signals, stdout: out.stdout },
    { service: 'cluster', server: { listen() {} }, options: OPTIONS, signals, stdout: out.stdout },
    { service: 'cluster', server: { listen() {}, close() {} }, options: OPTIONS, signals, stdout: out.stdout },
    { service: 'cluster', server: good, options: null, signals, stdout: out.stdout },
    { service: 'cluster', server: good, options: OPTIONS, signals: {}, stdout: out.stdout },
    { service: 'cluster', server: good, options: OPTIONS, signals, stdout: {} },
    { service: 'cluster', server: good, options: OPTIONS, signals, stdout: null },
  ];
  for (const input of bad) await assert.rejects(startServe(input), isCode(CLUSTER_ERRORS.CONFIG));
  assert.deepEqual(out.chunks, []);
});

test('startServe announces listening and drains gracefully on the first termination signal', async () => {
  const out = capture();
  const signals = new EventEmitter();
  let closed = 0;
  const running = await startServe({
    service: 'cluster',
    server: fakeServer({ close: async () => { closed += 1; } }),
    options: { host: '127.0.0.1', port: 0, shutdownTimeoutMs: 500 },
    signals,
    stdout: out.stdout,
  });
  assert.equal(running.service, 'cluster');
  assert.deepEqual(running.address, ADDRESS);
  assert.deepEqual(out.lines(), [{ ok: true, service: 'cluster', event: 'listening', ...ADDRESS }]);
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
    ok: true, service: 'cluster', event: 'closed', signal: 'SIGTERM', forced: false,
  });
});

test('startServe forces the connection closed when the drain window elapses', async () => {
  const out = capture();
  const signals = new EventEmitter();
  let closeNowCalls = 0;
  const running = await startServe({
    service: 'cluster',
    server: fakeServer({
      close: () => new Promise(() => {}),
      closeNow: async () => { closeNowCalls += 1; },
    }),
    options: { host: '127.0.0.1', port: 0, shutdownTimeoutMs: 10 },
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
    service: 'cluster',
    server: fakeServer({ listen: async () => { throw failure; } }),
    options: OPTIONS,
    signals,
    stdout: out.stdout,
  }), (err) => err === failure);
  assert.deepEqual(out.chunks, []);
  assert.equal(signals.listenerCount('SIGTERM'), 0);
});

test('startServe drives a real cluster HTTP adapter over a socket and closes on signal', async () => {
  const out = capture();
  const signals = new EventEmitter();
  const cluster = createCluster({
    verify: async () => ({ sub: 'u1', tenant: 't1', scopes: ['read'] }),
    position: () => 9,
    ports: { workflows: { getRun: () => ({ state: 'running' }) } },
  });
  const server = createClusterServer({ cluster });
  const running = await startServe({
    service: 'cluster',
    server,
    options: { host: '127.0.0.1', port: 0, shutdownTimeoutMs: 500 },
    signals,
    stdout: out.stdout,
  });
  const response = await fetch(`${running.address.url}/workflows/runs/r-1`, {
    headers: { authorization: 'Bearer ok' },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(asValue<{ results?: unknown }>(await response.json()).results, [{ state: 'running' }]);
  signals.emit('SIGTERM');
  const outcome = await running.stopped;
  assert.equal(outcome.forced, false);
  assert.equal(out.lines().at(-1)!.event, 'closed');
  // Forced close after a graceful close is still a resolved promise.
  await server.closeNow();
});

const BIN = fileURLToPath(new URL('../bin/operon-cluster', import.meta.url));
const FIXTURE = fileURLToPath(new URL('./fixtures/cluster-assembly.mjs', import.meta.url));
const PLAIN = fileURLToPath(new URL('./fixtures/plain-export.mjs', import.meta.url));
const NO_HANDLE = fileURLToPath(new URL('./fixtures/no-handle.mjs', import.meta.url));

interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

function startChild(args: readonly string[]) {
  const child = spawn(process.execPath, [BIN, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
  const exited = new Promise<ChildExit>((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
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

const runSync = (args: readonly string[]) => {
  const result = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', input: '' });
  return {
    status: result.status,
    json: result.stdout ? asValue<ServeLine>(JSON.parse(result.stdout)) : null,
  };
};

test('the cluster binary serves a wired assembly over real HTTP and exits cleanly on SIGTERM', async () => {
  const running = startChild(['--serve', '--host', '127.0.0.1', '--port', '0', '--assembly', FIXTURE]);
  try {
    const listening = await running.waitForLine((line) => line.event === 'listening');
    assert.equal(listening.ok, true);
    assert.equal(listening.service, 'cluster');
    assert.equal(listening.url, `http://127.0.0.1:${listening.port}`);
    const ok = await fetch(`${listening.url}/workflows/runs/r-7`, {
      headers: { authorization: 'Bearer ok' },
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(asValue<{ results?: unknown }>(await ok.json()).results, [{ runId: 'r-7', state: 'running' }]);
    const denied = await fetch(`${listening.url}/workflows/runs/r-7`);
    assert.equal(denied.status, 401);
    assert.equal(asValue<ServeLine>(await denied.json()).code, CLUSTER_ERRORS.UNAUTHENTICATED);
    running.child.kill('SIGTERM');
    const result = await running.exited;
    assert.equal(result.code, 0);
    const closed = asValue<ServeLine>(JSON.parse(running.output().stdout.trim().split('\n').at(-1)!));
    assert.deepEqual(closed, {
      ok: true, service: 'cluster', event: 'closed', signal: 'SIGTERM', forced: false,
    });
  } finally {
    if (running.child.exitCode === null) running.child.kill('SIGKILL');
  }
});

test('the cluster binary reads serve options and the assembly path from a config file', async () => {
  await withTempDir(async (dir) => {
    const config = join(dir, 'serve.json');
    writeFileSync(config, JSON.stringify({
      host: '127.0.0.1', port: 0, shutdownTimeoutMs: 500, assembly: FIXTURE, prefix: 'cfg-',
    }));
    const running = startChild(['--serve', '--config', config]);
    try {
      const listening = await running.waitForLine((line) => line.event === 'listening');
      const ok = await fetch(`${listening.url}/workflows/runs/x1`, {
        headers: { authorization: 'Bearer ok' },
      });
      assert.deepEqual(asValue<{ results?: unknown }>(await ok.json()).results, [{ runId: 'cfg-x1', state: 'running' }]);
      running.child.kill('SIGINT');
      assert.equal((await running.exited).code, 0);
      const closed = asValue<ServeLine>(JSON.parse(running.output().stdout.trim().split('\n').at(-1)!));
      assert.equal(closed.signal, 'SIGINT');
    } finally {
      if (running.child.exitCode === null) running.child.kill('SIGKILL');
    }
  });
});

test('the cluster binary serves a fail-closed default when no assembly is supplied', async () => {
  const running = startChild(['--serve', '--host', '127.0.0.1', '--port', '0']);
  try {
    const listening = await running.waitForLine((line) => line.event === 'listening');
    assert.equal(listening.ok, true);
    assert.equal(listening.service, 'cluster');
    const anonymous = await fetch(`${listening.url}/workflows/runs/r-1`);
    assert.equal(anonymous.status, 401);
    assert.equal(asValue<ServeLine>(await anonymous.json()).code, CLUSTER_ERRORS.UNAUTHENTICATED);
    const offered = await fetch(`${listening.url}/workflows/runs/r-1`, {
      headers: { authorization: 'Bearer any-token' },
    });
    assert.equal(offered.status, 401);
    assert.equal(asValue<ServeLine>(await offered.json()).code, CLUSTER_ERRORS.TOKEN_INVALID);
    running.child.kill('SIGTERM');
    const result = await running.exited;
    assert.equal(result.code, 0);
  } finally {
    if (running.child.exitCode === null) running.child.kill('SIGKILL');
  }
});

test('the cluster binary refuses malformed serve invocations and stray arguments', () => {
  const badFlag = runSync(['--serve', '--bogus', '1']);
  assert.equal(badFlag.status, 2);
  assert.equal(badFlag.json!.code, CLUSTER_ERRORS.CONFIG);

  const stray = runSync(['--other']);
  assert.equal(stray.status, 2);
  assert.equal(stray.json!.code, CLUSTER_ERRORS.JOB_INVALID);

  const badModule = runSync(['--serve', '--assembly', PLAIN]);
  assert.equal(badModule.status, 2);
  assert.equal(badModule.json!.code, CLUSTER_ERRORS.CONFIG);

  const badReturn = runSync(['--serve', '--assembly', NO_HANDLE]);
  assert.equal(badReturn.status, 2);
  assert.equal(badReturn.json!.code, CLUSTER_ERRORS.CONFIG);

  const badPort = runSync(['--serve', '--port', '70000', '--assembly', FIXTURE]);
  assert.equal(badPort.status, 2);
  assert.equal(badPort.json!.code, CLUSTER_ERRORS.CONFIG);

  const missingConfig = runSync(['--serve', '--config', '/definitely/not/here.json']);
  assert.equal(missingConfig.status, 2);
  assert.equal(missingConfig.json!.code, CLUSTER_ERRORS.CONFIG);

  const badAssemblyFlag = runSync(['--serve', '--assembly']);
  assert.equal(badAssemblyFlag.status, 2);
  assert.equal(badAssemblyFlag.json!.code, CLUSTER_ERRORS.CONFIG);

  const missingModule = runSync(['--serve', '--assembly', '/definitely/not/a/module.mjs']);
  assert.equal(missingModule.status, 2);
  assert.equal(missingModule.json!.code, CLUSTER_ERRORS.CONFIG);
});

const TLS_DIR = fileURLToPath(new URL('./fixtures/tls/', import.meta.url));
const pem = (name: string): string => readFileSync(join(TLS_DIR, name), 'utf8');

test('resolveServeOptions resolves TLS paths as one layer and refuses partial layers', () => {
  const flags = resolveServeOptions({
    overrides: { tlsKey: 'k.pem', tlsCert: 'c.pem', tlsCa: 'ca.pem' },
  });
  assert.deepEqual(flags.tls, { key: 'k.pem', cert: 'c.pem', ca: 'ca.pem' });
  assert.equal(Object.isFrozen(flags), true);
  assert.equal(Object.isFrozen(flags.tls), true);

  const env = resolveServeOptions({
    env: { OPERON_SERVE_TLS_KEY: 'ek.pem', OPERON_SERVE_TLS_CERT: 'ec.pem' },
    file: { tls: { key: 'fk.pem', cert: 'fc.pem', ca: 'fca.pem' } },
  });
  assert.deepEqual(env.tls, { key: 'ek.pem', cert: 'ec.pem', ca: null });

  const file = resolveServeOptions({ file: { tls: { key: 'fk.pem', cert: 'fc.pem', ca: 'fca.pem' } } });
  assert.deepEqual(file.tls, { key: 'fk.pem', cert: 'fc.pem', ca: 'fca.pem' });

  // A complete flags layer wins whole; the lower layers are not mixed in.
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
  for (const input of bad) assert.throws(() => resolveServeOptions(asValue<ResolveServeOptionsInput>(input)), isCode(CLUSTER_ERRORS.CONFIG));
});

test('loadTlsMaterial reads PEM files and refuses missing files and malformed options', async () => {
  assert.equal(loadTlsMaterial(null), null);
  assert.equal(loadTlsMaterial(undefined), null);
  await withTempDir((dir) => {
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

    const bad = [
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
    for (const tls of bad) assert.throws(() => loadTlsMaterial(tls), isCode(CLUSTER_ERRORS.CONFIG));
  });
});

interface HttpsRequestOptions {
  headers?: Record<string, string>;
  key?: string;
  cert?: string;
  ca?: string;
}

interface HttpsResult {
  status: number | undefined;
  body: string;
}

const httpsRequest = (url: string, options: HttpsRequestOptions = {}): Promise<HttpsResult> => {
  const { headers = {}, ...tls } = options;
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'GET', headers, ...tls }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
};
const CLIENT_TLS = Object.freeze({
  key: pem('client.key'), cert: pem('client.pem'), ca: pem('ca.pem'),
});

test('the cluster binary serves a real mutual-TLS listener from PEM flags and drains on SIGTERM', async () => {
  await withTempDir(async (dir) => {
    const keyFile = join(dir, 'server.key');
    const certFile = join(dir, 'server.pem');
    const caFile = join(dir, 'ca.pem');
    writeFileSync(keyFile, pem('server.key'));
    writeFileSync(certFile, pem('server.pem'));
    writeFileSync(caFile, pem('ca.pem'));
    const running = startChild([
      '--serve', '--host', '127.0.0.1', '--port', '0', '--assembly', FIXTURE,
      '--tls-key', keyFile, '--tls-cert', certFile, '--tls-ca', caFile,
    ]);
    try {
      const listening = await running.waitForLine((line) => line.event === 'listening');
      assert.match(listening.url!, /^https:\/\/127\.0\.0\.1:\d+$/);
      const ok = await httpsRequest(`${listening.url}/workflows/runs/r-7`, {
        headers: { authorization: 'Bearer ok' }, ...CLIENT_TLS,
      });
      assert.equal(ok.status, 200);
      assert.deepEqual(asValue<{ results?: unknown }>(JSON.parse(ok.body)).results, [{ runId: 'r-7', state: 'running' }]);

      await assert.rejects(httpsRequest(`${listening.url}/workflows/runs/r-7`, {
        headers: { authorization: 'Bearer ok' }, ca: CLIENT_TLS.ca,
      }));
      await assert.rejects(httpsRequest(`${listening.url}/workflows/runs/r-7`, {
        headers: { authorization: 'Bearer ok' },
        key: pem('rogue-client.key'), cert: pem('rogue-client.pem'), ca: CLIENT_TLS.ca,
      }));

      running.child.kill('SIGTERM');
      assert.equal((await running.exited).code, 0);
      const closed = asValue<ServeLine>(JSON.parse(running.output().stdout.trim().split('\n').at(-1)!));
      assert.equal(closed.event, 'closed');
      assert.equal(closed.forced, false);
    } finally {
      if (running.child.exitCode === null) running.child.kill('SIGKILL');
    }
  });
});

test('the cluster binary refuses incomplete or unreadable TLS configuration with exit 2', async () => {
  await withTempDir((dir) => {
    const missingKey = runSync(['--serve', '--assembly', FIXTURE, '--tls-key', join(dir, 'no.key'), '--tls-cert', FIXTURE]);
    assert.equal(missingKey.status, 2);
    assert.equal(missingKey.json!.code, CLUSTER_ERRORS.CONFIG);

    const incomplete = runSync(['--serve', '--assembly', FIXTURE, '--tls-key', FIXTURE]);
    assert.equal(incomplete.status, 2);
    assert.equal(incomplete.json!.code, CLUSTER_ERRORS.CONFIG);

    const missingCa = runSync([
      '--serve', '--assembly', FIXTURE, '--tls-key', FIXTURE, '--tls-cert', FIXTURE,
      '--tls-ca', join(dir, 'no-ca.pem'),
    ]);
    assert.equal(missingCa.status, 2);
    assert.equal(missingCa.json!.code, CLUSTER_ERRORS.CONFIG);
  });
});
