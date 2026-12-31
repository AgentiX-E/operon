import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Gateway, LinkageBus, ViewRegistry,
  SERVE_DEFAULTS, SERVE_SIGNALS, STREAM_ERRORS,
  createGatewayServer, loadServeConfig, loadTlsMaterial, parseServeArgs, resolveServeOptions, startServe,
} from '../../dist/gateway/index.js';

interface ServeLine {
  ok?: boolean;
  service?: string;
  event?: string;
  host?: string;
  port?: number;
  url?: string;
  signal?: string;
  forced?: boolean;
  code?: string;
  [key: string]: unknown;
}

const errorCode = (err: unknown): unknown => {
  if (err !== null && typeof err === 'object' && 'code' in err) return (err as { code?: unknown }).code;
  return undefined;
};
const isCode = (code: string) => (err: unknown): boolean => {
  const actual = errorCode(err);
  const message = err instanceof Error ? err.message : String(err);
  assert.equal(actual, code, `expected ${code}, got ${String(actual)}: ${message}`);
  return true;
};

const withTempDir = async <T>(fn: (dir: string) => T | Promise<T>): Promise<T> => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-gateway-serve-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const capture = () => {
  const chunks: string[] = [];
  return {
    chunks,
    stdout: { write(chunk: string) { chunks.push(chunk); return true; } },
    lines: (): ServeLine[] => chunks.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line) as ServeLine),
  };
};

const ADDRESS = Object.freeze({ host: '127.0.0.1', port: 43124, url: 'http://127.0.0.1:43124' });
const fakeServer = (overrides: { listen?: unknown; close?: unknown; closeNow?: unknown } = {}) => ({
  listen: async () => ADDRESS,
  close: async () => {},
  closeNow: async () => {},
  ...overrides,
});
const OPTIONS = Object.freeze({ host: '127.0.0.1', port: 0, shutdownTimeoutMs: 50 });
const jsonOf = async <T>(response: Response): Promise<T> => await response.json() as T;
const codeOf = async (response: Response): Promise<string> => (await jsonOf<{ code: string }>(response)).code;
const lastJsonLine = (text: string): ServeLine => JSON.parse(text.trim().split('\n').at(-1) as string) as ServeLine;

test('parseServeArgs accepts separated and inline flags and separates the config path', () => {
  const parsed = parseServeArgs([
    '--host', '0.0.0.0', '--port=8123', '--shutdown-timeout-ms', '250', '--config', '/tmp/gateway.json',
  ]);
  assert.deepEqual(parsed, {
    config: '/tmp/gateway.json',
    overrides: { host: '0.0.0.0', port: '8123', shutdownTimeoutMs: '250' },
  });
  assert.equal(Object.isFrozen(parsed) && Object.isFrozen(parsed.overrides), true);
  assert.deepEqual(parseServeArgs(), { config: null, overrides: {} });
  assert.deepEqual(parseServeArgs([]), { config: null, overrides: {} });
});

