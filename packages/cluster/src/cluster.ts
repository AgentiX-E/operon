// The cluster request pipeline: parse -> route -> authenticate -> authorize ->
// CAS format check -> idempotency -> injected port -> five-key envelope or
// problem document. Every refusal is returned as a response, never thrown.

import {
  OAUTH_PROTECTED_RESOURCE_PATH, buildBearerChallenge, isScopeToken, normalizeProtectedResourceMetadata,
} from '@agentix-e/operon-specs';
import type { ProtectedResourceMetadata } from '@agentix-e/operon-specs';
import { ClusterError, CLUSTER_ERRORS, PROBLEM_CONTENT_TYPE, problemOf } from './errors.js';
import { digestOf } from './hash.js';
import { createEnvelope } from './envelope.js';
import { SCOPE_CATALOG, authenticate, authorize, readHeader } from './auth.js';
import { readExpectedLsn } from './cas.js';
import { createIdempotencyStore } from './idempotency.js';
import { createClusterFence, FENCING_TOKEN_HEADER } from './fence.js';
import { resolveRoute, splitTarget } from './routes.js';
import { parseCursor, resumeEvents, encodeSseEvents } from './sse.js';
import type {
  Cluster, ClusterOptions, ClusterRequest, ClusterResponse, Envelope, IdempotencyStore, PortContext,
  ClusterFence, PortHandler, StoredReply, StreamEvent,
} from './types.js';

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (code: string, message: string, details?: Record<string, unknown>): ClusterError =>
  new ClusterError(code, message, details);

const CLUSTER_AUTH_REALM = 'operon-cluster';

const CLUSTER_PRIMITIVE_SCOPES: readonly string[] = Object.freeze(
  SCOPE_CATALOG.map((entry) => entry.scope),
);

/**
 * Validate the optional RFC 9728 configuration. When the host omits
 * `scopesSupported`, the document advertises the cluster scope catalogue, so
 * a generic OAuth client learns the exact scope vocabulary the route table
 * enforces.
 */
function protectedResourceDocument(input: unknown): ProtectedResourceMetadata | null {
  if (input === undefined || input === null) return null;
  const normalized = normalizeProtectedResourceMetadata(input);
  if (normalized === null) {
    throw fail(CLUSTER_ERRORS.CONFIG, 'protectedResource must be a closed RFC 9728 resource description');
  }
  if (normalized.scopes_supported !== undefined) return normalized;
  return Object.freeze({ ...normalized, scopes_supported: CLUSTER_PRIMITIVE_SCOPES });
}

/**
 * RFC 6750 challenge for authentication and route-scope refusals. Descriptions
 * are fixed strings so a port-supplied message can never make the header
 * malformed, and a scope attribute appears only for a valid scope token.
 */
function authChallenge(error: unknown): Record<string, string> | null {
  if (!(error instanceof ClusterError)) return null;
  if (error.code === CLUSTER_ERRORS.UNAUTHENTICATED) {
    return { 'www-authenticate': buildBearerChallenge({ realm: CLUSTER_AUTH_REALM }) };
  }
  if (error.code === CLUSTER_ERRORS.AUTH_SCHEME) {
    return {
      'www-authenticate': buildBearerChallenge({
        realm: CLUSTER_AUTH_REALM,
        error: 'invalid_request',
        errorDescription: 'authorization must use the Bearer scheme',
      }),
    };
  }
  if (error.code === CLUSTER_ERRORS.TOKEN_INVALID) {
    return {
      'www-authenticate': buildBearerChallenge({
        realm: CLUSTER_AUTH_REALM,
        error: 'invalid_token',
        errorDescription: 'token verification failed',
      }),
    };
  }
  if (error.code === CLUSTER_ERRORS.FORBIDDEN) {
    const scope = error.details.scope;
    return {
      'www-authenticate': buildBearerChallenge({
        realm: CLUSTER_AUTH_REALM,
        error: 'insufficient_scope',
        ...(isScopeToken(scope) ? { scope: [scope] } : {}),
      }),
    };
  }
  return null;
}

function problemResponse(error: unknown): ClusterResponse {
  const problem = problemOf(error);
  const challenge = authChallenge(error);
  return {
    status: problem.status,
    headers: { 'content-type': PROBLEM_CONTENT_TYPE, ...(challenge ?? {}) },
    body: problem,
  };
}

async function callPort(
  ports: Readonly<Record<string, Readonly<Record<string, PortHandler>>>>, operation: string, context: PortContext,
): Promise<unknown> {
  const parts = operation.split('.');
  const groupPorts = ports[parts[0]!];
  const handler = isPlainObject(groupPorts) ? groupPorts[parts[1]!] : undefined;
  if (typeof handler !== 'function') {
    throw fail(CLUSTER_ERRORS.NOT_WIRED, `port ${operation} is not wired`);
  }
  return handler(context);
}

function toEnvelope(result: unknown, appliedDefault: number): Envelope<unknown> {
  const shaped = isPlainObject(result) && Array.isArray(result.results)
    ? { applied: appliedDefault, degraded: false, checks: {}, explain: {}, ...result }
    : { results: [result ?? null], applied: appliedDefault, degraded: false, checks: {}, explain: {} };
  return createEnvelope(shaped);
}

