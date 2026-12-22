// @agentix-e/operon-skills -- type declarations.

export const FORBIDDEN_OPS: readonly string[];
export const FETCH_OPS: readonly string[];
export const PRODUCE_OPS: readonly string[];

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
export function allowedOps(registry: unknown): Set<string>;
export function evaluateGates(
  skill: Skill,
  context?: { registry?: unknown; holdout?: { withSkill: number; without: number } },
): {
  ok: boolean;
  gate: string | null;
  code: string | null;
  reason?: string;
  gates: GateResult[];
  order: readonly string[];
};

export function tokenize(text: string): string[];
export function buildIndex(docs: Skill[]): unknown;
export function search(index: unknown, query: string, options?: { topK?: number }):
  Array<{ doc: Skill; id: string | null; score: number }>;
export const BM25_K1: number;
export const BM25_B: number;
export const PATH_PRIOR: number;

export class SkillWiki {
  put(skill: Skill): Skill & { digest: string; version: number; aliases: readonly string[] };
  get(digest: string): (Skill & { digest: string }) | null;
  list(): Array<Skill & { digest: string }>;
  children(prefix?: string[]): Array<Skill & { digest: string }>;
  retrieve(query: string, options?: { topK?: number }):
    Array<{ digest: string; path: string[]; name: string; score: number }>;
}

export class AliasLedger {
  versionOf(digest: string): number;
  promote(oldDigest: string, newDigest: string, expectedVersion: number): Record<string, unknown>;
  resolve(digest: string): { ok: boolean; digest?: string; chain: string[]; code?: string };
}

export const INGEST_KINDS: readonly string[];
export class IngestError extends Error { code: string; details: Record<string, unknown> }
export interface ResourceChunk { index: number; heading: string; text: string; steps: SkillStep[] }
export interface Resource {
  id: string; digest: string; kind: string; source: string; title: string; chunks: readonly ResourceChunk[];
}
export function ingest(input: { kind?: string; source?: string; text?: string }): Resource;
export function candidateFromResource(resource: Resource, options?: { path?: string[] }): Skill;

export function induceSkill(traces: Array<Record<string, unknown>>, options?: { minTraces?: number }): {
  k: number; threshold: number; admitted: string[]; steps: SkillStep[];
  statistics: Array<{ op: string; presence: number; meanPosition: number }>;
};
export function induceVariants(traces: Array<Record<string, unknown>>, options?: { minPerContext?: number }):
  Array<{ context: string; k: number; threshold: number; admitted: string[]; steps: SkillStep[] }>;

export const REFINE_DEFAULTS: Readonly<{ maxDelta: number; maxProposals: number; suppressAfter: number }>;
export const SKILL_PREFERENCE_SCHEMA: 'operon.skill-preference/1';
export class RefineError extends Error { code: string; details: Record<string, unknown> }
export interface SkillPreferenceRecord {
  schema: 'operon.skill-preference/1';
  pairId: string;
  taskDigest: string;
  aDigest: string;
  bDigest: string;
  outcome: 'a' | 'b' | 'tie' | 'abstain';
  criterion?: string;
}
export function applyEdit(skill: Skill, edit: unknown, options?: { maxDelta?: number }):
  { ok: true; skill: Skill } | { ok: false; code: string; reason: string };
export function refineSkill(skill: Skill, input: {
  proposals?: unknown[];
  evaluate?: (skill: Skill) => number;
  evaluateDetail?: (skill: Skill) => { score: number; criterion?: string } | null | undefined;
  preferenceSink?: (record: SkillPreferenceRecord) => void;
  taskDigest?: string;
  tieTolerance?: number;
  maxDelta?: number;
  maxProposals?: number;
  suppressAfter?: number;
}): {
  skill: Skill;
  initial: number;
  baseline: number;
  accepted: Array<Record<string, unknown>>;
  rejected: Array<Record<string, unknown>>;
  suppressed: Array<Record<string, unknown>>;
  rejectedBuffer: Array<Record<string, unknown>>;
};

export const LIFECYCLE_DEFAULTS: Readonly<Record<string, unknown>>;
export function resolveLifecycleConfig(config?: Record<string, unknown>): {
  config: Record<string, unknown>;
  errors: Array<{ path: string; message: string }>;
};
export function admitTraces(traces: Array<Record<string, unknown>>, admission?: Record<string, unknown>): {
  admitted: Array<Record<string, unknown>>;
  rejected: Array<{ index: number; reason: string }>;
};
export function dueDistill(input?: Record<string, unknown>): Record<string, unknown>;
export function refineSignal(input?: Record<string, unknown>): Record<string, unknown>;
export const SKILL_REVIEW_FILE: string;
export const SKILL_REVIEW_STATES: readonly string[];
export class SkillReviewError extends Error { code: string; details: Record<string, unknown> }
export interface SkillReviewStore {
  open(input: { revision: string | number; files: Array<{ path: string; content: string }>; author: string | null }):
    { revision: string | number; digest: string; carried: number; orphaned: number };
  addThread(input: { file: string; line: number; quote: string; body: string; author: string | null }):
    { id: string };
  decide(input: { actor: string | null; decision: string; expectedRevision: string | number; expectedDigest: string }):
    unknown;
}
export function skillReviewFiles(skill: Skill): Array<{ path: string; content: string }>;
export function createSkillReview(options?: { store?: SkillReviewStore; reviewId?: string }): {
  submit(skill: Skill, options?: { revision?: string | number; author?: string | null }): {
    reviewId: string; revision: string | number; digest: string; steps: number; carried: number; orphaned: number;
  };
  annotate(input?: { pointer?: string; body?: string; author?: string | null }): {
    threadId: string; pointer: string; line: number; revision: string | number; digest: string;
  };
  proposeEdit(input?: { ops?: unknown; revision?: string | number }):
    { ok: true; proposalId: string; revision: string | number; digest: string; before: unknown; after: unknown }
    | { ok: false; code: string; reason: string };
  decide(input?: {
    decision?: string; note?: string; actor?: string | null;
    expectedRevision?: string | number; expectedDigest?: string;
  }): { ok: true; reviewId: string; decision: Record<string, unknown> };
  register(input?: { wiki?: SkillWiki; skill?: Skill }):
    { ok: true; reviewId: string; node: Skill & { digest: string } } | { ok: false; code: string };
  status(): Record<string, unknown>;
};
export function hash(value: unknown): string;
export function hashCanonicalJson(canonicalJson: string): string;
export function canonical(value: unknown): string;