test('parseServeArgs refuses malformed argument lists with E_GATEWAY_CONFIG_INVALID', () => {
  const bad: unknown[] = [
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
  for (const argv of bad) assert.throws(() => parseServeArgs(argv), isCode(STREAM_ERRORS.CONFIG));
});

test('loadServeConfig reads a JSON object and refuses missing, malformed and non-object files', async () => {
  await withTempDir((dir) => {
    const good = join(dir, 'serve.json');
    writeFileSync(good, JSON.stringify({ host: '127.0.0.1', port: 0, dir: '/tmp/state' }));
    assert.deepEqual(loadServeConfig(good), { host: '127.0.0.1', port: 0, dir: '/tmp/state' });
    assert.throws(() => loadServeConfig(join(dir, 'missing.json')), isCode(STREAM_ERRORS.CONFIG));
    const malformed = join(dir, 'bad.json');
    writeFileSync(malformed, '{nope');
    assert.throws(() => loadServeConfig(malformed), isCode(STREAM_ERRORS.CONFIG));
    const list = join(dir, 'list.json');
    writeFileSync(list, '[1,2]');
    assert.throws(() => loadServeConfig(list), isCode(STREAM_ERRORS.CONFIG));
    const empty = join(dir, 'null.json');
    writeFileSync(empty, 'null');
    assert.throws(() => loadServeConfig(empty), isCode(STREAM_ERRORS.CONFIG));
    assert.throws(() => loadServeConfig(''), isCode(STREAM_ERRORS.CONFIG));
    assert.throws(() => loadServeConfig(null), isCode(STREAM_ERRORS.CONFIG));
  });
});

test('resolveServeOptions layers flags over env over file over defaults', () => {
  assert.deepEqual(resolveServeOptions(), { host: '127.0.0.1', port: 0, shutdownTimeoutMs: 5000, tls: null, cors: null });
  assert.deepEqual(SERVE_DEFAULTS, { host: '127.0.0.1', port: 0, shutdownTimeoutMs: 5000 });
  const layered = resolveServeOptions({
    file: { host: '10.0.0.1', port: 80, shutdownTimeoutMs: 900, dir: 'ignored', assembly: 'x.mjs' },
    env: { OPERON_SERVE_HOST: '127.0.0.2', OPERON_SERVE_PORT: '8080', OTHER: 'ignored' },
    overrides: { port: '9090' },
  });
  assert.deepEqual(layered, { host: '127.0.0.2', port: 9090, shutdownTimeoutMs: 900, tls: null, cors: null });
  assert.equal(Object.isFrozen(layered), true);
  assert.deepEqual(
    resolveServeOptions({ file: { host: '::1', port: 4321, shutdownTimeoutMs: 20 } }),
    { host: '::1', port: 4321, shutdownTimeoutMs: 20, tls: null, cors: null },
  );
  assert.deepEqual(
    resolveServeOptions({ overrides: { host: 'localhost', port: 7, shutdownTimeoutMs: 1 } }),
    { host: 'localhost', port: 7, shutdownTimeoutMs: 1, tls: null, cors: null },
  );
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
  ];
  for (const input of bad) assert.throws(() => resolveServeOptions(input), isCode(STREAM_ERRORS.CONFIG));
});

test('startServe refuses an incomplete wiring before listening', async () => {
  const out = capture();
  const signals = new EventEmitter();
  const good = fakeServer();
  const bad: unknown[] = [
    { service: '', server: good, options: OPTIONS, signals, stdout: out.stdout },
    { service: 'gateway', server: null, options: OPTIONS, signals, stdout: out.stdout },
    { service: 'gateway', server: { listen() {} }, options: OPTIONS, signals, stdout: out.stdout },
    { service: 'gateway', server: { listen() {}, close() {} }, options: OPTIONS, signals, stdout: out.stdout },
    { service: 'gateway', server: good, options: null, signals, stdout: out.stdout },
    { service: 'gateway', server: good, options: OPTIONS, signals: {}, stdout: out.stdout },
    { service: 'gateway', server: good, options: OPTIONS, signals, stdout: {} },
    { service: 'gateway', server: good, options: OPTIONS, signals, stdout: null },
  ];
  for (const input of bad) await assert.rejects(startServe(input as Parameters<typeof startServe>[0]), isCode(STREAM_ERRORS.CONFIG));
  assert.deepEqual(out.chunks, []);
});

test('startServe announces listening and drains gracefully on the first termination signal', async () => {
  const out = capture();
  const signals = new EventEmitter();
  let closed = 0;
  const running = await startServe({
    service: 'gateway',
    server: fakeServer({ close: async () => { closed += 1; } }),
    options: { host: '127.0.0.1', port: 0, shutdownTimeoutMs: 500 },
    signals,
    stdout: out.stdout,
  });
  assert.equal(running.service, 'gateway');
  assert.deepEqual(running.address, ADDRESS);
  assert.deepEqual(out.lines(), [{ ok: true, service: 'gateway', event: 'listening', ...ADDRESS }]);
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
    ok: true, service: 'gateway', event: 'closed', signal: 'SIGTERM', forced: false,
  });
});

