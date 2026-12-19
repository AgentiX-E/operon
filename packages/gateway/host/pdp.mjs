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

import { digestOf } from '../src/hash.mjs';
import { HOST_ERRORS, fail } from './errors.mjs';

export const PDP_EFFECTS = Object.freeze(['permit', 'reject']);
const RANK = Object.freeze({ permit: 1, reject: 2 });

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;

function assertStringArray(value, what, { allowEmpty = false } = {}) {
  if (!Array.isArray(value) || value.some((item) => !nonEmpty(item)) || (!allowEmpty && value.length === 0)) {
    fail(HOST_ERRORS.PDP_POLICY, `${what} is an array of non-empty strings`);
  }
  return Object.freeze([...new Set(value)].sort());
}

function assertKeys(object, allowed, what) {
  if (!isPlainObject(object)) fail(HOST_ERRORS.PDP_POLICY, `${what} is an object`);
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) fail(HOST_ERRORS.PDP_POLICY, `${what} carries unknown field ${key}`, { field: key });
  }
}

function normalizePolicy(policy, index) {
  const at = `policies[${index}]`;
  assertKeys(policy, ['id', 'effect', 'subject', 'action', 'resource'], at);
  if (!nonEmpty(policy.id)) fail(HOST_ERRORS.PDP_POLICY, `${at} needs a non-empty id`);
  if (!PDP_EFFECTS.includes(policy.effect)) {
    fail(HOST_ERRORS.PDP_POLICY, `${at} effect is one of ${PDP_EFFECTS.join('/')}`, { effect: policy.effect });
  }
  assertKeys(policy.action, ['names'], `${at}.action`);
  const names = assertStringArray(policy.action.names, `${at}.action.names`);
  let subject = null;
  if (policy.subject !== undefined) {
    assertKeys(policy.subject, ['roles', 'notRoles', 'types'], `${at}.subject`);
    subject = {
      roles: policy.subject.roles === undefined ? null : assertStringArray(policy.subject.roles, `${at}.subject.roles`),
      notRoles: policy.subject.notRoles === undefined ? null : assertStringArray(policy.subject.notRoles, `${at}.subject.notRoles`),
      types: policy.subject.types === undefined ? null : assertStringArray(policy.subject.types, `${at}.subject.types`),
    };
  }
  let resource = null;
  if (policy.resource !== undefined) {
    assertKeys(policy.resource, ['types'], `${at}.resource`);
    resource = {
      types: policy.resource.types === undefined ? null : assertStringArray(policy.resource.types, `${at}.resource.types`),
    };
  }
  return Object.freeze({ id: policy.id, effect: policy.effect, subject, resource, action: Object.freeze({ names }) });
}

function actionMatches(names, action) {
  return names.includes('*') || names.includes(action);
}

function subjectMatches(subject, held) {
  if (subject === null) return true;
  if (subject.types !== null && !subject.types.includes(held.type)) return false;
  if (subject.roles !== null && !subject.roles.some((role) => held.roles.includes(role))) return false;
  if (subject.notRoles !== null && subject.notRoles.some((role) => held.roles.includes(role))) return false;
  return true;
}

function resourceMatches(resource, target) {
  if (resource === null) return true;
  if (resource.types !== null && !resource.types.includes(target.type)) return false;
  return true;
}

/**
 * Build a deterministic policy decision point over a frozen policy snapshot.
 * `authorize(request)` satisfies the gateway's PEP port.
 */
export function createGrantPdp({ policies } = {}) {
  if (!Array.isArray(policies)) fail(HOST_ERRORS.PDP_POLICY, 'pdp policies are an array');
  const seen = new Set();
  const snapshot = policies.map((policy, index) => {
    const normalized = normalizePolicy(policy, index);
    if (seen.has(normalized.id)) fail(HOST_ERRORS.PDP_POLICY, `duplicate policy id ${normalized.id}`, { id: normalized.id });
    seen.add(normalized.id);
    return normalized;
  }).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const policiesDigest = digestOf(snapshot);

  function authorize(request) {
    if (!isPlainObject(request) || !isPlainObject(request.subject) || !nonEmpty(request.action)
      || !isPlainObject(request.resource) || !nonEmpty(request.resource.type)) {
      fail(HOST_ERRORS.INPUT, 'a policy request carries subject, action and a typed resource');
    }
    const { subject, action, resource } = request;
    if (!nonEmpty(subject.type) || !nonEmpty(subject.id)) {
      fail(HOST_ERRORS.INPUT, 'a policy subject carries a type and an id');
    }
    if (subject.roles !== undefined && (!Array.isArray(subject.roles) || subject.roles.some((role) => !nonEmpty(role)))) {
      fail(HOST_ERRORS.INPUT, 'subject roles are non-empty strings');
    }
    if (resource.id !== undefined && resource.id !== null && typeof resource.id !== 'string') {
      fail(HOST_ERRORS.INPUT, 'a resource id is a string or null');
    }
    const context = request.context ?? {};
    if (!isPlainObject(context)) fail(HOST_ERRORS.INPUT, 'a policy context is an object');

    const held = { type: subject.type, roles: [...(subject.roles ?? [])] };
    const matched = snapshot.filter((policy) => actionMatches(policy.action.names, action)
      && subjectMatches(policy.subject, held)
      && resourceMatches(policy.resource, resource));
    const winner = matched.length === 0 ? null : [...matched]
      .sort((a, b) => RANK[b.effect] - RANK[a.effect] || (a.id < b.id ? -1 : 1))[0];
    const effect = winner ? winner.effect : 'reject';
    const reason = winner ? (effect === 'permit' ? 'PERMIT_POLICY' : 'DENY_POLICY') : 'NO_MATCHING_POLICY';
    const policyIds = matched.map((policy) => policy.id).sort();
    const actingFor = Array.isArray(subject.actingFor) ? [...subject.actingFor].sort() : [];
    const evaluationId = digestOf({
      effect,
      reason,
      policyIds,
      subject: { type: subject.type, id: subject.id, roles: [...(subject.roles ?? [])].sort(), actingFor },
      action,
      resource: { type: resource.type, id: resource.id ?? null },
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
      actorScope: tenant === null ? `subject:${subject.id}` : `tenant:${tenant}`,
      action,
    });
  }

  return Object.freeze({ authorize, policiesDigest });
}
