// @agentix-e/operon-bench-tau2 -- tau2-bench airline slice (benchmark side).
//
// Dual-control customer-service episodes over pinned sierra-research/tau2-bench
// airline fixtures: the policy, the task list and the flight database are
// verified against pinned digests, the 14 domain tools run in-process over a
// deep clone of the database, a user simulator plays the customer, and the
// final database state is scored against the golden-action replay together
// with the task's required communications. Nothing here is exported from a
// product package.

export {
  TAU2_ERRORS, Tau2Error, TAU2_REPORT_SCHEMA,
} from './types.js';
export type {
  Tau2Action, Tau2ActionCheck, Tau2AgentContext, Tau2AgentPort, Tau2AgentRunInput,
  Tau2AgentTurnResult, Tau2AirlineEnv, Tau2Budget, Tau2BudgetUsage, Tau2CommunicateCheck,
  Tau2Db, Tau2EpisodeRecord, Tau2EpisodeScore, Tau2EpisodeTurn, Tau2EvaluationCriteria,
  Tau2Flight, Tau2FlightDate, Tau2Message, Tau2PaymentMethod, Tau2PaymentRecord, Tau2Passenger,
  Tau2Report, Tau2Reservation, Tau2ReservationFlight, Tau2RewardBasis, Tau2RunResult,
  Tau2Summary, Tau2Task, Tau2Tool, Tau2ToolCallRecord, Tau2ToolCatalog, Tau2ToolOutcome,
  Tau2ToolSource, Tau2User, Tau2UserReply, Tau2UserSimulator,
} from './types.js';
export {
  TAU2_SOURCE, TAU2_TOOL_CATALOG_SCHEMA, TAU2_TOOL_CATALOG_SHA256, sha256Hex,
  verifyDigest, verifyTau2SourceBytes, verifyTau2ToolsFixture, parseTau2Tasks, parseTau2Db,
  parseTau2ToolCatalog, selectTau2Tasks, tau2ToolsSource,
} from './datasets.js';
export type { Tau2SelectionOptions, Tau2SourceName } from './datasets.js';
export {
  canonicalJson, tau2Digest, evaluateTau2Expression, createTau2AirlineEnv,
  replayTau2Actions, tau2InputError,
} from './env.js';
export {
  TAU2_USER_SYSTEM_PROMPT, TAU2_USER_KICKOFF, TAU2_SCRIPTED_FOLLOW_UP,
  TAU2_SCRIPTED_CLOSING, TAU2_SCRIPTED_UNSURE, TAU2_USER_REPAIR, buildTau2UserSystemPrompt,
  parseTau2UserReply, extractKnownUserId, createScriptedTau2User, createLlmTau2User,
} from './user-sim.js';
export type { LlmTau2UserOptions, Tau2UserChat, Tau2UserChatMessage } from './user-sim.js';
export {
  actionMatchesCall, communicateInfoCommunicated, scoreTau2Episode,
} from './scoring.js';
export type { Tau2ScoreInput } from './scoring.js';
export {
  budgetExhausted, isBudgetError, buildTau2AgentSystemPrompt, summarizeTau2Episodes,
  runTau2Bench,
} from './runner.js';
export type { Tau2RunOptions } from './runner.js';
