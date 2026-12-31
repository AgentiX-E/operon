// Public structural types for the agent engine inside @agentix-e/operon-runtime.
// Runtime implementations live in their own modules and re-export these names.

import type {
  AgentConfig, AccessDecider, AccessDenialRecord, AccessItem, AccessItemKind, AccessMappings,
  AccessProjection, AccessRequires, AccessSubject, DenialLedger, JsonValue, OakKernelToolDescriptor,
  ParameterProvenanceEvidence, ParameterProvenanceFailure,
} from '@agentix-e/operon-specs';
import type {
  planToDefinition, compileDraft, diagnose, repairDefinition, resolveCapabilities, replan,
} from './compiler.js';
import type { interpretStep, runGates, commitBatch } from './loop.js';
import type { EffectExecution, EffectExecutionOptions } from './execute.js';
import type { parseVerdict } from './verdict.js';
import type { createAskEnvelope, validateAskEnvelope, AskSession } from './askuser.js';
import type { toEvents, foldAgUiEvents, applyJsonPatch, forkViews } from './agui.js';
import type { ReviewStore } from './review.js';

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

export interface LoopState {
  pc: number;
  values: Record<string, JsonValue>;
  effects: Array<Record<string, unknown>>;
  steps: number;
  toolCalls: number;
  done: boolean;
}

export interface Verdict { status: 'pass' | 'fail' | 'needs_human'; score: number; reason: string }

export interface AskEnvelope {
  questionId: string; questionHash: string; slots: readonly string[];
  options: ReadonlyArray<{ label: string; value: string; description?: string; recommended?: boolean; header?: string }>;
  defaultPolicy: 'safe-guess-with-assumption' | 'suspend-for-human';
  blocking: false; timeoutTicks: number; dedupeKey: string; generation: number;
  irreversible: boolean; actorScope: readonly string[]; source: string;
  metadata?: Readonly<Record<string, unknown>>;
}

export interface AguiEvent { type: string; runId?: string; [key: string]: unknown }

export interface FrozenAgent {
  workflow: AgentConfig['workflow'];
  sandbox: AgentConfig['sandbox'];
  history: AgentConfig['history'];
  skillIndex: AgentConfig['skillIndex'] | null;
  memory: AgentConfig['memory'] | null;
  oak: AgentConfig['oak'] | null;
  oakTools(): readonly OakKernelToolDescriptor[];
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
  executeEffect(effect: unknown, options?: EffectExecutionOptions): Promise<EffectExecution>;
  parseVerdict: typeof parseVerdict;
  judge(text: string, options?: Record<string, unknown>): Record<string, unknown>;
  ask: { create: typeof createAskEnvelope; validate: typeof validateAskEnvelope; open(envelope: AskEnvelope): AskSession };
  agui: {
    toEvents: typeof toEvents; fold: typeof foldAgUiEvents; applyPatch: typeof applyJsonPatch;
    forks: typeof forkViews;
  };
  review(): ReviewStore;
}

export interface OutboxEntry {
  instanceId: string;
  taskPointer: string;
  attempt: number;
  payload: unknown;
  idempotencyKey: string;
  digest: string;
}

/** Host-injected mapping store: supplies the current mapping revision header. */
export interface PreplanMappingStore {
  load(): unknown;
}

export interface PreplanGateConfig {
  subject: AccessSubject;
  catalog: readonly AccessItem[];
  mappings?: AccessMappings;
  mappingStore?: PreplanMappingStore;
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

export interface PreplanCallInput {
  tool: string;
  args: Record<string, unknown>;
  evidence?: ParameterProvenanceEvidence;
  actor: PreplanPlanInput['actor'];
  task: PreplanPlanInput['task'];
  trace?: Record<string, unknown> | null;
  at: number;
}

export type PreplanCallResult =
  | {
    ok: true; allowed: true; mode: 'enforce' | 'observe'; tool: string;
    checked: number; sensitiveChecked: number; denials: readonly AccessDenialRecord[];
  }
  | {
    ok: false; allowed: false; mode: 'enforce' | 'observe'; tool: string; code: string; message: string;
    denial: AccessDenialRecord; span: unknown; checked: number; sensitiveChecked: number;
    failures: readonly ParameterProvenanceFailure[];
  };

export type PreplanPlanResult =
  | { ok: false; admitted: false; code: string; message: string; missing: unknown; denial: AccessDenialRecord; span: unknown; plannerInvocations: 0; workflowGenerated: false }
  | { ok: false; admitted: true; code: 'E_PREPLAN_AUTHZ_ITEM_NOT_VISIBLE'; message: string; denial: AccessDenialRecord; span: unknown; plannerInvocations: 1; workflowGenerated: false }
  | { ok: true; admitted: true; mode: 'enforce' | 'observe'; view: AccessProjection; prompt: string; draft: unknown; denials: readonly AccessDenialRecord[]; plannerInvocations: 1 };

export interface PreplanGate {
  readonly mode: 'enforce' | 'observe';
  readonly ledger: DenialLedger;
  projection(): AccessProjection;
  select(ref: { kind: AccessItemKind; id: string }):
    | { ok: true; item: AccessItem }
    | { ok: false; code: string; cause: string; kind: AccessItemKind; id: string };
  spanOf(record: AccessDenialRecord): unknown;
  plan(input: PreplanPlanInput): PreplanPlanResult;
  authorizeCall(input: PreplanCallInput): PreplanCallResult;
}
