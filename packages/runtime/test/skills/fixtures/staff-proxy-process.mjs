// Fixture: standalone Staff Proxy authority process for the RPC boundary E2E.
//
// Reads a JSON config that carries only credential fingerprints and file-free
// limits (never a raw token). It assembles the real product egress policy,
// HTTP transport, Staff Proxy, credential-reauth HITL hub and RPC server, then
// prints one ready line with the RPC host/port and the HITL HTTP URL.

import { readFileSync } from 'node:fs';
import {
  createHitlHub,
  createHitlHttpServer,
  createHttpTransport,
  createStaffProxy,
  createStaffProxyRpcServer,
} from '../../../dist/skills/index.js';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createEgressPolicy, createEgressRule, createMemoryWhitelistStore } = __sandbox;

const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));

async function main() {
  const store = createMemoryWhitelistStore();
  store.update((state) => ({
    ...state,
    entries: config.whitelist.map((rule) => createEgressRule(rule, Date.now())),
  }));
  const policy = createEgressPolicy({ store, ask: () => ({ decision: 'deny' }) });
  const direct = createHttpTransport();
  // Test DNS shim: the policy sees the public hostname; the dialer resolves the
  // fixture's public test host to its loopback listener over real TCP.
  const transport = {
    request: (request) => {
      const url = new URL(request.url);
      const dial = Object.hasOwn(config.dial, url.hostname) ? config.dial[url.hostname] : null;
      if (dial === null) return Promise.reject(new Error('no test dial mapping'));
      url.hostname = dial.host;
      url.port = String(dial.port);
      return direct.request({ ...request, url: url.href });
    },
  };
  const hub = createHitlHub();
  const proxy = createStaffProxy({ policy, transport, credentials: config.credentials, hub });
  const rpcServer = createStaffProxyRpcServer({ proxy, host: '127.0.0.1', port: 0 });
  const hitlServer = createHitlHttpServer({ hub });
  const rpc = await rpcServer.listen();
  const hitl = await hitlServer.listen();
  process.stdout.write(`${JSON.stringify({
    ready: true,
    rpc: { host: rpc.host, port: rpc.port },
    hitl: hitl.url,
  })}\n`);
  const shutdown = async () => {
    await rpcServer.closeNow();
    await hitlServer.closeNow();
    process.exit(0);
  };
  process.on('SIGTERM', () => { void shutdown(); });
  process.on('SIGINT', () => { void shutdown(); });
}

main().catch((err) => {
  process.stdout.write(`${JSON.stringify({ ready: false, error: String(err?.message ?? err) })}\n`);
  process.exit(1);
});
