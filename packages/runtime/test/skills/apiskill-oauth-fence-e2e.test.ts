import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  OAuth2FencedRefreshTokenWriteback, OAuth2RefreshRecord,
} from '../../dist/skills/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = join(HERE, 'fixtures', 'oauth-fence-worker.mjs');

interface WorkerResult {
  results: Array<{ token?: string; code?: string | null; ref?: string | null }>;
  error?: string;
}

interface FenceWorker {
  readonly ready: Promise<void>;
  call(command: {
    op: string; credentialId: string; staleToken?: string; concurrent?: number;
  }): Promise<WorkerResult>;
  kill(): Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

function spawnWorker(dir: string, tokenUrl: string, holder: string, leaseMs: number): FenceWorker {
  const child: ChildProcess = spawn(process.execPath, [WORKER_SCRIPT], {
    env: {
      ...process.env,
      OPERON_FENCE_E2E_DIR: dir,
      OPERON_FENCE_E2E_TOKEN_URL: tokenUrl,
      OPERON_FENCE_E2E_HOLDER: holder,
      OPERON_FENCE_E2E_LEASE_MS: String(leaseMs),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const waiters = new Map<number, (result: WorkerResult) => void>();
  let nextId = 1;
  let readySeen = false;
  let resolveReady: () => void = () => {};
  let rejectReady: (error: Error) => void = () => {};
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  let buffered = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8');
    for (;;) {
      const newline = buffered.indexOf('\n');
      if (newline === -1) return;
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { continue; }
      const message = parsed as { ready?: boolean; id?: number; results?: WorkerResult['results'] };
      if (message.ready === true) {
        readySeen = true;
        resolveReady();
        continue;
      }
      if (typeof message.id === 'number' && Array.isArray(message.results)) {
        const waiter = waiters.get(message.id);
        if (waiter !== undefined) {
          waiters.delete(message.id);
          waiter({ results: message.results });
        }
      }
    }
  });
  const exited = new Promise<void>((resolve) => { child.once('exit', () => resolve()); });
  child.once('exit', (code) => {
    if (!readySeen) rejectReady(new Error(`worker ${holder} exited before ready (${String(code)}): ${stderr}`));
    for (const waiter of waiters.values()) {
      waiter({ results: [], error: `worker ${holder} exited (${String(code)}): ${stderr}` });
    }
    waiters.clear();
  });
  return {
    ready,
    async call(command) {
      await ready;
      const id = nextId;
      nextId += 1;
      const response = new Promise<WorkerResult>((resolve) => { waiters.set(id, resolve); });
      child.stdin?.write(`${JSON.stringify({ id, ...command })}\n`);
      const result = await response;
      if (result.error !== undefined) throw new Error(result.error);
      return result;
    },
    async kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    },
  };
}

interface TokenHit {
  readonly refreshToken: string | null;
  readonly consumed: boolean;
  readonly aborted: boolean;
  readonly initialGrant: boolean;
}

async function startTokenServer() {
  let series = 0;
  let currentRefresh: string | null = null;
  const consumed = new Set<string>();
  let reuseAttempts = 0;
  let delayMs = 0;
  let arrivals = 0;
  const hits: TokenHit[] = [];
  const server = createServer((req, res: ServerResponse) => {
    arrivals += 1;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => { chunks.push(chunk); });
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        credential_id?: string; refresh_token?: string;
      };
      const refreshToken = body.refresh_token ?? null;
      let aborted = false;
      res.on('close', () => { if (!res.writableEnded) aborted = true; });
      const reply = (status: number, payload: unknown): void => {
        if (aborted || res.destroyed) return;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      const evaluate = () => {
        if (aborted || res.destroyed) {
          hits.push({ refreshToken, consumed: false, aborted: true, initialGrant: false });
          return;
        }
        if (refreshToken === null) {
          if (currentRefresh !== null) {
            hits.push({ refreshToken, consumed: false, aborted: false, initialGrant: false });
            reply(400, { error: 'invalid_request' });
            return;
          }
          series += 1;
          currentRefresh = `rt-${series}`;
          hits.push({ refreshToken, consumed: false, aborted: false, initialGrant: true });
          reply(200, { access_token: `at-${series}`, expires_in: 3600, refresh_token: currentRefresh });
          return;
        }
        if (consumed.has(refreshToken) || refreshToken !== currentRefresh) {
          reuseAttempts += 1;
          hits.push({ refreshToken, consumed: false, aborted: false, initialGrant: false });
          reply(400, { error: 'invalid_grant' });
          return;
        }
        consumed.add(refreshToken);
        series += 1;
        currentRefresh = `rt-${series}`;
        hits.push({ refreshToken, consumed: true, aborted: false, initialGrant: false });
        reply(200, { access_token: `at-${series}`, expires_in: 3600, refresh_token: currentRefresh });
      };
      if (delayMs > 0) {
        setTimeout(evaluate, delayMs);
      } else {
        evaluate();
      }
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()); });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/oauth/token`,
    hits,
    arrivals: () => arrivals,
    reuse: () => reuseAttempts,
    setDelay(ms: number): void { delayMs = ms; },
    close: () => new Promise<void>((resolve) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function vaultRecord(dir: string): OAuth2RefreshRecord | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, 'vault-state.json'), 'utf8')) as
      Record<string, OAuth2RefreshRecord>;
    return parsed.shared;
  } catch {
    return undefined;
  }
}

function mirrorWrites(dir: string): OAuth2FencedRefreshTokenWriteback[] {
  try {
    return readFileSync(join(dir, 'mirror.log'), 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as OAuth2FencedRefreshTokenWriteback);
  } catch {
    return [];
  }
}

test('independent processes coalesce a refresh through the shared vault and recover a killed lease', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-fence-e2e-'));
  const tokens = await startTokenServer();
  const workers: FenceWorker[] = [];
  try {
    const leaseWorkers = ['proc-a', 'proc-b', 'proc-c'].map((holder) => {
      const worker = spawnWorker(dir, tokens.url, holder, 2000);
      workers.push(worker);
      return worker;
    });
    await Promise.all(leaseWorkers.map((worker) => worker.ready));

    // Phase 1: three processes race for the initial grant. Exactly one claim
    // reaches the token endpoint and every process adopts the committed lease.
    const initial = await Promise.all(leaseWorkers.map((worker) => worker.call({
      op: 'token', credentialId: 'shared',
    })));
    assert.deepEqual(initial.map((result) => result.results[0]!.token), ['at-1', 'at-1', 'at-1']);
    assert.equal(tokens.hits.length, 1);
    assert.deepEqual(tokens.hits[0], {
      refreshToken: null, consumed: false, aborted: false, initialGrant: true,
    });
    assert.equal(tokens.reuse(), 0);
    assert.deepEqual(vaultRecord(dir), {
      epoch: 2, accessToken: 'at-1', expiresAt: vaultRecord(dir)!.expiresAt, refreshToken: 'rt-1',
    });
    assert.deepEqual(mirrorWrites(dir), [
      { credentialId: 'shared', refreshToken: 'rt-1', now: mirrorWrites(dir)[0]!.now, fencingToken: 2 },
    ]);

    // Phase 2: after an upstream 401 every process forces a refresh of the
    // same stale token while the endpoint is slow. One holder rotates the
    // refresh token; all concurrent callers adopt the committed access token.
    tokens.setDelay(200);
    const rotated = await Promise.all(leaseWorkers.map((worker) => worker.call({
      op: 'refresh', credentialId: 'shared', staleToken: 'at-1', concurrent: 2,
    })));
    for (const result of rotated) {
      assert.deepEqual(result.results.map((entry) => entry.token), ['at-2', 'at-2']);
    }
    assert.equal(tokens.hits.length, 2);
    assert.deepEqual(tokens.hits[1], {
      refreshToken: 'rt-1', consumed: true, aborted: false, initialGrant: false,
    });
    assert.equal(tokens.reuse(), 0);
    assert.deepEqual(vaultRecord(dir), {
      epoch: 4,
      accessToken: 'at-2',
      expiresAt: vaultRecord(dir)!.expiresAt,
      refreshToken: 'rt-2',
    });
    const afterRotation = mirrorWrites(dir);
    assert.deepEqual(afterRotation.map((write) => ({
      credentialId: write.credentialId, refreshToken: write.refreshToken, fencingToken: write.fencingToken,
    })), [
      { credentialId: 'shared', refreshToken: 'rt-1', fencingToken: 2 },
      { credentialId: 'shared', refreshToken: 'rt-2', fencingToken: 4 },
    ]);

    // Phase 3: a holder dies mid-refresh after its lease was claimed. Its
    // request is aborted before the endpoint consumes the refresh token; after
    // the lease expires a survivor takes over and commits the rotation.
    tokens.setDelay(800);
    const doomed = spawnWorker(dir, tokens.url, 'proc-d', 150);
    workers.push(doomed);
    await doomed.ready;
    const doomedCall = doomed.call({ op: 'refresh', credentialId: 'shared', staleToken: 'at-2' });
    const arrivalsBefore = tokens.arrivals();
    for (let i = 0; i < 400; i += 1) {
      if (tokens.arrivals() > arrivalsBefore) break;
      await sleep(5);
    }
    assert.equal(tokens.arrivals(), arrivalsBefore + 1);
    await doomed.kill();
    await assert.rejects(doomedCall);
    await sleep(250);

    const survivor = spawnWorker(dir, tokens.url, 'survivor', 5000);
    workers.push(survivor);
    await survivor.ready;
    const recovered = await survivor.call({
      op: 'refresh', credentialId: 'shared', staleToken: 'at-2',
    });
    assert.equal(recovered.results[0]!.token, 'at-3');
    assert.equal(tokens.reuse(), 0);
    const finalHits = tokens.hits;
    assert.equal(finalHits.length, 4);
    assert.equal(finalHits[2]!.aborted, true);
    assert.equal(finalHits[2]!.consumed, false);
    assert.equal(finalHits[3]!.aborted, false);
    assert.equal(finalHits[3]!.consumed, true);
    assert.equal(finalHits[3]!.refreshToken, 'rt-2');
    assert.deepEqual(vaultRecord(dir), {
      epoch: 7,
      accessToken: 'at-3',
      expiresAt: vaultRecord(dir)!.expiresAt,
      refreshToken: 'rt-3',
    });
    const finalMirrors = mirrorWrites(dir);
    assert.deepEqual(finalMirrors.map((write) => write.fencingToken), [2, 4, 7]);
    assert.deepEqual(finalMirrors.map((write) => write.refreshToken), ['rt-1', 'rt-2', 'rt-3']);
  } finally {
    await Promise.all(workers.map((worker) => worker.kill()));
    await tokens.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
