// Child process for the multi-process federation delegate E2E: a browser-facing
// gateway whose delegate port forwards over mutual TLS to one federation site.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gateway as __gateway } from '@agentix-e/operon-runtime';
const { Gateway, LinkageBus, ViewRegistry, createGatewayServer, createRemoteAgentDelegate } = __gateway;

const federationUrl = process.env.OPERON_E2E_FEDERATION_URL;
const session = process.env.OPERON_E2E_SESSION ?? 'sess-federation';
const tlsDir = process.env.OPERON_E2E_TLS_DIR;
const pem = (name) => readFileSync(join(tlsDir, name), 'utf8');
const agentDelegate = createRemoteAgentDelegate({
  endpoint: `${federationUrl}/federation/agent/delegate`,
  tls: { key: pem('client.key'), cert: pem('client.pem'), ca: pem('ca.pem') },
});
const views = new ViewRegistry();
views.register({ viewId: 'run.state', project: () => ({ ok: true }) });
const gateway = new Gateway({ views, bus: new LinkageBus({ capacity: 8 }), agentDelegate });
gateway.openSession(session);
const server = createGatewayServer({ gateway, host: '127.0.0.1', port: 0 });
const address = await server.listen();
process.stdout.write(`${JSON.stringify({ url: address.url, session })}\n`);
process.on('SIGTERM', () => { server.closeNow().then(() => process.exit(0)); });
