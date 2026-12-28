// The reference host policy decision point.
//
// It is a host adapter, not a product authorization engine: the gateway only
// receives `{ effect, evaluationId, actorScope, ... }` and records the id. This
// evaluator exists so an assembled host has a real decider to inject, with the
// properties the design commits to:
//
//   total       no matching policy is a reject, never "allowed";
//   orderless   the decision depends on the set of policies, not their order
//               (the policy snapshot is sorted by id and the digest covers it);
//   pure        no clock, no randomness, no I/O; equal inputs yield the same
//               decision and the same deterministic evaluationId;
//   deny wins   reject outranks permit when both match.

import { gateway as __gateway } from '@agentix-e/operon-runtime';
const { digestOf } = __gateway;
import { HOST_ERRORS, fail } from './errors.js';

export const PDP_EFFECTS = Object.freeze(['permit', 'reject'] as const);
export type PdpEffect = 'permit' | 'reject';
const RANK: Record<PdpEffect, number> = Object.freeze({ permit: 1, reject: 2 });

export interface NormalizedPolicy {
  id: string;
  effect: PdpEffect;
  subject: {
    roles: readonly string[] | null;
    notRoles: readonly string[] | null;
    types: readonly string[] | null;
  } | null;
  resource: { types: readonly string[] | null } | null;
  action: { names: readonly string[] };
}

export interface AuthorizationDecision {
  [key: string]: unknown;
  effect: PdpEffect;
  reason: string;
  policyIds: readonly string[];
  policiesDigest: string;
  evaluationId: string;
  actorScope: string;
  action: string;
}

export interface PolicyDecisionPoint {
  authorize(request: unknown): AuthorizationDecision;
  policiesDigest: string;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

function assertStringArray(value: unknown, what: string, options: { allowEmpty?: boolean } = {}): readonly string[] {
  const { allowEmpty = false } = options;
  if (!Array.isArray(value) || (value as unknown[]).some((item) => !nonEmpty(item)) || (!allowEmpty && value.length === 0)) {
    fail(HOST_ERRORS.PDP_POLICY, `${what} is an array of non-empty strings`);
  }
  return Object.freeze([...new Set(value as string[])].sort());
}

function assertKeys(object: unknown, allowed: string[], what: string): void {
  if (!isPlainObject(object)) fail(HOST_ERRORS.PDP_POLICY, `${what} is an object`);
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) fail(HOST_ERRORS.PDP_POLICY, `${what} carries unknown field ${key}`, { field: key });
  }
}

function normalizePolicy(policy: unknown, index: number): NormalizedPolicy {
  const at = `policies[${index}]`;
  assertKeys(policy, ['id', 'effect', 'subject', 'action', 'resource'], at);
  const record = policy as Record<string, unknown>;
  if (!nonEmpty(record.id)) fail(HOST_ERRORS.PDP_POLICY, `${at} needs a non-empty id`);
  if (!(PDP_EFFECTS as readonly unknown[]).includes(record.effect)) {
    fail(HOST_ERRORS.PDP_POLICY, `${at} effect is one of ${PDP_EFFECTS.join('/')}`, { effect: record.effect });
  }
  assertKeys(record.action, ['names'], `${at}.action`);
  const actionRecord = record.action as Record<string, unknown>;
  const names = assertStringArray(actionRecord.names, `${at}.action.names`);
  let subject: NormalizedPolicy['subject'] = null;
  if (record.subject !== undefined) {
    assertKeys(record.subject, ['roles', 'notRoles', 'types'], `${at}.subject`);
    const subjectRecord = record.subject as Record<string, unknown>;
    subject = {
      roles: subjectRecord.roles === undefined ? null : assertStringArray(subjectRecord.roles, `${at}.subject.roles`),
      notRoles: subjectRecord.notRoles === undefined ? null : assertStringArray(subjectRecord.notRoles, `${at}.subject.notRoles`),
      types: subjectRecord.types === undefined ? null : assertStringArray(subjectRecord.types, `${at}.subject.types`),
    };
  }
  let resource: NormalizedPolicy['resource'] = null;
  if (record.resource !== undefined) {
    assertKeys(record.resource, ['types'], `${at}.resource`);
    const resourceRecord = record.resource as Record<string, unknown>;
    resource = {
      types: resourceRecord.types === undefined ? null : assertStringArray(resourceRecord.types, `${at}.resource.types`),
    };
  }
  return Object.freeze({
    id: record.id as string,
    effect: record.effect as PdpEffect,
    subject,
    resource,
    action: Object.freeze({ names }),
  });
}

function actionMatches(names: readonly string[], action: string): boolean {
  return names.includes('*') || names.includes(action);
}

