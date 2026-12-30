// Shared public type declarations for the skills engine inside @agentix-e/operon-runtime.
// Every interface here is re-exported from the package root.

export interface SkillStep { op: string; tool?: string; description?: string; [key: string]: unknown }

export interface Skill {
  digest?: string;
  path?: string[];
  name?: string;
  steps: SkillStep[];
  resources?: string[];
  version?: number;
  aliases?: string[];
  [key: string]: unknown;
}

export interface GateResult {
  gate: string;
  ok: boolean;
  code?: string;
  reason?: string;
}

export interface ResourceChunk { index: number; heading: string; text: string; steps: SkillStep[] }

export interface Resource {
  id: string; digest: string; kind: string; source: string; title: string; chunks: readonly ResourceChunk[];
}

export interface SkillPreferenceRecord {
  schema: 'operon.skill-preference/1';
  pairId: string;
  taskDigest: string;
  aDigest: string;
  bDigest: string;
  outcome: 'a' | 'b' | 'tie' | 'abstain';
  criterion?: string;
}

export interface SkillReviewThread {
  id: string;
  status: string;
  anchor: { file: string; line: number; quote: string };
  replies: readonly { author: string | null; body: string }[];
  resolvedBy?: string | null;
}

export interface SkillReviewStore {
  open(input: { revision: string | number; files: Array<{ path: string; content: string }>; author: string | null }):
    { revision: string | number; digest: string; carried: number; orphaned: number };
  addThread(input: { file: string; line: number; quote: string; body: string; author: string | null }):
    { id: string };
  reply(input: { threadId: string; body: string; author: string | null }):
    { ok: true; replies: number };
  resolve(input: { threadId: string; actor: string | null }): unknown;
  decide(input: { actor: string | null; decision: string | undefined; expectedRevision: unknown; expectedDigest: unknown }):
    unknown;
  readonly threads: readonly SkillReviewThread[];
}

export interface SkillReviewFinding {
  pointer: string;
  body: string;
  severity: string | null;
  rule: string | null;
  replacementStep: SkillStep | null;
}

export interface SkillReviewSkipped {
  total: number;
  byReason: {
    'anchor-drift': number;
    'empty-body': number;
    'invalid-finding': number;
  };
}

export interface SkillReviewProviderRequest {
  contract: 'operon.skills.review-provider';
  skill: Skill;
  revision: string | number;
  reviewId: string;
  context: unknown;
}

export interface SkillReviewProvider {
  name: string;
  review(request: SkillReviewProviderRequest): unknown;
}

export interface SkillReviewRequestedEvent {
  event: 'operon.skills.review.requested';
  eventId: string;
  contract: 'operon.skills.review-provider';
  revision: string | number;
  reviewId: string;
  stepCount: number;
}

export interface SkillReviewCompletedEvent {
  event: 'operon.skills.review.completed';
  eventId: string;
  contract: 'operon.skills.review-provider';
  revision: string | number;
  reviewId: string;
  findings: readonly SkillReviewFinding[];
  skipped: SkillReviewSkipped;
  summary: string | null;
}

export interface SkillReviewDegradedEvent {
  event: 'operon.skills.review.degraded';
  eventId: string;
  contract: 'operon.skills.review-provider';
  revision: string | number;
  reviewId: string;
  code: string;
  cause: string;
}

export type SkillReviewEvent =
  | SkillReviewRequestedEvent
  | SkillReviewCompletedEvent
  | SkillReviewDegradedEvent;

export interface SkillReviewOutcomeCompleted {
  ok: true;
  degraded: false;
  eventId: string;
  reviewId: string;
  revision: string | number;
  digest: string | null;
  findings: readonly SkillReviewFinding[];
  skipped: SkillReviewSkipped;
  summary: string | null;
}