test('startServe forces the connection closed when the drain window elapses', async () => {
  const out = capture();
  const signals = new EventEmitter();
  let closeNowCalls = 0;
  const running = await startServe({
    service: 'gateway',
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
    service: 'gateway',
    server: fakeServer({ listen: async () => { throw failure; } }),
    options: OPTIONS,
    signals,
    stdout: out.stdout,
  }), (err) => err === failure);
  assert.deepEqual(out.chunks, []);
  assert.equal(signals.listenerCount('SIGTERM'), 0);
});

test('startServe drives a real gateway HTTP adapter over a socket and closes on signal', async () => {
  const out = capture();
  const signals = new EventEmitter();
  const views = new ViewRegistry();
  views.register({ viewId: 'run.account', project: ({ state, lsn }: { state: { tenant: string }; lsn: number }) => ({ tenant: state.tenant, lsn }) });
  const gateway = new Gateway({ views, bus: new LinkageBus({ capacity: 8 }), state: { tenant: 't1' } });
  gateway.openSession('s1');
  const server = createGatewayServer({ gateway });
  const running = await startServe({
    service: 'gateway',
    server,
    options: { host: '127.0.0.1', port: 0, shutdownTimeoutMs: 500 },
    signals,
    stdout: out.stdout,
  });
  const response = await fetch(`${running.address.url}/gateway/nope`);
  assert.equal(response.status, 400);
  assert.equal(await codeOf(response), STREAM_ERRORS.SESSION);
  signals.emit('SIGINT');
  const outcome = await running.stopped;
  assert.deepEqual(outcome, { signal: 'SIGINT', forced: false });
  assert.equal(out.lines().at(-1)!.event, 'closed');
  await server.closeNow();
});

const BIN = fileURLToPath(new URL('../../bin/operon-gateway', import.meta.url));
const FIXTURE = fileURLToPath(new URL('./fixtures/gateway-assembly.mjs', import.meta.url));
const PLAIN = fileURLToPath(new URL('./fixtures/plain-export.mjs', import.meta.url));
const EXAMPLE_HOST = fileURLToPath(new URL('../../../../examples/host/dist/assembly.js', import.meta.url));

