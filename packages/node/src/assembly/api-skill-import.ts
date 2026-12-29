// Host-side API-description import: one user-supplied API description
// (OpenAPI 3.x document, Postman v2.1 collection, Insomnia v4 export, curl
// command or sample request/response pair) becomes one approved product
// bundle: a composed API skill registered in the SkillWiki, an OaK ontology
// kernel over the catalog operations, and a memory note proposed through the
// host's injected memory runtime.
//
// Stages and their refusal codes:
//   ingest    normalize descriptors into one catalog             E_API_SKILL_INPUT / E_COMPOSE_NO_OPERATION
//   compose   bind the task to catalog operations and validate   E_COMPOSE_NO_OPERATION / validation codes
//   ontology  derive + compile the catalog ontology kernel      E_OAK_*
//   review    digest-bound approval by an actor other than the author  E_SKILL_REVIEW_REQUIRED
//   project   register the review into the SkillWiki            E_SKILL_REVIEW_REQUIRED
//   index     dispatcher retrieval diagnostic                   rank only, never refuses
//   memory    propose the deterministic note to the memory port degraded codes refuse
//
// Pure first, side effects last: ingest, compose and ontology are pure and
// run before any registration. Review and projection preserve the
// same content-addressed idempotence as the directory importer, so a memory
// refusal can be retried without duplicated wiki nodes. Evaluation logic never
// lives here.

import { agent as __agent, oak as __oak, skills as __skills } from '@agentix-e/operon-runtime';
import { SKILL_ERRORS } from '@agentix-e/operon-specs';
import { NodeError, NODE_ERRORS } from '../errors.js';
import { hash } from '../hash.js';

export const API_SKILL_IMPORT_STAGES = Object.freeze([
  'ingest', 'compose', 'ontology', 'review', 'project', 'index', 'memory',
] as const);

export type ApiSkillImportStage = (typeof API_SKILL_IMPORT_STAGES)[number];

const SEGMENT = /^[A-Za-z0-9._-]+$/;
const CONTENT_ID = /^[0-9a-f]{6,64}$/;
const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';
const MEMORY_NOTE_MAX_CHARS = 2000;
const MEMORY_NOTE_MAX_OPERATIONS = 12;

export interface ApiSkillImportInput {
  /** Descriptor map forwarded to `ingestApiSkill` (closed keys enforced there). */
  readonly descriptors: unknown;
  /** Natural-language task statement bound to the composed steps. */
  readonly task: string;
  readonly platform: string;
  readonly category: string;
  readonly id?: string;
  readonly name?: string;
  readonly version?: string;
  readonly approve?: boolean;
  readonly actor?: string;
  readonly note?: string;
  readonly query?: string;
}

export interface ApiSkillImportMemoryPort {
  propose(input: unknown): unknown;
}

export interface ApiSkillImportOptions {
  readonly wiki: {
    put(skill: unknown): unknown;
    get(digest: string): unknown;
  };
  /** Optional memory runtime; when present a deterministic note is proposed. */
  readonly memory?: ApiSkillImportMemoryPort;
  /** Dispatcher used by the index stage; defaults to one over the same wiki. */
  readonly dispatcher?: unknown;
  /** Author recorded on the review; defaults to `operon-api-import`. */
  readonly author?: string;
}

export interface ApiSkillImportStageRecord {
  readonly stage: ApiSkillImportStage;
  readonly ok: boolean;
  readonly code: string | null;
  readonly detail: string | null;
}

export interface ApiSkillImportOntology {
  readonly id: string;
  readonly fingerprint: string;
  readonly records: number;
  readonly frozen: boolean;
}

export interface ApiSkillImportMemory {
  readonly admitted: boolean;
  readonly id: string | null;
  readonly code: string | null;
}

export interface ApiSkillImportResult {
  readonly ok: boolean;
  readonly stage: ApiSkillImportStage;
  readonly code: string | null;
  readonly detail: string | null;
  readonly stages: readonly ApiSkillImportStageRecord[];
  readonly digest: string | null;
  readonly path: readonly string[] | null;
  readonly name: string | null;
  readonly reviewId: string | null;
  readonly catalogDigest: string | null;
  readonly skillDigest: string | null;
  readonly steps: number | null;
  readonly ontology: ApiSkillImportOntology | null;
  readonly memory: ApiSkillImportMemory | null;
  readonly retrievalRank: number | null;
}

export interface ApiSkillImporter {
  readonly stages: readonly ApiSkillImportStage[];
  importFromDescription(input: ApiSkillImportInput): Promise<ApiSkillImportResult>;
}

