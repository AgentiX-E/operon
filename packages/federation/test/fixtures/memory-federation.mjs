// Child process for the multi-process federation memory E2E: one federation
// site with its file ledger and memory routes, listening over mutual TLS.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createFederationServer, createSite } from '@agentix-e/operon-federation';

const dir = process.env.OPERON_E2E_DIR;
const tlsDir = process.env.OPERON_E2E_TLS_DIR;
const label = process.env.OPERON_E2E_LABEL ?? 'home';
const role = process.env.OPERON_E2E_ROLE ?? 'home';
const epoch = Number(process.env.OPERON_E2E_EPOCH ?? '1');
const pem = (name) => readFileSync(join(tlsDir, name), 'utf8');
const site = createSite({ role, epoch, file: join(dir, `${label}.json`) });
const server = createFederationServer({
  site,
  tls: { key: pem('server.key'), cert: pem('server.pem'), ca: pem('ca.pem') },
});
const address = await server.listen();
process.stdout.write(`${JSON.stringify({ url: address.url, label, role })}\n`);
process.on('SIGTERM', () => { server.closeNow().then(() => process.exit(0)); });