function startChild(args: string[]) {
  const child = spawn(process.execPath, [BIN, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
  const waitForLine = async (predicate: (line: ServeLine) => boolean): Promise<ServeLine> => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const lines = stdout.split('\n').filter(Boolean);
      for (const line of lines) {
        const parsed = JSON.parse(line) as ServeLine;
        if (predicate(parsed)) return parsed;
      }
      if (child.exitCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`no matching stdout line; got ${JSON.stringify(stdout)} stderr ${stderr}`);
  };
  return { child, exited, waitForLine, output: () => ({ stdout, stderr }) };
}

const runSync = (args: string[]) => {
  const result = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', input: '' });
  return { status: result.status, json: (result.stdout ? JSON.parse(result.stdout) : {}) as ServeLine };
};

test('the gateway binary serves the file-backed host and shuts down on SIGTERM', async () => {
  await withTempDir(async (dir) => {
    const config = join(dir, 'serve.json');
    writeFileSync(config, JSON.stringify({ dir, policies: [], assembly: EXAMPLE_HOST, host: '127.0.0.1', port: 0, shutdownTimeoutMs: 500 }));
    const running = startChild(['--serve', '--config', config]);
    try {
      const listening = await running.waitForLine((line) => line.event === 'listening');
      assert.equal(listening.ok, true);
      assert.equal(listening.service, 'gateway');
      const stream = await fetch(`${listening.url}/gateway/stream`);
      assert.equal(stream.status, 400);
      assert.equal(await codeOf(stream), STREAM_ERRORS.SESSION);
      running.child.kill('SIGTERM');
      assert.equal((await running.exited).code, 0);
      const closed = lastJsonLine(running.output().stdout);
      assert.deepEqual(closed, {
        ok: true, service: 'gateway', event: 'closed', signal: 'SIGTERM', forced: false,
      });
    } finally {
      if (running.child.exitCode === null) running.child.kill('SIGKILL');
    }
  });
});

test('the gateway binary serves an injected assembly with real snapshots', async () => {
  await withTempDir(async (dir) => {
    const config = join(dir, 'serve.json');
    writeFileSync(config, JSON.stringify({
      host: '127.0.0.1', port: 0, shutdownTimeoutMs: 500, assembly: FIXTURE, seed: true,
    }));
    const running = startChild(['--serve', '--config', config]);
    try {
      const listening = await running.waitForLine((line) => line.event === 'listening');
      assert.equal(listening.service, 'gateway');
      const snapshot = await fetch(`${listening.url}/gateway/snapshot/run.account`, {
        headers: { 'x-operon-session': 'sess-fixed' },
      });
      assert.equal(snapshot.status, 200);
      const body = await jsonOf<{ snapshot: { viewId: string; lsn: number; payload: unknown } }>(snapshot);
      assert.equal(body.snapshot.viewId, 'run.account');
      assert.equal(body.snapshot.lsn, 1);
      assert.deepEqual(body.snapshot.payload, { n: 1 });
      running.child.kill('SIGINT');
      assert.equal((await running.exited).code, 0);
    } finally {
      if (running.child.exitCode === null) running.child.kill('SIGKILL');
    }
  });
});

test('the gateway binary refuses malformed serve invocations and stray arguments', () => {
  const stray = runSync(['--other']);
  assert.equal(stray.status, 2);
  assert.equal(stray.json.code, STREAM_ERRORS.CONFIG);

  const noDir = runSync(['--serve']);
  assert.equal(noDir.status, 2);
  assert.equal(noDir.json.ok, false);

  const badFlag = runSync(['--serve', '--bogus', '1']);
  assert.equal(badFlag.status, 2);
  assert.equal(badFlag.json.code, STREAM_ERRORS.CONFIG);

  const badModule = runSync(['--serve', '--assembly', PLAIN]);
  assert.equal(badModule.status, 2);
  assert.equal(badModule.json.code, STREAM_ERRORS.CONFIG);

  const badPort = runSync(['--serve', '--port', '70000', '--assembly', FIXTURE]);
  assert.equal(badPort.status, 2);
  assert.equal(badPort.json.code, STREAM_ERRORS.CONFIG);

  const badAssemblyFlag = runSync(['--serve', '--assembly']);
  assert.equal(badAssemblyFlag.status, 2);
  assert.equal(badAssemblyFlag.json.code, STREAM_ERRORS.CONFIG);

  const missingModule = runSync(['--serve', '--assembly', '/definitely/not/a/module.mjs']);
  assert.equal(missingModule.status, 2);
  assert.equal(missingModule.json.code, STREAM_ERRORS.CONFIG);

  const missingConfig = runSync(['--serve', '--config', '/definitely/not/here.json']);
  assert.equal(missingConfig.status, 2);
  assert.equal(missingConfig.json.code, STREAM_ERRORS.CONFIG);
});

test('the gateway binary still reports its route manifest without arguments', () => {
  const manifest = runSync([]);
  assert.equal(manifest.status, 0);
  assert.equal(manifest.json.capability, 'gateway');
  assert.equal((manifest.json.routes as unknown[]).length, 8);
});

const TLS_DIR = fileURLToPath(new URL('./fixtures/tls/', import.meta.url));
const pem = (name: string) => readFileSync(join(TLS_DIR, name), 'utf8');

test('resolveServeOptions resolves TLS paths as one layer and refuses partial layers', () => {
  const flags = resolveServeOptions({ overrides: { tlsKey: 'k.pem', tlsCert: 'c.pem', tlsCa: 'ca.pem' } });
  assert.deepEqual(flags.tls, { key: 'k.pem', cert: 'c.pem', ca: 'ca.pem' });
  assert.equal(Object.isFrozen(flags) && Object.isFrozen(flags.tls), true);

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

  const bad: unknown[] = [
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
  for (const input of bad) assert.throws(() => resolveServeOptions(input), isCode(STREAM_ERRORS.CONFIG));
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
    for (const tls of bad) assert.throws(() => loadTlsMaterial(tls), isCode(STREAM_ERRORS.CONFIG));
  });
});

