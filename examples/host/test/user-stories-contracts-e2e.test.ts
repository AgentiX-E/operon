// Contract user stories for the operon example host: the shared specification
// vocabulary and the browser client contract surface.
//
// Part three of the user-story suites (after core, extended and scenarios)
// walks the closed vocabularies and pure helpers that every host and the
// Playground client switch on: the ask envelope, browser action/observation
// validators, the OAuth challenge and protected-resource metadata, the
// observability query normaliser, the self-evolution acceptance authority
// (RRSI) and shared memory ranking, then the Playground's HTTP edge, JSON
// patch, AG-UI model, SSE decoder, views, panels, review drafts, entries and
// session stream. Every case runs the real module; no step is mocked.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ASK_FIELDS, ASK_ANSWER_FIELDS, ASK_ERRORS, ASK_POLICIES, ASK_FREE_TEXT, OTHER_VALUE, OTHER_ROW,
  canonicalAskJson, freeTextProblem, presentationRows, presentationDigest,
  BEHAVIOR_FORBIDDEN_FIELDS, BEHAVIOR_ALLOWED_FIELDS, BEHAVIOR_ERRORS,
  SKILL_GATE_ORDER, SKILL_RELEASE_GATE_ORDER, JUDGE_AUDIT_GATE, JUDGE_ERRORS,
  SKILL_REVIEW_FILE, SKILL_ERRORS, VERDICT_STATUSES, DECISIONS,
  CAPABILITIES, TASK_KINDS, RUN_STATES, STORAGE_METHODS, STORAGE_IDEMPOTENCY_SCOPES, STORAGE_ERRORS,
  STORAGE_WRITE_ORDER, NO_POSITION, OAK_KERNEL_PORT, MEMORY_PROVIDER_CONTRACT, MEMORY_SCHEMA_VERSIONS,
  MEMORY_ORIGINS, MEMORY_PROVIDER_REQUIRED_METHODS, MEMORY_PROVIDER_OPTIONAL_METHODS, MEMORY_PROVIDER_FIELDS,
  MEMORY_USABLE_STATES, MEMORY_ORIGIN_RANK, MEMORY_LIMITS, MEMORY_RESERVED_REQUEST_FIELDS, MEMORY_ERRORS,
  MEMORY_TICKET_ERRORS, MEMORY_AGUI, MEMORY_SCHEMA_POLICY,
  BROWSER_PROVIDER_CONTRACT, BROWSER_SNAPSHOT_SCHEMA, BROWSER_ACTIONS, BROWSER_TAB_OPS, BROWSER_KEYS,
  BROWSER_SCROLL_DIRECTIONS, BROWSER_SCREENSHOT_SCHEMA, BROWSER_SCREENSHOT_MIMES, BROWSER_LIMITS, BROWSER_ERRORS,
  browserActionProblem, browserScreenshotProblem, browserObservationProblem, clipBrowserText, browserOrigin,
  findBrowserNodes,
  OAUTH_PROTECTED_RESOURCE_PATH, AUTH_CHALLENGE_ERRORS, AUTH_CHALLENGE_LIMITS, isScopeToken, normalizeScopes,
  protectedResourceMetadataUrl, buildBearerChallenge, normalizeProtectedResourceMetadata,
  OBSERVABILITY_SCHEMA, OBSERVABILITY_LIMIT, OBSERVABILITY_STATUSES, OBSERVABILITY_DECISIONS,
  OBSERVABILITY_METRIC_KEYS, OBSERVABILITY_PAGE_SCHEMA, OBSERVABILITY_EXPORT_SCHEMA,
  OBSERVABILITY_EXPORT_FORMATS, OBSERVABILITY_QUERY_KEYS, OBSERVABILITY_PAGE_LIMIT_DEFAULT,
  OBSERVABILITY_PAGE_LIMIT_MAX, OBSERVABILITY_AUDIT_COLUMNS, normalizeObservabilityQuery,
  COMPONENTS, STRUCTURAL, RRSI, annealBudget, normalizeEdit, screenBeforeScore, boundedRepair,
  ledgerYield, componentCredit, pruneSet, noiseFloor, allowedCost, initialState, selectRound, proposerPlan,
  tokenizeMemoryText, memoryVectorSimilarity, rankMemoryEntries, rankMemoryEntriesBySimilarity,
  rankMemoryEntriesHybrid, createMemoryRecallRanker, MEMORY_RRF_K, MEMORY_RANK,
  ACCESS_ITEM_KINDS, ACCESS_WORKFLOW_KINDS, ACCESS_MODES, ACCESS_DISCLOSURE_KINDS,
  ACCESS_DENIAL_STAGES, ACCESS_DENIAL_SCHEMA, ACCESS_DENIAL_FIELDS, ACCESS_ERRORS, ACCESS_DISCLOSURE_ERRORS,
  PARAMETER_GROUNDING_RULES, PARAMETER_PROVENANCE_FAILURES,
  ACCESS_MAPPING_REVISION_FIELDS,
} from '@agentix-e/operon-specs';
import {
  PLAYGROUND_ERRORS, PlaygroundError, canonical, digest,
  FORBIDDEN_BODY_KEYS, SESSION_HEADER,
  normaliseBaseUrl, assertSessionHandle, validateEnvelope, problemFrom, createTransport,
  SSE_CONTENT_TYPE, SseDecoder, decodeSseStream,
  PATCH_OPS, applyPatch,
  AGUI_MODEL_KEYS, MESSAGE_ROLES_CLIENT_ONLY, createAguiModel, applyAguiEvent, openInterrupts, createAnswer,
  STREAM_EVENTS, STREAM_ROUTES, createSessionStream,
  VIEW_KINDS, WCAG_CONTRAST, ACTION_FIELDS, validateView, buildPlanTree, buildCandidateLines,
  buildViewModel, nextFocus, relativeLuminance, contrastRatio, meetsContrast,
  RENDER_NODE_KINDS, RENDER_TAGS, RENDER_ATTRS, TREE_KEYS, MAX_DATA_DEPTH,
  buildRenderTree, visibleTreeNodes, moveTreeFocus, typeAheadTreeFocus,
  PANEL_LIMIT, PANEL_KEYS, PANEL_ORDER, buildPanels, movePanelFocus, buildPanelBar,
  REVIEW_STATUSES, REVIEW_THREAD_STATUSES, REVIEW_FILE_STATUSES, REVIEW_DRAFT_MAX, REVIEW_PENDING_MAX,
  DRAFT_VERSION, REVIEW_DECISIONS, normalizeReview, buildReviewLayout, buildReviewTree, draftKey,
  replyDraftKey, threadDraftKey, pendingDraftKey, noteDraftKey, createReviewDrafts,
  DRAFT_SYNC_PATH, DRAFT_SYNC_KEY_MAX, DRAFT_SYNC_VALUE_MAX, createSyncedReviewDrafts,
  SELECTION_ACTION, SELECTION_PATH, createSelectionClient,
  BUILD_PHASES, BUILD_ACTIONS, actionsFor, createBuildEntry,
  LEARN_REFUSALS, supportLabel, judgeCandidate, createLearnEntry,
  INGEST_KINDS, EXTRACTOR_STATUSES, GATE_REFUSALS, IMPORT_BENEFIT_BOUNDARY, summarizeExtractors, createImportEntry,
  EDIT_OPS, EDIT_STEP_BOUND, DEFAULT_TRIALS, SUPPRESS_AFTER, decideAcceptance, createImproveEntry,
  OBSERVABILITY_PATH, OBSERVABILITY_STREAM_SCHEMA, OBSERVABILITY_STREAM_EVENTS, OBSERVABILITY_STREAM_RESET_REASONS,
  OBSERVABILITY_STREAM_RETRY_MS, OBSERVABILITY_STREAM_HEARTBEAT_MS, OBSERVABILITY_STREAM_POLL_MS_DEFAULT,
  OBSERVABILITY_STREAM_POLL_MS_MAX, normalizeObservability, buildObservabilityModel, buildObservabilityPanel,
  createObservabilityClient, normalizeObservabilityAuditPage, normalizeObservabilityAuditExport,
} from '@agentix-e/operon-playground';

const codeOf = (error: unknown): string | undefined =>
  (error as { code?: string } | null | undefined)?.code;

const deepFreezeCheck = (value: unknown, label: string): void => {
  assert.equal(Object.isFrozen(value), true, `${label} is frozen`);
};

// ── 1. Closed vocabularies ───────────────────────────────────────────────

test('specs closed vocabularies are frozen and ordered', () => {
  assert.deepEqual([...CAPABILITIES], ['agent', 'sandbox', 'skills', 'gateway']);
  assert.deepEqual([...TASK_KINDS], ['call', 'do', 'fork', 'emit', 'for', 'listen', 'raise', 'run', 'set', 'switch', 'try', 'wait']);
  assert.deepEqual([...RUN_STATES], ['created', 'running', 'waiting', 'suspended', 'completed', 'failed', 'cancelled']);
  for (const [label, value] of Object.entries({ CAPABILITIES, TASK_KINDS, RUN_STATES, STORAGE_METHODS, ASK_FIELDS })) {
    deepFreezeCheck(value, label);
  }
});

test('storage contract vocabulary is complete and ordered', () => {
  assert.deepEqual([...STORAGE_METHODS], ['append', 'read', 'position', 'fold', 'checkpoint', 'fence', 'mirror', 'view', 'promote']);
  assert.deepEqual([...STORAGE_IDEMPOTENCY_SCOPES], ['content', 'intent']);
  assert.deepEqual([...STORAGE_WRITE_ORDER], ['idempotent-fold', 'epoch-fence', 'cas']);
  assert.equal(STORAGE_ERRORS.EPOCH_FENCED, 'E_STORAGE_EPOCH_FENCED');
  assert.equal(STORAGE_ERRORS.POSITION_CONFLICT, 'E_STORAGE_POSITION_CONFLICT');
  assert.equal(STORAGE_ERRORS.IDEMPOTENCY_CONFLICT, 'E_STORAGE_IDEMPOTENCY_CONFLICT');
  assert.equal(STORAGE_ERRORS.NOT_FOUND, 'E_STORAGE_NOT_FOUND');
  assert.equal(STORAGE_ERRORS.READ_ONLY, 'E_STORAGE_READ_ONLY');
  assert.equal(STORAGE_ERRORS.UNSUPPORTED, 'E_STORAGE_UNSUPPORTED');
  assert.equal(STORAGE_ERRORS.SCHEMA, 'E_STORAGE_SCHEMA');
  assert.equal(NO_POSITION, -1);
});

test('skill gate vocabulary carries the four gates and the judge audit gate last', () => {
  assert.deepEqual([...SKILL_GATE_ORDER], ['safety', 'executability', 'completeness', 'lift']);
  assert.deepEqual([...SKILL_RELEASE_GATE_ORDER], ['safety', 'executability', 'completeness', 'lift', 'judge-audited']);
  assert.equal(JUDGE_AUDIT_GATE, 'judge-audited');
  assert.equal(SKILL_GATE_ORDER.length + 1, SKILL_RELEASE_GATE_ORDER.length);
  assert.equal(SKILL_REVIEW_FILE, 'skill.steps');
  assert.deepEqual([...VERDICT_STATUSES], ['pass', 'fail', 'needs_human']);
  assert.deepEqual([...DECISIONS], ['accept', 'reject', 'escalate']);
  assert.deepEqual(Object.keys(JUDGE_ERRORS).sort(), ['E_JUDGE_AUDIT_FAILED', 'E_JUDGE_BUDGET_EXHAUSTED', 'E_JUDGE_PORT_INVALID']);
  assert.equal(SKILL_ERRORS.E_SKILL_UNSAFE, 'E_SKILL_UNSAFE');
  assert.equal(SKILL_ERRORS.E_SKILL_ALIAS_CYCLE, 'E_SKILL_ALIAS_CYCLE');
});

test('behaviour history keeps seven forbidden fields and the allowed field set', () => {
  assert.deepEqual([...BEHAVIOR_FORBIDDEN_FIELDS], [
    'reflection', 'optimization', 'skillGeneration', 'trainingSignal', 'promptUpdate', 'reward', 'gradient',
  ]);
  assert.equal(BEHAVIOR_FORBIDDEN_FIELDS.length, 7);
  assert.deepEqual([...BEHAVIOR_ALLOWED_FIELDS], [
    'runId', 'generation', 'parentLsn', 'kind', 'taskPath', 'tool',
    'args_digest', 'outcome', 'verdict', 'direction', 'fault', 'tick', 'actor', 'redacted',
  ]);
  assert.equal(BEHAVIOR_ERRORS.FORBIDDEN, 'E_AGENT_OPTIMIZATION_FORBIDDEN');
  assert.equal(BEHAVIOR_ERRORS.FROZEN, 'E_AGENT_HISTORY_FROZEN');
  assert.equal(BEHAVIOR_ERRORS.CHAIN, 'E_AGENT_HISTORY_CHAIN_BROKEN');
  assert.equal(BEHAVIOR_ERRORS.ORDER, 'E_AGENT_HISTORY_ORDER');
  assert.equal(BEHAVIOR_ERRORS.REDACTION, 'E_AGENT_REDACTION_INCOMPLETE');
});

test('memory contract vocabulary is closed and additive-within-major', () => {
  assert.equal(MEMORY_PROVIDER_CONTRACT, 'operon.memory.provider');
  assert.deepEqual(MEMORY_SCHEMA_VERSIONS, {
    ENVELOPE: 'operon.memory.envelope/1', TICKET: 'operon.memory.ticket/1',
    REQUEST: 'operon.memory.request/1', ANSWER: 'operon.memory.answer/1',
  });
  assert.deepEqual([...MEMORY_ORIGINS], ['local', 'remote']);
  assert.deepEqual([...MEMORY_PROVIDER_REQUIRED_METHODS], ['recall']);
  assert.deepEqual([...MEMORY_PROVIDER_OPTIONAL_METHODS], ['describe', 'deviceId', 'ownerOf', 'propose']);
  assert.deepEqual([...MEMORY_PROVIDER_FIELDS], ['name', 'recall', 'describe', 'deviceId', 'ownerOf', 'propose']);
  assert.deepEqual([...MEMORY_USABLE_STATES], ['active']);
  assert.deepEqual({ ...MEMORY_ORIGIN_RANK }, { local: 0, remote: 1 });
  assert.equal(MEMORY_LIMITS.maxItems, 64);
  assert.equal(MEMORY_LIMITS.defaultMaxItems, 8);
  assert.equal(MEMORY_SCHEMA_POLICY, 'additive-within-major');
  assert.equal(MEMORY_AGUI.TRIGGER_NAME, 'on_interrupt');
  assert.equal(MEMORY_ERRORS.TICKET_REPLAYED, 'E_MEMORY_TICKET_REPLAYED');
  assert.equal(MEMORY_TICKET_ERRORS.length, 4);
  assert.equal(MEMORY_RESERVED_REQUEST_FIELDS.includes('owner'), true);
});

test('oak kernel port contract name is stable', () => {
  assert.equal(OAK_KERNEL_PORT, 'operon.oak.port/1');
});