export function createCluster(options: ClusterOptions = {}): Cluster {
  const rawOptions: unknown = options;
  if (!isPlainObject(rawOptions)) throw fail(CLUSTER_ERRORS.CONFIG, 'cluster options must be an object');
  const {
    ports, verify, position = () => 0, multiTenant = false, idempotency, fence,
    protectedResource,
  } = options;
  if (!isPlainObject(ports)) throw fail(CLUSTER_ERRORS.CONFIG, 'ports must be an object');
  if (typeof verify !== 'function') throw fail(CLUSTER_ERRORS.CONFIG, 'verify must be a function');
  if (typeof position !== 'function') throw fail(CLUSTER_ERRORS.CONFIG, 'position must be a function');
  if (typeof multiTenant !== 'boolean') throw fail(CLUSTER_ERRORS.CONFIG, 'multiTenant must be a boolean');
  const store = idempotency === undefined ? createIdempotencyStore() : idempotency;
  const rawStore: unknown = store;
  if (!isPlainObject(rawStore) || typeof rawStore.enter !== 'function'
    || typeof rawStore.complete !== 'function' || typeof rawStore.abort !== 'function') {
    throw fail(CLUSTER_ERRORS.CONFIG, 'idempotency must implement enter/complete/abort');
  }
  const idempotencyStore = store as IdempotencyStore;
  // Every cluster has a fencing guard over writes. The default admits requests
  // that carry no token so existing callers keep working, while a token that is
  // behind one already accepted is refused as E_NOT_LEADER; a host that wants
  // fail-closed writes passes a fence built with requireToken: true.
  const writeFence = fence === undefined ? createClusterFence({ requireToken: false }) : fence;
  const rawFence: unknown = writeFence;
  if (!isPlainObject(rawFence) || typeof rawFence.admit !== 'function') {
    throw fail(CLUSTER_ERRORS.CONFIG, 'fence must implement admit()');
  }
  const fenceGuard = writeFence as ClusterFence;
  const portTable = ports as Readonly<Record<string, Readonly<Record<string, PortHandler>>>>;
  const discovery = protectedResourceDocument(protectedResource);

  async function dispatch(request: ClusterRequest): Promise<ClusterResponse> {
    if (!isPlainObject(request) || typeof request.method !== 'string' || request.method.length === 0
      || typeof request.path !== 'string') {
      throw fail(CLUSTER_ERRORS.REQUEST_INVALID, 'request needs method and path');
    }
    const { pathname, query, queryString } = splitTarget(request.path);
    // The RFC 9728 discovery document is unauthenticated by design: a client
    // reads it before it holds a token. Every other path, including the same
    // path on a non-GET method, falls through to the route table.
    if (discovery !== null && request.method === 'GET' && pathname === OAUTH_PROTECTED_RESOURCE_PATH) {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: discovery,
      };
    }
    const { route, params } = resolveRoute(request.method, pathname);
    const headers: Record<string, unknown> = isPlainObject(request.headers) ? request.headers : {};
    const body = request.body === undefined ? null : request.body;
    const principal = await authenticate(headers, { verify });
    authorize(principal, route, { headers, params, multiTenant });
    const expectedLsn = readExpectedLsn(body);
    if (route.write) {
      const presented = readHeader(headers, FENCING_TOKEN_HEADER);
      fenceGuard.admit(presented === undefined ? null : presented, `${route.method} ${pathname}`);
    }

    let idempotencyKey: string | null = null;
    let scopedKey = '';
    let entered = false;
    if (route.idempotent) {
      idempotencyKey = readHeader(headers, 'idempotency-key') ?? null;
      // Keys are scoped to the authenticated caller: a client-chosen string is
      // never a global handle, or one tenant's retry could replay another's
      // response. The digest covers the request shape, never the credential.
      scopedKey = typeof idempotencyKey === 'string' && idempotencyKey.length > 0
        ? `${principal.tenant ?? '-'}:${principal.sub}:${idempotencyKey}`
        : '';
      const digest = digestOf({ method: route.method, path: pathname, queryString, body, expectedLsn });
      const decision = idempotencyStore.enter({ key: scopedKey, digest });
      if (decision.replay !== null) {
        const { status, body: stored } = decision.replay;
        return {
          status,
          headers: { ...decision.replay.headers, 'idempotent-replayed': 'true' },
          body: createEnvelope({
            ...stored,
            checks: { ...stored.checks, idempotentDuplicate: true },
          }),
        };
      }
      entered = decision.entered;
    }

    let result: unknown;
    try {
      result = await callPort(portTable, route.operation, {
        route,
        params,
        query,
        body,
        headers,
        principal,
        expectedLsn,
        idempotencyKey,
      });
    } catch (error) {
      if (entered) idempotencyStore.abort(scopedKey);
      throw error;
    }

    let reply: StoredReply;
    if (isPlainObject(result) && Array.isArray(result.sse)) {
      const cursor = parseCursor(headers);
      const frames = encodeSseEvents(resumeEvents(result.sse as StreamEvent[], cursor));
      reply = {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
        body: frames as unknown as Envelope<unknown>,
      };
    } else {
      const applied = await position();
      reply = {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: toEnvelope(result, applied),
      };
    }
    if (entered) idempotencyStore.complete(scopedKey, reply);
    return reply;
  }

  return Object.freeze({
    handle: async (request: ClusterRequest): Promise<ClusterResponse> => {
      try {
        return await dispatch(request);
      } catch (error) {
        return problemResponse(error);
      }
    },
  });
}
