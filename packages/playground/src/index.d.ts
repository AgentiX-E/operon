// @agentix-e/operon-playground -- type declarations.

export const PLAYGROUND_ERRORS: Readonly<Record<string, string>>;

export class PlaygroundError extends Error {
  constructor(code: string, message: string, details?: Record<string, unknown>);
  readonly code: string;
  readonly details: Record<string, unknown>;
}

export function canonical(value: unknown): string;
export function digest(value: unknown): string;

export const ENVELOPE_KEYS: readonly ['results', 'applied', 'degraded', 'checks', 'explain'];
export const FORBIDDEN_BODY_KEYS: readonly ['decision', 'effect', 'policy', 'policies', 'obligations'];
export const HTTP_METHODS: readonly ['GET', 'POST', 'PUT', 'DELETE'];
export const SESSION_HEADER: 'x-operon-session';

export interface OwnedEnvelope {
  readonly results: readonly unknown[];
  readonly applied: number;
  readonly degraded: boolean;
  readonly checks: Record<string, unknown>;
  readonly explain: Record<string, unknown>;
}

export interface TransportOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  session?: string | null;
  headers?: Record<string, string>;
}

export interface TransportRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  body?: Record<string, unknown> | null;
  session?: string | null;
  idempotencyKey?: string | null;
}

export interface Transport {
  readonly baseUrl: string;
  request(req?: TransportRequest): Promise<unknown>;
  requestEnvelope(req?: TransportRequest): Promise<OwnedEnvelope>;
  stream(req: { path: string; session?: string | null; lastEventId?: string | null }): Promise<Response>;
}

export function normaliseBaseUrl(baseUrl: string): string;
export function assertSessionHandle(value: unknown): string;
export function validateEnvelope(value: unknown): OwnedEnvelope;
export function problemFrom(status: number, text: string): PlaygroundError;
export function createTransport(opts?: TransportOptions): Transport;

export const SSE_CONTENT_TYPE: 'text/event-stream';
export interface SseFrame {
  readonly id: string;
  readonly event: string;
  readonly data: string;
}
export class SseDecoder {
  push(chunk: string | Uint8Array): SseFrame[];
  end(): SseFrame[];
  readonly lastEventId: string;
  readonly retry: number | null;
}
export function decodeSseStream(
  stream: AsyncIterable<string | Uint8Array>,
  onFrame?: (frame: SseFrame) => void,
): Promise<{ count: number; lastEventId: string; retry: number | null }>;

export const PATCH_OPS: readonly ['add', 'remove', 'replace', 'move', 'copy', 'test'];
export function applyPatch(document: unknown, patch: unknown): unknown;

export const AGUI_MODEL_KEYS: readonly string[];
export const MESSAGE_ROLES_CLIENT_ONLY: readonly ['activity', 'reasoning'];
export interface AguiModel {
  readonly hasSnapshot: boolean;
  readonly state: unknown;
  readonly messages: readonly Record<string, unknown>[];
  readonly interrupts: Readonly<Record<string, Record<string, unknown>>>;
  readonly answered: Readonly<Record<string, string>>;
  readonly needsSnapshot: string | null;
}
export interface AguiEvent {
  type: 'STATE_SNAPSHOT' | 'STATE_DELTA' | 'MESSAGES_SNAPSHOT' | 'MESSAGES_DELTA' | 'CUSTOM';
  snapshot?: unknown;
  delta?: unknown;
  messages?: readonly Record<string, unknown>[];
  message?: Record<string, unknown>;
  name?: 'on_interrupt' | 'on_answer' | string;
  value?: Record<string, unknown>;
}
export function createAguiModel(): AguiModel;
export function applyAguiEvent(
  model: AguiModel,
  event: AguiEvent,
): { model: AguiModel; status: 'applied' | 'resync' | 'ignored'; reason?: string };
export function openInterrupts(model: AguiModel): Array<{ interruptId: string; question: Record<string, unknown> }>;
export function createAnswer(
  model: AguiModel,
  input: { interruptId: string; optionValue?: string; value?: unknown },
): {
  folded: boolean;
  answerId: string;
  body: Record<string, unknown> | null;
  event: AguiEvent | null;
};