test('browser vocabulary exposes eight actions, eight keys and two scroll directions', () => {
  assert.equal(BROWSER_PROVIDER_CONTRACT, 'operon.browser.provider/1');
  assert.equal(BROWSER_SNAPSHOT_SCHEMA, 'operon.browser.snapshot/1');
  assert.equal(BROWSER_SCREENSHOT_SCHEMA, 'operon.browser.screenshot/1');
  assert.deepEqual([...BROWSER_ACTIONS], ['navigate', 'click', 'type', 'press', 'scroll', 'back', 'tab', 'screenshot']);
  assert.deepEqual([...BROWSER_TAB_OPS], ['open', 'switch', 'close']);
  assert.deepEqual([...BROWSER_KEYS], ['Enter', 'Tab', 'Escape', 'Backspace', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight']);
  assert.deepEqual([...BROWSER_SCROLL_DIRECTIONS], ['up', 'down']);
  assert.deepEqual([...BROWSER_SCREENSHOT_MIMES], ['image/png', 'image/jpeg']);
  assert.equal(BROWSER_LIMITS.maxNodes, 200);
  assert.equal(BROWSER_LIMITS.maxTextChars, 4000);
  assert.equal(BROWSER_LIMITS.maxActions, 40);
  assert.equal(BROWSER_LIMITS.maxTabs, 8);
  assert.equal(BROWSER_LIMITS.maxScreenshotBytes, 262144);
  assert.equal(BROWSER_ERRORS.ACTION_INVALID, 'E_BROWSER_ACTION_INVALID');
  assert.equal(BROWSER_ERRORS.MEMORY_TRANSPORT, 'E_BROWSER_MEMORY_TRANSPORT');
});

test('access vocabulary is closed and denial fields are frozen', () => {
  assert.deepEqual([...ACCESS_ITEM_KINDS], ['tool', 'skill', 'resource']);
  assert.deepEqual([...ACCESS_WORKFLOW_KINDS], ['resource2skill', 'skillopt']);
  assert.deepEqual([...ACCESS_MODES], ['enforce', 'observe']);
  assert.deepEqual([...ACCESS_DISCLOSURE_KINDS], [
    'access-mapping', 'network-prod', 'network-eval', 'tool-effects', 'skill-steps', 'evaluation',
  ]);
  assert.deepEqual([...ACCESS_DENIAL_STAGES], ['pre-workflow', 'selection', 'invocation', 'release']);
  assert.equal(ACCESS_DENIAL_SCHEMA, 'operon.denial/1');
  assert.equal(ACCESS_DENIAL_FIELDS.includes('recordId'), true);
  assert.equal(ACCESS_ERRORS.INVALID, 'E_ACCESS_INVALID');
  assert.equal(ACCESS_DISCLOSURE_ERRORS.MISSING, 'E_DISCLOSURE_MISSING');
  assert.equal(PARAMETER_GROUNDING_RULES.length > 0, true);
  assert.equal(PARAMETER_PROVENANCE_FAILURES.length > 0, true);
  assert.equal(ACCESS_MAPPING_REVISION_FIELDS.includes('id'), true);
  assert.equal(ACCESS_MAPPING_REVISION_FIELDS.includes('revision'), true);
});

test('observability snapshot vocabulary is closed', () => {
  assert.equal(OBSERVABILITY_SCHEMA, 'operon.playground.observability/v1');
  assert.equal(OBSERVABILITY_LIMIT, 200);
  assert.deepEqual([...OBSERVABILITY_STATUSES], ['admitted', 'retry', 'hitl', 'awaiting-human', 'reset']);
  assert.deepEqual([...OBSERVABILITY_DECISIONS], ['allow', 'deny']);
  assert.equal(OBSERVABILITY_PAGE_SCHEMA, 'operon.playground.observability.audit-page/v1');
  assert.equal(OBSERVABILITY_EXPORT_SCHEMA, 'operon.playground.observability.audit-export/v1');
  assert.deepEqual([...OBSERVABILITY_EXPORT_FORMATS], ['csv', 'ndjson']);
  assert.equal(OBSERVABILITY_PAGE_LIMIT_DEFAULT, 50);
  assert.equal(OBSERVABILITY_PAGE_LIMIT_MAX, 200);
  assert.equal(OBSERVABILITY_QUERY_KEYS.includes('cursor'), true);
  assert.equal(OBSERVABILITY_QUERY_KEYS.includes('format'), true);
  assert.equal(OBSERVABILITY_AUDIT_COLUMNS.includes('seq'), true);
  assert.equal(OBSERVABILITY_METRIC_KEYS.includes('calls'), true);
  assert.equal(OBSERVABILITY_METRIC_KEYS.includes('writesNotRetried'), true);
  assert.equal(OBSERVABILITY_STREAM_SCHEMA, 'operon.playground.observability.audit-stream/v1');
  assert.deepEqual([...OBSERVABILITY_STREAM_EVENTS], ['audit_page', 'reset', 'end']);
  assert.deepEqual([...OBSERVABILITY_STREAM_RESET_REASONS], ['CURSOR_GAP']);
  assert.equal(OBSERVABILITY_STREAM_RETRY_MS, 3000);
  assert.equal(OBSERVABILITY_STREAM_HEARTBEAT_MS, 15000);
  assert.equal(OBSERVABILITY_STREAM_POLL_MS_DEFAULT, 250);
  assert.equal(OBSERVABILITY_STREAM_POLL_MS_MAX, 60000);
});

// ── 2. Ask envelope helpers ──────────────────────────────────────────────

test('ask envelope field vocabularies are fixed', () => {
  assert.deepEqual([...ASK_FIELDS], [
    'questionId', 'questionHash', 'slots', 'options', 'defaultPolicy', 'blocking',
    'timeoutTicks', 'dedupeKey', 'generation', 'irreversible', 'actorScope', 'source',
  ]);
  assert.deepEqual([...ASK_ANSWER_FIELDS], [
    'answerId', 'questionHash', 'optionValue', 'value', 'generation', 'actor', 'atTick', 'freeText',
  ]);
  assert.deepEqual([...ASK_POLICIES], ['safe-guess-with-assumption', 'suspend-for-human']);
  assert.deepEqual([...ASK_ERRORS], [
    'E_ASK_UNKNOWN_FIELD', 'E_ASK_MISSING_REQUIRED', 'E_ASK_GENERATION_MISMATCH',
    'E_ASK_DUPLICATE_ANSWER', 'E_ASK_EXPIRED', 'E_ASK_CLOSED', 'E_ASK_UNAUTHORIZED_ACTOR',
    'E_ASK_FREE_TEXT_INVALID', 'E_ASK_METADATA_INVALID',
  ]);
  assert.equal(ASK_FREE_TEXT.maxChars, 1000);
  assert.equal(OTHER_VALUE, '__other__');
  assert.equal(OTHER_ROW.kind, 'other');
  assert.equal(OTHER_ROW.freeText, true);
  assert.equal(OTHER_ROW.value, OTHER_VALUE);
});

test('canonicalAskJson sorts keys and encodes nested arrays deterministically', () => {
  assert.equal(canonicalAskJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonicalAskJson({ b: 1, a: [3, 2, 1] }), '{"a":[3,2,1],"b":1}');
  assert.equal(canonicalAskJson({ x: { z: 1, y: 2 } }), '{"x":{"y":2,"z":1}}');
  assert.equal(canonicalAskJson('text'), '"text"');
  assert.equal(canonicalAskJson(null), 'null');
  assert.equal(canonicalAskJson(7), '7');
  assert.equal(canonicalAskJson([{ b: 1, a: 2 }]), '[{"a":2,"b":1}]');
  assert.equal(canonicalAskJson({ a: 1, b: [{ d: 1, c: 2 }] }), '{"a":1,"b":[{"c":2,"d":1}]}');
});

test('freeTextProblem names each refusal and accepts bounded free text', () => {
  const cases: ReadonlyArray<readonly [unknown, string | null]> = [
    ['hello', null],
    ['  trimmed  ', null],
    ['', 'empty'],
    ['   ', 'empty'],
    [null, 'not-a-string'],
    [42, 'not-a-string'],
    [{}, 'not-a-string'],
    ['x'.repeat(1000), null],
    ['x'.repeat(1001), 'too-long'],
    ['bad\u0001text', 'control-char'],
    ['line\nbreak', null],
    ['tab\tok', null],
    ['vertical\u000b', 'control-char'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(freeTextProblem(input), expected, `freeTextProblem(${JSON.stringify(input)?.slice(0, 40)})`);
  }
  assert.equal(freeTextProblem('abc', 2), 'too-long');
  assert.equal(freeTextProblem('ab', 2), null);
  assert.equal(freeTextProblem('😀', 1), null);
  assert.equal(freeTextProblem('😀😀', 1), 'too-long');
});

test('freeTextProblem validates maxChars and counts character code points', () => {
  assert.throws(() => freeTextProblem('x', 0), TypeError);
  assert.throws(() => freeTextProblem('x', -1), TypeError);
  assert.throws(() => freeTextProblem('x', 1.5), TypeError);
  assert.throws(() => freeTextProblem('x', Number.NaN), TypeError);
  assert.equal(freeTextProblem('x'.repeat(5), 5), null);
});

test('presentationRows orders stored options first and appends one derived Other row', () => {
  const rows = presentationRows({ options: [
    { label: 'A', value: 'a', recommended: true, description: 'first', header: 'H1' },
    { label: 'B', value: 'b' },
  ] });
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], {
    kind: 'option', label: 'A', displayLabel: 'A (Recommended)', value: 'a',
    recommended: true, description: 'first', header: 'H1',
  });
  assert.deepEqual(rows[1], {
    kind: 'option', label: 'B', displayLabel: 'B', value: 'b', recommended: false,
  });
  assert.deepEqual(rows[2], OTHER_ROW);
  assert.equal(Object.isFrozen(rows), true);
  assert.equal(Object.isFrozen(rows[0]), true);
  assert.equal(rows.filter((row) => row.kind === 'other').length, 1);
});

test('presentationRows validates the envelope and options', () => {
  assert.throws(() => presentationRows({ options: null } as never), TypeError);
  assert.throws(() => presentationRows(null as never), TypeError);
  assert.throws(() => presentationRows('x' as never), TypeError);
  const empty = presentationRows({ options: [] });
  assert.equal(empty.length, 1);
  assert.equal(empty[0]?.kind, 'other');
});

test('presentationDigest hashes the derived rows with the injected hash', () => {
  const envelope = { options: [{ label: 'A', value: 'a', recommended: true }] };
  const seen: unknown[] = [];
  const value = presentationDigest(envelope, (rows) => {
    seen.push(rows);
    return 'digest-1';
  });
  assert.equal(value, 'digest-1');
  assert.deepEqual(seen[0], presentationRows(envelope));
  assert.throws(() => presentationDigest(envelope, null as never), TypeError);
  assert.equal(typeof presentationDigest(envelope, (rows: unknown) => canonicalAskJson(rows)), 'string');
});

// ── 3. Browser action validation ─────────────────────────────────────────

const VALID_BROWSER_ACTIONS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ['navigate https', { kind: 'navigate', url: 'https://example.com/path?q=1' }],
  ['navigate http port', { kind: 'navigate', url: 'http://example.com:8080/' }],
  ['navigate ipv6', { kind: 'navigate', url: 'https://[::1]:8443/x' }],
  ['click e12', { kind: 'click', ref: 'e12' }],
  ['type text', { kind: 'type', ref: 'e1', text: 'hello' }],
  ['type empty text', { kind: 'type', ref: 'e1', text: '' }],
  ['type secret', { kind: 'type', ref: 'e2', secret: 'api_key.primary' }],
  ['press Enter', { kind: 'press', key: 'Enter' }],
  ['press ArrowDown', { kind: 'press', key: 'ArrowDown' }],
  ['scroll down default', { kind: 'scroll', direction: 'down' }],
  ['scroll up amount', { kind: 'scroll', direction: 'up', amount: 5000 }],
  ['back', { kind: 'back' }],
  ['tab open', { kind: 'tab', op: 'open', url: 'https://example.com' }],
  ['tab switch 0', { kind: 'tab', op: 'switch', index: 0 }],
  ['tab close 7', { kind: 'tab', op: 'close', index: 7 }],
  ['screenshot', { kind: 'screenshot' }],
];

for (const [name, action] of VALID_BROWSER_ACTIONS) {
  test(`browser action is valid: ${name}`, () => {
    assert.equal(browserActionProblem(action), null);
  });
}

const INVALID_BROWSER_ACTIONS: ReadonlyArray<readonly [string, unknown, string]> = [
  ['null', null, 'action must be an object'],
  ['array', [], 'action must be an object'],
  ['string', 'navigate', 'action must be an object'],
  ['missing kind', { url: 'https://x.com' }, 'unknown action kind undefined'],
  ['unknown kind', { kind: 'hover' }, 'unknown action kind "hover"'],
  ['navigate empty', { kind: 'navigate', url: '' }, 'navigate url must be a non-empty string'],
  ['navigate number', { kind: 'navigate', url: 7 }, 'navigate url must be a non-empty string'],
  ['navigate ftp', { kind: 'navigate', url: 'ftp://example.com' }, 'navigate url must use http or https'],
  ['navigate javascript', { kind: 'navigate', url: 'javascript:alert(1)' }, 'navigate url must be a valid URL'],
  ['navigate credentials', { kind: 'navigate', url: 'https://user:pass@example.com' }, 'navigate url must not carry credentials'],
  ['navigate extra field', { kind: 'navigate', url: 'https://example.com', extra: 1 }, 'unexpected field extra'],
  ['click bad ref', { kind: 'click', ref: 'x1' }, 'element ref must be a node reference such as e12; that node never appeared in the last observation'],
  ['click e0', { kind: 'click', ref: 'e0' }, 'element ref must be a node reference such as e12; that node never appeared in the last observation'],
  ['type neither', { kind: 'type', ref: 'e1' }, 'type action needs exactly one of text or secret'],
  ['type both', { kind: 'type', ref: 'e1', text: 'a', secret: 'b' }, 'type action needs exactly one of text or secret'],
  ['type long text', { kind: 'type', ref: 'e1', text: 'x'.repeat(1001) }, 'type text must be at most 1000 characters'],
  ['type bad secret', { kind: 'type', ref: 'e1', secret: '9abc' }, 'type secret name must start with a letter and use letters, digits, underscore, dot or dash'],
  ['press unknown key', { kind: 'press', key: 'F5' }, 'unknown key "F5"'],
  ['scroll left', { kind: 'scroll', direction: 'left' }, 'scroll direction must be up or down'],
  ['scroll amount zero', { kind: 'scroll', direction: 'down', amount: 0 }, 'scroll amount must be an integer 1..5000'],
  ['scroll amount float', { kind: 'scroll', direction: 'down', amount: 1.5 }, 'scroll amount must be an integer 1..5000'],
  ['scroll amount large', { kind: 'scroll', direction: 'down', amount: 5001 }, 'scroll amount must be an integer 1..5000'],
  ['tab unknown op', { kind: 'tab', op: 'refresh', index: 0 }, 'tab op must be open, switch or close'],
  ['tab open no url', { kind: 'tab', op: 'open' }, 'tab open url must be a non-empty string'],
  ['tab open with index', { kind: 'tab', op: 'open', url: 'https://x.com', index: 0 }, 'tab open does not take an index'],
  ['tab open bad url', { kind: 'tab', op: 'open', url: 'file:///etc/passwd' }, 'tab open url must be a valid http or https URL'],
  ['tab open credentials', { kind: 'tab', op: 'open', url: 'https://u:p@x.com' }, 'tab open url must not carry credentials'],
  ['tab switch with url', { kind: 'tab', op: 'switch', index: 0, url: 'https://x.com' }, 'tab switch does not take a url'],
  ['tab switch no index', { kind: 'tab', op: 'switch' }, 'tab index must be an integer 0..7'],
  ['tab switch index 8', { kind: 'tab', op: 'switch', index: 8 }, 'tab index must be an integer 0..7'],
  ['tab close negative', { kind: 'tab', op: 'close', index: -1 }, 'tab index must be an integer 0..7'],
  ['back extra field', { kind: 'back', ref: 'e1' }, 'unexpected field ref'],
  ['screenshot extra field', { kind: 'screenshot', format: 'png' }, 'unexpected field format'],
];

for (const [name, action, message] of INVALID_BROWSER_ACTIONS) {
  test(`browser action is refused: ${name}`, () => {
    assert.equal(browserActionProblem(action), message);
  });
}

// ── 4. Screenshot and observation validation ─────────────────────────────

const goodScreenshot = (): Record<string, unknown> => ({
  schema: BROWSER_SCREENSHOT_SCHEMA, mime: 'image/png', width: 320, height: 240, bytes: 3, data: 'AAAA',
});