export interface SkillReviewOutcomeDegraded {
  ok: false;
  degraded: true;
  eventId: string;
  reviewId: string;
  revision: string | number;
  digest: string | null;
  code: string;
  cause: string;
  findings: readonly SkillReviewFinding[];
  skipped: SkillReviewSkipped;
  summary: null;
}

export type SkillReviewOutcome = SkillReviewOutcomeCompleted | SkillReviewOutcomeDegraded;

export interface HttpPlanner extends SkillPlanner {
  schema: 'operon.apiskill.planner-http/v1';
  model: string;
  propose(request: PlannerRequest): Promise<unknown>;
  repair(input: PlannerRepairInput): Promise<Record<string, unknown>>;
}

export interface OpenAIFunctionTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/** One text block of a multimodal chat message. */
export interface ToolCallTextPart {
  type: 'text';
  text: string;
}

/** One inline image block; only bounded base64 data URLs are accepted. */
export interface ToolCallImagePart {
  type: 'image_url';
  image_url: { url: string };
}

export type ToolCallContentPart = ToolCallTextPart | ToolCallImagePart;

export interface ToolCallMessage {
  role: string;
  content: string;
  reasoning_content?: string;
  tool_calls?: Array<Record<string, unknown>>;
  tool_call_id?: string;
}

/**
 * One message accepted by `ToolCallClient.call`. Unlike dataset/runner
 * messages its content may also be a bounded array of text and inline image
 * parts, so a host can forward validated screenshots to a vision provider
 * through the same provider-agnostic client.
 */
export interface ToolCallInputMessage {
  role: string;
  content: string | readonly ToolCallContentPart[];
  reasoning_content?: string;
  tool_calls?: Array<Record<string, unknown>>;
  tool_call_id?: string;
}

export interface ParsedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown> | null;
  valid: boolean;
  error: string | null;
}

export interface ToolCallResponse {
  schema: 'operon.apiskill.toolcall/v1';
  provider: string;
  model: string;
  content: string | Record<string, unknown> | null;
  reasoningContent: string | null;
  calls: readonly ParsedToolCall[];
  finishReason: string | null;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number };
}

export interface ToolCallStats {
  schema: 'operon.apiskill.toolcall/v1';
  provider: string;
  model: string;
  requests: number;
  retries: number;
  rateLimited: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  toolCalls: number;
  maxRequests: number | null;
  maxTotalTokens: number | null;
  remainingRequests: number | null;
  remainingTokens: number | null;
}

export interface ToolCallClient {
  schema: 'operon.apiskill.toolcall/v1';
  provider: string;
  model: string;
  call(request?: {
    messages?: ToolCallInputMessage[];
    tools?: unknown[];
    toolChoice?: 'auto' | 'none' | 'required';
    maxTokens?: number;
    temperature?: number;
  }): Promise<ToolCallResponse>;
  stats(): ToolCallStats;
}

export interface ApiOperationSemantics {
  schema: 'operon.apiskill.semantics/v1';
  entity: string;
  action: 'read' | 'list' | 'search' | 'create' | 'update' | 'delete' | 'pay';
  consumes: string[];
  produces: string[];
}

export interface ApiCatalogOperation {
  operationId: string;
  method: string;
  pathTemplate: string;
  summary: string;
  description: string;
  tags: string[];
  parameters: Array<{ name: string; in: string; required: boolean; schema: unknown; example?: unknown; description?: string }>;
  requestBody: { contentType: string; schema: unknown; example: unknown } | null;
  responses: Record<string, { description: string; schema: unknown; example: unknown }>;
  auth: Record<string, unknown> | null;
  headers?: Record<string, string>;
  servers: Array<{ url: string; environment: 'non-prod' | 'prod' }>;
  provenance: Array<{ source: string; locator: string }>;
  semantics?: ApiOperationSemantics;
}

export interface ApiCatalog {
  schema: 'operon.apiskill.catalog/v1';
  operations: ApiCatalogOperation[];
  environments: Record<'non-prod' | 'prod', { baseUrl: string | null; sources: string[] }>;
  sources: { curl: number; postman: number; insomnia: number; openapi: number; samples: number };
  ignoredCode: Array<{ source: string; locator: string; kind: string; bytes: number }>;
  digest: string;
}