export const API_SKILL_CATALOG_SCHEMA: 'operon.apiskill.catalog/v1';
export const API_SKILL_SCHEMA: 'operon.apiskill.skill/v1';
export const API_SKILL_ERRORS: Readonly<Record<string, string>>;
export const API_SKILL_ENVIRONMENT_PARAMETER: 'ENVIRONMENT';
export const ARAZZO_VERSION: '1.0.1';
export const API_SKILL_SEMANTICS_SCHEMA: 'operon.apiskill.semantics/v1';
export const PROJECTION_DEFAULT_MAX_BYTES: 65536;
export const API_SKILL_MCP_SCHEMA: 'operon.apiskill.mcp/v1';
export const API_SKILL_PLANNER_SCHEMA: 'operon.apiskill.planner/v1';
export const API_SKILL_PLANNER_MAX_REPAIR_ROUNDS: 4;
export const API_SKILL_HTTP_PLANNER_SCHEMA: 'operon.apiskill.planner-http/v1';
export const HTTP_PLANNER_DEFAULTS: Readonly<{
  provider: string;
  path: string;
  timeoutMs: number;
  maxResponseBytes: number;
  maxTokens: number;
  temperature: number;
  responseFormat: boolean;
}>;
export class PlannerError extends ApiSkillError {}
export interface HttpPlanner extends SkillPlanner {
  schema: 'operon.apiskill.planner-http/v1';
  model: string;
  propose(request: PlannerRequest): Promise<unknown>;
  repair(input: PlannerRepairInput): Promise<Record<string, unknown>>;
}
export function createOpenAICompatiblePlanner(options: {
  model: string;
  baseUrl: string;
  provider?: string;
  path?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxTokens?: number;
  temperature?: number;
  responseFormat?: boolean;
  fetchImpl?: typeof fetch;
}): HttpPlanner;
export const API_SKILL_TOOL_CALL_SCHEMA: 'operon.apiskill.toolcall/v1';
export const TOOL_CALL_DEFAULTS: Readonly<{
  provider: string;
  path: string;
  timeoutMs: number;
  maxResponseBytes: number;
  maxTokens: number;
  temperature: number;
  toolChoice: 'auto' | 'none' | 'required';
}>;
export const TOOL_CHOICES: readonly ['auto', 'none', 'required'];
export interface OpenAIFunctionTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}
export function normalizeOpenAITools(
  tools: unknown,
  options?: { environment?: 'non-prod' | 'prod'; coerceTypes?: boolean },
): readonly OpenAIFunctionTool[];
export interface ToolCallMessage {
  role: string;
  content: string;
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
export function toolCallArgumentText(call: unknown): string | null;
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
    messages?: ToolCallMessage[];
    tools?: unknown[];
    toolChoice?: 'auto' | 'none' | 'required';
    maxTokens?: number;
    temperature?: number;
  }): Promise<ToolCallResponse>;
  stats(): ToolCallStats;
}
export function createToolCallClient(options: {
  model: string;
  baseUrl: string;
  provider?: string;
  path?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxTokens?: number;
  temperature?: number;
  toolChoice?: 'auto' | 'none' | 'required';
  fetchImpl?: typeof fetch;
  maxRequests?: number;
  maxTotalTokens?: number;
}): ToolCallClient;
export type BfclCategory =
  | 'simple_python' | 'multiple' | 'parallel' | 'parallel_multiple' | 'irrelevance'
  | 'live_simple' | 'live_multiple' | 'live_parallel' | 'live_parallel_multiple'
  | 'live_relevance' | 'live_irrelevance';
