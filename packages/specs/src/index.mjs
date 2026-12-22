// @agentix-e/operon-specs -- shared contracts, closed vocabularies and pure
// deterministic helpers.
//
// This package imports nothing and reads no environment: closed sets that
// another package or the host switches on, plus pure validation and access
// adapter functions whose external effects (hashing) are injected by callers.
// Adding a member is a contract change rather than a convenience.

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

// ── Access adapter: pure projection, pre-plan gate and denial ledger ─────
// The generic identity and policy contract belongs to @agentix-e/db-node/auth
// on the host side; these pure functions own only the Operon-domain adapter:
// catalog and mapping validation, deterministic visibility projection, the
// visible-only prompt, requirement checks, the pre-plan gate and a closed
// hash-chained denial ledger. No I/O, no clock, no randomness; digests use a
// caller-supplied hash over canonical JSON because specs imports nothing.

export class AccessError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'AccessError';
    this.code = code;
    this.details = details;
  }
}

const fail = (code, message, details) => { throw new AccessError(code, message, details); };
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value) => typeof value === 'string' && value.length > 0;

/**
 * Digest canonical JSON with a caller-supplied hash function. `specs` stays
 * zero-import, so the caller injects hashing (for example SHA-256 through
 * `node:crypto`); it receives the canonical JSON text and returns a digest.
 */
export function digestOf(value, hash) {
  if (typeof hash !== 'function') throw new TypeError('digestOf needs a hash function');
  return hash(canonicalAskJson(value));
}

function requireHash(hash) {
  if (typeof hash !== 'function') fail(ACCESS_ERRORS.INVALID, 'a canonical hash function is required');
  return hash;
}

function cloneJson(value) {
  return JSON.parse(canonicalAskJson(value));
}

function assertKeys(object, allowed, what, code) {
  if (!isPlainObject(object)) fail(code, `${what} must be an object`);
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) fail(code, `${what} carries unknown field ${key}`, { field: key });
  }
}

function requireKeys(object, fields, what, code) {
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(object, field)) {
      fail(code, `${what} is missing field ${field}`, { field });
    }
  }
}

function assertStringArray(value, what, { code }) {
  if (!Array.isArray(value) || value.some((item) => !nonEmpty(item))) {
    fail(code, `${what} must be an array of non-empty strings`);
  }
  return Object.freeze([...new Set(value)].sort());
}

function normalizeSubject(subject) {
  assertKeys(subject, ['type', 'id', 'roles', 'attributes', 'tenant'], 'subject', ACCESS_ERRORS.INVALID);
  if (!nonEmpty(subject.type) || !nonEmpty(subject.id)) {
    fail(ACCESS_ERRORS.INVALID, 'subject needs a non-empty type and id');
  }
  const roles = subject.roles === undefined
    ? Object.freeze([])
    : assertStringArray(subject.roles, 'subject.roles', { code: ACCESS_ERRORS.INVALID });
  if (subject.attributes !== undefined && !isPlainObject(subject.attributes)) {
    fail(ACCESS_ERRORS.INVALID, 'subject.attributes must be an object');
  }
  const attributes = Object.freeze(cloneJson(subject.attributes ?? {}));
  const out = { type: subject.type, id: subject.id, roles, attributes };
  if (subject.tenant !== undefined) {
    if (!nonEmpty(subject.tenant)) fail(ACCESS_ERRORS.INVALID, 'subject.tenant must be a non-empty string');
    out.tenant = subject.tenant;
  }
  return Object.freeze(out);
}

function normalizeCatalog(catalog, hash) {
  if (!Array.isArray(catalog)) fail(ACCESS_ERRORS.INVALID, 'catalog must be an array');
  const seen = new Set();
  const items = catalog.map((item, index) => {
    const at = `catalog[${index}]`;
    assertKeys(item, ['id', 'kind', 'description', 'effects'], at, ACCESS_ERRORS.INVALID);
    if (!nonEmpty(item.id)) fail(ACCESS_ERRORS.INVALID, `${at} needs a non-empty id`);
    if (!ACCESS_ITEM_KINDS.includes(item.kind)) {
      fail(ACCESS_ERRORS.INVALID, `${at}.kind is one of ${ACCESS_ITEM_KINDS.join('/')}`, { kind: item.kind });
    }
    const key = `${item.kind}:${item.id}`;
    if (seen.has(key)) fail(ACCESS_ERRORS.INVALID, `duplicate catalog item ${key}`, { item: key });
    seen.add(key);
    const out = { id: item.id, kind: item.kind };
    if (item.description !== undefined) {
      if (typeof item.description !== 'string') fail(ACCESS_ERRORS.INVALID, `${at}.description must be a string`);
      out.description = item.description;
    }
    if (item.effects !== undefined) {
      out.effects = assertStringArray(item.effects, `${at}.effects`, { code: ACCESS_ERRORS.INVALID });
    }
    return Object.freeze(out);
  }).sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
  return Object.freeze({ items: Object.freeze(items), digest: digestOf(items, hash) });
}

