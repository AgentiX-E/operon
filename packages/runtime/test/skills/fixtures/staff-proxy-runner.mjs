// Fixture: evaluation runner process for the Staff Proxy RPC boundary E2E.
//
// The runner holds only the RPC client and the evaluation entry; it imports no
// HTTP client and no transport. Every skill step must therefore cross the RPC
// socket into the separate Staff Proxy process.

import { readFileSync } from 'node:fs';
import {
  createStaffProxyClient,
  createStaffProxyRpcClient,
  evaluateSkill,
} from '../../../dist/skills/index.js';

const job = JSON.parse(readFileSync(process.argv[2], 'utf8'));

async function main() {
  const rpc = createStaffProxyRpcClient({
    host: job.rpc.host,
    port: job.rpc.port,
    requestTimeoutMs: 10000,
  });
  const proxy = createStaffProxyClient(rpc, { sessionId: job.sessionId });
  const allowed = await evaluateSkill({
    skill: job.allowed.skill,
    catalog: job.allowed.catalog,
    inputs: job.inputs,
    secrets: job.secrets,
    proxy,
  });
  const denied = await evaluateSkill({
    skill: job.denied.skill,
    catalog: job.denied.catalog,
    inputs: job.inputs,
    secrets: job.secrets,
    proxy,
  });
  rpc.close();
  process.stdout.write(JSON.stringify({ allowed, denied }));
}

main().catch((err) => {
  process.stderr.write(`${String(err?.stack ?? err)}\n`);
  process.exit(1);
});