export const BFCL_EVALUATOR_SCHEMA: 'operon.apiskill.bfcl/v1';
export const BFCL_CATEGORIES: readonly BfclCategory[];
export interface BfclEvaluation {
  schema: 'operon.apiskill.bfcl/v1';
  valid: boolean;
  errorType: string | null;
  errors: readonly string[];
}
export function evaluateBfclResponse(input: {
  category: BfclCategory;
  functions: Array<Record<string, unknown>>;
  calls: Array<{ name?: unknown; arguments?: unknown; valid?: boolean; error?: string | null }>;
  answers?: Array<Record<string, unknown>>;
  options?: { convertDots?: boolean };
}): BfclEvaluation;
export const BFCL_RUN_SCHEMA: 'operon.apiskill.bfcl-run/v1';
export interface BfclRunItem {
  id: string;
  category: BfclCategory;
  messages: ToolCallMessage[];
  functions: Array<Record<string, unknown>>;
  groundTruth?: Array<Record<string, unknown>>;
}
export interface BfclCategoryRunStats {
  total: number;
  attempted: number;
  passed: number;
  failed: number;
  notRun: number;
  accuracy: number | null;
  errorsByType: Record<string, number>;
}
export interface BfclArmReport {
  schema: 'operon.apiskill.bfcl-run/v1';
  status: 'completed' | 'budget-exhausted';
  selected: number;
  attempted: number;
  passed: number;
  failed: number;
  notRun: number;
  accuracy: number | null;
  coverage: number;
  categories: Record<string, BfclCategoryRunStats>;
  failures: Array<{ id: string; category: BfclCategory; errorType: string; errors: readonly string[] }>;
  budgetError: string | null;
  client: ToolCallStats;
}
export function runBfclArm(options: {
  client: ToolCallClient;
  items: BfclRunItem[];
  categories?: BfclCategory[];
  limitPerCategory?: number;
  systemPrompt?: string;
  maxTokens?: number;
  temperature?: number;
  toolChoice?: 'auto' | 'none' | 'required';
  convertDots?: boolean;
}): Promise<BfclArmReport>;
export const BFCL_MULTI_TURN_RUN_SCHEMA: 'operon.apiskill.bfcl-multi-turn-run/v1';
export const BFCL_MULTI_TURN_MAX_STEPS: 20;
export const BFCL_MULTI_TURN_MISSED_PROMPT: string;
export function decodeBfclModelStep(step: unknown): string[];
export interface BfclMultiTurnRunItem {
  id: string;
  category: BfclMultiTurnCategory;
  question: Array<Array<{ role: string; content: string }>>;
  involvedClasses: string[];
  initialConfig?: Record<string, unknown>;
  functions: Array<Record<string, unknown>>;
  groundTruth: string[][];
  missedFunction?: Record<string, Array<Record<string, unknown>>>;
}
export interface BfclMultiTurnArmReport {
  schema: 'operon.apiskill.bfcl-multi-turn-run/v1';
  status: 'completed' | 'budget-exhausted';
  selected: number;
  attempted: number;
  passed: number;
  failed: number;
  notRun: number;
  accuracy: number | null;
  coverage: number;
  categories: Record<string, BfclCategoryRunStats>;
  failures: Array<{ id: string; category: BfclMultiTurnCategory; errorType: string; errors: readonly string[] }>;
  budgetError: string | null;
  client: ToolCallStats;
}
export function runBfclMultiTurnArm(options: {
  client: ToolCallClient;
  items: BfclMultiTurnRunItem[];
  categories?: BfclMultiTurnCategory[];
  limitPerCategory?: number;
  systemPrompt?: string;
  maxTokens?: number;
  temperature?: number;
  toolChoice?: 'auto' | 'none' | 'required';
  maxStepsPerTurn?: number;
}): Promise<BfclMultiTurnArmReport>;
export const API_SKILL_ENVIRONMENTS: readonly ['non-prod', 'prod'];
export const API_SKILL_EVALUATION_SCHEMA: 'operon.apiskill.evaluation/v1';
export const API_SKILL_RELEASE_SCHEMA: 'operon.apiskill.release/v1';
export const API_SKILL_EVALUATION_TRANSPORT: 'staff-proxy';
export const API_SKILL_FACT_SCHEMA: 'operon.apiskill.facts/v1';
export const API_SKILL_FACT_KINDS: { EVALUATED: 'ApiSkillEvaluated'; REQUESTED: 'ApiSkillReleaseRequested'; APPROVED: 'ApiSkillReleaseApproved' };
export const API_SKILL_RUNTIME_SCHEMA: 'operon.apiskill.runtime/v1';
export const ARAZZO_RUNTIME_DEFAULT_MAX_TRANSITIONS: 100;
export const API_SKILL_A2A_SCHEMA: 'operon.apiskill.a2a/v1';
export const A2A_PROTOCOL_VERSION: '1.0';
export class ApiSkillError extends Error { code: string; details: Record<string, unknown> }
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
export function ingestApiSkill(input?: {
  curl?: string[]; postman?: unknown[]; insomnia?: unknown[]; openapi?: unknown[]; samples?: Array<string | Record<string, unknown>>;
  overrides?: Partial<Record<'non-prod' | 'prod', string>>;
}): ApiCatalog;
export function classifyEnvironment(url: string, explicit?: 'non-prod' | 'prod' | null): 'non-prod' | 'prod';
export function normalizePathTemplate(path: string): string;
export function composeSkill(options: {
  catalog: ApiCatalog; task: string; name?: string; version?: string; inputs?: Record<string, unknown>;
}): Record<string, unknown>;
export function validateSkill(skill: Record<string, unknown>, catalog: ApiCatalog): { ok: true; steps: number };
export function toArazzo(skill: Record<string, unknown>, catalog: ApiCatalog): Record<string, unknown>;
export function singularEntity(segment: string): string;
export function semanticTypeOfField(fieldName: string, entity?: string): string | null;
export function deriveSemantics(operation: Record<string, unknown> | null | undefined): ApiOperationSemantics;
export function responseIdPath(operation: Record<string, unknown> | null | undefined): string;
export interface ProjectedResponse {
  stepId: string;
  outputs: Record<string, unknown>;
  missing: string[];
  omitted: string[];
  truncated: boolean;
  bytes: number;
  maxBytes: number;
}
export function projectResponse(
  skill: Record<string, unknown>, stepId: string, body: unknown, options?: { maxBytes?: number },
): ProjectedResponse;
export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  xOperon: Record<string, unknown>;
}
export function toMcpTools(
  catalog: ApiCatalog | { operations: unknown[] }, options?: { environment?: 'non-prod' | 'prod' },
): { schema: 'operon.apiskill.mcp/v1'; environment: 'non-prod' | 'prod'; baseUrl: string | null; tools: McpTool[] };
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
export function plannerCatalogView(
  catalog: ApiCatalog | { operations: unknown[] },
): { schema: 'operon.apiskill.planner/v1'; operations: Array<Record<string, unknown>> };
export function planSkill(options: {
  catalog: ApiCatalog; task: string; planner: SkillPlanner; name?: string; version?: string;
  inputs?: Record<string, unknown>; maxRepairRounds?: number;
}): Promise<{
  ok: true;
  source: 'planner' | 'deterministic';
  provider: string;
  model: string | null;
  skill: Record<string, unknown>;
  errors: Array<{ stage: string; code: string; message: string }>;
  repairs: Array<{ stepId: string | null; field: 'operationId' | 'method' | 'path'; from: string | null; to: string }>;
  repairRounds: number;
}>;
export interface SkillRunOutcome {
  schema: 'operon.apiskill.runtime/v1';
  ok: boolean;
  reason: string | null;
  outputs: Record<string, Record<string, unknown>>;
  steps: Array<{ stepId: string; operationId: string; status: unknown; attempts: number; ok: boolean }>;
  calls: number;
}
export function fromArazzo(document: Record<string, unknown>, catalog: ApiCatalog): Record<string, unknown>;
export function executeSkill(
  skill: Record<string, unknown>, catalog: ApiCatalog | { operations: unknown[] }, options?: {
    inputs?: Record<string, unknown>;
    transport: { invoke(request: Record<string, unknown>): unknown | Promise<unknown> };
    maxTransitions?: number;
  },
): Promise<SkillRunOutcome>;
export function runArazzo(
  document: Record<string, unknown>, catalog: ApiCatalog, options?: {
    inputs?: Record<string, unknown>;
    transport: { invoke(request: Record<string, unknown>): unknown | Promise<unknown> };
    maxTransitions?: number;
  },
): Promise<SkillRunOutcome>;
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
export const A2A_SIGNATURE_ALGORITHMS: readonly ['HS256', 'RS256'];
export interface A2ASignatureEntry { jws: string }
export function signA2AAgentCard(
  card: Record<string, unknown>,
  options?: { alg?: 'HS256' | 'RS256'; key?: string | Buffer; kid?: string },
): Record<string, unknown>;
export function verifyA2AAgentCard(
  card: unknown,
  options?: { key?: string | Buffer },
): boolean;
export function toA2ASkills(
  catalog: ApiCatalog | { operations: unknown[] },
  options?: {
    name?: string; description?: string; version?: string; endpoint?: string;
    signer?: { alg?: 'HS256' | 'RS256'; key?: string | Buffer; kid?: string };
  },
): { schema: 'operon.apiskill.a2a/v1'; protocolVersion: '1.0'; agentCard: A2AAgentCard & { signatures?: A2ASignatureEntry[] } };
export function jcsStringify(value: unknown): string;
export function jcsBytes(value: unknown): Buffer;
export interface RestBenchPath { method: string; path: string;
}
export function normalizeRestBenchPath(entry: string | { method?: unknown; path?: unknown }): RestBenchPath;
export function normalizeRestBenchSolution(solution: string | unknown[]): RestBenchPath[];
export function isSubsequence(gold: RestBenchPath[], predicted: RestBenchPath[]): boolean;
export function rankCatalogOperations(
  catalog: ApiCatalog | { operations: unknown[] },
  instruction: string,
  options?: { limit?: number; scoring?: 'lexical' | 'bm25' },
): Array<{ operationId: string; score: number }>;
export function evaluateRestBenchRecall(options: {
  catalog: ApiCatalog | { operations: unknown[] };
  tasks: Array<{ id: string | number; instruction: string; solution: string | unknown[] }>;
  topK?: number;
  scoring?: 'lexical' | 'bm25';
}): {
  total: number;
  topK: number;
  scoring: 'lexical' | 'bm25';
  meanRecallAtK: number;
  allGoldAtKRate: number;
  mrr: number;
  tasks: Array<{
    id: string; matchedGold: number; hitAtK: number; recallAtK: number;
    firstGoldRank: number | null; allGoldAtK: boolean; ranked: string[];
  }>;
};
export const SKILL_TRANSFER_SCHEMA: 'operon.apiskill.transfer/v1';
export type SkillTransferOutcome = 'improved' | 'regressed' | 'unchanged-pass' | 'unchanged-fail';
export function evaluateSkillTransfer(options: {
  tasks: Array<{ id: string | number; withSkill: boolean; withoutSkill: boolean }>;
}): {
  schema: 'operon.apiskill.transfer/v1';
  total: number;
  withSkillPass: number;
  withoutSkillPass: number;
  improved: number;
  regressed: number;
  unchangedPass: number;
  unchangedFail: number;
  negativeTransferCount: number;
  negativeTransferRate: number;
  positiveTransferRate: number;
  withSkillRate: number;
  withoutSkillRate: number;
  delta: number;
  tasks: Array<{
    id: string; withSkill: boolean; withoutSkill: boolean; outcome: SkillTransferOutcome; delta: number;
  }>;
};
export function evaluateRestBench(options: {
  tasks: Array<{ id: string | number; instruction?: string; solution: string | unknown[] }>;
  predictions: Record<string, string | unknown[] | undefined>;
}): {
  total: number;
  correctPath: number;
  correctPathRate: number;
  exactPath: number;
  exactPathRate: number;
  averageDelta: number;
  tasks: Array<{
    id: string; goldSteps: number; predictedSteps: number; correctPath: boolean; exact: boolean; delta: number;
  }>;
};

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
export function resolveTarget(
  catalog: ApiCatalog,
  operationOrId: string | ApiCatalogOperation,
  environment?: 'non-prod' | 'prod',
  options?: { path?: Record<string, string | number>; query?: Record<string, string | number | boolean | null | undefined> },
): ApiSkillTarget;
export class ReleaseError extends ApiSkillError {}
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
}
export interface StaffProxyClient {
  transport: 'staff-proxy';
  invoke(request: Record<string, unknown>): unknown | Promise<unknown>;
}
export function evaluateSkill(options: {
  skill: Record<string, unknown>;
  catalog: ApiCatalog;
  inputs?: Record<string, unknown>;
  secrets?: Record<string, string>;
  proxy: StaffProxyClient;
  environment?: 'non-prod' | 'prod';
}): Promise<ApiSkillEvaluation>;
export const API_SKILL_STAFF_PROXY_SCHEMA: 'operon.apiskill.staff-proxy/v1';
export const API_SKILL_STAFF_PROXY_METRICS_SCHEMA: 'operon.apiskill.staff-proxy.metrics/v1';
export const CREDENTIAL_REAUTH_TASK_KIND: 'credential-reauth';
export const API_SKILL_PROXY_DEFAULTS: Readonly<{
  maxAttempts: number;
  maxResponseBytes: number;
  maxRedirects: number;
  timeoutMs: number;
  allowedMethods: readonly string[];
  redactHeaders: readonly string[];
}>;
export const STAFF_PROXY_RETRY_DEFAULTS: Readonly<{
  maxRetries: number;
  baseDelayMs: number;
  throttleBaseDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
  readMethods: readonly string[];
  retryStatuses: readonly number[];
  retryOnTimeout: boolean;
  budgetCapacity: number;
  throttleRetryCost: number;
  transientRetryCost: number;
  budgetReplenishPerCall: number;
}>;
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
export class ProxyError extends ApiSkillError {}
export function fingerprintCredential(principal: string, token: string): string;
export interface CredentialGate {
  attempt(input: { sessionId: string; principal: string; token: string }): Readonly<Record<string, unknown>>;
  submitCredential(input: { sessionId: string; interruptId: string; credential: string; by: string }): Readonly<Record<string, unknown>>;
  audit(): ReadonlyArray<Record<string, unknown>>;
}
export function createCredentialGate(options?: {
  credentials?: Record<string, string>;
  config?: Partial<typeof API_SKILL_PROXY_DEFAULTS>;
  now?: () => number;
}): CredentialGate;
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
export function createStaffProxy(options: {
  policy: { authorize(args: { runId: string; url: string; method?: string; tool?: string }): Record<string, unknown> };
  transport: { request(request: Record<string, unknown>): unknown | Promise<unknown> };
  credentials?: Record<string, string>;
  gate?: CredentialGate;
  config?: Partial<typeof API_SKILL_PROXY_DEFAULTS>;
  retry?: boolean | StaffProxyRetryOptions;
  now?: () => number;
  sleep?: (ms: number) => void | Promise<void>;
  random?: () => number;
}): StaffProxy;
export function createStaffProxyClient(proxy: StaffProxy, options: { sessionId: string; tool?: string }): StaffProxyClient;
export function evaluationIsCurrent(
  evaluation: ApiSkillEvaluation,
  skill: Record<string, unknown>,
  catalog: ApiCatalog,
): boolean;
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
  tenant: string | null;
  requestedBy: string;
  at: string;
  note: string;
}
export function releaseManifest(changeSet: ApiSkillReleaseChangeSet): Record<string, unknown>;
export function networkFootprint(
  skill: Record<string, unknown>,
  catalog: ApiCatalog,
  environment?: 'non-prod' | 'prod',
): NetworkWhitelistItem[];
export function verifyChangeSetDigest(changeSet: ApiSkillReleaseChangeSet): boolean;
export const API_SKILL_RELEASE_TASK_KIND: 'api-skill-release';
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
export function createReleaseHub(options?: { quorum?: number }): ReleaseTaskHub;
export function requestRelease(options: { hub: ReleaseTaskHub; changeSet: ApiSkillReleaseChangeSet }): ApiSkillReleaseTask;
export function decideRelease(options: {
  hub: ReleaseTaskHub;
  taskId: string;
  answer: Record<string, unknown>;
  whitelistStore: { upsert(entry: Record<string, unknown>): unknown };
}): {
  applied: number; ok: boolean; duplicate?: boolean; verdict?: string; code?: string;
  pending?: boolean; approvals?: number; required?: number;
};
export function buildReleaseChangeSet(options: {
  skill: Record<string, unknown>;
  catalog: ApiCatalog;
  evaluation: ApiSkillEvaluation;
  requestedBy: string;
  at: string;
  note?: string;
  tenant?: string;
}): ApiSkillReleaseChangeSet;
export interface ApiSkillFactEntry {
  kind: 'ApiSkillEvaluated' | 'ApiSkillReleaseRequested' | 'ApiSkillReleaseApproved';
  runId: string;
  taskPath: string;
  idemKey: string;
  payload: Record<string, unknown>;
}
export function evaluatedFact(options: {
  changeSetId: string;
  evaluation: ApiSkillEvaluation;
  proxyAllowed?: boolean;
  runId?: string;
  taskPath?: string;
}): ApiSkillFactEntry;
export function releaseRequestedFact(options: {
  changeSet: ApiSkillReleaseChangeSet;
  runId?: string;
  taskPath?: string;
}): ApiSkillFactEntry;
export function releaseApprovedFact(options: {
  changeSet: ApiSkillReleaseChangeSet;
  approvedBy: string;
  appliedAt: string;
  runId?: string;
  taskPath?: string;
}): ApiSkillFactEntry;
export function validateApiSkillFact(entry: ApiSkillFactEntry): ApiSkillFactEntry;
export function reduceApiSkillFacts(
  entries: ApiSkillFactEntry[],
  options?: { parkUnknownApprovals?: boolean },
): {
  schema: 'operon.apiskill.facts/v1';
  evaluations: Record<string, Record<string, unknown>>;
  releases: Record<string, Record<string, unknown>>;
  approvals: Record<string, Record<string, unknown>>;
  pendingApprovals: Record<string, Record<string, unknown>>;
};
export function materializeApiSkillWhitelist(options: {
  entries: ApiSkillFactEntry[];
  whitelistStore: { upsert(entry: Record<string, unknown>): unknown };
}): {
  schema: 'operon.apiskill.facts/v1';
  applied: number;
  releases: number;
  manifestDigests: string[];
};
export const HITL_HTTP_DEFAULTS: Readonly<{ timeoutMs: number; maxEventBytes: number }>;
export class HitlHttpError extends ApiSkillError {
  details: Record<string, unknown>;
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
export function createHitlHttpClient(options: {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxEventBytes?: number;
}): HitlHttpClient;
export const HITL_TASK_KINDS: readonly ['release', 'ask', 'authorization'];
export const HITL_TASK_STATUSES: readonly ['open', 'answered', 'cancelled', 'expired'];
export const HITL_HUB_DEFAULTS: Readonly<{ maxTasks: number }>;
export const HITL_DECISION_RULES: Readonly<Record<'release' | 'ask' | 'authorization', Readonly<{
  allowed: readonly string[];
  reasonRequiredFor: readonly string[];
}>>>;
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
export interface HitlTask {
  id: string;
  kind: 'release' | 'ask' | 'authorization';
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
    kind: 'release' | 'ask' | 'authorization';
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
export function createHitlHub(options?: {
  now?: () => number;
  maxTasks?: number;
  onDecision?: (task: HitlTask, answer: Record<string, unknown>) =>
    { ok: true; answer?: Record<string, unknown> } | { ok: false; askCode?: string; message?: string; details?: Record<string, unknown> } | null | undefined;
}): HitlHub;
export const ASK_DECISION_SCHEMA: Readonly<{ allowed: readonly string[]; reasonRequiredFor: readonly string[] }>;
export function buildAskTask(input: Record<string, unknown>): Record<string, unknown>;
export function openAskTask(hub: HitlHub, input: Record<string, unknown>): HitlTask;
export function askDecisionValidator(task: HitlTask, answer: Record<string, unknown>): Record<string, unknown>;
export function askTaskView(task: HitlTask): {
  id: string; questionId: string; envelope: Record<string, unknown>;
  rows: readonly Record<string, unknown>[]; rowsDigest: string; verified: boolean;
} | null;
export const HITL_SERVER_DEFAULTS: Readonly<{
  host: string; port: number; maxBodyBytes: number; streamHighWaterMark: number;
  maxStreamPendingEvents: number; maxStreamPendingBytes: number;
}>;
export function encodeHitlEvent(event: HitlEvent): string;
export function createHitlHttpServer(options: {
  hub: HitlHub;
  host?: string;
  port?: number;
  maxBodyBytes?: number;
  streamHighWaterMark?: number;
  maxStreamPendingEvents?: number;
  maxStreamPendingBytes?: number;
}): {
  server: unknown;
  listen(): Promise<{ host: string; port: number; url: string }>;
  close(): Promise<void>;
  closeNow(): Promise<void>;
};
export const CONNECT_TRANSPORT_DEFAULTS: Readonly<{
  connectTimeoutMs: number; requestTimeoutMs: number; maxHeaderBytes: number; maxResponseBytes: number;
  maxProxies: number;
}>;
export const CONNECT_TRANSPORT_METRICS_SCHEMA: 'operon.apiskill.connect-transport.metrics/v1';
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
export function createConnectTransport(options: {
  proxy?: ConnectProxySpec;
  proxies?: ConnectProxySpec[];
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  maxHeaderBytes?: number;
  maxResponseBytes?: number;
  ca?: string | Buffer;
  rejectUnauthorized?: boolean;
}): ConnectTransport;
export const HTTP_TRANSPORT_DEFAULTS: Readonly<{
  timeoutMs: number; maxResponseBytes: number; rejectUnauthorized: boolean;
}>;
export const HTTP_TRANSPORT_METRICS_SCHEMA: 'operon.apiskill.http-transport.metrics/v1';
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
export function createHttpTransport(options: {
  timeoutMs?: number;
  maxResponseBytes?: number;
  rejectUnauthorized?: boolean;
  ca?: string | Buffer;
  cert?: string | Buffer;
  key?: string | Buffer;
}): HttpTransport;
export interface CatalogGrantImpact {
  catalogChanged: boolean;
  skillChanged: boolean;
  added: NetworkWhitelistItem[];
  removed: NetworkWhitelistItem[];
  retained: NetworkWhitelistItem[];
  requiresReview: boolean;
}
export function catalogGrantImpact(options: {
  changeSet: ApiSkillReleaseChangeSet;
  skill: Record<string, unknown>;
  catalog: ApiCatalog;
}): CatalogGrantImpact;
export interface ApiSkillLifecycleRecord {
  changeSet: ApiSkillReleaseChangeSet;
  taskId: string;
  status: 'open' | 'approved' | 'rejected' | 're-review-required';
  applied: number;
}
export interface ApiSkillLifecycle {
  request(options: Parameters<typeof buildReleaseChangeSet>[0]): { changeSet: ApiSkillReleaseChangeSet; task: ApiSkillReleaseTask };
  answer(options: { taskId: string; answer: Record<string, unknown> }): Record<string, unknown>;
  get(manifestDigest: string): ApiSkillLifecycleRecord | null;
  reconcile(options: { skill: Record<string, unknown>; catalog: ApiCatalog }): {
    reviewed: number;
    revoked: number;
    requiresReview: boolean;
    items: Array<Record<string, unknown>>;
  };
}
export function createApiSkillLifecycle(options: {
  hub: ReleaseTaskHub;
  whitelistStore: { upsert(entry: Record<string, unknown>): unknown; revoke(selector: Record<string, unknown>): unknown };
}): ApiSkillLifecycle;

export const API_SKILL_CHAT_SCHEMA: 'operon.apiskill.chat/v1';
export const API_SKILL_PLANNER_PROMPT: string;
export const API_SKILL_PLANNER_REMINDER: string;
export const API_SKILL_PLANNER_REPAIR_REMINDER: string;
export const CHAT_DEFAULTS: Readonly<{
  provider: string; path: string; timeoutMs: number; maxResponseBytes: number;
  maxTokens: number; temperature: number; responseFormat: boolean;
}>;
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
    maxTokens?: number; temperature?: number; responseFormat?: boolean;
  }): Promise<ChatResult>;
  stats(): ChatStats;
}
export function createChatClient(options: {
  model: string;
  baseUrl: string;
  provider?: string;
  path?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxTokens?: number;
  temperature?: number;
  responseFormat?: boolean;
  fetchImpl?: typeof fetch;
  maxRequests?: number;
  maxTotalTokens?: number;
}): ChatClient;
export function createChatPlanner(client: ChatClient, options?: {
  provider?: string;
  systemPrompt?: string;
  maxTokens?: number;
}): {
  provider: string; model: string;
  propose(request: Record<string, unknown>): Promise<Record<string, unknown>>;
  repair(input: PlannerRepairInput): Promise<Record<string, unknown>>;
};
export function extractJsonObject(content: unknown): Record<string, unknown>;
export const RESTBENCH_BENCHMARK_SCHEMA: 'operon.apiskill.benchmark/v1';
export interface RestBenchTaskScore {
  goldSteps: number;
  predictedSteps: number;
  exactTemplate: boolean;
  exactShape: boolean;
  sequenceF1: number;
  goldShapes: string[];
  predictedShapes: string[];
}
export function scoreRestBenchTask(options: {
  solution?: unknown;
  prediction?: unknown;
}): RestBenchTaskScore;
export interface RestBenchTask {
  id: string;
  instruction: string;
  solution: unknown;
}
export function restBenchRecordsToTasks(records: unknown[]): Array<Readonly<RestBenchTask>>;
export interface RestBenchLengthStratum {
  n: number;
  exactTemplate: number;
  exactShape: number;
  exactShapeRate: number;
  meanSequenceF1: number;
}
export interface RestBenchSummary {
  schema: string;
  total: number;
  exactTemplate: number;
  exactTemplateRate: number;
  exactShape: number;
  exactShapeRate: number;
  meanSequenceF1: number;
  avgPredictedSteps: number;
  avgGoldSteps: number;
  judgeDigest: string | null;
  sourceCounts: Readonly<{ deterministic: number; judge: number; none: number; unspecified: number }>;
  byGoldLength: Record<string, RestBenchLengthStratum>;
  tasks: Array<{
    id: string; goldSteps: number; predictedSteps: number;
    exactTemplate: boolean; exactShape: boolean; sequenceF1: number;
  }>;
}
export function summarizeRestBench(options: {
  tasks: Array<Record<string, unknown>>;
  predictions?: Record<string, unknown>;
  sources?: Record<string, 'deterministic' | 'judge' | 'none'>;
  judgeDigest?: string;
}): RestBenchSummary;
export function skillSolutionPaths(skill: Record<string, unknown>, catalog: ApiCatalog): string[];
export interface PairedDeltaSummary {
  schema: string;
  n: number;
  mean: number;
  resamples: number;
  seed: string;
  alpha: number;
  ci: [number, number];
  p: number;
}
export function bootstrapPairedDelta(values: number[], options?: {
  resamples?: number; seed?: string; alpha?: number;
}): PairedDeltaSummary;
export const API_SKILL_JUDGE_SCHEMA: 'operon.apiskill.judge/v1';
export const JUDGE_VERDICTS: ReadonlyArray<'correct' | 'incorrect'>;
export const JUDGE_MODES: ReadonlyArray<'path' | 'answer'>;
export interface JudgeVerdict { verdict: 'correct' | 'incorrect'; correct: boolean; reason: string; }
export function buildJudgeMessages(task: Record<string, unknown>, prediction: unknown, options?: { mode?: 'path' | 'answer' }): ChatMessage[];
export function parseJudgeVerdict(content: unknown): JudgeVerdict;
export interface RestBenchJudgeReport {
  schema: string;
  mode: 'path' | 'answer';
  total: number;
  judged: number;
  correct: number;
  rate: number;
  judgedRate: number;
  tasks: Array<{ id: string; verdict: 'correct' | 'incorrect'; correct: boolean; reason: string; judged: boolean }>;
}
export function evaluateRestBenchWithJudge(options: {
  chat: ChatClient;
  tasks: Array<Record<string, unknown>>;
  predictions?: Record<string, unknown>;
  mode?: 'path' | 'answer';
}): Promise<RestBenchJudgeReport>;
export const JUDGE_PORT_VERSION: 'operon.apiskill.judge-port/1';
export const JUDGE_PORT_VERDICTS: ReadonlyArray<'correct' | 'incorrect' | 'unresolved'>;
export const JUDGE_PORT_EVAL_SCHEMA: 'operon.apiskill.judge-port-eval/v1';
export const JUDGE_AUDIT_DEFAULTS: Readonly<{
  minKappa: number; minAuditN: number; maxPositionFlipRate: number;
  maxFalseAcceptUpper: number; requireSignificance: boolean;
}>;
export class JudgeError extends ApiSkillError {}
export interface JudgePortDescriptor {
  id: string;
  promptVersion: string;
  promptTemplateHash: string;
  modes: ReadonlyArray<'path' | 'answer'>;
  outputs: ReadonlyArray<'correct' | 'incorrect' | 'unresolved'>;
}
export interface JudgeDecision {
  verdict: 'correct' | 'incorrect' | 'unresolved';
  correct: boolean | null;
  reason: string;
  score?: number;
  evidence?: Array<{ field: string; value: string | string[] | null }>;
  judge?: { id: string; digest: string; promptVersion: string };
}
export interface JudgePort extends JudgePortDescriptor {
  digest: string;
  decide(task: Record<string, unknown>, prediction: unknown, context?: { mode?: 'path' | 'answer'; swap?: boolean }): Promise<JudgeDecision>;
}
export function judgePortDigest(descriptor: Record<string, unknown>): string;
export function adoptJudgePort(port: JudgePort): Readonly<JudgePort>;
export function createHeuristicJudgePort(options: {
  chat: ChatClient; id?: string; promptVersion?: string;
}): Readonly<JudgePort>;
export interface JudgePortEvaluationReport {
  schema: string;
  mode: 'path' | 'answer';
  total: number;
  judged: number;
  correct: number;
  incorrect: number;
  unresolved: number;
  rate: number;
  judgedRate: number;
  unresolvedRate: number;
  sourceCounts: Readonly<{ deterministic: number; judge: number; none: number; budget: number }>;
  prefilter: Readonly<{ mode: 'deterministic' | 'none'; hits: number; hitRate: number }>;
  budget: Readonly<{ maxCalls: number | null; calls: number; exhausted: boolean }>;
  swap: Readonly<{ enabled: boolean; checked: number; flips: number; flipRate: number; bias: number }>;
  judge: Readonly<{ id: string; digest: string; promptVersion: string }>;
  tasks: Array<Record<string, unknown>>;
}
export function evaluateRestBenchWithJudgePort(options: {
  port: JudgePort;
  tasks: Array<Record<string, unknown>>;
  predictions?: Record<string, unknown>;
  mode?: 'path' | 'answer';
  prefilter?: 'deterministic' | 'none';
  swapCheck?: boolean;
  markFlipUnresolved?: boolean;
  strictBudget?: boolean;
  budget?: { maxCalls: number };
}): Promise<JudgePortEvaluationReport>;
export function wilsonUpper(successes: number, total: number, z?: number): number;
export const JUDGE_CALIBRATION_SCHEMA: 'operon.apiskill.judge-calibration/v1';
export interface JudgeCalibrationItem {
  gold: boolean;
  verdict: 'correct' | 'incorrect' | 'unresolved';
  swappedVerdict?: 'correct' | 'incorrect' | 'unresolved';
}
export interface JudgeCalibrationReport {
  schema: 'operon.apiskill.judge-calibration/v1';
  n: number;
  decided: number;
  abstainRate: number;
  agreement: number;
  kappa: number;
  falseAccepts: number;
  falseAcceptUpper: number;
  position: Readonly<{ checked: number; flips: number; flipRate: number; bias: number }>;
  calibration: Readonly<{ kappa: number; n: number; falseAccepts: number; positionFlipRate: number }>;
}
export function measureJudgeCalibration(options?: { items?: JudgeCalibrationItem[] }): Readonly<JudgeCalibrationReport>;
export function auditJudgeEvaluation(evaluation: Record<string, unknown>, options?: Partial<{
  minKappa: number; minAuditN: number; maxPositionFlipRate: number;
  maxFalseAcceptUpper: number; requireSignificance: boolean;
}>): Readonly<{
  ok: boolean; code: string | null;
  checks: Readonly<{ identity: boolean; calibration: boolean; position: boolean; falseAccept: boolean; significance: boolean }>;
  failures: string[];
  gate: Record<string, unknown>;
}>;
export const API_SKILL_EMBEDDING_SCHEMA: 'operon.apiskill.embedding/v1';
export const EMBEDDING_DEFAULTS: Readonly<{
  path: string; maxBatch: number; maxRetries: number; baseDelayMs: number;
  maxDelayMs: number; timeoutMs: number; maxResponseBytes: number;
}>;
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
export function createEmbeddingClient(options: {
  baseUrl: string; model: string; path?: string; apiKey?: string;
  headers?: Record<string, string>; maxBatch?: number; maxRetries?: number;
  baseDelayMs?: number; maxDelayMs?: number; timeoutMs?: number;
  maxResponseBytes?: number; maxTotalTokens?: number; fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>; random?: () => number;
}): EmbeddingClient;
export function createHashedEmbedding(options?: { dimensions?: number }): {
  schema: string; model: string; dimensions: number;
  embed(texts: string[]): Promise<ReadonlyArray<ReadonlyArray<number>>>;
};
export function cosineSimilarity(left: number[], right: number[]): number;
export const RRF_K: number;
export function reciprocalRankFusion(
  rankings: Array<Array<string | { operationId: string }>>,
  options?: { k?: number; limit?: number },
): ReadonlyArray<{ operationId: string; score: number }>;
export function rankCatalogOperationsHybrid(
  catalog: ApiCatalog,
  instruction: string,
  options: { embed: (texts: string[]) => Promise<ReadonlyArray<ReadonlyArray<number>>>; scoring?: 'lexical' | 'bm25'; k?: number; limit?: number },
): Promise<ReadonlyArray<{ operationId: string; score: number }>>;
export function evaluateRestBenchHybridRecall(options: {
  catalog: ApiCatalog;
  tasks: Array<Record<string, unknown>>;
  embed: (texts: string[]) => Promise<ReadonlyArray<ReadonlyArray<number>>>;
  topK?: number; k?: number; scoring?: 'lexical' | 'bm25';
}): Promise<{
  total: number; topK: number; scoring: 'hybrid'; baseScoring: 'lexical' | 'bm25';
  fusion: 'rrf'; k: number; embeddedTexts: number;
  meanRecallAtK: number; allGoldAtKRate: number; mrr: number;
  tasks: Array<{
    id: string; matchedGold: number; hitAtK: number; recallAtK: number;
    firstGoldRank: number | null; allGoldAtK: boolean; ranked: string[];
  }>;
}>;