export interface ProjectedResponse {
  stepId: string;
  outputs: Record<string, unknown>;
  missing: string[];
  omitted: string[];
  truncated: boolean;
  bytes: number;
  maxBytes: number;
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  xOperon: Record<string, unknown>;
}

export interface PlannerRequest {
  schema: 'operon.apiskill.planner/v1';
  task: string;
  skillSchema: 'operon.apiskill.skill/v1';
  catalog: { schema: 'operon.apiskill.planner/v1'; operations: Array<Record<string, unknown>> };
}

export interface PlannerRepairInput {
  schema: 'operon.apiskill.planner/v1';
  request: PlannerRequest;
  previous: Record<string, unknown>;
  errors: ReadonlyArray<{ stage: string; code: string; message: string }>;
}

export interface SkillPlanner {
  provider: string;
  model?: string;
  propose(request: PlannerRequest): unknown | Promise<unknown>;
  repair?(input: PlannerRepairInput): unknown | Promise<unknown>;
}

export interface SkillRunOutcome {
  schema: 'operon.apiskill.runtime/v1';
  ok: boolean;
  reason: string | null;
  outputs: Record<string, Record<string, unknown>>;
  steps: Array<{ stepId: string; operationId: string; status: unknown; attempts: number; ok: boolean }>;
  calls: number;
}

export interface A2ASkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  inputModes: string[];
  outputModes: string[];
  examples?: string[];
  xOperon: Record<string, unknown>;
}

export interface A2AAgentCard {
  name: string;
  description: string;
  version: string;
  defaultInputModes: string[];
  defaultOutputModes: string[];
  capabilities: { streaming: boolean; pushNotifications: boolean };
  skills: A2ASkill[];
  supportedInterfaces?: Array<{ url: string; protocolBinding: string; protocolVersion: string }>;
}

export interface A2ASignatureEntry { jws: string }

export interface ApiSkillTarget {
  operationId: string;
  method: string;
  environment: 'non-prod' | 'prod';
  baseUrl: string;
  path: string;
  pathTemplate: string;
  url: string;
  host: string;
  port: number;
  hostKey: string;
}

export interface ApiSkillEvaluationTraceEntry {
  stepId: string;
  operationId: string;
  method: string;
  status: number | null;
  via: 'staff-proxy' | null;
  allowed: boolean;
  ok: boolean;
  host: string;
  port: number;
  hostKey: string;
  pathTemplate: string;
  exchangeId: string | null;
  error: string | null;
  attempts?: number;
}

export interface ApiSkillJudgeCalibration {
  kappa: number;
  n: number;
  falseAccepts: number;
  positionFlipRate: number;
  abstainRate?: number;
}

export interface ApiSkillJudgeEvidence {
  schema: 'operon.apiskill.judge-port/1';
  id: string;
  promptVersion: string;
  promptTemplateHash: string;
  modes: Array<'path' | 'answer'>;
  outputs: Array<'correct' | 'incorrect' | 'unresolved'>;
  digest: string;
  calibration: ApiSkillJudgeCalibration;
}

export interface ApiSkillEvaluationInterval {
  delta: number;
  low: number;
  high: number;
  method: 'paired-bootstrap';
  resamples: number;
}

export type JudgeAuditFailure =
  | 'judge-identity' | 'judge-calibration' | 'judge-position' | 'judge-false-accept' | 'judge-significance';

export interface JudgeAuditGate {
  minKappa: number;
  minAuditN: number;
  maxPositionFlipRate: number;
  maxFalseAcceptUpper: number;
  requireSignificance: boolean;
}

export interface JudgeAuditOptions {
  minKappa?: number;
  minAuditN?: number;
  maxPositionFlipRate?: number;
  maxFalseAcceptUpper?: number;
  requireSignificance?: boolean;
}

