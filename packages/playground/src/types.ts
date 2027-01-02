// Public types for @agentix-e/operon-playground.
//
// The runtime source is the single source of truth: every descriptor the
// client returns is described here, and `index.ts` re-exports this module with
// `export type *` so the package declaration surface cannot drift from the
// implementation.

import type {
  PLAYGROUND_VIEW_KINDS, REVIEW_DECISIONS, OBSERVABILITY_EXPORT_FORMATS, OBSERVABILITY_STREAM_RESET_REASONS,
  SessionContext, SessionOrigin, SessionRole, SessionScope, SessionSkillRef, SessionTurn, SessionTurnMeta,
} from '@agentix-e/operon-specs';
import type { AskPanel, AskTreeOptions } from './ask.js';

export type PlaygroundViewKind = (typeof PLAYGROUND_VIEW_KINDS)[number];
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];
export type ObservabilityExportFormat = (typeof OBSERVABILITY_EXPORT_FORMATS)[number];
export type ObservabilityStreamResetReason = (typeof OBSERVABILITY_STREAM_RESET_REASONS)[number];

// ── HTTP edge ──────────────────────────────────────────────────────────────

export interface OwnedEnvelope {
  readonly results: readonly unknown[];
  readonly applied: number;
  readonly degraded: boolean;
  readonly checks: Readonly<Record<string, unknown>>;
  readonly explain: Readonly<Record<string, unknown>>;
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface TransportOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  session?: string | null;
  headers?: Record<string, string>;
  maxResponseBytes?: number;
}

export interface TransportRequest {
  method?: HttpMethod;
  path: string;
  body?: Record<string, unknown> | null;
  session?: string | null;
  idempotencyKey?: string | null;
}

export interface StreamRequest {
  path: string;
  session?: string | null;
  lastEventId?: string | null;
}

export interface Transport {
  readonly baseUrl: string;
  request(req?: TransportRequest): Promise<unknown>;
  requestEnvelope(req?: TransportRequest): Promise<OwnedEnvelope>;
  stream(req: StreamRequest): Promise<Response>;
}

// ── SSE ────────────────────────────────────────────────────────────────────

export interface SseFrame {
  readonly id: string;
  readonly event: string;
  readonly data: string;
}

export interface SseDecodeResult {
  count: number;
  lastEventId: string;
  retry: number | null;
}

// ── AG-UI client model ─────────────────────────────────────────────────────

export interface AguiModel {
  readonly hasSnapshot: boolean;
  readonly state: unknown;
  readonly messages: readonly Record<string, unknown>[];
  readonly interrupts: Readonly<Record<string, Record<string, unknown>>>;
  readonly answered: Readonly<Record<string, string>>;
  readonly needsSnapshot: string | null;
}

export type AguiEventType =
  | 'STATE_SNAPSHOT'
  | 'STATE_DELTA'
  | 'MESSAGES_SNAPSHOT'
  | 'MESSAGES_DELTA'
  | 'CUSTOM';

export interface AguiEvent {
  type: AguiEventType;
  snapshot?: unknown;
  delta?: unknown;
  messages?: readonly Record<string, unknown>[];
  message?: Record<string, unknown>;
  name?: string;
  value?: Record<string, unknown>;
}

export type AguiApplyStatus = 'applied' | 'resync' | 'ignored';

export interface AguiApplyResult {
  model: AguiModel;
  status: AguiApplyStatus;
  reason?: string;
}

export interface OpenInterrupt {
  interruptId: string;
  question: Record<string, unknown>;
}

export interface AnswerInput {
  interruptId: string;
  optionValue?: unknown;
  value?: unknown;
  freeText?: string;
}

export interface AnswerBody {
  answerId: string;
  questionId: unknown;
  questionHash: unknown;
  generation: unknown;
  optionValue?: unknown;
  freeText?: string;
  value?: unknown;
}

export interface AnswerResult {
  folded: boolean;
  answerId: string;
  body: AnswerBody | null;
  event: AguiEvent | null;
}

// ── Session stream ─────────────────────────────────────────────────────────

export interface StreamSyncOptions {
  lastEventId?: string | null;
  onEvent?: ((event: Record<string, unknown>) => void) | null;
}

export interface StreamSyncResult {
  readonly resync: boolean;
  readonly reason: string | null;
  readonly views: Record<string, unknown>;
  readonly lsn: number;
  readonly cursor: string | null;
  readonly ended: boolean;
  readonly applied: number;
}