export const ACCESS_MAPPING_REVISION_FIELDS = Object.freeze([
  'id', 'revision', 'mappingsDigest', 'policiesDigest', 'assignmentsDigest',
]);

/**
 * Validate a closed mapping revision header. This is the immutable identity a
 * host publishes for an access mapping; `projectAccess` uses the same shape.
 */
export function normalizeAccessMappingRevision(mappings) {
  const fields = ACCESS_MAPPING_REVISION_FIELDS;
  assertKeys(mappings, fields, 'mappings', ACCESS_ERRORS.MAPPING_INVALID);
  requireKeys(mappings, fields, 'mappings', ACCESS_ERRORS.MAPPING_INVALID);
  if (!nonEmpty(mappings.id)) fail(ACCESS_ERRORS.MAPPING_INVALID, 'mappings.id must be a non-empty string');
  if (!Number.isInteger(mappings.revision) || mappings.revision < 1) {
    fail(ACCESS_ERRORS.MAPPING_INVALID, 'mappings.revision must be a positive integer');
  }
  for (const field of ['mappingsDigest', 'policiesDigest', 'assignmentsDigest']) {
    if (!nonEmpty(mappings[field])) fail(ACCESS_ERRORS.MAPPING_INVALID, `mappings.${field} must be a non-empty string`);
  }
  return Object.freeze({
    id: mappings.id,
    revision: mappings.revision,
    mappingsDigest: mappings.mappingsDigest,
    policiesDigest: mappings.policiesDigest,
    assignmentsDigest: mappings.assignmentsDigest,
  });
}

function normalizeMappings(mappings) {
  return normalizeAccessMappingRevision(mappings);
}

function normalizeContext(context) {
  if (context === undefined) return Object.freeze({});
  if (!isPlainObject(context)) fail(ACCESS_ERRORS.INVALID, 'context must be an object');
  return Object.freeze(cloneJson(context));
}

function normalizeVerdict(raw, itemKey) {
  let effect;
  let policyIds;
  if (typeof raw === 'string') {
    effect = raw;
    policyIds = [];
  } else {
    assertKeys(raw, ['effect', 'policyId', 'policyIds'], `decision for ${itemKey}`, ACCESS_ERRORS.MAPPING_INVALID);
    requireKeys(raw, ['effect'], `decision for ${itemKey}`, ACCESS_ERRORS.MAPPING_INVALID);
    effect = raw.effect;
    const collected = [];
    if (raw.policyId !== undefined) {
      if (!nonEmpty(raw.policyId)) fail(ACCESS_ERRORS.MAPPING_INVALID, 'decision.policyId must be a non-empty string');
      collected.push(raw.policyId);
    }
    if (raw.policyIds !== undefined) {
      collected.push(...assertStringArray(raw.policyIds, 'decision.policyIds', { code: ACCESS_ERRORS.MAPPING_INVALID }));
    }
    policyIds = [...new Set(collected)].sort();
  }
  if (!['permit', 'deny', 'indeterminate'].includes(effect)) {
    fail(ACCESS_ERRORS.MAPPING_INVALID, `decision effect must be permit/deny/indeterminate, got ${String(effect)}`);
  }
  return Object.freeze({ effect, policyIds: Object.freeze(policyIds) });
}

function normalizeRequires(requires) {
  assertKeys(requires, ['tools', 'skills', 'resources'], 'requires', ACCESS_ERRORS.INVALID);
  const out = {};
  for (const key of ['tools', 'skills', 'resources']) {
    out[key] = requires[key] === undefined
      ? Object.freeze([])
      : assertStringArray(requires[key], `requires.${key}`, { code: ACCESS_ERRORS.INVALID });
  }
  return Object.freeze(out);
}

function normalizeActor(actor) {
  assertKeys(actor, ['kind', 'id', 'owner'], 'actor', ACCESS_ERRORS.INVALID);
  if (!nonEmpty(actor.kind) || !nonEmpty(actor.id)) fail(ACCESS_ERRORS.INVALID, 'actor needs a non-empty kind and id');
  if (actor.owner !== undefined && !nonEmpty(actor.owner)) {
    fail(ACCESS_ERRORS.INVALID, 'actor.owner must be a non-empty string');
  }
  const out = { kind: actor.kind, id: actor.id };
  if (actor.owner !== undefined) out.owner = actor.owner;
  return Object.freeze(out);
}

