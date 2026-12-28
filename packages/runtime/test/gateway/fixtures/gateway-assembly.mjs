// Test fixture: a gateway assembly module for `operon-gateway --serve`.
//
// The default export receives the parsed config file and returns a gateway
// with one registered view and one pre-opened session.

import { Gateway, LinkageBus, ViewRegistry } from '../../../dist/gateway/index.js';

export default function createAssembly(config = {}) {
  const views = new ViewRegistry();
  views.register({
    viewId: 'run.account',
    project: ({ state, lsn }) => ({ tenant: state.tenant ?? null, lsn }),
  });
  const gateway = new Gateway({
    views,
    bus: new LinkageBus({ capacity: 8 }),
    state: { tenant: config.tenant ?? 't1' },
  });
  gateway.openSession('sess-fixed');
  if (config.seed === true) {
    gateway.push({ sessionId: 'sess-fixed', viewId: 'run.account', payload: { n: 1 } });
  }
  return gateway;
}