export const API_SKILL_ANSWER_SCHEMA: 'operon.apiskill.answer/v1';
export const ANSWER_DEFAULTS: Readonly<{ maxSteps: number; maxObservationChars: number }>;
export const CATALOG_HTTP_EXECUTOR_DEFAULTS: Readonly<{ timeoutMs: number; maxResponseBytes: number }>;
export const RESTBENCH_ANSWER_PROMPT: string;
export interface CatalogObservation {
  ok: boolean;
  status: number;
  body: unknown;
  truncated?: true;
}
export interface CatalogHttpExecutor {
  execute(operationId: string, args?: {
    path?: Record<string, string | number | boolean>;
    query?: Record<string, string | number | boolean>;
    body?: unknown;
  }): Promise<CatalogObservation>;
}
export function createCatalogHttpExecutor(options: {
  catalog: ApiCatalog;
  baseUrl: string;
  headers?: Record<string, string>;
  defaultQuery?: Record<string, string | number | boolean>;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetchImpl?: typeof fetch;
}): CatalogHttpExecutor;
export interface AnswerEpisodeStep {
  step: number;
  action: 'call' | 'answer' | 'invalid';
  operationId?: string;
  errorCode?: string | null;
}
export interface AnswerEpisodeRecord {
  schema: 'operon.apiskill.answer/v1';
  taskId: string | null;
  answered: boolean;
  answer: unknown;
  stopReason: 'answer' | 'max-steps';
  steps: AnswerEpisodeStep[];
  modelCalls: number;
  toolCalls: number;
  toolErrors: number;
  invalidActions: number;
}
export function runRestBenchAnswerEpisode(options: {
  client: ChatClient;
  catalog: ApiCatalog;
  task: { id?: string | number | null; instruction: string };
  execute: (operationId: string, args: Record<string, unknown>) => Promise<unknown> | unknown;
  maxSteps?: number;
  maxObservationChars?: number;
  maxTokens?: number;
}): Promise<AnswerEpisodeRecord>;
export type BfclMultiTurnCategory =
  | 'multi_turn_base' | 'multi_turn_long_context'
  | 'multi_turn_miss_func' | 'multi_turn_miss_param';
