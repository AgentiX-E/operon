// Child process for the multi-process federation delegate E2E: one federation
// site listening over mutual TLS with a site-log-backed agent delegate port.
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createFederationAgentDelegate, createFederationServer, createSite,
} from '@agentix-e/operon-federation';

const dir = process.env.OPERON_E2E_DIR;
const tlsDir = process.env.OPERON_E2E_TLS_DIR;
const label = process.env.OPERON_E2E_LABEL ?? 'home';
const role = process.env.OPERON_E2E_ROLE ?? 'home';
const epoch = Number(process.env.OPERON_E2E_EPOCH ?? '1');
const pem = (name) => readFileSync(join(tlsDir, name), 'utf8');
const site = createSite({ role, epoch, file: join(dir, `${label}.json`) });
const delegate = createFederationAgentDelegate({
  site,
  execute: (request) => {
    if (request.effect.tool === 'deny') return { ok: false, code: 'E_TOOL_DENIED' };
    appendFileSync(join(dir, `${label}.executions`), `${request.opId}\n`);
    return {
      ok: true,
      value: { tool: request.effect.tool, args: request.effect.args, origin: label },
    };
  },
});
const server = createFederationServer({
  site,
  tls: { key: pem('server.key'), cert: pem('server.pem'), ca: pem('ca.pem') },
  agentDelegate: delegate,
});
const address = await server.listen();
process.stdout.write(`${JSON.stringify({ url: address.url, label, role })}\n`);
process.on('SIGTERM', () => { server.closeNow().then(() => process.exit(0)); });