export interface ViewSnapshot {
  readonly viewId: string;
  readonly lsn: number;
  readonly payload: unknown;
  readonly digest?: string;
  readonly [key: string]: unknown;
}

export interface ActionRequest {
  actionId: string;
  runId?: string | null;
  resource?: unknown;
  args?: unknown;
}

export interface AnswerRequest {
  runId: string;
  interruptId: string;
  body: Record<string, unknown>;
}

export interface SessionStream {
  sync(opts?: StreamSyncOptions): Promise<StreamSyncResult>;
  fetchView(view: { viewId: string }): Promise<ViewSnapshot>;
  postAction(action: ActionRequest): Promise<unknown>;
  answerInterrupt(input: AnswerRequest): Promise<unknown>;
}

// ── Views ──────────────────────────────────────────────────────────────────

export interface ViewAction {
  readonly id: string;
  readonly labelKey: string;
  readonly requires: string | null;
}

export interface EnabledViewAction extends ViewAction {
  readonly enabled: boolean;
}

export interface ViewRegion {
  readonly id: string;
  readonly role: 'region' | 'toolbar' | 'note';
  readonly labelKey: string;
  readonly actions?: readonly EnabledViewAction[];
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface ViewPayload {
  kind: string;
  lsn: number;
  data: unknown;
  actions?: ViewAction[];
  redacted?: string[];
}

export interface ValidatedView {
  readonly viewId: string;
  readonly kind: PlaygroundViewKind;
  readonly lsn: number;
  readonly data: unknown;
  readonly actions: readonly ViewAction[];
  readonly redacted: readonly string[];
}

export interface PlanTreeNode {
  readonly id: string;
  readonly role: 'treeitem';
  readonly level: number;
  readonly posInSet: number;
  readonly setSize: number;
  readonly parentId: string | null;
  readonly labelKey: string;
  readonly params: Readonly<{ path: string; kind: string }>;
  readonly tabIndex: 0 | -1;
}

export interface PlanTree {
  readonly role: 'tree';
  readonly nodes: readonly PlanTreeNode[];
}

export interface CandidateLine {
  readonly pointer: string;
  readonly line: number;
  readonly content: string;
}

export interface CandidateModel {
  readonly file: 'skill.steps';
  readonly count: number;
  readonly lines: readonly CandidateLine[];
}

export interface AskAnswerRecord {
  readonly answerId: string;
  readonly optionValue?: string;
  readonly freeText?: string;
}

/**
 * The model for an `agent.ask` view: one open question from an `on_interrupt`
 * event plus, once the human has answered and the host has projected it back,
 * the recorded answer. The question envelope is kept whole because building an
 * answer needs its `questionId`, `questionHash` and `generation`.
 */
export interface AskViewModel {
  readonly runId: string;
  readonly interruptId: string;
  readonly question: Readonly<Record<string, unknown>>;
  readonly panel: AskPanel;
  readonly answer: AskAnswerRecord | null;
}

export interface ViewModel {
  readonly viewId: string;
  readonly kind: PlaygroundViewKind;
  readonly lsn: number;
  readonly locale: string;
  readonly direction: 'ltr' | 'rtl';
  readonly data: unknown;
  readonly titleKey: string;
  readonly regions: readonly ViewRegion[];
  readonly tree: PlanTree | null;
  readonly candidate: CandidateModel | null;
  readonly review: ReviewDocument | null;
  readonly ask: AskViewModel | null;
}

// ── Render tree ────────────────────────────────────────────────────────────

export interface RenderText {
  readonly kind: 'text';
  readonly text: string;
}

export interface RenderElement {
  readonly kind: 'element';
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: readonly RenderNode[];
}

export type RenderNode = RenderText | RenderElement;

export interface TreeOptions {
  collapsed?: readonly string[] | null;
}

export interface TypeAheadOptions extends TreeOptions {
  labels?: Record<string, unknown> | null;
}

export interface RenderOptions extends TreeOptions {
  focusId?: string | null;
  review?: ReviewLayoutOptions;
  ask?: AskTreeOptions;
}

// ── Panels ─────────────────────────────────────────────────────────────────

export interface PanelView {
  readonly viewId: string;
  readonly kind: string;
  readonly lsn: number;
}

export interface Panel {
  readonly viewId: string;
  readonly kind: string;
  readonly lsn: number;
  readonly tabId: string;
  readonly panelId: string;
  readonly active: boolean;
  readonly tabIndex: 0 | -1;
}

export interface PanelLayout {
  readonly activeViewId: string | null;
  readonly panels: readonly Panel[];
  readonly overflow: readonly string[];
}

// ── Review ─────────────────────────────────────────────────────────────────

export interface ReviewLine {
  readonly kind: 'context' | 'add' | 'delete';
  readonly content: string;
}

export interface ReviewHunk {
  readonly oldStart: number;
  readonly newStart: number;
  readonly lines: readonly ReviewLine[];
}

export interface ReviewFile {
  readonly path: string;
  readonly status: string;
  readonly hunks: readonly ReviewHunk[];
}

export interface ReviewReply {
  readonly author: string | null;
  readonly body: string;
}

export interface ReviewAnchor {
  readonly file: string;
  readonly line: number;
  readonly quote: string;
}

export interface ReviewThread {
  readonly id: string;
  readonly status: 'open' | 'closed' | 'orphaned';
  readonly anchor: ReviewAnchor;
  readonly replies: readonly ReviewReply[];
  readonly resolvedBy: string | null;
}

export interface ReviewDocument {
  readonly reviewId: string;
  readonly revision: string | number;
  readonly digest: string;
  readonly status: string;
  readonly agentAlive: boolean;
  readonly openCount: number;
  readonly files: readonly ReviewFile[];
  readonly threads: readonly ReviewThread[];
}

export interface ReviewComposer {
  readonly file: string;
  readonly line: number;
  readonly draft: string;
}

export interface ReviewPendingItem {
  readonly file: string;
  readonly line: number;
  readonly body: string;
}

export interface ReviewLayoutOptions {
  activeFile?: string | null;
  draft?: string;
  note?: string;
  replies?: Record<string, unknown>;
  composer?: unknown;
  pending?: unknown;
}

export interface ReviewFileLayout {
  readonly path: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
  readonly threads: number;
  readonly openThreads: number;
  readonly active: boolean;
}

export interface ReviewRow {
  readonly id: string;
  readonly hunkIndex: number;
  readonly kind: 'context' | 'add' | 'delete';
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly marker: string;
  readonly content: string;
  readonly commentable: boolean;
  readonly threadIds: readonly string[];
  /** Candidate step pointer for a skill review line; absent for diff rows. */
  readonly pointer?: string;
}

export interface ReviewLayoutThread {
  readonly id: string;
  readonly file: string;
  readonly line: number;
  readonly quote: string;
  readonly status: 'open' | 'closed' | 'orphaned';
  readonly replies: readonly ReviewReply[];
  readonly replyCount: number;
  readonly resolvedBy: string | null;
  readonly replyDraft: string;
}

export interface ReviewLayout {
  readonly reviewId: string;
  readonly revision: string | number;
  readonly digest: string;
  readonly status: string;
  readonly agentAlive: boolean;
  readonly openCount: number;
  readonly activeFile: string | null;
  readonly files: readonly ReviewFileLayout[];
  readonly rows: readonly ReviewRow[];
  readonly threads: readonly ReviewLayoutThread[];
  readonly counts: Readonly<{ files: number; threads: number; open: number; closed: number; orphaned: number }>;
  readonly draft: string;
  readonly note: string;
  readonly composer: ReviewComposer | null;
  readonly pending: readonly ReviewPendingItem[];
}

export interface ReviewDraftRef {
  reviewId: string;
  revision: string | number;
  digest: string;
}

export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ReviewDrafts {
  save(input: ReviewDraftRef & { draft: string }): void;
  load(ref: ReviewDraftRef): string | null;
  discard(ref: ReviewDraftRef): void;
  saveNote(input: ReviewDraftRef & { draft: string }): void;
  loadNote(ref: ReviewDraftRef): string | null;
  discardNote(ref: ReviewDraftRef): void;
  saveReply(input: ReviewDraftRef & { threadId: string; draft: string }): void;
  loadReply(ref: ReviewDraftRef, threadId: string): string | null;
  discardReply(ref: ReviewDraftRef, threadId: string): void;
  saveThread(input: ReviewDraftRef & { file: string; line: number; draft: string }): void;
  loadThread(ref: ReviewDraftRef, file: string, line: number): string | null;
  discardThread(ref: ReviewDraftRef, file: string, line: number): void;
  savePending(input: ReviewDraftRef & { items: readonly ReviewPendingItem[] }): void;
  loadPending(ref: ReviewDraftRef): readonly ReviewPendingItem[];
  discardPending(ref: ReviewDraftRef): void;
}

export interface SyncedReviewDrafts extends ReviewDrafts {
  pull(): Promise<number>;
  idle(): Promise<void>;
}

export interface SyncedReviewDraftsOptions {
  storage: DraftStorage;
  transport: Pick<Transport, 'request'>;
  onError?: ((error: unknown) => void) | null;
  journal?: DraftStorage | null;
}

// ── Linkage bus ────────────────────────────────────────────────────────────

export interface SelectionReceipt {
  readonly viewId: string;
  readonly selection: Readonly<Record<string, unknown>>;
  readonly digest: string;
  readonly response: unknown;
}

export interface SelectionClient {
  select(input: { viewId: string; selection: Record<string, unknown> }): Promise<SelectionReceipt>;
  currentSelection(viewId: string): SelectionReceipt | null;
}

// ── Product entries ────────────────────────────────────────────────────────

export interface BuildState {
  readonly phase: string;
  readonly runId: string | null;
  readonly usedTokens: number;
  readonly generation: number;
  readonly definitionDigest: string | null;
  readonly diagnostics: readonly unknown[];
  readonly repairRounds: number;
  readonly steps: readonly unknown[];
}

export interface BuildEntry {
  getState(): BuildState;
  submit(goal: string): Promise<BuildState>;
  inspect(runId?: string | null): Promise<BuildState>;
  planDiff(input: { runId?: string | null; from: number; to: number }): Promise<{ from: number; to: number; changes: readonly unknown[] }>;
  trigger(input?: { runId?: string | null; definitionDigest?: string | null }): Promise<Record<string, unknown>>;
  replan(input: { runId?: string | null; reason: string }): Promise<Record<string, unknown>>;
  exportDefinition(input?: { runId?: string | null }): Promise<Record<string, unknown>>;
  rollback(input: { runId?: string | null; toGeneration: number }): Promise<Record<string, unknown>>;
}

export interface LearnState {
  readonly phase: string;
  readonly runs: readonly { runId: string; lsn: number; outcome: string | null }[];
  readonly selected: readonly string[];
  readonly candidate: LearnCandidate | null;
  readonly verdict: string;
  readonly refusal: string | null;
  readonly registeredDigest: string | null;
}

export interface LearnCandidate {
  readonly digest: string;
  readonly steps: readonly unknown[];
  readonly holdout: { readonly with: number; readonly without: number };
  readonly lift: number;
  readonly refusals: readonly unknown[];
  readonly contexts: readonly unknown[];
}

export interface LearnEntry {
  getState(): LearnState;
  listHistory(opts?: { afterLsn?: number }): Promise<readonly { runId: string; lsn: number; outcome: string | null }[]>;
  select(runIds: readonly string[]): readonly string[];
  induce(opts?: { context?: Record<string, unknown> | null }): Promise<Record<string, unknown>>;
  register(input: { reviewToken: string; evidence: Record<string, unknown> }): Promise<Record<string, unknown>>;
}

export interface ExtractorState {
  readonly status: 'pending' | 'running' | 'done' | 'failed';
  readonly produced: number;
}

export interface ImportItem {
  readonly path: string;
  readonly gates: readonly { readonly gate: string; readonly passed: boolean; readonly code: string | null }[];
  readonly sandbox: { readonly tier: string; readonly exitCode: number; readonly stdoutDigest: string } | null;
  readonly accepted: boolean;
  readonly refusal: string | null;
}

export interface ImportState {
  readonly phase: string;
  readonly uri: string | null;
  readonly kind: string | null;
  readonly extractors: Readonly<Record<string, ExtractorState>> | null;
  readonly progress: Readonly<Record<string, number>> | null;
  readonly items: readonly ImportItem[];
}

export interface ImportEntry {
  getState(): ImportState;
  ingest(input: { uri: string; kind: string }): Promise<ImportState>;
  viewWiki(input: { path: string }): Promise<readonly { path: string; digest: string; sources: readonly unknown[]; aliases: readonly unknown[] }[]>;
}

export interface ImproveState {
  readonly phase: string;
  readonly digest: string | null;
  readonly editId: string | null;
  readonly proposal: unknown;
  readonly evaluation: unknown;
  readonly rejectedCount: number;
  readonly suppressed: boolean;
}

export interface ImproveEntry {
  getState(): ImproveState;
  propose(input: { digest: string; failureRunIds: readonly string[] }): Promise<Record<string, unknown>>;
  evaluate(opts?: { digest?: string | null; editId?: string | null; trials?: number }): Promise<Record<string, unknown>>;
}

// ── Observability ─────────────────────────────────────────────────────────

export interface ObservabilityMetrics {
  readonly calls: number;
  readonly denied: number;
  readonly attempts: number;
  readonly retries: number;
  readonly rateLimited: number;
  readonly serverErrors: number;
  readonly timeouts: number;
  readonly budgetBlocked: number;
  readonly recovered: number;
  readonly exhausted: number;
  readonly writesNotRetried: number;
  readonly transportErrors: number;
  readonly backoffMs: number;
  readonly retryTokens: number;
  readonly retryBudgetCapacity: number;
}

export type ObservabilityCredentialStatus =
  | 'admitted' | 'retry' | 'hitl' | 'awaiting-human' | 'reset';

export interface ObservabilityCredential {
  readonly credentialId: string;
  readonly principal: string;
  readonly fingerprint: string;
  readonly status: ObservabilityCredentialStatus;
  readonly attempts: number;
  readonly updatedAt: number;
}

export type ObservabilityDecision = 'allow' | 'deny';

export interface ObservabilityAudit {
  readonly seq: number;
  readonly at: number | null;
  readonly decision: ObservabilityDecision;
  readonly method: string;
  readonly host: string;
  readonly path: string;
  readonly status: number | null;
  readonly attempts: number;
  readonly retries: number;
  readonly code: string | null;
}

export interface ObservabilitySnapshot {
  readonly schema: string;
  readonly version: number;
  readonly metrics: ObservabilityMetrics;
  readonly credentials: readonly ObservabilityCredential[];
  readonly audit: readonly ObservabilityAudit[];
  readonly digest: string;
}

export interface ObservabilityCounts {
  readonly credentials: number;
  readonly audit: number;
  readonly allowed: number;
  readonly denied: number;
  readonly byStatus: Readonly<Record<ObservabilityCredentialStatus, number>>;
}

export interface ObservabilityModel {
  readonly snapshot: ObservabilitySnapshot;
  readonly counts: ObservabilityCounts;
}

export interface ObservabilityAuditPage {
  readonly schema: string;
  readonly version: number;
  readonly total: number;
  readonly oldestSeq: number;
  readonly newestSeq: number;
  readonly nextCursor: string | null;
  readonly audit: readonly ObservabilityAudit[];
  readonly digest: string;
}

export interface ObservabilityPageRequest {
  cursor?: string | null;
  limit?: number;
  decision?: ObservabilityDecision | null;
  method?: string | null;
  host?: string | null;
  status?: number | null;
}

export interface ObservabilityAuditWalk extends ObservabilityPageRequest {
  maxPages?: number;
}

export interface ObservabilityExportRequest {
  format: ObservabilityExportFormat;
  decision?: ObservabilityDecision | null;
  method?: string | null;
  host?: string | null;
  status?: number | null;
}

export interface ObservabilityAuditExport {
  readonly schema: string;
  readonly version: number;
  readonly format: ObservabilityExportFormat;
  readonly rows: number;
  readonly body: string;
  readonly digest: string;
}

export interface ObservabilityAuditReset {
  readonly schema: string;
  readonly reason: ObservabilityStreamResetReason;
  readonly oldestSeq: number;
  readonly newestSeq: number;
  readonly digest: string;
}

export interface ObservabilityStreamEnd {
  readonly schema: string;
  readonly digest: string;
}

export type ObservabilityAuditStreamUpdate =
  | { readonly event: 'audit_page'; readonly page: ObservabilityAuditPage }
  | { readonly event: 'reset'; readonly reset: ObservabilityAuditReset }
  | { readonly event: 'end'; readonly end: ObservabilityStreamEnd };

export interface ObservabilityClient {
  refresh(): Promise<ObservabilityModel>;
  latest(): ObservabilityModel | null;
  page(request?: ObservabilityPageRequest): Promise<ObservabilityAuditPage>;
  collectAudit(request?: ObservabilityAuditWalk): Promise<readonly ObservabilityAudit[]>;
  exportAudit(request: ObservabilityExportRequest): Promise<ObservabilityAuditExport>;
  streamAudit(request?: ObservabilityPageRequest): AsyncGenerator<ObservabilityAuditStreamUpdate>;
}

export interface ObservabilityClientOptions {
  transport: Transport;
  session?: string | null;
  path?: string;
  maxRecords?: number;
}

// ── Audit / replay entry ───────────────────────────────────────────────────

export interface AuditVerification {
  readonly ok: boolean;
  readonly seq: number;
  readonly reason?: string;
}

export interface AuditEntryRecord {
  readonly seq: number;
  readonly runId: string;
  readonly type: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly prev: string;
  readonly digest: string;
}

export interface AuditTraceSpan {
  readonly stepId: string;
  readonly startedSeq: number;
  readonly endedSeq: number | null;
  readonly status: string;
  readonly statusCode: number | null;
}

export interface AuditTrace {
  readonly runId: string;
  readonly status: string;
  readonly startedSeq: number | null;
  readonly endedSeq: number | null;
  readonly spans: readonly AuditTraceSpan[];
  readonly retries: number;
}

export interface AuditTrailSummary {
  readonly runId: string;
  readonly entries: number;
  readonly verify: AuditVerification;
  readonly head: number;
  readonly status: string;
}

export interface AuditTrailState {
  readonly runId: string;
  readonly entries: readonly AuditEntryRecord[];
  readonly verify: AuditVerification;
  readonly trace: AuditTrace;
}

export interface AuditEntry {
  getState(): AuditTrailState | null;
  listTrails(): Promise<readonly AuditTrailSummary[]>;
  loadTrail(runId: string): Promise<AuditTrailState>;
}

// ── Task-run entry ─────────────────────────────────────────────────────────

export interface TaskRunStep {
  readonly index: number;
  readonly kind: string;
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: string;
}

export interface TaskRunOutcome {
  readonly ok: boolean;
  readonly text: string;
}

export interface TaskRunUsage {
  readonly requests: number;
  readonly toolCalls: number;
  readonly tokens: number;
}

export interface TaskRunSummary {
  readonly runId: string;
  readonly task: string;
  readonly status: string;
  readonly steps: number;
  readonly usage: TaskRunUsage;
}

export interface TaskRunReceipt {
  readonly runId: string;
  readonly status: string;
  readonly steps: number;
}

export interface TaskRunDetail {
  readonly runId: string;
  readonly task: string;
  readonly status: string;
  readonly steps: readonly TaskRunStep[];
  readonly result: TaskRunOutcome | null;
  readonly usage: TaskRunUsage;
}

export interface TaskRunEntry {
  getState(): TaskRunDetail | null;
  listRuns(): Promise<readonly TaskRunSummary[]>;
  submitTask(task: string): Promise<TaskRunReceipt>;
  loadRun(runId: string): Promise<TaskRunDetail>;
}

// ── Session entry ──────────────────────────────────────────────────────────

export type SessionTurnRecord = SessionTurn;

export interface SessionSummaryRecord {
  readonly sessionId: string;
  readonly turns: number;
  readonly pending: number;
  readonly nextOrdinal: number;
  readonly lastDigest: string | null;
  readonly lastAt: number | null;
}

export interface SessionRecallRecord {
  readonly sessionId: string;
  readonly context: SessionContext;
  readonly recalled: Readonly<Record<string, unknown>>;
}

export interface SessionTurnInput {
  readonly sessionId?: string;
  readonly role: SessionRole;
  readonly text: string;
  readonly origin?: SessionOrigin;
  readonly skillRef?: SessionSkillRef;
  readonly meta?: SessionTurnMeta;
}

export interface SessionRecallInput {
  readonly sessionId?: string;
  readonly query: string;
  readonly scope?: SessionScope;
  readonly limit?: number;
  readonly ticket?: Readonly<Record<string, unknown>> | null;
}

export interface SessionEntryState {
  /** The session the last completed operation addressed. */
  readonly sessionId: string;
  readonly turns: readonly SessionTurnRecord[];
  readonly summary: SessionSummaryRecord | null;
  readonly recall: SessionRecallRecord | null;
}

export interface SessionEntry {
  /** The session id every call falls back to when it names none. */
  readonly sessionId: string;
  getState(): SessionEntryState;
  appendTurn(input: SessionTurnInput): Promise<SessionTurnRecord>;
  listTurns(sessionId?: string): Promise<readonly SessionTurnRecord[]>;
  summary(sessionId?: string): Promise<SessionSummaryRecord>;
  recall(input: SessionRecallInput): Promise<SessionRecallRecord>;
}