export interface JudgeAuditChecks {
  identity: boolean;
  calibration: boolean;
  position: boolean;
  falseAccept: boolean;
  significance: boolean;
}

export interface JudgeAuditResult {
  ok: boolean;
  code: 'E_JUDGE_AUDIT_FAILED' | null;
  checks: JudgeAuditChecks;
  failures: JudgeAuditFailure[];
  gate: JudgeAuditGate;
}

export interface ApiSkillEvaluation {
  schema: 'operon.apiskill.evaluation/v1';
  pass: boolean;
  environment: 'non-prod';
  transport: 'staff-proxy';
  skillDigest: string;
  catalogDigest: string;
  error: string | null;
  trace: ApiSkillEvaluationTraceEntry[];
  outputs: Record<string, Record<string, unknown>>;
  digest: string;
  judge?: ApiSkillJudgeEvidence;
  interval?: ApiSkillEvaluationInterval;
}

export interface ApiSkillExecution {
  schema: 'operon.apiskill.execution/v1';
  ok: boolean;
  environment: 'prod';
  transport: 'staff-proxy';
  changeSetId: string;
  manifestDigest: string;
  skillDigest: string;
  catalogDigest: string;
  error: string | null;
  trace: ApiSkillEvaluationTraceEntry[];
  outputs: Record<string, Record<string, unknown>>;
  digest: string;
}

export interface StaffProxyClient {
  transport: 'staff-proxy';
  invoke(request: Record<string, unknown>): unknown | Promise<unknown>;
}

export interface StaffProxyRetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  throttleBaseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  readMethods?: readonly string[];
  retryStatuses?: readonly number[];
  retryOnTimeout?: boolean;
  budgetCapacity?: number;
  throttleRetryCost?: number;
  transientRetryCost?: number;
  budgetReplenishPerCall?: number;
}

export interface StaffProxyMetrics {
  schema: 'operon.apiskill.staff-proxy.metrics/v1';
  calls: number;
  denied: number;
  attempts: number;
  retries: number;
  rateLimited: number;
  serverErrors: number;
  timeouts: number;
  budgetBlocked: number;
  recovered: number;
  exhausted: number;
  writesNotRetried: number;
  transportErrors: number;
  backoffMs: number;
  retryTokens: number;
  retryBudgetCapacity: number;
}

export interface CredentialGate {
  attempt(input: { sessionId: string; principal: string; token: string }): Readonly<Record<string, unknown>>;
  submitCredential(input: { sessionId: string; interruptId: string; credential: string; by: string }): Readonly<Record<string, unknown>>;
  audit(): ReadonlyArray<Record<string, unknown>>;
}

export interface StaffProxyHitlHub {
  open(task: Record<string, unknown>): { id: string };
  get(taskId: string): HitlTask | null;
}

export interface StaffProxy {
  open(input: { sessionId: string; principal: string; token: string; runId?: string }): Readonly<Record<string, unknown>>;
  submitCredential(input: { sessionId: string; interruptId: string; credential: string; by: string }): Readonly<Record<string, unknown>>;
  call(input: {
    sessionId: string;
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: unknown;
    tool?: string;
  }): Promise<Readonly<Record<string, unknown>>>;
  audit(): ReadonlyArray<Record<string, unknown>>;
  auditJsonl(): string;
  credentialAudit(): ReadonlyArray<Record<string, unknown>>;
  metrics(): StaffProxyMetrics;
}

export interface StaffProxyRpcServer {
  readonly schema: 'operon.apiskill.staff-proxy.rpc/v1';
  listen(): Promise<{ host: string; port: number }>;
  address(): { host: string; port: number } | null;
  connections(): number;
  close(): Promise<void>;
  closeNow(): Promise<void>;
}

