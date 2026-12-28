// Pooled agent delegate: deterministic worker selection, transport failover,
// host-refusal pass-through and a frozen stats snapshot — all over real
// loopback HTTP workers.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  createPooledAgentDelegate, POOLED_DELEGATE_DEFAULTS, POOLED_DELEGATE_STRATEGIES,
  DELEGATE_ERRORS, STREAM_ERRORS, createRemoteAgentDelegate,
} from '../../dist/gateway/index.js';
import type { AgentDelegateRequest, PooledDelegateWorker } from '../../dist/gateway/index.js';

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null | undefined)?.code;
const OP = 'a'.repeat(64);
const request = (overrides: Partial<AgentDelegateRequest> = {}): AgentDelegateRequest => ({
  opId: OP,
  runId: 'run-1',
  pc: 0,
  step: { pc: 0, id: 's0', kind: 'call', tool: 'echo' },
  effect: { type: 'tool', tool: 'echo', args: {} },
  ...overrides,
});
const receipt = (value: unknown = null): unknown => ({
  ok: true,
  value,
  authority: { position: 1, digest: 'b'.repeat(64) },
});

interface WorkerServer {
  readonly url: string;
  readonly received: number;
  close(): Promise<void>;
}

async function worker(
  handler: (body: Record<string, unknown>, res: ServerResponse) => void,
): Promise<WorkerServer> {
  const state = { received: 0 };
  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      state.received += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      handler(body, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    get received() { return state.received; },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

const send = (res: ServerResponse, status: number, payload: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
};

test('createPooledAgentDelegate validates its option and worker shape', () => {
  assert.deepEqual(POOLED_DELEGATE_DEFAULTS, { strategy: 'round-robin', maxWorkers: 16 });
  assert.deepEqual([...POOLED_DELEGATE_STRATEGIES], ['round-robin', 'least-inflight']);
  const config = (error: unknown): boolean => codeOf(error) === STREAM_ERRORS.CONFIG;
  const endpoint = 'http://127.0.0.1:1/node/agent/delegate';
  for (const bad of [null, 'x', 7, [], {}, { workers: [] }]) {
    assert.throws(() => createPooledAgentDelegate(bad as never), config);
  }
  assert.throws(() => createPooledAgentDelegate({ workers: [], extra: 1 } as never), config);
  assert.throws(() => createPooledAgentDelegate({ workers: 'one' } as never), config);
  assert.throws(
    () => createPooledAgentDelegate({ workers: Array.from({ length: 17 }, () => ({ endpoint })) }),
    config,
  );
  for (const workerValue of [null, 'x', [], { endpoint, unexpected: true }]) {
    assert.throws(() => createPooledAgentDelegate({ workers: [workerValue] } as never), config);
  }
  assert.throws(() => createPooledAgentDelegate({ workers: [{ endpoint: 'not a url' }] }), config);
  for (const strategy of ['random', '', 7]) {
    assert.throws(() => createPooledAgentDelegate({ workers: [{ endpoint }], strategy } as never), config);
  }
  for (const maxAttempts of [0, -1, 1.5, '1', 2]) {
    assert.throws(() => createPooledAgentDelegate({ workers: [{ endpoint }], maxAttempts } as never), config);
  }
  const port = createPooledAgentDelegate({ workers: [{ endpoint }, { endpoint }], maxAttempts: 1 });
  assert.equal(typeof port.delegate, 'function');
  assert.equal(typeof port.stats, 'function');
  const many = createPooledAgentDelegate({
    workers: Array.from({ length: 16 }, (_, index): PooledDelegateWorker => ({
      endpoint: `http://127.0.0.1:${index + 1}/node/agent/delegate`,
    })),
  });
  assert.equal(many.stats().workers.length, 16);
});

test('round-robin spreads requests evenly and reports frozen stats', async () => {
  const servers = await Promise.all([
    worker((_body, res) => send(res, 200, receipt('a'))),
    worker((_body, res) => send(res, 200, receipt('b'))),
    worker((_body, res) => send(res, 200, receipt('c'))),
  ]);
  try {
    const port = createPooledAgentDelegate({ workers: servers.map((server) => ({ endpoint: server.url })) });
    const results: unknown[] = [];
    for (let index = 0; index < 7; index += 1) {
      results.push(await port.delegate(request({ pc: index }), 'session-1'));
    }
    assert.equal(results.every((result) => (result as { ok: boolean }).ok), true);
    assert.deepEqual(results.map((result) => (result as { value: string }).value), ['a', 'b', 'c', 'a', 'b', 'c', 'a']);
    assert.deepEqual(servers.map((server) => server.received), [3, 2, 2]);
    const stats = port.stats();
    assert.deepEqual(stats, {
      total: 7,
      succeeded: 7,
      failed: 0,
      attempts: 7,
      failovers: 0,
      workers: [
        { endpoint: servers[0]!.url, requests: 3, failures: 0, inflight: 0 },
        { endpoint: servers[1]!.url, requests: 2, failures: 0, inflight: 0 },
        { endpoint: servers[2]!.url, requests: 2, failures: 0, inflight: 0 },
      ],
    });
    assert.equal(Object.isFrozen(stats), true);
    assert.equal(Object.isFrozen(stats.workers), true);
    assert.equal(stats.workers.every((entry) => Object.isFrozen(entry)), true);
  } finally {
    await Promise.all(servers.map((server) => server.close()));
  }
});

test('least-inflight routes around a busy worker and returns to it once drained', async () => {
  let release: (() => void) | null = null;
  const slow = await worker((_body, res) => {
    if (release === null) {
      release = () => send(res, 200, receipt('slow'));
      return;
    }
    send(res, 200, receipt('slow'));
  });
  const fast = await worker((_body, res) => send(res, 200, receipt('fast')));
  try {
    const port = createPooledAgentDelegate({
      workers: [{ endpoint: slow.url }, { endpoint: fast.url }],
      strategy: 'least-inflight',
    });
    const first = port.delegate(request({ pc: 0 }), 'session-1');
    for (let turn = 0; turn < 1000 && slow.received === 0; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(slow.received, 1);
    assert.equal(port.stats().workers[0]!.inflight, 1);
    const second = await port.delegate(request({ pc: 1 }), 'session-1');
    assert.equal((second as { value: string }).value, 'fast');
    assert.equal(slow.received, 1);
    assert.equal(fast.received, 1);
    assert.equal(port.stats().workers[0]!.inflight, 1);
    assert.equal(port.stats().workers[1]!.inflight, 0);
    // Release the slow leaf; with both workers idle the tie breaks in cursor
    // order, which sits on the slow worker after the fast pick.
    release!();
    assert.equal(((await first) as { value: string }).value, 'slow');
    assert.equal(port.stats().workers[0]!.inflight, 0);
    const third = await port.delegate(request({ pc: 2 }), 'session-1');
    assert.equal((third as { value: string }).value, 'slow');
    assert.equal(port.stats().workers[0]!.requests, 2);
    assert.equal(port.stats().workers[1]!.requests, 1);
    assert.equal(port.stats().total, 3);
  } finally {
    await Promise.all([slow.close(), fast.close()]);
  }
});

test('transport failures fail over to the next untried worker, host refusals do not', async () => {
  const dead = await worker((_body, res) => send(res, 500, {}));
  const deadUrl = dead.url;
  await dead.close();
  const alive = await worker((_body, res) => send(res, 200, receipt('alive')));
  const refusing = await worker((_body, res) => send(res, 200, { ok: false, code: 'E_HOST_REFUSED' }));
  const broken = await worker((_body, res) => send(res, 200, { ok: true }));
  const erroring = await worker((_body, res) => send(res, 503, { code: 'E_HOST_BUSY' }));
  try {
    // 1. First worker unreachable → second answers.
    const failover = createPooledAgentDelegate({
      workers: [{ endpoint: deadUrl }, { endpoint: alive.url }],
    });
    const okResult = await failover.delegate(request(), 'session-1');
    assert.deepEqual((okResult as { value: string }).value, 'alive');
    const failoverStats = failover.stats();
    assert.equal(failoverStats.attempts, 2);
    assert.equal(failoverStats.failovers, 1);
    assert.equal(failoverStats.succeeded, 1);
    assert.equal(failoverStats.workers[0]!.failures, 1);
    assert.equal(failoverStats.workers[0]!.inflight, 0);
    assert.equal(failoverStats.workers[1]!.requests, 1);

    // 1b. Least-inflight failover skips the worker it already tried.
    const least = createPooledAgentDelegate({
      workers: [{ endpoint: deadUrl }, { endpoint: alive.url }],
      strategy: 'least-inflight',
    });
    assert.equal(((await least.delegate(request(), 'session-1')) as { value: string }).value, 'alive');
    assert.equal(least.stats().attempts, 2);
    assert.equal(least.stats().failovers, 1);

    // 2. Every worker unreachable → transport refusal, bounded attempts.
    const down = createPooledAgentDelegate({
      workers: [{ endpoint: deadUrl }, { endpoint: deadUrl }],
    });
    const downResult = await down.delegate(request(), 'session-1');
    assert.deepEqual(downResult, { ok: false, code: DELEGATE_ERRORS.TRANSPORT });
    assert.equal(down.stats().failed, 1);
    assert.equal(down.stats().attempts, 2);
    assert.equal(down.stats().failovers, 1);

    // 3. maxAttempts=1 stops after the first transport failure.
    const single = createPooledAgentDelegate({
      workers: [{ endpoint: deadUrl }, { endpoint: alive.url }],
      maxAttempts: 1,
    });
    assert.deepEqual(await single.delegate(request(), 'session-1'), { ok: false, code: DELEGATE_ERRORS.TRANSPORT });
    assert.equal(single.stats().attempts, 1);
    assert.equal(single.stats().failovers, 0);

    // 4. A named host refusal is returned unchanged and never retried.
    const before = alive.received;
    const refused = createPooledAgentDelegate({
      workers: [{ endpoint: refusing.url }, { endpoint: alive.url }],
    });
    assert.deepEqual(await refused.delegate(request(), 'session-1'), { ok: false, code: 'E_HOST_REFUSED' });
    assert.equal(alive.received, before);
    assert.equal(refused.stats().failed, 1);
    assert.equal(refused.stats().attempts, 1);
    assert.equal(refused.stats().failovers, 0);
    assert.equal(refused.stats().workers[0]!.failures, 0);

    // 5. A malformed success is a refusal, not a transport error: no failover.
    const malformed = createPooledAgentDelegate({ workers: [{ endpoint: broken.url }, { endpoint: alive.url }] });
    assert.deepEqual(await malformed.delegate(request(), 'session-1'), {
      ok: false, code: DELEGATE_ERRORS.FAILED,
    });
    assert.equal(malformed.stats().attempts, 1);
    assert.equal(malformed.stats().failovers, 0);

    // 6. A non-200 host status carrying a code keeps that code.
    const busy = createPooledAgentDelegate({ workers: [{ endpoint: erroring.url }, { endpoint: alive.url }] });
    assert.deepEqual(await busy.delegate(request(), 'session-1'), { ok: false, code: 'E_HOST_BUSY' });
    assert.equal(busy.stats().attempts, 1);
    assert.equal(busy.stats().failovers, 0);

    // 7. The single-worker remote port inside the pool is the same port type.
    const direct = createRemoteAgentDelegate({ endpoint: alive.url });
    assert.deepEqual(
      (await direct.delegate(request(), 'session-1') as { value: string }).value,
      'alive',
    );
  } finally {
    await Promise.all([alive.close(), refusing.close(), broken.close(), erroring.close()]);
  }
});
