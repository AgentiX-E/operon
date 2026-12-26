import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const TLS_DIR = join(HERE, 'fixtures', 'tls');
const SCRIPT = join(HERE, 'fixtures', 'memory-cluster.mjs');
const pem = (name: string): string => readFileSync(join(TLS_DIR, name), 'utf8');
const CLIENT = Object.freeze({ key: pem('client.key'), cert: pem('client.pem'), ca: pem('ca.pem') });

interface Started {
  readonly child: ChildProcess;
  readonly url: string;
  readonly stop: () => Promise<void>;
}

function start(): Promise<Started> {
  const child = spawn(process.execPath, [SCRIPT], {
    env: { ...process.env, OPERON_E2E_TLS_DIR: TLS_DIR },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const errors: string[] = [];
  child.stderr?.on('data', (chunk: Buffer) => errors.push(chunk.toString('utf8')));
  const stop = (): Promise<void> => new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve();
      return;
    }
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
  });
  return new Promise((resolve, reject) => {
    let buffered = '';
    let settled = false;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      buffered += chunk.toString('utf8');
      const newline = buffered.indexOf('\n');
      if (newline === -1) return;
      try {
        const ready = JSON.parse(buffered.slice(0, newline)) as { url: string };
        settled = true;
        resolve({ child, url: ready.url, stop });
      } catch (error) {
        settled = true;
        reject(error);
      }
    });
    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      void stop().then(() => reject(new Error(`cluster fixture exited (${String(code)}/${String(signal)}): ${errors.join('')}`)));
    });
  });
}

interface Reply {
  readonly status: number | undefined;
  readonly body: string;
}

function call(
  url: string,
  method: string,
  headers: Record<string, string>,
  body?: string,
  tls: Partial<typeof CLIENT> = CLIENT,
): Promise<Reply> {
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
}

test('a separate cluster process serves memory routes over mutual TLS', { timeout: 60000 }, async () => {
  const cluster = await start();
  try {
    assert.match(cluster.url, /^https:\/\/127\.0\.0\.1:\d+$/);
    const base = `${cluster.url}/agents/agent-e2e/memory`;
    const write = await call(base, 'POST', {
      authorization: 'Bearer svc-token',
      'content-type': 'application/json',
    }, JSON.stringify({ entry: { id: 'e2e-1', text: 'mutual tls memory' } }));
    assert.equal(write.status, 200);
    const written = JSON.parse(write.body) as {
      results: Array<{ admitted: boolean; id: string; reason: string }>;
      degraded: boolean;
    };
    assert.deepEqual(written.results[0], { admitted: true, id: 'e2e-1', reason: 'stored' });
    assert.equal(written.degraded, false);

    const read = await call(`${base}?q=mutual`, 'GET', { authorization: 'Bearer read-token' });
    assert.equal(read.status, 200);
    const readBody = JSON.parse(read.body) as {
      results: Array<{ items: Array<{ id: string; text: string }>; disclosure: { digest: string } }>;
    };
    assert.deepEqual(readBody.results[0]!.items.map((item) => item.text), ['mutual tls memory']);
    assert.match(readBody.results[0]!.disclosure.digest, /^[0-9a-f]{64}$/);

    const forbidden = await call(base, 'POST', {
      authorization: 'Bearer read-token',
      'content-type': 'application/json',
    }, JSON.stringify({ entry: { text: 'nope' } }));
    assert.equal(forbidden.status, 403);

    const erased = await call(`${base}/erase`, 'POST', {
      authorization: 'Bearer svc-token',
      'content-type': 'application/json',
    }, JSON.stringify({ token: 'e2e-erase' }));
    assert.equal(erased.status, 200);
    assert.deepEqual((JSON.parse(erased.body) as { results: unknown[] }).results[0], { erased: 1, replayed: false });

    // Without client certificate material the mutual-TLS listener refuses the call.
    await assert.rejects(() => call(`${base}?q=mutual`, 'GET', { authorization: 'Bearer read-token' }, undefined, { ca: CLIENT.ca }));
  } finally {
    await cluster.stop();
  }
});
