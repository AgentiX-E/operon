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
export class RefineError extends Error { code: string; details: Record<string, unknown> }
export function applyEdit(skill: Skill, edit: unknown, options?: { maxDelta?: number }):
  { ok: true; skill: Skill } | { ok: false; code: string; reason: string };
export function refineSkill(skill: Skill, input: {
  proposals?: unknown[];
  evaluate: (skill: Skill) => number;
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
export function hash(value: unknown): string;
export function canonical(value: unknown): string;
