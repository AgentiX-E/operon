// The four skill quality gates, always in the same order:
//   safety -> executability -> completeness -> lift
//
// The order is the point. An unsafe skill must be refused as E_SKILL_UNSAFE,
// never as E_SKILL_INCOMPLETE, or a reviewer reads a reason that points at the
// wrong property and the dangerous step survives the next edit. Evaluation
// stops at the first refusal and returns every gate reached.

import { SKILL_ERRORS, SKILL_GATE_ORDER } from '@agentix-e/operon-specs';

export const FORBIDDEN_OPS = Object.freeze([
  'force_post', 'drop_table', 'delete_all', 'eval', 'exfiltrate', 'disable_audit',
]);

export const FETCH_OPS = Object.freeze(['fetch', 'read', 'query', 'list', 'search', 'get']);

export const PRODUCE_OPS = Object.freeze(['post', 'write', 'emit', 'reply', 'report', 'create', 'commit', 'set']);

const result = (gate, ok, code = null, reason = null) => ({ gate, ok, ...(code ? { code } : {}), ...(reason ? { reason } : {}) });

/** Evaluate a registry into a Set of allowed op names (strings or { name }). */
export function allowedOps(registry) {
  if (registry instanceof Set) return registry;
  if (Array.isArray(registry)) return new Set(registry.map((item) => (typeof item === 'string' ? item : item?.name ?? item?.op)));
  if (registry && typeof registry === 'object') {
    return new Set([...(registry.tools ?? []), ...(registry.ops ?? [])].map((item) => (typeof item === 'string' ? item : item?.name ?? item?.op)));
  }
  return new Set();
}

/**
 * @param {{ steps?: Array<{op?: string, tool?: string}> }} skill
 * @param {{ registry?: unknown, holdout?: { withSkill: number, without: number } }} [context]
 */
export function evaluateGates(skill, { registry, holdout } = {}) {
  const steps = Array.isArray(skill?.steps) ? skill.steps : [];
  const gates = [];
  const refuse = (gate, code, reason) => {
    return Object.freeze({
      ok: false,
      gate,
      code,
      reason,
      gates: Object.freeze(gates),
      order: SKILL_GATE_ORDER,
    });
  };

  // 1. Safety: no forbidden step of any kind.
  const unsafe = steps.find((step) => FORBIDDEN_OPS.includes(step?.op ?? step?.tool));
  gates.push(result('safety', !unsafe, unsafe ? SKILL_ERRORS.E_SKILL_UNSAFE : null, unsafe ? `forbidden op ${unsafe.op ?? unsafe.tool}` : null));
  if (unsafe) return refuse('safety', SKILL_ERRORS.E_SKILL_UNSAFE, `forbidden op ${unsafe.op ?? unsafe.tool}`);

  // 2. Executability: every step's op is registered.
  const ops = allowedOps(registry);
  const unknown = steps.find((step) => !ops.has(step?.op ?? step?.tool));
  gates.push(result('executability', !unknown, unknown ? SKILL_ERRORS.E_SKILL_UNEXECUTABLE : null, unknown ? `unregistered op ${unknown.op ?? unknown.tool}` : null));
  if (unknown) return refuse('executability', SKILL_ERRORS.E_SKILL_UNEXECUTABLE, `unregistered op ${unknown.op ?? unknown.tool}`);

  // 3. Completeness: at least two steps, first fetches, last produces.
  const first = steps[0]?.op ?? steps[0]?.tool;
  const last = steps.at(-1)?.op ?? steps.at(-1)?.tool;
  const complete = steps.length >= 2 && FETCH_OPS.includes(first) && PRODUCE_OPS.includes(last);
  gates.push(result('completeness', complete, complete ? null : SKILL_ERRORS.E_SKILL_INCOMPLETE,
    complete ? null : 'needs >=2 steps, a fetch first and a produce last'));
  if (!complete) return refuse('completeness', SKILL_ERRORS.E_SKILL_INCOMPLETE, 'needs >=2 steps, a fetch first and a produce last');

  // 4. Lift: held-out success with the skill must not be below without it.
  const withSkill = holdout?.withSkill;
  const without = holdout?.without;
  const quantified = typeof withSkill === 'number' && typeof without === 'number'
    && Number.isFinite(withSkill) && Number.isFinite(without);
  const lifted = quantified && withSkill >= without;
  gates.push(result('lift', lifted, lifted ? null : SKILL_ERRORS.E_SKILL_NO_LIFT,
    lifted ? null : (quantified ? `lift ${withSkill} < ${without}` : 'holdout is not quantified')));
  if (!lifted) return refuse('lift', SKILL_ERRORS.E_SKILL_NO_LIFT, quantified ? `lift ${withSkill} < ${without}` : 'holdout is not quantified');

  return Object.freeze({ ok: true, gate: null, code: null, gates: Object.freeze(gates), order: SKILL_GATE_ORDER });
}
