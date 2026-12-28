// Child process for the multi-process cluster delegate E2E: a browser-facing
// gateway whose delegate port calls the cluster agents.delegate route.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gateway as __gateway } from '@agentix-e/operon-runtime';
const { Gateway, LinkageBus, ViewRegistry, createGatewayServer, createRemoteAgentDelegate } = __gateway;

const clusterUrl = process.env.OPERON_E2E_CLUSTER_URL;
const token = process.env.OPERON_E2E_TOKEN;
const tlsDir = process.env.OPERON_E2E_TLS_DIR;
const pem = (name) => readFileSync(join(tlsDir, name), 'utf8');
const agentDelegate = createRemoteAgentDelegate({
  endpoint: `${clusterUrl}/agents/agent-e2e/delegate`,
  tls: { key: pem('client.key'), cert: pem('client.pem'), ca: pem('ca.pem') },
  headers: { authorization: `Bearer ${token}` },
  interpret: (body) => body.results[0],
});
const views = new ViewRegistry();
views.register({ viewId: 'run.state', project: () => ({ ok: true }) });
const gateway = new Gateway({ views, bus: new LinkageBus({ capacity: 8 }), agentDelegate });
gateway.openSession('sess-cluster');
const server = createGatewayServer({ gateway, host: '127.0.0.1', port: 0 });
const address = await server.listen();
process.stdout.write(`${JSON.stringify({ url: address.url, session: 'sess-cluster' })}\n`);
process.on('SIGTERM', () => { server.closeNow().then(() => process.exit(0)); });