function normalizeTask(task) {
  assertKeys(task, ['id', 'kind', 'goal', 'requires'], 'task', ACCESS_ERRORS.INVALID);
  if (!nonEmpty(task.id) || !nonEmpty(task.kind)) fail(ACCESS_ERRORS.INVALID, 'task needs a non-empty id and kind');
  if (task.goal !== undefined && typeof task.goal !== 'string') {
    fail(ACCESS_ERRORS.INVALID, 'task.goal must be a string');
  }
  if (task.requires === undefined) fail(ACCESS_ERRORS.INVALID, 'task.requires is required');
  const out = { id: task.id, kind: task.kind, requires: normalizeRequires(task.requires) };
  if (task.goal !== undefined) out.goal = task.goal;
  return Object.freeze(out);
}

function normalizeMissing(missing) {
  assertKeys(missing, ['tools', 'skills', 'resources'], 'missing', ACCESS_ERRORS.INVALID);
  const out = {};
  for (const key of ['tools', 'skills', 'resources']) {
    const entries = missing[key];
    if (!Array.isArray(entries)) fail(ACCESS_ERRORS.INVALID, `missing.${key} must be an array`);
    out[key] = Object.freeze(entries.map((entry, index) => {
      const at = `missing.${key}[${index}]`;
      assertKeys(entry, ['id', 'code'], at, ACCESS_ERRORS.INVALID);
      if (!nonEmpty(entry.id) || !nonEmpty(entry.code)) fail(ACCESS_ERRORS.INVALID, `${at} needs id and code`);
      return Object.freeze({ id: entry.id, code: entry.code });
    }).sort((a, b) => a.id.localeCompare(b.id)));
  }
  return Object.freeze(out);
}

function normalizeExcluded(excluded) {
  if (!Array.isArray(excluded)) fail(ACCESS_ERRORS.INVALID, 'excluded must be an array');
  return Object.freeze(excluded.map((entry, index) => {
    const at = `excluded[${index}]`;
    assertKeys(entry, ['type', 'id', 'code', 'policyIds'], at, ACCESS_ERRORS.INVALID);
    if (!ACCESS_ITEM_KINDS.includes(entry.type)) fail(ACCESS_ERRORS.INVALID, `${at}.type is not an item kind`);
    if (!nonEmpty(entry.id) || !nonEmpty(entry.code)) fail(ACCESS_ERRORS.INVALID, `${at} needs id and code`);
    const policyIds = assertStringArray(entry.policyIds, `${at}.policyIds`, { code: ACCESS_ERRORS.INVALID });
    return Object.freeze({ type: entry.type, id: entry.id, code: entry.code, policyIds });
  }).sort((a, b) => `${a.type}:${a.id}`.localeCompare(`${b.type}:${b.id}`)));
}

function normalizeVisibleCounts(visible) {
  assertKeys(visible, ['tools', 'skills', 'resources'], 'visible', ACCESS_ERRORS.INVALID);
  const out = {};
  for (const key of ['tools', 'skills', 'resources']) {
    if (!Number.isInteger(visible[key]) || visible[key] < 0) {
      fail(ACCESS_ERRORS.INVALID, `visible.${key} must be a non-negative integer`);
    }
    out[key] = visible[key];
  }
  return Object.freeze(out);
}

function normalizeTrace(trace) {
  if (trace === null || trace === undefined) return null;
  if (!isPlainObject(trace)) fail(ACCESS_ERRORS.INVALID, 'trace must be an object or null');
  return Object.freeze(cloneJson(trace));
}

function excludedCause(view, type, id) {
  const hit = view.excluded.find((entry) => entry.type === type && entry.id === id);
  return hit ? hit.code : ACCESS_ERRORS.NOT_GRANTED;
}

/**
 * Project the visible catalog for one subject through an injected decision
 * port. The port receives `{subject, action, resource, context}` and returns
 * either an effect string or `{effect, policyId?, policyIds?}`.
 */
