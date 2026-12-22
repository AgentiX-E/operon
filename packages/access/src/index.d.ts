// @agentix-e/operon-access -- public type declarations.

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

export class AccessError extends Error {
  constructor(code: string, message: string, details?: Record<string, unknown>);
  readonly code: string;
  readonly details: Record<string, unknown>;
}

export function digestOf(value: unknown): string;
export function projectAccess(input: {
  subject: AccessSubject;
  catalog: readonly AccessItem[];
  mappings: AccessMappings;
  decide: AccessDecider;
  context?: Record<string, unknown>;
}): AccessProjection;
export function selectItem(view: AccessProjection, ref: { kind: AccessItemKind; id: string }):
  | { ok: true; item: AccessItem }
  | { ok: false; code: string; cause: string; kind: AccessItemKind; id: string };
export function visiblePrompt(view: AccessProjection, options?: { refusalInstruction?: boolean }): string;
export function checkRequirements(view: AccessProjection, requires: AccessRequires):
  { ok: boolean; missing: { tools: readonly unknown[]; skills: readonly unknown[]; resources: readonly unknown[] } };
export function buildDenialRecord(input: Omit<AccessDenialRecord, 'recordId'>): AccessDenialRecord;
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
}):
  | { admitted: true; workflowGenerated: true; view: AccessProjection; prompt: string }
  | { admitted: false; workflowGenerated: false; code: string; missing: unknown; denial: AccessDenialRecord };
export function verifyDenialChain(entries: readonly unknown[]): { ok: boolean; length?: number; seq?: number; code?: string };
export class DenialLedger {
  append(record: AccessDenialRecord): { ok: true; duplicate: boolean; seq: number; digest?: string };
  entries(): readonly unknown[];
  head(): unknown | null;
  verify(): { ok: boolean; length?: number; seq?: number; code?: string };
}
