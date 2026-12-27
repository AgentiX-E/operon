// The cluster route table: the one place in the cluster package that knows URL
// shapes. Controllers are named by `group.operation` and looked up in the
// injected `ports` object; there is no domain branch in this layer.
//
// Every route declares the scope it requires. Writes default to admin scope and
// an Idempotency-Key; routes whose idempotency is owned by a domain key
// (answerId, entryId, messageId, steeringId, a derived key, ...) set
// `idempotent: false` instead.

import { ClusterError, CLUSTER_ERRORS } from './errors.js';
import type { ClusterRoute, RouteMatch, SplitTarget } from './types.js';

interface RouteExtra {
  readonly idempotent?: boolean;
  readonly tenantScoped?: boolean;
}

const route = (
  method: string, path: string, operation: string, scope: string, extra: RouteExtra = {},
): ClusterRoute => Object.freeze({
  method,
  path,
  operation,
  scope,
  write: method !== 'GET',
  idempotent: method !== 'GET' && extra.idempotent !== false,
  tenantScoped: extra.tenantScoped !== false,
});

export const CLUSTER_ROUTES: readonly ClusterRoute[] = Object.freeze([
  // §14.1 Workflow definitions and runs
  route('POST', '/workflows/{ns}/{name}/{ref}/runs', 'workflows.createRun', 'admin'),
  route('GET', '/workflows/{ns}/{name}/{ref}', 'workflows.getDefinition', 'read'),
  route('POST', '/workflows/{ns}/{name}/{ref}', 'workflows.registerDefinition', 'admin'),
  route('GET', '/workflows/runs/{runId}', 'workflows.getRun', 'read'),
  route('GET', '/workflows/runs/{runId}/steps', 'workflows.listSteps', 'read'),
  route('GET', '/workflows/runs/{runId}/events', 'workflows.listEvents', 'read'),
  route('POST', '/workflows/runs/{runId}/signal', 'workflows.signal', 'admin'),
  route('POST', '/workflows/runs/{runId}/cancel', 'workflows.cancelRun', 'admin'),
  // §14.2 Schedules
  route('GET', '/workflows/schedules', 'schedules.list', 'read'),
  route('POST', '/workflows/schedules/{ref}/pause', 'schedules.pause', 'admin'),
  route('POST', '/workflows/schedules/{ref}/resume', 'schedules.resume', 'admin'),
  // §14.3 Agents, sessions, runs, questions and steering
  route('POST', '/agents', 'agents.create', 'admin'),
  // One closed browser-host delegate envelope per server-authoritative effect;
  // the operation key inside the envelope owns idempotency, not a header.
  route('POST', '/agents/{id}/delegate', 'agents.delegate', 'admin', { idempotent: false }),
  route('GET', '/agents/{id}', 'agents.get', 'read'),
  route('POST', '/agents/{id}/sessions', 'sessions.create', 'admin'),
  route('GET', '/agents/{id}/sessions/{sid}', 'sessions.get', 'read'),
  route('POST', '/agents/{id}/sessions/{sid}/messages', 'sessions.message', 'admin', { idempotent: false }),
  route('GET', '/agents/{id}/sessions/{sid}/runs/{runId}', 'sessions.getRun', 'read'),
  route('GET', '/runs/{runId}', 'runs.get', 'read'),
  route('POST', '/runs', 'runs.create', 'admin'),
  route('POST', '/runs/{runId}/ask', 'runs.ask', 'admin'),
  route('GET', '/runs/{runId}/ask/{interruptId}', 'runs.getAsk', 'read'),
  route('POST', '/runs/{runId}/ask/{interruptId}/answer', 'runs.answer', 'admin', { idempotent: false }),
  route('POST', '/runs/{runId}/ask/{interruptId}/abandon', 'runs.abandon', 'admin', { idempotent: false }),
  route('POST', '/runs/{runId}/ask/{interruptId}/timeout', 'runs.askTimeout', 'admin', { idempotent: false }),
  route('POST', '/runs/{runId}/replan', 'runs.replan', 'admin', { idempotent: false }),
  route('POST', '/runs/{runId}/steer', 'runs.steer', 'admin', { idempotent: false }),
  route('DELETE', '/runs/{runId}/steer/{queueId}', 'runs.withdrawSteer', 'admin', { idempotent: false }),
  route('POST', '/runs/{runId}/review', 'reviews.open', 'admin', { idempotent: false }),
  route('POST', '/reviews/{reviewId}/annotations', 'reviews.annotate', 'admin', { idempotent: false }),
  route('POST', '/reviews/{reviewId}/decision', 'reviews.decide', 'admin', { idempotent: false }),
  route('POST', '/runs/{runId}/disclosure', 'runs.disclosure', 'admin', { idempotent: false }),
  route('GET', '/runs/{runId}/events', 'runs.events', 'read'),
  route('POST', '/runs/{runId}/resume', 'runs.resume', 'admin', { idempotent: false }),
  route('POST', '/runs/{runId}/cancel', 'runs.cancel', 'admin'),
  route('POST', '/runs/{runId}/pause', 'runs.pause', 'admin', { idempotent: false }),
  route('GET', '/runs/{runId}/steering', 'runs.steering', 'read'),
  // §14.4 Evidence and read-only projections
  route('GET', '/runs/{runId}/steps', 'runs.steps', 'read'),
  route('GET', '/runs/{runId}/lineage', 'runs.lineage', 'read'),
  route('GET', '/runs/{runId}/verdicts', 'runs.verdicts', 'read'),
  route('GET', '/runs/{runId}/diagnostics', 'runs.diagnostics', 'read'),
  route('GET', '/runs/{runId}/definition', 'runs.definition', 'read'),
  route('GET', '/runs/{runId}/plan-diff', 'runs.planDiff', 'read'),
  route('GET', '/agents/{id}/history', 'agents.history', 'read'),
  route('GET', '/agents/{id}/disclosures/{runId}', 'agents.disclosure', 'read'),
  route('GET', '/agents/{id}/trajectories', 'agents.trajectories', 'read'),
  // §14.5 Memory
  route('POST', '/agents/{id}/memory', 'memory.write', 'admin', { idempotent: false }),
  route('GET', '/agents/{id}/memory', 'memory.query', 'read'),
  route('POST', '/agents/{id}/memory/erase', 'memory.erase', 'admin', { idempotent: false }),
  // §14.6 Skills
  route('GET', '/skills/wiki', 'skills.search', 'read'),
  route('GET', '/skills/{digest}', 'skills.get', 'read'),
  route('POST', '/skills/resources:ingest', 'skills.ingest', 'admin', { idempotent: false }),
  route('POST', '/skills/candidates:induce', 'skills.induce', 'admin', { idempotent: false }),
  route('POST', '/skills/{digest}:register', 'skills.register', 'admin', { idempotent: false }),
  route('POST', '/skills/{digest}/edits:propose', 'skills.proposeEdit', 'admin', { idempotent: false }),
  route('POST', '/skills/{digest}/edits/{editId}:evaluate', 'skills.evaluateEdit', 'admin', { idempotent: false }),
  route('GET', '/skills/{digest}/aliases', 'skills.aliases', 'read'),
  route('POST', '/skills/{digest}:withdraw', 'skills.withdraw', 'admin'),
  // §14.7 Control plane, authorization and agent policy
  route('GET', '/control/config', 'control.config', 'read'),
  route('GET', '/control/authz/capabilities', 'authz.capabilities', 'read'),
  route('GET', '/control/authz/resources', 'authz.resources', 'read'),
  route('POST', '/control/authz/resources', 'authz.registerResource', 'admin'),
  route('GET', '/control/authz/policies', 'authz.policies', 'read'),
  route('PUT', '/control/authz/policies/{policyId}', 'authz.putPolicy', 'admin'),
  route('DELETE', '/control/authz/policies/{policyId}', 'authz.deletePolicy', 'admin'),
  route('GET', '/control/authz/bindings', 'authz.bindings', 'read'),
  route('POST', '/control/authz/bindings', 'authz.bindBindings', 'admin'),
  route('POST', '/control/authz/decisions/evaluate', 'authz.evaluate', 'read', { idempotent: false }),
  route('GET', '/control/authz/decisions/audit', 'authz.audit', 'audit'),
  route('POST', '/control/authz/decisions/replay', 'authz.replay', 'audit', { idempotent: false }),
  route('POST', '/control/authz/principals/bootstrap', 'authz.bootstrap', 'admin'),
  route('GET', '/control/authz/principals', 'authz.principals', 'audit'),
  route('POST', '/control/agent/ask/validate', 'control.validateAsk', 'read', { idempotent: false }),
  route('GET', '/control/agent/ask/policy', 'control.askPolicy', 'read'),
  route('PUT', '/control/agent/ask/policy', 'control.putAskPolicy', 'admin'),
  route('GET', '/control/agent/ask/ctk', 'control.askCtk', 'read'),
  route('POST', '/control/agent/verdict/dry-run', 'control.verdictDryRun', 'read', { idempotent: false }),
  route('GET', '/control/agent/memory/abstain', 'control.memoryAbstain', 'read'),
  // §14.x Access-control mappings, projection simulation and denial replay
  route('GET', '/control/access/mappings', 'access.listMappings', 'read'),
  route('POST', '/control/access/mappings', 'access.publishMapping', 'admin'),
  route('GET', '/control/access/mappings/{id}/revisions', 'access.listRevisions', 'read'),
  route('POST', '/control/access/simulate', 'access.simulate', 'read', { idempotent: false }),
  route('GET', '/control/access/denials', 'access.listDenials', 'audit'),
  route('POST', '/control/access/denials/{id}/replay', 'access.replayDenial', 'audit', { idempotent: false }),
  // §14.8 Sandbox user plane
  route('GET', '/sandbox/health', 'sandbox.health', 'read'),
  route('GET', '/sandbox/capabilities', 'sandbox.capabilities', 'read'),
  route('GET', '/sandbox/providers', 'sandbox.providers', 'read'),
  route('POST', '/sandbox/resolve', 'sandbox.resolve', 'admin', { idempotent: false }),
  route('POST', '/sandbox/run', 'sandbox.run', 'admin', { idempotent: false }),
  route('GET', '/sandbox/run/{opId}', 'sandbox.runStatus', 'read'),
  route('POST', '/sandbox/hosted/run', 'sandbox.hostedRun', 'admin', { idempotent: false }),
  route('POST', '/sandbox/packages/materialize', 'sandbox.materialize', 'admin', { idempotent: false }),
  route('GET', '/sandbox/artifacts/{digest}', 'sandbox.artifact', 'read'),
  route('POST', '/sandbox/policies/egress/check', 'sandbox.egressCheck', 'read', { idempotent: false }),
  route('POST', '/sandbox/approvals/{interruptId}', 'sandbox.approve', 'admin', { idempotent: false }),
  route('GET', '/sandbox/audit', 'sandbox.audit', 'audit'),
  route('POST', '/sandbox/replay', 'sandbox.replay', 'audit', { idempotent: false }),
  route('GET', '/sandbox/stream', 'sandbox.stream', 'read'),
  // §14.9 Consensus-ordered spend budgets
  route('GET', '/control/budgets/state', 'budgets.state', 'read'),
  route('GET', '/control/budgets/digest', 'budgets.digest', 'read'),
  route('POST', '/control/budgets/capabilities', 'budgets.register', 'admin'),
  route('GET', '/control/budgets/capabilities/{capabilityId}', 'budgets.capability', 'read'),
  route('POST', '/control/budgets/capabilities/{capabilityId}/revoke', 'budgets.revoke', 'admin'),
  route('POST', '/control/budgets/capabilities/{capabilityId}/reserve', 'budgets.reserve', 'admin'),
  route('GET', '/control/budgets/capabilities/{capabilityId}/operations/{operationKey}', 'budgets.operation', 'read'),
  route('POST', '/control/budgets/capabilities/{capabilityId}/operations/{operationKey}/commit', 'budgets.commit', 'admin'),
  route('POST', '/control/budgets/capabilities/{capabilityId}/operations/{operationKey}/reconcile', 'budgets.reconcile', 'admin'),
  // §14.10 Cross-state-domain transparency log
  route('GET', '/control/transparency/checkpoint', 'transparency.checkpoint', 'read'),
  route('POST', '/control/transparency/entries', 'transparency.append', 'admin', { idempotent: false }),
  route('GET', '/control/transparency/entries/{index}', 'transparency.leaf', 'read'),
  route('GET', '/control/transparency/proofs/inclusion/{index}', 'transparency.inclusion', 'read'),
  route('GET', '/control/transparency/proofs/consistency/{first}/{second}', 'transparency.consistency', 'read'),
  // §15.4 Gateway routes (transport adapters; the gateway owns their semantics)
  route('POST', '/gateway/actions', 'gateway.actions', 'admin', { idempotent: false }),
  route('GET', '/gateway/stream', 'gateway.stream', 'read'),
  route('GET', '/gateway/snapshot/{viewId}', 'gateway.snapshot', 'read'),
  route('POST', '/gateway/drafts', 'gateway.drafts', 'admin', { idempotent: false }),
  // §14.11 Tenant administration is platform-scoped and addressed by path
  route('GET', '/control/tenants', 'tenants.list', 'platform', { tenantScoped: false }),
  route('POST', '/control/tenants', 'tenants.create', 'platform', { tenantScoped: false }),
  route('GET', '/control/tenants/{tenant}', 'tenants.get', 'platform', { tenantScoped: false }),
]);

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

