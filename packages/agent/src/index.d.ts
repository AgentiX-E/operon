// @agentix-e/operon-agent -- type declarations.
import type {
  AgentConfig, AccessDecider, AccessDenialRecord, AccessItem, AccessItemKind, AccessMappings,
  AccessProjection, AccessRequires, AccessSubject, AskError as _AskError, BehaviorLog as BehaviorLogPort,
  DenialLedger, JsonValue, Position,
} from '@agentix-e/operon-specs';

export interface CompiledProgram {
  dsl: string;
  digest: string;
  instructions: ReadonlyArray<{ pc: number; id: string; kind: string; [key: string]: unknown }>;
}

export type DiagnosticCode =
  | 'E_DEF_SCHEMA' | 'E_DEF_EMPTY' | 'E_DEF_UNKNOWN_KIND' | 'E_DEF_DUP_ID'
  | 'E_DEF_MISSING_FIELD' | 'E_DEF_BAD_VERSION';

export interface Diagnostic {
  code: DiagnosticCode;
  path: string;
  message: string;
  repairable: boolean;
}

export interface Definition {
  document: { dsl: string; namespace: string; name: string; version: string };
  input: Record<string, unknown>;
  do: Array<Record<string, unknown>>;
}

export function planToDefinition(draft: { goal: string; steps: Array<Record<string, unknown>> }, overrides?: Partial<Definition['document']>): Definition;
export function diagnose(definition: unknown): Diagnostic[];
export function compileDraft(definition: Definition): { ok: true; program: CompiledProgram } | { ok: false; diagnostics: Diagnostic[] };
export function repairDefinition(definition: unknown, options?: { maxRounds?: number; maxEdits?: number }): {
  ok: boolean;
  definition: unknown;
  rounds: Array<{ round: number; applied: Array<Record<string, unknown>> }>;
  remaining: Diagnostic[];
  edits: number;
};
export function resolveCapabilities(
  definition: Definition,
  registry?: { tools?: Array<string | { name: string }>; skills?: Array<string | { id: string }> },
): {
  resolved: boolean;
  bindings: Array<{ stepId: string | null; tool?: string; skill?: string }>;
  missing: Array<{ stepId: string | null; kind: 'tool' | 'skill'; name: string; code: string }>;
};
export function replan(generation: number, options?: { reason?: string; maxGenerations?: number }):
  | { ok: true; generation: number; reason: string }
  | { ok: false; code: 'E_REPLAN_CAP'; generation: number; maxGenerations: number };

export interface LoopState {
  pc: number;
  values: Record<string, JsonValue>;
  effects: Array<Record<string, unknown>>;
  steps: number;
  toolCalls: number;
  done: boolean;
}

export function interpretStep(state: Partial<LoopState>, step: Record<string, unknown>, program?: CompiledProgram | null): {
  state: LoopState;
  effect: Record<string, unknown> | null;
  done: boolean;
  pc: number;
  fault: string | null;
};
export function runGates(input: {
  state?: Partial<LoopState>;
  effect?: Record<string, unknown> | null;
  limits?: { maxSteps?: number; maxToolCalls?: number };
  policy?: { allow(effect: unknown): boolean } | null;
  approval?: { approved?: boolean } | null;
}): { ok: boolean; refusals: Array<{ gate: string; code: string; reason: string }>; first: unknown };
export function commitBatch(input: {
  state: { position?: number; digest?: string };
  expectedPosition: number;
  batch: unknown[];
  idempotencyKey?: string | null;
  seen?: Map<string, unknown> | null;
}): { ok: boolean; replayed?: boolean; position?: number; digest?: string; code?: string };

export interface Verdict { status: 'pass' | 'fail' | 'needs_human'; score: number; reason: string }
export function parseVerdict(text: string): { ok: true; verdict: Verdict } | { ok: false; error: string; [key: string]: unknown };
export class DecisionGuard {
  constructor(options?: { minScore?: number; acceptStatuses?: Array<Verdict['status']> });
  decide(verdict: Verdict, options?: { irreversible?: boolean; requireExplicitForIrreversible?: boolean }):
    { decision: 'accept' | 'reject' | 'escalate'; reason: string };
}

