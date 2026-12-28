#!/usr/bin/env node
// Worker-pool load-balancing baseline over separate OS processes.
//
// Spawns one worker process per simulated host (each an HTTP listener that
// answers the delegate protocol after a fixed delay), then drives the pooled
// gateway delegate with a fixed request count and concurrency under three
// configurations:
//
//   single        one homogeneous worker (the un-pooled baseline)
//   round-robin   four homogeneous workers, request-count balancing
//   least-inflight four heterogeneous workers (three fast, one slow),
//                  in-flight balancing
//
// Reports per-worker request counts, latency percentiles, wall-clock
// throughput and success counts. Exit code is 0 only when every request
// succeeded and every configuration met its invariants: round-robin spreads
// requests within one of each other, and least-inflight gives the slow worker
// strictly fewer requests than the slowest worker under round-robin.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const WORKER_SCRIPT = path.join(HERE, 'worker-pool-worker.mjs');
const { createPooledAgentDelegate } = await import(
  pathToFileURL(path.join(ROOT, 'packages', 'runtime', 'dist', 'gateway', 'index.js')).href
);

const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const outFile = option('--out', null);

function startWorker(delayMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER_SCRIPT, '--delay', String(delayMs)], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let buffer = '';
    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      const line = buffer.split('\n').find((entry) => entry.startsWith('PORT '));
      if (line === undefined) return;
      child.stdout.off('data', onData);
      child.removeAllListeners('exit');
      const port = Number(line.slice('PORT '.length).trim());
      resolve({
        child,
        endpoint: `http://127.0.0.1:${port}/node/agent/delegate`,
        close: () => new Promise((done) => {
          child.once('exit', () => done());
          child.kill('SIGTERM');
        }),
      });
    };
    child.stdout.on('data', onData);
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`worker exited before listening (${code})`)));
  });
}

const percentiles = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))];
  return { p50: at(0.5), p95: at(0.95), max: sorted[sorted.length - 1] };
};

async function run(name, workers, strategy, count, concurrency) {
  const port = createPooledAgentDelegate({
    workers: workers.map((worker) => ({ endpoint: worker.endpoint })),
    ...(strategy === undefined ? {} : { strategy }),
  });
  const latencies = [];
  let next = 0;
  let failures = 0;
  const started = process.hrtime.bigint();
  const lane = async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= count) return;
      const begin = process.hrtime.bigint();
      const result = await port.delegate({
        opId: String(index).padStart(64, '0'),
        runId: `${name}-run`,
        pc: index,
        step: { pc: index, id: `s${index}`, kind: 'call', tool: 'echo' },
        effect: { type: 'tool', tool: 'echo', args: {} },
      }, 'baseline-session');
      latencies.push(Number(process.hrtime.bigint() - begin) / 1e6);
      if (result === null || typeof result !== 'object' || result.ok !== true) failures += 1;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, count) }, () => lane()));
  const wallMs = Number(process.hrtime.bigint() - started) / 1e6;
  const stats = port.stats();
  const summary = {
    name,
    strategy: strategy ?? 'round-robin',
    workers: workers.length,
    count,
    concurrency,
    failures,
    wallMs: Number(wallMs.toFixed(1)),
    throughputPerSec: Number((count / (wallMs / 1000)).toFixed(1)),
    latencyMs: Object.fromEntries(Object.entries(percentiles(latencies)).map(([k, v]) => [k, Number(v.toFixed(2))])),
    workerRequests: stats.workers.map((worker) => worker.requests),
  };
  return { summary, stats };
}

const failures = [];
const check = (condition, message) => {
  if (!condition) failures.push(message);
};

const homogeneous = await Promise.all([0, 1, 2, 3].map(() => startWorker(4)));
const heterogeneous = await Promise.all([4, 4, 4, 60].map((delay) => startWorker(delay)));
try {
  const single = await run('single', homogeneous.slice(0, 1), undefined, 32, 8);
  const roundRobin = await run('round-robin', homogeneous, 'round-robin', 64, 16);
  const least = await run('least-inflight', heterogeneous, 'least-inflight', 64, 16);
  const heterogeneousRoundRobin = await run(
    'heterogeneous-round-robin', heterogeneous, 'round-robin', 64, 16,
  );

  check(single.summary.failures === 0, 'single: requests failed');
  check(roundRobin.summary.failures === 0, 'round-robin: requests failed');
  check(least.summary.failures === 0, 'least-inflight: requests failed');
  check(heterogeneousRoundRobin.summary.failures === 0, 'heterogeneous-round-robin: requests failed');

  const spread = Math.max(...roundRobin.summary.workerRequests) - Math.min(...roundRobin.summary.workerRequests);
  check(spread <= 1, `round-robin: uneven spread ${JSON.stringify(roundRobin.summary.workerRequests)}`);
  const slowLeast = least.summary.workerRequests[3];
  const slowRoundRobin = heterogeneousRoundRobin.summary.workerRequests[3];
  check(
    slowLeast < slowRoundRobin,
    `least-inflight did not reduce the slow worker's share (${slowLeast} vs ${slowRoundRobin})`,
  );

  const report = {
    schema: 'operon.worker-pool.baseline/1',
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    runs: {
      single: single.summary,
      roundRobin: roundRobin.summary,
      leastInflight: least.summary,
      heterogeneousRoundRobin: heterogeneousRoundRobin.summary,
    },
    invariants: failures,
  };
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (outFile !== null) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(outFile, text);
  }
  process.stdout.write(text);
  if (failures.length > 0) {
    process.stderr.write(`worker-pool baseline invariants failed: ${failures.join('; ')}\n`);
    process.exitCode = 1;
  }
} finally {
  await Promise.all([...homogeneous, ...heterogeneous].map((worker) => worker.close()));
}