export const BFCL_MULTI_TURN_SCHEMA: 'operon.apiskill.bfcl-multi-turn/v1';
export const BFCL_MULTI_TURN_CATEGORIES: readonly BfclMultiTurnCategory[];
export interface BfclMultiTurnEvaluation {
  schema: 'operon.apiskill.bfcl-multi-turn/v1';
  valid: boolean;
  errorType: string | null;
  errors: readonly string[];
  details?: Record<string, unknown>;
}
export function pyValueEquals(left: unknown, right: unknown): boolean;
export function isEmptyExecuteResponse(responseList: unknown[]): boolean;
export function evaluateBfclMultiTurn(input: {
  category: BfclMultiTurnCategory;
  involvedClasses: string[];
  initialConfig?: Record<string, unknown>;
  groundTruth: string[][];
  modelResults: unknown;
  decodeStep?: (step: unknown) => string[];
}): BfclMultiTurnEvaluation;
export function evaluateBfclMultiTurnIrrelevance(input: {
  groundTruth: string[][];
  modelResults: string[][][];
}): BfclMultiTurnEvaluation;
export interface BfclWorldSpec {
  involvedClasses: string[];
  initialConfig?: Record<string, unknown>;
  longContext?: boolean;
}
export class BfclApiClass {
  static signatures: Readonly<Record<string, {
    params: readonly string[]; defaults: Readonly<Record<string, unknown>>;
  }>>;
  invoke(name: string, positional?: unknown[], keywords?: Record<string, unknown>): string;
  stateView(): Record<string, unknown>;
}
export const BFCL_API_CLASSES: Readonly<Record<string, typeof BfclApiClass>>;
export const BFCL_STATELESS_CLASSES: readonly string[];
export class BfclWorld {
  constructor(spec: BfclWorldSpec);
  readonly longContext: boolean;
  readonly involvedClasses: readonly string[];
  executeOne(text: string): string;
  execute(callStrings: string[]): string[];
  state(): Record<string, Record<string, unknown>>;
}
export function createBfclWorld(spec: BfclWorldSpec): BfclWorld;
export interface ParsedBfclCall {
  name: string;
  positional: unknown[];
  keywords: Record<string, unknown>;
}
export function parseBfclCallString(text: string): ParsedBfclCall;
export function dpsToPrec(dps: number): number;
export function toStr(value: unknown, dps: number): string;
export function mpmathLogRepr(value: number, base: number, precision: number): string;
export const mpmathInternals: Readonly<Record<string, unknown>>;
export function createTradingBotDefaultState(): Record<string, unknown>;
export const BFCL_LONG_CONTEXT: Readonly<Record<string, unknown>>;
export const BFCL_BASE_COSTS: Readonly<Record<string, unknown>>;
export class PyFloat {
  constructor(value: number);
  value: number;
  valueOf(): number;
}
export class PyRaw {
  constructor(text: string);
  text: string;
}
export function pyFloat(value: number): PyFloat;
export function num(value: unknown): number;
export function pyFloatRepr(input: unknown): string;
export function pyStringRepr(text: string): string;
export function pyRepr(value: unknown): string;
export function pyStr(value: unknown): string;
export function pyJsonDumps(value: unknown): string;
export function resultString(value: unknown): string;
export function parsePyJson(text: string): unknown;
export function parsePyJsonLines(text: string): unknown[];
export class PyRandom {
  constructor(seed: number);
  getrandbits(bits: number): number;
  randBelow(n: number): number;
  randint(low: number, high: number): number;
  random(): number;
  uniform(low: number, high: number): number;
}
export function pyAdd(a: unknown, b: unknown): unknown;
export function pySub(a: unknown, b: unknown): unknown;
export function pyMul(a: unknown, b: unknown): unknown;
export function pyDiv(a: unknown, b: unknown): PyFloat;
export function pyRound(value: unknown, decimals?: number): unknown;
export function copyPyValue(value: unknown): unknown;

