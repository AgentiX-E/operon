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

export interface HarnessCandidate {
  readonly id: string;
  /** Held-out score in hundredths (0..10000). */
  readonly score: number;
  /** Measured evaluation cost of the candidate. */
  readonly cost: number;
  readonly edits?: readonly EvolutionEdit[];
  readonly guards?: Readonly<Record<string, boolean>>;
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
  options: SelectRoundOptions = {},
): RoundVerdict {
  const edits = candidate.edits ?? [];
  return selectRound(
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
    options,
  );
}

/** What the next proposer is told: budget, stall reserve, yield and prune set. */
export function planHarnessRound(state: SearchState, options: { readonly stallRounds?: number } = {}): ProposerPlan {
  return proposerPlan(state, options);
}