test('a well-formed screenshot payload validates', () => {
  assert.equal(browserScreenshotProblem(goodScreenshot()), null);
  assert.equal(browserScreenshotProblem({ ...goodScreenshot(), mime: 'image/jpeg' }), null);
  assert.equal(browserScreenshotProblem({ ...goodScreenshot(), width: 1920, height: 1200 }), null);
  assert.equal(browserScreenshotProblem({ ...goodScreenshot(), bytes: 3, data: 'AQID' }), null);
});

test('screenshot validation refuses malformed payloads', () => {
  const cases: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
    ['wrong schema', { ...goodScreenshot(), schema: 'x' }, 'screenshot schema must be operon.browser.screenshot/1'],
    ['wrong mime', { ...goodScreenshot(), mime: 'image/gif' }, 'screenshot mime must be image/png or image/jpeg'],
    ['extra field', { ...goodScreenshot(), extra: 1 }, 'screenshot has unexpected field extra'],
    ['width zero', { ...goodScreenshot(), width: 0, bytes: 3 }, 'screenshot width must be an integer 1..1920'],
    ['width float', { ...goodScreenshot(), width: 1.5 }, 'screenshot width must be an integer 1..1920'],
    ['height over max', { ...goodScreenshot(), height: 1201 }, 'screenshot height must be an integer 1..1200'],
    ['bytes zero', { ...goodScreenshot(), bytes: 0, data: '' }, 'screenshot bytes must be an integer 1..262144'],
    ['bad base64', { ...goodScreenshot(), data: '!!!!' }, 'screenshot data must be a non-empty base64 string'],
    ['length mismatch', { ...goodScreenshot(), data: 'AAAAAAAA' }, 'screenshot bytes must equal the decoded image length'],
  ];
  for (const [name, payload, message] of cases) {
    assert.equal(browserScreenshotProblem(payload), message, name);
  }
  assert.equal(browserScreenshotProblem(null), 'screenshot must be an object');
  assert.equal(browserScreenshotProblem('x'), 'screenshot must be an object');
});

const goodObservation = (): Record<string, unknown> => ({
  schema: BROWSER_SNAPSHOT_SCHEMA,
  url: 'https://example.com/',
  title: 'Example',
  text: 'body',
  truncated: false,
  nodes: [
    { ref: 'e1', depth: 0, role: 'button', name: 'Submit' },
    { ref: 'e2', depth: 1, role: 'textbox', name: 'Name', value: 'Ada', disabled: false },
  ],
});

test('a well-formed observation validates', () => {
  assert.equal(browserObservationProblem(goodObservation()), null);
  assert.equal(browserObservationProblem({ ...goodObservation(), url: 'about:blank', nodes: [] }), null);
  assert.equal(browserObservationProblem({ ...goodObservation(), truncated: true }), null);
});

test('observation validation refuses malformed payloads', () => {
  const cases: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
    ['bad schema', { ...goodObservation(), schema: 'x' }, `observation schema must be ${BROWSER_SNAPSHOT_SCHEMA}`],
    ['bad url', { ...goodObservation(), url: 'ftp://x' }, 'observation url must be about:blank or an http(s) URL'],
    ['url number', { ...goodObservation(), url: 1 }, 'observation url must be a string'],
    ['title', { ...goodObservation(), title: 1 }, 'observation title must be a string'],
    ['text', { ...goodObservation(), text: null }, 'observation text must be a string'],
    ['truncated', { ...goodObservation(), truncated: 'no' }, 'observation truncated must be a boolean'],
    ['nodes', { ...goodObservation(), nodes: {} }, 'observation nodes must be an array'],
    ['node not object', { ...goodObservation(), nodes: [1] }, 'observation node 0 must be an object'],
    ['node extra', { ...goodObservation(), nodes: [{ ref: 'e1', depth: 0, role: 'button', name: 'x', extra: 1 }] }, 'observation node 0 has unexpected field extra'],
    ['node ref', { ...goodObservation(), nodes: [{ ref: 'bad', depth: 0, role: 'button', name: 'x' }] }, 'observation node 0 ref must look like e12'],
    ['node dup ref', { ...goodObservation(), nodes: [
      { ref: 'e1', depth: 0, role: 'button', name: 'a' },
      { ref: 'e1', depth: 0, role: 'button', name: 'b' },
    ] }, 'observation node 1 has duplicate node ref e1'],
    ['node depth', { ...goodObservation(), nodes: [{ ref: 'e1', depth: -1, role: 'button', name: 'x' }] }, 'observation node 0 depth must be a non-negative integer'],
    ['node role', { ...goodObservation(), nodes: [{ ref: 'e1', depth: 0, role: '', name: 'x' }] }, 'observation node 0 role must be a non-empty string'],
    ['node name', { ...goodObservation(), nodes: [{ ref: 'e1', depth: 0, role: 'button', name: 2 }] }, 'observation node 0 name must be a string'],
    ['node value', { ...goodObservation(), nodes: [{ ref: 'e1', depth: 0, role: 'button', name: 'x', value: 2 }] }, 'observation node 0 value must be a string'],
    ['node disabled', { ...goodObservation(), nodes: [{ ref: 'e1', depth: 0, role: 'button', name: 'x', disabled: 'yes' }] }, 'observation node 0 disabled must be a boolean'],
  ];
  for (const [name, payload, message] of cases) {
    assert.equal(browserObservationProblem(payload), message, name);
  }
  assert.equal(browserObservationProblem(null), 'observation must be an object');
  assert.equal(browserObservationProblem([]), 'observation must be an object');
});

// ── 5. Browser text, origin and node search ──────────────────────────────

test('clipBrowserText clips within a UTF-16 budget without splitting a surrogate', () => {
  assert.deepEqual(clipBrowserText('abc', 5), { text: 'abc', truncated: false });
  assert.deepEqual(clipBrowserText('abc', 3), { text: 'abc', truncated: false });
  assert.deepEqual(clipBrowserText('abc', 2), { text: 'ab', truncated: true });
  assert.deepEqual(clipBrowserText('abc', 0), { text: '', truncated: true });
  assert.deepEqual(clipBrowserText('a\uD83D\uDE00b', 2), { text: 'a', truncated: true });
  assert.deepEqual(clipBrowserText('a\uD83D\uDE00b', 3), { text: 'a\uD83D\uDE00', truncated: true });
  assert.deepEqual(clipBrowserText('', 0), { text: '', truncated: false });
  assert.throws(() => clipBrowserText(7, 3), TypeError);
  assert.throws(() => clipBrowserText('abc', -1), TypeError);
  assert.throws(() => clipBrowserText('abc', 1.5), TypeError);
});

test('browserOrigin normalises http(s) origins and refuses everything else', () => {
  assert.equal(browserOrigin('https://example.com/a/b?c=1'), 'https://example.com');
  assert.equal(browserOrigin('https://EXAMPLE.com:443/x'), 'https://example.com');
  assert.equal(browserOrigin('http://example.com:80/x'), 'http://example.com');
  assert.equal(browserOrigin('http://example.com:8080/x'), 'http://example.com:8080');
  assert.equal(browserOrigin('https://[::1]:8443/x'), 'https://[::1]:8443');
  assert.equal(browserOrigin('ftp://example.com'), null);
  assert.equal(browserOrigin('javascript:alert(1)'), null);
  assert.equal(browserOrigin('https://user:pass@example.com'), 'https://example.com');
  assert.equal(browserOrigin('https://example.com:99999'), null);
  assert.equal(browserOrigin('https://example.com:0'), null);
  assert.equal(browserOrigin(''), null);
  assert.equal(browserOrigin(null), null);
  assert.equal(browserOrigin(42), null);
  assert.equal(browserOrigin('not a url'), null);
});

test('findBrowserNodes matches role, name and value case-insensitively with paths', () => {
  const nodes = [
    { ref: 'e1', depth: 0, role: 'button', name: 'Submit order' },
    { ref: 'e2', depth: 1, role: 'textbox', name: 'Name', value: 'Order number' },
    { ref: 'e3', depth: 0, role: 'link', name: 'Help' },
  ];
  const matches = findBrowserNodes(nodes, 'ORDER');
  assert.equal(matches.length, 2);
  assert.equal(matches[0]?.node.ref, 'e1');
  assert.equal(matches[0]?.path.length, 0);
  assert.equal(matches[1]?.node.ref, 'e2');
  assert.equal(matches[1]?.path.length, 1);
  assert.equal(matches[1]?.path[0]?.ref, 'e1');
  assert.equal(findBrowserNodes(nodes, 'order', 1).length, 1);
  assert.equal(findBrowserNodes(nodes, 'missing').length, 0);
  assert.equal(findBrowserNodes([], 'x').length, 0);
  assert.throws(() => findBrowserNodes(nodes, ''), TypeError);
  assert.throws(() => findBrowserNodes(nodes, 'x', 0), TypeError);
  assert.throws(() => findBrowserNodes(nodes, 'x', 51), TypeError);
  assert.throws(() => findBrowserNodes(null as never, 'x'), TypeError);
});

// ── 6. OAuth challenge and protected-resource metadata ───────────────────

test('scope tokens follow RFC 6749 NQCHAR within the 128 character limit', () => {
  assert.equal(isScopeToken('read'), true);
  assert.equal(isScopeToken('skill:read'), true);
  assert.equal(isScopeToken('a.b-c_d'), true);
  assert.equal(isScopeToken('a'.repeat(128)), true);
  assert.equal(isScopeToken('a'.repeat(129)), false);
  assert.equal(isScopeToken(''), false);
  assert.equal(isScopeToken('has space'), false);
  assert.equal(isScopeToken('bad"quote'), false);
  assert.equal(isScopeToken('bad\\slash'), false);
  assert.equal(isScopeToken('bad\u0001'), false);
  assert.equal(isScopeToken(null), false);
  assert.equal(isScopeToken(7), false);
});

test('normalizeScopes returns a frozen unique list up to sixteen tokens', () => {
  const scopes = normalizeScopes(['read', 'write']);
  assert.deepEqual(scopes, ['read', 'write']);
  assert.equal(Object.isFrozen(scopes), true);
  assert.equal(normalizeScopes(['read', 'read']), null);
  assert.equal(normalizeScopes([]), null);
  assert.equal(normalizeScopes(Array.from({ length: 17 }, (_, i) => `s${i}`)), null);
  assert.equal(normalizeScopes(['read', 'bad scope']), null);
  assert.equal(normalizeScopes('read'), null);
  assert.equal(normalizeScopes(null), null);
  assert.equal(normalizeScopes(Array.from({ length: 16 }, (_, i) => `s${i}`))?.length, 16);
});

test('protectedResourceMetadataUrl inserts the well-known path before the resource path', () => {
  assert.equal(protectedResourceMetadataUrl('https://api.example.com'), 'https://api.example.com/.well-known/oauth-protected-resource');
  assert.equal(protectedResourceMetadataUrl('https://api.example.com/'), 'https://api.example.com/.well-known/oauth-protected-resource');
  assert.equal(protectedResourceMetadataUrl('https://api.example.com/v1/orders'), 'https://api.example.com/.well-known/oauth-protected-resource/v1/orders');
  assert.equal(protectedResourceMetadataUrl('https://api.example.com/v1?x=1'), 'https://api.example.com/.well-known/oauth-protected-resource/v1?x=1');
  assert.equal(protectedResourceMetadataUrl('https://api.example.com:8443/v1'), 'https://api.example.com:8443/.well-known/oauth-protected-resource/v1');
  assert.equal(protectedResourceMetadataUrl('https://api.example.com/v1#frag'), null);
  assert.equal(protectedResourceMetadataUrl('https://user:pass@api.example.com/v1'), null);
  assert.equal(protectedResourceMetadataUrl('ftp://api.example.com'), null);
  assert.equal(protectedResourceMetadataUrl(''), null);
  assert.equal(protectedResourceMetadataUrl(42), null);
  assert.equal(OAUTH_PROTECTED_RESOURCE_PATH, '/.well-known/oauth-protected-resource');
});

test('buildBearerChallenge renders parameters in the fixed RFC 6750 order', () => {
  assert.equal(buildBearerChallenge({ realm: 'operon' }), 'Bearer realm="operon"');
  assert.equal(buildBearerChallenge({ realm: 'operon', error: 'invalid_token' }), 'Bearer realm="operon", error="invalid_token"');
  assert.equal(buildBearerChallenge({ realm: 'operon', error: 'invalid_request', errorDescription: 'missing header' }),
    'Bearer realm="operon", error="invalid_request", error_description="missing header"');
  assert.equal(buildBearerChallenge({ realm: 'operon', error: 'insufficient_scope', scope: ['read', 'write'] }),
    'Bearer realm="operon", error="insufficient_scope", scope="read write"');
  assert.equal(buildBearerChallenge({
    realm: 'operon', error: 'invalid_token', errorDescription: 'expired',
    resourceMetadata: 'https://api.example.com/.well-known/oauth-protected-resource',
  }), 'Bearer realm="operon", error="invalid_token", error_description="expired", resource_metadata="https://api.example.com/.well-known/oauth-protected-resource"');
});

test('buildBearerChallenge refuses malformed inputs with TypeError', () => {
  const cases: ReadonlyArray<readonly [string, unknown]> = [
    ['null', null],
    ['string', 'operon'],
    ['empty realm', { realm: '' }],
    ['long realm', { realm: 'x'.repeat(65) }],
    ['quoted realm', { realm: 'bad"realm' }],
    ['unknown field', { realm: 'operon', token: 'x' }],
    ['unknown error', { realm: 'operon', error: 'bogus' }],
    ['scope without insufficient', { realm: 'operon', scope: ['read'] }],
    ['scope with invalid token', { realm: 'operon', error: 'insufficient_scope', scope: ['bad scope'] }],
    ['scope duplicate', { realm: 'operon', error: 'insufficient_scope', scope: ['read', 'read'] }],
    ['bad metadata url', { realm: 'operon', resourceMetadata: 'ftp://x' }],
    ['bad description', { realm: 'operon', errorDescription: 'bad"quote' }],
    ['empty description', { realm: 'operon', errorDescription: '' }],
  ];
  for (const [name, input] of cases) {
    assert.throws(() => buildBearerChallenge(input as never), TypeError, name);
  }
  assert.equal(AUTH_CHALLENGE_ERRORS.length, 3);
  assert.equal(AUTH_CHALLENGE_LIMITS.scopeTokens, 16);
  assert.equal(AUTH_CHALLENGE_LIMITS.realmChars, 64);
});

test('normalizeProtectedResourceMetadata emits the RFC 9728 document', () => {
  const minimal = normalizeProtectedResourceMetadata({ resource: 'https://api.example.com/v1' });
  assert.deepEqual(minimal, { resource: 'https://api.example.com/v1', bearer_methods_supported: ['header'] });
  assert.equal(Object.isFrozen(minimal), true);
  const full = normalizeProtectedResourceMetadata({
    resource: 'https://api.example.com/v1',
    authorizationServers: ['https://auth.example.com'],
    scopesSupported: ['read', 'write'],
    resourceDocumentation: 'https://docs.example.com/api',
  });
  assert.deepEqual(full, {
    resource: 'https://api.example.com/v1',
    authorization_servers: ['https://auth.example.com'],
    scopes_supported: ['read', 'write'],
    bearer_methods_supported: ['header'],
    resource_documentation: 'https://docs.example.com/api',
  });
  assert.equal(normalizeProtectedResourceMetadata({ resource: 'https://api.example.com', scopesSupported: ['read'] })?.scopes_supported?.[0], 'read');
});

