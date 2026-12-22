// @agentix-e/operon-specs -- type declarations.
// Types, closed vocabularies and pure deterministic validators; no I/O, no
// defaults that read the environment, no environment access.

export const CAPABILITIES: readonly ['agent', 'sandbox', 'skills', 'gateway'];
export const TASK_KINDS: readonly [
  'call', 'do', 'fork', 'emit', 'for', 'listen', 'raise', 'run', 'set', 'switch', 'try', 'wait',
];
export const RUN_STATES: readonly [
  'created', 'running', 'waiting', 'suspended', 'completed', 'failed', 'cancelled',
];

export const STORAGE_METHODS: readonly [
  'append', 'read', 'position', 'fold', 'checkpoint', 'fence', 'mirror', 'view', 'promote',
];
export const STORAGE_IDEMPOTENCY_SCOPES: readonly ['content', 'intent'];
export const STORAGE_WRITE_ORDER: readonly ['idempotent-fold', 'epoch-fence', 'cas'];
export const STORAGE_ERRORS: Readonly<{
  EPOCH_FENCED: 'E_STORAGE_EPOCH_FENCED';
  POSITION_CONFLICT: 'E_STORAGE_POSITION_CONFLICT';
  IDEMPOTENCY_CONFLICT: 'E_STORAGE_IDEMPOTENCY_CONFLICT';
  NOT_FOUND: 'E_STORAGE_NOT_FOUND';
  READ_ONLY: 'E_STORAGE_READ_ONLY';
  UNSUPPORTED: 'E_STORAGE_UNSUPPORTED';
  SCHEMA: 'E_STORAGE_SCHEMA';
}>;

export const ASK_FIELDS: readonly [
  'questionId', 'questionHash', 'slots', 'options', 'defaultPolicy', 'blocking',
  'timeoutTicks', 'dedupeKey', 'generation', 'irreversible', 'actorScope', 'source',
];
export const ASK_ERRORS: readonly [
  'E_ASK_UNKNOWN_FIELD', 'E_ASK_MISSING_REQUIRED', 'E_ASK_GENERATION_MISMATCH',
  'E_ASK_DUPLICATE_ANSWER', 'E_ASK_EXPIRED', 'E_ASK_CLOSED', 'E_ASK_UNAUTHORIZED_ACTOR',
  'E_ASK_FREE_TEXT_INVALID',
];
export const ASK_POLICIES: readonly ['safe-guess-with-assumption', 'suspend-for-human'];
export const ASK_ANSWER_FIELDS: readonly [
  'answerId', 'questionHash', 'optionValue', 'value', 'generation', 'actor', 'atTick', 'freeText',
];
export const ASK_FREE_TEXT: Readonly<{ maxChars: 1000 }>;
export const OTHER_VALUE: '__other__';
export const OTHER_ROW: Readonly<{
  kind: 'other'; label: 'Other'; displayLabel: 'Other'; value: '__other__'; freeText: true; recommended: false;
}>;
export type FreeTextProblem = 'not-a-string' | 'empty' | 'too-long' | 'control-char';
export type PresentationRow = Readonly<{
  kind: 'option'; label: string; displayLabel: string; value: string;
  description?: string; header?: string; recommended: boolean;
}> | typeof OTHER_ROW;
export function canonicalAskJson(value: unknown): string;
export function freeTextProblem(freeText: unknown, maxChars?: number): FreeTextProblem | null;
export function presentationRows(envelope: AskEnvelope | { options: ReadonlyArray<Record<string, unknown>> }): readonly PresentationRow[];
export function presentationDigest(envelope: AskEnvelope | { options: ReadonlyArray<Record<string, unknown>> }, hash: (value: unknown) => string): string;

export const BEHAVIOR_FORBIDDEN_FIELDS: readonly [
  'reflection', 'optimization', 'skillGeneration', 'trainingSignal',
  'promptUpdate', 'reward', 'gradient',
];
export const BEHAVIOR_ALLOWED_FIELDS: readonly string[];
export const BEHAVIOR_ERRORS: Readonly<Record<string, string>>;

