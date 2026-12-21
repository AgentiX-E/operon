// The cluster request pipeline: parse -> route -> authenticate -> authorize ->
// CAS format check -> idempotency -> injected port -> five-key envelope or
// problem document. Every refusal is returned as a response, never thrown.

import { ClusterError, CLUSTER_ERRORS, PROBLEM_CONTENT_TYPE, problemOf } from './errors.mjs';
import { digestOf } from './hash.mjs';
import { createEnvelope } from './envelope.mjs';
import { authenticate, authorize, readHeader } from './auth.mjs';
import { readExpectedLsn } from './cas.mjs';
import { createIdempotencyStore } from './idempotency.mjs';
import { createClusterFence, FENCING_TOKEN_HEADER } from './fence.mjs';
import { resolveRoute, splitTarget } from './routes.mjs';
import { parseCursor, resumeEvents, encodeSseEvents } from './sse.mjs';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (code, message, details) => new ClusterError(code, message, details);

function problemResponse(error) {
  const problem = problemOf(error);
  return {
    status: problem.status,
    headers: { 'content-type': PROBLEM_CONTENT_TYPE },
    body: problem,
  };
}

async function callPort(ports, operation, context) {
  const [group, name] = operation.split('.');
  const groupPorts = ports[group];
  const handler = isPlainObject(groupPorts) ? groupPorts[name] : undefined;
  if (typeof handler !== 'function') {
    throw fail(CLUSTER_ERRORS.NOT_WIRED, `port ${operation} is not wired`);
  }
  return handler(context);
}

function toEnvelope(result, appliedDefault) {
  const shaped = isPlainObject(result) && Array.isArray(result.results)
    ? { applied: appliedDefault, degraded: false, checks: {}, explain: {}, ...result }
    : { results: [result ?? null], applied: appliedDefault, degraded: false, checks: {}, explain: {} };
  return createEnvelope(shaped);
}

export function createCluster(options = {}) {
  if (!isPlainObject(options)) throw fail(CLUSTER_ERRORS.CONFIG, 'cluster options must be an object');
  const {
    ports, verify, position = () => 0, multiTenant = false, idempotency, fence,
  } = options;
  if (!isPlainObject(ports)) throw fail(CLUSTER_ERRORS.CONFIG, 'ports must be an object');
  if (typeof verify !== 'function') throw fail(CLUSTER_ERRORS.CONFIG, 'verify must be a function');
  if (typeof position !== 'function') throw fail(CLUSTER_ERRORS.CONFIG, 'position must be a function');
  if (typeof multiTenant !== 'boolean') throw fail(CLUSTER_ERRORS.CONFIG, 'multiTenant must be a boolean');
  const store = idempotency === undefined ? createIdempotencyStore() : idempotency;
  if (!isPlainObject(store) || typeof store.enter !== 'function'
    || typeof store.complete !== 'function' || typeof store.abort !== 'function') {
    throw fail(CLUSTER_ERRORS.CONFIG, 'idempotency must implement enter/complete/abort');
  }
  // Every cluster has a fencing guard over writes. The default admits requests
  // that carry no token so existing callers keep working, while a token that is
  // behind one already accepted is refused as E_NOT_LEADER; a host that wants
  // fail-closed writes passes a fence built with requireToken: true.
  const writeFence = fence === undefined ? createClusterFence({ requireToken: false }) : fence;
  if (writeFence === null || typeof writeFence !== 'object' || typeof writeFence.admit !== 'function') {
    throw fail(CLUSTER_ERRORS.CONFIG, 'fence must implement admit()');
  }

  async function dispatch(request) {
    if (!isPlainObject(request) || typeof request.method !== 'string' || request.method.length === 0
      || typeof request.path !== 'string') {
      throw fail(CLUSTER_ERRORS.REQUEST_INVALID, 'request needs method and path');
    }
    const { pathname, query, queryString } = splitTarget(request.path);
    const { route, params } = resolveRoute(request.method, pathname);
    const headers = isPlainObject(request.headers) ? request.headers : {};
    const body = request.body === undefined ? null : request.body;
    const principal = await authenticate(headers, { verify });
    authorize(principal, route, { headers, params, multiTenant });
    const expectedLsn = readExpectedLsn(body);
    if (route.write) {
      const presented = readHeader(headers, FENCING_TOKEN_HEADER);
      writeFence.admit(presented === undefined ? null : presented, `${route.method} ${pathname}`);
    }

    let idempotencyKey = null;
    let scopedKey = null;
    let entered = false;
    if (route.idempotent) {
      idempotencyKey = readHeader(headers, 'idempotency-key');
      // Keys are scoped to the authenticated caller: a client-chosen string is
      // never a global handle, or one tenant's retry could replay another's
      // response. The digest covers the request shape, never the credential.
      scopedKey = typeof idempotencyKey === 'string' && idempotencyKey.length > 0
        ? `${principal.tenant ?? '-'}:${principal.sub}:${idempotencyKey}`
        : '';
      const digest = digestOf({ method: route.method, path: pathname, queryString, body, expectedLsn });
      const decision = store.enter({ key: scopedKey, digest });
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

    let result;
    try {
      result = await callPort(ports, route.operation, {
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
      if (entered) store.abort(scopedKey);
      throw error;
    }

    let reply;
    if (isPlainObject(result) && Array.isArray(result.sse)) {
      const cursor = parseCursor(headers);
      const frames = encodeSseEvents(resumeEvents(result.sse, cursor));
      reply = {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
        body: frames,
      };
    } else {
      const applied = await position();
      reply = {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: toEnvelope(result, applied),
      };
    }
    if (entered) store.complete(scopedKey, reply);
    return reply;
  }

  return Object.freeze({
    handle: async (request) => {
      try {
        return await dispatch(request);
      } catch (error) {
        return problemResponse(error);
      }
    },
  });
}