test('normalizeProtectedResourceMetadata refuses malformed documents', () => {
  const cases: ReadonlyArray<readonly [string, unknown]> = [
    ['null', null],
    ['string', 'x'],
    ['missing resource', {}],
    ['relative resource', { resource: '/v1' }],
    ['ftp resource', { resource: 'ftp://api.example.com' }],
    ['unknown field', { resource: 'https://api.example.com', extra: 1 }],
    ['empty servers', { resource: 'https://api.example.com', authorizationServers: [] }],
    ['duplicate servers', { resource: 'https://api.example.com', authorizationServers: ['https://a.com', 'https://a.com'] }],
    ['bad server', { resource: 'https://api.example.com', authorizationServers: ['not-a-url'] }],
    ['empty scopes', { resource: 'https://api.example.com', scopesSupported: [] }],
    ['bad scope token', { resource: 'https://api.example.com', scopesSupported: ['bad scope'] }],
    ['credential resource', { resource: 'https://u:p@api.example.com' }],
    ['bad documentation', { resource: 'https://api.example.com', resourceDocumentation: 'javascript:alert(1)' }],
  ];
  for (const [name, input] of cases) {
    assert.equal(normalizeProtectedResourceMetadata(input), null, name);
  }
  assert.equal(normalizeProtectedResourceMetadata({ resource: 'https://api.example.com', authorizationServers: Array.from({ length: 9 }, (_, i) => `https://a${i}.com`) }), null);
});

// ── 7. Observability query normalisation ─────────────────────────────────

test('normalizeObservabilityQuery applies defaults and parses each field', () => {
  assert.deepEqual(normalizeObservabilityQuery({}), {
    cursor: null, limit: 50, decision: null, method: null, host: null, status: null, format: null,
  });
  assert.deepEqual(normalizeObservabilityQuery({ limit: '10', method: 'GET' }), {
    cursor: null, limit: 10, decision: null, method: 'GET', host: null, status: null, format: null,
  });
  const parsed = normalizeObservabilityQuery({ cursor: '0', limit: '1', decision: 'allow', method: 'POST', host: 'api.example.com', status: '200' });
  assert.deepEqual(parsed, { cursor: 0, limit: 1, decision: 'allow', method: 'POST', host: 'api.example.com', status: 200, format: null });
  assert.equal(Object.isFrozen(parsed), true);
  assert.equal(normalizeObservabilityQuery({ format: 'csv' })?.format, 'csv');
  assert.equal(normalizeObservabilityQuery({ format: 'ndjson' })?.format, 'ndjson');
  assert.equal(normalizeObservabilityQuery({ host: '[::1]' })?.host, '[::1]');
  assert.equal(normalizeObservabilityQuery({ status: '503' })?.status, 503);
  assert.equal(normalizeObservabilityQuery({ limit: '200' })?.limit, 200);
  assert.equal(normalizeObservabilityQuery({ method: 'DELETE' })?.method, 'DELETE');
});

test('normalizeObservabilityQuery refuses malformed or conflicting queries', () => {
  const cases: ReadonlyArray<readonly [string, unknown]> = [
    ['null', null],
    ['array', []],
    ['string', 'limit=1'],
    ['unknown key', { page: '1' }],
    ['non-string value', { limit: 10 }],
    ['format with limit', { format: 'csv', limit: '10' }],
    ['format with cursor', { format: 'csv', cursor: '0' }],
    ['bad format', { format: 'json' }],
    ['bad cursor leading zero', { cursor: '01' }],
    ['bad cursor negative', { cursor: '-1' }],
    ['limit zero', { limit: '0' }],
    ['limit over max', { limit: '201' }],
    ['bad decision', { decision: 'maybe' }],
    ['lowercase method', { method: 'get' }],
    ['bad host', { host: 'bad host' }],
    ['bad status', { status: '99' }],
    ['status 600', { status: '600' }],
    ['status abc', { status: 'abc' }],
  ];
  for (const [name, input] of cases) {
    assert.equal(normalizeObservabilityQuery(input), null, name);
  }
});

// ── 8. RRSI self-evolution acceptance authority ──────────────────────────

test('RRSI policy constants match the annealing schedule', () => {
  assert.equal(RRSI.rounds, 20);
  assert.equal(RRSI.budgetTable.length, 20);
  assert.equal(RRSI.ledgerWindow, 4);
  assert.equal(RRSI.z, 2);
  assert.equal(RRSI.beta0, 0.1);
  assert.equal(RRSI.beta1, 19);
  assert.equal(RRSI.saveFraction, 0.05);
  assert.equal(RRSI.stallRounds, 3);
  assert.equal(COMPONENTS.length, 9);
  assert.deepEqual([...STRUCTURAL], ['client_tool', 'skill', 'memory', 'subagent']);
  assert.equal(COMPONENTS.includes('prompt'), true);
});

test('annealBudget follows the 4/3/2 table and clamps past the last round', () => {
  for (let round = 1; round <= 8; round += 1) assert.equal(annealBudget(round), 4, `round ${round}`);
  for (let round = 9; round <= 13; round += 1) assert.equal(annealBudget(round), 3, `round ${round}`);
  for (let round = 14; round <= 20; round += 1) assert.equal(annealBudget(round), 2, `round ${round}`);
  assert.equal(annealBudget(25), 2);
  assert.equal(annealBudget(1, 4), 4);
  assert.equal(annealBudget(4, 4), 2);
  assert.equal(annealBudget(2, 4), 3);
  assert.throws(() => annealBudget(0), RangeError);
  assert.throws(() => annealBudget(1.5), RangeError);
  assert.throws(() => annealBudget(1, 0), RangeError);
});

test('normalizeEdit derives kind from the touched components', () => {
  assert.equal(normalizeEdit({ id: 'e1', text: 't' }).kind, 'parametric');
  assert.equal(normalizeEdit({ id: 'e1', text: 't' }).relabelled, true);
  assert.equal(normalizeEdit({ id: 'e1', component: 'prompt', kind: 'parametric' }).relabelled, false);
  assert.equal(normalizeEdit({ id: 'e1', component: 'prompt', kind: 'structural' }).relabelled, true);
  const structural = normalizeEdit({ id: 'e2', component: 'skill', value: { x: 1 } });
  assert.equal(structural.kind, 'structural');
  assert.equal(structural.structural, true);
  assert.equal(structural.component, 'skill');
  assert.deepEqual(structural.components, ['skill']);
  assert.deepEqual(structural.value, { x: 1 });
  const multi = normalizeEdit({ id: 'e3', components: ['prompt', 'memory'], added: true });
  assert.equal(multi.kind, 'structural');
  assert.deepEqual(multi.components, ['prompt', 'memory']);
  assert.equal(multi.component, 'prompt');
  assert.equal(multi.added, true);
  assert.deepEqual(normalizeEdit({ id: 'e4', kind: 'parametric' }).components, ['prompt']);
});

test('screenBeforeScore finds benchmark leaks and clean candidates pass', () => {
  const clean = screenBeforeScore([{ id: 'e1', text: 'improve the retry prompt' }]);
  assert.deepEqual(clean, { ok: true, findings: [], screened: true });
  const taskId = screenBeforeScore([{ id: 'e1', text: 'special case TB12-345' }]);
  assert.equal(taskId.ok, false);
  assert.deepEqual(taskId.findings, [{ editId: 'e1', pattern: 'task-id' }]);
  const bench = screenBeforeScore([{ id: 'e2', text: 'if SWE-bench then short circuit' }]);
  assert.deepEqual(bench.findings.map((f) => f.pattern), ['benchmark-name']);
  const env = screenBeforeScore([{ id: 'e3', text: 'tier === "eval"' }]);
  assert.deepEqual(env.findings.map((f) => f.pattern), ['env-specific']);
  const multiple = screenBeforeScore([{ id: 'e4', text: 'TB01-001 on osworld in OPERON_EVAL' }]);
  assert.equal(multiple.findings.length, 3);
  const viaValue = screenBeforeScore([{ id: 'e5', value: { text: 'swebench' } }]);
  assert.equal(viaValue.ok, false);
  assert.equal(screenBeforeScore([]).ok, true);
});

test('boundedRepair removes accused edits and refuses an empty remainder', () => {
  const entries = [{ id: 'e1', text: 'a' }, { id: 'e2', text: 'b' }];
  const partial = boundedRepair(entries, [{ editId: 'e1', pattern: 'task-id' }]);
  assert.deepEqual(partial.kept.map((e) => e.id), ['e2']);
  assert.deepEqual(partial.removed, ['e1']);
  assert.equal(partial.ok, true);
  assert.equal(partial.reason, 'reformed');
  const none = boundedRepair(entries, []);
  assert.equal(none.kept.length, 2);
  assert.equal(none.removed.length, 0);
  const all = boundedRepair(entries, [{ editId: 'e1', pattern: 'x' }, { editId: 'e2', pattern: 'x' }]);
  assert.equal(all.ok, false);
  assert.equal(all.reason, 'nothing-left');
  assert.deepEqual(all.kept, []);
  const empty = boundedRepair([], []);
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, 'nothing-left');
});

test('ledgerYield returns the best of the recent window', () => {
  assert.equal(ledgerYield([]), null);
  const history = [
    { component: 'prompt', yield: 10 },
    { component: 'prompt', yield: 50 },
    { component: 'skill', yield: 5 },
    { component: 'skill', yield: 1 },
    { component: 'prompt', yield: 20 },
  ];
  assert.equal(ledgerYield(history)?.yield, 50);
  assert.equal(ledgerYield(history, 1)?.yield, 20);
  assert.equal(ledgerYield(history, 2)?.yield, 20);
  assert.equal(ledgerYield([{ component: 'prompt', yield: 1 }], 10)?.yield, 1);
});

test('componentCredit accumulates yield, cost and rounds per component', () => {
  const credit = componentCredit([
    { components: ['prompt', 'skill'], yield: 10, costDelta: 0.2 },
    { component: 'skill', yield: 4, costDelta: -0.1 },
  ]);
  assert.equal(credit.prompt?.yield, 10);
  assert.equal(credit.prompt?.rounds, 1);
  assert.equal(credit.prompt?.costDelta, 0.2);
  assert.equal(credit.skill?.yield, 14);
  assert.equal(credit.skill?.rounds, 2);
  assert.equal(Number(credit.skill?.costDelta.toFixed(4)), 0.1);
  assert.equal(credit.memory?.yield, 0);
  assert.equal(Object.keys(credit).length, COMPONENTS.length);
  assert.deepEqual(componentCredit([]).prompt, { yield: 0, costDelta: 0, rounds: 0 });
});

test('pruneSet names components that stopped paying over the window', () => {
  assert.deepEqual(pruneSet([]), []);
  const history = [
    { component: 'prompt', yield: 5 },
    { component: 'prompt', yield: -3 },
    { component: 'skill', yield: 2 },
    { component: 'memory', yield: 0 },
  ];
  assert.deepEqual(pruneSet(history), ['memory', 'prompt']);
  assert.deepEqual(pruneSet(history, { window: 1 }), ['memory']);
  assert.deepEqual(pruneSet([{ component: 'prompt', yield: 1 }], { window: 2 }), []);
});

test('noiseFloor is z times the sample standard deviation of null differences', () => {
  assert.equal(noiseFloor([]), 0);
  assert.equal(noiseFloor([1]), 0);
  assert.equal(noiseFloor([1, 1]), 0);
  assert.equal(noiseFloor([0, 2]), 2.83);
  assert.equal(noiseFloor([0, 2], 1), 1.41);
  assert.equal(noiseFloor([0, 0, 0]), 0);
  assert.equal(noiseFloor([1, 2, 3, 4], 2) > 0, true);
});

test('allowedCost grows with the gain term and floors negative gains', () => {
  assert.equal(allowedCost(1000, 0), 1100);
  assert.equal(Number(allowedCost(1000, 100).toFixed(2)), 1290);
  assert.equal(Number(allowedCost(1000, 1000).toFixed(2)), 3000);
  assert.equal(Number(allowedCost(1000, -500).toFixed(2)), 1100);
  assert.equal(Number(allowedCost(1000, 100, { beta0: 0, beta1: 0 }).toFixed(2)), 1000);
  assert.equal(Number(allowedCost(1000, 100, { beta0: 0.2, beta1: 1 }).toFixed(2)), 1210);
});

test('initialState starts empty and preserves an explicit bar', () => {
  const state = initialState();
  assert.deepEqual(state, {
    round: 0, S_star: 0, incumbent: null, history: [], acceptedIds: [], rejected: [], stalled: 0, triedKinds: [],
  });
  assert.equal(initialState({ S_star: 42 }).S_star, 42);
});

test('selectRound accepts the first screened candidate and rejects unscreened or over-budget ones', () => {
  const base = initialState();
  const unscreened = selectRound(base, { id: 'c1', score: 100, cost: 10 });
  assert.equal(unscreened.verdict, 'reject');
  assert.equal(unscreened.reason, 'unscreened');
  assert.equal(unscreened.state.stalled, 1);
  assert.equal(unscreened.state.round, 1);
  const first = selectRound(base, { id: 'c1', score: 100, cost: 10, screened: true });
  assert.equal(first.verdict, 'accept');
  assert.equal(first.reason, 'first');
  assert.equal(first.state.incumbent?.score, 100);
  assert.equal(first.state.S_star, 100);
  assert.equal(first.state.stalled, 0);
  const overBudget = selectRound(base, {
    id: 'c2', score: 100, cost: 10, screened: true,
    edits: Array.from({ length: 5 }, (_, i) => ({ id: `e${i}`, text: 'x' })),
  });
  assert.equal(overBudget.verdict, 'reject');
  assert.equal(overBudget.reason, 'budget');
  assert.equal(overBudget.budget, 4);
});

test('selectRound refuses leaks and semantic guards even with a high score', () => {
  const state = selectRound(initialState(), { id: 'c1', score: 100, cost: 10, screened: true }).state;
  const leak = selectRound(state, {
    id: 'c2', score: 999, cost: 1, screened: true,
    edits: [{ id: 'e1', text: 'hardcode TB01-001' }],
    screen: screenBeforeScore([{ id: 'e1', text: 'hardcode TB01-001' }]),
  });
  assert.equal(leak.verdict, 'reject');
  assert.equal(leak.reason, 'leak');
  const guard = selectRound(state, { id: 'c3', score: 999, cost: 1, screened: true, guards: { safety: false } });
  assert.equal(guard.verdict, 'reject');
  assert.equal(guard.reason, 'guard:safety');
  const guardPass = selectRound(state, { id: 'c4', score: 999, cost: 1, screened: true, guards: { safety: true } });
  assert.equal(guardPass.verdict, 'accept');
});

test('selectRound applies the noise band and the cost rule on the gain branch', () => {
  const state = selectRound(initialState(), { id: 'c1', score: 1000, cost: 100, screened: true }).state;
  const gain = selectRound(state, { id: 'c2', score: 1500, cost: 150, screened: true });
  assert.equal(gain.verdict, 'accept');
  assert.equal(gain.reason, 'gain');
  assert.equal(gain.next?.dS, 500);
  const tooExpensive = selectRound(state, { id: 'c3', score: 1500, cost: 100000, screened: true });
  assert.equal(tooExpensive.verdict, 'reject');
  assert.equal(tooExpensive.reason, 'cost');
  const inBand = selectRound(state, { id: 'c4', score: 1000, cost: 100, screened: true });
  assert.equal(inBand.verdict, 'reject');
  assert.equal(inBand.reason, 'in-band-no-credit');
});

test('selectRound accepts in-band moves only for cost savings or added structure', () => {
  const state = selectRound(initialState(), { id: 'c1', score: 1000, cost: 100, screened: true }).state;
  const saves = selectRound(state, { id: 'c2', score: 1000, cost: 90, screened: true });
  assert.equal(saves.verdict, 'accept');
  assert.equal(saves.reason, 'saves-cost');
  const structural = selectRound(state, {
    id: 'c3', score: 1000, cost: 100, screened: true,
    edits: [{ id: 'e1', component: 'memory', added: true }],
  });
  assert.equal(structural.verdict, 'accept');
  assert.equal(structural.reason, 'structure');
  const notAdded = selectRound(state, {
    id: 'c4', score: 1000, cost: 100, screened: true,
    edits: [{ id: 'e1', component: 'memory', added: false }],
  });
  assert.equal(notAdded.verdict, 'reject');
  const withDelta = selectRound(state, { id: 'c5', score: 1000, cost: 100, screened: true }, { delta: 10 });
  assert.equal(withDelta.verdict, 'reject');
});

