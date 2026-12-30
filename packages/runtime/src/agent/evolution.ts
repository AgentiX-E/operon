// Harness evolution acceptance: the agent-side entry to the RRSI selector.
//
// A harness candidate is a set of edits over the nine editable surfaces with a
// measured score (in hundredths) and cost. Before any evaluation is paid for,
// the edits are screened for leaked measurement context; the screened candidate
// is then handed to `selectRound`, the single acceptance authority: budget,
// screen, guards, noise floor, cost rule and credit. The state is immutable
// and byte-replayable, so an acceptance log can be audited after the fact.

import {
  initialState, proposerPlan, screenBeforeScore, selectRound,
} from '@agentix-e/operon-specs';
import type {
  EvolutionEdit, ProposerPlan, RoundVerdict, ScreenResult, SearchState, SelectRoundOptions,
} from '@agentix-e/operon-specs';
import { safeAttributeCode } from '../observability/attributes.js';
import { ObservabilityError, isObservability } from '../observability/emit.js';
import type { Observability } from '../observability/emit.js';

export interface HarnessCandidate {
  readonly id: string;
  /** Held-out score in hundredths (0..10000). */
  readonly score: number;
  /** Measured evaluation cost of the candidate. */
  readonly cost: number;
  readonly edits?: readonly EvolutionEdit[];
  readonly guards?: Readonly<Record<string, boolean>>;
}

export interface HarnessRoundOptions extends SelectRoundOptions {
  readonly observability?: Observability | null;
}

/** A search starts with no incumbent: the first screened candidate is accepted. */
export function initialHarnessSearch(options: { readonly S_star?: number } = {}): SearchState {
  return initialState(options);
}

/** Screen candidate edits for measurement leaks before paying for a score. */
export function screenHarnessEdits(edits: readonly EvolutionEdit[]): ScreenResult {
  return screenBeforeScore(edits);
}

/**
 * Accept or reject one harness candidate through `selectRound`. The screen is
 * always attached, so a candidate that leaks measurement context is refused
 * as `leak` before its score is ever compared.
 */
export function acceptHarnessRound(
  state: SearchState,
  candidate: HarnessCandidate,
  options: HarnessRoundOptions = {},
): RoundVerdict {
  const { observability = null, ...selectOptions } = options;
  if (observability !== null && !isObservability(observability)) {
    throw new ObservabilityError('observability must be an observability facade');
  }
  const edits = candidate.edits ?? [];
  if (observability !== null) {
    const verdict = observability.veto('skill.evolution.before', {
      'operon.evolution.stage': 'select',
      'operon.evolution.candidate': safeAttributeCode(candidate.id, 'unknown'),
    });
    if (!verdict.allow) {
      const code = safeAttributeCode(verdict.code, 'E_HOOK_DENIED');
      const reason = `hook:${code}`;
      const round = selectOptions.round ?? state.round + 1;
      observability.event('skill.evolution.after', {
        'operon.evolution.stage': 'select', 'operon.outcome': 'refused', 'operon.error_code': code,
      });
      return {
        verdict: 'reject',
        reason,
        round,
        budget: 0,
        edits: edits.length,
        state: {
          ...state,
          round,
          stalled: state.stalled + 1,
          rejected: [...state.rejected, { id: candidate.id, reason, code }].slice(-50),
        },
      };
    }
  }
  const result = selectRound(
    state,
    {
      id: candidate.id,
      score: candidate.score,
      cost: candidate.cost,
      edits,
      screened: true,
      screen: screenBeforeScore(edits),
      ...(candidate.guards === undefined ? {} : { guards: candidate.guards }),
    },
    selectOptions,
  );
  if (observability !== null) {
    observability.event('skill.evolution.after', {
      'operon.evolution.stage': 'select',
      'operon.outcome': result.verdict === 'accept' ? 'ok' : 'rejected',
    });
  }
  return result;
}

/** What the next proposer is told: budget, stall reserve, yield and prune set. */
export function planHarnessRound(state: SearchState, options: { readonly stallRounds?: number } = {}): ProposerPlan {
  return proposerPlan(state, options);
}