export interface StaffProxyRpcClient {
  readonly schema: 'operon.apiskill.staff-proxy.rpc/v1';
  open(input: { sessionId: string; principal: string; token: string; runId?: string }): Promise<Readonly<Record<string, unknown>>>;
  submitCredential(input: { sessionId: string; interruptId: string; credential: string; by: string }): Promise<Readonly<Record<string, unknown>>>;
  call(input: {
    sessionId: string;
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: unknown;
    tool?: string;
  }): Promise<Readonly<Record<string, unknown>>>;
  audit(): Promise<ReadonlyArray<Readonly<Record<string, unknown>>>>;
  auditJsonl(): Promise<string>;
  credentialAudit(): Promise<ReadonlyArray<Readonly<Record<string, unknown>>>>;
  metrics(): Promise<StaffProxyMetrics>;
  close(): void;
}

export interface NetworkWhitelistItem {
  environment: 'non-prod' | 'prod';
  permanent: boolean;
  host: string;
  port: number;
  hostKey: string;
  method: string;
  path: string;
  urlTemplate: string;
  operationId: string;
  stepId: string;
  reason: string;
}

export interface ApiSkillReleaseChangeSet {
  schema: 'operon.apiskill.release/v1';
  kind: 'api-skill-release';
  id: string;
  manifestDigest: string;
  skill: { name: string; version: string; digest: string; stepCount: number; operations: Array<{ stepId: string; operationId: string; method: string; path: string }> };
  catalogDigest: string;
  evaluation: Record<string, unknown>;
  networkWhitelist: NetworkWhitelistItem[];
  evaluationNetwork: NetworkWhitelistItem[];
  judgeDigest?: string;
  tenant: string | null;
  requestedBy: string;
  at: string;
  note: string;
}

export interface ApiSkillReleaseTask {
  taskId: string;
  kind: 'api-skill-release';
  subjectDigest: string;
  binding: {
    changeSetId: string;
    skillDigest: string;
    catalogDigest: string;
    evaluationDigest: string;
    networkWhitelist: NetworkWhitelistItem[];
    evaluationNetwork: NetworkWhitelistItem[];
    tenant: string | null;
    approvalQuorum: number;
  };
  prompt: Record<string, unknown>;
  revision: number;
  decisionSchema: { allowed: string[]; reasonRequiredFor: string[]; approvalVerdicts: string[] };
  status: 'open' | 'resolved';
  result: Record<string, unknown> | null;
  approvalsRequired: number;
  approvals: Array<Record<string, unknown>>;
}

export interface ReleaseTaskHub {
  quorum: number;
  open(task: Record<string, unknown>): string;
  answer(taskId: string, answer: Record<string, unknown>): {
    ok: boolean; duplicate?: boolean; verdict?: string; code?: string;
    pending?: boolean; approvals?: number; required?: number;
  };
  get(taskId: string): ApiSkillReleaseTask | null;
}

export interface ApiSkillFactEntry {
  kind: 'ApiSkillEvaluated' | 'ApiSkillReleaseRequested' | 'ApiSkillReleaseApproved';
  runId: string;
  taskPath: string;
  idemKey: string;
  payload: Record<string, unknown>;
}

export interface HitlHttpEvent { id: string | null; event: string; data: unknown }

export interface HitlHttpClient {
  baseUrl: string;
  list(query?: { status?: string; kind?: string }): Promise<Array<Record<string, unknown>>>;
  get(taskId: string): Promise<Record<string, unknown>>;
  answer(taskId: string, answer: Record<string, unknown>): Promise<Record<string, unknown>>;
  cancel(taskId: string, body?: Record<string, unknown>): Promise<Record<string, unknown>>;
  events(taskId: string, handlers: {
    onEvent: (event: HitlHttpEvent) => void;
    afterId?: number;
    signal?: AbortSignal;
  }): Promise<{ frames: number }>;
}

export interface HitlDecisionSchema {
  allowed: string[];
  reasonRequiredFor: string[];
}

