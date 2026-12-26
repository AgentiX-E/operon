#!/usr/bin/env node
// One pooled-delegate worker as its own OS process: an HTTP listener that
// answers POST /node/agent/delegate after a fixed delay and prints the port
// it bound. Used by worker-pool-baseline.mjs so the pool is measured against
// real separate processes over loopback TCP, not in-process stubs.

import http from 'node:http';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const delayMs = Number(option('--delay', '0'));

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    let request = {};
    try {
      request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'E_BAD_BODY' }));
      return;
    }
    const answer = () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        value: { opId: request.opId ?? null, delayMs },
        authority: { position: 1, digest: 'c'.repeat(64) },
      }));
    };
    if (delayMs > 0) setTimeout(answer, delayMs);
    else answer();
  });
});
server.listen(0, '127.0.0.1', () => {
  process.stdout.write(`PORT ${server.address().port}\n`);
});
process.on('SIGTERM', () => {
  server.closeAllConnections();
  server.close(() => process.exit(0));
});
