// Authentication and authorization at the control-plane edge.
//
// The verifier is injected by the host: this module only turns an
// Authorization header into a frozen principal and checks the required scope
// and tenant agreement. It never reads claims for authorization itself and
// never echoes a token in an error.

import { ClusterError, CLUSTER_ERRORS } from './errors.mjs';

export const SCOPES = Object.freeze(['read', 'admin', 'audit', 'platform']);

const IMPLIED = Object.freeze({
  read: Object.freeze([]),
  admin: Object.freeze(['read']),
  audit: Object.freeze([]),
  platform: Object.freeze(['read', 'admin', 'audit']),
});

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function readHeader(headers, name) {
  if (!isPlainObject(headers)) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    if (Array.isArray(value)) return value[0];
    return typeof value === 'string' ? value : undefined;
  }
  return undefined;
}

export async function authenticate(headers, { verify } = {}) {
  const raw = readHeader(headers, 'authorization');
  if (raw === undefined) {
    throw new ClusterError(CLUSTER_ERRORS.UNAUTHENTICATED, 'authorization header is required');
  }
  const match = /^Bearer\s+(\S+)$/i.exec(raw);
  if (!match) {
    throw new ClusterError(CLUSTER_ERRORS.AUTH_SCHEME, 'authorization must use the Bearer scheme');
  }
  if (typeof verify !== 'function') {
    throw new ClusterError(CLUSTER_ERRORS.NOT_WIRED, 'no token verifier is wired');
  }
  let principal;
  try {
    principal = await verify(match[1]);
  } catch {
    throw new ClusterError(CLUSTER_ERRORS.TOKEN_INVALID, 'token verification failed');
  }
  if (!isPlainObject(principal) || typeof principal.sub !== 'string' || principal.sub.length === 0) {
    throw new ClusterError(CLUSTER_ERRORS.TOKEN_INVALID, 'principal must carry a subject');
  }
  if (!Array.isArray(principal.scopes) || principal.scopes.some((scope) => !SCOPES.includes(scope))) {
    throw new ClusterError(CLUSTER_ERRORS.TOKEN_INVALID, 'principal carries an unknown scope');
  }
  const tenant = principal.tenant ?? null;
  if (tenant !== null && (typeof tenant !== 'string' || tenant.length === 0)) {
    throw new ClusterError(CLUSTER_ERRORS.TOKEN_INVALID, 'principal tenant must be a non-empty string');
  }
  return Object.freeze({
    sub: principal.sub,
    tenant,
    scopes: Object.freeze([...new Set(principal.scopes)]),
  });
}

export function authorize(principal, route, { headers, params, multiTenant }) {
  const effective = new Set(principal.scopes);
  for (const scope of principal.scopes) {
    for (const implied of IMPLIED[scope]) effective.add(implied);
  }
  if (!effective.has(route.scope)) {
    throw new ClusterError(CLUSTER_ERRORS.FORBIDDEN, `scope ${route.scope} is required`, { scope: route.scope });
  }
  if (!multiTenant || route.tenantScoped === false) return principal;
  const headerTenant = readHeader(headers, 'x-tenant-id');
  if (headerTenant === undefined) {
    throw new ClusterError(CLUSTER_ERRORS.TENANT_SCOPE, 'x-tenant-id header is required');
  }
  if (params.tenant !== undefined && params.tenant !== headerTenant) {
    throw new ClusterError(CLUSTER_ERRORS.TENANT_SCOPE, 'x-tenant-id must match the path tenant');
  }
  if (principal.tenant !== headerTenant) {
    throw new ClusterError(CLUSTER_ERRORS.TENANT_SCOPE, 'x-tenant-id must match the principal tenant');
  }
  return principal;
}
