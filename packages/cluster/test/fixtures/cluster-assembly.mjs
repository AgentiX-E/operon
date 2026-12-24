// Test fixture: an application assembly module for `operon-cluster --serve`.
//
// The default export receives the parsed config file (empty object when no
// config was given) and returns an object with `handle()`, which the binary
// wraps in the cluster HTTP adapter.

import { createCluster } from '../../dist/index.js';

export default async function createAssembly(config = {}) {
  const prefix = config.prefix ?? '';
  return createCluster({
    verify: async (token) => {
      if (token !== 'ok') throw new Error('unknown token');
      return { sub: 'u1', tenant: 't1', scopes: ['read', 'admin'] };
    },
    position: () => 41,
    ports: {
      workflows: {
        getRun: (context) => ({ runId: `${prefix}${context.params.runId}`, state: 'running' }),
      },
    },
  });
}
