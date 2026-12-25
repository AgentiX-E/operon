// Child process for the multi-process cluster delegate E2E: a cluster control
// plane listening over mutual TLS with an agents.delegate port backed by a
// node journal delegate.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCluster, createClusterServer } from '@agentix-e/operon-cluster';
import { createNodeStorage, createNodeAgentDelegate } from '@agentix-e/operon-node';

const dir = process.env.OPERON_E2E_DIR;
const tlsDir = process.env.OPERON_E2E_TLS_DIR;
const pem = (name) => readFileSync(join(tlsDir, name), 'utf8');
const storage = createNodeStorage({ file: join(dir, 'journal.json') });
let effects = 0;
const nodeDelegate = createNodeAgentDelegate({
  storage,
  execute: (request) => {
    if (request.effect.tool === 'deny') return { ok: false, code: 'E_TOOL_DENIED' };
    effects += 1;
    return { ok: true, value: { tool: request.effect.tool, args: request.effect.args, effects } };
  },
});
let applied = 0;
const cluster = createCluster({
  verify: (token) => (token === 'svc-token' ? { sub: 'gateway', scopes: ['admin'] } : null),
  position: () => applied,
  ports: {
    agents: {
      delegate: async (context) => {
        applied += 1;
        return nodeDelegate.delegate(context.body, String(context.headers['x-operon-session'] ?? ''));
      },
    },
  },
});
const server = createClusterServer({
  cluster,
  tls: { key: pem('server.key'), cert: pem('server.pem'), ca: pem('ca.pem') },
});
const address = await server.listen();
process.stdout.write(`${JSON.stringify({ url: address.url })}\n`);
process.on('SIGTERM', () => { server.closeNow().then(() => process.exit(0)); });
