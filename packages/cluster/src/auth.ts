// Authentication and authorization at the control-plane edge.
//
// The verifier is injected by the host: this module only turns an
// Authorization header into a frozen principal and checks the required scope
// and tenant agreement. It never reads claims for authorization itself and
// never echoes a token in an error.

import { ClusterError, CLUSTER_ERRORS } from './errors.js';
import type { ClusterRoute, Principal, Verify } from './types.js';

export const SCOPES = Object.freeze(['read', 'admin', 'audit', 'platform'] as const);

const IMPLIED: Readonly<Record<string, readonly string[]>> = Object.freeze({
  read: Object.freeze([]),
  admin: Object.freeze(['read']),
  audit: Object.freeze([]),
  platform: Object.freeze(['read', 'admin', 'audit']),
});

const SCOPE_DESCRIPTIONS: Readonly<Record<(typeof SCOPES)[number], string>> = Object.freeze({
  read: 'read-only projections, streams, diagnostics and evaluations',
  admin: 'writes, approvals, registrations and configuration changes',
  audit: 'audit trails, denial ledgers and decision replay',
  platform: 'cross-tenant administration',
});

export interface ScopeCatalogEntry {
  readonly scope: (typeof SCOPES)[number];
  readonly description: string;
  readonly implies: readonly string[];
}

/** The cluster scope vocabulary: each scope, what it grants and what it implies. */
export const SCOPE_CATALOG: readonly ScopeCatalogEntry[] = Object.freeze(
  SCOPES.map((scope): ScopeCatalogEntry => Object.freeze({
    scope,
    description: SCOPE_DESCRIPTIONS[scope],
    implies: IMPLIED[scope]!,
  })),
);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function readHeader(headers: unknown, name: string): string | undefined {
  if (!isPlainObject(headers)) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() !== target) continue;
    if (Array.isArray(value)) return value[0];
    return typeof value === 'string' ? value : undefined;
  }
  return undefined;
}

export interface AuthenticateOptions {
  readonly verify?: Verify | undefined;
}

export async function authenticate(
  headers: unknown, { verify }: AuthenticateOptions = {},
): Promise<Principal> {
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
  let principal: unknown;
  try {
    principal = await verify(match[1]!);
  } catch {
    throw new ClusterError(CLUSTER_ERRORS.TOKEN_INVALID, 'token verification failed');
  }
  if (!isPlainObject(principal) || typeof principal.sub !== 'string' || principal.sub.length === 0) {
    throw new ClusterError(CLUSTER_ERRORS.TOKEN_INVALID, 'principal must carry a subject');
  }
  if (!Array.isArray(principal.scopes)
    || principal.scopes.some((scope: unknown) => !(SCOPES as readonly unknown[]).includes(scope))) {
    throw new ClusterError(CLUSTER_ERRORS.TOKEN_INVALID, 'principal carries an unknown scope');
  }
  const tenant = principal.tenant ?? null;
  if (tenant !== null && (typeof tenant !== 'string' || tenant.length === 0)) {
    throw new ClusterError(CLUSTER_ERRORS.TOKEN_INVALID, 'principal tenant must be a non-empty string');
  }
  return Object.freeze({
    sub: principal.sub,
    tenant,
    scopes: Object.freeze([...new Set(principal.scopes as string[])]),
  });
}

export interface AuthorizeContext {
  readonly headers: unknown;
  readonly params: Record<string, string>;
  readonly multiTenant: boolean;
}

export function authorize(principal: Principal, route: ClusterRoute, { headers, params, multiTenant }: AuthorizeContext): Principal {
  const effective = new Set(principal.scopes);
  for (const scope of principal.scopes) {
    for (const implied of IMPLIED[scope]!) effective.add(implied);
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