// ── HITL access-mapping intake ──────────────────────────────────────────

export const ACCESS_MAPPING_SCHEMA: 'operon.access-mapping/1';
export const ACCESS_MAPPING_PURPOSE: 'access-mapping';
export const ACCESS_MAPPING_TASK_KIND: 'authorization';
export const ACCESS_MAPPING_EFFECTS: readonly ['permit', 'deny'];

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

export function requestMappingTask(hub: HitlHub, input: RequestMappingTaskInput): HitlTask;

export interface MappingAnswerValidatorOptions {
  isPermissionManager: (actorId: string) => boolean;
}

export function mappingAnswerValidator(options: MappingAnswerValidatorOptions):
  ((task: HitlTask, input: Record<string, unknown>) =>
    | null
    | { ok: false; askCode: string; message: string; details?: Record<string, unknown> }
    | { ok: true; answer: { mappingDigest?: string; mapping?: MappingEntry[] } });

export function submitMappingAnswer(hub: HitlHub, taskId: string, input: Record<string, unknown>):
  | { ok: true; duplicate: boolean; task: HitlTask }
  | { ok: false; code: string; message?: string; details?: Record<string, unknown> };

// ── Release disclosure with per-item inline comments ────────────────────

export const ACCESS_DISCLOSURE_SCHEMA: 'operon.access-disclosure/1';
export const ACCESS_RELEASE_PURPOSE: 'access-release';