export const SKILL_GATE_ORDER: readonly ['safety', 'executability', 'completeness', 'lift'];
export const JUDGE_AUDIT_GATE: 'judge-audited';
export const SKILL_RELEASE_GATE_ORDER: readonly ['safety', 'executability', 'completeness', 'lift', 'judge-audited'];
export const JUDGE_ERRORS: Readonly<{
  E_JUDGE_PORT_INVALID: 'E_JUDGE_PORT_INVALID';
  E_JUDGE_BUDGET_EXHAUSTED: 'E_JUDGE_BUDGET_EXHAUSTED';
  E_JUDGE_AUDIT_FAILED: 'E_JUDGE_AUDIT_FAILED';
}>;
export const SKILL_REVIEW_FILE: 'skill.steps';
export const SKILL_ERRORS: Readonly<Record<string, string>>;

export const VERDICT_STATUSES: readonly ['pass', 'fail', 'needs_human'];
export const DECISIONS: readonly ['accept', 'reject', 'escalate'];

export const AGUI_EVENT_TYPES: readonly [
  'RUN_STARTED', 'STATE_SNAPSHOT', 'STATE_DELTA', 'TEXT_MESSAGE_CONTENT',
  'CUSTOM', 'RUN_INTERRUPTED', 'RUN_FINISHED',
];

export const PLAYGROUND_ENTRIES: readonly ['build', 'learn', 'import', 'improve'];
export const PLAYGROUND_VIEW_KINDS: readonly [
  'agent.run', 'agent.plan', 'agent.lineage', 'agent.diagnostics', 'skill.wiki', 'skill.candidate',
];
export const AGUI_CLIENT_EVENTS: readonly [
  'STATE_SNAPSHOT', 'STATE_DELTA', 'MESSAGES_SNAPSHOT', 'MESSAGES_DELTA', 'CUSTOM',
];
export const AGUI_CUSTOM_NAMES: readonly ['on_interrupt', 'on_answer'];

export const REVIEW_DECISIONS: readonly ['approve', 'request-changes', 'comment'];
export const REVIEW_ERRORS: Readonly<Record<string, string>>;

// ── Branded primitives ───────────────────────────────────────────────────

export type Position = number & { readonly __brand: 'Position' };
export const NO_POSITION: Position;
export type JsonValue =
  | string | number | boolean | null
  | JsonValue[] | { [key: string]: JsonValue };

// ── Five-key thin envelope ───────────────────────────────────────────────

export interface Envelope<T> {
  results: T[];
  applied: number;
  degraded: boolean;
  checks: Record<string, unknown>;
  explain: Record<string, unknown>;
}

// ── StoragePort ──────────────────────────────────────────────────────────
//
// The generic persistence port a host injects into an assembly. Nine methods;
// no tenth. Every write obeys the fixed order
//   idempotent fold -> epoch fence -> CAS
// and reports the position it committed at. Every read reports the position it
// observed together with the applied barrier, never a silently stale view.

export interface StorageIdempotency {
  key: string;
  /** content: same key must carry the same digest; intent: same key replays. */
  scope: 'content' | 'intent';
}

export interface StorageRequest<T> {
  epoch: number;
  /** CAS guard: null means "append at the current head". */
  expectedPosition: Position | null;
  idempotency?: StorageIdempotency;
  body: T;
}

export interface StorageReceipt {
  position: Position;
  digest: string;
  replayed: boolean;
  /** Position the backend had actually applied when the receipt was written. */
  appliedPosition: Position;
}

export interface StorageError extends Error {
  code:
    | 'E_STORAGE_EPOCH_FENCED'
    | 'E_STORAGE_POSITION_CONFLICT'
    | 'E_STORAGE_IDEMPOTENCY_CONFLICT'
    | 'E_STORAGE_NOT_FOUND'
    | 'E_STORAGE_READ_ONLY'
    | 'E_STORAGE_UNSUPPORTED'
    | 'E_STORAGE_SCHEMA';
  details: Record<string, unknown>;
}

export interface PositionReport {
  position: Position;
  committedPosition: Position;
  appliedPosition: Position;
  epoch: number;
}

export interface ReadRequest {
  after: Position;
  limit?: number;
  /** When true, a read behind appliedPosition reports barrier 'pending'. */
  requireApplied?: boolean;
}

export interface ReadResult {
  records: Array<{ position: Position; digest: string; body: JsonValue }>;
  position: Position;
  appliedPosition: Position;
  barrier: 'satisfied' | 'pending';
}

