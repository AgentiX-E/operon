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
  'E_ASK_FREE_TEXT_INVALID',
]);

export const ASK_POLICIES = Object.freeze(['safe-guess-with-assumption', 'suspend-for-human']);

export const ASK_ANSWER_FIELDS = Object.freeze([
  'answerId', 'questionHash', 'optionValue', 'value', 'generation', 'actor', 'atTick', 'freeText',
]);

// AskUser v1.1: free text is a bounded stand-alone answer. `Other` is a derived
// presentation row, never stored in `options` and never part of questionHash.
export const ASK_FREE_TEXT = Object.freeze({ maxChars: 1000 });
export const OTHER_VALUE = '__other__';
export const OTHER_ROW = Object.freeze({
  kind: 'other', label: 'Other', displayLabel: 'Other', value: OTHER_VALUE, freeText: true, recommended: false,
});

export function canonicalAskJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalAskJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalAskJson(value[k])}`).join(',')}}`;
}

/** Return the closed free-text problem name, or null when the text is valid. */
export function freeTextProblem(freeText, maxChars = ASK_FREE_TEXT.maxChars) {
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new TypeError('maxChars must be a positive integer');
  }
  if (typeof freeText !== 'string') return 'not-a-string';
  if (freeText.trim().length === 0) return 'empty';
  if ([...freeText].length > maxChars) return 'too-long';
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(freeText)) return 'control-char';
  return null;
}

/** Derive the presentation rows: stored options first, exactly one derived Other last. */
export function presentationRows(envelope) {
  if (envelope === null || typeof envelope !== 'object' || !Array.isArray(envelope.options)) {
    throw new TypeError('presentationRows needs an ask envelope with an options array');
  }
  const rows = envelope.options.map((option) => {
    const row = {
      kind: 'option',
      label: option.label,
      displayLabel: option.recommended ? `${option.label} (Recommended)` : option.label,
      value: option.value,
      recommended: Boolean(option.recommended),
    };
    if (option.description !== undefined) row.description = option.description;
    if (option.header !== undefined) row.header = option.header;
    return Object.freeze(row);
  });
  rows.push(OTHER_ROW);
  return Object.freeze(rows);
}

/** Digest the derived rows with a caller-supplied canonical hash (specs owns no crypto). */
export function presentationDigest(envelope, hash) {
  if (typeof hash !== 'function') throw new TypeError('presentationDigest needs a hash function');
  return hash(presentationRows(envelope));
}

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

// ── Access control: closed Operon-domain vocabularies ────────────────────
// The generic identity/policy contract belongs to @agentix-e/db-node/auth;
// specs carries only the Operon-domain closed sets. No condition operator or
// policy grammar is defined here.

export const ACCESS_ITEM_KINDS = Object.freeze(['tool', 'skill', 'resource']);

export const ACCESS_WORKFLOW_KINDS = Object.freeze(['resource2skill', 'skillopt']);

export const ACCESS_MODES = Object.freeze(['enforce', 'observe']);

export const ACCESS_DISCLOSURE_KINDS = Object.freeze([
  'access-mapping', 'network-prod', 'network-eval', 'tool-effects', 'skill-steps', 'evaluation',
]);

export const ACCESS_DENIAL_STAGES = Object.freeze(['pre-workflow', 'selection', 'release']);

export const ACCESS_DENIAL_SCHEMA = 'operon.denial/1';

export const ACCESS_DENIAL_FIELDS = Object.freeze([
  'schema', 'recordId', 'stage', 'code', 'message', 'subject', 'actor', 'task',
  'missing', 'excluded', 'visible', 'accessDigest', 'mappingsDigest', 'trace',
  'advisory', 'writesToSelectRound', 'at',
]);

export const ACCESS_ERRORS = Object.freeze({
  INVALID: 'E_ACCESS_INVALID',
  NOT_GRANTED: 'E_ACCESS_NOT_GRANTED',
  EXPLICITLY_DENIED: 'E_ACCESS_EXPLICITLY_DENIED',
  MAPPING_INVALID: 'E_ACCESS_MAPPING_INVALID',
  MAPPING_UNKNOWN_ITEM: 'E_ACCESS_MAPPING_UNKNOWN_ITEM',
  MAPPING_NOT_AUTHORIZED: 'E_ACCESS_MAPPING_NOT_AUTHORIZED',
  MAPPING_REQUIRED: 'E_ACCESS_MAPPING_REQUIRED',
  PREPLAN_INSUFFICIENT_AUTHORITY: 'E_PREPLAN_INSUFFICIENT_AUTHORITY',
  ITEM_NOT_VISIBLE: 'E_PREPLAN_AUTHZ_ITEM_NOT_VISIBLE',
  DENIAL_CHAIN: 'E_ACCESS_DENIAL_CHAIN',
});

export const ACCESS_DISCLOSURE_ERRORS = Object.freeze({
  MISSING: 'E_DISCLOSURE_MISSING',
  ITEM_UNKNOWN: 'E_DISCLOSURE_ITEM_UNKNOWN',
  ANCHOR_INVALID: 'E_DISCLOSURE_ANCHOR_INVALID',
  QUOTE_MISSING: 'E_DISCLOSURE_QUOTE_MISSING',
  BODY_EMPTY: 'E_DISCLOSURE_BODY_EMPTY',
});