export class AccessDisclosureError extends ApiSkillError {
  code: string;
  details: Record<string, unknown>;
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

export function normalizeAccessMapping(mapping: RecordedMappingRef): RecordedMappingRef;
export function buildAccessDisclosure(input: BuildDisclosureInput): AccessDisclosure;
export function assertAccessDisclosure(disclosure: AccessDisclosure): void;
export function validateDisclosureAnnotations(disclosure: AccessDisclosure, annotations: readonly DisclosureAnnotationInput[]):
  | { ok: true; annotations: readonly DisclosureAnnotation[] }
  | { ok: false; code: string; message: string };

export function requestAccessReleaseTask(hub: HitlHub, input: {
  changeSet: Record<string, unknown>;
  mapping: RecordedMappingRef;
  disclosure: AccessDisclosure;
}): HitlTask;

export function accessReleaseValidator():
  ((task: HitlTask, input: Record<string, unknown>) =>
    | null
    | { ok: false; askCode: string; message: string }
    | { ok: true; answer: { mappingDigest: string; disclosureDigest: string } });


// ── Access denial feedback ───────────────────────────────────────────────

export function denialSpanOf(record: Record<string, unknown>): Record<string, unknown>;
export function skillOptSignalFromDenials(input: {
  denials: readonly Record<string, unknown>[];
  skillId?: string | null;
  now?: number;
  lastRefineAt?: number | null;
  minSamples?: number;
  cooldownMs?: number;
}): Record<string, unknown>;
export function skillLensVerdictFromDenials(input: {
  denials: readonly Record<string, unknown>[];
  skillId?: string | null;
}): Record<string, unknown>;
