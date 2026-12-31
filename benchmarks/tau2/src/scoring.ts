// Deterministic scoring for the tau2-bench slice (benchmark side only).
//
// Scoring mirrors the upstream evaluators that the airline domain's reward
// basis uses, with one documented substitution:
//   - DB: the final environment digest must equal the digest produced by
//     replaying the task's golden `actions` on a fresh environment.
//   - COMMUNICATE: every `communicate_info` string must appear in some agent
//     message, case-insensitively, in a message whose commas are removed
//     (the upstream substring scorer's exact rule). Upstream now defaults to
//     an LLM semantic judge; the slice reports its scorer explicitly.
//   - ACTION: every golden action must be matched by some executed tool call
//     (`Action.compare_with_tool_call`: compare_args when present, otherwise
//     every argument the call carried).
// NL_ASSERTION and ENV_ASSERTION are not judged here: a task whose reward
// basis includes either one gets `reward: null` (unjudged) and is excluded
// from the mean.

import type {
  Tau2Action, Tau2ActionCheck, Tau2CommunicateCheck, Tau2EpisodeScore, Tau2RewardBasis,
  Tau2Task, Tau2ToolCallRecord,
} from './types.js';

export interface Tau2ScoreInput {
  readonly task: Tau2Task;
  readonly calls: readonly Tau2ToolCallRecord[];
  readonly agentMessages: readonly string[];
  readonly targetDigest: string;
  readonly finalDigest: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key)
      && deepEqual(left[key], right[key]));
  }
  return false;
}

/**
 * True when `call` satisfies `action` under the upstream rule: same tool
 * name, then subset equality over `compare_args` (all call arguments when the
 * action leaves compare_args unset; a wildcard when compare_args is empty).
 */
export function actionMatchesCall(
  action: Tau2Action,
  call: { readonly name: string; readonly arguments: Readonly<Record<string, unknown>> },
): boolean {
  if (action.name !== call.name) return false;
  const compareArgs = action.compareArgs === null ? Object.keys(call.arguments) : action.compareArgs;
  if (compareArgs.length === 0) return true;
  const callArgs: Record<string, unknown> = {};
  for (const key of Object.keys(call.arguments)) {
    if (compareArgs.includes(key)) callArgs[key] = call.arguments[key];
  }
  const actionArgs: Record<string, unknown> = {};
  for (const key of Object.keys(action.arguments)) {
    if (compareArgs.includes(key)) actionArgs[key] = action.arguments[key];
  }
  return deepEqual(callArgs, actionArgs);
}

/** Upstream substring rule for a required `communicate_info` string. */
export function communicateInfoCommunicated(info: string, messageText: string): boolean {
  return messageText.toLowerCase().replace(/,/g, '').includes(info.toLowerCase());
}

function componentReward(basis: Tau2RewardBasis, dbMatch: boolean, communicateReward: number,
  actionReward: number): number {
  if (basis === 'DB') return dbMatch ? 1 : 0;
  if (basis === 'COMMUNICATE') return communicateReward;
  return actionReward;
}

/** Score one finished episode against its task's evaluation criteria. */
export function scoreTau2Episode(input: Tau2ScoreInput): Tau2EpisodeScore {
  const actionChecks: Tau2ActionCheck[] = input.task.criteria.actions.map((action, index) => ({
    index,
    name: action.name,
    matched: input.calls.some((call) => actionMatchesCall(action, call)),
  }));
  const actionReward = actionChecks.every((check) => check.matched) ? 1 : 0;
  const communicateChecks: Tau2CommunicateCheck[] = input.task.criteria.communicateInfo.map((info) => ({
    info,
    met: input.agentMessages.some((message) => communicateInfoCommunicated(info, message)),
  }));
  const communicateReward = communicateChecks.every((check) => check.met) ? 1 : 0;
  const dbMatch = input.targetDigest === input.finalDigest;
  const unjudgedBasis = input.task.criteria.rewardBasis.filter((basis) => (
    basis === 'NL_ASSERTION' || basis === 'ENV_ASSERTION'
  ));
  let reward: number | null = null;
  if (unjudgedBasis.length === 0) {
    reward = 1;
    for (const basis of input.task.criteria.rewardBasis) {
      reward *= componentReward(basis, dbMatch, communicateReward, actionReward);
    }
  }
  return {
    actionChecks,
    actionReward,
    communicateChecks,
    communicateReward,
    dbMatch,
    unjudgedBasis,
    reward,
  };
}
