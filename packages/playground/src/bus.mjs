// The browser's side of the linkage bus: selection is published, never written
// into the data a view renders, and a publisher does not retract what it
// published.
//
// The gateway owns the fan-out, per-session seq numbers and slow-subscriber
// coalescing. The client only sends a selection through the action path and
// remembers what it sent, so a view re-render never turns a selection into a
// state mutation on the server.

import { PLAYGROUND_ERRORS, fail } from './errors.mjs';
import { digest } from './hash.mjs';
import { assertSessionHandle } from './http.mjs';

export const SELECTION_ACTION = 'view.select';
export const SELECTION_PATH = '/gateway/actions';

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => JSON.parse(JSON.stringify(v));

export function createSelectionClient({ transport, session, actionId = SELECTION_ACTION } = {}) {
  if (!transport || typeof transport.request !== 'function') {
    fail(PLAYGROUND_ERRORS.CONFIG, 'the selection client needs a transport');
  }
  assertSessionHandle(session);
  if (typeof actionId !== 'string' || actionId.length === 0) {
    fail(PLAYGROUND_ERRORS.CONFIG, 'a selection action needs an id');
  }
  const last = new Map();

  async function select({ viewId, selection } = {}) {
    if (typeof viewId !== 'string' || viewId.length === 0) {
      fail(PLAYGROUND_ERRORS.BUS, 'a selection names the view it belongs to');
    }
    if (!isPlainObject(selection) || Object.keys(selection).length === 0) {
      fail(PLAYGROUND_ERRORS.BUS, 'a publisher does not retract its own publication; publish a later selection instead', {
        viewId,
      });
    }
    const body = await transport.request({
      method: 'POST',
      path: SELECTION_PATH,
      session,
      body: { actionId, resource: { type: 'view', id: viewId }, args: { viewId, selection } },
    });
    const receipt = Object.freeze({
      viewId,
      selection: Object.freeze(clone(selection)),
      digest: digest({ viewId, selection }),
      response: body,
    });
    last.set(viewId, receipt);
    return receipt;
  }

  function currentSelection(viewId) {
    return last.get(viewId) ?? null;
  }

  return { select, currentSelection };
}