function subjectMatches(subject: NormalizedPolicy['subject'], held: { type: string; roles: string[] }): boolean {
  if (subject === null) return true;
  if (subject.types !== null && !subject.types.includes(held.type)) return false;
  if (subject.roles !== null && !subject.roles.some((role) => held.roles.includes(role))) return false;
  if (subject.notRoles !== null && subject.notRoles.some((role) => held.roles.includes(role))) return false;
  return true;
}

function resourceMatches(resource: NormalizedPolicy['resource'], target: { type: string }): boolean {
  if (resource === null) return true;
  if (resource.types !== null && !resource.types.includes(target.type)) return false;
  return true;
}

/**
 * Build a deterministic policy decision point over a frozen policy snapshot.
 * `authorize(request)` satisfies the gateway's PEP port.
 */
export function createGrantPdp(input: { policies?: unknown } = {}): PolicyDecisionPoint {
  const { policies } = input;
  if (!Array.isArray(policies)) fail(HOST_ERRORS.PDP_POLICY, 'pdp policies are an array');
  const seen = new Set<string>();
  const snapshot = (policies as unknown[]).map((policy, index) => {
    const normalized = normalizePolicy(policy, index);
    if (seen.has(normalized.id)) fail(HOST_ERRORS.PDP_POLICY, `duplicate policy id ${normalized.id}`, { id: normalized.id });
    seen.add(normalized.id);
    return normalized;
  }).sort((a, b) => (a.id < b.id ? -1 : 1));
  const policiesDigest = digestOf(snapshot);

  function authorize(request: unknown): AuthorizationDecision {
    if (!isPlainObject(request) || !isPlainObject(request.subject) || !nonEmpty(request.action)
      || !isPlainObject(request.resource) || !nonEmpty(request.resource.type)) {
      fail(HOST_ERRORS.INPUT, 'a policy request carries subject, action and a typed resource');
    }
    const record = request as Record<string, unknown>;
    const subject = record.subject as Record<string, unknown>;
    const action = record.action as string;
    const resource = record.resource as Record<string, unknown>;
    if (!nonEmpty(subject.type) || !nonEmpty(subject.id)) {
      fail(HOST_ERRORS.INPUT, 'a policy subject carries a type and an id');
    }
    const subjectType = subject.type as string;
    const subjectId = subject.id as string;
    const roles = subject.roles;
    if (roles !== undefined && (!Array.isArray(roles) || (roles as unknown[]).some((role) => !nonEmpty(role)))) {
      fail(HOST_ERRORS.INPUT, 'subject roles are non-empty strings');
    }
    if (resource.id !== undefined && resource.id !== null && typeof resource.id !== 'string') {
      fail(HOST_ERRORS.INPUT, 'a resource id is a string or null');
    }
    const context = record.context ?? {};
    if (!isPlainObject(context)) fail(HOST_ERRORS.INPUT, 'a policy context is an object');

    const held = { type: subjectType, roles: [...((roles as string[] | undefined) ?? [])] };
    const resourceType = resource.type as string;
    const matched = snapshot.filter((policy) => actionMatches(policy.action.names, action)
      && subjectMatches(policy.subject, held)
      && resourceMatches(policy.resource, { type: resourceType }));
    // Only the winning effect is read from a matched rule, so ordering equal
    // effects by id cannot change the decision; policyIds below is sorted.
    const winner = matched.length === 0 ? null : [...matched]
      .sort((a, b) => RANK[b.effect] - RANK[a.effect])[0];
    const effect: PdpEffect = winner ? winner.effect : 'reject';
    const reason = winner ? (effect === 'permit' ? 'PERMIT_POLICY' : 'DENY_POLICY') : 'NO_MATCHING_POLICY';
    const policyIds = matched.map((policy) => policy.id).sort();
    const actingFor = Array.isArray(subject.actingFor) ? [...(subject.actingFor as string[])].sort() : [];
    const evaluationId = digestOf({
      effect,
      reason,
      policyIds,
      subject: { type: subjectType, id: subjectId, roles: [...((roles as string[] | undefined) ?? [])].sort(), actingFor },
      action,
      resource: { type: resourceType, id: resource.id ?? null },
      context,
      policiesDigest,
    });
    const tenant = isPlainObject(subject.attrs) && nonEmpty(subject.attrs.tenant) ? subject.attrs.tenant : null;
    return Object.freeze({
      effect,
      reason,
      policyIds: Object.freeze(policyIds),
      policiesDigest,
      evaluationId,
      actorScope: tenant === null ? `subject:${subjectId}` : `tenant:${tenant}`,
      action,
    });
  }

  return Object.freeze({ authorize, policiesDigest });
}
