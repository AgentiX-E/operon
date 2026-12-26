// Child process for the multi-process cluster memory E2E: a cluster control
// plane listening over mutual TLS with the built-in memory port handlers.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCluster, createClusterMemoryPorts, createClusterServer } from '@agentix-e/operon-cluster';

const tlsDir = process.env.OPERON_E2E_TLS_DIR;
const pem = (name) => readFileSync(join(tlsDir, name), 'utf8');
const verify = async (token) => {
  if (token === 'svc-token') return { sub: 'svc', tenant: 'tenant-e2e', scopes: ['read', 'admin'] };
  if (token === 'read-token') return { sub: 'reader', tenant: 'tenant-e2e', scopes: ['read'] };
  throw new Error('unknown token');
};
const cluster = createCluster({
  verify,
  ports: createClusterMemoryPorts(),
});
const server = createClusterServer({
  cluster,
  tls: { key: pem('server.key'), cert: pem('server.pem'), ca: pem('ca.pem') },
});
const address = await server.listen();
process.stdout.write(`${JSON.stringify({ url: address.url })}\n`);
process.on('SIGTERM', () => { server.closeNow().then(() => process.exit(0)); });