export interface AskEnvelope {
  questionId: string; questionHash: string; slots: readonly string[];
  options: ReadonlyArray<{ label: string; value: string; description?: string; recommended?: boolean; header?: string }>;
  defaultPolicy: 'safe-guess-with-assumption' | 'suspend-for-human';
  blocking: false; timeoutTicks: number; dedupeKey: string; generation: number;
  irreversible: boolean; actorScope: readonly string[]; source: string;
}
export function createAskEnvelope(input: Record<string, unknown>): AskEnvelope;
export function validateAskEnvelope(envelope: unknown): { ok: boolean; errors: Array<{ path: string; message: string }> };
export function answerAsk(envelope: AskEnvelope, answer: unknown, ctx?: {
  nowTick?: number; generation?: number; actor?: string; seen?: Map<string, string>; status?: string;
  maxFreeTextChars?: number;
}): Record<string, unknown>;
export { presentationRows, presentationDigest, freeTextProblem } from '@agentix-e/operon-specs';
export class AskSession {
  constructor(envelope: AskEnvelope);
  status: 'idle' | 'suspended' | 'resolved' | 'timeout' | 'cancelled';
  readonly executionSlotsUsed: number;
  start(): { ok: boolean; status: string; executionSlotsUsed?: number; code?: string };
  answer(answer: unknown, options?: { nowTick?: number; generation?: number; actor?: string }): Record<string, unknown>;
  timeout(nowTick: number): Record<string, unknown>;
  cancel(): Record<string, unknown>;
  view(): Record<string, unknown>;
}

export interface AguiEvent { type: string; runId?: string; [key: string]: unknown }
export function toEvents(run: {
  runId: string; state?: JsonValue; patches?: unknown[][]; messages?: Array<{ id?: string; role?: string; content?: string }>;
  interrupt?: unknown; finished?: boolean; status?: string;
}): AguiEvent[];
export function foldAgUiEvents(events: AguiEvent[]): {
  runId: string | null; snapshot: JsonValue | null; messages: unknown[]; interrupt: unknown;
  finished: boolean; status: string | null; deltaCount: number;
};
export function applyJsonPatch(document: JsonValue, patch: unknown[]): JsonValue;

export class BehaviorLog implements BehaviorLogPort {
  append(record: Record<string, unknown>): { ok: boolean; lsn?: number; digest?: string; error?: string; field?: string };
  read(options?: { afterLsn?: number; kind?: string }): ReadonlyArray<Record<string, unknown>>;
  head(): { lsn: number; digest: string };
  verify(): { ok: boolean; error?: string; at?: number; records?: number };
  attemptMutation(verb: string, lsn?: number): { ok: boolean; error: string };
  optimizationConsumers(): number;
  readonly length: number;
}
export function redact(record: Record<string, unknown>, policy?: { fields?: string[] }): Record<string, unknown>;
export function redactionComplete(record: Record<string, unknown>, policy?: { fields?: string[] }): boolean;

export class ReviewStore {
  open(input: { revision: string | number; files?: Array<{ path: string; content?: string }>; author?: string | null }):
    { revision: string | number; digest: string; carried: number; orphaned: number };
  addThread(input: { file: string; line: number; quote: string; body: string; author?: string | null }): Record<string, unknown>;
  reply(input: { threadId: string; author?: string | null; body: string }): { ok: boolean; replies: number };
  resolve(input: { threadId: string; actor?: string | null }): { ok: boolean; status: string };
  decide(input: { actor?: string | null; decision: string; expectedRevision: string | number; expectedDigest: string }):
    { ok: boolean; decision: Record<string, unknown> };
  openThreads(): Array<Record<string, unknown>>;
  orphanedThreads(): Array<Record<string, unknown>>;
}

