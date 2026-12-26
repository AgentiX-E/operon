import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const TLS_DIR = join(HERE, 'fixtures', 'tls');
const SCRIPT = join(HERE, 'fixtures', 'memory-federation.mjs');
const pem = (name: string): string => readFileSync(join(TLS_DIR, name), 'utf8');
const CLIENT = Object.freeze({ key: pem('client.key'), cert: pem('client.pem'), ca: pem('ca.pem') });

interface Started {
  readonly child: ChildProcess;
  readonly url: string;
  readonly stop: () => Promise<void>;
}

function start(env: Record<string, string>): Promise<Started> {
  const child = spawn(process.execPath, [SCRIPT], {
    env: {
      ...process.env, ...env, OPERON_E2E_TLS_DIR: TLS_DIR,
    },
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
      void stop().then(() => reject(new Error(`federation fixture exited (${String(code)}/${String(signal)}): ${errors.join('')}`)));
    });
  });
}

interface Reply {
  readonly status: number | undefined;
  readonly body: string;
}

function call(
  url: string, method: string, body?: unknown, tls: Partial<typeof CLIENT> = CLIENT,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = https.request(url, {
      method,
      headers: payload === undefined ? {} : { 'content-type': 'application/json' },
      ...tls,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

test('two federation site processes replicate and promote memory over mutual TLS', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-federation-memory-e2e-'));
  const home = await start({ OPERON_E2E_DIR: dir, OPERON_E2E_LABEL: 'home', OPERON_E2E_ROLE: 'home', OPERON_E2E_EPOCH: '1' });
  const mirror = await start({ OPERON_E2E_DIR: dir, OPERON_E2E_LABEL: 'mirror', OPERON_E2E_ROLE: 'mirror', OPERON_E2E_EPOCH: '1' });
  try {
    assert.notEqual(home.child.pid, mirror.child.pid);
    const proposal = await call(`${home.url}/federation/memory/propose`, 'POST', {
      owner: 'tenant-e2e', entry: { id: 'fed-1', text: 'across datacenters' },
    });
    assert.equal(proposal.status, 200);
    assert.deepEqual(JSON.parse(proposal.body), { ok: true, admitted: true, id: 'fed-1', reason: 'stored' });
    const mirrorWrite = await call(`${mirror.url}/federation/memory/propose`, 'POST', {
      owner: 'tenant-e2e', entry: { text: 'mirror cannot write' },
    });
    assert.equal(mirrorWrite.status, 409);
    assert.equal((JSON.parse(mirrorWrite.body) as { code: string }).code, 'E_FEDERATION_NOT_HOME');

    // Carry the committed reference and content to the mirror over mTLS.
    const listed = await call(`${home.url}/federation/entries`, 'GET');
    assert.equal(listed.status, 200);
    const entries = (JSON.parse(listed.body) as { entries: Array<{ reference: unknown; content: unknown }> }).entries;
    assert.equal(entries.length, 1);
    for (const entry of entries) {
      const accepted = await call(`${mirror.url}/federation/accept`, 'POST', entry);
      assert.equal(accepted.status, 200);
      assert.equal((JSON.parse(accepted.body) as { result: { applied: boolean } }).result.applied, true);
    }
    const mirrored = await call(`${mirror.url}/federation/memory/recall`, 'POST', {
      owner: 'tenant-e2e', query: 'datacenters',
    });
    assert.equal(mirrored.status, 200);
    const mirroredRecall = JSON.parse(mirrored.body) as {
      ok: boolean;
      items: Array<{ id: string; text: string; score: number; state: string }>;
    };
    assert.equal(mirroredRecall.ok, true);
    assert.equal(mirroredRecall.items.length, 1);
    assert.equal(mirroredRecall.items[0]!.id, 'fed-1');
    assert.equal(mirroredRecall.items[0]!.text, 'across datacenters');
    assert.equal(mirroredRecall.items[0]!.state, 'active');
    assert.ok(mirroredRecall.items[0]!.score > 0);

    // Promotion: the mirror becomes home at epoch 2 and the old home is fenced.
    const promote = await call(`${mirror.url}/federation/promote`, 'POST', { epoch: 2 });
    assert.equal(promote.status, 200);
    const demote = await call(`${home.url}/federation/mirror`, 'POST', { maxEpoch: 2 });
    assert.equal(demote.status, 200);

    const afterPromotion = await call(`${mirror.url}/federation/memory/propose`, 'POST', {
      owner: 'tenant-e2e', entry: { text: 'after promotion' },
    });
    assert.equal(afterPromotion.status, 200);
    assert.equal((JSON.parse(afterPromotion.body) as { admitted: boolean }).admitted, true);
    const fenced = await call(`${home.url}/federation/memory/propose`, 'POST', {
      owner: 'tenant-e2e', entry: { text: 'stale write' },
    });
    assert.equal(fenced.status, 409);
    assert.equal((JSON.parse(fenced.body) as { code: string }).code, 'E_FEDERATION_EPOCH_FENCED');

    const erasure = await call(`${mirror.url}/federation/memory/erase`, 'POST', {
      owner: 'tenant-e2e', token: 'fed-erase',
    });
    assert.equal(erasure.status, 200);
    assert.deepEqual(JSON.parse(erasure.body), { ok: true, erased: 2, replayed: false });
    const replay = await call(`${mirror.url}/federation/memory/erase`, 'POST', {
      owner: 'tenant-e2e', token: 'fed-erase',
    });
    assert.equal(replay.status, 200);
    assert.deepEqual(JSON.parse(replay.body), { ok: true, erased: 0, replayed: true });
    const empty = await call(`${mirror.url}/federation/memory/recall`, 'POST', {
      owner: 'tenant-e2e', query: 'datacenters',
    });
    assert.deepEqual((JSON.parse(empty.body) as { items: unknown[] }).items, []);

    // Without client certificate material the mutual-TLS listener refuses the call.
    await assert.rejects(() => call(`${mirror.url}/federation/memory/recall`, 'POST', {
      owner: 'tenant-e2e', query: 'datacenters',
    }, { ca: CLIENT.ca }));
  } finally {
    await home.stop();
    await mirror.stop();
  }
});