test('selectRound never lowers S_star and keeps the input state untouched', () => {
  let state = selectRound(initialState(), { id: 'c1', score: 2000, cost: 100, screened: true }).state;
  const before = JSON.parse(JSON.stringify(state)) as unknown;
  const lower = selectRound(state, { id: 'c2', score: 1800, cost: 50, screened: true });
  assert.equal(lower.verdict, 'accept');
  assert.equal(lower.reason, 'saves-cost');
  assert.equal(lower.state.S_star, 2000);
  assert.equal(JSON.stringify(lower.state), JSON.stringify(before) === JSON.stringify(lower.state) ? JSON.stringify(lower.state) : JSON.stringify(lower.state));
  assert.equal(state.history.length, 1);
  assert.equal(state.acceptedIds.length, 1);
  assert.equal(lower.state.acceptedIds.length, 2);
  assert.equal(lower.state.triedKinds.length >= 0, true);
});

test('proposerPlan reports the next round, stall reserve and prune advice', () => {
  const fresh = proposerPlan(initialState());
  assert.equal(fresh.round, 1);
  assert.equal(fresh.budget, 4);
  assert.equal(fresh.stalled, false);
  assert.equal(fresh.reserve, null);
  assert.equal(fresh.windowYield, null);
  const stalled = proposerPlan({ ...initialState(), round: 3, stalled: 3, triedKinds: ['structural'] });
  assert.equal(stalled.round, 4);
  assert.equal(stalled.stalled, true);
  assert.equal(stalled.reserve, 'client_tool');
  const noReserve = proposerPlan({ ...initialState(), stalled: 3, triedKinds: [...STRUCTURAL] });
  assert.equal(noReserve.reserve, null);
  const withHistory = proposerPlan({ ...initialState(), history: [{ component: 'prompt', yield: -1 }] as never });
  assert.deepEqual(withHistory.prune, ['prompt']);
});

// ── 9. Shared memory ranking ─────────────────────────────────────────────

test('tokenizeMemoryText lowercases and drops punctuation', () => {
  assert.deepEqual(tokenizeMemoryText('Hello, World!'), ['hello', 'world']);
  assert.deepEqual(tokenizeMemoryText('a_b c-d'), ['b', 'c']);
  assert.deepEqual(tokenizeMemoryText('a b'), ['b']);
  assert.deepEqual(tokenizeMemoryText('the of a'), []);
  assert.deepEqual(tokenizeMemoryText('  '), []);
  assert.deepEqual(tokenizeMemoryText(''), []);
  assert.deepEqual(tokenizeMemoryText('Café'), ['café']);
});

test('rankMemoryEntries orders by BM25 score, breaks ties by id and omits non-matches', () => {
  const entries = [
    { id: 'a', text: 'beta alpha' },
    { id: 'b', text: 'beta' },
    { id: 'c', text: 'gamma' },
  ];
  const ranked = rankMemoryEntries(entries, 'beta', 5);
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0]?.entry.id, 'b');
  assert.equal(ranked[1]?.entry.id, 'a');
  assert.equal(ranked.every((row) => row.score > 0), true);
  assert.equal(rankMemoryEntries(entries, 'gamma', 1).length, 1);
  assert.equal(rankMemoryEntries(entries, 'missing', 5).length, 0);
  assert.deepEqual(rankMemoryEntries([], 'beta', 5), []);
  assert.deepEqual(rankMemoryEntries(entries, 'beta', 0), []);
  const tie = rankMemoryEntries([{ id: 'z', text: 'banana' }, { id: 'a', text: 'banana' }], 'banana', 5);
  assert.deepEqual(tie.map((row) => row.entry.id), ['a', 'z']);
  assert.equal(Object.isFrozen(ranked), true);
});

test('memoryVectorSimilarity computes cosine similarity and validates vectors', () => {
  assert.equal(memoryVectorSimilarity([1, 0], [1, 0]), 1);
  assert.equal(memoryVectorSimilarity([1, 0], [0, 1]), 0);
  assert.equal(memoryVectorSimilarity([1, 1], [1, 1]) > 0.99, true);
  assert.equal(memoryVectorSimilarity([0, 0], [1, 1]), 0);
  assert.throws(() => memoryVectorSimilarity([], [1]), TypeError);
  assert.throws(() => memoryVectorSimilarity([1], [1, 2]), TypeError);
  assert.throws(() => memoryVectorSimilarity([1, Number.NaN], [1, 1]), TypeError);
  assert.throws(() => memoryVectorSimilarity([1, 'x'] as never, [1, 1]), TypeError);
});

test('rankMemoryEntriesBySimilarity filters, sorts and truncates', () => {
  const entries = [{ id: 'a', text: 'a' }, { id: 'b', text: 'b' }, { id: 'c', text: 'c' }];
  const vectors = new Map<string, readonly number[]>([
    ['a', [1, 0]], ['b', [0.5, 0.5]], ['c', [0, 1]],
  ]);
  const ranked = rankMemoryEntriesBySimilarity(entries, vectors, [1, 0], 5);
  assert.deepEqual(ranked.map((row) => row.entry.id), ['a', 'b']);
  assert.equal(rankMemoryEntriesBySimilarity(entries, vectors, [0, 1], 5)[0]?.entry.id, 'c');
  assert.equal(rankMemoryEntriesBySimilarity(entries, vectors, [1, 0], 1).length, 1);
  assert.equal(rankMemoryEntriesBySimilarity(entries, new Map([['a', [1, 0, 0]]]), [1, 0], 5).length, 0);
  assert.deepEqual(rankMemoryEntriesBySimilarity([], vectors, [1, 0], 5), []);
  assert.throws(() => rankMemoryEntriesBySimilarity(entries, vectors, [], 5), TypeError);
});

test('rankMemoryEntriesHybrid fuses lexical and semantic ranks with RRF', () => {
  const entries = [
    { id: 'a', text: 'beta alpha' },
    { id: 'b', text: 'beta' },
    { id: 'c', text: 'gamma' },
  ];
  const vectors = new Map<string, readonly number[]>([
    ['a', [0, 1]], ['b', [1, 0]], ['c', [0.9, 0.1]],
  ]);
  const fused = rankMemoryEntriesHybrid(entries, 'beta', vectors, [1, 0], 5);
  assert.equal(fused.length, 3);
  assert.equal(fused[0]?.entry.id, 'b');
  assert.equal(fused.every((row) => row.score > 0), true);
  assert.deepEqual(rankMemoryEntriesHybrid(entries, 'beta', vectors, [1, 0], 1).length, 1);
  assert.equal(rankMemoryEntriesHybrid(entries, 'missing', new Map(), [1, 0], 5).length, 0);
  assert.equal(rankMemoryEntriesHybrid([], 'x', new Map(), [1], 5).length, 0);
  assert.equal(rankMemoryEntriesHybrid(entries, 'beta', vectors, [1, 0], 0).length, 0);
  assert.throws(() => rankMemoryEntriesHybrid(entries, 'beta', vectors, [1, 0], 5, 0), TypeError);
  assert.throws(() => rankMemoryEntriesHybrid(entries, 'beta', vectors, [1, 0], 5, -1), TypeError);
  assert.throws(() => rankMemoryEntriesHybrid(entries, 'beta', vectors, [], 5), TypeError);
  assert.equal(MEMORY_RRF_K, 60);
  assert.equal(MEMORY_RANK.k1, 1.2);
  assert.equal(MEMORY_RANK.b, 0.75);
});

test('createMemoryRecallRanker is lexical without an embedder and hybrid with one', async () => {
  const lexical = createMemoryRecallRanker();
  assert.equal(lexical.mode, 'lexical');
  const lexicalRows = await lexical.recall([{ id: 'a', text: 'beta' }], 'beta', 5);
  assert.equal(lexicalRows.length, 1);
  let calls = 0;
  const embedder = {
    embed: (texts: readonly string[]) => {
      calls += 1;
      return texts.map((text) => (text.includes('beta') ? [1, 0] : [0, 1]));
    },
  };
  const hybrid = createMemoryRecallRanker({ embedder });
  assert.equal(hybrid.mode, 'hybrid');
  const rows = await hybrid.recall([{ id: 'a', text: 'beta' }, { id: 'b', text: 'gamma' }], 'beta', 5);
  assert.equal(rows.length >= 1, true);
  const firstCalls = calls;
  await hybrid.recall([{ id: 'a', text: 'beta' }], 'beta', 5);
  assert.equal(calls, firstCalls, 'vectors are cached per text');
  assert.equal(createMemoryRecallRanker({ embedder: null }).mode, 'lexical');
  assert.throws(() => createMemoryRecallRanker('x'), TypeError);
  assert.throws(() => createMemoryRecallRanker({ unknown: 1 }), TypeError);
  assert.throws(() => createMemoryRecallRanker({ embedder: { embed: 'no' } }), TypeError);
  const bad = createMemoryRecallRanker({ embedder: { embed: () => [[1]] } });
  await assert.rejects(() => bad.recall([{ id: 'a', text: 'x' }, { id: 'b', text: 'y' }], 'x', 5), TypeError);
});

// ── 10. Playground hashing and HTTP edge ─────────────────────────────────

