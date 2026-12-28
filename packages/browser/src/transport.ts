// Browser-to-gateway delegate transport for the agent host.
//
// The browser never holds a bearer token: every delegate call authenticates
// with the opaque `x-operon-session` handle that the gateway issued, and the
// gateway is the only path to the server-side agent authority. The transport
// fails closed with a named code instead of throwing across the loop.

import { agent as __agent } from '@agentix-e/operon-runtime/browser';
type AgentHostDelegateRequest = __agent.AgentHostDelegateRequest;
type AgentHostDelegateResult = __agent.AgentHostDelegateResult;
import { BROWSER_ERRORS, BrowserError } from './errors.js';

export interface FetchLike {
  (url: string, init: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
  }): Promise<{ readonly ok: boolean; json(): Promise<unknown> }>;
}

export interface GatewayTransportOptions {
  readonly endpoint: string;
  readonly session: string;
  readonly fetch?: FetchLike;
}

export type BrowserDelegate = (request: AgentHostDelegateRequest) => Promise<AgentHostDelegateResult>;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const transportFailure: AgentHostDelegateResult = Object.freeze({
  ok: false,
  code: BROWSER_ERRORS.AGENT_TRANSPORT,
});

function configFail(message: string): never {
  throw new BrowserError(BROWSER_ERRORS.AGENT_CONFIG, message);
}

/**
 * Create a delegate function that posts each host request to a gateway
 * endpoint over real HTTP and validates the JSON envelope. Configuration
 * errors throw `E_BROWSER_AGENT_CONFIG`; network and envelope failures return
 * `{ ok: false, code: 'E_BROWSER_AGENT_TRANSPORT' }`.
 */
export function createGatewayDelegateTransport(options: unknown): BrowserDelegate {
  if (!isPlainObject(options)) configFail('gateway transport needs an options object');
  const unknown = Object.keys(options).filter((key) => !['endpoint', 'session', 'fetch'].includes(key));
  if (unknown.length > 0) configFail('gateway transport options have unknown fields');
  const endpoint = options.endpoint;
  if (typeof endpoint !== 'string' || endpoint.trim().length === 0) configFail('gateway transport needs an endpoint');
  const session = options.session;
  if (typeof session !== 'string' || session.trim().length === 0) configFail('gateway transport needs a session handle');
  const fetchOption = options.fetch;
  if (fetchOption !== undefined && typeof fetchOption !== 'function') configFail('gateway transport fetch must be a function');
  const caller = (fetchOption ?? ((url: string, init: Parameters<FetchLike>[1]) => globalThis.fetch(url, init))) as FetchLike;

  return async (request: AgentHostDelegateRequest): Promise<AgentHostDelegateResult> => {
    let response: { readonly ok: boolean; json(): Promise<unknown> };
    try {
      response = await caller(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-operon-session': session,
        },
        body: JSON.stringify(request),
      });
    } catch {
      return transportFailure;
    }
    if (!response.ok) return transportFailure;
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return transportFailure;
    }
    if (!isPlainObject(payload) || typeof payload.ok !== 'boolean') return transportFailure;
    return payload as unknown as AgentHostDelegateResult;
  };
}