export interface HitlRecordedAnswer {
  answerId: string;
  revision: number;
  verdict: string;
  by: string;
  reason: string | null;
  at: number;
}

export interface HitlCancelReason {
  by: string | null;
  reason: string | null;
  at: number;
}

export type HitlTaskKind = 'release' | 'ask' | 'authorization' | 'credential-reauth';

export interface HitlTask {
  id: string;
  kind: HitlTaskKind;
  title: string;
  status: 'open' | 'answered' | 'cancelled' | 'expired';
  revision: number;
  subjectDigest: string;
  decisionSchema: HitlDecisionSchema;
  prompt: Record<string, unknown>;
  binding: Record<string, unknown>;
  requestedBy: string | null;
  createdAt: number;
  expiresAt: number | null;
  answer: HitlRecordedAnswer | null;
  cancelReason: HitlCancelReason | null;
}

export interface HitlEvent {
  id: number;
  type: 'RUN_STARTED' | 'STATE_SNAPSHOT' | 'STATE_DELTA' | 'CUSTOM' | 'RUN_FINISHED';
  taskId: string;
  at: number;
  data: Record<string, unknown>;
}

export type HitlOutcome =
  | { ok: true; duplicate: boolean; task: HitlTask }
  | { ok: true; task: HitlTask }
  | { ok: false; code: string; message: string };

export type HitlEventsOutcome =
  | { ok: true; task: HitlTask; events: HitlEvent[] }
  | { ok: false; code: string; message: string };

export interface HitlHub {
  open(task: {
    kind: HitlTaskKind;
    subjectDigest: string;
    title?: string;
    revision?: number;
    prompt?: Record<string, unknown>;
    binding?: Record<string, unknown>;
    requestedBy?: string | null;
    expiresAt?: number | null;
  }): HitlTask;
  get(taskId: string): HitlTask | null;
  list(query?: { status?: string; kind?: string }): HitlTask[];
  answer(taskId: string, answer: Record<string, unknown>): HitlOutcome;
  cancel(taskId: string, body?: Record<string, unknown>): HitlOutcome;
  events(taskId: string, options?: { after?: number }): HitlEventsOutcome;
  subscribe(taskId: string, listener: (event: HitlEvent) => void): () => void;
}

export interface ConnectTransportMetrics {
  schema: 'operon.apiskill.connect-transport.metrics/v1';
  calls: number;
  attempts: number;
  tunnelFailures: number;
  failovers: number;
  upstreamFailures: number;
  byEndpoint: number[];
}

export interface ConnectTransportRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer | Record<string, unknown> | unknown[] | null;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface ConnectTransportResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  bytes: number;
  truncated: boolean;
}

export interface ConnectTransport {
  request(request?: ConnectTransportRequest): Promise<ConnectTransportResponse>;
  metrics(): ConnectTransportMetrics;
}

export type ConnectProxySpec = string | { host: string; port: number; username?: string; password?: string };

export interface HttpTransportMetrics {
  schema: 'operon.apiskill.http-transport.metrics/v1';
  calls: number;
  attempts: number;
  responses: number;
  timeouts: number;
  transportErrors: number;
  bytesRead: number;
  truncated: number;
}

export interface HttpTransportRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer | Record<string, unknown> | unknown[] | null;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface HttpTransportResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  bytes: number;
  truncated: boolean;
}

export interface HttpTransport {
  request(request?: HttpTransportRequest): Promise<HttpTransportResponse>;
  metrics(): HttpTransportMetrics;
}

export interface CatalogGrantImpact {
  catalogChanged: boolean;
  skillChanged: boolean;
  added: NetworkWhitelistItem[];
  removed: NetworkWhitelistItem[];
  retained: NetworkWhitelistItem[];
  requiresReview: boolean;
}

export interface ApiSkillLifecycleRecord {
  changeSet: ApiSkillReleaseChangeSet;
  taskId: string;
  status: 'open' | 'approved' | 'rejected' | 're-review-required';
  applied: number;
}

