// Child process for the multi-process delegate E2E: a node host listening over
// mutual TLS with a journal-backed agent delegate port.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createNodeStorage, createNodeAgentDelegate, createNodeServer } from '@agentix-e/operon-node';

const dir = process.env.OPERON_E2E_DIR;
const tlsDir = process.env.OPERON_E2E_TLS_DIR;
const pem = (name) => readFileSync(join(tlsDir, name), 'utf8');
const storage = createNodeStorage({ file: join(dir, 'journal.json') });
let executions = 0;
const delegate = createNodeAgentDelegate({
  storage,
  execute: (request) => {
    if (request.effect.tool === 'deny') return { ok: false, code: 'E_TOOL_DENIED' };
    executions += 1;
    return { ok: true, value: { tool: request.effect.tool, args: request.effect.args, executions } };
  },
});
const server = createNodeServer({
  storage,
  tls: { key: pem('server.key'), cert: pem('server.pem'), ca: pem('ca.pem') },
  agentDelegate: delegate,
});
const address = await server.listen();
process.stdout.write(`${JSON.stringify({ url: address.url })}\n`);
process.on('SIGTERM', () => { server.closeNow().then(() => process.exit(0)); });