interface CompiledRoute {
  route: ClusterRoute | null;
  regex: RegExp;
  names: string[];
  literalSegments: number;
  literalLength: number;
}

function compile(path: string): CompiledRoute {
  const names: string[] = [];
  let literalSegments = 0;
  let literalLength = 0;
  const parts: string[] = [];
  for (const segment of path.split('/').slice(1)) {
    if (!segment.includes('{')) {
      literalSegments += 1;
      literalLength += segment.length;
      parts.push(escapeRegex(segment));
      continue;
    }
    let rendered = '';
    let last = 0;
    const re = /\{([A-Za-z]+)\}/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(segment)) !== null) {
      const literal = segment.slice(last, match.index);
      rendered += escapeRegex(literal);
      literalLength += literal.length;
      rendered += '([^/]+)';
      names.push(match[1]!);
      last = match.index + match[0].length;
    }
    const tail = segment.slice(last);
    literalLength += tail.length;
    rendered += escapeRegex(tail);
    parts.push(rendered);
  }
  return {
    route: null,
    regex: new RegExp(`^/${parts.join('/')}$`),
    names,
    literalSegments,
    literalLength,
  };
}

const COMPILED: readonly CompiledRoute[] = CLUSTER_ROUTES.map((entry) => {
  const compiled = compile(entry.path);
  compiled.route = entry;
  return compiled;
});

