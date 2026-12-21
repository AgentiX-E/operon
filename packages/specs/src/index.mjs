// @agentix-e/operon-specs -- shared contracts, closed vocabularies, pure data.
//
// This package contains no implementation, no default and no environment
// access. Every value below is part of a closed set that another package or
// the host switches on, so adding a member is a contract change rather than a
// convenience.

export const CAPABILITIES = Object.freeze(['agent', 'sandbox', 'skills', 'gateway']);

export const TASK_KINDS = Object.freeze([
  'call', 'do', 'fork', 'emit', 'for', 'listen', 'raise', 'run', 'set', 'switch', 'try', 'wait',
]);

export const RUN_STATES = Object.freeze([
  'created', 'running', 'waiting', 'suspended', 'completed', 'failed', 'cancelled',
]);

// ── StoragePort: the nine-method generic persistence port ───────────────

export const STORAGE_METHODS = Object.freeze([
  'append', 'read', 'position', 'fold', 'checkpoint', 'fence', 'mirror', 'view', 'promote',
]);

export const STORAGE_IDEMPOTENCY_SCOPES = Object.freeze(['content', 'intent']);

export const STORAGE_ERRORS = Object.freeze({
  EPOCH_FENCED: 'E_STORAGE_EPOCH_FENCED',
  POSITION_CONFLICT: 'E_STORAGE_POSITION_CONFLICT',
  IDEMPOTENCY_CONFLICT: 'E_STORAGE_IDEMPOTENCY_CONFLICT',
  NOT_FOUND: 'E_STORAGE_NOT_FOUND',
  READ_ONLY: 'E_STORAGE_READ_ONLY',
  UNSUPPORTED: 'E_STORAGE_UNSUPPORTED',
  SCHEMA: 'E_STORAGE_SCHEMA',
});

export const STORAGE_WRITE_ORDER = Object.freeze(['idempotent-fold', 'epoch-fence', 'cas']);

// ── AskUser: the twelve-field closed envelope ───────────────────────────

export const ASK_FIELDS = Object.freeze([
  'questionId', 'questionHash', 'slots', 'options', 'defaultPolicy', 'blocking',
  'timeoutTicks', 'dedupeKey', 'generation', 'irreversible', 'actorScope', 'source',
]);

export const ASK_ERRORS = Object.freeze([
  'E_ASK_UNKNOWN_FIELD', 'E_ASK_MISSING_REQUIRED', 'E_ASK_GENERATION_MISMATCH',
  'E_ASK_DUPLICATE_ANSWER', 'E_ASK_EXPIRED', 'E_ASK_CLOSED', 'E_ASK_UNAUTHORIZED_ACTOR',
]);

export const ASK_POLICIES = Object.freeze(['safe-guess-with-assumption', 'suspend-for-human']);

export const ASK_ANSWER_FIELDS = Object.freeze([
  'answerId', 'questionHash', 'optionValue', 'value', 'generation', 'actor', 'atTick',
]);

// ── Behaviour history: append-only, seven forbidden fields ───────────────

export const BEHAVIOR_FORBIDDEN_FIELDS = Object.freeze([
  'reflection', 'optimization', 'skillGeneration', 'trainingSignal',
  'promptUpdate', 'reward', 'gradient',
]);

export const BEHAVIOR_ALLOWED_FIELDS = Object.freeze([
  'runId', 'generation', 'parentLsn', 'kind', 'taskPath', 'tool',
  'args_digest', 'outcome', 'verdict', 'direction', 'fault', 'tick', 'actor', 'redacted',
]);

export const BEHAVIOR_ERRORS = Object.freeze({
  FORBIDDEN: 'E_AGENT_OPTIMIZATION_FORBIDDEN',
  FROZEN: 'E_AGENT_HISTORY_FROZEN',
  CHAIN: 'E_AGENT_HISTORY_CHAIN_BROKEN',
  ORDER: 'E_AGENT_HISTORY_ORDER',
  REDACTION: 'E_AGENT_REDACTION_INCOMPLETE',
});

// ── Skill quality gates: fixed order, each may refuse ────────────────────

export const SKILL_GATE_ORDER = Object.freeze(['safety', 'executability', 'completeness', 'lift']);

