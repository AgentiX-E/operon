// The browser's side of the linkage bus: selection is published, never written
// into the data a view renders, and a publisher does not retract what it
// published.
//
// The gateway owns the fan-out, per-session seq numbers and slow-subscriber
// coalescing. The client only sends a selection through the action path and
// remembers what it sent, so a view re-render never turns a selection into a
// state mutation on the server.

import { PLAYGROUND_ERRORS, fail } from './errors.js';
import { clone, isNonEmptyString, isPlainObject } from './guards.js';
import type { Dict } from './guards.js';
import { digest } from './hash.js';
import { assertSessionHandle } from './http.js';
import type { SelectionClient, SelectionReceipt, Transport } from './types.js';

export const SELECTION_ACTION = 'view.select';
export const SELECTION_PATH = '/gateway/actions';

export function createSelectionClient(options: {
  transport: Transport;
  session: string;
  actionId?: string;
}): SelectionClient {
  const opts: unknown = options;
  const record = isPlainObject(opts) ? opts : {};
  const transport = record.transport;
  const session = record.session;
  const actionId = record.actionId ?? SELECTION_ACTION;
  if (!isPlainObject(transport) || typeof transport.request !== 'function') {
    fail(PLAYGROUND_ERRORS.CONFIG, 'the selection client needs a transport');
  }
  assertSessionHandle(session);
  if (!isNonEmptyString(actionId)) {
    fail(PLAYGROUND_ERRORS.CONFIG, 'a selection action needs an id');
  }
  const client = transport as unknown as Transport;
  const sessionHandle = session as string;
  const action = actionId as string;
  const last = new Map<string, SelectionReceipt>();

  async function select(input: { viewId?: unknown; selection?: unknown } = {}): Promise<SelectionReceipt> {
    const { viewId, selection } = input;
    if (!isNonEmptyString(viewId)) {
      fail(PLAYGROUND_ERRORS.BUS, 'a selection names the view it belongs to');
    }
    if (!isPlainObject(selection) || Object.keys(selection).length === 0) {
      fail(PLAYGROUND_ERRORS.BUS, 'a publisher does not retract its own publication; publish a later selection instead', {
        viewId,
      });
    }
    const body = await client.request({
      method: 'POST',
      path: SELECTION_PATH,
      session: sessionHandle,
      body: { actionId: action, resource: { type: 'view', id: viewId }, args: { viewId, selection } },
    });
    const snapshot: Dict = clone(selection);
    const receipt: SelectionReceipt = Object.freeze({
      viewId,
      selection: Object.freeze(snapshot),
      digest: digest({ viewId, selection }),
      response: body,
    });
    last.set(viewId, receipt);
    return receipt;
  }

  function currentSelection(viewId: string): SelectionReceipt | null {
    return last.get(viewId) ?? null;
  }

  return { select, currentSelection };
}
