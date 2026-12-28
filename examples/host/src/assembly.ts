// External host assembly module for `operon-gateway --serve`.
//
// The gateway package carries no host wiring: this module builds the example
// file-backed host from the parsed serve config and returns its gateway.

import { gateway as __gateway } from '@agentix-e/operon-runtime';
const { LinkageBus, ViewRegistry } = __gateway;
import { createHost } from './assemble.js';

export default function createHostAssembly(config: Record<string, unknown> = {}) {
  const host = createHost({
    dir: config.dir,
    policies: config.policies ?? [],
    sessionTtlMs: config.sessionTtlMs,
    views: new ViewRegistry(),
    bus: new LinkageBus({ capacity: 8 }),
  });
  return host.gateway;
}