export interface FoldRequest {
  projection: string;
  from: Position | null;
  to: Position | null;
  epoch: number;
}

export interface FoldResult {
  projection: string;
  position: Position;
  digest: string;
  state: JsonValue;
}

export interface CheckpointRequest {
  runId: string;
  position: Position;
  digest: string;
  epoch: number;
}

export interface CheckpointResult {
  runId: string;
  position: Position;
  digest: string;
  written: boolean;
}

export interface FenceRequest {
  owner: string;
  epoch: number;
}

export interface FenceResult {
  owner: string;
  epoch: number;
  fenced: boolean;
}

export interface MirrorRequest {
  sourceCluster: string;
  upTo: Position;
  ref: string;
}

export interface MirrorResult {
  mirrored: number;
  position: Position;
  ref: string;
}

export interface ViewRequest {
  name: string;
  params?: Record<string, JsonValue>;
  atPosition?: Position;
}

export interface ViewResult {
  name: string;
  asOf: Position;
  appliedPosition: Position;
  rows: JsonValue[];
}

export interface PromoteRequest {
  ref: string;
  expectedDigest: string;
  epoch: number;
}

export interface PromoteResult {
  position: Position;
  digest: string;
  promoted: boolean;
}

export interface StoragePort {
  append<T>(req: StorageRequest<T>): Promise<StorageReceipt>;
  read(req: ReadRequest): Promise<ReadResult>;
  position(): Promise<PositionReport>;
  fold(req: FoldRequest): Promise<FoldResult>;
  checkpoint(req: CheckpointRequest): Promise<CheckpointResult>;
  fence(req: FenceRequest): Promise<FenceResult>;
  mirror(req: MirrorRequest): Promise<MirrorResult>;
  view(req: ViewRequest): Promise<ViewResult>;
  promote(req: PromoteRequest): Promise<PromoteResult>;
}

// ── Ports injected into an assembly ──────────────────────────────────────

export interface SandboxRunRequest {
  command: string[];
  cwd?: string;
  env?: Record<string, string>;
  tier?: 'S0' | 'S1' | 'S2' | 'S3' | 'S4';
  timeoutMs?: number;
}

export interface SandboxRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  artifacts?: Array<{ path: string; digest: string }>;
}

export interface SandboxProvider {
  run(req: SandboxRunRequest): Promise<SandboxRunResult>;
}

export interface IWorkflowClient {
  start(def: unknown, input: JsonValue, opts: Record<string, unknown>): Promise<{ runId: string; position: Position; digest: string }>;
  signal(runId: string, event: unknown): Promise<void>;
  inspect(runId: string): Promise<unknown>;
}

export interface AgentConfig {
  workflow: IWorkflowClient;
  sandbox: SandboxProvider;
  history: BehaviorLog;
  skillIndex?: SkillIndex;
  memory?: MemoryPort;
  limits?: { maxReplan?: number; maxSteps?: number; maxToolCalls?: number };
}

export interface BehaviorRecord {
  runId: string;
  generation: number;
  parentLsn: string;
  kind: string;
  [key: string]: JsonValue;
}

export interface BehaviorLog {
  append(record: BehaviorRecord): { ok: boolean; lsn?: number; digest?: string; error?: string; field?: string };
  read(afterLsn?: number): BehaviorRecord[];
  head(): { lsn: number; digest: string };
  verify(): { ok: boolean; error?: string; lsn?: number };
}

export interface SkillIndex {
  retrieve(query: string, opts?: { topK?: number }): SkillEntry[];
}

export interface SkillEntry {
  id: string;
  path?: string[];
  steps: Array<{ op: string; [key: string]: JsonValue }>;
  [key: string]: JsonValue;
}

export interface MemoryPort {
  remember(entry: Record<string, JsonValue>): Promise<void>;
  recall(query: string): Promise<Array<Record<string, JsonValue>>>;
}

export interface PolicyDecision {
  allow: boolean;
  reason?: string;
}