export function projectAccess(input, hash) {
  assertKeys(input, ['subject', 'catalog', 'mappings', 'decide', 'context'], 'projectAccess input', ACCESS_ERRORS.INVALID);
  requireKeys(input, ['subject', 'catalog', 'mappings', 'decide'], 'projectAccess input', ACCESS_ERRORS.INVALID);
  if (typeof input.decide !== 'function') fail(ACCESS_ERRORS.INVALID, 'decide must be a function');
  requireHash(hash);
  const subject = normalizeSubject(input.subject);
  const catalog = normalizeCatalog(input.catalog, hash);
  const mappings = normalizeMappings(input.mappings);
  const context = normalizeContext(input.context);
  const subjectDigest = digestOf(subject, hash);
  const visible = { tools: [], skills: [], resources: [] };
  const visibleItems = [];
  const excluded = [];
  for (const item of catalog.items) {
    const request = Object.freeze({
      subject,
      action: `${item.kind}:${item.id}:invoke`,
      resource: Object.freeze({
        type: `operon.${item.kind}`,
        id: item.id,
        attributes: Object.freeze(item.effects === undefined ? {} : { effects: item.effects }),
      }),
      context,
    });
    const verdict = normalizeVerdict(input.decide(request), `${item.kind}:${item.id}`);
    if (verdict.effect === 'permit') {
      visible[`${item.kind}s`].push(item.id);
      visibleItems.push(item);
    } else {
      const code = verdict.effect === 'deny' && verdict.policyIds.length > 0
        ? ACCESS_ERRORS.EXPLICITLY_DENIED
        : ACCESS_ERRORS.NOT_GRANTED;
      excluded.push(Object.freeze({ type: item.kind, id: item.id, code, policyIds: verdict.policyIds }));
    }
  }
  const frozenVisible = Object.freeze({
    tools: Object.freeze(visible.tools.sort()),
    skills: Object.freeze(visible.skills.sort()),
    resources: Object.freeze(visible.resources.sort()),
  });
  const excludedFrozen = normalizeExcluded(excluded);
  const accessDigest = digestOf({
    subjectDigest,
    mappings: {
      id: mappings.id,
      revision: mappings.revision,
      mappingsDigest: mappings.mappingsDigest,
      policiesDigest: mappings.policiesDigest,
      assignmentsDigest: mappings.assignmentsDigest,
    },
    catalogDigest: catalog.digest,
    visible: frozenVisible,
    excluded: excludedFrozen,
  }, hash);
  return Object.freeze({
    subjectDigest,
    mappingsDigest: mappings.mappingsDigest,
    catalogDigest: catalog.digest,
    accessDigest,
    visible: frozenVisible,
    visibleItems: Object.freeze(visibleItems),
    excluded: excludedFrozen,
  });
}

/** Check whether an item reference is in the visible projection. */
export function selectItem(view, ref) {
  if (!isPlainObject(view)) fail(ACCESS_ERRORS.INVALID, 'selectItem needs a projection view');
  assertKeys(ref, ['kind', 'id'], 'item reference', ACCESS_ERRORS.INVALID);
  if (!ACCESS_ITEM_KINDS.includes(ref.kind) || !nonEmpty(ref.id)) {
    fail(ACCESS_ERRORS.INVALID, 'item reference needs a valid kind and a non-empty id');
  }
  const item = view.visibleItems.find((entry) => entry.kind === ref.kind && entry.id === ref.id);
  if (item) return Object.freeze({ ok: true, item });
  return Object.freeze({
    ok: false,
    code: ACCESS_ERRORS.ITEM_NOT_VISIBLE,
    cause: excludedCause(view, ref.kind, ref.id),
    kind: ref.kind,
    id: ref.id,
  });
}

/** Serialize only the visible items plus the closed refusal instruction. */
export function visiblePrompt(view, options = {}) {
  if (!isPlainObject(view)) fail(ACCESS_ERRORS.INVALID, 'visiblePrompt needs a projection view');
  assertKeys(options, ['refusalInstruction'], 'visiblePrompt options', ACCESS_ERRORS.INVALID);
  if (options.refusalInstruction !== undefined && typeof options.refusalInstruction !== 'boolean') {
    fail(ACCESS_ERRORS.INVALID, 'options.refusalInstruction must be a boolean');
  }
  const lines = ['You may only use the tools, skills and resources listed below.'];
  for (const item of view.visibleItems) {
    let line = `- ${item.kind}:${item.id}`;
    if (item.description !== undefined) line += ` — ${JSON.stringify(item.description)}`;
    if (item.effects !== undefined) line += ` effects=${item.effects.join(',')}`;
    lines.push(line);
  }
  if (options.refusalInstruction !== false) {
    lines.push('An item not listed here is not available to you; do not name it, call it, or assume it exists. '
      + 'If the listed items cannot complete the task, refuse explicitly with code '
      + `${ACCESS_ERRORS.PREPLAN_INSUFFICIENT_AUTHORITY} and name the missing capability instead of attempting a workaround.`);
  }
  return lines.join('\n');
}

