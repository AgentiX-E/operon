// Turn tool-choice policy for model-driven tool loops.
//
// A user turn that starts with plain prose and no tool call is a silent dead
// end: in a stateful tool loop the turn was supposed to act. Forcing
// `tool_choice: 'required'` on every request of a turn cures that but never
// lets the model finish; forcing it only on the first request of each turn
// guarantees the turn starts with an action while the rest of the turn stays
// `auto` and can stop. The policy is a pure function of the policy name and
// the zero-based step index inside the turn, so any host loop can call it
// verbatim.

export const TURN_TOOL_CHOICE_POLICIES = Object.freeze(['inherit', 'first_step_required'] as const);

export type TurnToolChoicePolicy = 'inherit' | 'first_step_required';

/**
 * Return the `tool_choice` override for one request of a turn, or `null` to
 * pass the host's own choice. `stepInTurn` is zero-based.
 */
export function turnToolChoice(policy: TurnToolChoicePolicy, stepInTurn: number): 'required' | null {
  if (!TURN_TOOL_CHOICE_POLICIES.includes(policy)) {
    throw new TypeError(`turn tool-choice policy must be one of ${TURN_TOOL_CHOICE_POLICIES.join(', ')}`);
  }
  if (typeof stepInTurn !== 'number' || !Number.isInteger(stepInTurn) || stepInTurn < 0) {
    throw new TypeError('turn step index must be a non-negative integer');
  }
  return policy === 'first_step_required' && stepInTurn === 0 ? 'required' : null;
}
