import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { RequestOptions as HttpsRequestOptions } from 'node:https';
import net from 'node:net';
import type { Socket } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NodeHttpServer, ServeOptions } from '../dist/index.js';
import {
  NODE_ERRORS, STORAGE_ERRORS, SERVE_DEFAULTS, SERVE_SIGNALS, createNodeServer, createNodeStorage,
  loadServeConfig, loadTlsMaterial, parseServeArgs, resolveServeOptions, startServe,
} from '../dist/index.js';

const isCode = (code: string) => (err: unknown): boolean => {
  const e = err as { code?: unknown; message?: unknown } | null | undefined;
  assert.equal(e?.code, code, `expected ${code}, got ${String(e?.code)}: ${String(e?.message)}`);
  return true;
};

const withTempDir = async <T>(fn: (dir: string) => T | Promise<T>): Promise<T> => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-node-serve-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

interface LogLine {
  readonly ok: boolean;
  readonly service: string;
  readonly event: string;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly signal: string;
  readonly forced: boolean;
  readonly code: string;
}

interface NodeJson {
  ok: boolean;
  receipt: { position: number; replayed: boolean };
  storage: { position: number; committedPosition: number; appliedPosition: number; epoch: number };
}

const parseJson = <T>(text: string): T => JSON.parse(text) as unknown as T;
const parseLogLine = (text: string): LogLine => parseJson<LogLine>(text);

const capture = () => {
  const chunks: string[] = [];
  return {
    chunks,
    stdout: { write(chunk: string): boolean { chunks.push(chunk); return true; } },
    lines: (): LogLine[] => chunks.join('').split('\n').filter(Boolean).map(parseLogLine),
  };
};

const ADDRESS = Object.freeze({ host: '127.0.0.1', port: 43124, url: 'http://127.0.0.1:43124' });
type FakeServer = Pick<NodeHttpServer, 'listen' | 'close' | 'closeNow'>;
const fakeServer = (overrides: Partial<FakeServer> = {}): FakeServer => ({
  listen: async () => ADDRESS,
  close: async () => {},
  closeNow: async () => {},
  ...overrides,
});
const OPTIONS: ServeOptions = Object.freeze({
  host: '127.0.0.1', port: 0, shutdownTimeoutMs: 50, file: null, tls: null, cors: null,
});

test('parseServeArgs accepts separated and inline flags, config and file', () => {
  const parsed = parseServeArgs([
    '--host', '0.0.0.0', '--port=8123', '--shutdown-timeout-ms', '250',
    '--file', '/tmp/journal.json', '--config', '/tmp/operon.json',
  ]);
  assert.deepEqual(parsed, {
    config: '/tmp/operon.json',
    overrides: { host: '0.0.0.0', port: '8123', shutdownTimeoutMs: '250', file: '/tmp/journal.json' },
  });
  assert.equal(Object.isFrozen(parsed) && Object.isFrozen(parsed.overrides), true);
  assert.deepEqual(parseServeArgs(), { config: null, overrides: {} });
  assert.deepEqual(parseServeArgs([]), { config: null, overrides: {} });
});

test('parseServeArgs refuses malformed argument lists with E_NODE_CONFIG', () => {
  const bad: unknown[] = [
    'not-an-array',
    [5],
    ['stray'],
    ['--unknown', '1'],
    ['--port'],
    ['--port', '--host', '1.2.3.4'],
    ['--port='],
    ['--file'],
    ['--file='],
    ['--config'],
    ['--config', ''],
    ['--config='],
  ];
  for (const argv of bad) {
    assert.throws(
      () => parseServeArgs(argv as unknown as Parameters<typeof parseServeArgs>[0]),
      isCode(NODE_ERRORS.CONFIG),
    );
  }
});