/** Compare declared requirements against the visible projection. */
export function checkRequirements(view, requires) {
  if (!isPlainObject(view)) fail(ACCESS_ERRORS.INVALID, 'checkRequirements needs a projection view');
  const normalized = normalizeRequires(requires);
  const missing = { tools: [], skills: [], resources: [] };
  for (const key of ['tools', 'skills', 'resources']) {
    const type = key.slice(0, -1);
    for (const id of normalized[key]) {
      if (!view.visible[key].includes(id)) {
        missing[key].push(Object.freeze({ id, code: excludedCause(view, type, id) }));
      }
    }
  }
  const missingFrozen = Object.freeze({
    tools: Object.freeze(missing.tools),
    skills: Object.freeze(missing.skills),
    resources: Object.freeze(missing.resources),
  });
  const ok = missingFrozen.tools.length === 0 && missingFrozen.skills.length === 0 && missingFrozen.resources.length === 0;
  return Object.freeze({ ok, missing: missingFrozen });
}

/** Build and hash one closed denial record. */
export function buildDenialRecord(input, hash) {
  requireHash(hash);
  const baseFields = ACCESS_DENIAL_FIELDS.filter((field) => field !== 'recordId');
  assertKeys(input, baseFields, 'denial record', ACCESS_ERRORS.INVALID);
  requireKeys(input, baseFields, 'denial record', ACCESS_ERRORS.INVALID);
  if (input.schema !== ACCESS_DENIAL_SCHEMA) {
    fail(ACCESS_ERRORS.INVALID, `denial record schema must be ${ACCESS_DENIAL_SCHEMA}`);
  }
  if (!ACCESS_DENIAL_STAGES.includes(input.stage)) fail(ACCESS_ERRORS.INVALID, 'denial record stage is not closed');
  if (!nonEmpty(input.code) || !nonEmpty(input.message)) {
    fail(ACCESS_ERRORS.INVALID, 'denial record needs a non-empty code and message');
  }
  const subject = normalizeSubject(input.subject);
  const actor = normalizeActor(input.actor);
  const task = normalizeTask(input.task);
  const missing = normalizeMissing(input.missing);
  const excluded = normalizeExcluded(input.excluded);
  const visible = normalizeVisibleCounts(input.visible);
  if (!nonEmpty(input.accessDigest) || !nonEmpty(input.mappingsDigest)) {
    fail(ACCESS_ERRORS.INVALID, 'denial record needs accessDigest and mappingsDigest');
  }
  const trace = normalizeTrace(input.trace);
  if (input.advisory !== true || input.writesToSelectRound !== false) {
    fail(ACCESS_ERRORS.INVALID, 'denial record must be advisory and never write to the select round');
  }
  if (!Number.isInteger(input.at) || input.at < 0) fail(ACCESS_ERRORS.INVALID, 'denial record at must be a non-negative integer');
  const base = {
    schema: input.schema,
    stage: input.stage,
    code: input.code,
    message: input.message,
    subject,
    actor,
    task,
    missing,
    excluded,
    visible,
    accessDigest: input.accessDigest,
    mappingsDigest: input.mappingsDigest,
    trace,
    advisory: true,
    writesToSelectRound: false,
    at: input.at,
  };
  const recordId = digestOf(base, hash);
  return Object.freeze({
    schema: base.schema,
    recordId,
    stage: base.stage,
    code: base.code,
    message: base.message,
    subject: base.subject,
    actor: base.actor,
    task: base.task,
    missing: base.missing,
    excluded: base.excluded,
    visible: base.visible,
    accessDigest: base.accessDigest,
    mappingsDigest: base.mappingsDigest,
    trace: base.trace,
    advisory: base.advisory,
    writesToSelectRound: base.writesToSelectRound,
    at: base.at,
  });
}

/** Rebuild and verify an existing record, rejecting a forged recordId. */
function rebuildRecord(record, hash) {
  assertKeys(record, [...ACCESS_DENIAL_FIELDS], 'denial record', ACCESS_ERRORS.INVALID);
  if (!nonEmpty(record.recordId)) fail(ACCESS_ERRORS.INVALID, 'denial record needs a recordId');
  const base = {};
  for (const field of ACCESS_DENIAL_FIELDS) {
    if (field !== 'recordId') base[field] = record[field];
  }
  const rebuilt = buildDenialRecord(base, hash);
  if (rebuilt.recordId !== record.recordId) {
    fail(ACCESS_ERRORS.DENIAL_CHAIN, 'denial recordId does not match its content', { recordId: record.recordId });
  }
  return rebuilt;
}

