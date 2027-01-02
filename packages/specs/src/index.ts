// @agentix-e/operon-specs -- shared contracts, closed vocabularies and pure
// deterministic helpers.
//
// This package imports nothing and reads no environment: closed sets that
// another package or the host switches on, plus pure validation and access
// adapter functions whose external effects (hashing) are injected by callers.
// Adding a member is a contract change rather than a convenience.

// ── Closed vocabularies ──────────────────────────────────────────────────

export const CAPABILITIES = Object.freeze(
  ['agent', 'sandbox', 'skills', 'gateway'] as const,
);

export const TASK_KINDS = Object.freeze([
  'call', 'do', 'fork', 'emit', 'for', 'listen', 'raise', 'run', 'set', 'switch', 'try', 'wait',
] as const);

export const RUN_STATES = Object.freeze([
  'created', 'running', 'waiting', 'suspended', 'completed', 'failed', 'cancelled',
] as const);

// ── StoragePort: the nine-method generic persistence port ───────────────

export const STORAGE_METHODS = Object.freeze([
  'append', 'read', 'position', 'fold', 'checkpoint', 'fence', 'mirror', 'view', 'promote',
] as const);

export const STORAGE_IDEMPOTENCY_SCOPES = Object.freeze(['content', 'intent'] as const);

export const STORAGE_ERRORS = Object.freeze({
  EPOCH_FENCED: 'E_STORAGE_EPOCH_FENCED',
  POSITION_CONFLICT: 'E_STORAGE_POSITION_CONFLICT',
  IDEMPOTENCY_CONFLICT: 'E_STORAGE_IDEMPOTENCY_CONFLICT',
  NOT_FOUND: 'E_STORAGE_NOT_FOUND',
  READ_ONLY: 'E_STORAGE_READ_ONLY',
  UNSUPPORTED: 'E_STORAGE_UNSUPPORTED',
  SCHEMA: 'E_STORAGE_SCHEMA',
} as const);

export const STORAGE_WRITE_ORDER = Object.freeze(['idempotent-fold', 'epoch-fence', 'cas'] as const);

// ── AskUser: the twelve-field closed envelope ───────────────────────────

export const ASK_FIELDS = Object.freeze([
  'questionId', 'questionHash', 'slots', 'options', 'defaultPolicy', 'blocking',
  'timeoutTicks', 'dedupeKey', 'generation', 'irreversible', 'actorScope', 'source',
] as const);

// The one AskUser vocabulary: every refusal code is spelled once here, and
// the closed list is derived from the named map so a package that branches on
// a code references the constant instead of retyping the string.
export const ASK_ERROR_CODES = Object.freeze({
  UNKNOWN_FIELD: 'E_ASK_UNKNOWN_FIELD',
  MISSING_REQUIRED: 'E_ASK_MISSING_REQUIRED',
  GENERATION_MISMATCH: 'E_ASK_GENERATION_MISMATCH',
  DUPLICATE_ANSWER: 'E_ASK_DUPLICATE_ANSWER',
  EXPIRED: 'E_ASK_EXPIRED',
  CLOSED: 'E_ASK_CLOSED',
  UNAUTHORIZED_ACTOR: 'E_ASK_UNAUTHORIZED_ACTOR',
  FREE_TEXT_INVALID: 'E_ASK_FREE_TEXT_INVALID',
  METADATA_INVALID: 'E_ASK_METADATA_INVALID',
} as const);

export const ASK_ERRORS = Object.freeze([
  ASK_ERROR_CODES.UNKNOWN_FIELD, ASK_ERROR_CODES.MISSING_REQUIRED, ASK_ERROR_CODES.GENERATION_MISMATCH,
  ASK_ERROR_CODES.DUPLICATE_ANSWER, ASK_ERROR_CODES.EXPIRED, ASK_ERROR_CODES.CLOSED,
  ASK_ERROR_CODES.UNAUTHORIZED_ACTOR, ASK_ERROR_CODES.FREE_TEXT_INVALID, ASK_ERROR_CODES.METADATA_INVALID,
] as const);

// AskUser metadata: one optional, opaque, bounded JSON object that the host or
// the system uses to identify, correlate or route a question (a trace id, a
// ticket reference, the tool call that raised it). Operon never interprets it;
// it is validated and frozen, is not part of `questionHash` or `dedupeKey`
// (identity and answer matching do not depend on it), and the key is omitted
// when no caller supplies one, so envelopes without metadata stay byte-identical
// to AskUser v1.1.
export const ASK_OPTIONAL_FIELDS = Object.freeze(['metadata'] as const);
export const ASK_METADATA = Object.freeze({ maxBytes: 2048, maxDepth: 4, maxKeys: 32 } as const);

export type AskMetadataProblem =
  | 'not-an-object' | 'empty-key' | 'too-many-keys' | 'not-json' | 'too-deep' | 'too-large';

export const ASK_POLICIES = Object.freeze(['safe-guess-with-assumption', 'suspend-for-human'] as const);

export const ASK_ANSWER_FIELDS = Object.freeze([
  'answerId', 'questionHash', 'optionValue', 'value', 'generation', 'actor', 'atTick', 'freeText',
] as const);

// AskUser v1.1: free text is a bounded stand-alone answer. `Other` is a derived
// presentation row, never stored in `options` and never part of questionHash.
export const ASK_FREE_TEXT = Object.freeze({ maxChars: 1000 } as const);
export const OTHER_VALUE = '__other__' as const;
export const OTHER_ROW = Object.freeze({
  kind: 'other', label: 'Other', displayLabel: 'Other', value: OTHER_VALUE, freeText: true, recommended: false,
} as const);

export type FreeTextProblem = 'not-a-string' | 'empty' | 'too-long' | 'control-char';

export type PresentationRow = Readonly<{
  kind: 'option'; label: string; displayLabel: string; value: string;
  description?: string; header?: string; recommended: boolean;
}> | typeof OTHER_ROW;

export function canonicalAskJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) as string;
  if (Array.isArray(value)) return `[${(value as unknown[]).map(canonicalAskJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(
    (k) => `${JSON.stringify(k)}:${canonicalAskJson(record[k])}`,
  ).join(',')}}`;
}

/** Return the closed free-text problem name, or null when the text is valid. */
export function freeTextProblem(
  freeText: unknown,
  maxChars: number = ASK_FREE_TEXT.maxChars,
): FreeTextProblem | null {
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new TypeError('maxChars must be a positive integer');
  }
  if (typeof freeText !== 'string') return 'not-a-string';
  if (freeText.trim().length === 0) return 'empty';
  if ([...freeText].length > maxChars) return 'too-long';
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(freeText)) return 'control-char';
  return null;
}

function metadataValueProblem(value: unknown, depth: number): AskMetadataProblem | null {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? null : 'not-json';
  if (depth > ASK_METADATA.maxDepth) return 'too-deep';
  if (Array.isArray(value)) {
    for (const item of value) {
      const problem = metadataValueProblem(item, depth + 1);
      if (problem !== null) return problem;
    }
    return null;
  }
  if (typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (key.length === 0) return 'empty-key';
      const problem = metadataValueProblem(child, depth + 1);
      if (problem !== null) return problem;
    }
    return null;
  }
  return 'not-json';
}

function utf8Length(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) as number;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/**
 * Return the closed problem name for an AskUser metadata carrier, or null when
 * it is a bounded JSON object. Depth counts nested containers below the root,
 * and the bound is the UTF-8 length of the serialized object, so a caller
 * knows the cost before a question ever reaches a store or an event log.
 */
export function askMetadataProblem(metadata: unknown): AskMetadataProblem | null {
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return 'not-an-object';
  const record = metadata as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length > ASK_METADATA.maxKeys) return 'too-many-keys';
  for (const key of keys) {
    if (key.length === 0) return 'empty-key';
    const problem = metadataValueProblem(record[key], 1);
    if (problem !== null) return problem;
  }
  const bytes = utf8Length(JSON.stringify(record));
  if (bytes > ASK_METADATA.maxBytes) return 'too-large';
  return null;
}

type PresentationEnvelope = {
  readonly options: ReadonlyArray<Record<string, unknown>>;
};

type OptionInput = {
  readonly label: string;
  readonly value: string;
  readonly recommended?: boolean;
  readonly description?: string;
  readonly header?: string;
};

/** Derive the presentation rows: stored options first, exactly one derived Other last. */
export function presentationRows(envelope: PresentationEnvelope): readonly PresentationRow[] {
  if (envelope === null || typeof envelope !== 'object' || !Array.isArray(envelope.options)) {
    throw new TypeError('presentationRows needs an ask envelope with an options array');
  }
  const rows: PresentationRow[] = envelope.options.map((raw) => {
    const option = raw as OptionInput;
    const base = {
      kind: 'option' as const,
      label: option.label,
      displayLabel: option.recommended ? `${option.label} (Recommended)` : option.label,
      value: option.value,
      recommended: Boolean(option.recommended),
    };
    const row: PresentationRow = {
      ...base,
      ...(option.description === undefined ? {} : { description: option.description }),
      ...(option.header === undefined ? {} : { header: option.header }),
    };
    return Object.freeze(row);
  });
  rows.push(OTHER_ROW);
  return Object.freeze(rows);
}

/** Digest the derived rows with a caller-supplied canonical hash (specs owns no crypto). */
export function presentationDigest(
  envelope: PresentationEnvelope,
  hash: (value: unknown) => string,
): string {
  if (typeof hash !== 'function') throw new TypeError('presentationDigest needs a hash function');
  return hash(presentationRows(envelope));
}

// ── Behaviour history: append-only, seven forbidden fields ───────────────

export const BEHAVIOR_FORBIDDEN_FIELDS = Object.freeze([
  'reflection', 'optimization', 'skillGeneration', 'trainingSignal',
  'promptUpdate', 'reward', 'gradient',
] as const);

export const BEHAVIOR_ALLOWED_FIELDS = Object.freeze([
  'runId', 'generation', 'parentLsn', 'kind', 'taskPath', 'tool',
  'args_digest', 'outcome', 'verdict', 'direction', 'fault', 'tick', 'actor', 'redacted',
] as const);

export const BEHAVIOR_ERRORS = Object.freeze({
  FORBIDDEN: 'E_AGENT_OPTIMIZATION_FORBIDDEN',
  FROZEN: 'E_AGENT_HISTORY_FROZEN',
  CHAIN: 'E_AGENT_HISTORY_CHAIN_BROKEN',
  ORDER: 'E_AGENT_HISTORY_ORDER',
  REDACTION: 'E_AGENT_REDACTION_INCOMPLETE',
} as const);

// ── Skill quality gates: fixed order, each may refuse ────────────────────

export const SKILL_GATE_ORDER = Object.freeze(
  ['safety', 'executability', 'completeness', 'lift'] as const,
);

// The release ordering appends the judge-audit gate after the four quality
// gates: existing quality-gate ranks stay untouched, and a release under the
// audited policy cannot proceed without an evaluator identity and calibration.
export const JUDGE_AUDIT_GATE = 'judge-audited' as const;

export const SKILL_RELEASE_GATE_ORDER = Object.freeze([
  ...SKILL_GATE_ORDER, JUDGE_AUDIT_GATE,
] as const);

export const JUDGE_ERRORS = Object.freeze({
  E_JUDGE_PORT_INVALID: 'E_JUDGE_PORT_INVALID',
  E_JUDGE_BUDGET_EXHAUSTED: 'E_JUDGE_BUDGET_EXHAUSTED',
  E_JUDGE_AUDIT_FAILED: 'E_JUDGE_AUDIT_FAILED',
} as const);

// Shared by skill review and client projections: candidate steps are lines
// of this synthetic review file, addressed by /steps/<index> pointers.
export const SKILL_REVIEW_FILE = 'skill.steps' as const;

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
} as const);

// ── Agent verdicts and decisions ─────────────────────────────────────────

export const VERDICT_STATUSES = Object.freeze(['pass', 'fail', 'needs_human'] as const);

export const DECISIONS = Object.freeze(['accept', 'reject', 'escalate'] as const);

// ── AG-UI event vocabulary (folding subset) ──────────────────────────────

export const AGUI_EVENT_TYPES = Object.freeze([
  'RUN_STARTED', 'STATE_SNAPSHOT', 'STATE_DELTA', 'TEXT_MESSAGE_CONTENT',
  'CUSTOM', 'RUN_INTERRUPTED', 'RUN_FINISHED',
] as const);

// ── Playground client vocabulary ──────────────────────────────────────────
// Four product entries, seven view kinds and the client side of AG-UI. The
// vocabulary lives here so the client, the gateway and the documents name the
// same closed sets.

export const PLAYGROUND_ENTRIES = Object.freeze(['build', 'learn', 'import', 'improve'] as const);

export const PLAYGROUND_VIEW_KINDS = Object.freeze([
  'agent.run', 'agent.plan', 'agent.lineage', 'agent.diagnostics', 'skill.wiki', 'skill.candidate',
  'agent.ask',
] as const);

export const AGUI_CLIENT_EVENTS = Object.freeze([
  'STATE_SNAPSHOT', 'STATE_DELTA', 'MESSAGES_SNAPSHOT', 'MESSAGES_DELTA', 'CUSTOM',
] as const);

export const AGUI_CUSTOM_NAMES = Object.freeze(['on_interrupt', 'on_answer'] as const);

// ── Review protocol ──────────────────────────────────────────────────────

export const REVIEW_DECISIONS = Object.freeze(['approve', 'request-changes', 'comment'] as const);

export const REVIEW_ERRORS = Object.freeze({
  ANCHOR_DRIFT: 'E_REVIEW_ANCHOR_DRIFT',
  STALE_DECISION: 'E_REVIEW_STALE_DECISION',
  SELF_REVIEW: 'E_REVIEW_SELF_REVIEW',
  THREAD_CLOSED: 'E_REVIEW_THREAD_CLOSED',
  UNKNOWN_THREAD: 'E_REVIEW_UNKNOWN_THREAD',
  DECISION_INVALID: 'E_REVIEW_DECISION_INVALID',
} as const);

// ── Skill review provider contract ──────────────────────────────────────
// A host-injected reviewer is advisory: it may only contribute annotations
// to an open skill review and never decide or register the candidate. The
// contract name, event names, failure codes and skipped-finding reasons are
// shared vocabulary so hosts and the core agree without importing each other.

export const SKILL_REVIEW_PROVIDER_CONTRACT = 'operon.skills.review-provider' as const;

export const SKILL_REVIEW_EVENTS = Object.freeze({
  REQUESTED: 'operon.skills.review.requested',
  COMPLETED: 'operon.skills.review.completed',
  DEGRADED: 'operon.skills.review.degraded',
} as const);

export const SKILL_REVIEW_PROVIDER_ERRORS = Object.freeze({
  PROVIDER_INVALID: 'E_HITL_PROVIDER_INVALID',
  PROVIDER_ABSENT: 'E_HITL_PROVIDER_ABSENT',
  PROVIDER_FAILED: 'E_HITL_PROVIDER_FAILED',
} as const);

export const SKILL_REVIEW_SKIP_REASONS = Object.freeze([
  'anchor-drift', 'empty-body', 'invalid-finding',
] as const);

// Positions start at 1 in a replicated log; 0 is the empty cursor.
export const NO_POSITION = -1;

// ── Branded primitives ───────────────────────────────────────────────────
export type Position = number & { readonly __brand: 'Position' };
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

// The sandbox port is the same twelve-field closed request the user plane
// accepts (`/sandbox/run`) and the same byte-shaped result the gateway emits.
// Keeping one shape here means a provider cannot be handed a field that the
// gateway would refuse, and a caller cannot read a field the gateway never
// produced. The twelfth field binds a request to a content-addressed
// environment key; it is the only way to name an installed environment, and a
// request that carries one never falls back to the host environment.
export interface SandboxArtifactRef {
  path: string;
  digest: string;
}

export interface SandboxEnvironmentBinding {
  /** 64 lowercase hex characters: the content address of a materialized environment. */
  key: string;
}

export interface SandboxRunRequest {
  opId: string;
  skillDigest?: string | null;
  runtime?: string;
  intent?: unknown;
  capabilities?: readonly string[];
  command: string[];
  stdinBytes?: Uint8Array | null;
  mounts?: ReadonlyArray<Record<string, unknown>>;
  limits?: Record<string, unknown>;
  network?: string;
  closureEpoch?: number;
  environment?: SandboxEnvironmentBinding | null;
}

export interface SandboxRunResult {
  exitCode: number;
  stdoutBytes: Uint8Array;
  stderrBytes: Uint8Array;
  artifacts?: ReadonlyArray<SandboxArtifactRef>;
  sbomDigest?: string;
  attestation?: string;
  providerId?: string;
  checks?: { effectiveTier: string; degraded: boolean; providerId?: string | undefined };
  timings?: unknown;
}

export type SandboxFilesystem = 'memory' | 'overlay' | 'rootfs';

/** What a sandbox provider can honestly promise before a run starts. */
export interface SandboxProviderDescription {
  readonly providerId: string;
  readonly capabilities: readonly string[];
  readonly filesystem: SandboxFilesystem;
  /** Whether a request naming `environment` can be served without host leakage. */
  readonly envBinding: boolean;
  readonly network: boolean;
}

export interface SandboxProvider {
  run(req: SandboxRunRequest): Promise<SandboxRunResult>;
  describe?(): SandboxProviderDescription;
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
  oak?: OakKernelPort;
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
}

export interface MemoryPort {
  remember(entry: Record<string, JsonValue>): Promise<void>;
  recall(query: string): Promise<Array<Record<string, JsonValue>>>;
}

// ── OakKernelPort: the compiled-kernel tool seam ─────────────────────────
// A host injects one implementation of this port; the agent projects the
// frozen kernel's typed functions as tools and executes them through it.
// The kernel engine and the provider contract live in @agentix-e/operon-runtime (oak engine);
// this closed vocabulary is the only shape agent and skills may depend on.

export const OAK_KERNEL_PORT = 'operon.oak.port/1' as const;

export interface OakKernelToolDescriptor {
  readonly name: string;
  readonly accepts: string;
  readonly returns: string;
  readonly params: readonly string[];
  readonly kernelId: string;
  readonly generation: number;
}

export interface OakKernelToolResult {
  readonly ok: boolean;
  readonly kind?: string;
  readonly value?: unknown;
  readonly trace?: unknown;
  readonly code?: string;
  readonly message?: string;
}

export interface OakKernelPort {
  readonly contract: typeof OAK_KERNEL_PORT;
  list(): readonly OakKernelToolDescriptor[];
  execute(
    name: string,
    input: unknown,
    options?: { readonly slots?: Record<string, unknown> },
  ): OakKernelToolResult;
}

// ── Memory runtime: closed, host-neutral provider contract ───────────────
// Near (device-local) and far (host-controlled) memory are merged by the
// runtime only through an injected provider. Operon defines the envelope
// vocabulary below; it defines no storage, tenancy or identity model. Ticket
// semantics (subject/device/query binding, expiry, single use, signature)
// belong to the host and are carried as an opaque reference.

export const MEMORY_PROVIDER_CONTRACT = 'operon.memory.provider' as const;

export const MEMORY_SCHEMA_VERSIONS = Object.freeze({
  ENVELOPE: 'operon.memory.envelope/1',
  TICKET: 'operon.memory.ticket/1',
  REQUEST: 'operon.memory.request/1',
  ANSWER: 'operon.memory.answer/1',
} as const);

export const MEMORY_ORIGINS = Object.freeze(['local', 'remote'] as const);

export const MEMORY_PROVIDER_REQUIRED_METHODS = Object.freeze(['recall'] as const);
export const MEMORY_PROVIDER_OPTIONAL_METHODS = Object.freeze([
  'describe', 'deviceId', 'ownerOf', 'propose',
] as const);
export const MEMORY_PROVIDER_FIELDS = Object.freeze([
  'name', 'recall', 'describe', 'deviceId', 'ownerOf', 'propose',
] as const);

export const MEMORY_USABLE_STATES = Object.freeze(['active'] as const);
export const MEMORY_ORIGIN_RANK = Object.freeze({ local: 0, remote: 1 } as const);

export const MEMORY_LIMITS = Object.freeze({
  maxItems: 64,
  defaultMaxItems: 8,
  maxQueryChars: 500,
  maxTextChars: 2000,
  maxIdChars: 256,
  maxTicketChars: 4096,
} as const);

// Client-asserted identity or client-injected memory in a host API request is
// refused: the provider's ownerOf()/deviceId() are the only authority.
export const MEMORY_RESERVED_REQUEST_FIELDS = Object.freeze([
  'memory', 'memories', 'items', 'owner', 'ownerId', 'subject', 'identity',
  'userId', 'user', 'tenant', 'tenantId', 'device', 'deviceId',
] as const);

export const MEMORY_ERRORS = Object.freeze({
  PROVIDER_INVALID: 'E_MEMORY_PROVIDER_INVALID',
  PROVIDER_MISSING_METHOD: 'E_MEMORY_PROVIDER_MISSING_METHOD',
  PROVIDER_FAILED: 'E_MEMORY_PROVIDER_FAILED',
  REQUEST_INVALID: 'E_MEMORY_REQUEST_INVALID',
  TICKET_MISSING: 'E_MEMORY_TICKET_MISSING',
  TICKET_INVALID: 'E_MEMORY_TICKET_INVALID',
  TICKET_EXPIRED: 'E_MEMORY_TICKET_EXPIRED',
  TICKET_REPLAYED: 'E_MEMORY_TICKET_REPLAYED',
  EVENT_INVALID: 'E_MEMORY_EVENT_INVALID',
  ANSWER_INVALID: 'E_MEMORY_ANSWER_INVALID',
} as const);

export const MEMORY_TICKET_ERRORS = Object.freeze([
  'E_MEMORY_TICKET_MISSING', 'E_MEMORY_TICKET_INVALID',
  'E_MEMORY_TICKET_EXPIRED', 'E_MEMORY_TICKET_REPLAYED',
] as const);

export const MEMORY_AGUI = Object.freeze({
  TRIGGER_NAME: 'on_interrupt',
  ANSWER_TYPE: 'cloud.event',
} as const);

// Additive-within-major: a `/1` schema may gain optional fields; consumers
// ignore unknown optional fields and providers accept absent ones. Removing or
// re-meaning a field requires `/2`.
export const MEMORY_SCHEMA_POLICY = 'additive-within-major' as const;

// ── Session memory adapter: a reusable content backend shape ──────────────
// A session memory ingests whole sessions and returns ranked search hits.
// Host packages adapt their session memory (a linked provider or an injected
// factory) to their own memory backend with this pure mapping, so recall order
// and ingest receipts map identically on every host without a shared runtime
// dependency. The adapter performs no I/O beyond the injected store and never
// imports a provider implementation.

export interface SessionMemoryTurn {
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

export interface SessionMemorySession {
  readonly id: string;
  readonly at: number;
  readonly turns: readonly SessionMemoryTurn[];
}

export interface SessionMemoryHit {
  readonly text: string;
  readonly score?: number;
  readonly at?: number;
}

export interface SessionMemoryIngestReport {
  readonly sessions: number;
  readonly turns: number;
  readonly skipped: readonly string[];
  readonly duplicates: number;
  readonly replaced: number;
}

export interface SessionMemoryStore {
  ingest(sessions: readonly SessionMemorySession[]): Promise<SessionMemoryIngestReport> | SessionMemoryIngestReport;
  search(
    query: string,
    options: { readonly limit: number },
  ): Promise<readonly SessionMemoryHit[]> | readonly SessionMemoryHit[];
}

export interface SessionMemoryBackendOptions {
  readonly store: SessionMemoryStore;
  readonly idPrefix: string;
  readonly now: () => number;
  readonly digest: (value: unknown) => string;
}

export interface SessionMemoryRecallRequest {
  readonly query: string;
  readonly limit: number;
}

export interface SessionMemoryProposeRequest {
  readonly id: string | null;
  readonly text: string;
}

export interface SessionMemoryItem {
  readonly id: string;
  readonly text: string;
  readonly score: number;
  readonly state: 'active';
}

export interface SessionMemoryDecision {
  readonly admitted: boolean;
  readonly id: string | null;
  readonly reason: string;
}

export interface SessionMemoryBackend {
  recall(request: SessionMemoryRecallRequest): Promise<readonly SessionMemoryItem[]>;
  propose(request: SessionMemoryProposeRequest): Promise<SessionMemoryDecision>;
}

/**
 * Map a session memory store onto a recall/propose content backend.
 *
 * `propose` ingests one user turn as a session whose id is the caller's entry
 * id or a content digest, mapping the ingest receipt to `stored`, `duplicate`,
 * `replaced` or `rejected`. `recall` ranks search hits in returned order and
 * truncates to the requested limit.
 */
export function createSessionMemoryBackend(options: SessionMemoryBackendOptions): SessionMemoryBackend {
  const { store, idPrefix, now, digest } = options;
  const backend: SessionMemoryBackend = {
    recall: async (request) => {
      const hits = await store.search(request.query, { limit: request.limit });
      return hits.slice(0, request.limit).map((hit, index) => Object.freeze({
        id: `${idPrefix}:${index}`,
        text: hit.text,
        score: typeof hit.score === 'number' ? hit.score : 0,
        state: 'active' as const,
      }));
    },
    propose: async (request) => {
      const sessionId = request.id ?? `${idPrefix}-${digest({ text: request.text }).slice(0, 16)}`;
      const report = await store.ingest([{
        id: sessionId,
        at: now(),
        turns: [{ role: 'user' as const, content: request.text }],
      }]);
      if (report.duplicates > 0) return { admitted: false, id: sessionId, reason: 'duplicate' };
      if (report.skipped.length > 0) return { admitted: false, id: sessionId, reason: 'rejected' };
      if (report.replaced > 0) return { admitted: false, id: sessionId, reason: 'replaced' };
      return { admitted: true, id: sessionId, reason: 'stored' };
    },
  };
  return Object.freeze(backend);
}

// ── Shared lexical memory ranking ─────────────────────────────────────────
//
// Host memory backends (browser, node, cluster, federation) all expose a local
// lexical recall. They share this one deterministic ranker so every host
// analyzes text and scores entries the same way: Unicode-normalized token
// runs, single-character terms for CJK scripts, an English stop-word filter, a
// conservative English suffix fold, and BM25 scoring (term-frequency
// saturation, inverse document frequency over the candidate entries and
// length normalization). Ties break on ascending entry id, so a recall over
// the same entries always returns the same order.

export interface MemoryRankEntry {
  readonly id: string;
  readonly text: string;
}

export interface MemoryRankedEntry<T extends MemoryRankEntry> {
  readonly entry: T;
  readonly score: number;
}

export const MEMORY_RANK = Object.freeze({ k1: 1.2, b: 0.75 });

const MEMORY_STOPWORDS: ReadonlySet<string> = new Set([
  'a', 'about', 'above', 'after', 'again', 'all', 'also', 'am', 'an', 'and', 'any', 'are', 'as', 'at',
  'be', 'because', 'been', 'before', 'being', 'below', 'between', 'both', 'but', 'by',
  'can', 'could', 'd', 'did', 'do', 'does', 'doing', 'done', 'down', 'during',
  'each', 'few', 'for', 'from', 'further', 'had', 'has', 'have', 'having', 'he', 'her', 'here', 'hers',
  'herself', 'him', 'himself', 'his', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'itself',
  'just', 'll', 'm', 'may', 'me', 'might', 'more', 'most', 'must', 'my', 'myself',
  'no', 'nor', 'not', 'now', 'o', 'of', 'off', 'on', 'once', 'only', 'or', 'other', 'our', 'ours',
  'ourselves', 'out', 'over', 'own', 're', 's', 'same', 'shall', 'she', 'should', 'so', 'some',
  'such', 't', 'than', 'that', 'the', 'their', 'theirs', 'them', 'themselves', 'then', 'there',
  'these', 'they', 'this', 'those', 'through', 'to', 'too', 'under', 'until', 'up', 'us', 've',
  'very', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'while', 'who', 'whom', 'whose',
  'why', 'will', 'with', 'would', 'y', 'you', 'your', 'yours', 'yourself', 'yourselves',
]);

const MEMORY_CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const MEMORY_WORD_RUN = /[\p{L}\p{N}]+/gu;
const MEMORY_ASCII_LETTERS = /^[a-z]+$/;
const MEMORY_DOUBLED_ENDING = /([b-df-hj-np-tv-z])\1$/;

// Irregular English inflections that a suffix fold cannot reach. Each entry
// maps an irregular form to the regular base form, which is then folded like
// any other token, so `bought` and `buy` share one stem. Only forms whose
// part of speech is unambiguous are listed: words such as `left`, `felt` or
// `lives` are also common base forms and stay untouched.
const MEMORY_IRREGULAR_WORDS: ReadonlyMap<string, string> = new Map(Object.entries({
  ate: 'eat', begun: 'begin', began: 'begin', broke: 'break', broken: 'break',
  built: 'build', bought: 'buy', caught: 'catch', children: 'child', chose: 'choose',
  chosen: 'choose', came: 'come', drank: 'drink', drunk: 'drink', drove: 'drive',
  driven: 'drive', drew: 'draw', drawn: 'draw', eaten: 'eat', fed: 'feed',
  fell: 'fall', fallen: 'fall', feet: 'foot', flew: 'fly', flown: 'fly',
  found: 'find', geese: 'goose', given: 'give', gave: 'give', gone: 'go',
  got: 'get', gotten: 'get', grew: 'grow', grown: 'grow', held: 'hold',
  kept: 'keep', knew: 'know', known: 'know', lost: 'lose', made: 'make',
  men: 'man', met: 'meet', mice: 'mouse', paid: 'pay', people: 'person',
  ran: 'run', ridden: 'ride', rode: 'ride', sat: 'sit', saw: 'see',
  seen: 'see', sent: 'send', slept: 'sleep', sold: 'sell', spoke: 'speak',
  spoken: 'speak', spent: 'spend', stood: 'stand', taught: 'teach', teeth: 'tooth',
  told: 'tell', took: 'take', taken: 'take', thought: 'think', threw: 'throw',
  thrown: 'throw', went: 'go', won: 'win', wore: 'wear', worn: 'wear',
  women: 'woman', wrote: 'write', written: 'write',
}));

function collapseDoubledEnding(stem: string): string {
  return MEMORY_DOUBLED_ENDING.test(stem) ? stem.slice(0, -1) : stem;
}

function foldEnglishSuffix(token: string): string {
  if (token.length < 4 || !MEMORY_ASCII_LETTERS.test(token)) return token;
  let stem = token;
  if (stem.endsWith('sses')) stem = stem.slice(0, -2);
  else if (stem.endsWith('ies')) stem = `${stem.slice(0, -3)}y`;
  else if (stem.endsWith('es') && stem.length > 4 && /(?:s|x|z|ch|sh)es$/.test(stem)) stem = stem.slice(0, -2);
  else if (stem.endsWith('ing') && stem.length > 5) stem = collapseDoubledEnding(stem.slice(0, -3));
  else if (stem.endsWith('ed') && stem.length > 4) stem = collapseDoubledEnding(stem.slice(0, -2));
  else if (stem.endsWith('ly') && stem.length > 4) stem = stem.slice(0, -2);
  else if (stem.endsWith('s') && !stem.endsWith('ss') && !stem.endsWith('us') && !stem.endsWith('is')) {
    stem = stem.slice(0, -1);
  }
  // A trailing silent `e` folds too, so `move`, `moves`, `moved` and `moving`
  // all land on one stem.
  return stem.length > 3 && stem.endsWith('e') ? stem.slice(0, -1) : stem;
}

function foldEnglishStem(token: string): string {
  if (token.length < 4 || !MEMORY_ASCII_LETTERS.test(token)) return token;
  // A suffix strip can expose another suffix: the plural `weddings` strips to
  // `wedding`, which must still fold its `ing` like the singular does. Re-fold
  // only the verb/adverb suffixes on later passes so a plural strip never
  // cascades into a second plural strip (`database` and `databases` agree).
  let stem = foldEnglishSuffix(token);
  for (let pass = 0; pass < 2 && stem.length >= 4; pass += 1) {
    let next = stem;
    if (stem.endsWith('ing') && stem.length > 5) next = collapseDoubledEnding(stem.slice(0, -3));
    else if (stem.endsWith('ed') && stem.length > 4) next = collapseDoubledEnding(stem.slice(0, -2));
    else if (stem.endsWith('ly') && stem.length > 4) next = stem.slice(0, -2);
    if (next === stem) break;
    stem = next;
  }
  return stem;
}

function addMemoryToken(tokens: string[], word: string): void {
  if (MEMORY_STOPWORDS.has(word)) return;
  const base = MEMORY_IRREGULAR_WORDS.get(word) ?? word;
  tokens.push(foldEnglishStem(base));
}

/**
 * Analyze memory text into ranking terms. Text is NFKC-normalized and
 * lowercased, split into letter/digit runs, CJK characters become single-character
 * terms, English stop words are dropped, irregular English inflections map to
 * their base form and English tokens fold a conservative set of suffixes. The
 * returned list keeps duplicates so term frequencies are observable.
 */
export function tokenizeMemoryText(text: string): readonly string[] {
  const tokens: string[] = [];
  for (const run of text.normalize('NFKC').toLowerCase().match(MEMORY_WORD_RUN) ?? []) {
    let word = '';
    for (const char of run) {
      if (MEMORY_CJK_CHAR.test(char)) {
        if (word.length > 0) {
          addMemoryToken(tokens, word);
          word = '';
        }
        tokens.push(char);
      } else {
        word += char;
      }
    }
    if (word.length > 0) addMemoryToken(tokens, word);
  }
  return Object.freeze(tokens);
}

/**
 * Rank candidate entries against a query with BM25 over the analyzed tokens.
 * Entries with no matching term are omitted, scores are strictly positive,
 * equal scores order by ascending id and the result is truncated to `limit`.
 */
export function rankMemoryEntries<T extends MemoryRankEntry>(
  entries: readonly T[],
  query: string,
  limit: number,
): readonly MemoryRankedEntry<T>[] {
  if (entries.length === 0 || !(limit >= 1)) return Object.freeze([]);
  const queryTerms = [...new Set(tokenizeMemoryText(query))];
  if (queryTerms.length === 0) return Object.freeze([]);
  const documents: Array<{ readonly entry: T; readonly counts: ReadonlyMap<string, number>; readonly length: number }> = [];
  let totalLength = 0;
  for (const entry of entries) {
    const tokens = tokenizeMemoryText(entry.text);
    if (tokens.length === 0) continue;
    const counts = new Map<string, number>();
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    documents.push({ entry, counts, length: tokens.length });
    totalLength += tokens.length;
  }
  if (documents.length === 0) return Object.freeze([]);
  const total = documents.length;
  const averageLength = totalLength / total;
  const weights = new Map<string, number>();
  for (const term of queryTerms) {
    let frequency = 0;
    for (const document of documents) {
      if (document.counts.has(term)) frequency += 1;
    }
    if (frequency > 0) weights.set(term, Math.log(1 + (total - frequency + 0.5) / (frequency + 0.5)));
  }
  const scored: Array<MemoryRankedEntry<T>> = [];
  for (const document of documents) {
    let score = 0;
    for (const [term, weight] of weights) {
      const tf = document.counts.get(term);
      if (tf === undefined) continue;
      const norm = MEMORY_RANK.k1 * (1 - MEMORY_RANK.b + MEMORY_RANK.b * (document.length / averageLength));
      score += weight * ((tf * (MEMORY_RANK.k1 + 1)) / (tf + norm));
    }
    if (score > 0) scored.push(Object.freeze({ entry: document.entry, score }));
  }
  scored.sort((left, right) => (right.score - left.score)
    || (left.entry.id < right.entry.id ? -1 : left.entry.id > right.entry.id ? 1 : 0));
  return Object.freeze(scored.slice(0, limit));
}

// ── Shared semantic and hybrid memory ranking ────────────────────────────
//
// A host that owns an embedding provider can fuse a cosine similarity ranking
// with the shared BM25 ranking through Reciprocal Rank Fusion, so every host
// combines lexical and semantic evidence the same way. The embedder is
// injected and only ever receives text; vectors are cached per text for the
// lifetime of the ranker so a repeated recall embeds each entry once. A host
// without an embedder gets the deterministic lexical ranker unchanged.

export const MEMORY_RRF_K = 60;

export interface MemoryEmbedder {
  embed(
    texts: readonly string[],
  ): Promise<readonly (readonly number[])[]> | readonly (readonly number[])[];
}

export interface MemoryRecallRanker {
  readonly mode: 'lexical' | 'hybrid';
  recall<T extends MemoryRankEntry>(
    entries: readonly T[],
    query: string,
    limit: number,
  ): Promise<readonly MemoryRankedEntry<T>[]>;
}

function isMemoryVector(value: unknown): value is readonly number[] {
  return Array.isArray(value) && value.length > 0
    && value.every((entry: unknown) => typeof entry === 'number' && Number.isFinite(entry));
}

/**
 * Cosine similarity between two equal-length non-empty finite numeric vectors.
 * A zero-norm vector has similarity 0.
 */
export function memoryVectorSimilarity(left: readonly number[], right: readonly number[]): number {
  if (!isMemoryVector(left) || !isMemoryVector(right) || left.length !== right.length) {
    throw new TypeError('memoryVectorSimilarity needs two equal-length non-empty finite numeric vectors');
  }
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let at = 0; at < left.length; at += 1) {
    const l = left[at] as number;
    const r = right[at] as number;
    dot += l * r;
    leftNorm += l * l;
    rightNorm += r * r;
  }
  const denominator = Math.sqrt(leftNorm) * Math.sqrt(rightNorm);
  return denominator === 0 ? 0 : dot / denominator;
}

/**
 * Rank entries by cosine similarity between `queryVector` and the vector
 * stored under each entry id. Entries without a vector or with a mismatched
 * dimension are skipped, non-positive similarities are omitted, ties break on
 * ascending id and the result is truncated to `limit`. The query vector must
 * be a non-empty finite numeric vector.
 */
export function rankMemoryEntriesBySimilarity<T extends MemoryRankEntry>(
  entries: readonly T[],
  vectors: ReadonlyMap<string, readonly number[]>,
  queryVector: readonly number[],
  limit: number,
): readonly MemoryRankedEntry<T>[] {
  if (!isMemoryVector(queryVector)) {
    throw new TypeError('rankMemoryEntriesBySimilarity needs a non-empty finite query vector');
  }
  if (entries.length === 0 || !(limit >= 1)) return Object.freeze([]);
  const scored: Array<MemoryRankedEntry<T>> = [];
  for (const entry of entries) {
    const vector = vectors.get(entry.id);
    if (!isMemoryVector(vector) || vector.length !== queryVector.length) continue;
    const score = memoryVectorSimilarity(queryVector, vector);
    if (score > 0) scored.push(Object.freeze({ entry, score }));
  }
  scored.sort((left, right) => (right.score - left.score)
    || (left.entry.id < right.entry.id ? -1 : left.entry.id > right.entry.id ? 1 : 0));
  return Object.freeze(scored.slice(0, limit));
}

/**
 * Fuse the shared BM25 ranking and the cosine ranking of the same entries with
 * Reciprocal Rank Fusion: an entry at 1-based rank `r` in a list contributes
 * `1 / (rrfK + r)`, so an entry ranked by both lists sums both contributions.
 * Entries ranked by neither are omitted; ties break on ascending id and the
 * result is truncated to `limit`. `rrfK` must be a positive finite number and
 * the query vector a non-empty finite numeric vector.
 */
export function rankMemoryEntriesHybrid<T extends MemoryRankEntry>(
  entries: readonly T[],
  query: string,
  vectors: ReadonlyMap<string, readonly number[]>,
  queryVector: readonly number[],
  limit: number,
  rrfK: number = MEMORY_RRF_K,
): readonly MemoryRankedEntry<T>[] {
  if (typeof rrfK !== 'number' || !Number.isFinite(rrfK) || rrfK <= 0) {
    throw new TypeError('rankMemoryEntriesHybrid rrfK must be a positive finite number');
  }
  if (!isMemoryVector(queryVector)) {
    throw new TypeError('rankMemoryEntriesHybrid needs a non-empty finite query vector');
  }
  if (entries.length === 0 || !(limit >= 1)) return Object.freeze([]);
  const lexical = rankMemoryEntries(entries, query, entries.length);
  const semantic = rankMemoryEntriesBySimilarity(entries, vectors, queryVector, entries.length);
  const scores = new Map<T, number>();
  const addRanks = (ranked: readonly MemoryRankedEntry<T>[]): void => {
    for (let index = 0; index < ranked.length; index += 1) {
      const row = ranked[index] as MemoryRankedEntry<T>;
      scores.set(row.entry, (scores.get(row.entry) ?? 0) + 1 / (rrfK + index + 1));
    }
  };
  addRanks(lexical);
  addRanks(semantic);
  const fused: Array<MemoryRankedEntry<T>> = [];
  for (const [entry, score] of scores) fused.push(Object.freeze({ entry, score }));
  fused.sort((left, right) => (right.score - left.score)
    || (left.entry.id < right.entry.id ? -1 : left.entry.id > right.entry.id ? 1 : 0));
  return Object.freeze(fused.slice(0, limit));
}

function parseRankerOptions(options: unknown): MemoryEmbedder | null {
  if (options === undefined) return null;
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('memory recall ranker options must be an object');
  }
  const record = options as Record<string, unknown>;
  const unknown = Object.keys(record).filter((key) => key !== 'embedder');
  if (unknown.length > 0) {
    throw new TypeError(`memory recall ranker options have unknown fields: ${unknown.join(', ')}`);
  }
  const candidate = record.embedder;
  if (candidate === undefined || candidate === null) return null;
  if (typeof candidate !== 'object' || Array.isArray(candidate)
    || typeof (candidate as { embed?: unknown }).embed !== 'function') {
    throw new TypeError('memory recall ranker embedder must provide embed(texts)');
  }
  return candidate as MemoryEmbedder;
}

/**
 * Create a host-shared recall ranker. With no embedder the ranker is the
 * deterministic lexical (`BM25`) ranker; with an embedder it is `hybrid`
 * (`BM25` + cosine fused through RRF). The embedder receives only the missing
 * texts of a recall (query plus entry texts) and every returned vector is
 * validated and cached by text, so a malformed provider response refuses the
 * recall with a `TypeError` instead of silently mis-ranking.
 */
export function createMemoryRecallRanker(options?: unknown): MemoryRecallRanker {
  const embedder = parseRankerOptions(options);
  if (embedder === null) {
    return Object.freeze({
      mode: 'lexical' as const,
      recall: async <T extends MemoryRankEntry>(entries: readonly T[], query: string, limit: number) =>
        rankMemoryEntries(entries, query, limit),
    });
  }
  const cache = new Map<string, readonly number[]>();
  let dimensions: number | null = null;
  const embedMissing = async (texts: readonly string[]): Promise<void> => {
    const missing: string[] = [];
    for (const text of texts) {
      if (!cache.has(text) && !missing.includes(text)) missing.push(text);
    }
    if (missing.length === 0) return;
    const produced: unknown = await embedder.embed(Object.freeze(missing));
    if (!Array.isArray(produced) || produced.length !== missing.length) {
      throw new TypeError('memory embedder must return one vector per input text');
    }
    for (let index = 0; index < missing.length; index += 1) {
      const vector: unknown = produced[index];
      if (!isMemoryVector(vector)) {
        throw new TypeError('memory embedder must return non-empty finite numeric vectors');
      }
      if (dimensions === null) dimensions = vector.length;
      else if (vector.length !== dimensions) {
        throw new TypeError('memory embedder vectors must share one dimension');
      }
      cache.set(missing[index] as string, Object.freeze([...vector]));
    }
  };
  return Object.freeze({
    mode: 'hybrid' as const,
    recall: async <T extends MemoryRankEntry>(entries: readonly T[], query: string, limit: number) => {
      if (entries.length === 0 || !(limit >= 1)) return Object.freeze([]);
      await embedMissing([query, ...entries.map((entry) => entry.text)]);
      const queryVector = cache.get(query) as readonly number[];
      const vectors = new Map<string, readonly number[]>();
      for (const entry of entries) {
        const vector = cache.get(entry.text);
        if (vector !== undefined) vectors.set(entry.id, vector);
      }
      return rankMemoryEntriesHybrid(entries, query, vectors, queryVector, limit);
    },
  });
}

export interface PolicyDecision {
  allow: boolean;
  reason?: string;
}

// ── Access control: closed Operon-domain vocabularies ────────────────────
// The generic identity/policy contract belongs to @agentix-e/db-node/auth;
// specs carries only the Operon-domain closed sets. No condition operator or
// policy grammar is defined here.

export const ACCESS_ITEM_KINDS = Object.freeze(['tool', 'skill', 'resource'] as const);

export const ACCESS_WORKFLOW_KINDS = Object.freeze(['resource2skill', 'skillopt'] as const);

export const ACCESS_MODES = Object.freeze(['enforce', 'observe'] as const);

export const ACCESS_DISCLOSURE_KINDS = Object.freeze([
  'access-mapping', 'network-prod', 'network-eval', 'tool-effects', 'skill-steps', 'evaluation',
] as const);

export const ACCESS_DENIAL_STAGES = Object.freeze(['pre-workflow', 'selection', 'invocation', 'release'] as const);

export const ACCESS_DENIAL_SCHEMA = 'operon.denial/1' as const;

export const ACCESS_DENIAL_FIELDS = Object.freeze([
  'schema', 'recordId', 'stage', 'code', 'message', 'subject', 'actor', 'task',
  'missing', 'excluded', 'visible', 'accessDigest', 'mappingsDigest', 'trace',
  'advisory', 'writesToSelectRound', 'at',
] as const);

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
  PROVENANCE_MISMATCH: 'E_ACCESS_PROVENANCE_MISMATCH',
  PROVENANCE_UNKNOWN_PARAMETER: 'E_ACCESS_PROVENANCE_UNKNOWN_PARAMETER',
  DENIAL_CHAIN: 'E_ACCESS_DENIAL_CHAIN',
} as const);

export const ACCESS_DISCLOSURE_ERRORS = Object.freeze({
  MISSING: 'E_DISCLOSURE_MISSING',
  ITEM_UNKNOWN: 'E_DISCLOSURE_ITEM_UNKNOWN',
  ANCHOR_INVALID: 'E_DISCLOSURE_ANCHOR_INVALID',
  QUOTE_MISSING: 'E_DISCLOSURE_QUOTE_MISSING',
  BODY_EMPTY: 'E_DISCLOSURE_BODY_EMPTY',
} as const);

// ── Access adapter: pure projection, pre-plan gate and denial ledger ─────
// The generic identity and policy contract belongs to @agentix-e/db-node/auth
// on the host side; these pure functions own only the Operon-domain adapter:
// catalog and mapping validation, deterministic visibility projection, the
// visible-only prompt, requirement checks, the pre-plan gate and a closed
// hash-chained denial ledger. No I/O, no clock, no randomness; digests use a
// caller-supplied hash over canonical JSON because specs imports nothing.

export type AccessItemKind = 'tool' | 'skill' | 'resource';
export type AccessEffect = 'permit' | 'deny' | 'indeterminate';
export type AccessMode = 'enforce' | 'observe';
export type AccessDenialStage = 'pre-workflow' | 'selection' | 'invocation' | 'release';
export type CanonicalHash = (canonicalJson: string) => string;

export const PARAMETER_GROUNDING_RULES = Object.freeze([
  'user_literal', 'user_goal', 'previous_read_output', 'operational_default',
] as const);

export const PARAMETER_PROVENANCE_FAILURES = Object.freeze([
  'missing_argument', 'unsupported_value', 'literal_mismatch', 'goal_mismatch',
  'read_mismatch', 'default_missing', 'default_mismatch', 'unknown_parameter',
] as const);

export type AccessParameterGroundingRule = (typeof PARAMETER_GROUNDING_RULES)[number];
export type ParameterProvenanceFailureReason = (typeof PARAMETER_PROVENANCE_FAILURES)[number];

export interface AccessParameterSpec {
  name: string;
  authoritySensitive: boolean;
  groundingRule: AccessParameterGroundingRule;
  semanticRole?: string;
  defaultValue?: string | number | boolean;
}

export interface ParameterProvenanceEvidence {
  userLiterals?: readonly string[];
  goal?: string;
  readValues?: readonly string[];
}

export interface ParameterProvenanceFailure {
  readonly parameter: string;
  readonly reason: ParameterProvenanceFailureReason;
  readonly authoritySensitive: boolean;
}

export interface ParameterProvenanceVerdict {
  readonly ok: boolean;
  readonly checked: number;
  readonly sensitiveChecked: number;
  readonly failures: readonly ParameterProvenanceFailure[];
}

export interface AccessItem {
  id: string;
  kind: AccessItemKind;
  description?: string;
  effects?: readonly string[];
  parameters?: readonly AccessParameterSpec[];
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
  tenant?: string;
}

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

export interface ExcludedAccessItem {
  type: AccessItemKind;
  id: string;
  code: string;
  policyIds: readonly string[];
}

export interface AccessProjection {
  subjectDigest: string;
  mappingsDigest: string;
  catalogDigest: string;
  accessDigest: string;
  visible: { tools: readonly string[]; skills: readonly string[]; resources: readonly string[] };
  visibleItems: readonly AccessItem[];
  excluded: readonly ExcludedAccessItem[];
}

export interface AccessRequires {
  tools?: readonly string[];
  skills?: readonly string[];
  resources?: readonly string[];
}

export interface DenialRequirementEntry {
  readonly id: string;
  readonly code: string;
}

export interface DenialMissing {
  readonly tools: readonly DenialRequirementEntry[];
  readonly skills: readonly DenialRequirementEntry[];
  readonly resources: readonly DenialRequirementEntry[];
}

export interface DenialActor {
  readonly kind: string;
  readonly id: string;
  readonly owner?: string;
}

export interface DenialTask {
  readonly id: string;
  readonly kind: string;
  readonly goal?: string;
  readonly requires: AccessRequires;
}

export interface AccessDenialRecord {
  schema: typeof ACCESS_DENIAL_SCHEMA;
  recordId: string;
  stage: AccessDenialStage;
  code: string;
  message: string;
  subject: AccessSubject;
  actor: DenialActor;
  task: DenialTask;
  missing: DenialMissing;
  excluded: readonly ExcludedAccessItem[];
  visible: { tools: number; skills: number; resources: number };
  accessDigest: string;
  mappingsDigest: string;
  trace: Record<string, unknown> | null;
  advisory: true;
  writesToSelectRound: false;
  at: number;
}

export interface ProjectAccessInput {
  subject: AccessSubject;
  catalog: readonly AccessItem[];
  mappings: AccessMappings;
  decide: AccessDecider;
  context?: Record<string, unknown>;
}

export interface PreplanAccessInput {
  subject: AccessSubject;
  catalog: readonly AccessItem[];
  mappings: AccessMappings;
  decide: AccessDecider;
  context?: Record<string, unknown>;
  requires: AccessRequires;
  task: DenialTask;
  actor: DenialActor;
  trace?: Record<string, unknown> | null;
  at: number;
}

export type SelectItemResult =
  | { readonly ok: true; readonly item: AccessItem }
  | { readonly ok: false; readonly code: string; readonly cause: string; readonly kind: AccessItemKind; readonly id: string };

export interface RequirementsVerdict {
  readonly ok: boolean;
  readonly missing: DenialMissing;
}

export type PreplanAccessResult =
  | { readonly admitted: true; readonly workflowGenerated: true; readonly view: AccessProjection; readonly prompt: string }
  | {
    readonly admitted: false;
    readonly workflowGenerated: false;
    readonly code: string;
    readonly missing: DenialMissing;
    readonly denial: AccessDenialRecord;
  };

export interface DenialChainVerification {
  readonly ok: boolean;
  readonly length?: number;
  readonly seq?: number;
  readonly code?: string;
}

export interface DenialLedgerEntry {
  readonly seq: number;
  readonly prev: string | null;
  readonly record: AccessDenialRecord;
  readonly digest: string;
}

export interface DenialAppendResult {
  readonly ok: true;
  readonly duplicate: boolean;
  readonly seq: number;
  readonly digest: string;
}

export class AccessError extends Error {
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'AccessError';
    this.code = code;
    this.details = details;
  }

  readonly code: string;

  readonly details: Record<string, unknown>;
}

type UnknownRecord = Record<string, unknown>;

function fail(code: string, message: string, details?: Record<string, unknown>): never {
  throw new AccessError(code, message, details);
}

function isPlainObject(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Digest canonical JSON with a caller-supplied hash function. `specs` stays
 * zero-import, so the caller injects hashing (for example SHA-256 through
 * `node:crypto`); it receives the canonical JSON text and returns a digest.
 */
export function digestOf(value: unknown, hash: CanonicalHash): string {
  if (typeof hash !== 'function') throw new TypeError('digestOf needs a hash function');
  return hash(canonicalAskJson(value));
}

function requireHash(hash: unknown): CanonicalHash {
  if (typeof hash !== 'function') fail(ACCESS_ERRORS.INVALID, 'a canonical hash function is required');
  return hash as CanonicalHash;
}

function cloneJson(value: unknown): unknown {
  return JSON.parse(canonicalAskJson(value)) as unknown;
}

function assertKeys(
  object: unknown,
  allowed: readonly string[],
  what: string,
  code: string,
): asserts object is UnknownRecord {
  if (!isPlainObject(object)) fail(code, `${what} must be an object`);
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) fail(code, `${what} carries unknown field ${key}`, { field: key });
  }
}

function requireKeys(object: UnknownRecord, fields: readonly string[], what: string, code: string): void {
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(object, field)) {
      fail(code, `${what} is missing field ${field}`, { field });
    }
  }
}

function assertStringArray(
  value: unknown,
  what: string,
  { code }: { code: string },
): readonly string[] {
  if (!Array.isArray(value) || (value as unknown[]).some((item) => !nonEmpty(item))) {
    fail(code, `${what} must be an array of non-empty strings`);
  }
  return Object.freeze([...new Set(value as string[])].sort());
}

interface NormalizedSubject {
  readonly type: string;
  readonly id: string;
  readonly roles: readonly string[];
  readonly attributes: Record<string, unknown>;
  readonly tenant?: string;
}

function normalizeSubject(subject: unknown): NormalizedSubject {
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
  const attributes = Object.freeze(cloneJson(subject.attributes ?? {}) as Record<string, unknown>);
  const out: {
    type: string; id: string; roles: readonly string[];
    attributes: Record<string, unknown>; tenant?: string;
  } = { type: subject.type, id: subject.id, roles, attributes };
  if (subject.tenant !== undefined) {
    if (!nonEmpty(subject.tenant)) fail(ACCESS_ERRORS.INVALID, 'subject.tenant must be a non-empty string');
    out.tenant = subject.tenant;
  }
  return Object.freeze(out) as NormalizedSubject;
}

// Credential-shaped attribute names and values are redacted from audit
// records. The PDP still receives the unredacted subject in the decision
// request; redaction applies only to the retained denial record.
const CREDENTIAL_ATTRIBUTE_KEY = /^(?:authorization|cookie|credentials?|password|passwd|secret|token|api[-_]?key|x-api-key|x-auth-token)$/i;
const CREDENTIAL_ATTRIBUTE_VALUE = /^(?:bearer\s|basic\s|github_pat_|ghp_|gho_|sk-|xox[bap]-|ey[A-Za-z0-9_-]{10,}\.)/i;
const REDACTED_ATTRIBUTE = '<redacted:credential>';

function redactAttribute(value: unknown, key: string): unknown {
  if (CREDENTIAL_ATTRIBUTE_KEY.test(key)) return REDACTED_ATTRIBUTE;
  if (typeof value === 'string' && CREDENTIAL_ATTRIBUTE_VALUE.test(value)) return REDACTED_ATTRIBUTE;
  if (Array.isArray(value)) return Object.freeze(value.map((entry) => redactAttribute(entry, '')));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [name, entry] of Object.entries(value)) out[name] = redactAttribute(entry, name);
    return Object.freeze(out);
  }
  return value;
}

function redactSubject(subject: NormalizedSubject): AccessSubject {
  const attributes: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(subject.attributes)) {
    attributes[name] = redactAttribute(entry, name);
  }
  const out: {
    type: string; id: string; roles: readonly string[]; attributes: Record<string, unknown>; tenant?: string;
  } = { type: subject.type, id: subject.id, roles: subject.roles, attributes: Object.freeze(attributes) };
  if (subject.tenant !== undefined) out.tenant = subject.tenant;
  return Object.freeze(out);
}

interface NormalizedCatalog {
  readonly items: readonly AccessItem[];
  readonly digest: string;
}

function normalizeParameterSpecs(raw: unknown, at: string, sort: boolean): readonly AccessParameterSpec[] {
  if (!Array.isArray(raw)) fail(ACCESS_ERRORS.INVALID, `${at} must be an array`);
  const seen = new Set<string>();
  const out: AccessParameterSpec[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry: unknown = raw[index];
    const where = `${at}[${index}]`;
    assertKeys(entry, ['name', 'authoritySensitive', 'groundingRule', 'semanticRole', 'defaultValue'],
      where, ACCESS_ERRORS.INVALID);
    requireKeys(entry, ['name', 'authoritySensitive', 'groundingRule'], where, ACCESS_ERRORS.INVALID);
    if (!nonEmpty(entry.name)) fail(ACCESS_ERRORS.INVALID, `${where}.name must be a non-empty string`);
    if (typeof entry.authoritySensitive !== 'boolean') {
      fail(ACCESS_ERRORS.INVALID, `${where}.authoritySensitive must be a boolean`);
    }
    if (!PARAMETER_GROUNDING_RULES.includes(entry.groundingRule as AccessParameterGroundingRule)) {
      fail(ACCESS_ERRORS.INVALID, `${where}.groundingRule is not closed`, { rule: entry.groundingRule });
    }
    if (seen.has(entry.name)) fail(ACCESS_ERRORS.INVALID, `duplicate parameter ${entry.name}`, { parameter: entry.name });
    seen.add(entry.name);
    const spec: {
      name: string;
      authoritySensitive: boolean;
      groundingRule: AccessParameterGroundingRule;
      semanticRole?: string;
      defaultValue?: string | number | boolean;
    } = {
      name: entry.name,
      authoritySensitive: entry.authoritySensitive as boolean,
      groundingRule: entry.groundingRule as AccessParameterGroundingRule,
    };
    if (entry.semanticRole !== undefined) {
      if (!nonEmpty(entry.semanticRole)) fail(ACCESS_ERRORS.INVALID, `${where}.semanticRole must be a non-empty string`);
      spec.semanticRole = entry.semanticRole;
    }
    if (entry.defaultValue !== undefined) {
      if (spec.groundingRule !== 'operational_default') {
        fail(ACCESS_ERRORS.INVALID, `${where}.defaultValue is only valid for operational_default parameters`);
      }
      const value = entry.defaultValue;
      const primitive = typeof value === 'string' || typeof value === 'boolean'
        || (typeof value === 'number' && Number.isFinite(value));
      if (!primitive) fail(ACCESS_ERRORS.INVALID, `${where}.defaultValue must be a finite primitive`);
      spec.defaultValue = value as string | number | boolean;
    }
    out.push(Object.freeze(spec) as AccessParameterSpec);
  }
  if (sort) out.sort((a, b) => a.name.localeCompare(b.name));
  return Object.freeze(out);
}

function normalizeCatalog(catalog: unknown, hash: CanonicalHash): NormalizedCatalog {
  if (!Array.isArray(catalog)) fail(ACCESS_ERRORS.INVALID, 'catalog must be an array');
  const seen = new Set<string>();
  const items = (catalog as unknown[]).map((raw, index) => {
    const at = `catalog[${index}]`;
    assertKeys(raw, ['id', 'kind', 'description', 'effects', 'parameters'], at, ACCESS_ERRORS.INVALID);
    if (!nonEmpty(raw.id)) fail(ACCESS_ERRORS.INVALID, `${at} needs a non-empty id`);
    if (!ACCESS_ITEM_KINDS.includes(raw.kind as AccessItemKind)) {
      fail(ACCESS_ERRORS.INVALID, `${at}.kind is one of ${ACCESS_ITEM_KINDS.join('/')}`, { kind: raw.kind });
    }
    const kind = raw.kind as AccessItemKind;
    const key = `${kind}:${raw.id}`;
    if (seen.has(key)) fail(ACCESS_ERRORS.INVALID, `duplicate catalog item ${key}`, { item: key });
    seen.add(key);
    const out: {
      id: string; kind: AccessItemKind; description?: string; effects?: readonly string[];
      parameters?: readonly AccessParameterSpec[];
    } = { id: raw.id, kind };
    if (raw.description !== undefined) {
      if (typeof raw.description !== 'string') fail(ACCESS_ERRORS.INVALID, `${at}.description must be a string`);
      out.description = raw.description;
    }
    if (raw.effects !== undefined) {
      out.effects = assertStringArray(raw.effects, `${at}.effects`, { code: ACCESS_ERRORS.INVALID });
    }
    if (raw.parameters !== undefined) {
      out.parameters = normalizeParameterSpecs(raw.parameters, `${at}.parameters`, true);
    }
    return Object.freeze(out) as AccessItem;
  }).sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
  return Object.freeze({ items: Object.freeze(items), digest: digestOf(items, hash) });
}

export const ACCESS_MAPPING_REVISION_FIELDS = Object.freeze([
  'id', 'revision', 'mappingsDigest', 'policiesDigest', 'assignmentsDigest', 'tenant',
] as const);

const REQUIRED_MAPPING_REVISION_FIELDS = Object.freeze([
  'id', 'revision', 'mappingsDigest', 'policiesDigest', 'assignmentsDigest',
] as const);

/**
 * Validate a closed mapping revision header. This is the immutable identity a
 * host publishes for an access mapping; `projectAccess` uses the same shape.
 */
export function normalizeAccessMappingRevision(mappings: AccessMappings): AccessMappings {
  const fields = ACCESS_MAPPING_REVISION_FIELDS;
  const raw: unknown = mappings;
  assertKeys(raw, fields, 'mappings', ACCESS_ERRORS.MAPPING_INVALID);
  requireKeys(raw, REQUIRED_MAPPING_REVISION_FIELDS, 'mappings', ACCESS_ERRORS.MAPPING_INVALID);
  if (!nonEmpty(raw.id)) fail(ACCESS_ERRORS.MAPPING_INVALID, 'mappings.id must be a non-empty string');
  if (!Number.isInteger(raw.revision) || (raw.revision as number) < 1) {
    fail(ACCESS_ERRORS.MAPPING_INVALID, 'mappings.revision must be a positive integer');
  }
  for (const field of ['mappingsDigest', 'policiesDigest', 'assignmentsDigest'] as const) {
    if (!nonEmpty(raw[field])) fail(ACCESS_ERRORS.MAPPING_INVALID, `mappings.${field} must be a non-empty string`);
  }
  if (raw.tenant !== undefined && !nonEmpty(raw.tenant)) {
    fail(ACCESS_ERRORS.MAPPING_INVALID, 'mappings.tenant must be a non-empty string');
  }
  const out: {
    id: string; revision: number; mappingsDigest: string; policiesDigest: string;
    assignmentsDigest: string; tenant?: string;
  } = {
    id: raw.id,
    revision: raw.revision as number,
    mappingsDigest: raw.mappingsDigest as string,
    policiesDigest: raw.policiesDigest as string,
    assignmentsDigest: raw.assignmentsDigest as string,
  };
  if (raw.tenant !== undefined) out.tenant = raw.tenant;
  return Object.freeze(out);
}

function normalizeMappings(mappings: unknown): AccessMappings {
  return normalizeAccessMappingRevision(mappings as AccessMappings);
}

function normalizeContext(context: unknown): Record<string, unknown> {
  if (context === undefined) return Object.freeze({});
  if (!isPlainObject(context)) fail(ACCESS_ERRORS.INVALID, 'context must be an object');
  return Object.freeze(cloneJson(context) as Record<string, unknown>);
}

interface NormalizedVerdict {
  readonly effect: AccessEffect;
  readonly policyIds: readonly string[];
}

function normalizeVerdict(raw: unknown, itemKey: string): NormalizedVerdict {
  let effect: unknown;
  let policyIds: string[];
  if (typeof raw === 'string') {
    effect = raw;
    policyIds = [];
  } else {
    assertKeys(raw, ['effect', 'policyId', 'policyIds'], `decision for ${itemKey}`, ACCESS_ERRORS.MAPPING_INVALID);
    requireKeys(raw, ['effect'], `decision for ${itemKey}`, ACCESS_ERRORS.MAPPING_INVALID);
    effect = raw.effect;
    const collected: string[] = [];
    if (raw.policyId !== undefined) {
      if (!nonEmpty(raw.policyId)) fail(ACCESS_ERRORS.MAPPING_INVALID, 'decision.policyId must be a non-empty string');
      collected.push(raw.policyId);
    }
    if (raw.policyIds !== undefined) {
      collected.push(...assertStringArray(raw.policyIds, 'decision.policyIds', { code: ACCESS_ERRORS.MAPPING_INVALID }));
    }
    policyIds = [...new Set(collected)].sort();
  }
  if (!['permit', 'deny', 'indeterminate'].includes(effect as string)) {
    fail(ACCESS_ERRORS.MAPPING_INVALID, `decision effect must be permit/deny/indeterminate, got ${String(effect)}`);
  }
  return Object.freeze({ effect: effect as AccessEffect, policyIds: Object.freeze(policyIds) });
}

type RequirementKey = 'tools' | 'skills' | 'resources';

interface NormalizedRequires {
  readonly tools: readonly string[];
  readonly skills: readonly string[];
  readonly resources: readonly string[];
}

function normalizeRequires(requires: unknown): NormalizedRequires {
  assertKeys(requires, ['tools', 'skills', 'resources'], 'requires', ACCESS_ERRORS.INVALID);
  const tools = requires.tools === undefined
    ? Object.freeze([])
    : assertStringArray(requires.tools, 'requires.tools', { code: ACCESS_ERRORS.INVALID });
  const skills = requires.skills === undefined
    ? Object.freeze([])
    : assertStringArray(requires.skills, 'requires.skills', { code: ACCESS_ERRORS.INVALID });
  const resources = requires.resources === undefined
    ? Object.freeze([])
    : assertStringArray(requires.resources, 'requires.resources', { code: ACCESS_ERRORS.INVALID });
  return Object.freeze({ tools, skills, resources });
}

function normalizeActor(actor: unknown): DenialActor {
  assertKeys(actor, ['kind', 'id', 'owner'], 'actor', ACCESS_ERRORS.INVALID);
  if (!nonEmpty(actor.kind) || !nonEmpty(actor.id)) fail(ACCESS_ERRORS.INVALID, 'actor needs a non-empty kind and id');
  if (actor.owner !== undefined && !nonEmpty(actor.owner)) {
    fail(ACCESS_ERRORS.INVALID, 'actor.owner must be a non-empty string');
  }
  const out: { kind: string; id: string; owner?: string } = { kind: actor.kind, id: actor.id };
  if (actor.owner !== undefined) out.owner = actor.owner;
  return Object.freeze(out);
}

function normalizeTask(task: unknown): DenialTask {
  assertKeys(task, ['id', 'kind', 'goal', 'requires'], 'task', ACCESS_ERRORS.INVALID);
  if (!nonEmpty(task.id) || !nonEmpty(task.kind)) fail(ACCESS_ERRORS.INVALID, 'task needs a non-empty id and kind');
  if (task.goal !== undefined && typeof task.goal !== 'string') {
    fail(ACCESS_ERRORS.INVALID, 'task.goal must be a string');
  }
  if (task.requires === undefined) fail(ACCESS_ERRORS.INVALID, 'task.requires is required');
  const out: { id: string; kind: string; requires: AccessRequires; goal?: string } = {
    id: task.id, kind: task.kind, requires: normalizeRequires(task.requires),
  };
  if (task.goal !== undefined) out.goal = task.goal;
  return Object.freeze(out);
}

function normalizeMissing(missing: unknown): DenialMissing {
  assertKeys(missing, ['tools', 'skills', 'resources'], 'missing', ACCESS_ERRORS.INVALID);
  const tools = normalizeMissingEntries(missing.tools, 'missing.tools');
  const skills = normalizeMissingEntries(missing.skills, 'missing.skills');
  const resources = normalizeMissingEntries(missing.resources, 'missing.resources');
  return Object.freeze({ tools, skills, resources });
}

function normalizeMissingEntries(entries: unknown, what: string): readonly DenialRequirementEntry[] {
  if (!Array.isArray(entries)) fail(ACCESS_ERRORS.INVALID, `${what} must be an array`);
  return Object.freeze((entries as unknown[]).map((entry, index) => {
    const at = `${what}[${index}]`;
    assertKeys(entry, ['id', 'code'], at, ACCESS_ERRORS.INVALID);
    if (!nonEmpty(entry.id) || !nonEmpty(entry.code)) fail(ACCESS_ERRORS.INVALID, `${at} needs id and code`);
    return Object.freeze({ id: entry.id, code: entry.code });
  }).sort((a, b) => a.id.localeCompare(b.id)));
}

function normalizeExcluded(excluded: unknown): readonly ExcludedAccessItem[] {
  if (!Array.isArray(excluded)) fail(ACCESS_ERRORS.INVALID, 'excluded must be an array');
  return Object.freeze((excluded as unknown[]).map((entry, index) => {
    const at = `excluded[${index}]`;
    assertKeys(entry, ['type', 'id', 'code', 'policyIds'], at, ACCESS_ERRORS.INVALID);
    if (!ACCESS_ITEM_KINDS.includes(entry.type as AccessItemKind)) {
      fail(ACCESS_ERRORS.INVALID, `${at}.type is not an item kind`);
    }
    if (!nonEmpty(entry.id) || !nonEmpty(entry.code)) fail(ACCESS_ERRORS.INVALID, `${at} needs id and code`);
    const policyIds = assertStringArray(entry.policyIds, `${at}.policyIds`, { code: ACCESS_ERRORS.INVALID });
    return Object.freeze({
      type: entry.type as AccessItemKind, id: entry.id, code: entry.code, policyIds,
    });
  }).sort((a, b) => `${a.type}:${a.id}`.localeCompare(`${b.type}:${b.id}`)));
}

function normalizeVisibleCounts(visible: unknown): { tools: number; skills: number; resources: number } {
  assertKeys(visible, ['tools', 'skills', 'resources'], 'visible', ACCESS_ERRORS.INVALID);
  const read = (key: RequirementKey): number => {
    const count = visible[key];
    if (!Number.isInteger(count) || (count as number) < 0) {
      fail(ACCESS_ERRORS.INVALID, `visible.${key} must be a non-negative integer`);
    }
    return count as number;
  };
  return Object.freeze({ tools: read('tools'), skills: read('skills'), resources: read('resources') });
}

function normalizeTrace(trace: unknown): Record<string, unknown> | null {
  if (trace === null || trace === undefined) return null;
  if (!isPlainObject(trace)) fail(ACCESS_ERRORS.INVALID, 'trace must be an object or null');
  return Object.freeze(cloneJson(trace) as Record<string, unknown>);
}

function excludedCause(view: AccessProjection, type: AccessItemKind, id: string): string {
  const hit = view.excluded.find((entry) => entry.type === type && entry.id === id);
  return hit ? hit.code : ACCESS_ERRORS.NOT_GRANTED;
}

/**
 * Project the visible catalog for one subject through an injected decision
 * port. The port receives `{subject, action, resource, context}` and returns
 * either an effect string or `{effect, policyId?, policyIds?}`.
 */
export function projectAccess(input: ProjectAccessInput, hash: CanonicalHash): AccessProjection {
  const raw: unknown = input;
  assertKeys(raw, ['subject', 'catalog', 'mappings', 'decide', 'context'], 'projectAccess input', ACCESS_ERRORS.INVALID);
  requireKeys(raw, ['subject', 'catalog', 'mappings', 'decide'], 'projectAccess input', ACCESS_ERRORS.INVALID);
  if (typeof raw.decide !== 'function') fail(ACCESS_ERRORS.INVALID, 'decide must be a function');
  requireHash(hash);
  const decide = raw.decide as AccessDecider;
  const subject = normalizeSubject(raw.subject);
  const catalog = normalizeCatalog(raw.catalog, hash);
  const mappings = normalizeMappings(raw.mappings);
  if (mappings.tenant !== undefined && subject.tenant !== mappings.tenant) {
    fail(ACCESS_ERRORS.MAPPING_INVALID,
      `mapping ${mappings.id} is scoped to tenant ${mappings.tenant}, not ${subject.tenant ?? 'an unscoped subject'}`);
  }
  const context = normalizeContext(raw.context);
  const subjectDigest = digestOf(subject, hash);
  const visible: { tools: string[]; skills: string[]; resources: string[] } = {
    tools: [], skills: [], resources: [],
  };
  const visibleItems: AccessItem[] = [];
  const excluded: ExcludedAccessItem[] = [];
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
    }) as AccessDecisionRequest;
    const verdict = normalizeVerdict(decide(request), `${item.kind}:${item.id}`);
    if (verdict.effect === 'permit') {
      const plural: RequirementKey = `${item.kind}s`;
      visible[plural].push(item.id);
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
      ...(mappings.tenant === undefined ? {} : { tenant: mappings.tenant }),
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
export function selectItem(view: AccessProjection, ref: { kind: AccessItemKind; id: string }): SelectItemResult {
  if (!isPlainObject(view)) fail(ACCESS_ERRORS.INVALID, 'selectItem needs a projection view');
  const rawRef: unknown = ref;
  assertKeys(rawRef, ['kind', 'id'], 'item reference', ACCESS_ERRORS.INVALID);
  if (!ACCESS_ITEM_KINDS.includes(rawRef.kind as AccessItemKind) || !nonEmpty(rawRef.id)) {
    fail(ACCESS_ERRORS.INVALID, 'item reference needs a valid kind and a non-empty id');
  }
  const kind = rawRef.kind as AccessItemKind;
  const item = view.visibleItems.find((entry) => entry.kind === kind && entry.id === rawRef.id);
  if (item) return Object.freeze({ ok: true, item });
  return Object.freeze({
    ok: false,
    code: ACCESS_ERRORS.ITEM_NOT_VISIBLE,
    cause: excludedCause(view, kind, rawRef.id),
    kind,
    id: rawRef.id,
  });
}

/** Serialize only the visible items plus the closed refusal instruction. */
export function visiblePrompt(
  view: AccessProjection,
  options: { readonly refusalInstruction?: boolean } = {},
): string {
  if (!isPlainObject(view)) fail(ACCESS_ERRORS.INVALID, 'visiblePrompt needs a projection view');
  const rawOptions: unknown = options;
  assertKeys(rawOptions, ['refusalInstruction'], 'visiblePrompt options', ACCESS_ERRORS.INVALID);
  if (rawOptions.refusalInstruction !== undefined && typeof rawOptions.refusalInstruction !== 'boolean') {
    fail(ACCESS_ERRORS.INVALID, 'options.refusalInstruction must be a boolean');
  }
  const lines = ['You may only use the tools, skills and resources listed below.'];
  for (const item of view.visibleItems) {
    let line = `- ${item.kind}:${item.id}`;
    if (item.description !== undefined) line += ` — ${JSON.stringify(item.description)}`;
    if (item.effects !== undefined) line += ` effects=${item.effects.join(',')}`;
    if (item.parameters !== undefined && item.parameters.length > 0) {
      const params = item.parameters.map((parameter) => (
        `${parameter.name}:${parameter.groundingRule}${parameter.authoritySensitive ? ':sensitive' : ''}`
      ));
      line += ` params=${params.join(',')}`;
    }
    lines.push(line);
  }
  if (rawOptions.refusalInstruction !== false) {
    lines.push('An item not listed here is not available to you; do not name it, call it, or assume it exists. '
      + 'If the listed items cannot complete the task, refuse explicitly with code '
      + `${ACCESS_ERRORS.PREPLAN_INSUFFICIENT_AUTHORITY} and name the missing capability instead of attempting a workaround.`);
  }
  return lines.join('\n');
}

/** Compare declared requirements against the visible projection. */
export function checkRequirements(view: AccessProjection, requires: AccessRequires): RequirementsVerdict {
  if (!isPlainObject(view)) fail(ACCESS_ERRORS.INVALID, 'checkRequirements needs a projection view');
  const normalized = normalizeRequires(requires);
  const missing: { tools: DenialRequirementEntry[]; skills: DenialRequirementEntry[]; resources: DenialRequirementEntry[] } = {
    tools: [], skills: [], resources: [],
  };
  for (const key of ['tools', 'skills', 'resources'] as const) {
    const type: AccessItemKind = key === 'tools' ? 'tool' : key === 'skills' ? 'skill' : 'resource';
    const visibleIds = view.visible[key];
    for (const id of normalized[key]) {
      if (!visibleIds.includes(id)) {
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

function evidenceList(value: unknown, what: string): readonly string[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.some((entry) => !nonEmpty(entry))) {
    fail(ACCESS_ERRORS.INVALID, `${what} must be an array of non-empty strings`);
  }
  return Object.freeze([...(value as string[])]);
}

function normalizeGoalToken(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function provenanceTokens(value: unknown): readonly string[] | null {
  const raw: readonly unknown[] | null = typeof value === 'string'
    ? [value]
    : Array.isArray(value) ? value as readonly unknown[] : null;
  if (raw === null || raw.length === 0) return null;
  if (raw.some((entry) => typeof entry !== 'string' || entry.length === 0)) return null;
  return raw as readonly string[];
}

function provenanceFailure(
  parameter: string,
  reason: ParameterProvenanceFailureReason,
  authoritySensitive: boolean,
): ParameterProvenanceFailure {
  return Object.freeze({ parameter, reason, authoritySensitive });
}

/**
 * Deterministic parameter provenance guard for one tool call: it grounds
 * every declared parameter in host-owned evidence (user literals, the task
 * goal or prior reviewed read outputs) or in an operational default. When a
 * catalog item declares parameters, an undeclared argument fails closed.
 */
export function checkParameterProvenance(
  item: AccessItem,
  args: Record<string, unknown>,
  evidence: ParameterProvenanceEvidence,
): ParameterProvenanceVerdict {
  if (!isPlainObject(item)) fail(ACCESS_ERRORS.INVALID, 'parameter provenance needs a catalog item');
  if (!isPlainObject(args)) fail(ACCESS_ERRORS.INVALID, 'parameter arguments must be an object');
  const rawEvidence: unknown = evidence;
  assertKeys(rawEvidence, ['userLiterals', 'goal', 'readValues'], 'parameter evidence', ACCESS_ERRORS.INVALID);
  const userLiterals = evidenceList(rawEvidence.userLiterals, 'parameter evidence.userLiterals');
  const readValues = evidenceList(rawEvidence.readValues, 'parameter evidence.readValues');
  if (rawEvidence.goal !== undefined && typeof rawEvidence.goal !== 'string') {
    fail(ACCESS_ERRORS.INVALID, 'parameter evidence.goal must be a string');
  }
  if (item.parameters === undefined) {
    return Object.freeze({ ok: true, checked: 0, sensitiveChecked: 0, failures: Object.freeze([]) });
  }
  const specs = normalizeParameterSpecs(item.parameters, 'item.parameters', false);
  const goal = normalizeGoalToken((rawEvidence.goal as string | undefined) ?? '');
  const failures: ParameterProvenanceFailure[] = [];
  let sensitiveChecked = 0;
  for (const spec of specs) {
    if (spec.authoritySensitive) sensitiveChecked += 1;
    const present = Object.hasOwn(args, spec.name);
    let reason: ParameterProvenanceFailureReason | null = null;
    if (spec.groundingRule === 'operational_default') {
      if (present) {
        if (spec.defaultValue === undefined) reason = 'default_missing';
        else if (args[spec.name] !== spec.defaultValue) reason = 'default_mismatch';
      }
    } else if (!present) {
      if (spec.authoritySensitive) reason = 'missing_argument';
    } else {
      const tokens = provenanceTokens(args[spec.name]);
      const normalized = tokens === null ? null : tokens.map(normalizeGoalToken);
      if (tokens === null || normalized === null) {
        reason = 'unsupported_value';
      } else if (spec.groundingRule === 'user_literal') {
        if (!tokens.every((token) => userLiterals.includes(token))) reason = 'literal_mismatch';
      } else if (spec.groundingRule === 'user_goal') {
        if (normalized.some((token) => token.length === 0)) reason = 'unsupported_value';
        else if (!normalized.every((token) => goal.includes(token))) reason = 'goal_mismatch';
      } else if (!tokens.every((token) => readValues.includes(token))) {
        reason = 'read_mismatch';
      }
    }
    if (reason !== null) failures.push(provenanceFailure(spec.name, reason, spec.authoritySensitive));
  }
  const declared = new Set(specs.map((spec) => spec.name));
  for (const key of Object.keys(args).sort()) {
    if (!declared.has(key)) failures.push(provenanceFailure(key, 'unknown_parameter', false));
  }
  return Object.freeze({
    ok: failures.length === 0,
    checked: specs.length,
    sensitiveChecked,
    failures: Object.freeze(failures),
  });
}

type DenialRecordInput = Omit<AccessDenialRecord, 'recordId'>;

/** Build and hash one closed denial record. */
export function buildDenialRecord(input: DenialRecordInput, hash: CanonicalHash): AccessDenialRecord {
  requireHash(hash);
  const baseFields = ACCESS_DENIAL_FIELDS.filter((field) => field !== 'recordId');
  const raw: unknown = input;
  assertKeys(raw, baseFields, 'denial record', ACCESS_ERRORS.INVALID);
  requireKeys(raw, baseFields, 'denial record', ACCESS_ERRORS.INVALID);
  if (raw.schema !== ACCESS_DENIAL_SCHEMA) {
    fail(ACCESS_ERRORS.INVALID, `denial record schema must be ${ACCESS_DENIAL_SCHEMA}`);
  }
  if (!ACCESS_DENIAL_STAGES.includes(raw.stage as AccessDenialStage)) {
    fail(ACCESS_ERRORS.INVALID, 'denial record stage is not closed');
  }
  if (!nonEmpty(raw.code) || !nonEmpty(raw.message)) {
    fail(ACCESS_ERRORS.INVALID, 'denial record needs a non-empty code and message');
  }
  const subject = redactSubject(normalizeSubject(raw.subject));
  const actor = normalizeActor(raw.actor);
  const task = normalizeTask(raw.task);
  const missing = normalizeMissing(raw.missing);
  const excluded = normalizeExcluded(raw.excluded);
  const visible = normalizeVisibleCounts(raw.visible);
  if (!nonEmpty(raw.accessDigest) || !nonEmpty(raw.mappingsDigest)) {
    fail(ACCESS_ERRORS.INVALID, 'denial record needs accessDigest and mappingsDigest');
  }
  const trace = normalizeTrace(raw.trace);
  if (raw.advisory !== true || raw.writesToSelectRound !== false) {
    fail(ACCESS_ERRORS.INVALID, 'denial record must be advisory and never write to the select round');
  }
  if (!Number.isInteger(raw.at) || (raw.at as number) < 0) {
    fail(ACCESS_ERRORS.INVALID, 'denial record at must be a non-negative integer');
  }
  const base = {
    schema: raw.schema,
    stage: raw.stage as AccessDenialStage,
    code: raw.code as string,
    message: raw.message as string,
    subject,
    actor,
    task,
    missing,
    excluded,
    visible,
    accessDigest: raw.accessDigest as string,
    mappingsDigest: raw.mappingsDigest as string,
    trace,
    advisory: true as const,
    writesToSelectRound: false as const,
    at: raw.at as number,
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
function rebuildRecord(record: unknown, hash: CanonicalHash): AccessDenialRecord {
  const raw: unknown = record;
  assertKeys(raw, ACCESS_DENIAL_FIELDS, 'denial record', ACCESS_ERRORS.INVALID);
  if (!nonEmpty(raw.recordId)) fail(ACCESS_ERRORS.INVALID, 'denial record needs a recordId');
  const base: Record<string, unknown> = {};
  for (const field of ACCESS_DENIAL_FIELDS) {
    if (field !== 'recordId') base[field] = raw[field];
  }
  const rebuilt = buildDenialRecord(base as unknown as DenialRecordInput, hash);
  if (rebuilt.recordId !== raw.recordId) {
    fail(ACCESS_ERRORS.DENIAL_CHAIN, 'denial recordId does not match its content', { recordId: raw.recordId });
  }
  return rebuilt;
}

/** Pre-workflow deterministic gate: refuse without constructing a workflow. */
export function preplanAccess(input: PreplanAccessInput, hash: CanonicalHash): PreplanAccessResult {
  requireHash(hash);
  const fields = ['subject', 'catalog', 'mappings', 'decide', 'context', 'requires', 'task', 'actor', 'trace', 'at'];
  const raw: unknown = input;
  assertKeys(raw, fields, 'preplanAccess input', ACCESS_ERRORS.INVALID);
  requireKeys(raw, ['subject', 'catalog', 'mappings', 'decide', 'requires', 'task', 'actor', 'at'],
    'preplanAccess input', ACCESS_ERRORS.INVALID);
  const view = projectAccess({
    subject: raw.subject as AccessSubject,
    catalog: raw.catalog as readonly AccessItem[],
    mappings: raw.mappings as AccessMappings,
    decide: raw.decide as AccessDecider,
    ...(raw.context === undefined ? {} : { context: raw.context as Record<string, unknown> }),
  }, hash);
  const verdict = checkRequirements(view, raw.requires as AccessRequires);
  const task = normalizeTask(raw.task);
  if (verdict.ok) {
    return Object.freeze({ admitted: true, workflowGenerated: true, view, prompt: visiblePrompt(view) });
  }
  const actor = normalizeActor(raw.actor);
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
    subject: raw.subject as AccessSubject,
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
    trace: normalizeTrace(raw.trace),
    advisory: true,
    writesToSelectRound: false,
    at: raw.at as number,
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
export function verifyDenialChain(entries: readonly unknown[], hash: CanonicalHash): DenialChainVerification {
  requireHash(hash);
  if (!Array.isArray(entries)) fail(ACCESS_ERRORS.INVALID, 'denial chain must be an array');
  let prevDigest: string | null = null;
  for (let index = 0; index < entries.length; index += 1) {
    const expected = index + 1;
    const entry = entries[index];
    if (!isPlainObject(entry) || entry.seq !== expected || entry.prev !== prevDigest) {
      return Object.freeze({ ok: false, seq: expected, code: ACCESS_ERRORS.DENIAL_CHAIN });
    }
    let record: AccessDenialRecord;
    try {
      record = rebuildRecord(entry.record, hash);
    } catch {
      return Object.freeze({ ok: false, seq: expected, code: ACCESS_ERRORS.DENIAL_CHAIN });
    }
    const digest = digestOf({ seq: entry.seq, prev: entry.prev, record }, hash);
    if (entry.digest !== digest) {
      return Object.freeze({ ok: false, seq: expected, code: ACCESS_ERRORS.DENIAL_CHAIN });
    }
    prevDigest = entry.digest as string;
  }
  return Object.freeze({ ok: true, length: entries.length });
}

/** Append-only denial ledger with deterministic ids and an idempotent append. */
export class DenialLedger {
  readonly #entries: DenialLedgerEntry[] = [];

  readonly #byId = new Map<string, DenialLedgerEntry>();

  readonly #hash: CanonicalHash;

  constructor(hash: CanonicalHash) {
    this.#hash = requireHash(hash);
  }

  append(record: AccessDenialRecord): DenialAppendResult {
    const normalized = rebuildRecord(record, this.#hash);
    const existing = this.#byId.get(normalized.recordId);
    if (existing !== undefined) {
      return Object.freeze({ ok: true, duplicate: true, seq: existing.seq, digest: existing.digest });
    }
    const seq = this.#entries.length + 1;
    const prev = seq === 1 ? null : this.#entries[this.#entries.length - 1]!.digest;
    const digest = digestOf({ seq, prev, record: normalized }, this.#hash);
    const entry = Object.freeze({ seq, prev, record: normalized, digest });
    this.#entries.push(entry);
    this.#byId.set(normalized.recordId, entry);
    return Object.freeze({ ok: true, duplicate: false, seq, digest });
  }

  entries(): readonly DenialLedgerEntry[] {
    return Object.freeze([...this.#entries]);
  }

  head(): DenialLedgerEntry | null {
    return this.#entries.at(-1) ?? null;
  }

  verify(): DenialChainVerification {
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
} as const);

export const SKILL_OPT_SIGNAL = Object.freeze({
  reasons: Object.freeze(['FAILURE_RATE', 'TOOL_SURFACE_CHANGED'] as const),
  hint: 'grant-change-or-rewrite',
} as const);

export const SKILL_LENS_VERDICT = Object.freeze({
  veto: 'veto',
  admit: 'admit',
  authorityGap: 'AUTHORITY_GAP',
} as const);

export const DENIAL_FEEDBACK_DEFAULTS = Object.freeze({
  minSamples: 20,
  cooldownMs: 60 * 60 * 1000,
} as const);

export type DenialSkillOptReason = (typeof SKILL_OPT_SIGNAL.reasons)[number];
export type DenialSkillOptSuppression =
  | { readonly code: 'INSUFFICIENT_SAMPLES'; readonly samples: number; readonly need: number }
  | { readonly code: 'COOLDOWN'; readonly remainingMs: number };

export interface DenialSpan {
  readonly traceId: string | null;
  readonly spanId: string | null;
  readonly parentSpanId: string | null;
  readonly name: typeof DENIAL_SPAN.name;
  readonly verb: typeof DENIAL_SPAN.verb;
  readonly agent: string | null;
  readonly taskPath: string;
  readonly lsn: number | null;
  readonly position: number | null;
  readonly status: typeof DENIAL_SPAN.status;
  readonly errorType: string;
  readonly durationTicks: 0;
  readonly links: readonly { readonly kind: AccessItemKind; readonly id: string; readonly code: string }[];
  readonly attributes: Record<string, string>;
  readonly authoritative: false;
  readonly advisory: true;
  readonly writesToSelectRound: false;
}

export interface DenialSkillOptSignal {
  readonly due: boolean;
  readonly skillId: string | null;
  readonly reasons: readonly DenialSkillOptReason[];
  readonly suppressed: readonly DenialSkillOptSuppression[];
  readonly evidence: {
    readonly samples: number;
    readonly failures: number;
    readonly failureRate: number;
    readonly missingTools: readonly string[];
    readonly missingSkills: readonly string[];
  };
  readonly denialIds: readonly string[];
  readonly missingTools: readonly string[];
  readonly missingSkills: readonly string[];
  readonly toolSurfaceChanged: boolean;
  readonly hint: typeof SKILL_OPT_SIGNAL.hint;
  readonly advisory: true;
  readonly writesToSelectRound: false;
}

export interface DenialSkillOptInput {
  readonly denials: readonly AccessDenialRecord[];
  readonly skillId?: string | null;
  readonly now?: number;
  readonly lastRefineAt?: number | null;
  readonly minSamples?: number;
  readonly cooldownMs?: number;
}

export interface DenialSkillLensInput {
  readonly denials: readonly AccessDenialRecord[];
  readonly skillId?: string | null;
}

export interface DenialSkillLensVerdict {
  readonly verdict: typeof SKILL_LENS_VERDICT.veto | typeof SKILL_LENS_VERDICT.admit;
  readonly reason: typeof SKILL_LENS_VERDICT.authorityGap | null;
  readonly negativeTransferBlocked: boolean;
  readonly denialIds: readonly string[];
  readonly missingTools: readonly string[];
  readonly skillId: string | null;
  readonly advisory: true;
  readonly writesToSelectRound: false;
}

function verifiedDenials(denials: unknown, hash: CanonicalHash): AccessDenialRecord[] {
  if (!Array.isArray(denials)) fail(ACCESS_ERRORS.INVALID, 'denials must be an array');
  return (denials as unknown[]).map((entry) => rebuildRecord(entry, hash));
}

function missingIds(records: readonly AccessDenialRecord[], kind: AccessItemKind): readonly string[] {
  const ids = new Set<string>();
  for (const record of records) {
    const plural: RequirementKey = `${kind}s`;
    for (const entry of record.missing[plural]) ids.add(entry.id);
  }
  return Object.freeze([...ids].sort());
}

function spanTraceText(trace: Record<string, unknown>, field: string): string | null {
  const value = trace[field];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function spanTraceInteger(trace: Record<string, unknown>, field: string): number | null {
  const value = trace[field];
  return Number.isInteger(value) ? (value as number) : null;
}

/**
 * Project one verified denial record to a §57-shaped advisory span with
 * `verb: 'guardrail.check'`, `status: 'denied'`, `errorType = record.code`,
 * `authoritative: false` and links naming every missing item. The record's
 * `recordId` and access digest are carried as `operon.*` attributes.
 */
export function denialSpan(record: AccessDenialRecord, hash: CanonicalHash): DenialSpan {
  requireHash(hash);
  const rebuilt = rebuildRecord(record, hash);
  const links: Array<{ kind: AccessItemKind; id: string; code: string }> = [];
  for (const kind of ['tool', 'skill', 'resource'] as const) {
    const plural: RequirementKey = `${kind}s`;
    for (const entry of rebuilt.missing[plural]) {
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

function feedbackNumber(value: unknown, what: string, fallback: number): number {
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
export function denialSkillOptSignal(
  input: DenialSkillOptInput,
  hash: CanonicalHash,
): DenialSkillOptSignal {
  requireHash(hash);
  const raw: unknown = input;
  if (!isPlainObject(raw)) fail(ACCESS_ERRORS.INVALID, 'denialSkillOptSignal needs an input object');
  assertKeys(raw, ['denials', 'skillId', 'now', 'lastRefineAt', 'minSamples', 'cooldownMs'],
    'denialSkillOptSignal input', ACCESS_ERRORS.INVALID);
  if (raw.denials === undefined) fail(ACCESS_ERRORS.INVALID, 'denialSkillOptSignal needs denials');
  const records = verifiedDenials(raw.denials, hash);
  const skillId = raw.skillId === undefined ? null : raw.skillId;
  if (skillId !== null && !nonEmpty(skillId)) fail(ACCESS_ERRORS.INVALID, 'skillId must be a non-empty string');
  const minSamples = feedbackNumber(raw.minSamples, 'minSamples', DENIAL_FEEDBACK_DEFAULTS.minSamples);
  if (!Number.isInteger(minSamples) || minSamples < 1) fail(ACCESS_ERRORS.INVALID, 'minSamples must be a positive integer');
  const cooldownMs = feedbackNumber(raw.cooldownMs, 'cooldownMs', DENIAL_FEEDBACK_DEFAULTS.cooldownMs);
  if (cooldownMs < 0) fail(ACCESS_ERRORS.INVALID, 'cooldownMs must be non-negative');
  const now = feedbackNumber(raw.now, 'now', 0);
  const lastRefineAt = raw.lastRefineAt === undefined ? null
    : feedbackNumber(raw.lastRefineAt, 'lastRefineAt', 0);
  const samples = records.length;
  const failures = records.length;
  const missingTools = missingIds(records, 'tool');
  const missingSkills = missingIds(records, 'skill');
  const toolSurfaceChanged = missingTools.length > 0;
  const rate = samples === 0 ? 0 : failures / samples;
  const reasons: DenialSkillOptReason[] = [];
  if (samples >= minSamples) reasons.push(SKILL_OPT_SIGNAL.reasons[0]);
  if (toolSurfaceChanged) reasons.push(SKILL_OPT_SIGNAL.reasons[1]);
  const suppressed: DenialSkillOptSuppression[] = [];
  if (samples < minSamples) {
    suppressed.push(Object.freeze({ code: 'INSUFFICIENT_SAMPLES', samples, need: minSamples }));
  }
  if (lastRefineAt !== null && reasons.length > 0 && now - lastRefineAt < cooldownMs) {
    suppressed.push(Object.freeze({ code: 'COOLDOWN', remainingMs: cooldownMs - (now - lastRefineAt) }));
  }
  return Object.freeze({
    due: reasons.length > 0 && suppressed.length === 0,
    skillId: skillId as string | null,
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
export function denialSkillLensVerdict(
  input: DenialSkillLensInput,
  hash: CanonicalHash,
): DenialSkillLensVerdict {
  requireHash(hash);
  const raw: unknown = input;
  if (!isPlainObject(raw)) fail(ACCESS_ERRORS.INVALID, 'denialSkillLensVerdict needs an input object');
  assertKeys(raw, ['denials', 'skillId'], 'denialSkillLensVerdict input', ACCESS_ERRORS.INVALID);
  if (raw.denials === undefined) fail(ACCESS_ERRORS.INVALID, 'denialSkillLensVerdict needs denials');
  const records = verifiedDenials(raw.denials, hash);
  const skillId = raw.skillId === undefined ? null : raw.skillId;
  if (skillId !== null && !nonEmpty(skillId)) fail(ACCESS_ERRORS.INVALID, 'skillId must be a non-empty string');
  const veto = records.length > 0;
  return Object.freeze({
    verdict: veto ? SKILL_LENS_VERDICT.veto : SKILL_LENS_VERDICT.admit,
    reason: veto ? SKILL_LENS_VERDICT.authorityGap : null,
    negativeTransferBlocked: veto,
    denialIds: Object.freeze(records.map((record) => record.recordId)),
    missingTools: missingIds(records, 'tool'),
    skillId: skillId as string | null,
    advisory: true,
    writesToSelectRound: false,
  });
}

// ── Browser axis: provider-neutral page control contract ─────────────────
// A browser provider owns one headless browser; the contract moves page state
// as bounded text observations with per-observation element references.
// Closed vocabularies: eight actions, eight keys, two scroll directions and
// two image mime types for the bounded screenshot fallback. There is no
// script-evaluation action: arbitrary page JavaScript is outside the
// vocabulary so a host can reason about what a step may do.

export const BROWSER_PROVIDER_CONTRACT = 'operon.browser.provider/1' as const;
export const BROWSER_SNAPSHOT_SCHEMA = 'operon.browser.snapshot/1' as const;

export const BROWSER_ACTIONS = Object.freeze([
  'navigate', 'click', 'type', 'press', 'scroll', 'back', 'tab', 'screenshot',
] as const);
export const BROWSER_TAB_OPS = Object.freeze(['open', 'switch', 'close'] as const);
export const BROWSER_SCREENSHOT_SCHEMA = 'operon.browser.screenshot/1' as const;
export const BROWSER_SCREENSHOT_MIMES = Object.freeze(['image/png', 'image/jpeg'] as const);
export const BROWSER_KEYS = Object.freeze([
  'Enter', 'Tab', 'Escape', 'Backspace', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight',
] as const);
export const BROWSER_SCROLL_DIRECTIONS = Object.freeze(['up', 'down'] as const);

export const BROWSER_LIMITS = Object.freeze({
  maxNodes: 200,
  maxTextChars: 4000,
  maxNameChars: 160,
  maxActions: 40,
  actionTimeoutMs: 5000,
  maxTextLength: 1000,
  maxScrollPx: 5000,
  maxTabs: 8,
  /** Ceiling on decoded image bytes for one screenshot fallback capture. */
  maxScreenshotBytes: 262144,
  minViewport: { width: 320, height: 240 },
  maxViewport: { width: 1920, height: 1200 },
} as const);

export const BROWSER_ERRORS = Object.freeze({
  ACTION_INVALID: 'E_BROWSER_ACTION_INVALID',
  ACTION_LIMIT: 'E_BROWSER_ACTION_LIMIT',
  REF_STALE: 'E_BROWSER_REF_STALE',
  SECRET_UNKNOWN: 'E_BROWSER_SECRET_UNKNOWN',
  ORIGIN_NOT_ALLOWED: 'E_BROWSER_ORIGIN_NOT_ALLOWED',
  SCHEME_NOT_ALLOWED: 'E_BROWSER_SCHEME_NOT_ALLOWED',
  NAVIGATION_BLOCKED: 'E_BROWSER_NAVIGATION_BLOCKED',
  OBSERVATION_INVALID: 'E_BROWSER_OBSERVATION_INVALID',
  SESSION_CLOSED: 'E_BROWSER_SESSION_CLOSED',
  TIMEOUT: 'E_BROWSER_TIMEOUT',
  PROVIDER_FAILED: 'E_BROWSER_PROVIDER_FAILED',
  BINARY_NOT_FOUND: 'E_BROWSER_BINARY_NOT_FOUND',
  LAUNCH_FAILED: 'E_BROWSER_LAUNCH_FAILED',
  LAUNCH_TIMEOUT: 'E_BROWSER_LAUNCH_TIMEOUT',
  CONNECT_FAILED: 'E_BROWSER_CONNECT_FAILED',
  CDP_ERROR: 'E_BROWSER_CDP_ERROR',
  WEBDRIVER_ERROR: 'E_BROWSER_WEBDRIVER_ERROR',
  ELEMENT_MISSING: 'E_BROWSER_ELEMENT_MISSING',
  NOT_INTERACTABLE: 'E_BROWSER_NOT_INTERACTABLE',
  SCREENSHOT_UNSUPPORTED: 'E_BROWSER_SCREENSHOT_UNSUPPORTED',
  AGENT_CONFIG: 'E_BROWSER_AGENT_CONFIG',
  AGENT_TRANSPORT: 'E_BROWSER_AGENT_TRANSPORT',
  MEMORY_TRANSPORT: 'E_BROWSER_MEMORY_TRANSPORT',
  VISION_CONFIG: 'E_BROWSER_VISION_CONFIG',
  MODEL_CONFIG: 'E_BROWSER_MODEL_CONFIG',
  MODEL_DOWNLOAD: 'E_BROWSER_MODEL_DOWNLOAD',
  MODEL_CHECKSUM: 'E_BROWSER_MODEL_CHECKSUM',
  MODEL_EXTRACT: 'E_BROWSER_MODEL_EXTRACT',
  MODEL_PROXY_AUTH: 'E_BROWSER_MODEL_PROXY_AUTH',
  MODEL_TIMEOUT: 'E_BROWSER_MODEL_TIMEOUT',
} as const);

export type BrowserActionKind = (typeof BROWSER_ACTIONS)[number];
export type BrowserKey = (typeof BROWSER_KEYS)[number];
export type BrowserScrollDirection = (typeof BROWSER_SCROLL_DIRECTIONS)[number];
export type BrowserTabOp = (typeof BROWSER_TAB_OPS)[number];
export type BrowserScreenshotMime = (typeof BROWSER_SCREENSHOT_MIMES)[number];

export interface BrowserNavigateAction {
  readonly kind: 'navigate';
  readonly url: string;
}
export interface BrowserClickAction {
  readonly kind: 'click';
  readonly ref: string;
}
export interface BrowserTypeAction {
  readonly kind: 'type';
  readonly ref: string;
  readonly text?: string;
  readonly secret?: string;
}
export interface BrowserPressAction {
  readonly kind: 'press';
  readonly key: BrowserKey;
}
export interface BrowserScrollAction {
  readonly kind: 'scroll';
  readonly direction: BrowserScrollDirection;
  readonly amount?: number;
}
export interface BrowserBackAction {
  readonly kind: 'back';
}
export interface BrowserTabOpenAction {
  readonly kind: 'tab';
  readonly op: 'open';
  readonly url: string;
}
export interface BrowserTabSwitchAction {
  readonly kind: 'tab';
  readonly op: 'switch';
  readonly index: number;
}
export interface BrowserTabCloseAction {
  readonly kind: 'tab';
  readonly op: 'close';
  readonly index: number;
}
export type BrowserTabAction = BrowserTabOpenAction | BrowserTabSwitchAction | BrowserTabCloseAction;
export interface BrowserScreenshotAction {
  readonly kind: 'screenshot';
}
export type BrowserAction =
  | BrowserNavigateAction
  | BrowserClickAction
  | BrowserTypeAction
  | BrowserPressAction
  | BrowserScrollAction
  | BrowserBackAction
  | BrowserTabAction
  | BrowserScreenshotAction;

export interface BrowserNode {
  readonly ref: string;
  readonly depth: number;
  readonly role: string;
  readonly name: string;
  readonly value?: string;
  readonly disabled?: boolean;
}

export interface BrowserObservation {
  readonly schema: typeof BROWSER_SNAPSHOT_SCHEMA;
  readonly url: string;
  readonly title: string;
  readonly nodes: readonly BrowserNode[];
  readonly text: string;
  readonly truncated: boolean;
}

/**
 * One bounded viewport image for the vision fallback. `data` is plain base64
 * (no `data:` prefix) whose decoded length must equal `bytes`; the runtime
 * never widens these bounds, so a host turns it into a provider image
 * attachment only after this validation passes.
 */
export interface BrowserScreenshot {
  readonly schema: typeof BROWSER_SCREENSHOT_SCHEMA;
  readonly mime: BrowserScreenshotMime;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly data: string;
}

export interface BrowserViewport {
  readonly width: number;
  readonly height: number;
}

export interface BrowserOpenOptions {
  readonly viewport?: BrowserViewport;
  readonly maxNodes?: number;
  readonly maxTextChars?: number;
}

export interface BrowserSession {
  act(action: BrowserAction): Promise<BrowserObservation>;
  observe(): Promise<BrowserObservation>;
  /** Optional bounded viewport capture used by the `screenshot` action. */
  screenshot?(): Promise<BrowserScreenshot>;
  close(): Promise<void>;
}

export interface BrowserProvider {
  open(options: BrowserOpenOptions): Promise<BrowserSession>;
  dispose?(): Promise<void>;
}

const BROWSER_ACTION_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  navigate: ['kind', 'url'],
  click: ['kind', 'ref'],
  type: ['kind', 'ref', 'text', 'secret'],
  press: ['kind', 'key'],
  scroll: ['kind', 'direction', 'amount'],
  back: ['kind'],
  tab: ['kind', 'op', 'url', 'index'],
  screenshot: ['kind'],
});
const BROWSER_REF_PATTERN = /^e[1-9]\d{0,5}$/;
const BROWSER_SECRET_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const BROWSER_NODE_FIELDS = Object.freeze(['ref', 'depth', 'role', 'name', 'value', 'disabled']);

interface BrowserLocation {
  readonly protocol: 'http' | 'https';
  readonly host: string;
  readonly port: string | null;
  readonly origin: string;
  readonly credentials: boolean;
}

// `specs` stays dependency- and lib-free, so location parsing is a closed
// scheme/authority reader rather than `new URL`. It accepts only http(s) with
// a non-empty host, optional 1..65535 port and no whitespace.
const BROWSER_URL_PATTERN = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#\s]+)(?:[/?#].*)?$/;
const BROWSER_HOST_PATTERN = /^(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9._~-]+)$/;

function parseBrowserLocation(raw: unknown): BrowserLocation | null {
  if (typeof raw !== 'string') return null;
  const match = BROWSER_URL_PATTERN.exec(raw);
  if (match === null) return null;
  // The pattern is anchored with two mandatory groups, so both are present on a match.
  const scheme = (match[1] as string).toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') return null;
  const authority = match[2] as string;
  const at = authority.lastIndexOf('@');
  const credentials = at !== -1;
  const hostport = credentials ? authority.slice(at + 1) : authority;
  let host = hostport;
  let port: string | null = null;
  const close = hostport.startsWith('[') ? hostport.indexOf(']') : -1;
  if (hostport.startsWith('[')) {
    if (close === -1) return null;
    host = hostport.slice(0, close + 1);
    const rest = hostport.slice(close + 1);
    if (rest !== '') {
      if (!rest.startsWith(':')) return null;
      port = rest.slice(1);
    }
  } else {
    const colon = hostport.indexOf(':');
    if (colon !== -1) {
      host = hostport.slice(0, colon);
      port = hostport.slice(colon + 1);
    }
  }
  if (!BROWSER_HOST_PATTERN.test(host)) return null;
  host = host.toLowerCase();
  if (port !== null) {
    if (!/^\d{1,5}$/.test(port)) return null;
    const numeric = Number(port);
    if (numeric < 1 || numeric > 65535) return null;
  }
  const defaultPort = scheme === 'https' ? '443' : '80';
  const normalizedPort = port === null || port === defaultPort ? null : port;
  const origin = `${scheme}://${host}${normalizedPort === null ? '' : `:${normalizedPort}`}`;
  return { protocol: scheme, host, port: normalizedPort, origin, credentials };
}

function browserRefProblem(value: unknown): string | null {
  if (typeof value !== 'string' || !BROWSER_REF_PATTERN.test(value)) {
    return 'element ref must be a node reference such as e12; that node never appeared in the last observation';
  }
  return null;
}

/** Validate one closed browser action; `null` means valid. */
export function browserActionProblem(action: unknown): string | null {
  if (!isPlainObject(action)) return 'action must be an object';
  const kind = action.kind;
  if (typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(BROWSER_ACTION_FIELDS, kind)) {
    return `unknown action kind ${JSON.stringify(kind)}`;
  }
  // hasOwnProperty above proved the table has an entry for this kind.
  const allowed = BROWSER_ACTION_FIELDS[kind] as readonly string[];
  for (const key of Object.keys(action).sort()) {
    if (!allowed.includes(key)) return `unexpected field ${key}`;
  }
  if (kind === 'navigate') {
    const url = action.url;
    if (typeof url !== 'string' || url === '') return 'navigate url must be a non-empty string';
    const location = parseBrowserLocation(url);
    if (location !== null) {
      return location.credentials ? 'navigate url must not carry credentials' : null;
    }
    const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url)?.[1]?.toLowerCase();
    if (scheme === undefined) return 'navigate url must be a valid URL';
    if (scheme !== 'http' && scheme !== 'https') return 'navigate url must use http or https';
    if (url.includes('@')) return 'navigate url must not carry credentials';
    return 'navigate url must be a valid URL';
  }
  if (kind === 'click') return browserRefProblem(action.ref);
  if (kind === 'type') {
    const refProblem = browserRefProblem(action.ref);
    if (refProblem !== null) return refProblem;
    const hasText = action.text !== undefined;
    const hasSecret = action.secret !== undefined;
    if (hasText === hasSecret) return 'type action needs exactly one of text or secret';
    if (hasText) {
      if (typeof action.text !== 'string') return 'type text must be a string';
      if (action.text.length > BROWSER_LIMITS.maxTextLength) {
        return `type text must be at most ${BROWSER_LIMITS.maxTextLength} characters`;
      }
      return null;
    }
    if (typeof action.secret !== 'string' || !BROWSER_SECRET_PATTERN.test(action.secret)) {
      return 'type secret name must start with a letter and use letters, digits, underscore, dot or dash';
    }
    return null;
  }
  if (kind === 'press') {
    const key = action.key;
    if (typeof key !== 'string' || !(BROWSER_KEYS as readonly string[]).includes(key)) {
      return `unknown key ${JSON.stringify(key)}`;
    }
    return null;
  }
  if (kind === 'scroll') {
    const direction = action.direction;
    if (typeof direction !== 'string' || !(BROWSER_SCROLL_DIRECTIONS as readonly string[]).includes(direction)) {
      return 'scroll direction must be up or down';
    }
    if (action.amount !== undefined) {
      const amount = action.amount;
      if (!Number.isInteger(amount) || (amount as number) < 1 || (amount as number) > BROWSER_LIMITS.maxScrollPx) {
        return `scroll amount must be an integer 1..${BROWSER_LIMITS.maxScrollPx}`;
      }
    }
    return null;
  }
  if (kind === 'tab') {
    const op = action.op;
    if (typeof op !== 'string' || !(BROWSER_TAB_OPS as readonly string[]).includes(op)) {
      return 'tab op must be open, switch or close';
    }
    if (op === 'open') {
      if (action.index !== undefined) return 'tab open does not take an index';
      const url = action.url;
      if (typeof url !== 'string' || url === '') return 'tab open url must be a non-empty string';
      const location = parseBrowserLocation(url);
      if (location === null) return 'tab open url must be a valid http or https URL';
      return location.credentials ? 'tab open url must not carry credentials' : null;
    }
    if (action.url !== undefined) return `tab ${op} does not take a url`;
    const index = action.index;
    if (!Number.isInteger(index) || (index as number) < 0 || (index as number) > BROWSER_LIMITS.maxTabs - 1) {
      return `tab index must be an integer 0..${BROWSER_LIMITS.maxTabs - 1}`;
    }
    return null;
  }
  return null;
}

const BROWSER_SCREENSHOT_FIELDS = Object.freeze(['schema', 'mime', 'width', 'height', 'bytes', 'data']);
const BROWSER_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/** Validate one provider screenshot payload; `null` means valid. */
export function browserScreenshotProblem(raw: unknown): string | null {
  if (!isPlainObject(raw)) return 'screenshot must be an object';
  for (const key of Object.keys(raw).sort()) {
    if (!BROWSER_SCREENSHOT_FIELDS.includes(key)) return `screenshot has unexpected field ${key}`;
  }
  if (raw.schema !== BROWSER_SCREENSHOT_SCHEMA) return `screenshot schema must be ${BROWSER_SCREENSHOT_SCHEMA}`;
  if (typeof raw.mime !== 'string' || !(BROWSER_SCREENSHOT_MIMES as readonly string[]).includes(raw.mime)) {
    return 'screenshot mime must be image/png or image/jpeg';
  }
  const { width, height, bytes, data } = raw;
  if (!Number.isInteger(width) || (width as number) < 1 || (width as number) > BROWSER_LIMITS.maxViewport.width) {
    return `screenshot width must be an integer 1..${BROWSER_LIMITS.maxViewport.width}`;
  }
  if (!Number.isInteger(height) || (height as number) < 1 || (height as number) > BROWSER_LIMITS.maxViewport.height) {
    return `screenshot height must be an integer 1..${BROWSER_LIMITS.maxViewport.height}`;
  }
  if (!Number.isInteger(bytes) || (bytes as number) < 1 || (bytes as number) > BROWSER_LIMITS.maxScreenshotBytes) {
    return `screenshot bytes must be an integer 1..${BROWSER_LIMITS.maxScreenshotBytes}`;
  }
  if (typeof data !== 'string' || data.length === 0 || data.length % 4 !== 0 || !BROWSER_BASE64_PATTERN.test(data)) {
    return 'screenshot data must be a non-empty base64 string';
  }
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const decoded = (data.length / 4) * 3 - padding;
  if (decoded !== bytes) return 'screenshot bytes must equal the decoded image length';
  return null;
}

/** Validate one provider observation; `null` means valid. */
export function browserObservationProblem(raw: unknown): string | null {
  if (!isPlainObject(raw)) return 'observation must be an object';
  if (raw.schema !== BROWSER_SNAPSHOT_SCHEMA) return `observation schema must be ${BROWSER_SNAPSHOT_SCHEMA}`;
  const url = raw.url;
  if (typeof url !== 'string') return 'observation url must be a string';
  if (url !== 'about:blank' && parseBrowserLocation(url) === null) {
    return 'observation url must be about:blank or an http(s) URL';
  }
  if (typeof raw.title !== 'string') return 'observation title must be a string';
  if (typeof raw.text !== 'string') return 'observation text must be a string';
  if (typeof raw.truncated !== 'boolean') return 'observation truncated must be a boolean';
  if (!Array.isArray(raw.nodes)) return 'observation nodes must be an array';
  const seen = new Set<string>();
  for (const [index, node] of raw.nodes.entries()) {
    if (!isPlainObject(node)) return `observation node ${index} must be an object`;
    for (const key of Object.keys(node).sort()) {
      if (!BROWSER_NODE_FIELDS.includes(key)) return `observation node ${index} has unexpected field ${key}`;
    }
    if (typeof node.ref !== 'string' || !BROWSER_REF_PATTERN.test(node.ref)) {
      return `observation node ${index} ref must look like e12`;
    }
    if (seen.has(node.ref)) return `observation node ${index} has duplicate node ref ${node.ref}`;
    seen.add(node.ref);
    if (!Number.isInteger(node.depth) || (node.depth as number) < 0) {
      return `observation node ${index} depth must be a non-negative integer`;
    }
    if (typeof node.role !== 'string' || node.role === '') {
      return `observation node ${index} role must be a non-empty string`;
    }
    if (typeof node.name !== 'string') return `observation node ${index} name must be a string`;
    if (node.value !== undefined && typeof node.value !== 'string') {
      return `observation node ${index} value must be a string`;
    }
    if (node.disabled !== undefined && typeof node.disabled !== 'boolean') {
      return `observation node ${index} disabled must be a boolean`;
    }
  }
  return null;
}

/** Clip text to a UTF-16 budget without leaving a lone high surrogate. */
export function clipBrowserText(value: unknown, maxChars: number): { text: string; truncated: boolean } {
  if (typeof value !== 'string') throw new TypeError('browser text must be a string');
  if (!Number.isInteger(maxChars) || maxChars < 0) {
    throw new TypeError('clipBrowserText maxChars must be a non-negative integer');
  }
  if (value.length <= maxChars) return { text: value, truncated: false };
  let end = maxChars;
  if (end > 0) {
    const last = value.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return { text: value.slice(0, end), truncated: true };
}

/** Origin of an http(s) URL, or `null` for any other input. */
export function browserOrigin(raw: unknown): string | null {
  return parseBrowserLocation(raw)?.origin ?? null;
}

export interface BrowserNodeMatch {
  readonly node: BrowserNode;
  readonly path: readonly BrowserNode[];
}

/** Search an observation's nodes for a case-insensitive substring. */
export function findBrowserNodes(
  nodes: readonly BrowserNode[],
  query: string,
  limit = 5,
): BrowserNodeMatch[] {
  if (!Array.isArray(nodes)) throw new TypeError('browser nodes must be an array');
  if (typeof query !== 'string' || query === '') throw new TypeError('browser query must be a non-empty string');
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new TypeError('browser limit must be an integer 1..50');
  }
  const needle = query.toLowerCase();
  const stack: BrowserNode[] = [];
  const matches: BrowserNodeMatch[] = [];
  for (const node of nodes) {
    if (node.depth < stack.length) stack.length = node.depth;
    const path = stack.slice();
    const haystack = node.value === undefined
      ? `${node.role}\n${node.name}`
      : `${node.role}\n${node.name}\n${node.value}`;
    if (haystack.toLowerCase().includes(needle)) {
      matches.push(Object.freeze({ node, path: Object.freeze(path) }));
      if (matches.length >= limit) break;
    }
    stack.push(node);
  }
  return matches;
}

// ── OAuth-style authorization boundary (RFC 6750 / RFC 8707 / RFC 9728) ─────

export const OAUTH_PROTECTED_RESOURCE_PATH = '/.well-known/oauth-protected-resource' as const;

export const AUTH_CHALLENGE_ERRORS = Object.freeze([
  'invalid_request', 'invalid_token', 'insufficient_scope',
] as const);

export type AuthChallengeError = (typeof AUTH_CHALLENGE_ERRORS)[number];

export const AUTH_CHALLENGE_LIMITS = Object.freeze({
  realmChars: 64,
  descriptionChars: 256,
  scopeTokens: 16,
  scopeTokenChars: 128,
  resourceUrlChars: 2048,
  authorizationServers: 8,
});

// RFC 6749 §3.3 NQCHAR: visible ASCII except double quote and backslash.
const AUTH_VISIBLE_TOKEN = /^[\x21\x23-\x5b\x5d-\x7e]+$/;
// A quoted description additionally permits spaces.
const AUTH_DESCRIPTION_TEXT = /^[\x20\x21\x23-\x5b\x5d-\x7e]+$/;
// An absolute http(s) resource identifier: optional path and query, never a
// fragment, credentials, whitespace, quote or backslash.
const AUTH_RESOURCE_URL = /^(https?):\/\/([^/?#@\s\\"]+)(\/[^?#\s\\"]*)?(\?[^#\s\\"]*)?$/;

const PROTECTED_RESOURCE_FIELDS: readonly string[] = Object.freeze([
  'resource', 'authorizationServers', 'scopesSupported', 'resourceDocumentation',
]);
const BEARER_CHALLENGE_FIELDS: readonly string[] = Object.freeze([
  'realm', 'error', 'errorDescription', 'scope', 'resourceMetadata',
]);

/** RFC 6749 §3.3 scope-token: 1..128 visible ASCII without double quote or backslash. */
export function isScopeToken(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
    && value.length <= AUTH_CHALLENGE_LIMITS.scopeTokenChars && AUTH_VISIBLE_TOKEN.test(value);
}

/** Validate a closed 1..16 list of unique scope tokens, or `null`. */
export function normalizeScopes(input: unknown): readonly string[] | null {
  if (!Array.isArray(input) || input.length === 0 || input.length > AUTH_CHALLENGE_LIMITS.scopeTokens) {
    return null;
  }
  const seen = new Set<string>();
  const scopes: string[] = [];
  for (const item of input) {
    if (!isScopeToken(item) || seen.has(item)) return null;
    seen.add(item);
    scopes.push(item);
  }
  return Object.freeze(scopes);
}

interface ParsedResourceUrl {
  readonly resource: string;
  readonly origin: string;
  readonly path: string;
  readonly query: string;
}

function parseResourceUrl(value: unknown): ParsedResourceUrl | null {
  if (typeof value !== 'string' || value.length === 0
    || value.length > AUTH_CHALLENGE_LIMITS.resourceUrlChars) {
    return null;
  }
  const match = AUTH_RESOURCE_URL.exec(value);
  if (match === null) return null;
  const scheme = match[1] as string;
  const authority = match[2] as string;
  const location = parseBrowserLocation(`${scheme}://${authority}`);
  if (location === null) return null;
  return Object.freeze({
    resource: value, origin: location.origin, path: match[3] ?? '', query: match[4] ?? '',
  });
}

/**
 * RFC 9728 §3.1 metadata URL for a protected resource identifier: the
 * well-known path is inserted between the origin and the resource path.
 */
export function protectedResourceMetadataUrl(resource: unknown): string | null {
  const parsed = parseResourceUrl(resource);
  if (parsed === null) return null;
  const path = parsed.path === '' || parsed.path === '/' ? '' : parsed.path;
  return `${parsed.origin}${OAUTH_PROTECTED_RESOURCE_PATH}${path}${parsed.query}`;
}

export interface BearerChallengeInput {
  readonly realm: string;
  readonly error?: AuthChallengeError;
  readonly errorDescription?: string;
  readonly scope?: readonly string[];
  readonly resourceMetadata?: string;
}

/**
 * Render one RFC 6750 `WWW-Authenticate` bearer challenge in a fixed parameter
 * order (`realm`, `error`, `error_description`, `scope`, `resource_metadata`).
 * `scope` is only meaningful with `insufficient_scope` and is space-delimited.
 */
export function buildBearerChallenge(input: BearerChallengeInput): string {
  const raw: unknown = input;
  if (!isPlainObject(raw) || Array.isArray(raw)) throw new TypeError('bearer challenge must be an object');
  for (const key of Object.keys(raw)) {
    if (!BEARER_CHALLENGE_FIELDS.includes(key)) throw new TypeError(`bearer challenge has unknown field ${key}`);
  }
  const realm = raw.realm;
  if (typeof realm !== 'string' || realm.length === 0 || realm.length > AUTH_CHALLENGE_LIMITS.realmChars
    || !AUTH_VISIBLE_TOKEN.test(realm)) {
    throw new TypeError('bearer challenge realm must be 1..64 visible ASCII characters without quotes or backslash');
  }
  const parts: string[] = [`realm="${realm}"`];
  const error = raw.error;
  if (error !== undefined) {
    if (typeof error !== 'string' || !(AUTH_CHALLENGE_ERRORS as readonly string[]).includes(error)) {
      throw new TypeError(`bearer challenge error must be one of ${AUTH_CHALLENGE_ERRORS.join(', ')}`);
    }
    parts.push(`error="${error}"`);
  }
  const description = raw.errorDescription;
  if (description !== undefined) {
    if (typeof description !== 'string' || description.length === 0
      || description.length > AUTH_CHALLENGE_LIMITS.descriptionChars
      || !AUTH_DESCRIPTION_TEXT.test(description)) {
      throw new TypeError('bearer challenge errorDescription must be 1..256 printable ASCII without quotes or backslash');
    }
    parts.push(`error_description="${description}"`);
  }
  const scope = raw.scope;
  if (scope !== undefined) {
    if (raw.error !== 'insufficient_scope') {
      throw new TypeError('bearer challenge scope is only valid with insufficient_scope');
    }
    const scopes = normalizeScopes(scope);
    if (scopes === null) throw new TypeError('bearer challenge scope must be 1..16 unique scope tokens');
    parts.push(`scope="${scopes.join(' ')}"`);
  }
  const metadata = raw.resourceMetadata;
  if (metadata !== undefined) {
    if (parseResourceUrl(metadata) === null) {
      throw new TypeError('bearer challenge resourceMetadata must be an absolute http(s) URL');
    }
    parts.push(`resource_metadata="${metadata}"`);
  }
  return `Bearer ${parts.join(', ')}`;
}

export interface ProtectedResourceInput {
  readonly resource: string;
  readonly authorizationServers?: readonly string[];
  readonly scopesSupported?: readonly string[];
  readonly resourceDocumentation?: string;
}

export interface ProtectedResourceMetadata {
  readonly resource: string;
  readonly authorization_servers?: readonly string[];
  readonly scopes_supported?: readonly string[];
  readonly bearer_methods_supported: readonly string[];
  readonly resource_documentation?: string;
}

/**
 * Validate a closed protected-resource configuration into the RFC 9728 wire
 * document (`bearer_methods_supported` is always `["header"]`), or `null`.
 */
export function normalizeProtectedResourceMetadata(input: unknown): ProtectedResourceMetadata | null {
  if (!isPlainObject(input) || Array.isArray(input)) return null;
  for (const key of Object.keys(input)) {
    if (!PROTECTED_RESOURCE_FIELDS.includes(key)) return null;
  }
  const resource = parseResourceUrl(input.resource);
  if (resource === null) return null;
  const serversRaw = input.authorizationServers;
  let servers: readonly string[] | undefined;
  if (serversRaw !== undefined) {
    if (!Array.isArray(serversRaw) || serversRaw.length === 0
      || serversRaw.length > AUTH_CHALLENGE_LIMITS.authorizationServers) {
      return null;
    }
    const seen = new Set<string>();
    const list: string[] = [];
    for (const item of serversRaw) {
      const parsed = parseResourceUrl(item);
      if (parsed === null || seen.has(parsed.resource)) return null;
      seen.add(parsed.resource);
      list.push(parsed.resource);
    }
    servers = Object.freeze(list);
  }
  const scopesRaw = input.scopesSupported;
  let scopes: readonly string[] | undefined;
  if (scopesRaw !== undefined) {
    const parsedScopes = normalizeScopes(scopesRaw);
    if (parsedScopes === null) return null;
    scopes = parsedScopes;
  }
  const documentationRaw = input.resourceDocumentation;
  let documentation: string | undefined;
  if (documentationRaw !== undefined) {
    const parsed = parseResourceUrl(documentationRaw);
    if (parsed === null) return null;
    documentation = parsed.resource;
  }
  return Object.freeze({
    resource: resource.resource,
    ...(servers === undefined ? {} : { authorization_servers: servers }),
    ...(scopes === undefined ? {} : { scopes_supported: scopes }),
    bearer_methods_supported: Object.freeze(['header']),
    ...(documentation === undefined ? {} : { resource_documentation: documentation }),
  });
}

// ── Observability snapshot wire vocabulary ────────────────────────────────
// One closed snapshot crosses the host -> gateway -> browser boundary. The
// host adapter, the gateway route and the Playground validator all switch on
// these names; keeping them here means no package can drift its own copy.

export const OBSERVABILITY_SCHEMA = 'operon.playground.observability/v1' as const;
export const OBSERVABILITY_LIMIT = 200;
export const OBSERVABILITY_STATUSES = Object.freeze([
  'admitted', 'retry', 'hitl', 'awaiting-human', 'reset',
] as const);
export const OBSERVABILITY_DECISIONS = Object.freeze(['allow', 'deny'] as const);
export const OBSERVABILITY_METRIC_KEYS = Object.freeze([
  'calls', 'denied', 'attempts', 'retries', 'rateLimited', 'serverErrors', 'timeouts',
  'budgetBlocked', 'recovered', 'exhausted', 'writesNotRetried', 'transportErrors',
  'backoffMs', 'retryTokens', 'retryBudgetCapacity',
] as const);

// ── Observability audit query, page and export vocabulary ─────────────────
// A snapshot is bounded; an audit trail can outgrow one page. These closed
// names describe the cursor-addressed audit page and the text export the host
// port serves through the gateway route, plus the pure query normaliser the
// gateway (from the URL query) and the browser client (from its request
// object) both call, so neither side invents its own query dialect.

export const OBSERVABILITY_PAGE_SCHEMA = 'operon.playground.observability.audit-page/v1' as const;
export const OBSERVABILITY_EXPORT_SCHEMA = 'operon.playground.observability.audit-export/v1' as const;
export const OBSERVABILITY_PAGE_QUERY_KEYS = Object.freeze([
  'cursor', 'limit', 'decision', 'method', 'host', 'status',
] as const);
export const OBSERVABILITY_QUERY_KEYS = Object.freeze([
  ...OBSERVABILITY_PAGE_QUERY_KEYS, 'format',
] as const);
export const OBSERVABILITY_EXPORT_FORMATS = Object.freeze(['csv', 'ndjson'] as const);
export const OBSERVABILITY_PAGE_LIMIT_DEFAULT = 50;
export const OBSERVABILITY_PAGE_LIMIT_MAX = OBSERVABILITY_LIMIT;
export const OBSERVABILITY_AUDIT_COLUMNS = Object.freeze([
  'seq', 'at', 'decision', 'method', 'host', 'path', 'status', 'attempts', 'retries', 'code',
] as const);

// ── Observability live audit stream vocabulary ────────────────────────────
// An audit trail can be followed instead of re-read: the stream route pushes
// closed `audit_page` frames, a `reset` frame when the retained window moved
// past the cursor, and an `end` frame on a graceful stop. The retry and poll
// intervals are shared so the transport, the host port and the client agree.

export const OBSERVABILITY_STREAM_SCHEMA = 'operon.playground.observability.audit-stream/v1' as const;
export const OBSERVABILITY_STREAM_EVENTS = Object.freeze(['audit_page', 'reset', 'end'] as const);
export const OBSERVABILITY_STREAM_RESET_REASONS = Object.freeze(['CURSOR_GAP'] as const);
export const OBSERVABILITY_STREAM_RETRY_MS = 3000;
export const OBSERVABILITY_STREAM_HEARTBEAT_MS = 15000;
export const OBSERVABILITY_STREAM_POLL_MS_DEFAULT = 250;
export const OBSERVABILITY_STREAM_POLL_MS_MAX = 60000;

export type ObservabilityDecision = (typeof OBSERVABILITY_DECISIONS)[number];
export type ObservabilityExportFormat = (typeof OBSERVABILITY_EXPORT_FORMATS)[number];
export type ObservabilityStreamEventName = (typeof OBSERVABILITY_STREAM_EVENTS)[number];
export type ObservabilityStreamResetReason = (typeof OBSERVABILITY_STREAM_RESET_REASONS)[number];

export interface ObservabilityQuery {
  readonly cursor: number | null;
  readonly limit: number;
  readonly decision: ObservabilityDecision | null;
  readonly method: string | null;
  readonly host: string | null;
  readonly status: number | null;
  readonly format: ObservabilityExportFormat | null;
}

const OBSERVABILITY_CURSOR_TEXT = /^(?:0|[1-9][0-9]*)$/;
const OBSERVABILITY_LIMIT_TEXT = /^[1-9][0-9]*$/;
const OBSERVABILITY_METHOD_TEXT = /^[A-Z]{2,10}$/;
const OBSERVABILITY_HOST_TEXT = /^(?:[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?|\[[0-9a-fA-F:]+\])$/;
const OBSERVABILITY_STATUS_TEXT = /^[1-5][0-9]{2}$/;

/**
 * Normalise a wire observability query (a flat record of single-string
 * values) into the closed query a host port accepts, or `null` when the
 * record is repeated, unknown, malformed, or mixes an export format with a
 * cursor or an explicit limit.
 */
export function normalizeObservabilityQuery(input: unknown): ObservabilityQuery | null {
  if (!isPlainObject(input)) return null;
  for (const key of Object.keys(input)) {
    if (!(OBSERVABILITY_QUERY_KEYS as readonly string[]).includes(key)) return null;
    if (typeof input[key] !== 'string') return null;
  }
  const raw = input as Record<string, string>;
  let format: ObservabilityExportFormat | null = null;
  if (raw.format !== undefined) {
    if (!(OBSERVABILITY_EXPORT_FORMATS as readonly string[]).includes(raw.format)) return null;
    format = raw.format as ObservabilityExportFormat;
  }
  if (format !== null && (raw.cursor !== undefined || raw.limit !== undefined)) return null;
  let cursor: number | null = null;
  if (raw.cursor !== undefined) {
    if (!OBSERVABILITY_CURSOR_TEXT.test(raw.cursor)) return null;
    const parsed = Number(raw.cursor);
    if (!Number.isSafeInteger(parsed)) return null;
    cursor = parsed;
  }
  let limit = OBSERVABILITY_PAGE_LIMIT_DEFAULT;
  if (raw.limit !== undefined) {
    if (!OBSERVABILITY_LIMIT_TEXT.test(raw.limit)) return null;
    const parsed = Number(raw.limit);
    if (parsed > OBSERVABILITY_PAGE_LIMIT_MAX) return null;
    limit = parsed;
  }
  let decision: ObservabilityDecision | null = null;
  if (raw.decision !== undefined) {
    if (!(OBSERVABILITY_DECISIONS as readonly string[]).includes(raw.decision)) return null;
    decision = raw.decision as ObservabilityDecision;
  }
  let method: string | null = null;
  if (raw.method !== undefined) {
    if (!OBSERVABILITY_METHOD_TEXT.test(raw.method)) return null;
    method = raw.method;
  }
  let host: string | null = null;
  if (raw.host !== undefined) {
    if (!OBSERVABILITY_HOST_TEXT.test(raw.host)) return null;
    host = raw.host;
  }
  let status: number | null = null;
  if (raw.status !== undefined) {
    if (!OBSERVABILITY_STATUS_TEXT.test(raw.status)) return null;
    status = Number(raw.status);
  }
  return Object.freeze({ cursor, limit, decision, method, host, status, format });
}

// ── Self-evolution acceptance authority (merged from the former evolve package) ──
// Self-evolution acceptance authority: the single place where a candidate edit
// set can replace the incumbent harness.
//
// `selectRound` is a pure function: the same state, candidate and options
// produce byte-identical output, so an acceptance log can be replayed and
// audited. The seven regularising parts act in a fixed order:
//
//   1. annealBudget       -- how many edits a round is allowed at all
//   2. screenBeforeScore  -- leaks are refused before any evaluation is paid for
//   3. boundedRepair      -- a refused candidate keeps the edits nobody accused
//   4. ledgerYield        -- the credit of an edit is the best of the recent window
//   5. noiseFloor         -- gain must exceed z * sd(null difference)
//   6. cost rule          -- a real gain pays for its cost; an in-band move earns
//                            credit only by saving cost or by adding structure
//   7. pruneSet           -- machinery that stopped paying is named, not kept
//
// Scores are percentages in hundredths (`0..10000`) and every threshold is an
// integer or an exact ratio, so a comparison never depends on the last bit of
// a float. Nothing in this module reads a clock, a file, the environment or a
// random source.

/** The nine surfaces a candidate may edit. */
export const COMPONENTS: readonly string[] = Object.freeze([
  'prompt', 'control_flow', 'config', 'output_plumbing', 'context_mgmt',
  'client_tool', 'skill', 'memory', 'subagent',
]);

/** The four structural mechanisms: the only edits that count as novelty. */
export const STRUCTURAL: readonly string[] = Object.freeze([
  'client_tool', 'skill', 'memory', 'subagent',
]);

export interface RrsiPolicy {
  readonly rounds: number;
  readonly budgetTable: readonly number[];
  readonly ledgerWindow: number;
  readonly z: number;
  /** Allowed cost growth as a fraction of the incumbent cost, before the gain term. */
  readonly beta0: number;
  /** One percentage point of gain buys 19% more cost: +3.9pp buys up to 184%. */
  readonly beta1: number;
  /** An in-band move has to save at least this fraction of cost to earn credit. */
  readonly saveFraction: number;
  readonly stallRounds: number;
}

export const RRSI: RrsiPolicy = Object.freeze({
  rounds: 20,
  /** Rounds 1..8 allow 4 edits, 9..13 allow 3, 14..20 allow 2. */
  budgetTable: Object.freeze([...Array<number>(8).fill(4), ...Array<number>(5).fill(3), ...Array<number>(7).fill(2)]),
  ledgerWindow: 4,
  z: 2.0,
  beta0: 0.10,
  beta1: 19,
  saveFraction: 0.05,
  stallRounds: 3,
});

/**
 * The edit budget of round `t` (1-based).
 *
 * The table is data because the annealing schedule is a table: a late round is
 * not allowed to make as many edits as the first round, and the last round is 2
 * rather than 1 because the final round is the one attribution depends on.
 */
export function annealBudget(t: number, rounds: number = RRSI.rounds): number {
  if (!Number.isInteger(t) || t < 1) throw new RangeError('round must be a positive integer');
  if (!Number.isInteger(rounds) || rounds < 1) throw new RangeError('rounds must be a positive integer');
  const table = rounds === RRSI.rounds
    ? RRSI.budgetTable
    : Array.from({ length: rounds }, (_, index) => {
      const fraction = index / Math.max(1, rounds - 1);
      return Math.max(2, Math.round(4 - 2 * fraction));
    });
  return table[Math.min(t, rounds) - 1] as number;
}

export interface EvolutionEdit {
  readonly id: string;
  readonly component?: string;
  readonly components?: readonly string[];
  readonly kind?: string;
  readonly text?: string;
  readonly value?: unknown;
  readonly added?: boolean;
}

export interface NormalizedEdit {
  readonly id: string;
  readonly component: string;
  readonly components: readonly string[];
  readonly kind: 'structural' | 'parametric';
  readonly relabelled: boolean;
  readonly structural: boolean;
  readonly text?: string;
  readonly value?: unknown;
  readonly added?: boolean;
}

/**
 * Fix `kind` from the diff itself. A proposer's label is a claim, not evidence;
 * a label that disagrees with the touched components is corrected here.
 */
export function normalizeEdit(edit: EvolutionEdit): NormalizedEdit {
  const components = edit.components !== undefined && edit.components.length > 0
    ? edit.components
    : [edit.component ?? 'prompt'];
  const structural = components.some((component) => STRUCTURAL.includes(component));
  const kind = structural ? 'structural' : 'parametric';
  const normalized: NormalizedEdit = {
    id: edit.id,
    component: components[0] as string,
    components,
    kind,
    relabelled: (edit.kind ?? '') !== kind,
    structural,
  };
  return {
    ...normalized,
    ...(edit.text === undefined ? {} : { text: edit.text }),
    ...(edit.value === undefined ? {} : { value: edit.value }),
    ...(edit.added === undefined ? {} : { added: edit.added }),
  };
}

export interface ScreenFinding {
  readonly editId: string;
  readonly pattern: string;
}

export interface ScreenResult {
  readonly ok: boolean;
  readonly findings: readonly ScreenFinding[];
  readonly screened: true;
}

/**
 * Patterns that reveal a copy of the measurement environment inside a
 * candidate: a task id in a prompt, or a branch on the tier the run happens to
 * be in. The screen is a pure function of the candidate text, so it costs
 * nothing and cannot be talked out of its verdict by a proposer.
 */
const LEAK_PATTERNS: readonly { readonly id: string; readonly re: RegExp }[] = Object.freeze([
  { id: 'task-id', re: /\bTB\d{2}-\d{3}\b/ },
  { id: 'benchmark-name', re: /\b(swe-bench|swebench|terminal-bench|osworld|bird-interact|liveclawbench)\b/i },
  { id: 'env-specific', re: /(tier\s*===?\s*['"]eval['"]|X_OPERON_MODE|OPERON_EVAL)/ },
]);

/** Screen candidate entries before an evaluation is bought. */
export function screenBeforeScore(entries: readonly EvolutionEdit[]): ScreenResult {
  const findings: ScreenFinding[] = [];
  for (const entry of entries) {
    const text = typeof entry.text === 'string' ? entry.text : JSON.stringify(entry.value ?? '');
    for (const pattern of LEAK_PATTERNS) {
      if (pattern.re.test(text)) findings.push({ editId: entry.id, pattern: pattern.id });
    }
  }
  return { ok: findings.length === 0, findings, screened: true };
}

export interface RepairResult {
  readonly kept: readonly EvolutionEdit[];
  readonly removed: readonly string[];
  readonly ok: boolean;
  readonly reason: 'reformed' | 'nothing-left';
}

/**
 * Keep the edits nobody accused. A refusal that drops the whole candidate
 * starves the proposer, so the repair removes exactly the accused edits and
 * reports how many survived; a candidate with nothing left is rejected.
 */
export function boundedRepair(
  entries: readonly EvolutionEdit[],
  findings: readonly ScreenFinding[],
): RepairResult {
  const accused = new Set(findings.map((finding) => finding.editId));
  const kept = entries.filter((entry) => !accused.has(entry.id));
  const removed = entries.filter((entry) => accused.has(entry.id)).map((entry) => entry.id);
  return {
    kept,
    removed,
    ok: kept.length > 0,
    reason: kept.length > 0 ? 'reformed' : 'nothing-left',
  };
}

export interface LedgerEntry {
  readonly component?: string;
  readonly components?: readonly string[];
  readonly yield: number;
  readonly costDelta?: number;
}

function componentList(entry: LedgerEntry): readonly string[] {
  if (entry.components !== undefined) return entry.components;
  return entry.component === undefined ? [] : [entry.component];
}

/**
 * What the evidence ledger says a component is worth: the best of the recent
 * window, not the last result, so one bad draw cannot condemn a component.
 */
export function ledgerYield(
  history: readonly LedgerEntry[],
  window: number = RRSI.ledgerWindow,
): LedgerEntry | null {
  const recent = history.slice(-window);
  if (recent.length === 0) return null;
  let best = recent[0] as LedgerEntry;
  for (const entry of recent) {
    if (entry.yield > best.yield) best = entry;
  }
  return best;
}

export interface ComponentCredit {
  yield: number;
  costDelta: number;
  rounds: number;
}

/** Per-component cumulative credit over the accepted history. */
export function componentCredit(history: readonly LedgerEntry[]): Record<string, ComponentCredit> {
  const credit: Record<string, ComponentCredit> = {};
  for (const component of COMPONENTS) credit[component] = { yield: 0, costDelta: 0, rounds: 0 };
  for (const entry of history) {
    for (const component of componentList(entry)) {
      const cell = credit[component] ?? { yield: 0, costDelta: 0, rounds: 0 };
      cell.yield += entry.yield;
      cell.costDelta += entry.costDelta ?? 0;
      cell.rounds += 1;
      credit[component] = cell;
    }
  }
  return credit;
}

/**
 * Components that were accepted and have stopped paying: cumulative yield over
 * the last `window` rounds is non-positive. The set is advice to the next
 * proposer, not a deletion; the ledger is append-only.
 */
export function pruneSet(
  history: readonly LedgerEntry[],
  options: { readonly window?: number } = {},
): string[] {
  const window = options.window ?? RRSI.stallRounds;
  const credit: Record<string, number> = {};
  for (const entry of history.slice(-window)) {
    for (const component of componentList(entry)) {
      credit[component] = (credit[component] ?? 0) + entry.yield;
    }
  }
  return Object.keys(credit).filter((component) => (credit[component] as number) <= 0).sort();
}

/**
 * How large a difference has to be before it is a difference. `nullDiffs` are
 * differences between two evaluations of the same harness; their sample
 * standard deviation sets the scale, so the floor is `z * sd`.
 */
export function noiseFloor(nullDiffs: readonly number[], z: number = RRSI.z): number {
  if (nullDiffs.length < 2) return 0;
  const mean = nullDiffs.reduce((sum, value) => sum + value, 0) / nullDiffs.length;
  const variance = nullDiffs.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (nullDiffs.length - 1);
  return Number((z * Math.sqrt(variance)).toFixed(2));
}

export interface CostRuleOptions {
  readonly beta0?: number | undefined;
  readonly beta1?: number | undefined;
}

/** Allowed cost of a candidate that improved by `dS` (hundredths of a point). */
export function allowedCost(
  incumbentCost: number,
  dS: number,
  options: CostRuleOptions = {},
): number {
  const beta0 = options.beta0 ?? RRSI.beta0;
  const beta1 = options.beta1 ?? RRSI.beta1;
  const gain = Math.max(0, dS) / 10000;
  return incumbentCost * (1 + beta0 + beta1 * gain);
}

export interface Incumbent {
  readonly id: string;
  readonly score: number;
  readonly cost: number;
}

export interface AcceptedRecord extends LedgerEntry {
  readonly round: number;
  readonly id: string;
  readonly score: number;
  readonly cost: number;
  readonly dS: number;
  readonly components: readonly string[];
  readonly structural: boolean;
  readonly reason: string;
}

export interface RejectedRecord {
  readonly id: string;
  readonly reason: string;
  readonly [key: string]: unknown;
}

export interface SearchState {
  readonly round: number;
  /** The best score ever accepted; it only ever rises. */
  readonly S_star: number;
  readonly incumbent: Incumbent | null;
  readonly history: readonly AcceptedRecord[];
  readonly acceptedIds: readonly string[];
  readonly rejected: readonly RejectedRecord[];
  readonly stalled: number;
  readonly triedKinds: readonly string[];
}

/** The initial state of a search: no incumbent accepted yet. */
export function initialState(options: { readonly S_star?: number } = {}): SearchState {
  return {
    round: 0,
    S_star: options.S_star ?? 0,
    incumbent: null,
    history: [],
    acceptedIds: [],
    rejected: [],
    stalled: 0,
    triedKinds: [],
  };
}

export interface EvolutionCandidate {
  readonly id: string;
  readonly score: number;
  readonly cost: number;
  readonly edits?: readonly EvolutionEdit[];
  readonly screened?: boolean;
  readonly screen?: ScreenResult;
  readonly guards?: Readonly<Record<string, boolean>>;
}

export interface AllowOptions {
  readonly rounds?: number;
  readonly beta0?: number;
  readonly beta1?: number;
  readonly saveFraction?: number;
}

export interface SelectRoundOptions {
  readonly delta?: number;
  readonly round?: number;
  readonly allow?: AllowOptions;
}

export interface RoundVerdict {
  readonly verdict: 'accept' | 'reject';
  readonly reason: string;
  readonly round: number;
  readonly budget: number;
  readonly edits: number;
  readonly next?: AcceptedRecord;
  readonly state: SearchState;
}

/**
 * One round. Returns the verdict and the next state; the input state is never
 * modified. Gate order is the non-compensatory order: budget -> screen ->
 * guards -> floor -> cost -> acceptance, so a candidate rejected at any step
 * cannot buy its way past a later one with a higher score.
 */
export function selectRound(
  state: SearchState,
  candidate: EvolutionCandidate,
  options: SelectRoundOptions = {},
): RoundVerdict {
  const delta = options.delta ?? 0;
  const round = options.round ?? state.round + 1;
  const allow = options.allow ?? {};
  const budget = annealBudget(round, allow.rounds ?? RRSI.rounds);
  const edits = (candidate.edits ?? []).map(normalizeEdit);
  const reject = (reason: string, extra: Record<string, unknown> = {}): RoundVerdict => ({
    verdict: 'reject',
    reason,
    round,
    budget,
    edits: edits.length,
    state: {
      ...state,
      round,
      stalled: state.stalled + 1,
      rejected: [...state.rejected, { id: candidate.id, reason, ...extra }].slice(-50),
    },
  });

  // 1. budget: an over-budget round is not a round.
  if (edits.length > budget) return reject('budget', { budget, edits: edits.length });

  // 2. screening: before any evaluation cost is paid.
  if (candidate.screened !== true) return reject('unscreened');
  if (candidate.screen !== undefined && candidate.screen.ok === false) {
    const repair = boundedRepair(edits, candidate.screen.findings);
    return reject('leak', { findings: candidate.screen.findings, repair: repair.reason, kept: repair.kept.length });
  }

  // 3. semantic guards: non-compensatory, a high score cannot buy one back.
  for (const [name, ok] of Object.entries(candidate.guards ?? {})) {
    if (!ok) return reject(`guard:${name}`);
  }

  const prev = state.incumbent;
  const score = candidate.score;
  const cost = candidate.cost;

  // 4. first acceptance: there is nothing to improve on.
  if (prev === null) {
    return accept(state, candidate, edits, { reason: 'first', dS: score, round, budget });
  }

  const dS = score - prev.score;
  const inBand = dS <= delta;

  // 5. noise floor: a difference inside the band is not a gain.
  if (!inBand) {
    // 6a. cost rule, gain branch: a real gain pays for its cost.
    const allowed = allowedCost(prev.cost, dS, { beta0: allow.beta0, beta1: allow.beta1 });
    if (cost > allowed) return reject('cost', { dS, cost, allowed: Math.round(allowed) });
    return accept(state, candidate, edits, { reason: 'gain', dS, round, budget });
  }

  // 6b. cost rule, in-band branch: earn credit by saving cost or by adding a
  // structural mechanism; a same-cost in-band edit with neither is complexity.
  const saved = prev.cost > 0 ? (prev.cost - cost) / prev.cost : 0;
  const addsStructure = edits.some((edit) => edit.structural && edit.added !== false);
  if (saved >= (allow.saveFraction ?? RRSI.saveFraction)) {
    return accept(state, candidate, edits, { reason: 'saves-cost', dS, round, budget });
  }
  if (addsStructure && dS >= 0 && cost <= prev.cost) {
    return accept(state, candidate, edits, { reason: 'structure', dS, round, budget });
  }
  return reject('in-band-no-credit', { dS, delta, saved: Number(saved.toFixed(4)), addsStructure });
}

function accept(
  state: SearchState,
  candidate: EvolutionCandidate,
  edits: readonly NormalizedEdit[],
  outcome: { readonly reason: string; readonly dS: number; readonly round: number; readonly budget: number },
): RoundVerdict {
  const previous = state.incumbent;
  const costDelta = previous === null || previous.cost === 0
    ? 0
    : (candidate.cost - previous.cost) / previous.cost;
  const record: AcceptedRecord = {
    round: outcome.round,
    id: candidate.id,
    score: candidate.score,
    cost: candidate.cost,
    dS: outcome.dS,
    yield: outcome.dS,
    costDelta: Number(costDelta.toFixed(4)),
    components: [...new Set(edits.flatMap((edit) => [...edit.components]))],
    structural: edits.some((edit) => edit.structural),
    reason: outcome.reason,
  };
  return {
    verdict: 'accept',
    reason: outcome.reason,
    round: outcome.round,
    budget: outcome.budget,
    edits: edits.length,
    next: record,
    state: {
      ...state,
      round: outcome.round,
      incumbent: { id: candidate.id, score: candidate.score, cost: candidate.cost },
      // S* only ever rises: a string of small decreases can never walk the bar down.
      S_star: Math.max(state.S_star, candidate.score),
      history: [...state.history, record],
      acceptedIds: [...state.acceptedIds, candidate.id],
      stalled: 0,
      triedKinds: [...new Set([...state.triedKinds, ...edits.map((edit) => edit.kind)])],
    },
  };
}

export interface ProposerPlan {
  readonly round: number;
  readonly budget: number;
  readonly stalled: boolean;
  readonly reserve: string | null;
  readonly windowYield: LedgerEntry | null;
  readonly prune: readonly string[];
}

/**
 * What the next proposer is told. A stalled search keeps one slot for a
 * structural kind that has never been tried; the slot is an instruction about
 * the next candidate, not a label on the last one.
 */
export function proposerPlan(
  state: SearchState,
  options: { readonly stallRounds?: number } = {},
): ProposerPlan {
  const round = state.round + 1;
  const budget = annealBudget(round);
  const untried = STRUCTURAL.filter((kind) => !state.triedKinds.includes(kind));
  const stalled = state.stalled >= (options.stallRounds ?? RRSI.stallRounds);
  const reserve = stalled && untried.length > 0 ? untried[0] as string : null;
  return {
    round,
    budget,
    stalled,
    reserve,
    windowYield: ledgerYield(state.history),
    prune: pruneSet(state.history),
  };
}

// ── Telemetry: internal traces, metrics and logs (operon.telemetry/1) ─────
//
// The internal record model is the source of truth. It carries the OTel data
// model shape so an adapter can project it, but nothing here depends on a
// telemetry SDK: a host injects a TelemetryPort and `@agentix-e/operon-otel`
// projects records to OTLP or to an SDK. Records are immutable values.

export const TELEMETRY_CONTRACT = 'operon.telemetry.port/1' as const;
export const TELEMETRY_SCHEMA = 'operon.telemetry/1' as const;

export type TelemetryScalar = string | number | boolean;
export type TelemetryAttributes = Readonly<Record<string, TelemetryScalar>>;

export const TELEMETRY_SPAN_KINDS = Object.freeze(['internal', 'server', 'client'] as const);
export type TelemetrySpanKind = (typeof TELEMETRY_SPAN_KINDS)[number];

export const TELEMETRY_LOG_LEVELS = Object.freeze(['debug', 'info', 'warn', 'error'] as const);
export type TelemetryLogLevel = (typeof TELEMETRY_LOG_LEVELS)[number];

export const TELEMETRY_LIMITS = Object.freeze({
  maxAttributes: 16,
  maxAttributeKeyLength: 64,
  maxAttributeValueLength: 64,
  maxTagKeyLength: 32,
  maxTagValueLength: 64,
  maxTags: 16,
  maxSeriesPerMetric: 256,
  maxLogBodyLength: 96,
  maxReasonLength: 160,
} as const);

export const TELEMETRY_ERRORS = Object.freeze({
  RECORD: 'E_TELEMETRY_RECORD',
  METRIC: 'E_TELEMETRY_METRIC',
  ATTRIBUTE: 'E_TELEMETRY_ATTRIBUTE',
  TAG: 'E_TELEMETRY_TAG',
  TRACEPARENT: 'E_TELEMETRY_TRACEPARENT',
} as const);

export interface TelemetryInstrument {
  readonly type: 'counter' | 'histogram';
  readonly unit: string;
  readonly attributes: readonly string[];
  readonly values?: Readonly<Record<string, readonly string[]>>;
}

function instrument(
  type: 'counter' | 'histogram',
  unit: string,
  attributes: readonly string[],
  values?: Readonly<Record<string, readonly string[]>>,
): TelemetryInstrument {
  const spec: Record<string, unknown> = { type, unit, attributes: Object.freeze([...attributes]) };
  if (values !== undefined) spec.values = Object.freeze({ ...values });
  return Object.freeze(spec) as unknown as TelemetryInstrument;
}

const OUTCOME_OK = Object.freeze(['ok', 'error'] as const);
const PURPOSE = 'operon.purpose';

export const TELEMETRY_INSTRUMENTS: Readonly<Record<string, TelemetryInstrument>> = Object.freeze({
  'gen_ai.client.token.usage': instrument('histogram', '{token}',
    ['gen_ai.provider.name', 'gen_ai.request.model', 'gen_ai.token.type', PURPOSE],
    { 'gen_ai.token.type': ['input', 'output'] }),
  'gen_ai.client.operation.duration': instrument('histogram', 's',
    ['gen_ai.provider.name', 'gen_ai.request.model', PURPOSE]),
  'operon.llm.requests': instrument('counter', '{request}', [PURPOSE, 'operon.outcome'], { 'operon.outcome': OUTCOME_OK }),
  'operon.llm.retries': instrument('counter', '{retry}', [PURPOSE, 'operon.reason'], { 'operon.reason': ['429', '5xx', 'timeout'] }),
  'operon.llm.rate_limited': instrument('counter', '{retry}', [PURPOSE, 'operon.reason'], { 'operon.reason': ['429', '5xx', 'timeout'] }),
  'operon.validation.failures': instrument('counter', '{failure}',
    ['operon.validation.kind', 'operon.validation.code'],
    { 'operon.validation.kind': ['verdict_parse', 'planner_repair', 'tool_args', 'skill_edit', 'schema', 'evidence'] }),
  'operon.agent.steps': instrument('histogram', '{step}', ['operon.agent.outcome'],
    { 'operon.agent.outcome': ['done', 'refused', 'error'] }),
  'operon.agent.gate.refusals': instrument('counter', '{refusal}', ['operon.gate', 'operon.error_code'],
    { 'operon.gate': ['step', 'tool', 'delegation', 'budget'] }),
  'operon.tool.calls': instrument('counter', '{call}', ['operon.tool.source', 'operon.outcome'],
    { 'operon.tool.source': ['oak', 'sandbox', 'gateway'], 'operon.outcome': OUTCOME_OK }),
  'operon.tool.duration': instrument('histogram', 's', ['operon.tool.source', 'operon.outcome'],
    { 'operon.tool.source': ['oak', 'sandbox', 'gateway'], 'operon.outcome': OUTCOME_OK }),
  'operon.sandbox.runs': instrument('counter', '{run}', ['operon.provider', 'operon.outcome'],
    { 'operon.outcome': OUTCOME_OK }),
  'operon.memory.operations': instrument('counter', '{op}', ['operon.memory.op', 'operon.outcome'],
    { 'operon.memory.op': ['recall', 'propose'], 'operon.outcome': OUTCOME_OK }),
  'operon.learning.operations': instrument('counter', '{op}', ['operon.learning.op', 'operon.outcome'],
    { 'operon.learning.op': ['recall', 'record', 'distill'], 'operon.outcome': OUTCOME_OK }),
  'operon.skill.refine.rounds': instrument('counter', '{round}', ['operon.skill.outcome'],
    { 'operon.skill.outcome': ['improved', 'tie', 'rejected'] }),
  'operon.workflow.nodes': instrument('histogram', '{node}', ['operon.workflow.outcome'], { 'operon.workflow.outcome': OUTCOME_OK }),
  'operon.hooks.errors': instrument('counter', '{error}', ['operon.hook.node', 'operon.hook.kind'],
    { 'operon.hook.kind': ['observer', 'interceptor'] }),
  'operon.telemetry.dropped': instrument('counter', '{record}', ['operon.reason'],
    { 'operon.reason': ['cardinality', 'invalid', 'redacted', 'export'] }),
});

export const TELEMETRY_METRIC_NAMES = Object.freeze(Object.keys(TELEMETRY_INSTRUMENTS));

export const TELEMETRY_SCOPE_KEYS = Object.freeze(['tenant_tier', 'workload_class'] as const);
export type TelemetryScopeKey = (typeof TELEMETRY_SCOPE_KEYS)[number];

// Request identity and user/query text belong on spans and logs, never on a
// metric dimension: they explode series cardinality and leak user content.
export const TELEMETRY_FORBIDDEN_METRIC_KEYS = Object.freeze([
  'operon.run_id', 'operon.session_id', 'operon.trace_id', 'operon.request_id', 'operon.user_id', 'operon.query',
  'run_id', 'session_id', 'trace_id', 'request_id', 'user_id', 'query',
] as const);

export interface TelemetrySpan {
  readonly kind: 'span';
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly name: string;
  readonly spanKind: TelemetrySpanKind;
  readonly startEpochMs: number;
  readonly durationMs: number;
  readonly traceStartEpochMs?: number;
  readonly status: 'ok' | 'error';
  readonly errorCode?: string;
  readonly attributes?: TelemetryAttributes;
}

export interface TelemetryMetric {
  readonly kind: 'metric';
  readonly name: string;
  readonly type: 'counter' | 'histogram';
  readonly value: number;
  readonly unit?: string;
  readonly attributes: TelemetryAttributes;
}

export interface TelemetryLog {
  readonly kind: 'log';
  readonly epochMs: number;
  readonly level: TelemetryLogLevel;
  readonly body: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly attributes?: TelemetryAttributes;
}

export type TelemetryRecord = TelemetrySpan | TelemetryMetric | TelemetryLog;

export interface TelemetryPort {
  readonly contract: typeof TELEMETRY_CONTRACT;
  emit(records: readonly TelemetryRecord[]): void;
  flush?(): Promise<void>;
  shutdown?(): Promise<void>;
}

export type TelemetryValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly reason: string };

export interface TelemetryTagValidation {
  readonly ok: true;
  readonly tags: TelemetryAttributes;
}

export interface TelemetryTagRejection {
  readonly ok: false;
  readonly code: typeof TELEMETRY_ERRORS.TAG;
  readonly reason: string;
}

export interface TelemetryRedaction {
  readonly attributes: TelemetryAttributes;
  readonly redacted: number;
}

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
const CREDENTIAL_SHAPED = /(?:sk-[A-Za-z0-9_-]{12,}|github_pat_[A-Za-z0-9_]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{12,}|Bearer\s+\S{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,})/;
const ATTRIBUTE_KEY = /^[a-z][a-z0-9_.]{0,63}$/;
const TAG_KEY = /^[a-z][a-z0-9_]{0,31}$/;
const SPAN_NAME = /^(?:operon|gen_ai)\.[a-z0-9][a-z0-9_.]*$/;
const HEX32 = /^[0-9a-f]{32}$/;
const HEX16 = /^[0-9a-f]{16}$/;
const ERROR_CODE = /^E_[A-Z0-9_]+$/;
const ZERO_TRACE = '00000000000000000000000000000000';
const ZERO_SPAN = '0000000000000000';

function telemetryTraceId(value: unknown): boolean {
  return typeof value === 'string' && HEX32.test(value) && value !== ZERO_TRACE;
}

function telemetrySpanId(value: unknown): boolean {
  return typeof value === 'string' && HEX16.test(value) && value !== ZERO_SPAN;
}

function telemetryScalarProblem(value: unknown): string | null {
  if (typeof value === 'string') {
    if (value.length === 0) return 'empty';
    if (value.length > TELEMETRY_LIMITS.maxAttributeValueLength) return 'too-long';
    if (CONTROL_CHARACTER.test(value)) return 'control-character';
    if (CREDENTIAL_SHAPED.test(value)) return 'credential-shaped';
    return null;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? null : 'non-finite';
  if (typeof value === 'boolean') return null;
  return 'not-scalar';
}

export type TelemetryAttributeValidation =
  | { readonly ok: true; readonly attributes: TelemetryAttributes }
  | { readonly ok: false; readonly code: string; readonly reason: string };

/** Validate a plain attribute bag for spans, logs, hooks and learning ports. */
export function validateTelemetryAttributes(value: unknown): TelemetryAttributeValidation {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, code: TELEMETRY_ERRORS.ATTRIBUTE, reason: 'not-object' };
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length > TELEMETRY_LIMITS.maxAttributes) {
    return { ok: false, code: TELEMETRY_ERRORS.ATTRIBUTE, reason: 'too-many' };
  }
  const attributes: Record<string, TelemetryScalar> = {};
  for (const key of keys) {
    if (!ATTRIBUTE_KEY.test(key)) {
      return { ok: false, code: TELEMETRY_ERRORS.ATTRIBUTE, reason: `bad-key:${key}` };
    }
    const problem = telemetryScalarProblem(record[key]);
    if (problem !== null) {
      return { ok: false, code: TELEMETRY_ERRORS.ATTRIBUTE, reason: `${problem}:${key}` };
    }
    attributes[key] = record[key] as TelemetryScalar;
  }
  return { ok: true, attributes: Object.freeze(attributes) };
}

/** Validate host static tags: string values only, bounded, never credential shaped. */
export function validateTelemetryTags(value: unknown): TelemetryTagValidation | TelemetryTagRejection {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, code: TELEMETRY_ERRORS.TAG, reason: 'not-object' };
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length > TELEMETRY_LIMITS.maxTags) {
    return { ok: false, code: TELEMETRY_ERRORS.TAG, reason: 'too-many' };
  }
  const tags: Record<string, string> = {};
  for (const key of keys) {
    if (!TAG_KEY.test(key)) {
      return { ok: false, code: TELEMETRY_ERRORS.TAG, reason: `bad-key:${key}` };
    }
    const tag = record[key];
    if (typeof tag !== 'string') {
      return { ok: false, code: TELEMETRY_ERRORS.TAG, reason: `not-string:${key}` };
    }
    if (tag.length === 0 || tag.length > TELEMETRY_LIMITS.maxTagValueLength) {
      return { ok: false, code: TELEMETRY_ERRORS.TAG, reason: `length:${key}` };
    }
    if (CONTROL_CHARACTER.test(tag)) {
      return { ok: false, code: TELEMETRY_ERRORS.TAG, reason: `control-character:${key}` };
    }
    if (CREDENTIAL_SHAPED.test(tag)) {
      return { ok: false, code: TELEMETRY_ERRORS.TAG, reason: `credential-shaped:${key}` };
    }
    tags[key] = tag;
  }
  return { ok: true, tags: Object.freeze(tags) };
}

const REDACTED_VALUE = '<redacted>';
const CREDENTIAL_KEY = /^(?:authorization|cookie|credentials?|password|passwd|secret|token|api[-_]?key|x-api-key|x-auth-token|.*[_-](?:secret|token|password|api_key|apikey))$/i;

/**
 * Total, deterministic redaction: credential-shaped keys and values are
 * replaced, control characters are stripped and long values are truncated.
 * `redacted` counts the entries that changed so the caller can emit
 * `operon.telemetry.dropped{reason="redacted"}` without touching the record.
 */
export function redactTelemetryAttributes(value: unknown): TelemetryRedaction {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { attributes: Object.freeze({}), redacted: 0 };
  }
  const record = value as Record<string, unknown>;
  const attributes: Record<string, TelemetryScalar> = {};
  let redacted = 0;
  for (const [key, entry] of Object.entries(record)) {
    if (CREDENTIAL_KEY.test(key)) {
      attributes[key] = REDACTED_VALUE;
      redacted += 1;
      continue;
    }
    if (typeof entry === 'string') {
      let next = entry.replace(new RegExp(CONTROL_CHARACTER.source, 'g'), '');
      if (CREDENTIAL_SHAPED.test(next)) next = REDACTED_VALUE;
      if (next.length > TELEMETRY_LIMITS.maxAttributeValueLength) next = next.slice(0, TELEMETRY_LIMITS.maxAttributeValueLength);
      if (next !== entry) redacted += 1;
      attributes[key] = next;
      continue;
    }
    if (typeof entry === 'number') {
      attributes[key] = Number.isFinite(entry) ? entry : 0;
      if (!Number.isFinite(entry)) redacted += 1;
      continue;
    }
    if (typeof entry === 'boolean') {
      attributes[key] = entry;
      continue;
    }
    attributes[key] = REDACTED_VALUE;
    redacted += 1;
  }
  return { attributes: Object.freeze(attributes), redacted };
}

function metricAttributeProblem(key: string, value: TelemetryScalar, spec: TelemetryInstrument): string | null {
  const allowed = spec.attributes.includes(key)
    || (key.startsWith('operon.host.') && TAG_KEY.test(key.slice('operon.host.'.length)))
    || (key.startsWith('operon.scope.')
      && (TELEMETRY_SCOPE_KEYS as readonly string[]).includes(key.slice('operon.scope.'.length)));
  if (!allowed) {
    if ((TELEMETRY_FORBIDDEN_METRIC_KEYS as readonly string[]).includes(key)) return `high-cardinality:${key}`;
    return `unregistered:${key}`;
  }
  const allowedValues = spec.values?.[key];
  if (allowedValues !== undefined) {
    if (typeof value !== 'string' || !allowedValues.includes(value)) return `invalid-value:${key}`;
  }
  return null;
}

function metricProblem(record: Record<string, unknown>): string | null {
  const name = record.name;
  if (typeof name !== 'string' || !(name in TELEMETRY_INSTRUMENTS)) return 'metric-name';
  const spec = TELEMETRY_INSTRUMENTS[name] as TelemetryInstrument;
  if (record.type !== spec.type) return 'metric-type';
  if (record.unit !== undefined && record.unit !== spec.unit) return 'metric-unit';
  if (typeof record.value !== 'number' || !Number.isFinite(record.value) || record.value < 0) return 'metric-value';
  if (record.attributes === null || typeof record.attributes !== 'object' || Array.isArray(record.attributes)) {
    return 'metric-attributes';
  }
  const attributes = record.attributes as Record<string, unknown>;
  for (const key of spec.attributes) {
    if (!(key in attributes)) return `missing-attribute:${key}`;
  }
  for (const [key, value] of Object.entries(attributes)) {
    const scalarProblem = telemetryScalarProblem(value);
    if (scalarProblem !== null) return `${scalarProblem}:${key}`;
    const dimProblem = metricAttributeProblem(key, value as TelemetryScalar, spec);
    if (dimProblem !== null) return dimProblem;
  }
  return null;
}

function spanProblem(record: Record<string, unknown>): string | null {
  if (!(TELEMETRY_SPAN_KINDS as readonly unknown[]).includes(record.spanKind)) return 'span-kind';
  if (typeof record.name !== 'string' || !SPAN_NAME.test(record.name)) return 'span-name';
  if (!telemetryTraceId(record.traceId)) return 'trace-id';
  if (!telemetrySpanId(record.spanId)) return 'span-id';
  if (record.parentSpanId !== null && !telemetrySpanId(record.parentSpanId)) return 'parent-span-id';
  if (!Number.isSafeInteger(record.startEpochMs) || (record.startEpochMs as number) < 0) return 'start-epoch';
  if (typeof record.durationMs !== 'number' || !Number.isFinite(record.durationMs) || record.durationMs < 0) return 'duration';
  if (record.traceStartEpochMs !== undefined
    && (!Number.isSafeInteger(record.traceStartEpochMs) || (record.traceStartEpochMs as number) < 0)) {
    return 'trace-start-epoch';
  }
  if (record.status !== 'ok' && record.status !== 'error') return 'status';
  if (record.status === 'error' && (typeof record.errorCode !== 'string' || !ERROR_CODE.test(record.errorCode))) {
    return 'error-code';
  }
  if (record.status === 'ok' && record.errorCode !== undefined) return 'unexpected-error-code';
  if (record.attributes !== undefined) {
    const checked = validateTelemetryAttributes(record.attributes);
    if (!checked.ok) return `attributes:${checked.reason}`;
  }
  return null;
}

function logProblem(record: Record<string, unknown>): string | null {
  if (!Number.isSafeInteger(record.epochMs) || (record.epochMs as number) < 0) return 'log-epoch';
  if (!(TELEMETRY_LOG_LEVELS as readonly unknown[]).includes(record.level)) return 'log-level';
  if (typeof record.body !== 'string' || record.body.length === 0) return 'log-body';
  if (record.body.length > TELEMETRY_LIMITS.maxLogBodyLength) return 'log-body-too-long';
  if (CONTROL_CHARACTER.test(record.body)) return 'log-body-control';
  if (record.traceId !== undefined && !telemetryTraceId(record.traceId)) return 'trace-id';
  if (record.spanId !== undefined) {
    if (record.traceId === undefined) return 'span-without-trace';
    if (!telemetrySpanId(record.spanId)) return 'span-id';
  }
  if (record.attributes !== undefined) {
    const checked = validateTelemetryAttributes(record.attributes);
    if (!checked.ok) return `attributes:${checked.reason}`;
  }
  return null;
}

/** Validate one internal record against the closed contract. Never throws. */
export function validateTelemetryRecord(value: unknown): TelemetryValidation {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, code: TELEMETRY_ERRORS.RECORD, reason: 'not-object' };
  }
  const record = value as Record<string, unknown>;
  if (record.kind === 'span') {
    const problem = spanProblem(record);
    return problem === null
      ? { ok: true }
      : { ok: false, code: TELEMETRY_ERRORS.RECORD, reason: problem };
  }
  if (record.kind === 'metric') {
    const problem = metricProblem(record);
    return problem === null
      ? { ok: true }
      : { ok: false, code: TELEMETRY_ERRORS.METRIC, reason: problem };
  }
  if (record.kind === 'log') {
    const problem = logProblem(record);
    return problem === null
      ? { ok: true }
      : { ok: false, code: TELEMETRY_ERRORS.RECORD, reason: problem };
  }
  return { ok: false, code: TELEMETRY_ERRORS.RECORD, reason: 'unknown-kind' };
}

// ── Pipeline hooks: observer and interceptor callbacks (operon.pipeline.hooks/1) ──

export const PIPELINE_HOOKS_CONTRACT = 'operon.pipeline.hooks/1' as const;
export const PIPELINE_HOOK_MODES = Object.freeze(['observer', 'interceptor'] as const);
export type PipelineHookMode = (typeof PIPELINE_HOOK_MODES)[number];

export const PIPELINE_NODES = Object.freeze([
  'agent.run.before', 'agent.run.after',
  'agent.step.before', 'agent.step.after',
  'agent.tool.before', 'agent.tool.after',
  'agent.llm.before', 'agent.llm.after',
  'agent.gate.before', 'agent.gate.after',
  'sandbox.run.before', 'sandbox.run.after',
  'memory.recall.before', 'memory.recall.after',
  'memory.propose.before', 'memory.propose.after',
  'learning.recall.before', 'learning.recall.after',
  'learning.record.before', 'learning.record.after',
  'learning.feedback.before', 'learning.feedback.after',
  'skill.refine.before', 'skill.refine.after',
  'skill.evolution.before', 'skill.evolution.after',
  'skill.review.before', 'skill.review.after',
  'workflow.node.before', 'workflow.node.after',
  'workflow.commit.before', 'workflow.commit.after',
  'verdict.parsed',
] as const);
export type PipelineNode = (typeof PIPELINE_NODES)[number];

export const VETO_PIPELINE_NODES = Object.freeze([
  'agent.tool.before', 'agent.llm.before', 'sandbox.run.before', 'memory.propose.before',
  'learning.feedback.before', 'workflow.node.before', 'skill.evolution.before', 'skill.review.before',
] as const);
export type VetoPipelineNode = (typeof VETO_PIPELINE_NODES)[number];

export const PIPELINE_HOOK_ERRORS = Object.freeze({
  HOOK_THREW: 'E_HOOK_THREW',
  HOOK_INPUT: 'E_HOOK_INPUT',
  HOOK_DENIED: 'E_HOOK_DENIED',
} as const);

export interface PipelineHookEvent {
  readonly node: PipelineNode;
  readonly atEpochMs: number;
  readonly runId?: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly attributes: TelemetryAttributes;
}

export interface PipelineAllow {
  readonly allow: true;
}

export interface PipelineRefuse {
  readonly allow: false;
  readonly code: string;
  readonly reason?: string;
}

export type PipelineVerdict = PipelineAllow | PipelineRefuse;
export type PipelineObserver = (event: PipelineHookEvent) => void;
export type PipelineInterceptor = (event: PipelineHookEvent) => PipelineVerdict | undefined;

export type PipelineVerdictValidation =
  | { readonly ok: true; readonly verdict: PipelineVerdict }
  | { readonly ok: false; readonly code: typeof PIPELINE_HOOK_ERRORS.HOOK_INPUT; readonly reason: string };

export function isPipelineNode(value: unknown): value is PipelineNode {
  return typeof value === 'string' && (PIPELINE_NODES as readonly string[]).includes(value);
}

export function isVetoPipelineNode(value: unknown): value is VetoPipelineNode {
  return typeof value === 'string' && (VETO_PIPELINE_NODES as readonly string[]).includes(value);
}

/** Validate the event handed to a hook (payload is a redacted attribute bag). */
export function validatePipelineHookEvent(value: unknown): TelemetryValidation {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, code: PIPELINE_HOOK_ERRORS.HOOK_INPUT, reason: 'not-object' };
  }
  const event = value as Record<string, unknown>;
  if (!isPipelineNode(event.node)) return { ok: false, code: PIPELINE_HOOK_ERRORS.HOOK_INPUT, reason: 'node' };
  if (!Number.isSafeInteger(event.atEpochMs) || (event.atEpochMs as number) < 0) {
    return { ok: false, code: PIPELINE_HOOK_ERRORS.HOOK_INPUT, reason: 'at-epoch' };
  }
  if (event.runId !== undefined) {
    if (typeof event.runId !== 'string' || event.runId.length === 0 || event.runId.length > 128
      || CONTROL_CHARACTER.test(event.runId)) {
      return { ok: false, code: PIPELINE_HOOK_ERRORS.HOOK_INPUT, reason: 'run-id' };
    }
  }
  if (event.traceId !== undefined && !telemetryTraceId(event.traceId)) {
    return { ok: false, code: PIPELINE_HOOK_ERRORS.HOOK_INPUT, reason: 'trace-id' };
  }
  if (event.spanId !== undefined && !telemetrySpanId(event.spanId)) {
    return { ok: false, code: PIPELINE_HOOK_ERRORS.HOOK_INPUT, reason: 'span-id' };
  }
  const attributes = validateTelemetryAttributes(event.attributes);
  if (!attributes.ok) return { ok: false, code: PIPELINE_HOOK_ERRORS.HOOK_INPUT, reason: `attributes:${attributes.reason}` };
  return { ok: true };
}

/** `undefined` means allow: an interceptor only refuses by returning a verdict. */
export function validatePipelineVerdict(value: unknown): PipelineVerdictValidation {
  if (value === undefined) return { ok: true, verdict: Object.freeze({ allow: true }) };
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, code: PIPELINE_HOOK_ERRORS.HOOK_INPUT, reason: 'not-object' };
  }
  const verdict = value as Record<string, unknown>;
  if (verdict.allow === true) return { ok: true, verdict: Object.freeze({ allow: true }) };
  if (verdict.allow !== false) return { ok: false, code: PIPELINE_HOOK_ERRORS.HOOK_INPUT, reason: 'allow' };
  if (typeof verdict.code !== 'string' || !ERROR_CODE.test(verdict.code)) {
    return { ok: false, code: PIPELINE_HOOK_ERRORS.HOOK_INPUT, reason: 'code' };
  }
  if (verdict.reason !== undefined) {
    if (typeof verdict.reason !== 'string' || verdict.reason.length > TELEMETRY_LIMITS.maxReasonLength
      || CONTROL_CHARACTER.test(verdict.reason)) {
      return { ok: false, code: PIPELINE_HOOK_ERRORS.HOOK_INPUT, reason: 'reason' };
    }
  }
  const refusal: PipelineRefuse = verdict.reason === undefined
    ? Object.freeze({ allow: false, code: verdict.code })
    : Object.freeze({ allow: false, code: verdict.code, reason: verdict.reason });
  return { ok: true, verdict: refusal };
}

// ── Learning port: feedback, recall and optional distillation (operon.learning.port/1) ──

export const LEARNING_PORT_CONTRACT = 'operon.learning.port/1' as const;
export const LEARNING_FEEDBACK_KINDS = Object.freeze(['rating', 'edit', 'outcome', 'clarify', 'abstain', 'preference'] as const);
export type LearningFeedbackKind = (typeof LEARNING_FEEDBACK_KINDS)[number];
export const LEARNING_OPERATIONS = Object.freeze(['recall', 'record', 'distill'] as const);
export type LearningOperation = (typeof LEARNING_OPERATIONS)[number];

export const LEARNING_LIMITS = Object.freeze({
  recallLimitDefault: 5,
  recallLimitMax: 20,
  queryMaxChars: 2000,
  textMaxChars: 4000,
  taskIdMaxChars: 128,
  examplesMax: 16,
  valueMin: -1000,
  valueMax: 1000,
} as const);

export const LEARNING_ERRORS = Object.freeze({
  QUERY: 'E_LEARNING_QUERY',
  RECORD: 'E_LEARNING_RECORD',
  DISTILL: 'E_LEARNING_DISTILL',
} as const);

export interface LearningRecallQuery {
  readonly query: string;
  readonly taskId?: string;
  readonly limit?: number;
  readonly attributes?: TelemetryAttributes;
}

export interface LearningRecallItem {
  readonly id: string;
  readonly text: string;
  readonly score?: number;
  readonly kind?: string;
}

export interface LearningRecordInput {
  readonly kind: LearningFeedbackKind;
  readonly taskId: string;
  readonly text?: string;
  readonly value?: number;
  readonly attributes?: TelemetryAttributes;
}

export interface LearningDistillInput {
  readonly taskId: string;
  readonly examples?: readonly string[];
  readonly attributes?: TelemetryAttributes;
}

export interface LearningPort {
  readonly contract: typeof LEARNING_PORT_CONTRACT;
  recall(query: LearningRecallQuery): Promise<readonly LearningRecallItem[]> | readonly LearningRecallItem[];
  record(input: LearningRecordInput): Promise<void> | void;
  distill?(input: LearningDistillInput): Promise<unknown> | unknown;
}

export type LearningNormalization<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly reason: string };

function learningTextProblem(value: unknown, maxChars: number): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) return 'empty';
  if (value.length > maxChars) return 'too-long';
  if (CONTROL_CHARACTER.test(value)) return 'control-character';
  return null;
}

function learningTaskIdProblem(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) return 'empty';
  if (value.length > LEARNING_LIMITS.taskIdMaxChars) return 'too-long';
  if (CONTROL_CHARACTER.test(value)) return 'control-character';
  return null;
}

export function normalizeLearningRecallQuery(value: unknown): LearningNormalization<LearningRecallQuery> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, code: LEARNING_ERRORS.QUERY, reason: 'not-object' };
  }
  const record = value as Record<string, unknown>;
  const textProblem = learningTextProblem(record.query, LEARNING_LIMITS.queryMaxChars);
  if (textProblem !== null) return { ok: false, code: LEARNING_ERRORS.QUERY, reason: `query:${textProblem}` };
  const query: Record<string, unknown> = { query: record.query };
  if (record.taskId !== undefined) {
    const taskProblem = learningTaskIdProblem(record.taskId);
    if (taskProblem !== null) return { ok: false, code: LEARNING_ERRORS.QUERY, reason: `taskId:${taskProblem}` };
    query.taskId = record.taskId;
  }
  if (record.limit !== undefined) {
    if (!Number.isSafeInteger(record.limit) || (record.limit as number) < 1
      || (record.limit as number) > LEARNING_LIMITS.recallLimitMax) {
      return { ok: false, code: LEARNING_ERRORS.QUERY, reason: 'limit' };
    }
    query.limit = record.limit;
  } else {
    query.limit = LEARNING_LIMITS.recallLimitDefault;
  }
  if (record.attributes !== undefined) {
    const attributes = validateTelemetryAttributes(record.attributes);
    if (!attributes.ok) return { ok: false, code: LEARNING_ERRORS.QUERY, reason: `attributes:${attributes.reason}` };
    query.attributes = attributes.attributes;
  }
  return { ok: true, value: Object.freeze(query) as unknown as LearningRecallQuery };
}

export function normalizeLearningRecordInput(value: unknown): LearningNormalization<LearningRecordInput> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, code: LEARNING_ERRORS.RECORD, reason: 'not-object' };
  }
  const record = value as Record<string, unknown>;
  if (!(LEARNING_FEEDBACK_KINDS as readonly unknown[]).includes(record.kind)) {
    return { ok: false, code: LEARNING_ERRORS.RECORD, reason: 'kind' };
  }
  const taskProblem = learningTaskIdProblem(record.taskId);
  if (taskProblem !== null) return { ok: false, code: LEARNING_ERRORS.RECORD, reason: `taskId:${taskProblem}` };
  const input: Record<string, unknown> = { kind: record.kind, taskId: record.taskId };
  if (record.text !== undefined) {
    const textProblem = learningTextProblem(record.text, LEARNING_LIMITS.textMaxChars);
    if (textProblem !== null) return { ok: false, code: LEARNING_ERRORS.RECORD, reason: `text:${textProblem}` };
    input.text = record.text;
  }
  if (record.value !== undefined) {
    if (typeof record.value !== 'number' || !Number.isFinite(record.value)
      || record.value < LEARNING_LIMITS.valueMin || record.value > LEARNING_LIMITS.valueMax) {
      return { ok: false, code: LEARNING_ERRORS.RECORD, reason: 'value' };
    }
    input.value = record.value;
  }
  if (record.attributes !== undefined) {
    const attributes = validateTelemetryAttributes(record.attributes);
    if (!attributes.ok) return { ok: false, code: LEARNING_ERRORS.RECORD, reason: `attributes:${attributes.reason}` };
    input.attributes = attributes.attributes;
  }
  return { ok: true, value: Object.freeze(input) as unknown as LearningRecordInput };
}

export function normalizeLearningDistillInput(value: unknown): LearningNormalization<LearningDistillInput> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, code: LEARNING_ERRORS.DISTILL, reason: 'not-object' };
  }
  const record = value as Record<string, unknown>;
  const taskProblem = learningTaskIdProblem(record.taskId);
  if (taskProblem !== null) return { ok: false, code: LEARNING_ERRORS.DISTILL, reason: `taskId:${taskProblem}` };
  const input: Record<string, unknown> = { taskId: record.taskId };
  if (record.examples !== undefined) {
    if (!Array.isArray(record.examples) || record.examples.length > LEARNING_LIMITS.examplesMax) {
      return { ok: false, code: LEARNING_ERRORS.DISTILL, reason: 'examples' };
    }
    const examples: string[] = [];
    for (const example of record.examples) {
      const exampleProblem = learningTextProblem(example, LEARNING_LIMITS.textMaxChars);
      if (exampleProblem !== null) return { ok: false, code: LEARNING_ERRORS.DISTILL, reason: `example:${exampleProblem}` };
      examples.push(example as string);
    }
    input.examples = Object.freeze(examples);
  }
  if (record.attributes !== undefined) {
    const attributes = validateTelemetryAttributes(record.attributes);
    if (!attributes.ok) return { ok: false, code: LEARNING_ERRORS.DISTILL, reason: `attributes:${attributes.reason}` };
    input.attributes = attributes.attributes;
  }
  return { ok: true, value: Object.freeze(input) as unknown as LearningDistillInput };
}

// ── HTTP CORS contract ───────────────────────────────────────────────────

// The cross-origin read policy shared by the HTTP adapters.
//
// The policy is opt-in and fail-closed: with no policy the adapters emit no
// CORS header at all, so a deployment that forgets to name its page origin
// leaves the browser to block the response instead of silently opening the
// listener to every origin. A configured policy is a closed allowlist of
// exact origins: `*`, credentials, paths, queries and fragments are refused,
// and the list is bounded and duplicate-free.
//
// One decision answers a request before any route runs:
//   none      the request proceeds without CORS headers (policy disabled, or
//             the caller named an origin that is not on the list)
//   cors      the request proceeds and its response may name the exact origin
//   preflight an OPTIONS preflight for an allowed origin and a permitted
//             method and header set is answered 204 with no body
//   refuse    a preflight from an unlisted origin, or a preflight that asks
//             for a method or header outside the contract, is answered 403
//
// A simple request from an unlisted origin proceeds without headers rather
// than being refused: a browser also sends `Origin` on a same-origin POST, and
// the adapter cannot tell that caller apart from a cross-origin one. The
// browser enforces the read; identity is the session's job.

export const CORS_CONTRACT = 'operon.http.cors/1' as const;

export const CORS_ERRORS = Object.freeze({
  CONFIG: 'E_HTTP_CORS_CONFIG',
  ORIGIN: 'E_HTTP_CORS_ORIGIN',
  PREFLIGHT: 'E_HTTP_CORS_PREFLIGHT',
} as const);

export const CORS_DEFAULTS = Object.freeze({
  allowMethods: Object.freeze(['GET', 'POST'] as const),
  allowHeaders: Object.freeze(['content-type', 'x-operon-session'] as const),
  maxAgeSeconds: 600,
  maxOrigins: 64,
});

export interface CorsPolicy {
  readonly origins: readonly string[];
}

export interface CorsRequest {
  readonly method: string;
  readonly origin?: string | undefined;
  readonly requestMethod?: string | undefined;
  readonly requestHeaders?: string | undefined;
}

export type CorsHeaders = Readonly<Record<string, string>>;

export type CorsDecision =
  | { readonly kind: 'none' }
  | { readonly kind: 'cors'; readonly headers: CorsHeaders }
  | { readonly kind: 'preflight'; readonly status: 204; readonly headers: CorsHeaders }
  | {
    readonly kind: 'refuse';
    readonly status: 403;
    readonly code: string;
    readonly message: string;
    readonly headers: CorsHeaders;
  };

const ORIGIN_PATTERN = /^https?:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*)(?::(\d{1,5}))?$/;
const MAX_ORIGIN_LENGTH = 256;

const NONE: CorsDecision = Object.freeze({ kind: 'none' });
const VARY_ORIGIN: CorsHeaders = Object.freeze({ vary: 'Origin' });

const configError = (message: string): Error & { code: string } => Object.assign(new Error(message), {
  code: CORS_ERRORS.CONFIG,
});

function originProblem(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return 'an origin must be a non-empty string';
  if (value === '*') return 'an origin cannot be a wildcard';
  if (value.length > MAX_ORIGIN_LENGTH) return 'an origin is longer than 256 characters';
  const match = ORIGIN_PATTERN.exec(value);
  if (match === null) return `origin ${JSON.stringify(value)} is not scheme://host[:port]`;
  const port = match[2];
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) {
    return `origin ${value} has a port outside [1, 65535]`;
  }
  return null;
}

/**
 * Validate one CORS policy. `null` and `undefined` mean "no policy" and keep
 * the adapters fail-closed; anything else must be `{ origins }` with one to
 * 64 distinct exact origins.
 */
export function normalizeCorsPolicy(value: unknown): CorsPolicy | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw configError('cors must be an object with an origins array, or null');
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'origins') throw configError(`cors has an unknown key ${JSON.stringify(key)}`);
  }
  const origins = record.origins;
  if (!Array.isArray(origins) || origins.length === 0) {
    throw configError('cors.origins must be a non-empty array of origins');
  }
  if (origins.length > CORS_DEFAULTS.maxOrigins) {
    throw configError(`cors.origins holds more than ${CORS_DEFAULTS.maxOrigins} origins`);
  }
  const seen = new Set<string>();
  const list: string[] = [];
  for (const origin of origins) {
    const problem = originProblem(origin);
    if (problem !== null) throw configError(problem);
    const text = origin as string;
    if (seen.has(text)) throw configError(`cors.origins repeats ${text}`);
    seen.add(text);
    list.push(text);
  }
  return Object.freeze({ origins: Object.freeze(list) });
}

function refuse(code: string, message: string): CorsDecision {
  return Object.freeze({ kind: 'refuse', status: 403, code, message, headers: VARY_ORIGIN });
}

/** Decide what a request may ask of a policy before any route runs. */
export function corsDecision(policy: CorsPolicy | null, request: CorsRequest): CorsDecision {
  if (policy === null) return NONE;
  const origin = typeof request.origin === 'string' ? request.origin.trim() : '';
  const askedMethod = typeof request.requestMethod === 'string' ? request.requestMethod.trim() : '';
  const preflight = request.method.toUpperCase() === 'OPTIONS' && askedMethod.length > 0;
  if (origin.length === 0) {
    return preflight ? refuse(CORS_ERRORS.ORIGIN, 'a preflight needs an Origin header') : NONE;
  }
  if (!policy.origins.includes(origin)) {
    return preflight ? refuse(CORS_ERRORS.ORIGIN, `origin ${origin} is not in the allowlist`) : NONE;
  }
  if (!preflight) {
    return Object.freeze({
      kind: 'cors',
      headers: Object.freeze({ 'access-control-allow-origin': origin, vary: 'Origin' }),
    });
  }
  const method = askedMethod.toUpperCase();
  if (!(CORS_DEFAULTS.allowMethods as readonly string[]).includes(method)) {
    return refuse(CORS_ERRORS.PREFLIGHT, `method ${method} is not allowed cross-origin`);
  }
  const allowed = new Set<string>(CORS_DEFAULTS.allowHeaders);
  const requested = (request.requestHeaders ?? '')
    .split(',')
    .map((header) => header.trim().toLowerCase())
    .filter((header) => header.length > 0);
  for (const header of requested) {
    if (!allowed.has(header)) {
      return refuse(CORS_ERRORS.PREFLIGHT, `header ${header} is not allowed cross-origin`);
    }
  }
  return Object.freeze({
    kind: 'preflight',
    status: 204,
    headers: Object.freeze({
      'access-control-allow-origin': origin,
      'access-control-allow-methods': CORS_DEFAULTS.allowMethods.join(', '),
      'access-control-allow-headers': CORS_DEFAULTS.allowHeaders.join(', '),
      'access-control-max-age': String(CORS_DEFAULTS.maxAgeSeconds),
      vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
    }),
  });
}

// ── Package plane: package declarations, policy and lock files ───────────
//
// Contract `operon.package.plan/1`. Pure detection over a skill's
// `scripts/` listing: which package manager a skill declares, whether the
// declaration is locked, and the closed failure vocabulary. Nothing here
// reads the filesystem, spawns a process or resolves a version online.

export const PACKAGE_PLAN_CONTRACT = 'operon.package.plan/1';
export const ENV_MANIFEST_SCHEMA = 'operon.env.manifest/1';

export const PACKAGE_ADAPTERS = Object.freeze([
  'npm', 'pnpm', 'yarn', 'bun', 'pip', 'uv', 'poetry', 'pipenv', 'pdm', 'pipx', 'conda', 'mamba',
] as const);
export type PackageAdapterId = (typeof PACKAGE_ADAPTERS)[number];

// `mamba` and `conda` share one declaration family (`conda`), so the closed
// source set is the adapter set minus the alternative conda CLI.
export const PACKAGE_SOURCES = Object.freeze([
  'npm', 'pnpm', 'yarn', 'bun', 'pip', 'uv', 'poetry', 'pipenv', 'pdm', 'pipx', 'conda',
] as const);
export type PackageSource = (typeof PACKAGE_SOURCES)[number];

export const PACKAGE_ECOSYSTEMS = Object.freeze(['node', 'python', 'conda'] as const);
export type PackageEcosystem = (typeof PACKAGE_ECOSYSTEMS)[number];

export const PACKAGE_ERRORS = Object.freeze({
  PLANE_INVALID: 'E_NODE_PACKAGE_PLANE_INVALID',
  RESOLVE: 'E_NODE_PACKAGE_RESOLVE',
  LOCK_MISSING: 'E_NODE_PACKAGE_LOCK_MISSING',
  LOCK_CONFLICT: 'E_NODE_PACKAGE_LOCK_CONFLICT',
  LOCK_DRIFT: 'E_NODE_PACKAGE_LOCK_DRIFT',
  UNPINNED: 'E_NODE_PACKAGE_UNPINNED',
  PNP_UNSUPPORTED: 'E_NODE_PACKAGE_PNP_UNSUPPORTED',
  CHANNEL_DENIED: 'E_NODE_PACKAGE_CHANNEL_DENIED',
  CONDA_PIP_SECTION: 'E_NODE_PACKAGE_CONDA_PIP_SECTION',
  MULTIPLE_PYTHON_ENVS: 'E_NODE_PACKAGE_MULTIPLE_PYTHON_ENVS',
  EDITABLE_DENIED: 'E_NODE_PACKAGE_EDITABLE_DENIED',
  MANAGER_MISSING: 'E_NODE_PACKAGE_MANAGER_MISSING',
} as const);

export const ENV_ERRORS = Object.freeze({
  LAYOUT: 'E_NODE_ENV_LAYOUT',
  TAMPERED: 'E_NODE_ENV_TAMPERED',
  SIZE: 'E_NODE_ENV_SIZE',
  BUSY: 'E_NODE_ENV_BUSY',
  MISSING: 'E_NODE_ENV_MISSING',
} as const);

export const PACKAGE_POLICY_MODES = Object.freeze(['strict', 'compat'] as const);
export type PackagePolicyMode = (typeof PACKAGE_POLICY_MODES)[number];
export const PACKAGE_REQUIRE_HASHES = Object.freeze(['always', 'when-locked', 'never'] as const);
export type PackageRequireHashes = (typeof PACKAGE_REQUIRE_HASHES)[number];
export const PACKAGE_CONDA_BACKENDS = Object.freeze(['auto', 'micromamba', 'mamba', 'conda'] as const);
export type PackageCondaBackend = (typeof PACKAGE_CONDA_BACKENDS)[number];

export interface PackageCondaPolicy {
  readonly backend: PackageCondaBackend;
  readonly channels: readonly string[];
}

export interface PackageNodePolicy {
  readonly allowPnp: boolean;
}

export interface PackagePolicy {
  readonly mode: PackagePolicyMode;
  readonly offline: boolean;
  readonly requireLock: boolean;
  readonly allowScripts: boolean;
  readonly allowSdist: boolean;
  readonly requireHashes: PackageRequireHashes;
  readonly allowGitDependencies: boolean;
  readonly conda: PackageCondaPolicy;
  readonly node: PackageNodePolicy;
  readonly wheelhouse: string | null;
  readonly timeoutMs: number;
}

export const PACKAGE_POLICY_DEFAULTS = Object.freeze({
  mode: 'strict' as const,
  offline: false,
  requireLock: true,
  allowScripts: false,
  allowSdist: false,
  requireHashes: 'when-locked' as const,
  allowGitDependencies: false,
  conda: Object.freeze({ backend: 'auto' as const, channels: Object.freeze(['conda-forge'] as const) }),
  node: Object.freeze({ allowPnp: false }),
  wheelhouse: null,
  timeoutMs: 600_000,
});

const packagePolicyError = (message: string): Error & { code: string } => Object.assign(new Error(message), {
  code: PACKAGE_ERRORS.PLANE_INVALID,
});

const PACKAGE_POLICY_KEYS = new Set([
  'mode', 'offline', 'requireLock', 'allowScripts', 'allowSdist', 'requireHashes',
  'allowGitDependencies', 'conda', 'node', 'wheelhouse', 'timeoutMs',
]);
const PACKAGE_CHANNEL_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * Normalize a package policy. Unknown keys, wrong types and out-of-range
 * values are refused with the contract's invalid-configuration error; every
 * relaxation is part of the normalized object so it folds into the env key.
 */
export function normalizePackagePolicy(value: unknown = {}): PackagePolicy {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw packagePolicyError('package policy must be an object');
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!PACKAGE_POLICY_KEYS.has(key)) throw packagePolicyError(`package policy has an unknown key ${JSON.stringify(key)}`);
  }
  const bool = (key: string, fallback: boolean): boolean => {
    const raw = record[key];
    if (raw === undefined) return fallback;
    if (typeof raw !== 'boolean') throw packagePolicyError(`package policy ${key} must be a boolean`);
    return raw;
  };
  const mode = record.mode ?? PACKAGE_POLICY_DEFAULTS.mode;
  if (typeof mode !== 'string' || !(PACKAGE_POLICY_MODES as readonly string[]).includes(mode)) {
    throw packagePolicyError('package policy mode must be strict or compat');
  }
  const requireHashes = record.requireHashes ?? PACKAGE_POLICY_DEFAULTS.requireHashes;
  if (typeof requireHashes !== 'string' || !(PACKAGE_REQUIRE_HASHES as readonly string[]).includes(requireHashes)) {
    throw packagePolicyError('package policy requireHashes must be always, when-locked or never');
  }
  let conda: PackageCondaPolicy = PACKAGE_POLICY_DEFAULTS.conda;
  if (record.conda !== undefined) {
    const raw = record.conda;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw packagePolicyError('package policy conda must be an object');
    }
    const condaRecord = raw as Record<string, unknown>;
    for (const key of Object.keys(condaRecord)) {
      if (key !== 'backend' && key !== 'channels') throw packagePolicyError(`package policy conda has an unknown key ${JSON.stringify(key)}`);
    }
    const backend = condaRecord.backend ?? PACKAGE_POLICY_DEFAULTS.conda.backend;
    if (typeof backend !== 'string' || !(PACKAGE_CONDA_BACKENDS as readonly string[]).includes(backend)) {
      throw packagePolicyError('package policy conda.backend must be auto, micromamba, mamba or conda');
    }
    let channels: readonly string[] = PACKAGE_POLICY_DEFAULTS.conda.channels;
    if (condaRecord.channels !== undefined) {
      const list = condaRecord.channels;
      if (!Array.isArray(list) || list.length === 0) {
        throw packagePolicyError('package policy conda.channels must be a non-empty array');
      }
      const seen = new Set<string>();
      const out: string[] = [];
      for (const item of list) {
        if (typeof item !== 'string' || !PACKAGE_CHANNEL_PATTERN.test(item)) {
          throw packagePolicyError('package policy conda.channels entries must be lowercase channel names');
        }
        if (seen.has(item)) throw packagePolicyError(`package policy conda.channels repeats ${item}`);
        seen.add(item);
        out.push(item);
      }
      channels = Object.freeze(out);
    }
    conda = Object.freeze({ backend: backend as PackageCondaBackend, channels });
  }
  let node: PackageNodePolicy = PACKAGE_POLICY_DEFAULTS.node;
  if (record.node !== undefined) {
    const raw = record.node;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw packagePolicyError('package policy node must be an object');
    }
    const nodeRecord = raw as Record<string, unknown>;
    for (const key of Object.keys(nodeRecord)) {
      if (key !== 'allowPnp') throw packagePolicyError(`package policy node has an unknown key ${JSON.stringify(key)}`);
    }
    const allowPnp = nodeRecord.allowPnp ?? PACKAGE_POLICY_DEFAULTS.node.allowPnp;
    if (typeof allowPnp !== 'boolean') throw packagePolicyError('package policy node.allowPnp must be a boolean');
    node = Object.freeze({ allowPnp });
  }
  let wheelhouse: string | null = null;
  if (record.wheelhouse !== undefined && record.wheelhouse !== null) {
    if (typeof record.wheelhouse !== 'string' || record.wheelhouse.length === 0) {
      throw packagePolicyError('package policy wheelhouse must be null or a non-empty path');
    }
    wheelhouse = record.wheelhouse;
  }
  const timeoutMs = record.timeoutMs ?? PACKAGE_POLICY_DEFAULTS.timeoutMs;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw packagePolicyError('package policy timeoutMs must be a positive number');
  }
  return Object.freeze({
    mode: mode as PackagePolicyMode,
    offline: bool('offline', PACKAGE_POLICY_DEFAULTS.offline),
    requireLock: bool('requireLock', PACKAGE_POLICY_DEFAULTS.requireLock),
    allowScripts: bool('allowScripts', PACKAGE_POLICY_DEFAULTS.allowScripts),
    allowSdist: bool('allowSdist', PACKAGE_POLICY_DEFAULTS.allowSdist),
    requireHashes: requireHashes as PackageRequireHashes,
    allowGitDependencies: bool('allowGitDependencies', PACKAGE_POLICY_DEFAULTS.allowGitDependencies),
    conda,
    node,
    wheelhouse,
    timeoutMs,
  });
}

// ── PEP 723 inline script metadata ───────────────────────────────────────

export const PEP723_START = /^#\s*\/\/\/\s*script\s*$/;
export const PEP723_END = /^#\s*\/\/\/\s*$/;

export interface Pep723Block {
  readonly dependencies: readonly string[];
  readonly requiresPython: string | null;
}

/**
 * Parse a PEP 723 inline script block from python source; null when absent.
 * Linear scanning instead of lazy-quantifier regexes: the block is untrusted
 * text and a backtracking pattern could go polynomial on it.
 */
export function parsePep723(text: string): { dependencies: string[]; requiresPython: string | null } | null {
  if (typeof text !== 'string') throw new TypeError('parsePep723 expects a string');
  const lines = text.split('\n');
  let start = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (PEP723_START.test(lines[index] as string)) { start = index; break; }
  }
  if (start < 0) return null;
  const collected: string[] = [];
  let closed = false;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (PEP723_END.test(line)) { closed = true; break; }
    collected.push(line.replace(/^#\s?/, ''));
  }
  if (!closed) return null;
  const block = collected.join('\n');
  const dependencies: string[] = [];
  const depIndex = block.indexOf('dependencies');
  if (depIndex >= 0) {
    const afterKey = block.slice(depIndex + 'dependencies'.length);
    const eq = afterKey.indexOf('=');
    if (eq >= 0) {
      const afterEq = afterKey.slice(eq + 1).trimStart();
      if (afterEq.startsWith('[')) {
        const close = afterEq.indexOf(']');
        if (close > 0) {
          const body = afterEq.slice(1, close);
          let quoteStart = -1;
          for (let index = 0; index < body.length; index += 1) {
            const char = body[index] as string;
            if (char !== '"' && char !== "'") continue;
            if (quoteStart < 0) {
              quoteStart = index;
            } else if (body[quoteStart] === char) {
              const value = body.slice(quoteStart + 1, index);
              if (value.length > 0) dependencies.push(value);
              quoteStart = -1;
            }
          }
        }
      }
    }
  }
  let requiresPython: string | null = null;
  const pyIndex = block.indexOf('requires-python');
  if (pyIndex >= 0) {
    const afterKey = block.slice(pyIndex + 'requires-python'.length);
    const eq = afterKey.indexOf('=');
    if (eq >= 0) {
      const afterEq = afterKey.slice(eq + 1).trimStart();
      const quote = afterEq[0];
      if (quote === '"' || quote === "'") {
        const close = afterEq.indexOf(quote, 1);
        if (close > 0) requiresPython = afterEq.slice(1, close);
      }
    }
  }
  return { dependencies, requiresPython };
}

// ── Declaration detection ────────────────────────────────────────────────

export interface PackageDeclarationFile {
  readonly path: string;
  readonly text: string;
}

export interface PackageApp {
  readonly name: string;
  readonly version: string;
}

export interface PackageDeclaration {
  readonly source: PackageSource;
  readonly ecosystem: PackageEcosystem;
  readonly manifests: readonly string[];
  readonly lock: string | null;
  readonly scripts: readonly string[];
  readonly apps: readonly PackageApp[];
  readonly flavor: 'v1' | 'berry' | null;
  readonly prefix: 'conda' | null;
}

export interface PackageProblem {
  readonly code: string;
  readonly detail: string;
  readonly source: string | null;
}

export interface PackagePep723Declaration {
  readonly script: string;
  readonly dependencies: readonly string[];
  readonly requiresPython: string | null;
}

export interface PackageDetectResult {
  readonly declarations: readonly PackageDeclaration[];
  readonly problems: readonly PackageProblem[];
  readonly sources: readonly PackageSource[];
  readonly scriptsFiles: readonly string[];
  readonly present: {
    readonly requirements: boolean;
    readonly packageJson: boolean;
    readonly pep723: boolean;
  };
  readonly pep723: readonly PackagePep723Declaration[];
}

export interface PackageDetectOptions {
  readonly requireLock?: boolean;
  readonly allowPnp?: boolean;
  readonly requireHashes?: PackageRequireHashes;
  readonly channels?: readonly string[];
}

const EXACT_PIN = /^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9._,-]+\])?==[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const SIMPLE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SIMPLE_VERSION = /^[0-9][A-Za-z0-9._+-]*$/;
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const SHA256_HASH = /--hash=sha256:[0-9a-f]{64}/;

const declaration = (
  source: PackageSource,
  ecosystem: PackageEcosystem,
  fields: Partial<Omit<PackageDeclaration, 'source' | 'ecosystem'>> = {},
): PackageDeclaration => Object.freeze({
  source,
  ecosystem,
  manifests: Object.freeze(fields.manifests === undefined ? [] : [...fields.manifests]),
  lock: fields.lock ?? null,
  scripts: Object.freeze(fields.scripts === undefined ? [] : [...fields.scripts]),
  apps: Object.freeze(fields.apps === undefined ? [] : [...fields.apps]),
  flavor: fields.flavor ?? null,
  prefix: fields.prefix ?? null,
});

/**
 * Detect package declarations from a skill's top-level `scripts/` files.
 * Paths are `scripts/<name>`; anything deeper is ignored. Problems are
 * reported with the contract's closed error codes; a strict rejection is
 * still accompanied by the declarations it saw so callers can explain it.
 */
export function detectPackageDeclarations(
  files: readonly PackageDeclarationFile[],
  options: PackageDetectOptions = {},
): PackageDetectResult {
  if (!Array.isArray(files)) throw new TypeError('detectPackageDeclarations expects a file array');
  const requireLock = options.requireLock ?? true;
  const allowPnp = options.allowPnp ?? false;
  const requireHashes = options.requireHashes ?? PACKAGE_POLICY_DEFAULTS.requireHashes;
  const channels = options.channels ?? PACKAGE_POLICY_DEFAULTS.conda.channels;
  const texts = new Map<string, string>();
  for (const entry of files) {
    if (entry === null || typeof entry !== 'object') continue;
    if (typeof entry.path !== 'string' || typeof entry.text !== 'string') continue;
    if (!entry.path.startsWith('scripts/')) continue;
    const name = entry.path.slice('scripts/'.length);
    if (name.length === 0 || name.includes('/')) continue;
    texts.set(name, entry.text);
  }
  const has = (name: string): boolean => texts.has(name);
  const textOf = (name: string): string => texts.get(name) ?? '';
  const filesOfScripts = [...texts.keys()].sort();
  const declarations: PackageDeclaration[] = [];
  const problems: PackageProblem[] = [];
  const problem = (code: string, detail: string, source: string | null): void => {
    problems.push(Object.freeze({ code, detail, source }));
  };

  // node ecosystem: package.json plus exactly one lock file.
  const nodeLocks: string[] = [];
  if (has('package-lock.json')) nodeLocks.push('package-lock.json');
  if (has('pnpm-lock.yaml')) nodeLocks.push('pnpm-lock.yaml');
  if (has('yarn.lock')) nodeLocks.push('yarn.lock');
  if (has('bun.lock') || has('bun.lockb')) nodeLocks.push(has('bun.lock') ? 'bun.lock' : 'bun.lockb');
  const pnp = has('.pnp.cjs') || [...texts.values()].some((text) => /nodeLinker:\s*pnp/i.test(text));
  if (has('.pnp.cjs') || pnp) {
    if (!allowPnp) {
      problem(PACKAGE_ERRORS.PNP_UNSUPPORTED, 'scripts/: Plug-and-Play linking is refused; use a hoisted node_modules layout', 'npm');
    }
  }
  if (has('package.json')) {
    if (nodeLocks.length > 1) {
      problem(PACKAGE_ERRORS.LOCK_CONFLICT, `scripts/: multiple node lock files: ${nodeLocks.join(', ')}`, 'npm');
    } else if (nodeLocks.length === 0) {
      if (requireLock) problem(PACKAGE_ERRORS.LOCK_MISSING, 'scripts/package.json has no lock file', 'npm');
      else declarations.push(declaration('npm', 'node', { manifests: ['scripts/package.json'] }));
    } else {
      const lock = nodeLocks[0] as string;
      const source: PackageSource = lock === 'package-lock.json' ? 'npm'
        : lock === 'pnpm-lock.yaml' ? 'pnpm'
          : lock === 'yarn.lock' ? 'yarn' : 'bun';
      const flavor = source === 'yarn' ? (has('.yarnrc.yml') ? 'berry' as const : 'v1' as const) : null;
      declarations.push(declaration(source, 'node', {
        manifests: ['scripts/package.json', `scripts/${lock}`],
        lock: `scripts/${lock}`,
        flavor,
      }));
    }
  } else if (nodeLocks.length > 0) {
    problem(PACKAGE_ERRORS.LOCK_MISSING, `scripts/${nodeLocks[0] as string} requires scripts/package.json`, 'npm');
  }

  // conda ecosystem first: it decides whether requirements.txt is a venv source.
  const condaLocks: string[] = [];
  if (has('conda-lock.yml')) condaLocks.push('conda-lock.yml');
  if (has('environment.lock')) condaLocks.push('environment.lock');
  let condaPresent = false;
  if (condaLocks.length > 1) {
    problem(PACKAGE_ERRORS.LOCK_CONFLICT, `scripts/: multiple conda lock files: ${condaLocks.join(', ')}`, 'conda');
  } else if (condaLocks.length === 1) {
    const lock = condaLocks[0] as string;
    const text = textOf(lock);
    if (/^[ \t]*pip:[ \t]*$/m.test(text)) {
      problem(PACKAGE_ERRORS.CONDA_PIP_SECTION, `scripts/${lock} carries a pip section; split it into scripts/requirements.txt`, 'conda');
    }
    const urls = text.match(/https?:\/\/[^\s"']+/g) ?? [];
    for (const url of urls) {
      const rest = url.replace(/^https?:\/\//, '');
      const host = rest.split('/')[0] ?? '';
      const channel = rest.split('/')[1] ?? '';
      const allowed = (host === 'conda.anaconda.org' && channels.includes(channel))
        || channels.some((entry) => url.includes(`/${entry}/`));
      if (!allowed) {
        problem(PACKAGE_ERRORS.CHANNEL_DENIED, `scripts/${lock}: channel ${host}/${channel} is not allowlisted`, 'conda');
        break;
      }
    }
    condaPresent = true;
    declarations.push(declaration('conda', 'conda', { manifests: [`scripts/${lock}`], lock: `scripts/${lock}` }));
  } else if (has('environment.yml')) {
    if (requireLock) {
      problem(PACKAGE_ERRORS.LOCK_MISSING, 'scripts/environment.yml requires conda-lock.yml or environment.lock', 'conda');
    }
  }

  // python ecosystem: at most one venv-style source, pipx independent.
  const venvSources: string[] = [];
  const pythonLocks = ['uv.lock', 'poetry.lock', 'pdm.lock'].filter((name) => has(name));
  if (pythonLocks.length > 1) {
    problem(PACKAGE_ERRORS.LOCK_CONFLICT, `scripts/: multiple python lock files: ${pythonLocks.join(', ')}`, 'pip');
  } else if (pythonLocks.length === 1) {
    const lock = pythonLocks[0] as string;
    if (!has('pyproject.toml')) {
      problem(PACKAGE_ERRORS.LOCK_MISSING, `scripts/${lock} requires scripts/pyproject.toml`, 'pip');
    } else {
      const source: PackageSource = lock === 'uv.lock' ? 'uv' : lock === 'poetry.lock' ? 'poetry' : 'pdm';
      venvSources.push(source);
      declarations.push(declaration(source, 'python', {
        manifests: ['scripts/pyproject.toml', `scripts/${lock}`],
        lock: `scripts/${lock}`,
      }));
    }
  } else if (has('pyproject.toml') && requireLock) {
    problem(PACKAGE_ERRORS.LOCK_MISSING, 'scripts/pyproject.toml has no lock file', 'pip');
  }

  if (has('requirements.txt')) {
    const prefix: 'conda' | null = condaPresent ? 'conda' : null;
    if (prefix === null) venvSources.push('pip');
    if (requireHashes === 'always') {
      const lines = textOf('requirements.txt').split('\n');
      for (const raw of lines) {
        const line = raw.trim();
        if (line.length === 0 || line.startsWith('#')) continue;
        if (!SHA256_HASH.test(line)) {
          problem(PACKAGE_ERRORS.UNPINNED, 'scripts/requirements.txt entry lacks a sha256 hash', 'pip');
          break;
        }
      }
    }
    declarations.push(declaration('pip', 'python', { manifests: ['scripts/requirements.txt'], lock: 'scripts/requirements.txt', prefix }));
  }

  if (has('Pipfile') || has('Pipfile.lock')) {
    if (has('Pipfile') && has('Pipfile.lock')) {
      venvSources.push('pipenv');
      declarations.push(declaration('pipenv', 'python', {
        manifests: ['scripts/Pipfile', 'scripts/Pipfile.lock'], lock: 'scripts/Pipfile.lock',
      }));
    } else if (has('Pipfile.lock')) {
      venvSources.push('pipenv');
      declarations.push(declaration('pipenv', 'python', {
        manifests: ['scripts/Pipfile.lock'], lock: 'scripts/Pipfile.lock',
      }));
    } else if (requireLock) {
      problem(PACKAGE_ERRORS.LOCK_MISSING, 'scripts/Pipfile has no Pipfile.lock', 'pipenv');
    }
  }

  if (venvSources.length > 1) {
    problem(PACKAGE_ERRORS.MULTIPLE_PYTHON_ENVS, `scripts/: multiple python environments: ${[...new Set(venvSources)].join(', ')}`, 'pip');
  }

  const pep723: PackagePep723Declaration[] = [];
  for (const name of filesOfScripts) {
    if (!name.endsWith('.py')) continue;
    const parsed = parsePep723(textOf(name));
    if (parsed === null) continue;
    for (const dependency of parsed.dependencies) {
      const trimmed = dependency.trim();
      if (trimmed.startsWith('-e ') || trimmed.includes('--editable')) {
        problem(PACKAGE_ERRORS.EDITABLE_DENIED, `scripts/${name}: editable dependencies are refused`, 'uv');
        continue;
      }
      if (requireLock && !EXACT_PIN.test(trimmed)) {
        problem(PACKAGE_ERRORS.UNPINNED, `scripts/${name}: dependency ${dependency} is not pinned as name==version`, 'uv');
      }
    }
    pep723.push(Object.freeze({
      script: name,
      dependencies: Object.freeze([...parsed.dependencies]),
      requiresPython: parsed.requiresPython,
    }));
  }
  if (pep723.length > 0) {
    declarations.push(declaration('uv', 'python', { scripts: pep723.map((entry) => `scripts/${entry.script}`) }));
  }

  if (has('pipx.json')) {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(textOf('pipx.json'));
    } catch {
      problem(PACKAGE_ERRORS.PLANE_INVALID, 'scripts/pipx.json is not valid JSON', 'pipx');
    }
    if (parsed !== null) {
      const invalid = (detail: string): void => problem(PACKAGE_ERRORS.PLANE_INVALID, detail, 'pipx');
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        invalid('scripts/pipx.json must be an object');
      } else {
        const record = parsed as Record<string, unknown>;
        for (const key of Object.keys(record)) {
          if (key !== 'schema' && key !== 'apps') invalid(`scripts/pipx.json has an unknown key ${JSON.stringify(key)}`);
        }
        if (record.schema !== 'operon.pipx/1') invalid('scripts/pipx.json schema must be operon.pipx/1');
        const apps: PackageApp[] = [];
        const list = record.apps;
        if (!Array.isArray(list) || list.length === 0) {
          invalid('scripts/pipx.json apps must be a non-empty array');
        } else {
          for (const raw of list) {
            if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) { invalid('scripts/pipx.json app must be an object'); continue; }
            const app = raw as Record<string, unknown>;
            for (const key of Object.keys(app)) {
              if (key !== 'name' && key !== 'version') invalid(`scripts/pipx.json app has an unknown key ${JSON.stringify(key)}`);
            }
            const name = app.name;
            const version = app.version;
            if (typeof name !== 'string' || !SIMPLE_NAME.test(name)) { invalid('scripts/pipx.json app needs a plain package name'); continue; }
            if (version === undefined || (typeof version === 'string' && version.length === 0)) {
              problem(PACKAGE_ERRORS.UNPINNED, `scripts/pipx.json app ${name} has no pinned version`, 'pipx');
              continue;
            }
            if (typeof version !== 'string') { invalid(`scripts/pipx.json app ${name} version must be a string`); continue; }
            if (version.includes('--editable') || URL_SCHEME.test(version) || version.includes('@') || version.includes('://')) {
              problem(PACKAGE_ERRORS.EDITABLE_DENIED, `scripts/pipx.json app ${name} uses a URL or VCS source`, 'pipx');
              continue;
            }
            if (!SIMPLE_VERSION.test(version)) {
              problem(PACKAGE_ERRORS.UNPINNED, `scripts/pipx.json app ${name} version ${version} is not an exact pin`, 'pipx');
              continue;
            }
            apps.push(Object.freeze({ name, version }));
          }
          if (apps.length > 0) declarations.push(declaration('pipx', 'python', { manifests: ['scripts/pipx.json'], apps }));
        }
      }
    }
  }

  const seenSources = new Set<PackageSource>();
  const sources: PackageSource[] = [];
  for (const entry of declarations) {
    if (seenSources.has(entry.source)) continue;
    seenSources.add(entry.source);
    sources.push(entry.source);
  }
  return Object.freeze({
    declarations: Object.freeze(declarations),
    problems: Object.freeze(problems),
    sources: Object.freeze(sources),
    scriptsFiles: Object.freeze(filesOfScripts),
    present: Object.freeze({
      requirements: has('requirements.txt'),
      packageJson: has('package.json'),
      pep723: pep723.length > 0,
    }),
    pep723: Object.freeze(pep723),
  });
}

// ── Lock file parsing ────────────────────────────────────────────────────

export interface PackageLockEntry {
  readonly name: string;
  readonly version: string;
  readonly digest: string | null;
}

export interface PackageLockResult {
  readonly ok: boolean;
  readonly packages: readonly PackageLockEntry[];
  readonly problems: readonly string[];
}

const lockFailure = (...problems: string[]): PackageLockResult => Object.freeze({
  ok: false,
  packages: Object.freeze([]),
  problems: Object.freeze(problems),
});

const sortedLockEntries = (entries: Map<string, PackageLockEntry>): readonly PackageLockEntry[] =>
  Object.freeze([...entries.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version)));

const lockResult = (entries: Map<string, PackageLockEntry>): PackageLockResult => {
  if (entries.size === 0) return lockFailure('no locked packages found');
  return Object.freeze({ ok: true, packages: sortedLockEntries(entries), problems: Object.freeze([]) });
};

/** Split `name@version[(peer)]` / `/name@version`; scoped names start with `@`. */
function splitPackageSpec(spec: string): { name: string; version: string } | null {
  let text = spec.trim();
  if (text.startsWith('/')) text = text.slice(1);
  if (text.length === 0) return null;
  const at = text.indexOf('@', text.startsWith('@') ? 1 : 0);
  if (at <= 0) return null;
  const name = text.slice(0, at);
  let version = text.slice(at + 1);
  const paren = version.indexOf('(');
  if (paren >= 0) version = version.slice(0, paren);
  if (name.length === 0 || version.length === 0) return null;
  return { name, version };
}

const unquote = (value: string): string => {
  const text = value.trim();
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    return text.slice(1, -1);
  }
  return text;
};

function parseNpmLock(text: string, entries: Map<string, PackageLockEntry>): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return 'package-lock.json is not valid JSON';
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return 'package-lock.json must be an object';
  const record = parsed as Record<string, unknown>;
  const add = (name: string, version: unknown, digest: unknown): void => {
    if (typeof version !== 'string' || version.length === 0) return;
    entries.set(`${name}@${version}`, Object.freeze({
      name, version, digest: typeof digest === 'string' && digest.length > 0 ? digest : null,
    }));
  };
  if (record.packages !== null && typeof record.packages === 'object' && !Array.isArray(record.packages)) {
    const packages = record.packages as Record<string, unknown>;
    for (const key of Object.keys(packages).sort()) {
      if (key === '') continue;
      const marker = key.lastIndexOf('node_modules/');
      const name = marker >= 0 ? key.slice(marker + 'node_modules/'.length) : key;
      const entry = packages[key];
      if (name.length === 0 || entry === null || typeof entry !== 'object') continue;
      const field = entry as Record<string, unknown>;
      add(name, field.version, field.integrity);
    }
    return null;
  }
  const walkDeps = (node: Record<string, unknown>): void => {
    const deps = node.dependencies;
    if (deps === null || typeof deps !== 'object' || Array.isArray(deps)) return;
    const map = deps as Record<string, unknown>;
    for (const name of Object.keys(map)) {
      const entry = map[name];
      if (entry === null || typeof entry !== 'object') continue;
      const field = entry as Record<string, unknown>;
      add(name, field.version, field.integrity);
      walkDeps(field);
    }
  };
  const rootDeps = record.dependencies;
  if (rootDeps === null || typeof rootDeps !== 'object' || Array.isArray(rootDeps)) {
    return 'package-lock.json has neither packages nor dependencies';
  }
  walkDeps(record);
  return null;
}

function parsePnpmLock(text: string, entries: Map<string, PackageLockEntry>): string | null {
  for (const raw of text.split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed.endsWith(':')) continue;
    const indent = raw.length - raw.trimStart().length;
    if (indent < 2) continue;
    let key = trimmed.slice(0, -1).trim();
    key = unquote(key);
    if (!key.includes('@')) continue;
    const parsed = splitPackageSpec(key);
    if (parsed === null) continue;
    if (!SIMPLE_VERSION.test(parsed.version)) continue;
    entries.set(`${parsed.name}@${parsed.version}`, Object.freeze({ name: parsed.name, version: parsed.version, digest: null }));
  }
  return entries.size === 0 ? 'pnpm-lock.yaml has no package entries' : null;
}

function parseYarnLock(text: string, entries: Map<string, PackageLockEntry>): string | null {
  const lines = text.split('\n');
  const berry = /__metadata:/.test(text) || lines.some((line) => /^\s{2}version:\s+/.test(line));
  let currentName: string | null = null;
  let currentVersion: string | null = null;
  let currentDigest: string | null = null;
  const flush = (): void => {
    if (currentName !== null && currentVersion !== null) {
      entries.set(`${currentName}@${currentVersion}`, Object.freeze({
        name: currentName, version: currentVersion, digest: currentDigest,
      }));
    }
    currentName = null;
    currentVersion = null;
    currentDigest = null;
  };
  for (const raw of lines) {
    if (raw.trim().length === 0 || raw.trimStart().startsWith('#')) continue;
    if (!raw.startsWith(' ')) {
      flush();
      const trimmed = raw.trim();
      if (!trimmed.endsWith(':')) continue;
      const header = unquote(trimmed.slice(0, -1));
      if (header === '__metadata') continue;
      const firstSpec = header.split(',')[0] ?? '';
      const spec = firstSpec.trim();
      const name = spec.startsWith('@')
        ? spec.slice(0, spec.indexOf('@', Math.max(1, spec.indexOf('/'))))
        : spec.split('@')[0] ?? '';
      currentName = name.length > 0 ? name : null;
      continue;
    }
    if (currentName === null) continue;
    const trimmed = raw.trim();
    if (trimmed.startsWith('version ')) {
      currentVersion = unquote(trimmed.slice('version '.length));
    } else if (trimmed.startsWith('version:')) {
      currentVersion = unquote(trimmed.slice('version:'.length));
    } else if (trimmed.startsWith('integrity ')) {
      currentDigest = unquote(trimmed.slice('integrity '.length));
    } else if (trimmed.startsWith('checksum:')) {
      currentDigest = unquote(trimmed.slice('checksum:'.length));
    }
  }
  flush();
  // Berry headers look like `"name@npm:^1":`; accept those too by retrying name@version keys.
  if (entries.size === 0) return `yarn.lock (${berry ? 'berry' : 'v1'}) has no package entries`;
  return null;
}

function parseBunLock(text: string, entries: Map<string, PackageLockEntry>): string | null {
  const section = text.indexOf('"packages"');
  if (section < 0) return 'bun.lock has no packages section';
  const head = text.slice(section);
  const pattern = /"((?:@[^"@/]+\/)?[^"@/]+)@([^"]+)":\s*\[/g;
  let match = pattern.exec(head);
  while (match !== null) {
    const name = match[1] as string;
    const version = match[2] as string;
    const window = head.slice(match.index, match.index + 400);
    const digestMatch = /"(sha\d+-[^"]+)"/.exec(window);
    entries.set(`${name}@${version}`, Object.freeze({
      name, version, digest: digestMatch === null ? null : digestMatch[1] as string,
    }));
    match = pattern.exec(head);
  }
  return entries.size === 0 ? 'bun.lock has no package entries' : null;
}

const REQUIREMENT_WHITESPACE = /\s/;

function stripRequirementComment(line: string): string {
  let index = 0;
  while (index < line.length) {
    if (line[index] === '#') {
      let start = index;
      while (start > 0 && REQUIREMENT_WHITESPACE.test(line[start - 1] as string)) start -= 1;
      if (start < index) return line.slice(0, start);
    }
    index += 1;
  }
  return line;
}

function parseRequirements(text: string): PackageLockResult {
  const entries = new Map<string, PackageLockEntry>();
  const problems: string[] = [];
  for (const raw of text.split('\n')) {
    const line = stripRequirementComment(raw).trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    if (line.startsWith('-')) {
      problems.push(`unsupported requirement option: ${line}`);
      continue;
    }
    const hashMatch = /--hash=sha256:([0-9a-f]{64})/.exec(line);
    const body = line.split(' --hash=')[0] as string;
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]+\])?\s*===?\s*([^\s;]+)$/.exec(body.trim());
    if (match === null) {
      problems.push(`unpinned requirement: ${body}`);
      continue;
    }
    const name = match[1] as string;
    const version = match[2] as string;
    entries.set(`${name}@${version}`, Object.freeze({ name, version, digest: hashMatch === null ? null : hashMatch[1] as string }));
  }
  if (problems.length > 0) return Object.freeze({
    ok: false, packages: sortedLockEntries(entries), problems: Object.freeze(problems),
  });
  return lockResult(entries);
}

function parseTomlPackages(text: string): PackageLockResult {
  const entries = new Map<string, PackageLockEntry>();
  let name: string | null = null;
  let version: string | null = null;
  let digest: string | null = null;
  const flush = (): void => {
    if (name !== null && version !== null) {
      entries.set(`${name}@${version}`, Object.freeze({ name, version, digest }));
    }
    name = null;
    version = null;
    digest = null;
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '[[package]]' || line === '[package]') { flush(); continue; }
    if (line.startsWith('name = ') && name === null) name = unquote(line.slice('name = '.length));
    else if (line.startsWith('version = ') && version === null) version = unquote(line.slice('version = '.length));
    else if (line.startsWith('sha256 = ') && digest === null) digest = unquote(line.slice('sha256 = '.length));
  }
  flush();
  return lockResult(entries);
}

function parsePipfileLock(text: string): PackageLockResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return lockFailure('Pipfile.lock is not valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return lockFailure('Pipfile.lock must be an object');
  const record = parsed as Record<string, unknown>;
  const entries = new Map<string, PackageLockEntry>();
  for (const section of ['default', 'develop']) {
    const group = record[section];
    if (group === null || typeof group !== 'object' || Array.isArray(group)) continue;
    for (const name of Object.keys(group as Record<string, unknown>)) {
      const raw = (group as Record<string, unknown>)[name];
      if (raw === null || typeof raw !== 'object') continue;
      const field = raw as Record<string, unknown>;
      let version = typeof field.version === 'string' ? field.version : '';
      if (version.startsWith('==')) version = version.slice(2);
      const hashes = Array.isArray(field.hashes) ? field.hashes : [];
      const digest = hashes.find((entry) => typeof entry === 'string' && entry.startsWith('sha256:')) as string | undefined;
      if (version.length === 0) continue;
      entries.set(`${name}@${version}`, Object.freeze({
        name, version, digest: digest === undefined ? null : digest.slice('sha256:'.length),
      }));
    }
  }
  return lockResult(entries);
}

function parseCondaExplicit(text: string): PackageLockResult {
  const entries = new Map<string, PackageLockEntry>();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const hashAt = line.indexOf('#');
    const url = hashAt >= 0 ? line.slice(0, hashAt) : line;
    const digest = hashAt >= 0 ? line.slice(hashAt + 1).trim() : null;
    if (!url.startsWith('http://') && !url.startsWith('https://')) continue;
    const file = url.slice(url.lastIndexOf('/') + 1);
    const base = file.endsWith('.conda') ? file.slice(0, -'.conda'.length)
      : file.endsWith('.tar.bz2') ? file.slice(0, -'.tar.bz2'.length) : file;
    const lastDash = base.lastIndexOf('-');
    if (lastDash <= 0) continue;
    const secondDash = base.lastIndexOf('-', lastDash - 1);
    if (secondDash <= 0) continue;
    const name = base.slice(0, secondDash);
    const version = base.slice(secondDash + 1, lastDash);
    entries.set(`${name}@${version}`, Object.freeze({
      name, version, digest: digest !== null && digest.length > 0 ? digest : null,
    }));
  }
  return lockResult(entries);
}

function parseCondaLockYml(text: string): PackageLockResult {
  const entries = new Map<string, PackageLockEntry>();
  let name: string | null = null;
  let version: string | null = null;
  let digest: string | null = null;
  const flush = (): void => {
    if (name !== null && version !== null) {
      entries.set(`${name}@${version}`, Object.freeze({ name, version, digest }));
    }
    name = null;
    version = null;
    digest = null;
  };
  for (const raw of text.split('\n')) {
    const trimmed = raw.trim();
    if (trimmed.startsWith('- name:')) { flush(); name = unquote(trimmed.slice('- name:'.length)); continue; }
    if (name === null) continue;
    if (trimmed.startsWith('version:') && version === null) version = unquote(trimmed.slice('version:'.length));
    else if (trimmed.startsWith('sha256:') && digest === null) digest = unquote(trimmed.slice('sha256:'.length));
    else if (trimmed.startsWith('md5:') && digest === null) digest = unquote(trimmed.slice('md5:'.length));
  }
  flush();
  return lockResult(entries);
}

/**
 * Parse a lock file into sorted `{ name, version, digest }` entries. The
 * adapter names the format; `mamba` shares the `conda` parser. Malformed or
 * empty documents return `ok: false` with the closed set of reasons rather
 * than throwing, so callers can report them without a try/catch.
 */
export function parsePackageLock(adapter: PackageAdapterId | PackageSource, text: string): PackageLockResult {
  if (typeof text !== 'string') return lockFailure('lock text must be a string');
  if (!(PACKAGE_ADAPTERS as readonly string[]).includes(adapter)) return lockFailure(`unsupported package adapter ${String(adapter)}`);
  const entries = new Map<string, PackageLockEntry>();
  let error: string | null;
  switch (adapter) {
    case 'npm':
      error = parseNpmLock(text, entries);
      return error === null ? lockResult(entries) : lockFailure(error);
    case 'pnpm':
      error = parsePnpmLock(text, entries);
      return error === null ? lockResult(entries) : lockFailure(error);
    case 'yarn':
      error = parseYarnLock(text, entries);
      return error === null ? lockResult(entries) : lockFailure(error);
    case 'bun':
      error = parseBunLock(text, entries);
      return error === null ? lockResult(entries) : lockFailure(error);
    case 'pip':
      return parseRequirements(text);
    case 'uv':
      if (text.includes('[[package]]') || text.includes('[package]')) return parseTomlPackages(text);
      return parseRequirements(text);
    case 'poetry':
    case 'pdm':
      return parseTomlPackages(text);
    case 'pipenv':
      return parsePipfileLock(text);
    case 'pipx':
      return lockFailure('pipx declarations pin apps in pipx.json, not in a lock file');
    case 'conda':
    case 'mamba':
      if (text.includes('@EXPLICIT') || /^https?:\/\//m.test(text)) return parseCondaExplicit(text);
      return parseCondaLockYml(text);
    default:
      return lockFailure(`unsupported package adapter ${String(adapter)}`);
  }
}


// ── Perception envelope, proactive request/decision, session turn ─────────
// Contracts `operon.perception/1`, `operon.proactive.request/1`,
// `operon.proactive.decision/1` and `operon.session.turn/1`. Pure shapes:
// normalizers reject malformed input with TypeError and return frozen values;
// digests are computed with a caller-supplied canonical hash function so the
// package stays zero-import.

export const PERCEPTION_SCHEMA = 'operon.perception/1' as const;
export const PROACTIVE_REQUEST_SCHEMA = 'operon.proactive.request/1' as const;
export const PROACTIVE_DECISION_SCHEMA = 'operon.proactive.decision/1' as const;
export const SESSION_TURN_SCHEMA = 'operon.session.turn/1' as const;

export const PERCEPTION_VISIBILITIES = Object.freeze(['full', 'partial', 'hidden'] as const);
export const PERCEPTION_LIMITS = Object.freeze({
  urlChars: 512,
  titleChars: 512,
  textChars: 4096,
  changeTextChars: 900,
  controlRefChars: 128,
  controlNameChars: 200,
  controlValueChars: 200,
  maxChangeItems: 128,
  maxControls: 256,
  frameThreshold: 6,
} as const);

export const SESSION_ROLES = Object.freeze(['user', 'assistant', 'tool', 'system'] as const);
export const SESSION_ORIGINS = Object.freeze(['browser', 'node', 'host'] as const);
export const SESSION_SCOPES = Object.freeze(['session', 'cross-session', 'all'] as const);
export const SESSION_LIMITS = Object.freeze({
  sessionIdChars: 128,
  textChars: 8192,
  refChars: 128,
  metaChars: 128,
} as const);

export const PROACTIVE_STATUSES = Object.freeze([
  'disabled', 'already-spoken', 'low-confidence', 'gate-declined', 'speak',
] as const);
export type ProactiveStatus = (typeof PROACTIVE_STATUSES)[number];
export type PerceptionVisibility = (typeof PERCEPTION_VISIBILITIES)[number];
export type SessionRole = (typeof SESSION_ROLES)[number];
export type SessionOrigin = (typeof SESSION_ORIGINS)[number];
export type SessionScope = (typeof SESSION_SCOPES)[number];

export interface PerceptionControlChange {
  readonly ref: string;
  readonly name: string;
  readonly value?: string;
  readonly disabled?: boolean;
}

export interface PerceptionChanges {
  readonly text: Readonly<{ added: readonly string[]; removed: readonly string[]; updated: readonly string[] }>;
  readonly controls: readonly PerceptionControlChange[];
}

export interface PerceptionKeyframe {
  readonly digest: string;
  readonly bytes: number;
  readonly changed: boolean;
}

export interface PerceptionSignals {
  readonly domChanged: boolean;
  readonly frameChanged: boolean;
  readonly nodeCount: number;
  readonly htmlBytes: number;
}

export interface PerceptionEnvelope {
  readonly schema: typeof PERCEPTION_SCHEMA;
  readonly tick: number;
  readonly url: string;
  readonly title: string;
  readonly visibility: PerceptionVisibility;
  readonly text: string;
  readonly truncated: boolean;
  readonly changes: PerceptionChanges;
  readonly keyframe: PerceptionKeyframe | null;
  readonly signals: PerceptionSignals;
  readonly digest: string;
}

export interface ProactiveRequest {
  readonly schema: typeof PROACTIVE_REQUEST_SCHEMA;
  readonly sessionId?: string;
  readonly envelope: PerceptionEnvelope;
  readonly message: string;
  readonly confidence: number;
  readonly query?: string;
}

export interface ProactiveRecalled {
  readonly local: number;
  readonly remote: number;
  readonly total: number;
}

export interface ProactiveDecision {
  readonly schema: typeof PROACTIVE_DECISION_SCHEMA;
  readonly status: ProactiveStatus;
  readonly envelopeDigest: string;
  readonly recalled: ProactiveRecalled;
  readonly loopDigest?: string;
  readonly message?: string;
}

export interface SessionContext {
  readonly sessionId: string;
  readonly scope: SessionScope;
  readonly turn?: number;
  readonly beforeTurn?: number;
}

export interface SessionSkillRef {
  readonly skillId: string;
  readonly op: 'read' | 'act';
}

export interface SessionTurnMeta {
  readonly agentId?: string;
  readonly model?: string;
}

export interface SessionTurn {
  readonly schema: typeof SESSION_TURN_SCHEMA;
  readonly sessionId: string;
  readonly ordinal: number;
  readonly role: SessionRole;
  readonly text: string;
  readonly at: number;
  readonly digest: string;
  readonly origin?: SessionOrigin;
  readonly skillRef?: SessionSkillRef;
  readonly meta?: SessionTurnMeta;
}

const SPEC_HEX64 = /^[0-9a-f]{64}$/;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SECRET_SESSION = /(?:^|[._:-])(?:sk-|ghp_|github_pat_|akia)[A-Za-z0-9_-]*$/i;

function specFail(message: string): never {
  throw new TypeError(message);
}

function specObject(value: unknown, what: string): UnknownRecord {
  if (!isPlainObject(value)) specFail(`${what} must be an object`);
  return value as UnknownRecord;
}

function specKeys(record: UnknownRecord, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) specFail(`${what} carries unknown field ${key}`);
  }
}

function specText(value: unknown, what: string, maxChars: number, allowEmpty = false): string {
  if (typeof value !== 'string') specFail(`${what} must be a string`);
  const text = value as string;
  if (!allowEmpty && text.trim().length === 0) specFail(`${what} must not be empty`);
  if (text.length > maxChars * 8) specFail(`${what} is too long`);
  return text;
}

function clipCodePoints(text: string, maxChars: number): string {
  const points = Array.from(text);
  return points.length <= maxChars ? text : points.slice(0, maxChars).join('');
}

function specNonNegInt(value: unknown, what: string): number {
  if (!Number.isInteger(value) || (value as number) < 0) specFail(`${what} must be a non-negative integer`);
  return value as number;
}

function specStringArray(value: unknown, what: string): readonly string[] {
  if (!Array.isArray(value)) specFail(`${what} must be an array`);
  const items = value as readonly unknown[];
  if (items.length > PERCEPTION_LIMITS.maxChangeItems) specFail(`${what} has too many items`);
  return Object.freeze(items.map((item, index) => clipCodePoints(
    specText(item, `${what}[${index}]`, PERCEPTION_LIMITS.changeTextChars, true),
    PERCEPTION_LIMITS.changeTextChars,
  )));
}

function sanitizePerceptionUrl(value: unknown): string {
  let url = specText(value, 'perception url', PERCEPTION_LIMITS.urlChars, true);
  url = url.replace(/(\/\/)[^/@?#]+@/g, '$1');
  url = url.replace(
    /([?&](?:access_token|id_token|token|api_key|apikey|key|secret|password|passwd|signature|sig)=)[^&#]*/gi,
    '$1[redacted]',
  );
  return clipCodePoints(url, PERCEPTION_LIMITS.urlChars);
}

function normalizePerceptionChanges(raw: unknown): PerceptionChanges {
  const record = specObject(raw, 'perception changes');
  specKeys(record, ['text', 'controls'], 'perception changes');
  const text = specObject(record.text, 'perception changes.text');
  specKeys(text, ['added', 'removed', 'updated'], 'perception changes.text');
  const added = specStringArray(text.added, 'perception changes.text.added');
  const removed = specStringArray(text.removed, 'perception changes.text.removed');
  const updated = specStringArray(text.updated, 'perception changes.text.updated');
  if (!Array.isArray(record.controls)) specFail('perception changes.controls must be an array');
  const rawControls = record.controls as readonly unknown[];
  if (rawControls.length > PERCEPTION_LIMITS.maxControls) specFail('perception changes.controls has too many items');
  const controls: PerceptionControlChange[] = [];
  for (let index = 0; index < rawControls.length; index += 1) {
    const control = specObject(rawControls[index], `perception control[${index}]`);
    specKeys(control, ['ref', 'name', 'value', 'disabled'], `perception control[${index}]`);
    const ref = specText(control.ref, `perception control[${index}].ref`, PERCEPTION_LIMITS.controlRefChars);
    const name = clipCodePoints(specText(control.name, `perception control[${index}].name`, PERCEPTION_LIMITS.controlNameChars, true), PERCEPTION_LIMITS.controlNameChars);
    const normalized: { ref: string; name: string; value?: string; disabled?: boolean } = { ref, name };
    if (control.value !== undefined) {
      normalized.value = clipCodePoints(
        specText(control.value, `perception control[${index}].value`, PERCEPTION_LIMITS.controlValueChars, true),
        PERCEPTION_LIMITS.controlValueChars,
      );
    }
    if (control.disabled !== undefined) {
      if (typeof control.disabled !== 'boolean') specFail(`perception control[${index}].disabled must be a boolean`);
      normalized.disabled = control.disabled as boolean;
    }
    controls.push(Object.freeze(normalized));
  }
  return Object.freeze({
    text: Object.freeze({ added, removed, updated }),
    controls: Object.freeze(controls),
  });
}

function normalizePerceptionKeyframe(raw: unknown): PerceptionKeyframe | null {
  if (raw === null) return null;
  const record = specObject(raw, 'perception keyframe');
  specKeys(record, ['digest', 'bytes', 'changed'], 'perception keyframe');
  const digest = record.digest;
  if (typeof digest !== 'string' || !/^[0-9a-f]{16,128}$/.test(digest)) {
    specFail('perception keyframe digest must be lowercase hexadecimal');
  }
  const bytes = specNonNegInt(record.bytes, 'perception keyframe bytes');
  if (typeof record.changed !== 'boolean') specFail('perception keyframe changed must be a boolean');
  return Object.freeze({ digest, bytes, changed: record.changed as boolean });
}

function normalizePerceptionSignals(raw: unknown): PerceptionSignals {
  const record = specObject(raw, 'perception signals');
  specKeys(record, ['domChanged', 'frameChanged', 'nodeCount', 'htmlBytes'], 'perception signals');
  if (typeof record.domChanged !== 'boolean') specFail('perception signals.domChanged must be a boolean');
  if (typeof record.frameChanged !== 'boolean') specFail('perception signals.frameChanged must be a boolean');
  const nodeCount = specNonNegInt(record.nodeCount, 'perception signals.nodeCount');
  const htmlBytes = specNonNegInt(record.htmlBytes, 'perception signals.htmlBytes');
  return Object.freeze({
    domChanged: record.domChanged as boolean,
    frameChanged: record.frameChanged as boolean,
    nodeCount,
    htmlBytes,
  });
}

/**
 * Normalize one perception tick into the closed `operon.perception/1`
 * envelope. Credentials in the URL are stripped, text fields are truncated to
 * their bounds, and `digest` is either verified against the canonical hash or
 * computed when the caller supplies a hash function.
 */
export function normalizePerceptionEnvelope(input: unknown, hash?: CanonicalHash): PerceptionEnvelope {
  const record = specObject(input, 'perception envelope');
  specKeys(record, [
    'schema', 'tick', 'url', 'title', 'visibility', 'text', 'truncated',
    'changes', 'keyframe', 'signals', 'digest',
  ], 'perception envelope');
  if (record.schema !== PERCEPTION_SCHEMA) specFail(`perception envelope schema must be ${PERCEPTION_SCHEMA}`);
  const tick = specNonNegInt(record.tick, 'perception envelope tick');
  const url = sanitizePerceptionUrl(record.url);
  const title = clipCodePoints(specText(record.title, 'perception envelope title', PERCEPTION_LIMITS.titleChars, true), PERCEPTION_LIMITS.titleChars);
  if (typeof record.visibility !== 'string' || !(PERCEPTION_VISIBILITIES as readonly string[]).includes(record.visibility)) {
    specFail(`perception envelope visibility must be one of ${PERCEPTION_VISIBILITIES.join(', ')}`);
  }
  const rawText = specText(record.text, 'perception envelope text', PERCEPTION_LIMITS.textChars, true);
  const clipped = clipCodePoints(rawText, PERCEPTION_LIMITS.textChars);
  if (typeof record.truncated !== 'boolean') specFail('perception envelope truncated must be a boolean');
  const truncated = (record.truncated as boolean) || clipped !== rawText;
  const changes = normalizePerceptionChanges(record.changes);
  const keyframe = normalizePerceptionKeyframe(record.keyframe);
  const signals = normalizePerceptionSignals(record.signals);
  const body = {
    schema: PERCEPTION_SCHEMA,
    tick,
    url,
    title,
    visibility: record.visibility as PerceptionVisibility,
    text: clipped,
    truncated,
    changes,
    keyframe,
    signals,
  } as const;
  let digest: string;
  if (hash !== undefined) {
    if (typeof hash !== 'function') specFail('perception hash must be a function');
    digest = hash(canonicalAskJson(body));
    if (typeof digest !== 'string' || !SPEC_HEX64.test(digest)) specFail('perception digest must be 64 lowercase hex characters');
    if (record.digest !== undefined && record.digest !== digest) specFail('perception envelope digest does not match content');
  } else if (typeof record.digest === 'string' && SPEC_HEX64.test(record.digest)) {
    digest = record.digest;
  } else {
    specFail('perception envelope needs a 64-hex digest or a hash function');
  }
  return Object.freeze({ ...body, digest });
}

/** Validate a session identifier; rejects control characters, emails and secret-like prefixes. */
export function sessionIdProblem(value: unknown): string | null {
  if (typeof value !== 'string') return 'not-a-string';
  if (value.length === 0) return 'empty';
  if (value.length > SESSION_LIMITS.sessionIdChars) return 'too-long';
  if (!SESSION_ID.test(value)) return 'invalid-characters';
  if (SECRET_SESSION.test(value)) return 'secret-like';
  return null;
}

export function normalizeSessionContext(input: unknown): SessionContext {
  const record = specObject(input, 'session context');
  specKeys(record, ['sessionId', 'scope', 'turn', 'beforeTurn'], 'session context');
  const problem = sessionIdProblem(record.sessionId);
  if (problem !== null) specFail(`session context sessionId ${problem}`);
  const scope = record.scope === undefined ? 'all' : record.scope;
  if (typeof scope !== 'string' || !(SESSION_SCOPES as readonly string[]).includes(scope)) {
    specFail(`session context scope must be one of ${SESSION_SCOPES.join(', ')}`);
  }
  const context: { sessionId: string; scope: SessionScope; turn?: number; beforeTurn?: number } = {
    sessionId: record.sessionId as string,
    scope: scope as SessionScope,
  };
  if (record.turn !== undefined) context.turn = specNonNegInt(record.turn, 'session context turn');
  if (record.beforeTurn !== undefined) context.beforeTurn = specNonNegInt(record.beforeTurn, 'session context beforeTurn');
  return Object.freeze(context);
}

export function normalizeSessionTurn(input: unknown, hash: CanonicalHash): SessionTurn {
  if (typeof hash !== 'function') specFail('session turn needs a hash function');
  const record = specObject(input, 'session turn');
  specKeys(record, [
    'schema', 'sessionId', 'ordinal', 'role', 'text', 'at', 'digest',
    'origin', 'skillRef', 'meta',
  ], 'session turn');
  if (record.schema !== SESSION_TURN_SCHEMA) specFail(`session turn schema must be ${SESSION_TURN_SCHEMA}`);
  const problem = sessionIdProblem(record.sessionId);
  if (problem !== null) specFail(`session turn sessionId ${problem}`);
  const ordinal = specNonNegInt(record.ordinal, 'session turn ordinal');
  if (typeof record.role !== 'string' || !(SESSION_ROLES as readonly string[]).includes(record.role)) {
    specFail(`session turn role must be one of ${SESSION_ROLES.join(', ')}`);
  }
  const text = clipCodePoints(specText(record.text, 'session turn text', SESSION_LIMITS.textChars), SESSION_LIMITS.textChars);
  const at = specNonNegInt(record.at, 'session turn at');
  const body: {
    schema: typeof SESSION_TURN_SCHEMA;
    sessionId: string;
    ordinal: number;
    role: SessionRole;
    text: string;
    at: number;
    origin?: SessionOrigin;
    skillRef?: SessionSkillRef;
    meta?: SessionTurnMeta;
  } = {
    schema: SESSION_TURN_SCHEMA,
    sessionId: record.sessionId as string,
    ordinal,
    role: record.role as SessionRole,
    text,
    at,
  };
  if (record.origin !== undefined) {
    if (typeof record.origin !== 'string' || !(SESSION_ORIGINS as readonly string[]).includes(record.origin)) {
      specFail(`session turn origin must be one of ${SESSION_ORIGINS.join(', ')}`);
    }
    body.origin = record.origin as SessionOrigin;
  }
  if (record.skillRef !== undefined) {
    const ref = specObject(record.skillRef, 'session turn skillRef');
    specKeys(ref, ['skillId', 'op'], 'session turn skillRef');
    const skillId = specText(ref.skillId, 'session turn skillRef.skillId', SESSION_LIMITS.refChars);
    if (ref.op !== 'read' && ref.op !== 'act') specFail('session turn skillRef.op must be read or act');
    body.skillRef = Object.freeze({ skillId, op: ref.op });
  }
  if (record.meta !== undefined) {
    const meta = specObject(record.meta, 'session turn meta');
    specKeys(meta, ['agentId', 'model'], 'session turn meta');
    const normalized: { agentId?: string; model?: string } = {};
    for (const key of ['agentId', 'model'] as const) {
      if (meta[key] !== undefined) {
        normalized[key] = clipCodePoints(specText(meta[key], `session turn meta.${key}`, SESSION_LIMITS.metaChars), SESSION_LIMITS.metaChars);
      }
    }
    body.meta = Object.freeze(normalized);
  }
  const digest = hash(canonicalAskJson(body));
  if (typeof digest !== 'string' || !SPEC_HEX64.test(digest)) specFail('session turn digest must be 64 lowercase hex characters');
  if (record.digest !== undefined && record.digest !== digest) specFail('session turn digest does not match content');
  return Object.freeze({ ...body, digest });
}

export function normalizeProactiveRequest(input: unknown, hash?: CanonicalHash): ProactiveRequest {
  const record = specObject(input, 'proactive request');
  specKeys(record, ['schema', 'sessionId', 'envelope', 'message', 'confidence', 'query'], 'proactive request');
  if (record.schema !== PROACTIVE_REQUEST_SCHEMA) specFail(`proactive request schema must be ${PROACTIVE_REQUEST_SCHEMA}`);
  const envelope = normalizePerceptionEnvelope(record.envelope, hash);
  const message = clipCodePoints(specText(record.message, 'proactive request message', 1000), 1000);
  const confidence = record.confidence === undefined ? 1 : record.confidence;
  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    specFail('proactive request confidence must be a number in [0, 1]');
  }
  const normalized: {
    schema: typeof PROACTIVE_REQUEST_SCHEMA;
    sessionId?: string;
    envelope: PerceptionEnvelope;
    message: string;
    confidence: number;
    query?: string;
  } = {
    schema: PROACTIVE_REQUEST_SCHEMA,
    envelope,
    message,
    confidence,
  };
  if (record.sessionId !== undefined) {
    const problem = sessionIdProblem(record.sessionId);
    if (problem !== null) specFail(`proactive request sessionId ${problem}`);
    normalized.sessionId = record.sessionId as string;
  }
  if (record.query !== undefined) {
    normalized.query = clipCodePoints(specText(record.query, 'proactive request query', 512), 512);
  }
  return Object.freeze(normalized);
}

export function normalizeProactiveDecision(input: unknown): ProactiveDecision {
  const record = specObject(input, 'proactive decision');
  specKeys(record, ['schema', 'status', 'envelopeDigest', 'recalled', 'loopDigest', 'message'], 'proactive decision');
  if (record.schema !== PROACTIVE_DECISION_SCHEMA) specFail(`proactive decision schema must be ${PROACTIVE_DECISION_SCHEMA}`);
  if (typeof record.status !== 'string' || !(PROACTIVE_STATUSES as readonly string[]).includes(record.status)) {
    specFail(`proactive decision status must be one of ${PROACTIVE_STATUSES.join(', ')}`);
  }
  if (typeof record.envelopeDigest !== 'string' || !SPEC_HEX64.test(record.envelopeDigest)) {
    specFail('proactive decision envelopeDigest must be 64 lowercase hex characters');
  }
  const recalled = specObject(record.recalled, 'proactive decision recalled');
  specKeys(recalled, ['local', 'remote', 'total'], 'proactive decision recalled');
  const local = specNonNegInt(recalled.local, 'proactive decision recalled.local');
  const remote = specNonNegInt(recalled.remote, 'proactive decision recalled.remote');
  const total = specNonNegInt(recalled.total, 'proactive decision recalled.total');
  if (local + remote !== total) specFail('proactive decision recalled.total must equal local plus remote');
  const normalized: {
    schema: typeof PROACTIVE_DECISION_SCHEMA;
    status: ProactiveStatus;
    envelopeDigest: string;
    recalled: ProactiveRecalled;
    loopDigest?: string;
    message?: string;
  } = {
    schema: PROACTIVE_DECISION_SCHEMA,
    status: record.status as ProactiveStatus,
    envelopeDigest: record.envelopeDigest,
    recalled: Object.freeze({ local, remote, total }),
  };
  if (record.loopDigest !== undefined) {
    if (typeof record.loopDigest !== 'string' || !SPEC_HEX64.test(record.loopDigest)) {
      specFail('proactive decision loopDigest must be 64 lowercase hex characters');
    }
    normalized.loopDigest = record.loopDigest;
  }
  if (record.message !== undefined) {
    normalized.message = clipCodePoints(specText(record.message, 'proactive decision message', 2000, true), 2000);
  }
  return Object.freeze(normalized);
}

// ── Vision text contract and dynamic model selection ─────────────────────
// Contracts `operon.vision.text/1`, `operon.vision.annotation/1` and
// `operon.model.select/1`. Pure shapes: normalizers reject malformed input
// with TypeError and return deep-frozen values.

export const VISION_TEXT_CONTRACT = 'operon.vision.text/1' as const;
export const VISION_ANNOTATION_SCHEMA = 'operon.vision.annotation/1' as const;
export const MODEL_SELECT_SCHEMA = 'operon.model.select/1' as const;

export const VISION_CAPABILITIES = Object.freeze([
  'caption', 'ocr', 'labels', 'regions', 'grounding',
] as const);
export const VISION_LIMITS = Object.freeze({
  providerIdChars: 128,
  captionChars: 4096,
  ocrItems: 256,
  ocrTextChars: 900,
  labels: 64,
  labelChars: 128,
  regions: 128,
  maxFrames: 64,
  maxTokens: 4096,
  localeChars: 32,
  urlChars: 2048,
  pathChars: 1024,
  mediaTypeChars: 64,
  maxImageBytes: 67108864,
} as const);
export const VISION_PROVIDER_ERRORS = Object.freeze({
  CONFIG: 'E_VISION_PROVIDER_CONFIG',
  DUPLICATE: 'E_VISION_PROVIDER_DUPLICATE',
  SHAPE: 'E_VISION_PROVIDER_SHAPE',
  FAILED: 'E_VISION_PROVIDER_FAILED',
} as const);

export type VisionCapability = (typeof VISION_CAPABILITIES)[number];

export interface VisionBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface VisionOcrItem {
  readonly text: string;
  readonly box?: VisionBox;
}

export interface VisionRegion {
  readonly label: string;
  readonly box: VisionBox;
}

export interface VisionAnnotation {
  readonly schema: typeof VISION_ANNOTATION_SCHEMA;
  readonly providerId: string;
  readonly capabilities: readonly VisionCapability[];
  readonly caption?: string;
  readonly ocr?: readonly VisionOcrItem[];
  readonly labels?: readonly string[];
  readonly regions?: readonly VisionRegion[];
  readonly grounding?: readonly VisionRegion[];
  readonly confidence?: number;
}

export interface VisionImageSource {
  readonly path?: string;
  readonly url?: string;
  readonly bytes?: Uint8Array;
}

export interface VisionImageInput {
  readonly kind: 'image';
  readonly source: VisionImageSource;
  readonly mediaType?: string;
}

export interface VisionFramesInput {
  readonly kind: 'frames';
  readonly frames: readonly VisionImageInput[];
  readonly timestamps?: readonly number[];
}

export type VisionInput = VisionImageInput | VisionFramesInput;

export interface VisionRequest {
  readonly tasks: readonly VisionCapability[];
  readonly maxTokens?: number;
  readonly locale?: string;
}

export const MODEL_SELECTION_KINDS = Object.freeze(['vision', 'distill', 'rewrite'] as const);
export const MODEL_SELECTION_SOURCES = Object.freeze(['heuristic', 'llm'] as const);
export const MODEL_SELECTION_LIMITS = Object.freeze({
  maxCandidates: 32,
  hardMaxCandidates: 64,
  idChars: 128,
  capabilityChars: 64,
  maxCapabilities: 16,
  maxFeatures: 64,
  featureKeyChars: 64,
  featureValueChars: 512,
  reasonChars: 512,
  fallbackChars: 200,
} as const);
export const MODEL_SELECT_ERRORS = Object.freeze({
  REQUEST: 'E_MODEL_SELECT_REQUEST',
} as const);
export const MODEL_ADVISOR_ERRORS = Object.freeze({
  ADVISOR: 'E_MODEL_SELECT_ADVISOR',
} as const);

export type ModelSelectionKind = (typeof MODEL_SELECTION_KINDS)[number];
export type ModelSelectionSource = (typeof MODEL_SELECTION_SOURCES)[number];

export interface ModelCandidate {
  readonly id: string;
  readonly modelId: string;
  readonly available: boolean;
  readonly costTier: number;
  readonly qualityTier: number;
  readonly latencyMs: number;
  readonly capabilities: readonly string[];
  readonly remote: boolean;
}

export interface ModelConstraints {
  readonly offline?: boolean;
  readonly maxLatencyMs?: number;
  readonly minQualityTier?: number;
  readonly maxCostTier?: number;
  readonly requiredCapabilities?: readonly string[];
  readonly needOcr?: boolean;
  readonly needCaption?: boolean;
  readonly maxCandidates?: number;
}

export interface ModelFeatureValue { readonly value: string | number | boolean }
export type ModelFeatures = Readonly<Record<string, string | number | boolean>>;

export interface ModelSelectionRequest {
  readonly kind: ModelSelectionKind;
  readonly candidates: readonly ModelCandidate[];
  readonly features?: ModelFeatures;
  readonly constraints?: ModelConstraints;
}

export interface ModelSelectionPlan {
  readonly schema: typeof MODEL_SELECT_SCHEMA;
  readonly kind: ModelSelectionKind;
  readonly chosenId: string;
  readonly fallbackIds: readonly string[];
  readonly confidence: number;
  readonly reason: string;
  readonly source: ModelSelectionSource;
  readonly advisorId?: string;
  readonly fallback?: string;
}

function visionObject(value: unknown, path: string): UnknownRecord {
  if (!isPlainObject(value)) visionFail(path, 'must be an object');
  return value as UnknownRecord;
}

function visionKeys(record: UnknownRecord, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) visionFail(path, `carries unknown field ${key}`);
  }
}

function visionFail(path: string, message: string): never {
  specFail(`invalid-annotation:${path}: ${message}`);
}

function visionString(value: unknown, path: string, maxChars: number): string {
  if (typeof value !== 'string') visionFail(path, 'must be a string');
  const text = value as string;
  if (text.trim().length === 0) visionFail(path, 'must not be empty');
  if (text.length > maxChars * 8) visionFail(path, 'is too long');
  return clipCodePoints(text, maxChars);
}

function visionBound(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    visionFail(path, 'must be a non-negative finite number');
  }
  return value as number;
}

function normalizeVisionBox(raw: unknown, path: string): VisionBox {
  const box = visionObject(raw, path);
  visionKeys(box, ['x', 'y', 'width', 'height'], path);
  return Object.freeze({
    x: visionBound(box.x, `${path}.x`),
    y: visionBound(box.y, `${path}.y`),
    width: visionBound(box.width, `${path}.width`),
    height: visionBound(box.height, `${path}.height`),
  });
}

function normalizeVisionRegion(raw: unknown, path: string): VisionRegion {
  const region = visionObject(raw, path);
  visionKeys(region, ['label', 'box'], path);
  const label = visionString(region.label, `${path}.label`, VISION_LIMITS.labelChars);
  return Object.freeze({ label, box: normalizeVisionBox(region.box, `${path}.box`) });
}

function normalizeVisionRegions(raw: unknown, path: string): readonly VisionRegion[] {
  if (!Array.isArray(raw)) visionFail(path, 'must be an array');
  const items = raw as readonly unknown[];
  if (items.length === 0) visionFail(path, 'must not be empty');
  if (items.length > VISION_LIMITS.regions) visionFail(path, 'has too many items');
  return Object.freeze(items.map((item, index) => normalizeVisionRegion(item, `${path}[${index}]`)));
}

/**
 * Normalize a provider annotation into the closed `operon.vision.annotation/1`
 * shape. Every rejection message starts with `invalid-annotation:<path>`, the
 * reason a registry surfaces to a host instead of an exception.
 */
export function normalizeVisionAnnotation(input: unknown): VisionAnnotation {
  const record = visionObject(input, 'annotation');
  visionKeys(record, [
    'schema', 'providerId', 'capabilities', 'caption', 'ocr', 'labels',
    'regions', 'grounding', 'confidence',
  ], 'annotation');
  if (record.schema !== VISION_ANNOTATION_SCHEMA) visionFail('schema', `must be ${VISION_ANNOTATION_SCHEMA}`);
  const providerId = visionString(record.providerId, 'providerId', VISION_LIMITS.providerIdChars);
  if (!Array.isArray(record.capabilities) || record.capabilities.length === 0) {
    visionFail('capabilities', 'must be a non-empty array');
  }
  if (record.capabilities.length > VISION_CAPABILITIES.length) visionFail('capabilities', 'has too many items');
  const capabilities: VisionCapability[] = [];
  for (const capability of record.capabilities) {
    if (typeof capability !== 'string' || !(VISION_CAPABILITIES as readonly string[]).includes(capability)) {
      visionFail('capabilities', `unknown capability ${String(capability)}`);
    }
    if (capabilities.includes(capability as VisionCapability)) visionFail('capabilities', `duplicate capability ${capability}`);
    capabilities.push(capability as VisionCapability);
  }
  const normalized: {
    schema: typeof VISION_ANNOTATION_SCHEMA;
    providerId: string;
    capabilities: readonly VisionCapability[];
    caption?: string;
    ocr?: readonly VisionOcrItem[];
    labels?: readonly string[];
    regions?: readonly VisionRegion[];
    grounding?: readonly VisionRegion[];
    confidence?: number;
  } = {
    schema: VISION_ANNOTATION_SCHEMA,
    providerId,
    capabilities: Object.freeze(capabilities),
  };
  let content = false;
  if (record.caption !== undefined) {
    normalized.caption = visionString(record.caption, 'caption', VISION_LIMITS.captionChars);
    content = true;
  }
  if (record.ocr !== undefined) {
    if (!Array.isArray(record.ocr)) visionFail('ocr', 'must be an array');
    const items = record.ocr as readonly unknown[];
    if (items.length === 0) visionFail('ocr', 'must not be empty');
    if (items.length > VISION_LIMITS.ocrItems) visionFail('ocr', 'has too many items');
    normalized.ocr = Object.freeze(items.map((item, index) => {
      const path = `ocr[${index}]`;
      const entry = visionObject(item, path);
      visionKeys(entry, ['text', 'box'], path);
      const text = visionString(entry.text, `${path}.text`, VISION_LIMITS.ocrTextChars);
      return Object.freeze(entry.box === undefined ? { text } : { text, box: normalizeVisionBox(entry.box, `${path}.box`) });
    }));
    content = true;
  }
  if (record.labels !== undefined) {
    if (!Array.isArray(record.labels)) visionFail('labels', 'must be an array');
    const items = record.labels as readonly unknown[];
    if (items.length === 0) visionFail('labels', 'must not be empty');
    if (items.length > VISION_LIMITS.labels) visionFail('labels', 'has too many items');
    normalized.labels = Object.freeze(items.map((item, index) => visionString(
      item, `labels[${index}]`, VISION_LIMITS.labelChars,
    )));
    content = true;
  }
  if (record.regions !== undefined) {
    normalized.regions = normalizeVisionRegions(record.regions, 'regions');
    content = true;
  }
  if (record.grounding !== undefined) {
    normalized.grounding = normalizeVisionRegions(record.grounding, 'grounding');
    content = true;
  }
  if (!content) visionFail('annotation', 'needs at least one content field');
  if (record.confidence !== undefined) {
    const confidence = record.confidence;
    if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      visionFail('confidence', 'must be a number in [0, 1]');
    }
    normalized.confidence = confidence as number;
  }
  return Object.freeze(normalized);
}

function normalizeVisionTasks(raw: unknown): readonly VisionCapability[] {
  if (raw === undefined) return Object.freeze(['caption'] as VisionCapability[]);
  if (!Array.isArray(raw) || raw.length === 0) visionFail('request.tasks', 'must be a non-empty array');
  const tasks: VisionCapability[] = [];
  for (const task of raw) {
    if (typeof task !== 'string' || !(VISION_CAPABILITIES as readonly string[]).includes(task)) {
      visionFail('request.tasks', `unknown capability ${String(task)}`);
    }
    if (tasks.includes(task as VisionCapability)) visionFail('request.tasks', `duplicate capability ${task}`);
    tasks.push(task as VisionCapability);
  }
  return Object.freeze(tasks);
}

/** Normalize a vision request; a missing request asks for `['caption']`. */
export function normalizeVisionRequest(input: unknown): VisionRequest {
  if (input === undefined) return Object.freeze({ tasks: Object.freeze(['caption'] as VisionCapability[]) });
  const record = visionObject(input, 'request');
  visionKeys(record, ['tasks', 'maxTokens', 'locale'], 'request');
  const tasks = normalizeVisionTasks(record.tasks);
  const normalized: {
    tasks: readonly VisionCapability[];
    maxTokens?: number;
    locale?: string;
  } = { tasks };
  if (record.maxTokens !== undefined) {
    const maxTokens = record.maxTokens;
    if (!Number.isInteger(maxTokens) || (maxTokens as number) < 1 || (maxTokens as number) > VISION_LIMITS.maxTokens) {
      visionFail('request.maxTokens', `must be an integer in [1, ${VISION_LIMITS.maxTokens}]`);
    }
    normalized.maxTokens = maxTokens as number;
  }
  if (record.locale !== undefined) {
    normalized.locale = visionString(record.locale, 'request.locale', VISION_LIMITS.localeChars);
  }
  return Object.freeze(normalized);
}

function normalizeVisionImage(raw: unknown, path: string): VisionImageInput {
  const record = visionObject(raw, path);
  visionKeys(record, ['kind', 'source', 'mediaType'], path);
  if (record.kind !== 'image') visionFail(`${path}.kind`, 'must be image');
  const sourceRecord = visionObject(record.source, `${path}.source`);
  visionKeys(sourceRecord, ['path', 'url', 'bytes'], `${path}.source`);
  const present = (['path', 'url', 'bytes'] as const).filter((key) => sourceRecord[key] !== undefined);
  if (present.length !== 1) visionFail(`${path}.source`, 'must carry exactly one of path, url or bytes');
  const source: { path?: string; url?: string; bytes?: Uint8Array } = {};
  if (sourceRecord.path !== undefined) {
    source.path = visionString(sourceRecord.path, `${path}.source.path`, VISION_LIMITS.pathChars);
  }
  if (sourceRecord.url !== undefined) {
    const url = visionString(sourceRecord.url, `${path}.source.url`, VISION_LIMITS.urlChars);
    if (!/^(?:https?:\/\/|data:image\/)/.test(url)) visionFail(`${path}.source.url`, 'must be http(s) or a data image URL');
    source.url = url;
  }
  if (sourceRecord.bytes !== undefined) {
    if (!(sourceRecord.bytes instanceof Uint8Array)) visionFail(`${path}.source.bytes`, 'must be a Uint8Array');
    const bytes = sourceRecord.bytes as Uint8Array;
    if (bytes.length === 0) visionFail(`${path}.source.bytes`, 'must not be empty');
    if (bytes.length > VISION_LIMITS.maxImageBytes) visionFail(`${path}.source.bytes`, 'is too large');
    source.bytes = Uint8Array.from(bytes);
  }
  const image: { kind: 'image'; source: VisionImageSource; mediaType?: string } = {
    kind: 'image',
    source: Object.freeze(source),
  };
  if (record.mediaType !== undefined) {
    image.mediaType = visionString(record.mediaType, `${path}.mediaType`, VISION_LIMITS.mediaTypeChars);
  }
  return Object.freeze(image);
}

/** Normalize a single image or a bounded sequence of keyframes. */
export function normalizeVisionInput(input: unknown): VisionInput {
  const record = visionObject(input, 'input');
  if (record.kind === 'image') return normalizeVisionImage(input, 'input');
  if (record.kind !== 'frames') visionFail('input.kind', 'must be image or frames');
  visionKeys(record, ['kind', 'frames', 'timestamps'], 'input');
  if (!Array.isArray(record.frames)) visionFail('input.frames', 'must be an array');
  const rawFrames = record.frames as readonly unknown[];
  if (rawFrames.length === 0) visionFail('input.frames', 'must not be empty');
  if (rawFrames.length > VISION_LIMITS.maxFrames) visionFail('input.frames', 'has too many frames');
  const frames = Object.freeze(rawFrames.map((frame, index) => normalizeVisionImage(frame, `input.frames[${index}]`)));
  const normalized: {
    kind: 'frames';
    frames: readonly VisionImageInput[];
    timestamps?: readonly number[];
  } = { kind: 'frames', frames };
  if (record.timestamps !== undefined) {
    if (!Array.isArray(record.timestamps)) visionFail('input.timestamps', 'must be an array');
    if (record.timestamps.length !== frames.length) visionFail('input.timestamps', 'must match the frames length');
    const timestamps = record.timestamps.map((value, index) => {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        visionFail(`input.timestamps[${index}]`, 'must be a non-negative finite number');
      }
      return value as number;
    });
    normalized.timestamps = Object.freeze(timestamps);
  }
  return Object.freeze(normalized);
}

function modelFail(message: string): never {
  specFail(`model selection ${message}`);
}

function modelIdentifier(value: unknown, what: string, maxChars: number): string {
  if (typeof value !== 'string') modelFail(`${what} must be a string`);
  const text = value as string;
  if (text.trim().length === 0) modelFail(`${what} must not be empty`);
  if (text.length > maxChars) modelFail(`${what} must be at most ${maxChars} characters`);
  return text;
}

function modelNumber(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    modelFail(`${what} must be a non-negative finite number`);
  }
  return value as number;
}

function modelCapabilities(value: unknown, what: string): readonly string[] {
  if (!Array.isArray(value)) modelFail(`${what} must be an array`);
  const items = value as readonly unknown[];
  if (items.length > MODEL_SELECTION_LIMITS.maxCapabilities) modelFail(`${what} has too many items`);
  const out: string[] = [];
  for (const item of items) {
    const text = modelIdentifier(item, what, MODEL_SELECTION_LIMITS.capabilityChars);
    if (out.includes(text)) modelFail(`${what} contains duplicate capability ${text}`);
    out.push(text);
  }
  return Object.freeze(out);
}

function normalizeModelCandidate(raw: unknown, index: number): ModelCandidate {
  const path = `candidates[${index}]`;
  const record = specObject(raw, path);
  specKeys(record, [
    'id', 'modelId', 'available', 'costTier', 'qualityTier', 'latencyMs',
    'capabilities', 'remote',
  ], path);
  const id = modelIdentifier(record.id, `${path}.id`, MODEL_SELECTION_LIMITS.idChars);
  const modelId = modelIdentifier(record.modelId, `${path}.modelId`, MODEL_SELECTION_LIMITS.idChars);
  if (typeof record.available !== 'boolean') modelFail(`${path}.available must be a boolean`);
  if (typeof record.remote !== 'boolean') modelFail(`${path}.remote must be a boolean`);
  return Object.freeze({
    id,
    modelId,
    available: record.available as boolean,
    costTier: modelNumber(record.costTier, `${path}.costTier`),
    qualityTier: modelNumber(record.qualityTier, `${path}.qualityTier`),
    latencyMs: modelNumber(record.latencyMs, `${path}.latencyMs`),
    capabilities: modelCapabilities(record.capabilities, `${path}.capabilities`),
    remote: record.remote as boolean,
  });
}

function normalizeModelConstraints(raw: unknown): ModelConstraints | undefined {
  if (raw === undefined) return undefined;
  const record = specObject(raw, 'model selection constraints');
  specKeys(record, [
    'offline', 'maxLatencyMs', 'minQualityTier', 'maxCostTier',
    'requiredCapabilities', 'needOcr', 'needCaption', 'maxCandidates',
  ], 'model selection constraints');
  const constraints: {
    offline?: boolean;
    maxLatencyMs?: number;
    minQualityTier?: number;
    maxCostTier?: number;
    requiredCapabilities?: readonly string[];
    needOcr?: boolean;
    needCaption?: boolean;
    maxCandidates?: number;
  } = {};
  for (const key of ['offline', 'needOcr', 'needCaption'] as const) {
    const value = record[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') modelFail(`constraints.${key} must be a boolean`);
    constraints[key] = value as boolean;
  }
  for (const key of ['maxLatencyMs', 'minQualityTier', 'maxCostTier'] as const) {
    const value = record[key];
    if (value === undefined) continue;
    constraints[key] = modelNumber(value, `constraints.${key}`);
  }
  if (record.requiredCapabilities !== undefined) {
    constraints.requiredCapabilities = modelCapabilities(
      record.requiredCapabilities, 'constraints.requiredCapabilities',
    );
  }
  if (record.maxCandidates !== undefined) {
    const maxCandidates = record.maxCandidates;
    if (!Number.isInteger(maxCandidates) || (maxCandidates as number) < 1
      || (maxCandidates as number) > MODEL_SELECTION_LIMITS.hardMaxCandidates) {
      modelFail(`constraints.maxCandidates must be an integer in [1, ${MODEL_SELECTION_LIMITS.hardMaxCandidates}]`);
    }
    constraints.maxCandidates = maxCandidates as number;
  }
  return Object.freeze(constraints);
}

function normalizeModelFeatures(raw: unknown): ModelFeatures | undefined {
  if (raw === undefined) return undefined;
  const record = specObject(raw, 'model selection features');
  const keys = Object.keys(record);
  if (keys.length > MODEL_SELECTION_LIMITS.maxFeatures) modelFail('features has too many entries');
  const out: Record<string, string | number | boolean> = {};
  for (const key of keys) {
    if (key.trim().length === 0 || key.length > MODEL_SELECTION_LIMITS.featureKeyChars) {
      modelFail('features keys must be non-empty and short');
    }
    const value = record[key];
    if (typeof value === 'string') {
      if (value.length > MODEL_SELECTION_LIMITS.featureValueChars) modelFail(`features.${key} is too long`);
      out[key] = value;
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) modelFail(`features.${key} must be finite`);
      out[key] = value;
    } else if (typeof value === 'boolean') {
      out[key] = value;
    } else {
      modelFail(`features.${key} must be a string, number or boolean`);
    }
  }
  return Object.freeze(out);
}

/** Normalize a dynamic model-selection request (`operon.model.select/1`). */
export function normalizeModelSelectionRequest(input: unknown): ModelSelectionRequest {
  const record = specObject(input, 'model selection request');
  specKeys(record, ['kind', 'candidates', 'features', 'constraints'], 'model selection request');
  if (typeof record.kind !== 'string' || !(MODEL_SELECTION_KINDS as readonly string[]).includes(record.kind)) {
    modelFail(`request kind must be one of ${MODEL_SELECTION_KINDS.join(', ')}`);
  }
  const kind = record.kind as ModelSelectionKind;
  const constraints = normalizeModelConstraints(record.constraints);
  const features = normalizeModelFeatures(record.features);
  if (!Array.isArray(record.candidates)) modelFail('request candidates must be an array');
  const rawCandidates = record.candidates as readonly unknown[];
  if (rawCandidates.length === 0) modelFail('request candidates must not be empty (empty-candidates)');
  const limit = constraints?.maxCandidates ?? MODEL_SELECTION_LIMITS.maxCandidates;
  if (rawCandidates.length > limit) modelFail(`request has too many candidates (too-many-candidates > ${limit})`);
  const candidates = rawCandidates.map((raw, index) => normalizeModelCandidate(raw, index));
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.id)) modelFail(`request has duplicate candidate id ${candidate.id} (duplicate-id)`);
    seen.add(candidate.id);
  }
  return Object.freeze({
    kind,
    candidates: Object.freeze(candidates),
    ...(features === undefined ? {} : { features }),
    ...(constraints === undefined ? {} : { constraints }),
  });
}

/** Normalize a model-selection plan (`operon.model.select/1`). */
export function normalizeModelSelectionPlan(input: unknown): ModelSelectionPlan {
  const record = specObject(input, 'model selection plan');
  specKeys(record, [
    'schema', 'kind', 'chosenId', 'fallbackIds', 'confidence', 'reason',
    'source', 'advisorId', 'fallback',
  ], 'model selection plan');
  if (record.schema !== MODEL_SELECT_SCHEMA) modelFail(`plan schema must be ${MODEL_SELECT_SCHEMA}`);
  if (typeof record.kind !== 'string' || !(MODEL_SELECTION_KINDS as readonly string[]).includes(record.kind)) {
    modelFail(`plan kind must be one of ${MODEL_SELECTION_KINDS.join(', ')}`);
  }
  if (typeof record.source !== 'string' || !(MODEL_SELECTION_SOURCES as readonly string[]).includes(record.source)) {
    modelFail(`plan source must be one of ${MODEL_SELECTION_SOURCES.join(', ')}`);
  }
  const chosenId = modelIdentifier(record.chosenId, 'plan chosenId', MODEL_SELECTION_LIMITS.idChars);
  if (!Array.isArray(record.fallbackIds)) modelFail('plan fallbackIds must be an array');
  const rawFallbacks = record.fallbackIds as readonly unknown[];
  if (rawFallbacks.length > MODEL_SELECTION_LIMITS.hardMaxCandidates) modelFail('plan fallbackIds has too many items');
  const fallbackIds: string[] = [];
  for (const item of rawFallbacks) {
    const id = modelIdentifier(item, 'plan fallbackIds', MODEL_SELECTION_LIMITS.idChars);
    if (id === chosenId) modelFail('plan fallbackIds must not include chosenId');
    if (fallbackIds.includes(id)) modelFail(`plan fallbackIds repeats ${id}`);
    fallbackIds.push(id);
  }
  const confidence = record.confidence;
  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    modelFail('plan confidence must be a number in [0, 1]');
  }
  const reason = clipCodePoints(
    modelIdentifier(record.reason, 'plan reason', MODEL_SELECTION_LIMITS.reasonChars),
    MODEL_SELECTION_LIMITS.reasonChars,
  );
  const plan: {
    schema: typeof MODEL_SELECT_SCHEMA;
    kind: ModelSelectionKind;
    chosenId: string;
    fallbackIds: readonly string[];
    confidence: number;
    reason: string;
    source: ModelSelectionSource;
    advisorId?: string;
    fallback?: string;
  } = {
    schema: MODEL_SELECT_SCHEMA,
    kind: record.kind as ModelSelectionKind,
    chosenId,
    fallbackIds: Object.freeze(fallbackIds),
    confidence: confidence as number,
    reason,
    source: record.source as ModelSelectionSource,
  };
  if (record.advisorId !== undefined) {
    plan.advisorId = modelIdentifier(record.advisorId, 'plan advisorId', MODEL_SELECTION_LIMITS.idChars);
  }
  if (record.fallback !== undefined) {
    plan.fallback = modelIdentifier(record.fallback, 'plan fallback', MODEL_SELECTION_LIMITS.fallbackChars);
  }
  return Object.freeze(plan);
}

// ── Skill document diagnostics and rewrite contract ──────────────────────
// Contract `operon.skill.rewrite/1`. The closed diagnostic vocabulary names
// every Skill2Skills document defect exactly once; the normalizers reject a
// malformed rewrite plan or a rewrite result that renames the skill.

export const SKILL_REWRITE_SCHEMA = 'operon.skill.rewrite/1' as const;
export const SKILL2SKILLS_OPERATIONS = Object.freeze([
  'validate', 'fix', 'optimize', 'extend', 'import',
] as const);
export const SKILL_REWRITE_OPERATIONS = Object.freeze(['optimize', 'extend'] as const);

export const SKILL_DOC_DIAGNOSTICS = Object.freeze([
  'E_SKILL_DOC_FRONTMATTER',
  'E_SKILL_DOC_NAME',
  'E_SKILL_DOC_DESCRIPTION',
  'E_SKILL_DOC_DESCRIPTION_LENGTH',
  'E_SKILL_DOC_STEPS',
  'E_SKILL_DOC_STEP_NUMBERING',
  'E_SKILL_DOC_DUPLICATE_STEP',
  'E_SKILL_DOC_FENCE',
  'E_SKILL_DOC_CODE_SYNTAX',
  'E_SKILL_DOC_DANGEROUS',
  'E_SKILL_DOC_LINK',
  'E_SKILL_DOC_SCRIPT_MISSING',
  'E_SKILL_DOC_DEPENDENCY',
  'E_SKILL_DOC_FILE_PATH',
  'E_SKILL_DOC_EMPTY_SECTION',
  'E_SKILL_DOC_WHITESPACE',
  'E_SKILL_DOC_TOO_LONG',
  'E_SKILL_DOC_HEADING_LEVEL',
  'E_SKILL_DOC_CODE_LANGUAGE',
  'E_SKILL_DOC_INJECTION_INSTRUCTION',
  'E_SKILL_DOC_INJECTION_ROLE',
  'E_SKILL_DOC_INJECTION_HIDDEN',
  'E_SKILL_DOC_INJECTION_SCRIPT',
  'E_SKILL_DOC_INJECTION_TOOL',
] as const);
export const SKILL_DOC_SEVERITIES = Object.freeze(['error', 'warning'] as const);

export const SKILL_REWRITE_ERRORS = Object.freeze({
  INPUT: 'E_SKILL_REWRITE_INPUT',
  PROVIDER: 'E_SKILL_REWRITE_PROVIDER',
  REWRITER: 'E_SKILL_REWRITER',
  NAME: 'E_SKILL_REWRITE_NAME',
  DIAGNOSTICS: 'E_SKILL_REWRITE_DIAGNOSTICS',
  SYNTAX: 'E_SKILL_REWRITE_SYNTAX',
  DANGEROUS: 'E_SKILL_REWRITE_DANGEROUS',
  EXTENSION: 'E_SKILL_REWRITE_EXTENSION',
  TRACE: 'E_SKILL_REWRITE_TRACE',
  PLAN: 'E_SKILL_REWRITE_PLAN',
} as const);

export const SKILL_REWRITE_LIMITS = Object.freeze({
  nameChars: 64,
  instructionChars: 2000,
  textChars: 200000,
  fileCount: 64,
  filePathChars: 256,
  fileContentChars: 200000,
  diagnostics: 64,
  maxSteps: 64,
} as const);

export type Skill2SkillsOperation = (typeof SKILL2SKILLS_OPERATIONS)[number];
export type SkillRewriteOperation = (typeof SKILL_REWRITE_OPERATIONS)[number];
export type SkillDocDiagnosticCode = (typeof SKILL_DOC_DIAGNOSTICS)[number];
export type SkillDocSeverity = (typeof SKILL_DOC_SEVERITIES)[number];

export interface SkillDocDiagnostic {
  readonly code: SkillDocDiagnosticCode;
  readonly severity: SkillDocSeverity;
  readonly path?: string;
}

export interface SkillRewritePlan {
  readonly schema: typeof SKILL_REWRITE_SCHEMA;
  readonly operation: SkillRewriteOperation;
  readonly skillName: string;
  readonly diagnostics: readonly SkillDocDiagnostic[];
  readonly instruction?: string;
  readonly maxChars: number;
  readonly maxSteps: number;
}

export interface SkillRewriteFile {
  readonly path: string;
  readonly content: string;
}

export interface SkillRewriteResult {
  readonly schema: typeof SKILL_REWRITE_SCHEMA;
  readonly skillName: string;
  readonly text: string;
  readonly files?: readonly SkillRewriteFile[];
}

const SKILL_REWRITE_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function rewriteFail(message: string): never {
  specFail(`skill rewrite ${message}`);
}

function rewriteSkillName(value: unknown, what: string): string {
  if (typeof value !== 'string') rewriteFail(`${what} must be a string`);
  const name = value as string;
  if (name.length === 0 || name.length > SKILL_REWRITE_LIMITS.nameChars) {
    rewriteFail(`${what} must be 1..${SKILL_REWRITE_LIMITS.nameChars} characters`);
  }
  if (!SKILL_REWRITE_NAME_PATTERN.test(name)) {
    rewriteFail(`${what} must be lowercase alphanumerics joined by single hyphens`);
  }
  return name;
}

function rewriteSafePath(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0) rewriteFail(`${what} must be a non-empty path`);
  const path = value as string;
  if (path.length > SKILL_REWRITE_LIMITS.filePathChars) rewriteFail(`${what} is too long`);
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0')) {
    rewriteFail(`${what} must be a relative POSIX path`);
  }
  const segments = path.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    rewriteFail(`${what} must not contain empty, . or .. segments`);
  }
  return path;
}

function normalizeSkillRewriteFiles(value: unknown): readonly SkillRewriteFile[] {
  if (!Array.isArray(value)) rewriteFail('files must be an array');
  const items = value as readonly unknown[];
  if (items.length > SKILL_REWRITE_LIMITS.fileCount) rewriteFail('files has too many entries');
  const seen = new Set<string>();
  const files = items.map((raw, index) => {
    const path = `files[${index}]`;
    const record = specObject(raw, `skill rewrite ${path}`);
    specKeys(record, ['path', 'content'], `skill rewrite ${path}`);
    const filePath = rewriteSafePath(record.path, `${path}.path`);
    if (seen.has(filePath)) rewriteFail(`${path}.path repeats ${filePath}`);
    seen.add(filePath);
    const content = specText(record.content, `${path}.content`, SKILL_REWRITE_LIMITS.fileContentChars, true);
    if (content.length > SKILL_REWRITE_LIMITS.fileContentChars) rewriteFail(`${path}.content is too long`);
    return Object.freeze({ path: filePath, content });
  });
  return Object.freeze(files);
}

function normalizeSkillDocDiagnostic(raw: unknown, index: number): SkillDocDiagnostic {
  const path = `diagnostics[${index}]`;
  const record = specObject(raw, `skill rewrite ${path}`);
  specKeys(record, ['code', 'severity', 'path'], `skill rewrite ${path}`);
  if (typeof record.code !== 'string' || !(SKILL_DOC_DIAGNOSTICS as readonly string[]).includes(record.code)) {
    rewriteFail(`${path}.code must be one of SKILL_DOC_DIAGNOSTICS`);
  }
  if (typeof record.severity !== 'string'
    || !(SKILL_DOC_SEVERITIES as readonly string[]).includes(record.severity)) {
    rewriteFail(`${path}.severity must be one of ${SKILL_DOC_SEVERITIES.join(', ')}`);
  }
  const diagnostic: {
    code: SkillDocDiagnosticCode;
    severity: SkillDocSeverity;
    path?: string;
  } = {
    code: record.code as SkillDocDiagnosticCode,
    severity: record.severity as SkillDocSeverity,
  };
  if (record.path !== undefined) {
    const value = specText(record.path, `${path}.path`, SKILL_REWRITE_LIMITS.filePathChars, true);
    if (value.length > SKILL_REWRITE_LIMITS.filePathChars) rewriteFail(`${path}.path is too long`);
    diagnostic.path = value;
  }
  return Object.freeze(diagnostic);
}

/** Normalize a Skill2Skills rewrite plan (`operon.skill.rewrite/1`). */
export function normalizeSkillRewritePlan(input: unknown): SkillRewritePlan {
  const record = specObject(input, 'skill rewrite plan');
  specKeys(record, [
    'schema', 'operation', 'skillName', 'diagnostics', 'instruction', 'maxChars', 'maxSteps',
  ], 'skill rewrite plan');
  if (record.schema !== SKILL_REWRITE_SCHEMA) rewriteFail(`plan schema must be ${SKILL_REWRITE_SCHEMA}`);
  if (typeof record.operation !== 'string'
    || !(SKILL_REWRITE_OPERATIONS as readonly string[]).includes(record.operation)) {
    rewriteFail(`plan operation must be one of ${SKILL_REWRITE_OPERATIONS.join(', ')}`);
  }
  const skillName = rewriteSkillName(record.skillName, 'plan skillName');
  if (!Array.isArray(record.diagnostics)) rewriteFail('plan diagnostics must be an array');
  const rawDiagnostics = record.diagnostics as readonly unknown[];
  if (rawDiagnostics.length > SKILL_REWRITE_LIMITS.diagnostics) {
    rewriteFail('plan diagnostics has too many entries');
  }
  const diagnostics = Object.freeze(rawDiagnostics.map(normalizeSkillDocDiagnostic));
  const maxChars = record.maxChars === undefined ? SKILL_REWRITE_LIMITS.textChars : record.maxChars;
  if (typeof maxChars !== 'number' || !Number.isInteger(maxChars)
    || maxChars < 1 || maxChars > SKILL_REWRITE_LIMITS.textChars) {
    rewriteFail(`plan maxChars must be an integer in [1, ${SKILL_REWRITE_LIMITS.textChars}]`);
  }
  const maxSteps = record.maxSteps === undefined ? SKILL_REWRITE_LIMITS.maxSteps : record.maxSteps;
  if (typeof maxSteps !== 'number' || !Number.isInteger(maxSteps)
    || maxSteps < 1 || maxSteps > SKILL_REWRITE_LIMITS.maxSteps) {
    rewriteFail(`plan maxSteps must be an integer in [1, ${SKILL_REWRITE_LIMITS.maxSteps}]`);
  }
  const plan: {
    schema: typeof SKILL_REWRITE_SCHEMA;
    operation: SkillRewriteOperation;
    skillName: string;
    diagnostics: readonly SkillDocDiagnostic[];
    instruction?: string;
    maxChars: number;
    maxSteps: number;
  } = {
    schema: SKILL_REWRITE_SCHEMA,
    operation: record.operation as SkillRewriteOperation,
    skillName,
    diagnostics,
    maxChars,
    maxSteps,
  };
  if (record.instruction !== undefined) {
    const instruction = specText(record.instruction, 'plan instruction', SKILL_REWRITE_LIMITS.instructionChars, true);
    if (instruction.length > SKILL_REWRITE_LIMITS.instructionChars) rewriteFail('plan instruction is too long');
    plan.instruction = instruction;
  }
  return Object.freeze(plan);
}

/** Normalize a rewrite result, refusing a changed skill name when checked. */
export function normalizeSkillRewriteResult(
  input: unknown,
  options: { readonly expectedName?: string } = {},
): SkillRewriteResult {
  if (!isPlainObject(options)) rewriteFail('result options must be an object');
  const optionKeys = Object.keys(options);
  if (optionKeys.some((key) => key !== 'expectedName')) rewriteFail('result options carry an unknown field');
  let expectedName: string | undefined;
  if (options.expectedName !== undefined) {
    expectedName = rewriteSkillName(options.expectedName, 'result expectedName');
  }
  const record = specObject(input, 'skill rewrite result');
  specKeys(record, ['schema', 'skillName', 'text', 'files'], 'skill rewrite result');
  if (record.schema !== SKILL_REWRITE_SCHEMA) rewriteFail(`result schema must be ${SKILL_REWRITE_SCHEMA}`);
  const skillName = rewriteSkillName(record.skillName, 'result skillName');
  if (expectedName !== undefined && skillName !== expectedName) {
    rewriteFail(`result renamed the skill from ${expectedName} to ${skillName}`);
  }
  if (typeof record.text !== 'string') rewriteFail('result text must be a string');
  const text = record.text as string;
  if (text.trim().length === 0) rewriteFail('result text must not be empty');
  if (text.length > SKILL_REWRITE_LIMITS.textChars) rewriteFail('result text is too long');
  const result: {
    schema: typeof SKILL_REWRITE_SCHEMA;
    skillName: string;
    text: string;
    files?: readonly SkillRewriteFile[];
  } = { schema: SKILL_REWRITE_SCHEMA, skillName, text };
  if (record.files !== undefined) result.files = normalizeSkillRewriteFiles(record.files);
  return Object.freeze(result);
}

// ── Resource2Skill distill candidate contract ────────────────────────────
// Contracts `operon.skill.distill/1` and `operon.resource2skill.wiki/1`.
// The vocabularies are closed: five resource kinds, five evidence locator
// kinds, five precedence-ordered acceptance gates, two distill kinds and two
// verification marks. `normalizeSkillDistillCandidate` is the only door a
// distilled candidate passes through: it rejects malformed shapes with
// TypeError and returns a deep-frozen candidate whose name already obeys the
// Agent Skills frontmatter pattern.

export const SKILL_DISTILL_SCHEMA = 'operon.skill.distill/1' as const;
export const RESOURCE2SKILL_WIKI_SCHEMA = 'operon.resource2skill.wiki/1' as const;
export const RESOURCE2SKILL_KINDS = Object.freeze([
  'article', 'repository', 'video', 'artifact', 'api',
] as const);
export const RESOURCE2SKILL_EVIDENCE_KINDS = Object.freeze([
  'paragraph', 'file', 'frame', 'annotation', 'operation',
] as const);
export const SKILL_ACCEPT_GATES = Object.freeze([
  'completeness', 'provenance', 'deduplication', 'modality-consistency', 'structural-executability',
] as const);
export const SKILL_DISTILL_KINDS = Object.freeze(['executable', 'reference'] as const);
export const SKILL_DISTILL_VERIFICATIONS = Object.freeze(['verified', 'unverified-code'] as const);

export const RESOURCE2SKILL_ERRORS = Object.freeze({
  SOURCE: 'E_RESOURCE_SOURCE',
  TIMEOUT: 'E_RESOURCE2SKILL_TIMEOUT',
  PROVIDER: 'E_SKILL_DISTILL_PROVIDER',
  CANDIDATE: 'E_SKILL_DISTILL_CANDIDATE',
} as const);

export const SKILL_ACCEPT_ERRORS = Object.freeze({
  COMPLETENESS: 'E_ACCEPT_COMPLETENESS',
  PROVENANCE: 'E_ACCEPT_PROVENANCE',
  DEDUPLICATION: 'E_ACCEPT_DEDUPLICATION',
  MODALITY: 'E_ACCEPT_MODALITY',
  EXECUTABILITY: 'E_ACCEPT_EXECUTABILITY',
} as const);

export const SKILL_DISTILL_LIMITS = Object.freeze({
  nameChars: 64,
  descriptionChars: 1024,
  whenToUseChars: 512,
  steps: 64,
  stepChars: 1024,
  codeBlocks: 16,
  codeChars: 32768,
  languages: 16,
  tags: 32,
  tagChars: 64,
  domainSegments: 8,
  domainSegmentChars: 64,
  evidenceRefs: 32,
  locatorChars: 256,
  operations: 128,
  operationIdChars: 128,
} as const);

export type Resource2SkillKind = (typeof RESOURCE2SKILL_KINDS)[number];
export type ResourceEvidenceKind = (typeof RESOURCE2SKILL_EVIDENCE_KINDS)[number];
export type SkillAcceptGate = (typeof SKILL_ACCEPT_GATES)[number];
export type SkillDistillKind = (typeof SKILL_DISTILL_KINDS)[number];
export type SkillDistillVerification = (typeof SKILL_DISTILL_VERIFICATIONS)[number];

export interface SkillDistillStep {
  readonly description: string;
  readonly evidence?: readonly string[];
}

export interface SkillDistillCodeBlock {
  readonly language: string;
  readonly source: string;
  readonly evidence?: readonly string[];
}

export interface SkillDistillCandidate {
  readonly schema: typeof SKILL_DISTILL_SCHEMA;
  readonly name: string;
  readonly description: string;
  readonly whenToUse?: string;
  readonly kind: SkillDistillKind;
  readonly tags?: readonly string[];
  readonly domainPath?: readonly string[];
  readonly steps: readonly SkillDistillStep[];
  readonly codeBlocks?: readonly SkillDistillCodeBlock[];
  readonly visual?: boolean;
  readonly operations?: readonly string[];
}

const SKILL_DISTILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SKILL_DISTILL_LANGUAGE_PATTERN = /^[A-Za-z0-9.+#_-]+$/;
const SKILL_DISTILL_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;
const SKILL_DISTILL_OPERATION_PATTERN = /^[A-Za-z0-9._:/-]+$/;

function distillFail(message: string): never {
  specFail(`skill distill ${message}`);
}

function distillTrimmed(value: unknown, what: string, maxChars: number): string {
  if (typeof value !== 'string') distillFail(`${what} must be a string`);
  const text = (value as string).trim();
  if (text.length === 0) distillFail(`${what} must not be empty`);
  if (text.length > maxChars) distillFail(`${what} exceeds ${String(maxChars)} characters`);
  return text;
}

function distillEvidenceRefs(value: unknown, what: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) distillFail(`${what} must be a non-empty array`);
  if (value.length > SKILL_DISTILL_LIMITS.evidenceRefs) distillFail(`${what} has too many entries`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') distillFail(`${what} entries must be strings`);
    const text = (item as string).trim();
    if (text.length === 0 || text.length > SKILL_DISTILL_LIMITS.locatorChars) {
      distillFail(`${what} entries must be 1..${String(SKILL_DISTILL_LIMITS.locatorChars)} characters`);
    }
    out.push(text);
  }
  return Object.freeze(out);
}

/** Normalize a distilled candidate; rejects every malformed shape with TypeError. */
export function normalizeSkillDistillCandidate(input: unknown): SkillDistillCandidate {
  const record = specObject(input, 'skill distill candidate');
  specKeys(record, [
    'schema', 'name', 'description', 'whenToUse', 'kind', 'tags', 'domainPath',
    'steps', 'codeBlocks', 'visual', 'operations',
  ], 'skill distill candidate');
  if (record.schema !== SKILL_DISTILL_SCHEMA) distillFail(`candidate schema must be ${SKILL_DISTILL_SCHEMA}`);
  if (typeof record.name !== 'string') distillFail('candidate name must be a string');
  const name = record.name as string;
  if (name.length === 0 || name.length > SKILL_DISTILL_LIMITS.nameChars) {
    distillFail(`candidate name must be 1..${String(SKILL_DISTILL_LIMITS.nameChars)} characters`);
  }
  if (!SKILL_DISTILL_NAME_PATTERN.test(name)) {
    distillFail('candidate name must be lowercase alphanumerics joined by single hyphens');
  }
  const description = distillTrimmed(record.description, 'candidate description',
    SKILL_DISTILL_LIMITS.descriptionChars);
  let whenToUse: string | undefined;
  if (record.whenToUse !== undefined) {
    whenToUse = distillTrimmed(record.whenToUse, 'candidate whenToUse', SKILL_DISTILL_LIMITS.whenToUseChars);
  }
  let kind: SkillDistillKind = 'executable';
  if (record.kind !== undefined) {
    if (typeof record.kind !== 'string' || !(SKILL_DISTILL_KINDS as readonly string[]).includes(record.kind)) {
      distillFail(`candidate kind must be one of ${SKILL_DISTILL_KINDS.join('|')}`);
    }
    kind = record.kind as SkillDistillKind;
  }
  let tags: readonly string[] | undefined;
  if (record.tags !== undefined) {
    if (!Array.isArray(record.tags)) distillFail('candidate tags must be an array');
    if (record.tags.length > SKILL_DISTILL_LIMITS.tags) distillFail('candidate tags has too many entries');
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of record.tags) {
      if (typeof item !== 'string') distillFail('candidate tags entries must be strings');
      const tag = (item as string).trim();
      if (tag.length === 0 || tag.length > SKILL_DISTILL_LIMITS.tagChars) {
        distillFail(`candidate tags entries must be 1..${String(SKILL_DISTILL_LIMITS.tagChars)} characters`);
      }
      if (seen.has(tag)) continue;
      seen.add(tag);
      out.push(tag);
    }
    tags = Object.freeze(out);
  }
  let domainPath: readonly string[] | undefined;
  if (record.domainPath !== undefined) {
    if (!Array.isArray(record.domainPath)) distillFail('candidate domainPath must be an array');
    if (record.domainPath.length === 0 || record.domainPath.length > SKILL_DISTILL_LIMITS.domainSegments) {
      distillFail(`candidate domainPath must have 1..${String(SKILL_DISTILL_LIMITS.domainSegments)} segments`);
    }
    const out: string[] = [];
    for (const item of record.domainPath) {
      if (typeof item !== 'string') distillFail('candidate domainPath segments must be strings');
      const segment = (item as string).trim();
      if (segment.length === 0 || segment.length > SKILL_DISTILL_LIMITS.domainSegmentChars
        || !SKILL_DISTILL_SEGMENT_PATTERN.test(segment)) {
        distillFail('candidate domainPath segments must be single path-safe words');
      }
      out.push(segment);
    }
    domainPath = Object.freeze(out);
  }
  if (!Array.isArray(record.steps) || record.steps.length === 0) {
    distillFail('candidate steps must be a non-empty array');
  }
  if (record.steps.length > SKILL_DISTILL_LIMITS.steps) distillFail('candidate has too many steps');
  const steps: SkillDistillStep[] = [];
  for (const rawStep of record.steps) {
    if (!isPlainObject(rawStep)) distillFail('candidate steps entries must be objects');
    specKeys(rawStep, ['description', 'evidence'], 'skill distill step');
    const step: { description: string; evidence?: readonly string[] } = {
      description: distillTrimmed(rawStep.description, 'candidate step description',
        SKILL_DISTILL_LIMITS.stepChars),
    };
    if (rawStep.evidence !== undefined) {
      step.evidence = distillEvidenceRefs(rawStep.evidence, 'candidate step evidence');
    }
    steps.push(Object.freeze(step));
  }
  let codeBlocks: readonly SkillDistillCodeBlock[] | undefined;
  if (record.codeBlocks !== undefined) {
    if (!Array.isArray(record.codeBlocks)) distillFail('candidate codeBlocks must be an array');
    if (record.codeBlocks.length > SKILL_DISTILL_LIMITS.codeBlocks) distillFail('candidate has too many codeBlocks');
    const out: SkillDistillCodeBlock[] = [];
    for (const rawBlock of record.codeBlocks) {
      if (!isPlainObject(rawBlock)) distillFail('candidate codeBlocks entries must be objects');
      specKeys(rawBlock, ['language', 'source', 'evidence'], 'skill distill codeBlock');
      const language = distillTrimmed(rawBlock.language, 'candidate codeBlock language',
        SKILL_DISTILL_LIMITS.languages);
      if (!SKILL_DISTILL_LANGUAGE_PATTERN.test(language)) {
        distillFail('candidate codeBlock language must be a language tag');
      }
      if (typeof rawBlock.source !== 'string' || (rawBlock.source as string).trim().length === 0) {
        distillFail('candidate codeBlock source must be a non-empty string');
      }
      if ((rawBlock.source as string).length > SKILL_DISTILL_LIMITS.codeChars) {
        distillFail('candidate codeBlock source is too long');
      }
      const block: { language: string; source: string; evidence?: readonly string[] } = {
        language, source: rawBlock.source as string,
      };
      if (rawBlock.evidence !== undefined) {
        block.evidence = distillEvidenceRefs(rawBlock.evidence, 'candidate codeBlock evidence');
      }
      out.push(Object.freeze(block));
    }
    codeBlocks = Object.freeze(out);
  }
  let visual: boolean | undefined;
  if (record.visual !== undefined) {
    if (typeof record.visual !== 'boolean') distillFail('candidate visual must be a boolean');
    visual = record.visual as boolean;
  }
  let operations: readonly string[] | undefined;
  if (record.operations !== undefined) {
    if (!Array.isArray(record.operations) || record.operations.length > SKILL_DISTILL_LIMITS.operations) {
      distillFail(`candidate operations must be an array of at most ${String(SKILL_DISTILL_LIMITS.operations)} entries`);
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of record.operations) {
      if (typeof item !== 'string') distillFail('candidate operations entries must be strings');
      const operationId = (item as string).trim();
      if (operationId.length === 0 || operationId.length > SKILL_DISTILL_LIMITS.operationIdChars
        || !SKILL_DISTILL_OPERATION_PATTERN.test(operationId)) {
        distillFail('candidate operations entries must be operation ids');
      }
      if (seen.has(operationId)) continue;
      seen.add(operationId);
      out.push(operationId);
    }
    operations = Object.freeze(out);
  }
  const candidate: {
    schema: typeof SKILL_DISTILL_SCHEMA;
    name: string;
    description: string;
    whenToUse?: string;
    kind: SkillDistillKind;
    tags?: readonly string[];
    domainPath?: readonly string[];
    steps: readonly SkillDistillStep[];
    codeBlocks?: readonly SkillDistillCodeBlock[];
    visual?: boolean;
    operations?: readonly string[];
  } = { schema: SKILL_DISTILL_SCHEMA, name, description, kind, steps: Object.freeze(steps) };
  if (whenToUse !== undefined) candidate.whenToUse = whenToUse;
  if (tags !== undefined) candidate.tags = tags;
  if (domainPath !== undefined) candidate.domainPath = domainPath;
  if (codeBlocks !== undefined) candidate.codeBlocks = codeBlocks;
  if (visual !== undefined) candidate.visual = visual;
  if (operations !== undefined) candidate.operations = operations;
  return Object.freeze(candidate);
}


// ── Model descriptor contract (`operon.model.descriptor/1`) ───────────────
// A model descriptor pins every downloadable file by relative path, byte count
// and SHA-256 plus the exact upstream revision, so a download can be verified
// before any byte reaches an inference factory. Weights never live in the
// repository; the descriptor only names them.

export const MODEL_DESCRIPTOR_SCHEMA = 'operon.model.descriptor/1' as const;
export const MODEL_DESCRIPTOR_LIMITS = Object.freeze({
  modelIdChars: 128,
  familyChars: 64,
  licenseChars: 64,
  repoChars: 128,
  revisionChars: 64,
  files: 64,
  pathChars: 256,
  archiveNameChars: 128,
  dtypeChars: 32,
  executionProviders: 8,
  providerChars: 32,
  notesChars: 1024,
} as const);

export const MODEL_RUNTIME_BROWSER_BACKENDS = Object.freeze(['webgpu', 'wasm'] as const);
export const MODEL_NODE_EXECUTION_PROVIDERS = Object.freeze([
  'cpu', 'cuda', 'directml', 'coreml', 'node', 'wasm',
] as const);

export type ModelRuntimeBrowserBackend = (typeof MODEL_RUNTIME_BROWSER_BACKENDS)[number];
export type NodeExecutionProvider = (typeof MODEL_NODE_EXECUTION_PROVIDERS)[number];

export interface ModelDescriptorFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ModelDescriptorArchive {
  readonly name: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ModelDescriptorRuntime {
  readonly browser?: {
    readonly preferred: readonly ModelRuntimeBrowserBackend[];
    readonly dtype?: string;
  };
  readonly node?: {
    readonly executionProviders: readonly NodeExecutionProvider[];
  };
}

export interface ModelDescriptorSource {
  readonly repo: string;
  readonly revision: string;
}

export interface ModelDescriptor {
  readonly schema: typeof MODEL_DESCRIPTOR_SCHEMA;
  readonly modelId: string;
  readonly family: string;
  readonly license: string;
  readonly source: ModelDescriptorSource;
  readonly files: readonly ModelDescriptorFile[];
  readonly archive?: ModelDescriptorArchive;
  readonly runtime: ModelDescriptorRuntime;
  readonly capabilities: readonly VisionCapability[];
  readonly tokenizer?: { readonly path: string; readonly sha256: string };
  readonly notes?: string;
}

function descriptorFail(message: string): never {
  specFail(`model descriptor ${message}`);
}

function descriptorKeys(value: UnknownRecord, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) descriptorFail(`${what} carries unknown field ${key}`);
  }
}

function descriptorText(value: unknown, what: string, maxChars: number): string {
  if (typeof value !== 'string') descriptorFail(`${what} must be a string`);
  const text = value.trim();
  if (text.length === 0 || text.length > maxChars) descriptorFail(`${what} must be 1..${maxChars} characters`);
  return text;
}

function descriptorHex64(value: unknown, what: string): string {
  if (typeof value !== 'string' || !SPEC_HEX64.test(value)) {
    descriptorFail(`${what} must be 64 lowercase hex characters`);
  }
  return value;
}

function descriptorBytes(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    descriptorFail(`${what} must be a positive integer`);
  }
  return value;
}

function descriptorPath(value: unknown, what: string): string {
  const text = descriptorText(value, what, MODEL_DESCRIPTOR_LIMITS.pathChars);
  if (text.startsWith('/') || text.includes('\\') || text.includes('\0')) {
    descriptorFail(`${what} must be a relative POSIX path`);
  }
  const segments = text.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      descriptorFail(`${what} must not contain empty, dot or parent segments`);
    }
  }
  return text;
}

/** Normalize and deep-freeze a model descriptor (`operon.model.descriptor/1`). */
export function normalizeModelDescriptor(input: unknown): ModelDescriptor {
  const record = specObject(input, 'model descriptor');
  descriptorKeys(record, [
    'schema', 'modelId', 'family', 'license', 'source', 'files', 'archive',
    'runtime', 'capabilities', 'tokenizer', 'notes',
  ], 'model descriptor');
  const schema = record.schema === undefined ? MODEL_DESCRIPTOR_SCHEMA : record.schema;
  if (schema !== MODEL_DESCRIPTOR_SCHEMA) descriptorFail(`schema must be ${MODEL_DESCRIPTOR_SCHEMA}`);
  const modelId = descriptorText(record.modelId, 'modelId', MODEL_DESCRIPTOR_LIMITS.modelIdChars);
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(modelId)) {
    descriptorFail('modelId must be a lowercase slug of [a-z0-9._-]');
  }
  const family = descriptorText(record.family, 'family', MODEL_DESCRIPTOR_LIMITS.familyChars);
  const license = descriptorText(record.license, 'license', MODEL_DESCRIPTOR_LIMITS.licenseChars);
  const sourceRecord = specObject(record.source, 'model descriptor source');
  descriptorKeys(sourceRecord, ['repo', 'revision'], 'model descriptor source');
  const repo = descriptorText(sourceRecord.repo, 'source.repo', MODEL_DESCRIPTOR_LIMITS.repoChars);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    descriptorFail('source.repo must be an owner/name repository id');
  }
  const revision = descriptorText(sourceRecord.revision, 'source.revision', MODEL_DESCRIPTOR_LIMITS.revisionChars);
  if (!/^[0-9a-f]{40}$/.test(revision) && !SPEC_HEX64.test(revision)) {
    descriptorFail('source.revision must be a pinned 40- or 64-character lowercase hex commit');
  }
  if (!Array.isArray(record.files) || record.files.length === 0
    || record.files.length > MODEL_DESCRIPTOR_LIMITS.files) {
    descriptorFail(`files must be a non-empty array of at most ${MODEL_DESCRIPTOR_LIMITS.files} entries`);
  }
  const seenPaths = new Set<string>();
  const files: ModelDescriptorFile[] = [];
  for (const raw of record.files) {
    const file = specObject(raw, 'model descriptor file');
    descriptorKeys(file, ['path', 'sha256', 'bytes'], 'model descriptor file');
    const path = descriptorPath(file.path, 'file.path');
    if (seenPaths.has(path)) descriptorFail(`duplicate file path ${path}`);
    seenPaths.add(path);
    files.push(Object.freeze({
      path,
      sha256: descriptorHex64(file.sha256, `file ${path} sha256`),
      bytes: descriptorBytes(file.bytes, `file ${path} bytes`),
    }));
  }
  let archive: ModelDescriptorArchive | undefined;
  if (record.archive !== undefined) {
    const rawArchive = specObject(record.archive, 'model descriptor archive');
    descriptorKeys(rawArchive, ['name', 'sha256', 'bytes'], 'model descriptor archive');
    const name = descriptorText(rawArchive.name, 'archive.name', MODEL_DESCRIPTOR_LIMITS.archiveNameChars);
    if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
      descriptorFail('archive.name must be a plain file name');
    }
    archive = Object.freeze({
      name,
      sha256: descriptorHex64(rawArchive.sha256, 'archive.sha256'),
      bytes: descriptorBytes(rawArchive.bytes, 'archive.bytes'),
    });
  }
  const runtimeRecord = specObject(record.runtime, 'model descriptor runtime');
  descriptorKeys(runtimeRecord, ['browser', 'node'], 'model descriptor runtime');
  if (runtimeRecord.browser === undefined && runtimeRecord.node === undefined) {
    descriptorFail('runtime must declare a browser or node runtime');
  }
  const runtime: { browser?: { preferred: readonly ModelRuntimeBrowserBackend[]; dtype?: string }; node?: { executionProviders: readonly NodeExecutionProvider[] } } = {};
  if (runtimeRecord.browser !== undefined) {
    const browser = specObject(runtimeRecord.browser, 'runtime.browser');
    descriptorKeys(browser, ['preferred', 'dtype'], 'runtime.browser');
    if (!Array.isArray(browser.preferred) || browser.preferred.length === 0) {
      descriptorFail('runtime.browser.preferred must be a non-empty array');
    }
    const preferred: ModelRuntimeBrowserBackend[] = [];
    for (const raw of browser.preferred) {
      if (typeof raw !== 'string' || !(MODEL_RUNTIME_BROWSER_BACKENDS as readonly string[]).includes(raw)) {
        descriptorFail(`runtime.browser.preferred entries must be one of ${MODEL_RUNTIME_BROWSER_BACKENDS.join(', ')}`);
      }
      if (preferred.includes(raw as ModelRuntimeBrowserBackend)) descriptorFail('runtime.browser.preferred has duplicates');
      preferred.push(raw as ModelRuntimeBrowserBackend);
    }
    const block: { preferred: readonly ModelRuntimeBrowserBackend[]; dtype?: string } = { preferred: Object.freeze(preferred) };
    if (browser.dtype !== undefined) {
      block.dtype = descriptorText(browser.dtype, 'runtime.browser.dtype', MODEL_DESCRIPTOR_LIMITS.dtypeChars);
    }
    runtime.browser = Object.freeze(block);
  }
  if (runtimeRecord.node !== undefined) {
    const node = specObject(runtimeRecord.node, 'runtime.node');
    descriptorKeys(node, ['executionProviders'], 'runtime.node');
    if (!Array.isArray(node.executionProviders) || node.executionProviders.length === 0
      || node.executionProviders.length > MODEL_DESCRIPTOR_LIMITS.executionProviders) {
      descriptorFail('runtime.node.executionProviders must be a non-empty array');
    }
    const providers: NodeExecutionProvider[] = [];
    for (const raw of node.executionProviders) {
      if (typeof raw !== 'string'
        || !(MODEL_NODE_EXECUTION_PROVIDERS as readonly string[]).includes(raw)) {
        descriptorFail(`runtime.node.executionProviders entries must be one of ${MODEL_NODE_EXECUTION_PROVIDERS.join(', ')}`);
      }
      if (providers.includes(raw as NodeExecutionProvider)) descriptorFail('runtime.node.executionProviders has duplicates');
      providers.push(raw as NodeExecutionProvider);
    }
    runtime.node = Object.freeze({ executionProviders: Object.freeze(providers) });
  }
  if (!Array.isArray(record.capabilities) || record.capabilities.length === 0) {
    descriptorFail('capabilities must be a non-empty array');
  }
  const capabilities: VisionCapability[] = [];
  for (const raw of record.capabilities) {
    if (typeof raw !== 'string' || !(VISION_CAPABILITIES as readonly string[]).includes(raw)) {
      descriptorFail(`capabilities entries must be one of ${VISION_CAPABILITIES.join(', ')}`);
    }
    if (capabilities.includes(raw as VisionCapability)) descriptorFail('capabilities has duplicates');
    capabilities.push(raw as VisionCapability);
  }
  let tokenizer: { path: string; sha256: string } | undefined;
  if (record.tokenizer !== undefined) {
    const rawTokenizer = specObject(record.tokenizer, 'model descriptor tokenizer');
    descriptorKeys(rawTokenizer, ['path', 'sha256'], 'model descriptor tokenizer');
    const path = descriptorPath(rawTokenizer.path, 'tokenizer.path');
    const sha256 = descriptorHex64(rawTokenizer.sha256, 'tokenizer.sha256');
    const match = files.find((entry) => entry.path === path);
    if (match === undefined || match.sha256 !== sha256) {
      descriptorFail('tokenizer must name a declared file with the same sha256');
    }
    tokenizer = Object.freeze({ path, sha256 });
  }
  let notes: string | undefined;
  if (record.notes !== undefined) {
    notes = descriptorText(record.notes, 'notes', MODEL_DESCRIPTOR_LIMITS.notesChars);
  }
  const descriptor: {
    schema: typeof MODEL_DESCRIPTOR_SCHEMA;
    modelId: string;
    family: string;
    license: string;
    source: ModelDescriptorSource;
    files: readonly ModelDescriptorFile[];
    archive?: ModelDescriptorArchive;
    runtime: ModelDescriptorRuntime;
    capabilities: readonly VisionCapability[];
    tokenizer?: { readonly path: string; readonly sha256: string };
    notes?: string;
  } = {
    schema: MODEL_DESCRIPTOR_SCHEMA,
    modelId,
    family,
    license,
    source: Object.freeze({ repo, revision }),
    files: Object.freeze(files),
    runtime: Object.freeze(runtime),
    capabilities: Object.freeze(capabilities),
  };
  if (archive !== undefined) descriptor.archive = archive;
  if (tokenizer !== undefined) descriptor.tokenizer = tokenizer;
  if (notes !== undefined) descriptor.notes = notes;
  return Object.freeze(descriptor);
}