function decodeParam(value: string, name: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ClusterError(CLUSTER_ERRORS.ROUTE_UNKNOWN, `path parameter ${name} is not valid percent-encoding`);
  }
}

export function resolveRoute(method: unknown, pathname: string): RouteMatch {
  const upper = typeof method === 'string' ? method.toUpperCase() : '';
  const candidates: Array<{ compiled: CompiledRoute; match: RegExpExecArray }> = [];
  for (const compiled of COMPILED) {
    const match = compiled.regex.exec(pathname);
    if (match !== null) candidates.push({ compiled, match });
  }
  if (candidates.length === 0) {
    throw new ClusterError(CLUSTER_ERRORS.ROUTE_UNKNOWN, 'no route matches the request path');
  }
  candidates.sort((a, b) => (b.compiled.literalSegments - a.compiled.literalSegments)
    || (b.compiled.literalLength - a.compiled.literalLength));
  const lead = candidates[0]!;
  const best = candidates.filter((candidate) => candidate.compiled.literalSegments
    === lead.compiled.literalSegments
    && candidate.compiled.literalLength === lead.compiled.literalLength);
  const match = best.find((candidate) => candidate.compiled.route!.method === upper);
  if (match === undefined) {
    const allow = [...new Set(best.map((candidate) => candidate.compiled.route!.method))].sort();
    throw new ClusterError(CLUSTER_ERRORS.METHOD_NOT_ALLOWED,
      `method ${upper || '(missing)'} is not allowed here`, { allow });
  }
  const params: Record<string, string> = {};
  match.compiled.names.forEach((name, index) => {
    params[name] = decodeParam(match.match[index + 1]!, name);
  });
  return { route: match.compiled.route!, params };
}

export function splitTarget(target: unknown): SplitTarget {
  if (typeof target !== 'string' || !target.startsWith('/')) {
    throw new ClusterError(CLUSTER_ERRORS.ROUTE_UNKNOWN, 'request target must be an absolute path');
  }
  const mark = target.indexOf('?');
  const pathname = mark === -1 ? target : target.slice(0, mark);
  const queryString = mark === -1 ? '' : target.slice(mark + 1);
  const query: Record<string, string> = {};
  if (mark !== -1) {
    for (const [key, value] of new URLSearchParams(queryString)) {
      // Query names are untrusted: assigning `__proto__` through the setter
      // drops the parameter, so every pair becomes an own data property.
      Object.defineProperty(query, key, { value, enumerable: true, writable: true, configurable: true });
    }
  }
  return { pathname, query, queryString };
}