// The release ordering appends the judge-audit gate after the four quality
// gates: existing quality-gate ranks stay untouched, and a release under the
// audited policy cannot proceed without an evaluator identity and calibration.
export const JUDGE_AUDIT_GATE = 'judge-audited';

export const SKILL_RELEASE_GATE_ORDER = Object.freeze([...SKILL_GATE_ORDER, JUDGE_AUDIT_GATE]);

export const JUDGE_ERRORS = Object.freeze({
  E_JUDGE_PORT_INVALID: 'E_JUDGE_PORT_INVALID',
  E_JUDGE_BUDGET_EXHAUSTED: 'E_JUDGE_BUDGET_EXHAUSTED',
  E_JUDGE_AUDIT_FAILED: 'E_JUDGE_AUDIT_FAILED',
});

// Shared by skill review and client projections: candidate steps are lines
// of this synthetic review file, addressed by /steps/<index> pointers.
export const SKILL_REVIEW_FILE = 'skill.steps';

export const SKILL_ERRORS = Object.freeze({
  E_SKILL_UNSAFE: 'E_SKILL_UNSAFE',
  E_SKILL_UNEXECUTABLE: 'E_SKILL_UNEXECUTABLE',
  E_SKILL_INCOMPLETE: 'E_SKILL_INCOMPLETE',
  E_SKILL_NO_LIFT: 'E_SKILL_NO_LIFT',
  E_SKILL_ALIAS_CYCLE: 'E_SKILL_ALIAS_CYCLE',
  E_SKILL_ALIAS_STALE: 'E_SKILL_ALIAS_STALE',
  E_SKILL_DUPLICATE: 'E_SKILL_DUPLICATE',
  E_SKILL_NOT_FOUND: 'E_SKILL_NOT_FOUND',
  E_SKILL_REVIEW_REQUIRED: 'E_SKILL_REVIEW_REQUIRED',
});

// ── Agent verdicts and decisions ─────────────────────────────────────────

export const VERDICT_STATUSES = Object.freeze(['pass', 'fail', 'needs_human']);

export const DECISIONS = Object.freeze(['accept', 'reject', 'escalate']);

// ── AG-UI event vocabulary (folding subset) ──────────────────────────────

export const AGUI_EVENT_TYPES = Object.freeze([
  'RUN_STARTED', 'STATE_SNAPSHOT', 'STATE_DELTA', 'TEXT_MESSAGE_CONTENT',
  'CUSTOM', 'RUN_INTERRUPTED', 'RUN_FINISHED',
]);

// ── Playground client vocabulary ──────────────────────────────────────────
// Four product entries, six view kinds and the client side of AG-UI. The
// vocabulary lives here so the client, the gateway and the documents name the
// same closed sets.

export const PLAYGROUND_ENTRIES = Object.freeze(['build', 'learn', 'import', 'improve']);

export const PLAYGROUND_VIEW_KINDS = Object.freeze([
  'agent.run', 'agent.plan', 'agent.lineage', 'agent.diagnostics', 'skill.wiki', 'skill.candidate',
]);

export const AGUI_CLIENT_EVENTS = Object.freeze([
  'STATE_SNAPSHOT', 'STATE_DELTA', 'MESSAGES_SNAPSHOT', 'MESSAGES_DELTA', 'CUSTOM',
]);

export const AGUI_CUSTOM_NAMES = Object.freeze(['on_interrupt', 'on_answer']);

// ── Review protocol ──────────────────────────────────────────────────────

export const REVIEW_DECISIONS = Object.freeze(['approve', 'request-changes', 'comment']);

export const REVIEW_ERRORS = Object.freeze({
  ANCHOR_DRIFT: 'E_REVIEW_ANCHOR_DRIFT',
  STALE_DECISION: 'E_REVIEW_STALE_DECISION',
  SELF_REVIEW: 'E_REVIEW_SELF_REVIEW',
  THREAD_CLOSED: 'E_REVIEW_THREAD_CLOSED',
  UNKNOWN_THREAD: 'E_REVIEW_UNKNOWN_THREAD',
  DECISION_INVALID: 'E_REVIEW_DECISION_INVALID',
});

// Positions start at 1 in a replicated log; 0 is the empty cursor.
export const NO_POSITION = -1;