test('loadServeConfig reads a JSON object and refuses missing, malformed and non-object files', async () => {
  await withTempDir((dir) => {
    const good = join(dir, 'serve.json');
    writeFileSync(good, JSON.stringify({ host: '127.0.0.1', port: 0, file: './j.json' }));
    assert.deepEqual(loadServeConfig(good), { host: '127.0.0.1', port: 0, file: './j.json' });
    assert.throws(() => loadServeConfig(join(dir, 'missing.json')), isCode(NODE_ERRORS.CONFIG));
    const malformed = join(dir, 'bad.json');
    writeFileSync(malformed, '{nope');
    assert.throws(() => loadServeConfig(malformed), isCode(NODE_ERRORS.CONFIG));
    const list = join(dir, 'list.json');
    writeFileSync(list, '[1,2]');
    assert.throws(() => loadServeConfig(list), isCode(NODE_ERRORS.CONFIG));
    const empty = join(dir, 'null.json');
    writeFileSync(empty, 'null');
    assert.throws(() => loadServeConfig(empty), isCode(NODE_ERRORS.CONFIG));
    assert.throws(() => loadServeConfig(''), isCode(NODE_ERRORS.CONFIG));
    assert.throws(
      () => loadServeConfig(null as unknown as Parameters<typeof loadServeConfig>[0]),
      isCode(NODE_ERRORS.CONFIG),
    );
  });
});

test('resolveServeOptions layers flags over env over file over defaults', () => {
  assert.deepEqual(resolveServeOptions(), {
    host: '127.0.0.1', port: 0, shutdownTimeoutMs: 5000, file: null, tls: null, cors: null,
  });
  assert.deepEqual(SERVE_DEFAULTS, { host: '127.0.0.1', port: 0, shutdownTimeoutMs: 5000, file: null });
  const layered = resolveServeOptions({
    file: { host: '10.0.0.1', port: 80, shutdownTimeoutMs: 900, file: '/f/journal.json' },
    env: {
      OPERON_SERVE_HOST: '127.0.0.2', OPERON_SERVE_PORT: '8080', OPERON_SERVE_FILE: '/e/journal.json',
      OPERON_SERVE_SHUTDOWN_TIMEOUT_MS: '700', OTHER: 'ignored',
    },
    overrides: { port: '9090' },
  });
  assert.deepEqual(layered, {
    host: '127.0.0.2', port: 9090, shutdownTimeoutMs: 700, file: '/e/journal.json', tls: null, cors: null,
  });
  assert.equal(Object.isFrozen(layered), true);
  assert.deepEqual(
    resolveServeOptions({ file: { host: '::1', port: 4321, shutdownTimeoutMs: 20, file: '/f.json' } }),
    { host: '::1', port: 4321, shutdownTimeoutMs: 20, file: '/f.json', tls: null, cors: null },
  );
  assert.deepEqual(
    resolveServeOptions({ overrides: { host: 'localhost', port: 7, shutdownTimeoutMs: 1, file: '/o.json' } }),
    { host: 'localhost', port: 7, shutdownTimeoutMs: 1, file: '/o.json', tls: null, cors: null },
  );
  assert.equal(resolveServeOptions({ env: { OPERON_SERVE_FILE: '/e.json' } }).file, '/e.json');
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
    { overrides: { file: '' } },
    { env: { OPERON_SERVE_FILE: 7 } },
    { file: { file: '' } },
    { file: { file: null } },
  ];
  for (const input of bad) {
    assert.throws(
      () => resolveServeOptions(input as unknown as Parameters<typeof resolveServeOptions>[0]),
      isCode(NODE_ERRORS.CONFIG),
    );
  }
});

test('startServe refuses an incomplete wiring before listening', async () => {
  const out = capture();
  const signals = new EventEmitter();
  const good = fakeServer();
  const bad: unknown[] = [
    { service: '', server: good, options: OPTIONS, signals, stdout: out.stdout },
    { service: 'node', server: null, options: OPTIONS, signals, stdout: out.stdout },
    { service: 'node', server: { listen() {} }, options: OPTIONS, signals, stdout: out.stdout },
    { service: 'node', server: { listen() {}, close() {} }, options: OPTIONS, signals, stdout: out.stdout },
    { service: 'node', server: good, options: null, signals, stdout: out.stdout },
    { service: 'node', server: good, options: OPTIONS, signals: {}, stdout: out.stdout },
    { service: 'node', server: good, options: OPTIONS, signals, stdout: {} },
    { service: 'node', server: good, options: OPTIONS, signals, stdout: null },
  ];
  for (const input of bad) {
    await assert.rejects(
      startServe(input as unknown as Parameters<typeof startServe>[0]),
      isCode(NODE_ERRORS.CONFIG),
    );
  }
  assert.deepEqual(out.chunks, []);
});