interface HttpsRequestOptions {
  headers?: Record<string, string>;
  key?: string;
  cert?: string;
  ca?: string;
}

interface HttpsResponse {
  status: number | undefined;
  body: string;
}

const httpsRequest = (url: string, { headers = {}, ...tls }: HttpsRequestOptions = {}) => new Promise<HttpsResponse>((resolve, reject) => {
  const req = https.request(url, { method: 'GET', headers, ...tls }, (res) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
  });
  req.on('error', reject);
  req.end();
});
const CLIENT_TLS = Object.freeze({ key: pem('client.key'), cert: pem('client.pem'), ca: pem('ca.pem') });

test('the gateway binary serves a real mutual-TLS listener from PEM flags and drains on SIGTERM', async () => {
  await withTempDir(async (dir) => {
    const keyFile = join(dir, 'server.key');
    const certFile = join(dir, 'server.pem');
    const caFile = join(dir, 'ca.pem');
    writeFileSync(keyFile, pem('server.key'));
    writeFileSync(certFile, pem('server.pem'));
    writeFileSync(caFile, pem('ca.pem'));
    const configFile = join(dir, 'serve.json');
    writeFileSync(configFile, JSON.stringify({ assembly: FIXTURE, seed: true }));
    const running = startChild([
      '--serve', '--host', '127.0.0.1', '--port', '0', '--config', configFile,
      '--tls-key', keyFile, '--tls-cert', certFile, '--tls-ca', caFile,
    ]);
    try {
      const listening = await running.waitForLine((line) => line.event === 'listening');
      assert.match(String(listening.url), /^https:\/\/127\.0\.0\.1:\d+$/);
      const ok = await httpsRequest(`${listening.url}/gateway/snapshot/run.account`, {
        headers: { 'x-operon-session': 'sess-fixed' }, ...CLIENT_TLS,
      });
      assert.equal(ok.status, 200);
      assert.deepEqual(JSON.parse(ok.body).snapshot.payload, { n: 1 });

      await assert.rejects(httpsRequest(`${listening.url}/gateway/snapshot/run.account`, {
        headers: { 'x-operon-session': 'sess-fixed' }, ca: CLIENT_TLS.ca,
      }));
      await assert.rejects(httpsRequest(`${listening.url}/gateway/snapshot/run.account`, {
        headers: { 'x-operon-session': 'sess-fixed' },
        key: pem('rogue-client.key'), cert: pem('rogue-client.pem'), ca: CLIENT_TLS.ca,
      }));

      running.child.kill('SIGTERM');
      assert.equal((await running.exited).code, 0);
      const closed = lastJsonLine(running.output().stdout);
      assert.equal(closed.event, 'closed');
      assert.equal(closed.forced, false);
    } finally {
      if (running.child.exitCode === null) running.child.kill('SIGKILL');
    }
  });
});

test('the gateway binary refuses incomplete or unreadable TLS configuration with exit 2', async () => {
  await withTempDir((dir) => {
    const missingKey = runSync(['--serve', '--assembly', FIXTURE, '--tls-key', join(dir, 'no.key'), '--tls-cert', FIXTURE]);
    assert.equal(missingKey.status, 2);
    assert.equal(missingKey.json.code, STREAM_ERRORS.CONFIG);

    const incomplete = runSync(['--serve', '--assembly', FIXTURE, '--tls-key', FIXTURE]);
    assert.equal(incomplete.status, 2);
    assert.equal(incomplete.json.code, STREAM_ERRORS.CONFIG);

    const missingCa = runSync([
      '--serve', '--assembly', FIXTURE, '--tls-key', FIXTURE, '--tls-cert', FIXTURE,
      '--tls-ca', join(dir, 'no-ca.pem'),
    ]);
    assert.equal(missingCa.status, 2);
    assert.equal(missingCa.json.code, STREAM_ERRORS.CONFIG);
  });
});