export const ACCESS_ITEM_KINDS: readonly ['tool', 'skill', 'resource'];
export const ACCESS_WORKFLOW_KINDS: readonly ['resource2skill', 'skillopt'];
export const ACCESS_MODES: readonly ['enforce', 'observe'];
export const ACCESS_DISCLOSURE_KINDS: readonly [
  'access-mapping', 'network-prod', 'network-eval', 'tool-effects', 'skill-steps', 'evaluation',
];
export const ACCESS_DENIAL_STAGES: readonly ['pre-workflow', 'selection', 'release'];
export const ACCESS_DENIAL_SCHEMA: 'operon.denial/1';
export const ACCESS_DENIAL_FIELDS: readonly string[];
export const ACCESS_ERRORS: Readonly<Record<string, string>>;
export const ACCESS_DISCLOSURE_ERRORS: Readonly<Record<string, string>>;

// ── Access adapter over injected ports (pure; hash injected) ─────────────

export type AccessItemKind = 'tool' | 'skill' | 'resource';
export type AccessEffect = 'permit' | 'deny' | 'indeterminate';

export interface AccessItem {
  id: string;
  kind: AccessItemKind;
  description?: string;
  effects?: readonly string[];
}

export interface AccessSubject {
  type: string;
  id: string;
  roles?: readonly string[];
  attributes?: Record<string, unknown>;
  tenant?: string;
}

export interface AccessMappings {
  id: string;
  revision: number;
  mappingsDigest: string;
  policiesDigest: string;
  assignmentsDigest: string;
}

export const ACCESS_MAPPING_REVISION_FIELDS: readonly [
  'id', 'revision', 'mappingsDigest', 'policiesDigest', 'assignmentsDigest',
];
export function normalizeAccessMappingRevision(input: AccessMappings): AccessMappings;

export interface AccessDecision {
  effect: AccessEffect;
  policyId?: string;
  policyIds?: readonly string[];
}

export interface AccessDecisionRequest {
  subject: AccessSubject;
  action: string;
  resource: { type: string; id: string; attributes: Record<string, unknown> };
  context: Record<string, unknown>;
}

export type AccessDecider = (request: AccessDecisionRequest) => AccessEffect | AccessDecision;

export interface AccessProjection {
  subjectDigest: string;
  mappingsDigest: string;
  catalogDigest: string;
  accessDigest: string;
  visible: { tools: readonly string[]; skills: readonly string[]; resources: readonly string[] };
  visibleItems: readonly AccessItem[];
  excluded: ReadonlyArray<{ type: AccessItemKind; id: string; code: string; policyIds: readonly string[] }>;
}

export interface AccessRequires {
  tools?: readonly string[];
  skills?: readonly string[];
  resources?: readonly string[];
}

export interface AccessDenialRecord {
  schema: 'operon.denial/1';
  recordId: string;
  stage: 'pre-workflow' | 'selection' | 'release';
  code: string;
  message: string;
  subject: AccessSubject;
  actor: { kind: string; id: string; owner?: string };
  task: { id: string; kind: string; goal?: string; requires: AccessRequires };
  missing: { tools: readonly unknown[]; skills: readonly unknown[]; resources: readonly unknown[] };
  excluded: AccessProjection['excluded'];
  visible: { tools: number; skills: number; resources: number };
  accessDigest: string;
  mappingsDigest: string;
  trace: Record<string, unknown> | null;
  advisory: true;
  writesToSelectRound: false;
  at: number;
}

export type CanonicalHash = (canonicalJson: string) => string;

export class AccessError extends Error {
  constructor(code: string, message: string, details?: Record<string, unknown>);
  readonly code: string;
  readonly details: Record<string, unknown>;
}

export function digestOf(value: unknown, hash: CanonicalHash): string;
export function projectAccess(input: {
  subject: AccessSubject;
  catalog: readonly AccessItem[];
  mappings: AccessMappings;
  decide: AccessDecider;
  context?: Record<string, unknown>;
}, hash: CanonicalHash): AccessProjection;
export function selectItem(view: AccessProjection, ref: { kind: AccessItemKind; id: string }):
  | { ok: true; item: AccessItem }
  | { ok: false; code: string; cause: string; kind: AccessItemKind; id: string };
export function visiblePrompt(view: AccessProjection, options?: { refusalInstruction?: boolean }): string;
export function checkRequirements(view: AccessProjection, requires: AccessRequires):
  { ok: boolean; missing: { tools: readonly unknown[]; skills: readonly unknown[]; resources: readonly unknown[] } };
