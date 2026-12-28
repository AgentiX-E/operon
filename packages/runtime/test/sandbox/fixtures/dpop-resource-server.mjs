// Independent-process DPoP resource server backed by the built sandbox module.
//
// Environment: PORT (default 0). The test passes a JSON array of
// `[accessToken, { subject, jkt }]` entries in DPOP_TOKENS. Prints one line
// `{"ready":true,"port":N}` once listening and serves every path through
// `createDpopResourceServer({ tokens, nonces: true }).authorize`. Responses
// echo only the closed decision (status, headers, principal or error) and
// never the access token or the proof.

import { createServer } from 'node:http';
import { createDpopResourceServer } from '../../../dist/sandbox/index.js';

const port = Number(process.env.PORT ?? '0');
const entries = JSON.parse(process.env.DPOP_TOKENS ?? '[]');
const tokens = new Map(entries);

const resourceServer = createDpopResourceServer({
  tokens: (token) => tokens.get(token) ?? null,
  nonces: true,
});

const httpServer = createServer((req, res) => {
  const address = httpServer.address();
  const host = req.headers.host ?? `127.0.0.1:${address.port}`;
  const decision = resourceServer.authorize({
    method: req.method ?? 'GET',
    url: `http://${host}${req.url ?? '/'}`,
    headers: req.headers,
  });
  res.writeHead(decision.ok ? 200 : decision.status, {
    ...decision.headers,
    'content-type': 'application/json',
  });
  res.end(JSON.stringify(decision.ok
    ? { ok: true, principal: decision.principal }
    : { ok: false, error: decision.error }));
});

httpServer.listen(port, '127.0.0.1', () => {
  process.stdout.write(`${JSON.stringify({ ready: true, port: httpServer.address().port })}\n`);
});

process.on('SIGTERM', () => {
  httpServer.close(() => process.exit(0));
  httpServer.closeAllConnections();
});
