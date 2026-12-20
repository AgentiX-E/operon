// Minimal node:http adapter around the pure cluster handle().
//
// The cluster pipeline returns { status, headers, body } and never touches a
// socket. This adapter reads JSON request bodies, writes problem documents for
// malformed JSON and unexpected failures, and passes SSE strings through as-is.

import { createServer } from 'node:http';
import { CLUSTER_ERRORS, PROBLEM_CONTENT_TYPE, problemOf } from './errors.mjs';

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function writeProblem(res, code) {
  const problem = problemOf({ code });
  res.writeHead(problem.status, { 'content-type': PROBLEM_CONTENT_TYPE });
  res.end(JSON.stringify(problem));
}

export function createClusterServer({ cluster, host = '127.0.0.1', port = 0 } = {}) {
  if (!cluster || typeof cluster.handle !== 'function') {
    throw new TypeError('cluster server requires a cluster with handle()');
  }
  const server = createServer(async (req, res) => {
    try {
      let body = null;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const raw = await readBody(req);
        if (raw.length > 0) {
          try {
            body = JSON.parse(raw);
          } catch {
            writeProblem(res, CLUSTER_ERRORS.BODY_INVALID);
            return;
          }
        }
      }
      const result = await cluster.handle({
        method: req.method,
        path: req.url,
        headers: req.headers,
        body,
      });
      res.writeHead(result.status, result.headers);
      res.end(typeof result.body === 'string' ? result.body : JSON.stringify(result.body));
    } catch {
      writeProblem(res, CLUSTER_ERRORS.INTERNAL);
    }
  });

  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const address = server.address();
        resolve({ host, port: address.port, url: `http://${host}:${address.port}` });
      });
    }),
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
    }),
    closeNow: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