interface CatalogOperationLike {
  readonly operationId: string;
  readonly method: string;
  readonly pathTemplate: string;
}

interface CatalogLike {
  readonly operations: readonly CatalogOperationLike[];
  readonly digest: string;
  readonly sources: Record<string, number>;
  readonly environments: Record<string, { baseUrl: string | null }>;
}

interface ComposedStepLike {
  readonly stepId: string;
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly safety: string;
}

interface ComposedSkillLike {
  readonly name: string;
  readonly version: string;
  readonly task: string;
  readonly schema: string;
  readonly steps: readonly ComposedStepLike[];
  readonly inputs: Record<string, unknown>;
}

interface DispatcherLike {
  retrieve(query: string, options?: { topK?: number }): ReadonlyArray<{ readonly digest: string }>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const codeOf = (error: unknown, fallback: string): string => {
  const code = isObject(error) ? error.code : undefined;
  return typeof code === 'string' ? code : fallback;
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const emptyResult = (stages: readonly ApiSkillImportStageRecord[], stage: ApiSkillImportStage,
  code: string, detail: string, extras: Partial<ApiSkillImportResult> = {}): ApiSkillImportResult =>
  Object.freeze({
    ok: false,
    stage,
    code,
    detail,
    stages: Object.freeze([...stages]),
    digest: null,
    path: null,
    name: null,
    reviewId: null,
    catalogDigest: null,
    skillDigest: null,
    steps: null,
    ontology: null,
    memory: null,
    retrievalRank: null,
    ...extras,
  });

/** Deterministic ontology over catalog operations (one class, three string properties). */
export function deriveApiSkillOntology(catalog: CatalogLike, id: string): {
  readonly ontology: Record<string, unknown>;
  readonly records: ReadonlyArray<Record<string, string>>;
} {
  const ontology = {
    id: `urn:operon:apiskill:${id}`,
    classes: [{ id: 'ApiOperation', label: 'API operation' }],
    properties: [
      { id: 'operationId', kind: 'datatype', domain: 'ApiOperation', range: XSD_STRING, required: true, primaryKey: true },
      { id: 'method', kind: 'datatype', domain: 'ApiOperation', range: XSD_STRING, required: true },
      { id: 'path', kind: 'datatype', domain: 'ApiOperation', range: XSD_STRING, required: true },
    ],
    restrictions: [],
  };
  const records = catalog.operations.map((operation) => ({
    __type: 'ApiOperation',
    operationId: operation.operationId,
    method: operation.method,
    path: operation.pathTemplate,
  }));
  return { ontology, records };
}

/** Deterministic memory note summarizing the composed API skill and its operations. */
export function apiSkillMemoryNote(catalog: CatalogLike, skill: ComposedSkillLike): string {
  const shown = catalog.operations.slice(0, MEMORY_NOTE_MAX_OPERATIONS)
    .map((operation) => `${operation.method} ${operation.pathTemplate} (${operation.operationId})`);
  const hidden = catalog.operations.length - shown.length;
  const header = `API skill "${skill.name}" (${skill.steps.length} steps, catalog ${catalog.digest.slice(0, 12)}): ${skill.task}`;
  const operations = `Operations: ${shown.join('; ')}${hidden > 0 ? `; and ${hidden} more` : ''}`;
  return `${header}. ${operations}`.slice(0, MEMORY_NOTE_MAX_CHARS);
}

export function createApiSkillImport(options: ApiSkillImportOptions): ApiSkillImporter {
  if (!isObject(options) || !isObject(options.wiki)
    || typeof options.wiki.put !== 'function' || typeof options.wiki.get !== 'function') {
    throw new NodeError(NODE_ERRORS.SKILL_IMPORT_INPUT, 'createApiSkillImport requires a wiki with put() and get()');
  }
  if (options.memory !== undefined && (!isObject(options.memory) || typeof options.memory.propose !== 'function')) {
    throw new NodeError(NODE_ERRORS.SKILL_IMPORT_INPUT, 'memory must expose a propose function');
  }
  const wiki = options.wiki;
  const memory = options.memory;
  const author = options.author === undefined ? 'operon-api-import' : options.author;
  const dispatcher = (options.dispatcher === undefined
    ? __skills.createSkillDispatcher(wiki as never)
    : options.dispatcher) as DispatcherLike;

  const importFromDescription = async (input: ApiSkillImportInput): Promise<ApiSkillImportResult> => {
    const stages: ApiSkillImportStageRecord[] = [];
    const record = (stage: ApiSkillImportStage, ok: boolean, code: string | null, detail: string | null): void => {
      stages.push(Object.freeze({ stage, ok, code, detail }));
    };
    const refusal = (stage: ApiSkillImportStage, code: string, detail: string,
      extras: Partial<ApiSkillImportResult> = {}): ApiSkillImportResult =>
      emptyResult(stages, stage, code, detail, extras);

    if (!isObject(input)) {
      return refusal('ingest', NODE_ERRORS.SKILL_IMPORT_INPUT, 'import input must be an object');
    }
    const { task, platform, category, descriptors } = input;
    if (typeof task !== 'string' || task.trim().length === 0) {
      return refusal('ingest', NODE_ERRORS.SKILL_IMPORT_INPUT, 'task must be a non-empty string');
    }
    if (typeof platform !== 'string' || !SEGMENT.test(platform)) {
      return refusal('ingest', NODE_ERRORS.SKILL_IMPORT_INPUT, 'platform must be a single namespace segment');
    }
    if (typeof category !== 'string' || !SEGMENT.test(category)) {
      return refusal('ingest', NODE_ERRORS.SKILL_IMPORT_INPUT, 'category must be a single namespace segment');
    }
    if (input.id !== undefined && (typeof input.id !== 'string' || !CONTENT_ID.test(input.id))) {
      return refusal('ingest', NODE_ERRORS.SKILL_IMPORT_INPUT, 'id must be a lowercase hex content id');
    }
    if (!isObject(descriptors)) {
      return refusal('ingest', NODE_ERRORS.SKILL_IMPORT_INPUT, 'descriptors must be a descriptor map');
    }

    // 1. ingest: normalized, credential-free catalog.
    let catalog: CatalogLike;
    try {
      catalog = __skills.ingestApiSkill(descriptors) as unknown as CatalogLike;
    } catch (error) {
      return refusal('ingest', codeOf(error, __skills.API_SKILL_ERRORS.INPUT), messageOf(error));
    }
    if (catalog.operations.length === 0) {
      return refusal('ingest', __skills.API_SKILL_ERRORS.NO_OPERATION, 'descriptor map produced no operations');
    }
    record('ingest', true, null, `${catalog.operations.length} operations, catalog ${catalog.digest.slice(0, 12)}`);

    // 2. compose: bind the task statement to a deterministic ordered step chain.
    const composeOptions: Record<string, unknown> = { catalog, task };
    if (input.name !== undefined) composeOptions.name = input.name;
    if (input.version !== undefined) composeOptions.version = input.version;
    let skill: ComposedSkillLike;
    try {
      skill = __skills.composeSkill(composeOptions) as unknown as ComposedSkillLike;
    } catch (error) {
      return refusal('compose', codeOf(error, __skills.API_SKILL_ERRORS.NO_OPERATION), messageOf(error), {
        catalogDigest: catalog.digest,
      });
    }
    const skillDigest = hash(skill);
    const steps = skill.steps.length;
    record('compose', true, null, `${steps} steps, ${skill.name}@${skill.version}`);

    // 3. ontology: derive and compile the operation ontology kernel (pure).
    const id = input.id === undefined
      ? hash({ catalog: catalog.digest, task, name: skill.name, version: skill.version }).slice(0, 16)
      : input.id;
    const path = Object.freeze(['skills', platform, category, id]);
    const derived = deriveApiSkillOntology(catalog, id);
    const fingerprint = `sha256:${catalog.digest}`;
    const kernel = __oak.ontologyKernel({
      ontology: derived.ontology,
      records: derived.records,
      fingerprint,
    }) as { frozen?: boolean };
    const ontology: ApiSkillImportOntology = Object.freeze({
      id: `urn:operon:apiskill:${id}`,
      fingerprint,
      records: derived.records.length,
      frozen: kernel.frozen === true,
    });
    record('ontology', true, null, `${ontology.id} over ${ontology.records} records`);

    // 4. review: digest-bound approval by an actor other than the author.
    const wikiSkill = {
      path: [...path],
      name: skill.name,
      description: task,
      steps: skill.steps.map((step) => ({
        op: step.safety === 'read' ? 'fetch' : 'write',
        tool: step.operationId,
        description: `${step.method} ${step.path}`,
        stepId: step.stepId,
        operationId: step.operationId,
        method: step.method,
        path: step.path,
        safety: step.safety,
      })),
      version: 1,
      compatibility: Object.freeze({
        spec: skill.schema,
        catalogDigest: catalog.digest,
        skillDigest,
        sources: catalog.sources,
        environments: catalog.environments,
      }),
      provenance: Object.freeze({
        origin: 'api-description',
        platform,
        category,
        catalogDigest: catalog.digest,
        author,
      }),
    };
    const store = new __agent.ReviewStore();
    const review = __skills.createSkillReview({ store });
    const submitted = review.submit(wikiSkill, { revision: 1, author });
    const reviewExtras: Partial<ApiSkillImportResult> = {
      catalogDigest: catalog.digest,
      skillDigest,
      steps,
      ontology,
      path,
      name: skill.name,
      reviewId: submitted.reviewId,
    };
    try {
      if (input.approve !== true) {
        throw new NodeError(SKILL_ERRORS.E_SKILL_REVIEW_REQUIRED, 'approval is required before projection');
      }
      review.decide({
        decision: 'approve',
        actor: input.actor === undefined ? 'operon-reviewer' : input.actor,
        note: input.note ?? '',
        expectedRevision: submitted.revision,
        expectedDigest: submitted.digest,
      });
    } catch (error) {
      return refusal('review', codeOf(error, SKILL_ERRORS.E_SKILL_REVIEW_REQUIRED), messageOf(error), reviewExtras);
    }
    record('review', true, null, `approved by ${input.actor === undefined ? 'operon-reviewer' : input.actor}`);

    // 5. project: digest-bound registration into the wiki.
    // The review was approved above, so registration always returns the node.
    const registered = review.register({ wiki: wiki as never }) as { node: { digest: string } };
    const digest = registered.node.digest;
    const projectedExtras: Partial<ApiSkillImportResult> = { ...reviewExtras, digest };
    record('project', true, null, `projected at ${path.join('/')}`);

    // 6. index: diagnostic retrieval rank of the projected node.
    const query = input.query !== undefined && input.query.length > 0 ? input.query : `${skill.name} ${task}`;
    const hits = dispatcher.retrieve(query, { topK: 5 });
    const rankIndex = hits.findIndex((hit) => hit.digest === digest);
    const retrievalRank = rankIndex < 0 ? null : rankIndex + 1;
    record('index', rankIndex >= 0, null,
      rankIndex >= 0 ? `rank:${String(rankIndex + 1)}` : 'not returned by the dispatcher');

    // 7. memory: deterministic note proposed through the injected memory runtime.
    let memoryOutcome: ApiSkillImportMemory | null = null;
    if (memory !== undefined) {
      const note = apiSkillMemoryNote(catalog, skill);
      let raw: unknown;
      try {
        raw = await memory.propose({ text: note, id: `api-skill:${digest.slice(0, 16)}`, context: { catalog: catalog.digest } });
      } catch (error) {
        return refusal('memory', codeOf(error, NODE_ERRORS.MEMORY_FAILED), messageOf(error), projectedExtras);
      }
      if (!isObject(raw)) {
        return refusal('memory', NODE_ERRORS.MEMORY_FAILED, 'memory propose returned a non-object', projectedExtras);
      }
      if (raw.ok !== true) {
        const code = typeof raw.code === 'string' ? raw.code : NODE_ERRORS.MEMORY_FAILED;
        const cause = typeof raw.cause === 'string' ? raw.cause : '';
        return refusal('memory', code, cause.length > 0 ? cause : 'memory propose degraded', projectedExtras);
      }
      if (typeof raw.admitted !== 'boolean') {
        return refusal('memory', NODE_ERRORS.MEMORY_FAILED, 'memory propose result needs a boolean admitted', projectedExtras);
      }
      memoryOutcome = Object.freeze({
        admitted: raw.admitted,
        id: typeof raw.id === 'string' ? raw.id : null,
        code: null,
      });
      record('memory', true, null, raw.admitted ? 'memory note admitted' : 'memory note not admitted');
    } else {
      record('memory', true, null, 'no memory port configured');
    }

    return Object.freeze({
      ok: true,
      stage: 'memory',
      code: null,
      detail: null,
      stages: Object.freeze([...stages]),
      digest,
      path,
      name: skill.name,
      reviewId: submitted.reviewId,
      catalogDigest: catalog.digest,
      skillDigest,
      steps,
      ontology,
      memory: memoryOutcome,
      retrievalRank,
    });
  };

  return Object.freeze({ stages: API_SKILL_IMPORT_STAGES, importFromDescription });
}