export interface ApiSkillLifecycle {
  request(options?: unknown): { changeSet: ApiSkillReleaseChangeSet; task: ApiSkillReleaseTask };
  answer(options: { taskId: string; answer: Record<string, unknown> }): Record<string, unknown>;
  get(manifestDigest: string): ApiSkillLifecycleRecord | null;
  reconcile(options: { skill: Record<string, unknown>; catalog: ApiCatalog }): {
    reviewed: number;
    revoked: number;
    requiresReview: boolean;
    items: Array<Record<string, unknown>>;
  };
}

export interface ChatMessage { role: string; content: string; }

export interface ChatUsage { promptTokens: number; completionTokens: number; totalTokens: number; }

export interface ChatResult {
  schema: string;
  provider: string;
  model: string;
  content: string | Record<string, unknown>;
  finishReason: string | null;
  usage: ChatUsage;
}

export interface ChatStats {
  schema: string;
  provider: string;
  model: string;
  requests: number;
  retries: number;
  rateLimited: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  maxRequests: number | null;
  maxTotalTokens: number | null;
  remainingRequests: number | null;
  remainingTokens: number | null;
}

export interface ChatClient {
  schema: string;
  provider: string;
  model: string;
  chat(messages: ChatMessage[], options?: {
    maxTokens?: number; temperature?: number; responseFormat?: boolean; purpose?: string;
  }): Promise<ChatResult>;
  stats(): ChatStats;
}

export interface EmbeddingClient {
  schema: string;
  model: string;
  embed(texts: string[]): Promise<ReadonlyArray<ReadonlyArray<number>>>;
  stats(): Readonly<{
    schema: string; model: string; requests: number; retries: number;
    rateLimited: number; embeddedTexts: number; totalTokens: number;
    maxTotalTokens: number | null; remainingTokens: number | null;
  }>;
}

export interface MappingCatalogItem { kind: 'tool' | 'skill' | 'resource'; id: string }

export interface MappingEntry extends MappingCatalogItem { effect: 'permit' | 'deny' }

export interface RequestMappingTaskInput {
  workflowKind: 'resource2skill' | 'skillopt';
  catalog: readonly MappingCatalogItem[];
  subjectDigest: string;
  coverage?: readonly string[];
  title?: string;
  requestedBy?: string;
  expiresAt?: number;
  revision?: number;
}

export interface MappingAnswerValidatorOptions {
  isPermissionManager: (actorId: string) => boolean;
}

export type DisclosureKind =
  | 'access-mapping' | 'network-prod' | 'network-eval' | 'tool-effects' | 'skill-steps' | 'evaluation';

export interface DisclosureItem {
  readonly itemId: DisclosureKind;
  readonly kind: DisclosureKind;
  readonly title: string;
  readonly path: string;
  readonly content: string;
  readonly lines: number;
  readonly anchor: { readonly startLine: 1; readonly endLine: number };
  readonly commentable: true;
  readonly digest: string;
}

export interface AccessDisclosure {
  readonly schema: 'operon.access-disclosure/1';
  readonly items: readonly DisclosureItem[];
  readonly digest: string;
}

export interface DisclosureAnnotationInput {
  itemId: DisclosureKind;
  startLine: number;
  endLine: number;
  quote: string;
  body: string;
  suggestion?: string;
}

export interface DisclosureAnnotation {
  readonly itemId: DisclosureKind;
  readonly startLine: number;
  readonly endLine: number;
  readonly quote: string;
  readonly body: string;
  readonly suggestion: string | null;
}

export interface RecordedMappingRef {
  mappingDigest: string;
  entries: readonly MappingEntry[];
  taskId?: string;
  answerId?: string;
  by?: string;
}

export interface BuildDisclosureInput {
  skill: Record<string, unknown>;
  catalog: Record<string, unknown>;
  mapping: RecordedMappingRef;
  evaluation?: Record<string, unknown>;
}