test('startServe announces listening and drains gracefully on the first termination signal', async () => {
  const out = capture();
  const signals = new EventEmitter();
  let closed = 0;
  const running = await startServe({
    service: 'node',
    server: fakeServer({ close: async () => { closed += 1; } }),
    options: { host: '127.0.0.1', port: 0, shutdownTimeoutMs: 500 } as unknown as ServeOptions,
    signals,
    stdout: out.stdout,
  });
  assert.equal(running.service, 'node');
  assert.deepEqual(running.address, ADDRESS);
  assert.deepEqual(out.lines(), [{ ok: true, service: 'node', event: 'listening', ...ADDRESS }]);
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
    ok: true, service: 'node', event: 'closed', signal: 'SIGTERM', forced: false,
  });
});

test('startServe forces the connection closed when the drain window elapses', async () => {
  const out = capture();
  const signals = new EventEmitter();
  let closeNowCalls = 0;
  const running = await startServe({
    service: 'node',
    server: fakeServer({
      close: () => new Promise(() => {}),
      closeNow: async () => { closeNowCalls += 1; },
    }),
    options: { host: '127.0.0.1', port: 0, shutdownTimeoutMs: 10 } as unknown as ServeOptions,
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
    service: 'node',
    server: fakeServer({ listen: async () => { throw failure; } }),
    options: OPTIONS,
    signals,
    stdout: out.stdout,
  }), (err: unknown) => err === failure);
  assert.deepEqual(out.chunks, []);
  assert.equal(signals.listenerCount('SIGTERM'), 0);
});

test('startServe drives a real node HTTP adapter over a socket and closes on signal', async () => {
  const out = capture();
  const signals = new EventEmitter();
  const storage = createNodeStorage();
  const server = createNodeServer({ storage });
  const running = await startServe({
    service: 'node',
    server,
    options: { host: '127.0.0.1', port: 0, shutdownTimeoutMs: 500 } as unknown as ServeOptions,
    signals,
    stdout: out.stdout,
  });
  const appended = await fetch(`${running.address.url}/node/append`, {
    method: 'POST', body: JSON.stringify({ body: { step: 1 } }),
  });
  assert.equal(appended.status, 200);
  const responseJson = async (res: Response): Promise<NodeJson> => (await res.json()) as unknown as NodeJson;
  assert.equal((await responseJson(appended)).receipt.position, 1);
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
  for (const input of bad) {
    assert.throws(
      () => resolveServeOptions(input as unknown as Parameters<typeof resolveServeOptions>[0]),
      isCode(NODE_ERRORS.CONFIG),
    );
  }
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
    for (const tls of bad) {
      assert.throws(
        () => loadTlsMaterial(tls as unknown as Parameters<typeof loadTlsMaterial>[0]),
        isCode(NODE_ERRORS.CONFIG),
      );
    }
  });
});

interface ClientRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  ca?: string;
  key?: string;
  cert?: string;
}
interface HttpsResult {
  status: number | undefined;
  body: string;
}
const httpsRequest = (url: string, { method = 'GET', headers = {}, body, ...tls }: ClientRequestOptions = {}): Promise<HttpsResult> => new Promise<HttpsResult>((resolve, reject) => {
  const chunks: Buffer[] = [];
  const requestOptions: HttpsRequestOptions = { method, headers, ...tls };
  const onResponse = (res: IncomingMessage): void => {
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
  };
  const req = https.request(url, requestOptions, onResponse);
  req.on('error', reject);
  if (body !== undefined) req.write(body);
  req.end();
});
const CLIENT_TLS = Object.freeze({
  key: pem('client.key'), cert: pem('client.pem'), ca: pem('ca.pem'),
});

const BIN = fileURLToPath(new URL('../bin/operon-node', import.meta.url));

