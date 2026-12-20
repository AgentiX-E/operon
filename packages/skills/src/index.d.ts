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
export function canonical(value: unknown): string;

export const API_SKILL_CATALOG_SCHEMA: 'operon.apiskill.catalog/v1';
export const API_SKILL_SCHEMA: 'operon.apiskill.skill/v1';
export const API_SKILL_ERRORS: Readonly<Record<string, string>>;
export const API_SKILL_ENVIRONMENT_PARAMETER: 'ENVIRONMENT';
export const ARAZZO_VERSION: '1.0.1';
export class ApiSkillError extends Error { code: string; details: Record<string, unknown> }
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