export function buildDenialRecord(input: Omit<AccessDenialRecord, 'recordId'>, hash: CanonicalHash): AccessDenialRecord;
export function preplanAccess(input: {
  subject: AccessSubject;
  catalog: readonly AccessItem[];
  mappings: AccessMappings;
  decide: AccessDecider;
  context?: Record<string, unknown>;
  requires: AccessRequires;
  task: { id: string; kind: string; goal?: string; requires: AccessRequires };
  actor: { kind: string; id: string; owner?: string };
  trace?: Record<string, unknown> | null;
  at: number;
}, hash: CanonicalHash):
  | { admitted: true; workflowGenerated: true; view: AccessProjection; prompt: string }
  | { admitted: false; workflowGenerated: false; code: string; missing: unknown; denial: AccessDenialRecord };
export function verifyDenialChain(entries: readonly unknown[], hash: CanonicalHash): { ok: boolean; length?: number; seq?: number; code?: string };
export class DenialLedger {
  constructor(hash: CanonicalHash);
  append(record: AccessDenialRecord): { ok: true; duplicate: boolean; seq: number; digest?: string };
  entries(): readonly unknown[];
  head(): unknown | null;
  verify(): { ok: boolean; length?: number; seq?: number; code?: string };
}

// ── Denial feedback: guardrail span, SkillOpt and SkillLens signals ──────

export const DENIAL_SPAN: { name: 'access.check'; verb: 'guardrail.check'; status: 'denied' };
export const SKILL_OPT_SIGNAL: { reasons: readonly ['FAILURE_RATE', 'TOOL_SURFACE_CHANGED']; hint: 'grant-change-or-rewrite' };
export const SKILL_LENS_VERDICT: { veto: 'veto'; admit: 'admit'; authorityGap: 'AUTHORITY_GAP' };
export const DENIAL_FEEDBACK_DEFAULTS: { minSamples: 20; cooldownMs: 3600000 };

export interface DenialSpan {
  traceId: string | null;
  spanId: string | null;
  parentSpanId: string | null;
  name: 'access.check';
  verb: 'guardrail.check';
  agent: string | null;
  taskPath: string;
  lsn: number | null;
  position: number | null;
  status: 'denied';
  errorType: string;
  durationTicks: 0;
  links: ReadonlyArray<{ kind: AccessItemKind; id: string; code: string }>;
  attributes: Record<string, string>;
  authoritative: false;
  advisory: true;
  writesToSelectRound: false;
}

export interface DenialSkillOptSignal {
  due: boolean;
  skillId: string | null;
  reasons: ReadonlyArray<'FAILURE_RATE' | 'TOOL_SURFACE_CHANGED'>;
  suppressed: ReadonlyArray<{ code: 'INSUFFICIENT_SAMPLES'; samples: number; need: number }
    | { code: 'COOLDOWN'; remainingMs: number }>;
  evidence: { samples: number; failures: number; failureRate: number; missingTools: readonly string[]; missingSkills: readonly string[] };
  denialIds: readonly string[];
  missingTools: readonly string[];
  missingSkills: readonly string[];
  toolSurfaceChanged: boolean;
  hint: 'grant-change-or-rewrite';
  advisory: true;
  writesToSelectRound: false;
}

export interface DenialSkillLensVerdict {
  verdict: 'veto' | 'admit';
  reason: 'AUTHORITY_GAP' | null;
  negativeTransferBlocked: boolean;
  denialIds: readonly string[];
  missingTools: readonly string[];
  skillId: string | null;
  advisory: true;
  writesToSelectRound: false;
}

export function denialSpan(record: AccessDenialRecord, hash: CanonicalHash): DenialSpan;
export function denialSkillOptSignal(input: {
  denials: readonly AccessDenialRecord[];
  skillId?: string | null;
  now?: number;
  lastRefineAt?: number | null;
  minSamples?: number;
  cooldownMs?: number;
}, hash: CanonicalHash): DenialSkillOptSignal;
export function denialSkillLensVerdict(input: {
  denials: readonly AccessDenialRecord[];
  skillId?: string | null;
}, hash: CanonicalHash): DenialSkillLensVerdict;