export function createAgent(config: AgentConfig & { guard?: unknown; access?: PreplanGate }): FrozenAgent;
export function createWorker(input: { agent: FrozenAgent; id?: string; leaseTicks?: number }): {
  id: string;
  lease(tick?: number): { workerId: string; acquiredAtTick: number; expiresAtTick: number };
  advance(run: { runId?: string; generation?: number; state: LoopState; program?: CompiledProgram | null; workerId?: string }, step: Record<string, unknown>, tick?: number):
    Record<string, unknown>;
};
export interface FrozenAgent {
  workflow: AgentConfig['workflow'];
  sandbox: AgentConfig['sandbox'];
  history: AgentConfig['history'];
  skillIndex: AgentConfig['skillIndex'] | null;
  memory: AgentConfig['memory'] | null;
  access: PreplanGate | null;
  limits: { maxReplan: number; maxSteps: number; maxToolCalls: number };
  plan: typeof planToDefinition;
  planTask(input: PreplanPlanInput): PreplanPlanResult;
  compile: typeof compileDraft;
  diagnose: typeof diagnose;
  repair: typeof repairDefinition;
  resolve: typeof resolveCapabilities;
  replan: typeof replan;
  interpretStep: typeof interpretStep;
  runGates: typeof runGates;
  commitBatch: typeof commitBatch;
  parseVerdict: typeof parseVerdict;
  judge(text: string, options?: Record<string, unknown>): Record<string, unknown>;
  ask: { create: typeof createAskEnvelope; validate: typeof validateAskEnvelope; open(envelope: AskEnvelope): AskSession };
  agui: { toEvents: typeof toEvents; fold: typeof foldAgUiEvents; applyPatch: typeof applyJsonPatch };
  review(): ReviewStore;
}
export class AgentConfigError extends Error { code: 'E_AGENT_CONFIG'; details: Record<string, unknown> }
export function hash(value: unknown): string;
export function canonical(value: unknown): string;

export const OUTBOX_ERRORS: Readonly<Record<string, string>>;
export interface OutboxEntry {
  instanceId: string;
  taskPointer: string;
  attempt: number;
  payload: unknown;
  idempotencyKey: string;
  digest: string;
}
export function createOutboxEntry(input: { instanceId: string; taskPointer: string; attempt?: number; payload?: unknown }): Readonly<OutboxEntry>;
export function planOutbox(entries: ReadonlyArray<unknown>, options?: { maxAttempts?: number }): {
  entries: ReadonlyArray<OutboxEntry>;
  folded: number;
  foldedKeys: ReadonlyArray<string>;
  exhausted: number;
  exhaustedKeys: ReadonlyArray<string>;
};
export function dispatchOutbox(entries: ReadonlyArray<unknown>, options: {
  deliver(entry: Readonly<OutboxEntry>): unknown | Promise<unknown>;
  maxAttempts?: number;
}): Promise<{
  delivered: number;
  folded: number;
  ackedKey: string | null;
  failedKey: string | null;
  attempts: number;
  pending: number;
  exhausted: boolean;
  code: string | null;
}>;

// ── Pre-plan access gate ─────────────────────────────────────────────────

export interface PreplanGateConfig {
  subject: AccessSubject;
  catalog: readonly AccessItem[];
  mappings: AccessMappings;
  decide: AccessDecider;
  mode?: 'enforce' | 'observe';
}

export interface PreplanPlanInput {
  task: { id: string; kind: string; goal?: string; requires: AccessRequires };
  actor: { kind: string; id: string; owner?: string };
  trace?: Record<string, unknown> | null;
  at: number;
  planner: (prompt: string) => { goal?: string; steps?: ReadonlyArray<Record<string, unknown>> } | unknown;
}

export type PreplanPlanResult =
  | { ok: false; admitted: false; code: string; message: string; missing: unknown; denial: AccessDenialRecord; span: unknown; plannerInvocations: 0; workflowGenerated: false }
  | { ok: false; admitted: true; code: 'E_PREPLAN_AUTHZ_ITEM_NOT_VISIBLE'; message: string; denial: AccessDenialRecord; span: unknown; plannerInvocations: 1; workflowGenerated: false }
  | { ok: true; admitted: true; mode: 'enforce' | 'observe'; view: AccessProjection; prompt: string; draft: unknown; denials: readonly AccessDenialRecord[]; plannerInvocations: 1 };

export class AccessGateError extends Error {
  code: 'E_AGENT_ACCESS_CONFIG';
  details: Record<string, unknown>;
}

export interface PreplanGate {
  readonly mode: 'enforce' | 'observe';
  readonly ledger: DenialLedger;
  projection(): AccessProjection;
  select(ref: { kind: AccessItemKind; id: string }):
    | { ok: true; item: AccessItem }
    | { ok: false; code: string; cause: string; kind: AccessItemKind; id: string };
  spanOf(record: AccessDenialRecord): unknown;
  plan(input: PreplanPlanInput): PreplanPlanResult;
}

export function createPreplanGate(config: PreplanGateConfig): PreplanGate;