export const STREAM_EVENTS: readonly ['state_snapshot', 'state_delta', 'end'];
export const STREAM_ROUTES: Readonly<{ stream: string; actions: string; snapshot: string }>;
export interface StreamSyncResult {
  readonly resync: boolean;
  readonly reason: string | null;
  readonly views: Record<string, unknown>;
  readonly lsn: number;
  readonly cursor: string | null;
  readonly ended: boolean;
  readonly applied: number;
}
export interface SessionStream {
  sync(opts?: { lastEventId?: string | null; onEvent?: (event: Record<string, unknown>) => void }): Promise<StreamSyncResult>;
  fetchView(view: { viewId: string }): Promise<{ viewId: string; lsn: number; payload: unknown; digest: string }>;
  postAction(action: {
    actionId: string; runId?: string | null; resource?: unknown; args?: unknown;
  }): Promise<unknown>;
  answerInterrupt(input: { runId: string; interruptId: string; body: Record<string, unknown> }): Promise<unknown>;
}
export function createSessionStream(opts: { transport: Transport; session: string }): SessionStream;

export const VIEW_KINDS: readonly string[];
export const WCAG_CONTRAST: Readonly<{ body: 4.5; large: 3 }>;
export const ACTION_FIELDS: readonly ['id', 'labelKey', 'requires'];
export interface ViewPayload {
  kind: string;
  lsn: number;
  data: unknown;
  actions?: Array<{ id: string; labelKey: string; requires?: string }>;
  redacted?: string[];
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
export interface ViewModel {
  readonly viewId: string;
  readonly kind: string;
  readonly lsn: number;
  readonly locale: string;
  readonly direction: 'ltr' | 'rtl';
  readonly data: unknown;
  readonly titleKey: string;
  readonly regions: readonly Record<string, unknown>[];
  readonly tree: { readonly role: 'tree'; readonly nodes: readonly Record<string, unknown>[] } | null;
  readonly candidate: CandidateModel | null;
  readonly review: ReviewDocument | null;
}
export function validateView(viewId: string, payload: unknown): Record<string, unknown>;
export function buildPlanTree(data: unknown): { readonly role: 'tree'; readonly nodes: readonly Record<string, unknown>[] };
export function buildCandidateLines(data: unknown): CandidateModel;
export function buildViewModel(
  viewId: string,
  payload: unknown,
  opts?: { locale?: string; direction?: 'ltr' | 'rtl' },
): ViewModel;
export function nextFocus(model: ViewModel, currentId?: string | null): string | null;

export const RENDER_NODE_KINDS: readonly ['element', 'text'];
export const RENDER_TAGS: readonly string[];
export const RENDER_ATTRS: readonly string[];
export const TREE_KEYS: readonly ['ArrowDown', 'ArrowUp', 'Home', 'End', 'ArrowLeft', 'ArrowRight'];
export const MAX_DATA_DEPTH: 32;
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
export function buildRenderTree(
  model: ViewModel,
  labels?: Record<string, string>,
  options?: TreeOptions & { focusId?: string | null; review?: ReviewLayoutOptions },
): RenderElement;
export function visibleTreeNodes(model: ViewModel, options?: TreeOptions): readonly Record<string, unknown>[];
export function moveTreeFocus(
  model: ViewModel, key: string, currentId?: string | null, options?: TreeOptions,
): string | null;
export function typeAheadTreeFocus(
  model: ViewModel,
  query: string,
  currentId?: string | null,
  options?: TreeOptions & { labels?: Record<string, string> },
): string | null;
export const PANEL_LIMIT: 4;
export const PANEL_KEYS: readonly ['ArrowRight', 'ArrowLeft', 'Home', 'End'];
export const PANEL_ORDER: readonly string[];
export interface PanelView {
  viewId: string;
  kind: string;
  lsn: number;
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
export function buildPanels(views: readonly PanelView[], opts?: { activeViewId?: string | null; limit?: number }): PanelLayout;
export function movePanelFocus(layout: PanelLayout, key: string): string | null;
export function buildPanelBar(layout: PanelLayout, labels?: Record<string, string>): RenderElement;
export const REVIEW_STATUSES: readonly ['open', 'changes-requested', 'approved', 'rejected'];
export const REVIEW_THREAD_STATUSES: readonly ['open', 'closed', 'orphaned'];
export const REVIEW_FILE_STATUSES: readonly ['added', 'modified', 'deleted', 'renamed'];
export const REVIEW_DRAFT_MAX: 65536;
export const REVIEW_PENDING_MAX: 64;
export const DRAFT_VERSION: 1;
export const REVIEW_DECISIONS: readonly ['approve', 'request-changes', 'comment'];
export interface ReviewLine { readonly kind: 'context' | 'add' | 'delete'; readonly content: string; }
export interface ReviewHunk { readonly oldStart: number; readonly newStart: number; readonly lines: readonly ReviewLine[]; }
export interface ReviewFile { readonly path: string; readonly status: string; readonly hunks: readonly ReviewHunk[]; }
export interface ReviewReply { readonly author: string | null; readonly body: string; }
export interface ReviewThread {
  readonly id: string;
  readonly status: 'open' | 'closed' | 'orphaned';
  readonly anchor: { readonly file: string; readonly line: number; readonly quote: string };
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
export interface ReviewComposer { readonly file: string; readonly line: number; readonly draft: string; }
export interface ReviewPendingItem { readonly file: string; readonly line: number; readonly body: string; }
export interface ReviewLayoutOptions {
  activeFile?: string | null;
  draft?: string;
  replies?: Record<string, string>;
  composer?: ReviewComposer | null;
  pending?: readonly ReviewPendingItem[];
}
export interface ReviewLayout {
  readonly reviewId: string;
  readonly revision: string | number;
  readonly digest: string;
  readonly status: string;
  readonly agentAlive: boolean;
  readonly openCount: number;
  readonly activeFile: string | null;
  readonly files: readonly Record<string, unknown>[];
  readonly rows: readonly Record<string, unknown>[];
  readonly threads: readonly Record<string, unknown>[];
  readonly counts: Readonly<{ files: number; threads: number; open: number; closed: number; orphaned: number }>;
  readonly draft: string;
  readonly composer: ReviewComposer | null;
  readonly pending: readonly ReviewPendingItem[];
}
export function normalizeReview(input: unknown): ReviewDocument;
export function buildReviewLayout(review: unknown, options?: ReviewLayoutOptions): ReviewLayout;
export function buildReviewTree(layout: ReviewLayout, labels?: Record<string, string>): RenderElement;
export interface ReviewDraftRef { reviewId: string; revision: string | number; digest: string; }
export function draftKey(ref: ReviewDraftRef): string;
export function replyDraftKey(ref: ReviewDraftRef, threadId: string): string;
export function threadDraftKey(ref: ReviewDraftRef, file: string, line: number): string;
export function pendingDraftKey(ref: ReviewDraftRef): string;
export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
export interface ReviewDrafts {
  save(input: ReviewDraftRef & { draft: string }): void;
  load(ref: ReviewDraftRef): string | null;
  discard(ref: ReviewDraftRef): void;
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
export function createReviewDrafts(opts: { storage: DraftStorage }): ReviewDrafts;
export const DRAFT_SYNC_PATH: '/gateway/drafts';
export const DRAFT_SYNC_KEY_MAX: number;
export const DRAFT_SYNC_VALUE_MAX: number;
export interface SyncedReviewDrafts extends ReviewDrafts {
  pull(): Promise<number>;
  idle(): Promise<void>;
}
export function createSyncedReviewDrafts(opts: {
  storage: DraftStorage;
  transport: Pick<Transport, 'request'>;
  onError?: ((error: unknown) => void) | null;
  journal?: DraftStorage | null;
}): SyncedReviewDrafts;
export function relativeLuminance(hex: string): number;
export function contrastRatio(foreground: string, background: string): number;
export function meetsContrast(foreground: string, background: string, opts?: { large?: boolean }): boolean;

export const SELECTION_ACTION: 'view.select';
export const SELECTION_PATH: '/gateway/actions';
export interface SelectionClient {
  select(input: { viewId: string; selection: Record<string, unknown> }): Promise<{
    viewId: string;
    selection: Record<string, unknown>;
    digest: string;
    response: unknown;
  }>;
  currentSelection(viewId: string): unknown;
}
export function createSelectionClient(opts: { transport: Transport; session: string; actionId?: string }): SelectionClient;

export const BUILD_PHASES: readonly string[];
export const BUILD_ACTIONS: Readonly<Record<string, readonly string[]>>;
export function actionsFor(phase: string): readonly string[];
export interface BuildEntry {
  getState(): Record<string, unknown>;
  submit(goal: string): Promise<Record<string, unknown>>;
  inspect(runId?: string): Promise<Record<string, unknown>>;
  planDiff(input: { runId?: string; from: number; to: number }): Promise<Record<string, unknown>>;
  trigger(input?: { runId?: string; definitionDigest?: string }): Promise<Record<string, unknown>>;
  replan(input: { runId?: string; reason: string }): Promise<Record<string, unknown>>;
}
export function createBuildEntry(opts: { transport: Transport; agentId: string; sessionId: string }): BuildEntry;

export const LEARN_REFUSALS: readonly string[];
export function supportLabel(support: unknown): string;
export function judgeCandidate(input: {
  holdout: { with: number; without: number };
  refusals?: readonly string[];
}): { verdict: 'candidate' | 'refused'; refusal: string | null };
export interface LearnEntry {
  getState(): Record<string, unknown>;
  listHistory(opts?: { afterLsn?: number }): Promise<readonly unknown[]>;
  select(runIds: readonly string[]): readonly string[];
  induce(opts?: { context?: Record<string, unknown> | null }): Promise<Record<string, unknown>>;
  register(input: { reviewToken: string; evidence: Record<string, unknown> }): Promise<Record<string, unknown>>;
}
export function createLearnEntry(opts: { transport: Transport; agentId: string }): LearnEntry;

export const INGEST_KINDS: readonly ['doc', 'video', 'code', 'ops'];
export const EXTRACTOR_STATUSES: readonly ['pending', 'running', 'done', 'failed'];
export const GATE_REFUSALS: Readonly<Record<string, string>>;
export const IMPORT_BENEFIT_BOUNDARY: Readonly<Record<string, unknown>>;
export function summarizeExtractors(extractors: unknown): Readonly<Record<string, number>>;
export interface ImportEntry {
  getState(): Record<string, unknown>;
  ingest(input: { uri: string; kind: string }): Promise<Record<string, unknown>>;
  viewWiki(input: { path: string }): Promise<readonly unknown[]>;
}
export function createImportEntry(opts: { transport: Transport }): ImportEntry;

export const EDIT_OPS: readonly ['add', 'delete', 'replace'];
export const EDIT_STEP_BOUND: 2;
export const DEFAULT_TRIALS: 5;
export const SUPPRESS_AFTER: 3;
export function decideAcceptance(input: {
  baseline: number; candidate: number; stepsBefore: number; stepsAfter: number;
}): { readonly accepted: boolean; readonly reason: 'strict-lift' | 'regression' | 'fewer-steps' | 'no-improvement' };
export interface ImproveEntry {
  getState(): Record<string, unknown>;
  propose(input: { digest: string; failureRunIds: readonly string[] }): Promise<Record<string, unknown>>;
  evaluate(opts?: { digest?: string; editId?: string; trials?: number }): Promise<Record<string, unknown>>;
}
export function createImproveEntry(opts: { transport: Transport }): ImproveEntry;