/** Pre-workflow deterministic gate: refuse without constructing a workflow. */
export function preplanAccess(input, hash) {
  requireHash(hash);
  const fields = ['subject', 'catalog', 'mappings', 'decide', 'context', 'requires', 'task', 'actor', 'trace', 'at'];
  assertKeys(input, fields, 'preplanAccess input', ACCESS_ERRORS.INVALID);
  requireKeys(input, ['subject', 'catalog', 'mappings', 'decide', 'requires', 'task', 'actor', 'at'], 'preplanAccess input', ACCESS_ERRORS.INVALID);
  const view = projectAccess({
    subject: input.subject,
    catalog: input.catalog,
    mappings: input.mappings,
    decide: input.decide,
    context: input.context,
  }, hash);
  const verdict = checkRequirements(view, input.requires);
  const task = normalizeTask(input.task);
  if (verdict.ok) {
    return Object.freeze({ admitted: true, workflowGenerated: true, view, prompt: visiblePrompt(view) });
  }
  const actor = normalizeActor(input.actor);
  const missingNames = [
    ...verdict.missing.tools.map((entry) => `tool:${entry.id}`),
    ...verdict.missing.skills.map((entry) => `skill:${entry.id}`),
    ...verdict.missing.resources.map((entry) => `resource:${entry.id}`),
  ];
  const message = `insufficient authority for ${task.kind} task ${task.id}: not granted ${missingNames.join(', ')}; no workflow was generated`;
  const denial = buildDenialRecord({
    schema: ACCESS_DENIAL_SCHEMA,
    stage: 'pre-workflow',
    code: ACCESS_ERRORS.PREPLAN_INSUFFICIENT_AUTHORITY,
    message,
    subject: input.subject,
    actor,
    task,
    missing: verdict.missing,
    excluded: view.excluded,
    visible: {
      tools: view.visible.tools.length,
      skills: view.visible.skills.length,
      resources: view.visible.resources.length,
    },
    accessDigest: view.accessDigest,
    mappingsDigest: view.mappingsDigest,
    trace: input.trace ?? null,
    advisory: true,
    writesToSelectRound: false,
    at: input.at,
  }, hash);
  return Object.freeze({
    admitted: false,
    workflowGenerated: false,
    code: ACCESS_ERRORS.PREPLAN_INSUFFICIENT_AUTHORITY,
    missing: verdict.missing,
    denial,
  });
}

/** Verify a denial hash chain; returns the first bad sequence number on failure. */
export function verifyDenialChain(entries, hash) {
  requireHash(hash);
  if (!Array.isArray(entries)) fail(ACCESS_ERRORS.INVALID, 'denial chain must be an array');
  let prevDigest = null;
  for (let index = 0; index < entries.length; index += 1) {
    const expected = index + 1;
    const entry = entries[index];
    if (!isPlainObject(entry) || entry.seq !== expected || entry.prev !== prevDigest) {
      return Object.freeze({ ok: false, seq: expected, code: ACCESS_ERRORS.DENIAL_CHAIN });
    }
    let record;
    try {
      record = rebuildRecord(entry.record, hash);
    } catch {
      return Object.freeze({ ok: false, seq: expected, code: ACCESS_ERRORS.DENIAL_CHAIN });
    }
    const digest = digestOf({ seq: entry.seq, prev: entry.prev, record }, hash);
    if (entry.digest !== digest) {
      return Object.freeze({ ok: false, seq: expected, code: ACCESS_ERRORS.DENIAL_CHAIN });
    }
    prevDigest = entry.digest;
  }
  return Object.freeze({ ok: true, length: entries.length });
}

/** Append-only denial ledger with deterministic ids and an idempotent append. */
export class DenialLedger {
  #entries = [];

  #byId = new Map();

  #hash;

  constructor(hash) {
    this.#hash = requireHash(hash);
  }