function startChild(args: readonly string[], env: Record<string, string | undefined> = {}) {
  const child = spawn(process.execPath, [BIN, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
  const waitForLine = async (predicate: (line: LogLine) => boolean): Promise<LogLine> => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const lines = stdout.split('\n').filter(Boolean);
      for (const line of lines) {
        const parsed = parseLogLine(line);
        if (predicate(parsed)) return parsed;
      }
      if (child.exitCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`no matching stdout line; got ${JSON.stringify(stdout)} stderr ${stderr}`);
  };
  return { child, exited, waitForLine, output: () => ({ stdout, stderr }) };
}

const runSync = (args: readonly string[], env: Record<string, string | undefined> = {}) => {
  const result = spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8', input: '', env: { ...process.env, ...env },
  });
  return { status: result.status, json: result.stdout ? parseJson<LogLine>(result.stdout) : null as LogLine | null };
};

const responseJson = async (res: Response): Promise<NodeJson> =>
  (await res.json()) as unknown as NodeJson;

test('the node binary serves the durable journal over real HTTP and exits cleanly on SIGTERM', async () => {
  await withTempDir(async (dir) => {
    const journal = join(dir, 'journal.json');
    const running = startChild(['--serve', '--host', '127.0.0.1', '--port', '0', '--file', journal]);
    try {
      const listening = await running.waitForLine((line) => line.event === 'listening');
      assert.equal(listening.ok, true);
      assert.equal(listening.service, 'node');
      assert.equal(listening.url, `http://127.0.0.1:${listening.port}`);
      const appended = await fetch(`${listening.url}/node/append`, {
        method: 'POST', body: JSON.stringify({ body: { task: 'a' } }),
      });
      assert.equal(appended.status, 200);
      assert.equal((await responseJson(appended)).receipt.position, 1);
      const position = await fetch(`${listening.url}/node/position`);
      assert.deepEqual((await responseJson(position)).storage, {
        position: 1, committedPosition: 1, appliedPosition: 1, epoch: 0,
      });
      running.child.kill('SIGTERM');
      const result = await running.exited;
      assert.equal(result.code, 0);
      const closed = parseLogLine(running.output().stdout.trim().split('\n').at(-1)!);
      assert.deepEqual(closed, {
        ok: true, service: 'node', event: 'closed', signal: 'SIGTERM', forced: false,
      });
    } finally {
      if (running.child.exitCode === null) running.child.kill('SIGKILL');
    }
  });
});

test('the node binary reads serve options and the journal path from a config file', async () => {
  await withTempDir(async (dir) => {
    const journal = join(dir, 'journal.json');
    const config = join(dir, 'serve.json');
    writeFileSync(config, JSON.stringify({
      host: '127.0.0.1', port: 0, shutdownTimeoutMs: 500, file: journal,
    }));
    const running = startChild(['--serve', '--config', config]);
    try {
      const listening = await running.waitForLine((line) => line.event === 'listening');
      const appended = await fetch(`${listening.url}/node/append`, {
        method: 'POST', body: JSON.stringify({ body: { n: 7 } }),
      });
      assert.equal((await responseJson(appended)).receipt.position, 1);
      running.child.kill('SIGINT');
      assert.equal((await running.exited).code, 0);
      const closed = parseLogLine(running.output().stdout.trim().split('\n').at(-1)!);
      assert.equal(closed.signal, 'SIGINT');
    } finally {
      if (running.child.exitCode === null) running.child.kill('SIGKILL');
    }
  });
});

test('the node binary serves a real mutual-TLS listener from PEM flags', async () => {
  await withTempDir(async (dir) => {
    const keyFile = join(dir, 'server.key');
    const certFile = join(dir, 'server.pem');
    const caFile = join(dir, 'ca.pem');
    writeFileSync(keyFile, pem('server.key'));
    writeFileSync(certFile, pem('server.pem'));
    writeFileSync(caFile, pem('ca.pem'));
    const running = startChild([
      '--serve', '--host', '127.0.0.1', '--port', '0',
      '--tls-key', keyFile, '--tls-cert', certFile, '--tls-ca', caFile,
    ]);
    try {
      const listening = await running.waitForLine((line) => line.event === 'listening');
      assert.match(listening.url, /^https:\/\/127\.0\.0\.1:\d+$/);
      const ok = await httpsRequest(`${listening.url}/node/append`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body: { tls: true } }), ...CLIENT_TLS,
      });
      assert.equal(ok.status, 200);
      assert.equal(parseJson<NodeJson>(ok.body).receipt.position, 1);

      await assert.rejects(httpsRequest(`${listening.url}/node/position`, { ca: pem('ca.pem') }));
      await assert.rejects(httpsRequest(`${listening.url}/node/position`, {
        key: pem('rogue-client.key'), cert: pem('rogue-client.pem'), ca: pem('ca.pem'),
      }));

      running.child.kill('SIGTERM');
      assert.equal((await running.exited).code, 0);
    } finally {
      if (running.child.exitCode === null) running.child.kill('SIGKILL');
    }
  });
});