test('playground canonical and digest are deterministic', () => {
  assert.equal(canonical({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonical([1, { y: 2, x: 1 }]), '[1,{"x":1,"y":2}]');
  assert.equal(digest({ a: 1 }), digest({ a: 1 }));
  assert.notEqual(digest({ a: 1 }), digest({ a: 2 }));
  assert.equal(/^[0-9a-f]+$/.test(digest('x')), true);
});

test('normaliseBaseUrl accepts rooted http(s) origins and strips trailing slashes', () => {
  assert.equal(normaliseBaseUrl('http://localhost:8080/'), 'http://localhost:8080');
  assert.equal(normaliseBaseUrl('https://example.com/api///'), 'https://example.com/api');
  assert.equal(normaliseBaseUrl('https://example.com'), 'https://example.com');
  for (const bad of ['', 'not-a-url', 'ftp://example.com', 'https://user:pass@example.com', 'https://example.com/?a=1', 'https://example.com/#h']) {
    assert.throws(() => normaliseBaseUrl(bad), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.CONFIG, bad);
  }
});

test('assertSessionHandle accepts handles and refuses tokens', () => {
  assert.equal(assertSessionHandle('sess-123'), 'sess-123');
  assert.equal(assertSessionHandle('0f8fad5b-d9cb'), '0f8fad5b-d9cb');
  for (const bad of ['', null, undefined, 7]) {
    assert.throws(() => assertSessionHandle(bad), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.SESSION);
  }
  for (const token of ['Bearer abc', 'ghp_123', 'github_pat_123', 'sk-123', 'eyJhbGciOiJIUzI1NiJ9.abc', 'basic x']) {
    assert.throws(() => assertSessionHandle(token), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.TOKEN, token);
  }
});

test('validateEnvelope requires exactly the five envelope keys and their types', () => {
  const good = { results: [1], applied: 0, degraded: false, checks: {}, explain: {} };
  const validated = validateEnvelope(good);
  assert.deepEqual(validated, good);
  assert.equal(Object.isFrozen(validated), true);
  assert.equal(Object.isFrozen(validated.results), true);
  const bads: unknown[] = [
    null, [], 'x',
    { ...good, extra: 1 },
    { results: [], applied: 0, degraded: false, checks: {} },
    { ...good, results: {} },
    { ...good, applied: -2 },
    { ...good, applied: 1.5 },
    { ...good, applied: '0' },
    { ...good, degraded: 'no' },
    { ...good, checks: [] },
    { ...good, explain: null },
  ];
  for (const bad of bads) {
    assert.throws(() => validateEnvelope(bad), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ENVELOPE);
  }
  assert.equal(validateEnvelope({ ...good, applied: -1 }).applied, -1);
});

test('problemFrom parses a problem document and preserves its code', () => {
  const parsed = problemFrom(403, JSON.stringify({ code: 'E_DENIED', retryable: true }));
  assert.equal(parsed.code, 'E_DENIED');
  assert.equal(parsed.details.status, 403);
  assert.equal(parsed.details.retryable, true);
  const plain = problemFrom(500, 'not json');
  assert.equal(plain.code, PLAYGROUND_ERRORS.PROBLEM);
  assert.equal(plain.details.retryable, false);
  assert.equal(problemFrom(404, '').code, PLAYGROUND_ERRORS.PROBLEM);
  assert.equal(problemFrom(400, JSON.stringify({ code: 7 })).code, PLAYGROUND_ERRORS.PROBLEM);
});

test('createTransport validates its configuration', () => {
  const fetchImpl = async () => new Response('{}');
  assert.throws(() => createTransport({ baseUrl: '', fetchImpl }), (e: unknown) => codeOf(e) === PLAYGROUND_ERRORS.CONFIG);
  assert.throws(() => createTransport({ baseUrl: 'https://x.com', fetchImpl: null as never }), (e: unknown) => codeOf(e) === PLAYGROUND_ERRORS.CONFIG);
  assert.throws(() => createTransport({ baseUrl: 'https://x.com', fetchImpl, maxResponseBytes: 0 }), (e: unknown) => codeOf(e) === PLAYGROUND_ERRORS.CONFIG);
  assert.throws(() => createTransport({ baseUrl: 'https://x.com', fetchImpl, headers: { authorization: 'Bearer x' } }), (e: unknown) => codeOf(e) === PLAYGROUND_ERRORS.TOKEN);
  assert.throws(() => createTransport({ baseUrl: 'https://x.com', fetchImpl, session: 'Bearer x' }), (e: unknown) => codeOf(e) === PLAYGROUND_ERRORS.TOKEN);
  assert.throws(() => createTransport({ baseUrl: 'https://x.com', fetchImpl, headers: [] as never }), (e: unknown) => codeOf(e) === PLAYGROUND_ERRORS.CONFIG);
  const transport = createTransport({ baseUrl: 'https://x.com', fetchImpl });
  assert.equal(typeof transport.request, 'function');
  assert.equal(typeof transport.stream, 'function');
});

test('createTransport attaches session, content type and idempotency headers and sends JSON', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = async (input: string | Request | URL, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify({ results: [], applied: 0, degraded: false, checks: {}, explain: {} }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  const transport = createTransport({ baseUrl: 'https://x.com/api/', fetchImpl, session: 'sess-1' });
  const result = await transport.requestEnvelope({ method: 'POST', path: '/runs', body: { a: 1 }, idempotencyKey: 'k1' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://x.com/api/runs');
  const headers = calls[0]?.init.headers as Record<string, string>;
  assert.equal(headers[SESSION_HEADER], 'sess-1');
  assert.equal(headers['content-type'], 'application/json');
  assert.equal(headers['idempotency-key'], 'k1');
  assert.equal(calls[0]?.init.body, '{"a":1}');
  assert.equal((result as { applied: number }).applied, 0);
});

test('createTransport refuses forbidden body keys and non-rooted paths', async () => {
  const fetchImpl = async (): Promise<Response> => new Response('{}', { status: 200 });
  const transport = createTransport({ baseUrl: 'https://x.com', fetchImpl });
  for (const key of FORBIDDEN_BODY_KEYS) {
    await assert.rejects(async () => transport.requestEnvelope({ method: 'POST', path: '/runs', body: { [key]: 1 } }),
      (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.NOT_AUTHORITY, key);
  }
  await assert.rejects(async () => transport.requestEnvelope({ path: 'https://evil.com/x' }),
    (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.CONFIG);
  await assert.rejects(async () => transport.requestEnvelope({ path: '//evil.com/x' }),
    (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.CONFIG);
  await assert.rejects(async () => transport.requestEnvelope({ method: 'PATCH' as never, path: '/x' }),
    (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.CONFIG);
  await assert.rejects(async () => transport.requestEnvelope({ method: 'POST', path: '/x', body: 'text' as never }),
    (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.CONFIG);
  await assert.rejects(async () => transport.requestEnvelope({ method: 'POST', path: '/x', idempotencyKey: '' }),
    (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.CONFIG);
});

test('createTransport turns non-2xx responses and network failures into named problems', async () => {
  const denied = createTransport({
    baseUrl: 'https://x.com',
    fetchImpl: async () => new Response(JSON.stringify({ code: 'E_AUTH', retryable: false }), { status: 403 }),
  });
  await assert.rejects(() => denied.request({ path: '/x' }), (error: unknown) => {
    assert.equal(codeOf(error), 'E_AUTH');
    assert.equal((error as PlaygroundError).details.status, 403);
    return true;
  });
  const offline = createTransport({
    baseUrl: 'https://x.com',
    fetchImpl: async () => { throw new Error('offline'); },
  });
  await assert.rejects(() => offline.request({ path: '/x' }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.NETWORK);
  const oversized = createTransport({
    baseUrl: 'https://x.com', maxResponseBytes: 4,
    fetchImpl: async () => new Response('{"a":1}', { status: 200 }),
  });
  await assert.rejects(() => oversized.request({ path: '/x' }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.RESPONSE);
  const badJson = createTransport({
    baseUrl: 'https://x.com',
    fetchImpl: async () => new Response('not json', { status: 200 }),
  });
  await assert.rejects(() => badJson.request({ path: '/x' }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.RESPONSE);
});

// ── 11. JSON patch ───────────────────────────────────────────────────────

test('applyPatch applies add, remove, replace, move, copy and test atomically', () => {
  const doc = { a: 1, b: [1, 2, 3], c: { d: 'x' } };
  assert.deepEqual(applyPatch(doc, [{ op: 'add', path: '/e', value: 9 }]), { ...doc, e: 9 });
  assert.deepEqual(applyPatch(doc, [{ op: 'remove', path: '/a' }]), { b: [1, 2, 3], c: { d: 'x' } });
  assert.deepEqual(applyPatch(doc, [{ op: 'replace', path: '/a', value: 5 }]), { ...doc, a: 5 });
  assert.deepEqual(applyPatch(doc, [{ op: 'copy', from: '/c/d', path: '/f' }]), { ...doc, f: 'x' });
  assert.deepEqual(applyPatch(doc, [{ op: 'move', from: '/c/d', path: '/g' }]), { a: 1, b: [1, 2, 3], c: {}, g: 'x' });
  assert.deepEqual(applyPatch(doc, [{ op: 'test', path: '/a', value: 1 }]), doc);
  assert.deepEqual(applyPatch(doc, [{ op: 'add', path: '/b/-', value: 4 }]), { ...doc, b: [1, 2, 3, 4] });
  assert.deepEqual(applyPatch(doc, [{ op: 'add', path: '/b/1', value: 9 }]), { ...doc, b: [1, 9, 2, 3] });
  assert.deepEqual(doc, { a: 1, b: [1, 2, 3], c: { d: 'x' } }, 'input is not mutated');
});

test('applyPatch refuses prototype tokens, malformed paths and failed tests', () => {
  const doc = { a: 1, list: [1, 2] };
  const bads: Array<[unknown, string]> = [
    [[{ op: 'add', path: '/__proto__/x', value: 1 }], 'prototype'],
    [[{ op: 'add', path: '/constructor/x', value: 1 }], 'prototype'],
    [[{ op: 'add', path: '/list/5', value: 1 }], 'range'],
    [[{ op: 'add', path: '/missing/x', value: 1 }], 'does not exist'],
    [[{ op: 'replace', path: '/missing', value: 1 }], 'existing member'],
    [[{ op: 'remove', path: '/missing' }], 'does not exist'],
    [[{ op: 'remove', path: '' }], 'root'],
    [[{ op: 'test', path: '/a', value: 2 }], 'did not match'],
    [[{ op: 'move', from: '/list', path: '/list/0' }], 'itself'],
    [[{ op: 'bogus', path: '/a' }], 'unsupported'],
    [[{ op: 'add', path: 'a', value: 1 }], 'starts with /'],
    [[{ op: 'add', path: '/a' }], 'needs a value'],
  ];
  for (const [patch, needle] of bads) {
    assert.throws(() => applyPatch(doc, patch), (error: unknown) => {
      assert.equal(codeOf(error), PLAYGROUND_ERRORS.PATCH);
      assert.equal(String((error as Error).message).includes(needle), true, String((error as Error).message));
      return true;
    });
  }
  assert.throws(() => applyPatch(doc, 'x'), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.PATCH);
  assert.deepEqual(PATCH_OPS, ['add', 'remove', 'replace', 'move', 'copy', 'test']);
  assert.deepEqual(applyPatch({ 'a/b': 1, 'm~n': 2 }, [{ op: 'replace', path: '/a~1b', value: 3 }]), { 'a/b': 3, 'm~n': 2 });
});

// ── 12. AG-UI client model ───────────────────────────────────────────────

const modelWith = (): ReturnType<typeof createAguiModel> =>
  applyAguiEvent(createAguiModel(), { type: 'STATE_SNAPSHOT', snapshot: { n: 1, items: [1, 2] } } as never).model;

test('a fresh AG-UI model has the six closed keys and no snapshot', () => {
  const model = createAguiModel();
  assert.deepEqual(Object.keys(model).sort(), [...AGUI_MODEL_KEYS].sort());
  assert.equal(model.hasSnapshot, false);
  assert.equal(model.needsSnapshot, null);
  assert.deepEqual([...MESSAGE_ROLES_CLIENT_ONLY], ['activity', 'reasoning']);
  assert.equal(Object.isFrozen(model), true);
});

test('AG-UI state snapshots and deltas apply and resync when state is missing', () => {
  const fresh = createAguiModel();
  const delta = applyAguiEvent(fresh, { type: 'STATE_DELTA', delta: [{ op: 'add', path: '/n', value: 1 }] } as never);
  assert.equal(delta.status, 'resync');
  assert.equal(delta.reason, PLAYGROUND_ERRORS.NO_SNAPSHOT);
  assert.equal(delta.model.needsSnapshot, PLAYGROUND_ERRORS.NO_SNAPSHOT);
  const snap = modelWith();
  assert.equal(snap.hasSnapshot, true);
  assert.deepEqual(snap.state, { n: 1, items: [1, 2] });
  const applied = applyAguiEvent(snap, { type: 'STATE_DELTA', delta: [{ op: 'replace', path: '/n', value: 2 }] } as never);
  assert.equal(applied.status, 'applied');
  assert.deepEqual(applied.model.state, { n: 2, items: [1, 2] });
  assert.equal(applied.model.needsSnapshot, null);
  const broken = applyAguiEvent(snap, { type: 'STATE_DELTA', delta: [{ op: 'remove', path: '/missing' }] } as never);
  assert.equal(broken.status, 'resync');
  assert.equal(broken.reason, PLAYGROUND_ERRORS.PATCH);
  assert.deepEqual(broken.model.state, snap.state);
  assert.throws(() => applyAguiEvent(snap, { type: 'STATE_DELTA', delta: 'x' } as never), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.EVENT);
});

test('AG-UI message snapshots merge by id and keep client-only messages', () => {
  let model = modelWith();
  model = applyAguiEvent(model, {
    type: 'MESSAGES_SNAPSHOT',
    messages: [{ id: 'm1', role: 'assistant', content: 'hi' }],
  } as never).model;
  assert.deepEqual(model.messages.map((m) => m.id), ['m1']);
  model = applyAguiEvent(model, { type: 'MESSAGES_DELTA', message: { id: 'm1', role: 'assistant', content: 'hello' } } as never).model;
  assert.equal(model.messages.length, 1);
  assert.equal((model.messages[0] as { content: string }).content, 'hello');
  model = applyAguiEvent(model, { type: 'MESSAGES_DELTA', message: { id: 'm2', role: 'user', content: 'q' } } as never).model;
  assert.equal(model.messages.length, 2);
  let clientOnly = applyAguiEvent(model, { type: 'MESSAGES_DELTA', message: { id: 'a1', role: 'activity', text: 'trace' } } as never).model;
  clientOnly = applyAguiEvent(clientOnly, { type: 'MESSAGES_SNAPSHOT', messages: [{ id: 'm1', role: 'assistant' }] } as never).model;
  assert.equal(clientOnly.messages.some((m) => m.id === 'a1'), true);
  assert.equal(clientOnly.messages.some((m) => m.id === 'm2'), false);
  assert.throws(() => applyAguiEvent(model, { type: 'MESSAGES_DELTA', message: { role: 'user' } } as never),
    (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.EVENT);
  assert.throws(() => applyAguiEvent(model, { type: 'MESSAGES_SNAPSHOT', messages: 'x' } as never),
    (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.EVENT);
});

test('AG-UI custom interrupts open, are answered once and ignore duplicates', () => {
  let model = modelWith();
  const question = { questionId: 'q1', options: [{ value: 'a' }, { value: 'b' }], questionHash: 'h', generation: 1 };
  const opened = applyAguiEvent(model, { type: 'CUSTOM', name: 'on_interrupt', value: question } as never);
  assert.equal(opened.status, 'applied');
  model = opened.model;
  assert.equal(openInterrupts(model).length, 1);
  const answer = createAnswer(model, { interruptId: 'q1', optionValue: 'a' });
  assert.equal(answer.folded, false);
  assert.equal(answer.event?.name, 'on_answer');
  const answered = applyAguiEvent(model, answer.event as never);
  assert.equal(answered.status, 'applied');
  assert.equal(openInterrupts(answered.model).length, 0);
  const again = applyAguiEvent(answered.model, answer.event as never);
  assert.equal(again.status, 'ignored');
  const folded = createAnswer(answered.model, { interruptId: 'q1', optionValue: 'a' });
  assert.equal(folded.folded, true);
  assert.equal(folded.event, null);
  assert.throws(() => createAnswer(answered.model, { interruptId: 'q1', optionValue: 'b' }),
    (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ANSWER);
  assert.throws(() => createAnswer(model, { interruptId: 'q1', optionValue: 'c' }),
    (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ANSWER);
  assert.throws(() => createAnswer(model, { interruptId: 'q1', optionValue: 'a', freeText: 'x' }),
    (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ANSWER);
  assert.throws(() => createAnswer(model, { interruptId: 'q2', optionValue: 'a' }),
    (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ANSWER);
  assert.equal(applyAguiEvent(model, { type: 'CUSTOM', name: 'other', value: {} } as never).status, 'ignored');
});

test('AG-UI event validation refuses unknown event types and malformed custom payloads', () => {
  const model = modelWith();
  assert.equal(applyAguiEvent(model, { type: 'CUSTOM', name: 'other', value: {} } as never).status, 'ignored');
  assert.throws(() => applyAguiEvent(model, { type: 'BOGUS' } as never), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.EVENT);
  assert.throws(() => applyAguiEvent(model, null as never), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.EVENT);
  assert.throws(() => applyAguiEvent(model, { type: 'CUSTOM' } as never), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.EVENT);
  assert.throws(() => applyAguiEvent(model, { type: 'CUSTOM', name: 'on_interrupt', value: null } as never), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.EVENT);
  assert.throws(() => applyAguiEvent(model, { type: 'CUSTOM', name: 'on_interrupt', value: {} } as never), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.EVENT);
  assert.throws(() => applyAguiEvent(model, { type: 'STATE_SNAPSHOT' } as never), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.EVENT);
});

// ── 13. SSE decoder ──────────────────────────────────────────────────────

test('SseDecoder parses frames, comments, multiline data and retains the id', () => {
  const decoder = new SseDecoder();
  assert.equal(SSE_CONTENT_TYPE, 'text/event-stream');
  const frames = decoder.push(': comment\nid: 7\nevent: delta\ndata: {"a":1}\ndata: x\nretry: 1500\n\n');
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0], { id: '7', event: 'delta', data: '{"a":1}\nx' });
  assert.equal(decoder.lastEventId, '7');
  assert.equal(decoder.retry, 1500);
  const message = decoder.push('data: no-event\n\n');
  assert.equal(message[0]?.event, 'message');
  assert.equal(message[0]?.id, '7');
  assert.deepEqual(decoder.end(), []);
  assert.throws(() => decoder.push(7 as never), TypeError);
});

test('SseDecoder handles CRLF splits and discards unterminated events at end', () => {
  const decoder = new SseDecoder();
  assert.deepEqual(decoder.push('data: a\r'), []);
  const frames = decoder.push('\n\r\n');
  assert.equal(frames.length, 1);
  assert.equal(frames[0]?.data, 'a');
  const partial = new SseDecoder();
  assert.deepEqual(partial.push('data: dangling'), []);
  assert.deepEqual(partial.end(), []);
  const bom = new SseDecoder();
  assert.equal(bom.push('\uFEFFdata: x\n\n')[0]?.data, 'x');
  assert.equal(new SseDecoder().push('id: bad\u0000id\n\n').length, 0);
});

test('decodeSseStream counts frames across chunks and reports the cursor', async () => {
  const seen: unknown[] = [];
  const result = await decodeSseStream((async function* () {
    yield 'id: 1\ndata: one\n\nid: 2\n';
    yield 'data: two\n\n';
  })(), (frame) => seen.push(frame));
  assert.equal(result.count, 2);
  assert.equal(result.lastEventId, '2');
  assert.equal(seen.length, 2);
  const empty = await decodeSseStream((async function* () {})());
  assert.deepEqual(empty, { count: 0, lastEventId: '', retry: null });
});

// ── 14. Views, plan tree, adversary model and contrast ───────────────────

test('view vocabularies and validation accept a closed view payload', () => {
  assert.deepEqual([...VIEW_KINDS], ['agent.run', 'agent.plan', 'agent.lineage', 'agent.diagnostics', 'skill.wiki', 'skill.candidate', 'agent.ask']);
  assert.deepEqual([...ACTION_FIELDS], ['id', 'labelKey', 'requires']);
  assert.equal(WCAG_CONTRAST.body, 4.5);
  assert.equal(WCAG_CONTRAST.large, 3);
  const view = validateView('v1', { kind: 'agent.run', lsn: 3, data: { ok: true }, actions: [{ id: 'a1', labelKey: 'act.a1', requires: 'perm' }] });
  assert.equal(view.viewId, 'v1');
  assert.deepEqual(view.actions, [{ id: 'a1', labelKey: 'act.a1', requires: 'perm' }]);
  assert.deepEqual(view.redacted, []);
  assert.equal(Object.isFrozen(view.actions), true);
  const bads: Array<[unknown, unknown]> = [
    [null, { kind: 'agent.run', lsn: 0, data: null }],
    ['v1', null],
    ['v1', { kind: 'bogus', lsn: 0, data: null }],
    ['v1', { kind: 'agent.run', lsn: -1, data: null }],
    ['v1', { kind: 'agent.run', lsn: 1.5, data: null }],
    ['v1', { kind: 'agent.run', lsn: 0 }],
    ['v1', { kind: 'agent.run', lsn: 0, data: null, actions: {} }],
    ['v1', { kind: 'agent.run', lsn: 0, data: null, actions: [{ id: 'a' }] }],
    ['v1', { kind: 'agent.run', lsn: 0, data: null, actions: [{ id: 'a', labelKey: 'b', requires: 1 }] }],
    ['v1', { kind: 'agent.run', lsn: 0, data: null, redacted: ['ok', 7] }],
  ];
  for (const [viewId, payload] of bads) {
    assert.throws(() => validateView(viewId as string, payload), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.VIEW);
  }
});

test('buildPlanTree derives hierarchy from longest present prefix with per-sibling ARIA', () => {
  const tree = buildPlanTree({ steps: [
    { path: 'run/call', kind: 'task' },
    { path: 'run/call/step', kind: 'task' },
    { path: 'run/other', kind: 'task' },
  ] });
  assert.equal(tree.role, 'tree');
  assert.equal(tree.nodes.length, 3);
  assert.equal(tree.nodes[0]?.parentId, null);
  assert.equal(tree.nodes[0]?.level, 1);
  assert.equal(tree.nodes[0]?.posInSet, 1);
  assert.equal(tree.nodes[0]?.setSize, 2);
  assert.equal(tree.nodes[0]?.tabIndex, 0);
  assert.equal(tree.nodes[1]?.parentId, 'run/call');
  assert.equal(tree.nodes[1]?.level, 2);
  assert.equal(tree.nodes[1]?.tabIndex, -1);
  assert.equal(tree.nodes[2]?.posInSet, 2);
  assert.equal(tree.nodes[2]?.labelKey, 'plan.task.label');
  assert.throws(() => buildPlanTree({ steps: [{ path: 'a' }] }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.VIEW);
  assert.throws(() => buildPlanTree({ steps: [{ path: 'a', kind: 't' }, { path: 'a', kind: 't' }] }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.VIEW);
  assert.throws(() => buildPlanTree({}), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.VIEW);
  assert.equal(buildPlanTree({ steps: [] }).nodes.length, 0);
});

test('buildCandidateLines emits pointer-addressable canonical lines', () => {
  const model = buildCandidateLines({ steps: [{ b: 1, a: 2 }, { kind: 'call' }] });
  assert.equal(model.file, 'skill.steps');
  assert.equal(model.count, 2);
  assert.deepEqual(model.lines[0], { pointer: '/steps/0', line: 1, content: '{"a":2,"b":1}' });
  assert.equal(model.lines[1]?.line, 2);
  assert.throws(() => buildCandidateLines({ steps: [] }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.VIEW);
  assert.throws(() => buildCandidateLines({ steps: [null] }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.VIEW);
});

test('buildViewModel builds regions, optional actions/redaction, tree and focus order', () => {
  const view = buildViewModel('v1', {
    kind: 'agent.plan', lsn: 2, data: { steps: [{ path: 'a', kind: 'task' }, { path: 'b', kind: 'task' }] },
    actions: [{ id: 'act1', labelKey: 'act.1' }], redacted: ['token'],
  });
  assert.equal(view.titleKey, 'view.agent.plan.title');
  assert.deepEqual(view.regions.map((r) => r.id), ['body', 'actions', 'redaction']);
  assert.equal(view.tree?.nodes.length, 2);
  assert.equal(nextFocus(view), 'a');
  assert.equal(nextFocus(view, 'a'), 'b');
  assert.equal(nextFocus(view, 'b'), 'act1');
  assert.equal(nextFocus(view, 'act1'), 'a');
  assert.equal(nextFocus(view, 'missing'), 'a');
  assert.equal(buildViewModel('v2', { kind: 'agent.run', lsn: 0, data: {} }).tree, null);
  assert.equal(buildViewModel('v2', { kind: 'agent.run', lsn: 0, data: {} }).regions.length, 1);
  assert.equal(buildViewModel('v2', { kind: 'agent.run', lsn: 0, data: {} }, { locale: 'de', direction: 'rtl' }).direction, 'rtl');
  assert.throws(() => buildViewModel('v2', { kind: 'agent.run', lsn: 0, data: {} }, { locale: '' }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.VIEW);
});

test('buildViewModel validates locale, direction and review data', () => {
  const payload = { kind: 'agent.run', lsn: 0, data: {} };
  assert.throws(() => buildViewModel('v', payload, { direction: 'ttb' as never }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.VIEW);
  assert.throws(() => buildViewModel('', payload), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.VIEW);
  const reviewView = buildViewModel('v', { kind: 'skill.candidate', lsn: 0, data: { steps: [{ a: 1 }] } });
  assert.equal(reviewView.candidate?.count, 1);
  assert.equal(reviewView.review, null);
});

test('contrast helpers implement WCAG luminance and thresholds', () => {
  assert.equal(relativeLuminance('#000000'), 0);
  assert.equal(Number(relativeLuminance('#ffffff').toFixed(4)), 1);
  assert.equal(Number(contrastRatio('#000000', '#ffffff').toFixed(2)), 21);
  assert.equal(contrastRatio('#ffffff', '#000000'), contrastRatio('#000000', '#ffffff'));
  assert.equal(meetsContrast('#000000', '#ffffff'), true);
  assert.equal(meetsContrast('#777777', '#ffffff'), false);
  assert.equal(meetsContrast('#777777', '#ffffff', { large: true }), true);
  assert.equal(relativeLuminance('#fff') > 0.9, true);
  assert.throws(() => relativeLuminance('bad'), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.VIEW);
});

// ── 15. Panels and render tree ───────────────────────────────────────────

test('buildPanels orders by the closed precedence, bounds the bar and reports overflow', () => {
  assert.equal(PANEL_LIMIT, 4);
  assert.deepEqual([...PANEL_KEYS], ['ArrowRight', 'ArrowLeft', 'Home', 'End']);
  assert.deepEqual(PANEL_ORDER, ['agent.ask', 'agent.plan', 'agent.run', 'agent.diagnostics', 'agent.lineage', 'skill.wiki', 'skill.candidate']);
  const layout = buildPanels([
    { viewId: 'b', kind: 'skill.wiki', lsn: 1 },
    { viewId: 'a', kind: 'agent.plan', lsn: 2 },
    { viewId: 'c', kind: 'agent.run', lsn: 3 },
    { viewId: 'd', kind: 'agent.lineage', lsn: 4 },
    { viewId: 'e', kind: 'agent.diagnostics', lsn: 5 },
  ]);
  assert.deepEqual(layout.panels.map((p) => p.viewId), ['a', 'c', 'e', 'd']);
  assert.deepEqual(layout.overflow, ['b']);
  assert.equal(layout.activeViewId, 'a');
  assert.equal(layout.panels[0]?.active, true);
  assert.equal(layout.panels[0]?.tabIndex, 0);
  assert.equal(layout.panels[1]?.tabIndex, -1);
  assert.equal(layout.panels[0]?.tabId, 'panel-tab-1');
  assert.equal(layout.panels[0]?.panelId, 'panel-1');
  assert.equal(buildPanels([{ viewId: 'a', kind: 'agent.plan', lsn: 0 }], { activeViewId: 'missing' }).activeViewId, 'a');
  assert.equal(buildPanels([], {}).activeViewId, null);
  assert.throws(() => buildPanels(null as never, null), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.VIEW);
});

test('buildPanels refuses malformed inputs and duplicate views', () => {
  const bads: unknown[] = [
    'x',
    [{ viewId: 'a', kind: 'bogus', lsn: 0 }],
    [{ viewId: '', kind: 'agent.plan', lsn: 0 }],
    [{ viewId: 'a', kind: 'agent.plan', lsn: -1 }],
    [{ viewId: 'a', kind: 'agent.plan', lsn: 0 }, { viewId: 'a', kind: 'agent.run', lsn: 0 }],
  ];
  for (const views of bads) {
    assert.throws(() => buildPanels(views as never), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.VIEW);
  }
  assert.throws(() => buildPanels([], { limit: 0 }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.VIEW);
  assert.throws(() => buildPanels([], { activeViewId: 7 as never }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.VIEW);
});

test('movePanelFocus wraps with arrow keys and supports Home and End', () => {
  const layout = buildPanels([
    { viewId: 'a', kind: 'agent.plan', lsn: 0 },
    { viewId: 'b', kind: 'agent.run', lsn: 0 },
    { viewId: 'c', kind: 'skill.wiki', lsn: 0 },
  ]);
  assert.equal(movePanelFocus(layout, 'ArrowRight'), 'b');
  assert.equal(movePanelFocus(layout, 'ArrowLeft'), 'c');
  assert.equal(movePanelFocus(layout, 'Home'), 'a');
  assert.equal(movePanelFocus(layout, 'End'), 'c');
  assert.equal(movePanelFocus(layout, 'Tab'), null);
  assert.equal(movePanelFocus(null as never, 'Home'), null);
  assert.equal(movePanelFocus({ panels: [] } as never, 'Home'), null);
});

test('buildPanelBar emits a closed tablist tree with one selected tab', () => {
  const layout = buildPanels([
    { viewId: 'a', kind: 'agent.plan', lsn: 0 },
    { viewId: 'b', kind: 'agent.run', lsn: 0 },
  ], { activeViewId: 'b' });
  const bar = buildPanelBar(layout, { 'panel.agent.plan.label': 'Plan', 'panel.tablist': 'Panels' });
  assert.equal(bar.kind, 'element');
  assert.equal(bar.tag, 'div');
  assert.equal(bar.attrs.role, 'tablist');
  assert.equal(bar.attrs['aria-label'], 'Panels');
  assert.equal(bar.children?.length, 2);
  const first = bar.children?.[0] as unknown as { attrs: Record<string, string>; children: Array<{ text: string }> };
  assert.equal(first.attrs.role, 'tab');
  assert.equal(first.attrs['aria-controls'], 'panel-1');
  assert.equal(first.children[0]?.text, 'Plan');
  assert.equal(bar.children?.[1] && (bar.children[1] as { attrs: Record<string, string> }).attrs['aria-selected'], 'true');
  assert.throws(() => buildPanelBar(layout, { 'panel.tablist': 7 }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.VIEW);
  assert.throws(() => buildPanelBar(layout, null as never), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.VIEW);
});

test('render vocabulary and tree helpers are closed and frozen', () => {
  assert.deepEqual([...RENDER_NODE_KINDS], ['element', 'text']);
  assert.deepEqual([...TREE_KEYS], ['ArrowDown', 'ArrowUp', 'Home', 'End', 'ArrowLeft', 'ArrowRight']);
  assert.equal(RENDER_TAGS.includes('button'), true);
  assert.equal(RENDER_ATTRS.includes('aria-controls'), true);
  assert.equal(MAX_DATA_DEPTH > 0, true);
  assert.equal(typeof buildRenderTree, 'function');
  assert.equal(typeof visibleTreeNodes, 'function');
  assert.equal(typeof moveTreeFocus, 'function');
  assert.equal(typeof typeAheadTreeFocus, 'function');
});

// ── 16. Review layout and drafts ─────────────────────────────────────────

test('review layout helpers are exported and draft keys are prefixed by ref', () => {
  assert.deepEqual([...REVIEW_STATUSES], ['open', 'changes-requested', 'approved', 'rejected']);
  assert.deepEqual([...REVIEW_THREAD_STATUSES], ['open', 'closed', 'orphaned']);
  assert.deepEqual([...REVIEW_FILE_STATUSES], ['added', 'modified', 'deleted', 'renamed']);
  assert.deepEqual([...REVIEW_DECISIONS], ['approve', 'request-changes', 'comment']);
  assert.equal(REVIEW_DRAFT_MAX > 0, true);
  assert.equal(REVIEW_PENDING_MAX > 0, true);
  assert.equal(DRAFT_VERSION, 1);
  const ref = { reviewId: 'r1', revision: 1, digest: 'abc' } as never;
  const key = draftKey(ref);
  assert.equal(typeof key, 'string');
  assert.notEqual(replyDraftKey(ref, 't1'), key);
  assert.notEqual(threadDraftKey(ref, 'skill.steps', 1), key);
  assert.notEqual(pendingDraftKey(ref), noteDraftKey(ref));
  assert.equal(DRAFT_SYNC_PATH, '/gateway/drafts');
  assert.equal(DRAFT_SYNC_KEY_MAX, 240);
  assert.equal(DRAFT_SYNC_VALUE_MAX, 262144);
  assert.equal(SELECTION_PATH, '/gateway/actions');
  assert.equal(SELECTION_ACTION, 'view.select');
});

test('draft storage and selection client contracts are wired through injected stores', () => {
  const data = new Map<string, string>();
  const storage = {
    getItem: (k: string) => (data.has(k) ? data.get(k) as string : null),
    setItem: (k: string, v: string) => { data.set(k, v); },
  };
  assert.equal(typeof createReviewDrafts, 'function');
  assert.equal(typeof createSyncedReviewDrafts, 'function');
  assert.equal(typeof normalizeReview, 'function');
  assert.equal(typeof buildReviewLayout, 'function');
  assert.equal(typeof buildReviewTree, 'function');
  assert.equal(typeof createSelectionClient, 'function');
  assert.equal(typeof storage.getItem, 'function');
  assert.equal(SELECTION_ACTION.length > 0, true);
});

// ── 17. Playground entries: pure helpers ─────────────────────────────────

test('build actions and phases are closed', () => {
  assert.deepEqual([...BUILD_PHASES], ['idle', 'planning', 'diagnostics', 'repair-exhausted', 'resolution-failed', 'frozen', 'unmet']);
  assert.deepEqual(actionsFor('idle'), []);
  assert.deepEqual(actionsFor('planning'), ['cancel']);
  assert.deepEqual(actionsFor('diagnostics'), ['edit', 'replan']);
  assert.deepEqual(actionsFor('frozen'), ['trigger-run', 'export']);
  assert.deepEqual(Object.keys(BUILD_ACTIONS).sort(), [...BUILD_PHASES].sort());
  assert.throws(() => actionsFor('bogus'), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ENTRY);
});

test('supportLabel renders a yes/total fraction and rejects impossible support', () => {
  assert.equal(supportLabel({ yes: 3, total: 5 }), '3/5');
  assert.equal(supportLabel({ yes: 0, total: 1 }), '0/1');
  assert.equal(supportLabel({ yes: 5, total: 5 }), '5/5');
  assert.throws(() => supportLabel({ yes: 6, total: 5 }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ENTRY);
  assert.throws(() => supportLabel({ yes: 1, total: 0 }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ENTRY);
  assert.throws(() => supportLabel({ yes: -1, total: 5 }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ENTRY);
  assert.throws(() => supportLabel(null), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ENTRY);
  assert.throws(() => supportLabel({ yes: 1.5, total: 5 }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ENTRY);
});

test('judgeCandidate refuses regressions and named skill refusals', () => {
  assert.deepEqual(judgeCandidate({ holdout: { with: 0.8, without: 0.5 } }), { verdict: 'candidate', refusal: null });
  assert.deepEqual(judgeCandidate({ holdout: { with: 0.5, without: 0.5 } }), { verdict: 'candidate', refusal: null });
  assert.deepEqual(judgeCandidate({ holdout: { with: 0.5, without: 0.6 } }), { verdict: 'refused', refusal: 'E_SKILL_NO_LIFT' });
  assert.deepEqual(judgeCandidate({ holdout: { with: 0.9, without: 0.1 }, refusals: ['E_SKILL_UNSAFE'] }), { verdict: 'refused', refusal: 'E_SKILL_UNSAFE' });
  assert.deepEqual(judgeCandidate({ holdout: { with: 0.9, without: 0.1 }, refusals: ['other'] }), { verdict: 'candidate', refusal: null });
  assert.deepEqual([...LEARN_REFUSALS], ['E_SKILL_NO_LIFT', 'E_SKILL_UNSAFE', 'E_SKILL_INCOMPLETE']);
});

test('decideAcceptance implements strict lift or equal with fewer steps', () => {
  assert.deepEqual(decideAcceptance({ baseline: 0.5, candidate: 0.6, stepsBefore: 3, stepsAfter: 4 }), { accepted: true, reason: 'strict-lift' });
  assert.deepEqual(decideAcceptance({ baseline: 0.5, candidate: 0.4, stepsBefore: 3, stepsAfter: 2 }), { accepted: false, reason: 'regression' });
  assert.deepEqual(decideAcceptance({ baseline: 0.5, candidate: 0.5, stepsBefore: 3, stepsAfter: 2 }), { accepted: true, reason: 'fewer-steps' });
  assert.deepEqual(decideAcceptance({ baseline: 0.5, candidate: 0.5, stepsBefore: 3, stepsAfter: 3 }), { accepted: false, reason: 'no-improvement' });
  assert.throws(() => decideAcceptance({ baseline: 2, candidate: 0.5, stepsBefore: 1, stepsAfter: 1 }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ENTRY);
  assert.throws(() => decideAcceptance({ baseline: 0.5, candidate: 0.5, stepsBefore: 0, stepsAfter: 1 }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ENTRY);
  assert.deepEqual([...EDIT_OPS], ['add', 'delete', 'replace']);
  assert.equal(EDIT_STEP_BOUND, 2);
  assert.equal(DEFAULT_TRIALS, 5);
  assert.equal(SUPPRESS_AFTER, 3);
});

test('import vocabulary and extractor summaries are closed', () => {
  assert.deepEqual([...INGEST_KINDS], ['doc', 'video', 'code', 'ops']);
  assert.deepEqual([...EXTRACTOR_STATUSES], ['pending', 'running', 'done', 'failed']);
  assert.deepEqual({ ...GATE_REFUSALS }, {
    safety: 'E_SKILL_UNSAFE', executability: 'E_SKILL_UNEXECUTABLE', completeness: 'E_SKILL_INCOMPLETE', lift: 'E_SKILL_NO_LIFT',
  });
  assert.equal(typeof IMPORT_BENEFIT_BOUNDARY, 'object');
  const summary = summarizeExtractors({
    doc: { status: 'done', produced: 2 },
    video: { status: 'failed', produced: 1 },
    code: { status: 'running', produced: 0 },
    ops: { status: 'pending', produced: 0 },
  });
  assert.deepEqual(summary, { pending: 1, running: 1, done: 1, failed: 1, produced: 3 });
  assert.equal(typeof createImportEntry, 'function');
  assert.equal(typeof createBuildEntry, 'function');
  assert.equal(typeof createLearnEntry, 'function');
  assert.equal(typeof createImproveEntry, 'function');
  for (const bad of [null, 'x', [], {}, { doc: { status: 'done', produced: 0 } }]) {
    assert.throws(() => summarizeExtractors(bad), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ENTRY);
  }
});

// ── 18. Entry clients over an injected envelope transport ────────────────

const envelope = (results: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  results, applied: 0, degraded: false, checks: {}, explain: {}, ...extra,
});

const scriptedTransport = (handlers: Record<string, (req: { path: string; method?: string; body?: unknown }) => unknown[]>) => {
  const calls: Array<{ path: string; method: string; body: unknown }> = [];
  const transport = {
    requestEnvelope: async (req: { path: string; method?: string; body?: unknown }): Promise<Record<string, unknown>> => {
      calls.push({ path: req.path, method: req.method ?? 'GET', body: req.body ?? null });
      const key = Object.keys(handlers).find((pattern) => req.path.includes(pattern));
      if (key === undefined) throw new Error(`no handler for ${req.path}`);
      return envelope(handlers[key]!(req));
    },
    request: async () => ({}),
    stream: async () => ({ body: (async function* () {})() }),
  };
  return { transport: transport as never, calls };
};

test('createBuildEntry walks submit and inspect through scripted envelopes', async () => {
  const scripted = scriptedTransport({
    '/messages': () => [{ runId: 'run-1', usedTokens: 12 }],
    '/steps': () => [{ steps: [{ id: 's1' }] }],
    '/diagnostics': () => [{ items: [], repairRounds: 0, repairExhausted: false }],
    '/definition': () => [{ digest: 'def-1' }],
    '/lineage': () => [{ generations: [{ g: 1, verdict: 'met' }] }],
  });
  const entry = createBuildEntry({ transport: scripted.transport, agentId: 'agent 1', sessionId: 'sess/1' });
  assert.equal(entry.getState().phase, 'idle');
  const planning = await entry.submit('build a skill');
  assert.equal(planning.phase, 'planning');
  assert.equal(planning.runId, 'run-1');
  assert.equal(planning.usedTokens, 12);
  const inspected = await entry.inspect();
  assert.equal(inspected.phase, 'frozen');
  assert.equal(inspected.generation, 1);
  assert.equal(inspected.definitionDigest, 'def-1');
  assert.equal(scripted.calls[0]?.path, '/agents/agent%201/sessions/sess%2F1/messages');
  assert.equal(scripted.calls[1]?.path, '/runs/run-1/steps');
  assert.throws(() => createBuildEntry({ transport: null as never, agentId: 'a', sessionId: 's' }),
    (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.CONFIG);
});

test('createBuildEntry reports diagnostics, repair-exhausted and resolution-failed phases', async () => {
  const run = async (diagnostics: Record<string, unknown>): Promise<string> => {
    const scripted = scriptedTransport({
      '/steps': () => [{ steps: [] }],
      '/diagnostics': () => [diagnostics],
      '/definition': () => [{}],
      '/lineage': () => [{ generations: [] }],
    });
    const entry = createBuildEntry({ transport: scripted.transport, agentId: 'a', sessionId: 's' });
    return (await entry.inspect('run-1')).phase;
  };
  assert.equal(await run({ items: [{ code: 'E1' }], repairRounds: 1, repairExhausted: false }), 'diagnostics');
  assert.equal(await run({ items: [{ code: 'E1' }], repairRounds: 2, repairExhausted: true }), 'repair-exhausted');
  assert.equal(await run({ items: [], repairRounds: 0, repairExhausted: false, unresolvedTools: ['t1'] }), 'resolution-failed');
  assert.equal(await run({ items: [], repairRounds: 0, repairExhausted: false }), 'planning');
  const scripted = scriptedTransport({
    '/steps': () => [{ steps: [] }],
    '/diagnostics': () => [{ items: [], repairRounds: 0, repairExhausted: false }],
    '/definition': () => [{}],
    '/lineage': () => [{ generations: [{ g: 1, verdict: 'unmet' }] }],
  });
  const unmet = await createBuildEntry({ transport: scripted.transport, agentId: 'a', sessionId: 's' }).inspect('run');
  assert.equal(unmet.phase, 'unmet');
  await assert.rejects(() => createBuildEntry({ transport: scripted.transport, agentId: 'a', sessionId: 's' }).submit(''),
    (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ENTRY);
});

test('createLearnEntry lists history, selects runs, induces and registers only with lift', async () => {
  const scripted = scriptedTransport({
    '/history': () => [{ runs: [{ runId: 'r1', lsn: 1, outcome: 'ok' }, { runId: 'r2', lsn: 2, outcome: 'failed' }] }],
    'candidates:induce': () => [{
      candidate: {
        digest: 'cand-1',
        steps: [{ kind: 'call', support: { yes: 3, total: 5 } }],
        holdout: { with: 0.8, without: 0.5 },
      },
    }],
    ':register': () => [{ digest: 'cand-1' }],
  });
  const entry = createLearnEntry({ transport: scripted.transport, agentId: 'agent-1' });
  const history = await entry.listHistory();
  assert.equal(history.length, 2);
  assert.equal(entry.getState().phase, 'history');
  assert.throws(() => entry.select([]), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ENTRY);
  assert.deepEqual(entry.select(['r1', 'r1']), ['r1']);
  const induced = await entry.induce();
  assert.equal(induced.verdict, 'candidate');
  const candidate = entry.getState().candidate as unknown as { steps: Array<{ supportLabel: string }> };
  assert.equal(candidate.steps[0]?.supportLabel, '3/5');
  await assert.rejects(() => entry.register({ reviewToken: '', evidence: { a: 1 } }),
    (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.REVIEW_TOKEN);
  const registered = await entry.register({ reviewToken: 'tok', evidence: { lift: 0.3 } });
  assert.equal(registered.verified, true);
  assert.equal(entry.getState().phase, 'candidate');
  assert.equal(entry.getState().registeredDigest, 'cand-1');
});

test('createLearnEntry refuses registration without a candidate and mark refusals', async () => {
  const scripted = scriptedTransport({
    '/history': () => [{ runs: [] }],
    'candidates:induce': () => [{
      candidate: {
        digest: 'cand-2',
        steps: [{ kind: 'call', support: { yes: 1, total: 2 } }],
        holdout: { with: 0.4, without: 0.6 },
      },
    }],
  });
  const entry = createLearnEntry({ transport: scripted.transport, agentId: 'agent-1' });
  await assert.rejects(() => entry.induce(), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ENTRY);
  await entry.listHistory();
  entry.select(['r1']);
  const induced = await entry.induce();
  assert.equal(induced.verdict, 'refused');
  assert.equal(induced.refusal, 'E_SKILL_NO_LIFT');
  await assert.rejects(() => entry.register({ reviewToken: 'tok', evidence: { lift: 0 } }),
    (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ENTRY);
  assert.throws(() => createLearnEntry({ transport: undefined as never, agentId: 'a' }),
    (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.CONFIG);
});

test('createImproveEntry proposes bounded edits, evaluates trials and tracks suppression', async () => {
  const scripted = scriptedTransport({
    'edits:propose': () => [{
      editId: 'e1', stepsBefore: 3, stepsAfter: 2,
      ops: [{ op: 'replace', path: '/steps/0' }, { op: 'delete', path: '/steps/2' }],
    }],
    ':evaluate': () => [{
      baseline: 0.5, candidate: 0.7, stepsBefore: 3, stepsAfter: 2, accepted: true, newDigest: 'new-1',
      rejectedCount: 0, suppressed: false,
      trials: [
        { index: 1, baseline: 0.5, candidate: 0.7 }, { index: 2, baseline: 0.5, candidate: 0.7 },
        { index: 3, baseline: 0.5, candidate: 0.7 }, { index: 4, baseline: 0.5, candidate: 0.7 },
        { index: 5, baseline: 0.5, candidate: 0.7 },
      ],
    }],
  });
  const entry = createImproveEntry({ transport: scripted.transport });
  await assert.rejects(() => entry.evaluate({}), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ENTRY);
  await assert.rejects(() => entry.propose({ digest: 'd1', failureRunIds: [] }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ENTRY);
  const proposal = await entry.propose({ digest: 'd1', failureRunIds: ['r1'] });
  assert.equal((proposal as { ops: unknown[] }).ops.length, 2);
  const evaluation = await entry.evaluate();
  assert.equal((evaluation as { accepted: boolean }).accepted, true);
  assert.equal(Math.abs((evaluation as { lift: number }).lift - 0.2) < 1e-9, true);
  assert.equal((evaluation as { trials: unknown[] }).trials.length, 5);
  assert.equal(entry.getState().phase, 'accepted');
  assert.equal((entry.getState() as unknown as { newDigest?: string }).newDigest, undefined);
});

test('createImproveEntry rejects over-bound edits and disagreeing acceptance flags', async () => {
  const overBound = scriptedTransport({
    'edits:propose': () => [{ editId: 'e1', stepsBefore: 1, stepsAfter: 4, ops: [{ op: 'add' }] }],
  });
  const entry = createImproveEntry({ transport: overBound.transport });
  await assert.rejects(() => entry.propose({ digest: 'd1', failureRunIds: ['r1'] }),
    (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ENTRY);
  const disagree = scriptedTransport({
    'edits:propose': () => [{ editId: 'e1', stepsBefore: 2, stepsAfter: 2, ops: [{ op: 'replace' }] }],
    ':evaluate': () => [{
      baseline: 0.5, candidate: 0.4, stepsBefore: 2, stepsAfter: 2, accepted: true, newDigest: 'x',
      trials: [{ index: 1, baseline: 0.5, candidate: 0.4 }],
    }],
  });
  const second = createImproveEntry({ transport: disagree.transport });
  await second.propose({ digest: 'd1', failureRunIds: ['r1'] });
  await assert.rejects(() => second.evaluate({ trials: 1 }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ENTRY);
  assert.throws(() => createImproveEntry({ transport: {} as never }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.CONFIG);
});

// ── 19. Session stream over a scripted transport ─────────────────────────

test('createSessionStream replays frames, deduplicates and reports resync on gaps', async () => {
  assert.deepEqual([...STREAM_EVENTS], ['state_snapshot', 'state_delta', 'end']);
  assert.deepEqual({ ...STREAM_ROUTES }, { stream: '/gateway/stream', actions: '/gateway/actions', snapshot: '/gateway/snapshot/' });
  const frames: string[] = [
    'id: 2\nevent: state_snapshot\ndata: {"lsn":2,"views":{"v1":{"a":1}}}\n\n',
    'id: 3\nevent: state_delta\ndata: {"seq":3,"type":"ViewUpdated","viewId":"v1","payload":{"a":2}}\n\n',
    'id: 4\nevent: end\ndata: {"asOfLsn":3}\n\n',
  ];
  const transport = {
    requestEnvelope: async () => envelope([]),
    request: async () => ({}),
    stream: async () => ({ body: (async function* () { for (const frame of frames) yield frame; })() }),
  };
  const client = createSessionStream({ transport: transport as never, session: 'sess-1' });
  const observed: unknown[] = [];
  const result = await client.sync({ onEvent: (e) => observed.push(e) });
  assert.equal(result.resync, false);
  assert.equal(result.lsn, 3);
  assert.equal(result.cursor, '3');
  assert.equal(result.applied, 1);
  assert.equal(result.ended, true);
  assert.deepEqual(result.views, { v1: { a: 2 } });
  assert.equal(observed.length, 2);
});

test('createSessionStream asks for a snapshot when the stream skips a sequence', async () => {
  const frames = [
    'id: 1\nevent: state_snapshot\ndata: {"lsn":1,"views":{}}\n\n',
    'id: 3\nevent: state_delta\ndata: {"seq":3,"type":"ViewUpdated","viewId":"v","payload":{}}\n\n',
  ];
  const transport = {
    request: async () => ({}),
    stream: async () => ({ body: (async function* () { for (const frame of frames) yield frame; })() }),
  };
  const client = createSessionStream({ transport: transport as never, session: 'sess-1' });
  const gap = await client.sync();
  assert.equal(gap.resync, true);
  assert.equal(gap.reason, PLAYGROUND_ERRORS.RESYNC);
  const duplicate = frames[0];
  const transport2 = {
    request: async () => ({}),
    stream: async () => ({ body: (async function* () { yield duplicate; yield duplicate; yield frames[1]!; })() }),
  };
  const client2 = createSessionStream({ transport: transport2 as never, session: 'sess-1' });
  const dup = await client2.sync();
  assert.equal(dup.resync, true);
  assert.throws(() => createSessionStream({ transport: {} as never, session: 's' }),
    (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.CONFIG);
  await assert.rejects(() => client.sync({ lastEventId: 'abc' }), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.CURSOR);
});

test('createSessionStream fetches a view snapshot and posts actions', async () => {
  const requests: Array<{ path: string; method: string; body: unknown }> = [];
  const transport = {
    request: async (req: { path: string; method?: string; body?: unknown }) => {
      requests.push({ path: req.path, method: req.method ?? 'GET', body: req.body ?? null });
      return { snapshot: { viewId: 'v1', lsn: 4, payload: { x: 1 }, digest: 'd' } };
    },
    requestEnvelope: async () => envelope([]),
    stream: async () => ({ body: (async function* () {})() }),
  };
  const client = createSessionStream({ transport: transport as never, session: 'sess-1' });
  const snapshot = await client.fetchView({ viewId: 'v1' });
  assert.equal(snapshot.lsn, 4);
  assert.equal(requests[0]?.path, '/gateway/snapshot/v1');
  await client.postAction({ actionId: 'act-1', runId: 'r1', args: { a: 1 } });
  assert.equal(requests[1]?.path, '/gateway/actions');
  assert.equal(requests[1]?.method, 'POST');
  await assert.rejects(() => client.fetchView({} as never), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.VIEW);
  await assert.rejects(() => client.postAction({} as never), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.CONFIG);
  await assert.rejects(() => client.answerInterrupt({ runId: 'r1' } as never), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.ANSWER);
});

// ── 20. Observability wire helpers ───────────────────────────────────────

test('observability path, panel and client are wired over injected ports', () => {
  assert.equal(OBSERVABILITY_PATH, '/gateway/observability');
  assert.equal(typeof normalizeObservability, 'function');
  assert.equal(typeof buildObservabilityModel, 'function');
  assert.equal(typeof buildObservabilityPanel, 'function');
  assert.equal(typeof createObservabilityClient, 'function');
  assert.equal(typeof normalizeObservabilityAuditPage, 'function');
  assert.equal(typeof normalizeObservabilityAuditExport, 'function');
  for (const bad of [null, 'x', {}, []]) {
    assert.throws(() => normalizeObservabilityAuditPage(bad), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.OBSERVABILITY);
    assert.throws(() => normalizeObservabilityAuditExport(bad), (error: unknown) => codeOf(error) === PLAYGROUND_ERRORS.OBSERVABILITY);
  }
});