  append(record) {
    const normalized = rebuildRecord(record, this.#hash);
    const existing = this.#byId.get(normalized.recordId);
    if (existing !== undefined) {
      return Object.freeze({ ok: true, duplicate: true, seq: existing.seq, digest: existing.digest });
    }
    const seq = this.#entries.length + 1;
    const prev = seq === 1 ? null : this.#entries[this.#entries.length - 1].digest;
    const digest = digestOf({ seq, prev, record: normalized }, this.#hash);
    const entry = Object.freeze({ seq, prev, record: normalized, digest });
    this.#entries.push(entry);
    this.#byId.set(normalized.recordId, entry);
    return Object.freeze({ ok: true, duplicate: false, seq, digest });
  }

  entries() {
    return Object.freeze([...this.#entries]);
  }

  head() {
    return this.#entries.length === 0 ? null : this.#entries[this.#entries.length - 1];
  }

  verify() {
    return verifyDenialChain(this.#entries, this.#hash);
  }
}

// ── Denial feedback: trace span, SkillOpt and SkillLens projections ──────
// A denial record is a first-class refusal fact. These pure projections turn
// verified records into an advisory `guardrail.check` span and deterministic
// signals for SkillOpt and SkillLens. None of them enforces or mutates:
// `advisory: true` and `writesToSelectRound: false` travel with every result.

export const DENIAL_SPAN = Object.freeze({
  name: 'access.check',
  verb: 'guardrail.check',
  status: 'denied',
});

export const SKILL_OPT_SIGNAL = Object.freeze({
  reasons: Object.freeze(['FAILURE_RATE', 'TOOL_SURFACE_CHANGED']),
  hint: 'grant-change-or-rewrite',
});

export const SKILL_LENS_VERDICT = Object.freeze({
  veto: 'veto',
  admit: 'admit',
  authorityGap: 'AUTHORITY_GAP',
});

export const DENIAL_FEEDBACK_DEFAULTS = Object.freeze({
  minSamples: 20,
  cooldownMs: 60 * 60 * 1000,
});

function verifiedDenials(denials, hash) {
  if (!Array.isArray(denials)) fail(ACCESS_ERRORS.INVALID, 'denials must be an array');
  return denials.map((entry) => rebuildRecord(entry, hash));
}

function missingIds(records, kind) {
  const ids = new Set();
  for (const record of records) {
    for (const entry of record.missing[`${kind}s`]) ids.add(entry.id);
  }
  return Object.freeze([...ids].sort());
}

function spanTraceText(trace, field) {
  return typeof trace[field] === 'string' && trace[field].length > 0 ? trace[field] : null;
}

function spanTraceInteger(trace, field) {
  return Number.isInteger(trace[field]) ? trace[field] : null;
}

/**
 * Project one verified denial record to a §57-shaped advisory span with
 * `verb: 'guardrail.check'`, `status: 'denied'`, `errorType = record.code`,
 * `authoritative: false` and links naming every missing item. The record's
 * `recordId` and access digest are carried as `operon.*` attributes.
 */
export function denialSpan(record, hash) {
  requireHash(hash);
  const rebuilt = rebuildRecord(record, hash);
  const links = [];
  for (const kind of ['tool', 'skill', 'resource']) {
    for (const entry of rebuilt.missing[`${kind}s`]) {
      links.push(Object.freeze({ kind, id: entry.id, code: entry.code }));
    }
  }
  const trace = isPlainObject(rebuilt.trace) ? rebuilt.trace : {};
  return Object.freeze({
    traceId: spanTraceText(trace, 'traceId'),
    spanId: spanTraceText(trace, 'spanId'),
    parentSpanId: spanTraceText(trace, 'parentSpanId'),
    name: DENIAL_SPAN.name,
    verb: DENIAL_SPAN.verb,
    agent: spanTraceText(trace, 'agent'),
    taskPath: rebuilt.task.id,
    lsn: spanTraceInteger(trace, 'lsn'),
    position: spanTraceInteger(trace, 'position'),
    status: DENIAL_SPAN.status,
    errorType: rebuilt.code,
    durationTicks: 0,
    links: Object.freeze(links),
    attributes: Object.freeze({
      'operon.denial.recordId': rebuilt.recordId,
      'operon.denial.stage': rebuilt.stage,
      'operon.denial.code': rebuilt.code,
      'operon.access.digest': rebuilt.accessDigest,
      'operon.access.mappingsDigest': rebuilt.mappingsDigest,
    }),
    authoritative: false,
    advisory: true,
    writesToSelectRound: false,
  });
}

function feedbackNumber(value, what, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(ACCESS_ERRORS.INVALID, `${what} must be a finite number`);
  }
  return value;
}

/**
 * Derive the SkillOpt signal from denial records. Every denial counts as one
 * sample and one failure, and missing tools set `toolSurfaceChanged`; the
 * default sample and cooldown gates still apply. The result is advisory only:
 * it reports the evidence and the grant-change hint, never writes a round.
 */
export function denialSkillOptSignal(input, hash) {
  requireHash(hash);
  if (!isPlainObject(input)) fail(ACCESS_ERRORS.INVALID, 'denialSkillOptSignal needs an input object');
  assertKeys(input, ['denials', 'skillId', 'now', 'lastRefineAt', 'minSamples', 'cooldownMs'],
    'denialSkillOptSignal input', ACCESS_ERRORS.INVALID);
  if (input.denials === undefined) fail(ACCESS_ERRORS.INVALID, 'denialSkillOptSignal needs denials');
  const records = verifiedDenials(input.denials, hash);
  const skillId = input.skillId === undefined ? null : input.skillId;
  if (skillId !== null && !nonEmpty(skillId)) fail(ACCESS_ERRORS.INVALID, 'skillId must be a non-empty string');
  const minSamples = feedbackNumber(input.minSamples, 'minSamples', DENIAL_FEEDBACK_DEFAULTS.minSamples);
  if (!Number.isInteger(minSamples) || minSamples < 1) fail(ACCESS_ERRORS.INVALID, 'minSamples must be a positive integer');
  const cooldownMs = feedbackNumber(input.cooldownMs, 'cooldownMs', DENIAL_FEEDBACK_DEFAULTS.cooldownMs);
  if (cooldownMs < 0) fail(ACCESS_ERRORS.INVALID, 'cooldownMs must be non-negative');
  const now = feedbackNumber(input.now, 'now', 0);
  const lastRefineAt = input.lastRefineAt === undefined ? null
    : feedbackNumber(input.lastRefineAt, 'lastRefineAt', null);
  const samples = records.length;
  const failures = records.length;
  const missingTools = missingIds(records, 'tool');
  const missingSkills = missingIds(records, 'skill');
  const toolSurfaceChanged = missingTools.length > 0;
  const rate = samples === 0 ? 0 : failures / samples;
  const reasons = [];
  if (samples >= minSamples) reasons.push(SKILL_OPT_SIGNAL.reasons[0]);
  if (toolSurfaceChanged) reasons.push(SKILL_OPT_SIGNAL.reasons[1]);
  const suppressed = [];
  if (samples < minSamples) {
    suppressed.push(Object.freeze({ code: 'INSUFFICIENT_SAMPLES', samples, need: minSamples }));
  }
  if (lastRefineAt !== null && reasons.length > 0 && now - lastRefineAt < cooldownMs) {
    suppressed.push(Object.freeze({ code: 'COOLDOWN', remainingMs: cooldownMs - (now - lastRefineAt) }));
  }
  return Object.freeze({
    due: reasons.length > 0 && suppressed.length === 0,
    skillId,
    reasons: Object.freeze(reasons),
    suppressed: Object.freeze(suppressed),
    evidence: Object.freeze({ samples, failures, failureRate: rate, missingTools, missingSkills }),
    denialIds: Object.freeze(records.map((record) => record.recordId)),
    missingTools,
    missingSkills,
    toolSurfaceChanged,
    hint: SKILL_OPT_SIGNAL.hint,
    advisory: true,
    writesToSelectRound: false,
  });
}

/**
 * Derive the SkillLens verdict from denial records: a candidate that cannot
 * be exercised under the requester's grants is vetoed with `AUTHORITY_GAP`
 * before it can be admitted as negative transfer.
 */
export function denialSkillLensVerdict(input, hash) {
  requireHash(hash);
  if (!isPlainObject(input)) fail(ACCESS_ERRORS.INVALID, 'denialSkillLensVerdict needs an input object');
  assertKeys(input, ['denials', 'skillId'], 'denialSkillLensVerdict input', ACCESS_ERRORS.INVALID);
  if (input.denials === undefined) fail(ACCESS_ERRORS.INVALID, 'denialSkillLensVerdict needs denials');
  const records = verifiedDenials(input.denials, hash);
  const skillId = input.skillId === undefined ? null : input.skillId;
  if (skillId !== null && !nonEmpty(skillId)) fail(ACCESS_ERRORS.INVALID, 'skillId must be a non-empty string');
  const veto = records.length > 0;
  return Object.freeze({
    verdict: veto ? SKILL_LENS_VERDICT.veto : SKILL_LENS_VERDICT.admit,
    reason: veto ? SKILL_LENS_VERDICT.authorityGap : null,
    negativeTransferBlocked: veto,
    denialIds: Object.freeze(records.map((record) => record.recordId)),
    missingTools: missingIds(records, 'tool'),
    skillId,
    advisory: true,
    writesToSelectRound: false,
  });
}