test('the node binary forces shutdown and exits 1 when a drain exceeds the window', async () => {
  const running = startChild(['--serve', '--host', '127.0.0.1', '--port', '0', '--shutdown-timeout-ms', '60']);
  let socket: Socket | undefined;
  try {
    const listening = await running.waitForLine((line) => line.event === 'listening');
    // A half-sent request keeps the connection active past the drain window.
    const client = net.connect(listening.port, '127.0.0.1');
    socket = client;
    await new Promise<void>((resolve, reject) => {
      client.once('connect', resolve);
      client.once('error', reject);
    });
    client.write('POST /node/append HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 10\r\n\r\n{');
    await new Promise((resolve) => setTimeout(resolve, 50));
    running.child.kill('SIGTERM');
    const result = await running.exited;
    assert.equal(result.code, 1);
    const closed = parseLogLine(running.output().stdout.trim().split('\n').at(-1)!);
    assert.equal(closed.event, 'closed');
    assert.equal(closed.forced, true);
  } finally {
    if (socket) socket.destroy();
    if (running.child.exitCode === null) running.child.kill('SIGKILL');
  }
});

test('the node binary refuses malformed serve invocations, bad TLS and unreadable journals', async () => {
  await withTempDir((dir) => {
    const badFlag = runSync(['--serve', '--bogus', '1']);
    assert.equal(badFlag.status, 2);
    assert.equal(badFlag.json!.code, NODE_ERRORS.CONFIG);

    const stray = runSync(['--other']);
    assert.equal(stray.status, 2);
    assert.equal(stray.json!.code, NODE_ERRORS.JOB_INVALID);

    const badPort = runSync(['--serve', '--port', '70000']);
    assert.equal(badPort.status, 2);
    assert.equal(badPort.json!.code, NODE_ERRORS.CONFIG);

    const missingConfig = runSync(['--serve', '--config', join(dir, 'absent.json')]);
    assert.equal(missingConfig.status, 2);
    assert.equal(missingConfig.json!.code, NODE_ERRORS.CONFIG);

    const incomplete = runSync(['--serve', '--tls-key', join(TLS_DIR, 'server.key')]);
    assert.equal(incomplete.status, 2);
    assert.equal(incomplete.json!.code, NODE_ERRORS.CONFIG);

    const missingKey = runSync([
      '--serve', '--tls-key', join(dir, 'no.key'), '--tls-cert', join(TLS_DIR, 'server.pem'),
    ]);
    assert.equal(missingKey.status, 2);
    assert.equal(missingKey.json!.code, NODE_ERRORS.CONFIG);

    const missingCa = runSync([
      '--serve', '--tls-key', join(TLS_DIR, 'server.key'), '--tls-cert', join(TLS_DIR, 'server.pem'),
      '--tls-ca', join(dir, 'no-ca.pem'),
    ]);
    assert.equal(missingCa.status, 2);
    assert.equal(missingCa.json!.code, NODE_ERRORS.CONFIG);

    // A corrupt journal fails in the serve phase with exit 1, not as a config error.
    const corrupt = join(dir, 'corrupt.json');
    writeFileSync(corrupt, '{not json');
    const badJournal = runSync(['--serve', '--file', corrupt]);
    assert.equal(badJournal.status, 1);
    assert.equal(badJournal.json!.code, STORAGE_ERRORS.SCHEMA);

    // Environment variables configure the listener as well.
    const envPort = runSync(['--serve', '--port', 'bad'], { OPERON_SERVE_PORT: '0' });
    assert.equal(envPort.status, 2);
    assert.equal(envPort.json!.code, NODE_ERRORS.CONFIG);
  });
});
