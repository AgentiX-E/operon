// Pinned tau2-bench sources and parsers for the airline slice.
//
// Every byte the harness scores against comes from one upstream commit of
// sierra-research/tau2-bench and is verified against the SHA-256 recorded
// here before parsing. The tools schema is a JSON snapshot generated from the
// same commit's `src/tau2/domains/airline/tools.py` and pinned the same way.

import { createHash } from 'node:crypto';
import { TAU2_ERRORS, Tau2Error } from './types.js';
import type {
  Tau2Action, Tau2Db, Tau2EvaluationCriteria, Tau2RewardBasis, Tau2Task, Tau2Tool,
  Tau2ToolCatalog, Tau2ToolSource,
} from './types.js';

export const TAU2_SOURCE = Object.freeze({
  repository: 'sierra-research/tau2-bench',
  commit: '9826b62bc1ef4d00e70339c0d84a083d7e35ec79',
  files: Object.freeze({
    tasks: Object.freeze({
      path: 'data/tau2/domains/airline/tasks.json',
      bytes: 155528,
      sha256: 'ccd8ba737b4cc371415af70151187788f728d6108d0916e73bb4317b40542052',
    }),
    policy: Object.freeze({
      path: 'data/tau2/domains/airline/policy.md',
      bytes: 7676,
      sha256: '10dc0525421521208be39cee235bba84a16e2bcba9899eb93d92cd81d2f62fc4',
    }),
    db: Object.freeze({
      path: 'data/tau2/domains/airline/db.json',
      bytes: 7042725,
      sha256: '1af9fea6e03ca7ca15a22bb3fcaf3e351393e3fc9070b6777947da8996f7531b',
    }),
    toolsSource: Object.freeze({
      path: 'src/tau2/domains/airline/tools.py',
      bytes: 31167,
      sha256: '6ec01c8c362ab0242eff658fc79547cf9519b93422ab113b6930cb627d202779',
    }),
  }),
});

export const TAU2_TOOL_CATALOG_SCHEMA = 'operon.benchmark.tau2-tools/v1';
export const TAU2_TOOL_CATALOG_SHA256 = 'a348ee902e9a889308a46ef5725e1a3b9057ea7f248f43e94f2136aa70632174';

export type Tau2SourceName = keyof typeof TAU2_SOURCE.files;

const REWARD_BASIS: readonly Tau2RewardBasis[] = ['DB', 'COMMUNICATE', 'ACTION', 'ENV_ASSERTION', 'NL_ASSERTION'];
const TOOL_TYPES = ['READ', 'WRITE', 'GENERIC'] as const;

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

function datasetFail(message: string, details: Record<string, unknown> = {}): never {
  throw new Tau2Error(TAU2_ERRORS.DATASET, message, details);
}

function inputFail(message: string, details: Record<string, unknown> = {}): never {
  throw new Tau2Error(TAU2_ERRORS.INPUT, message, details);
}

/** SHA-256 of a string or byte buffer. */
export function sha256Hex(content: string | Uint8Array): string {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
  return createHash('sha256').update(bytes).digest('hex');
}

/** Compare content against an expected digest; returns the digest or throws. */
export function verifyDigest(label: string, expected: string, content: string | Uint8Array): string {
  const digest = sha256Hex(content);
  if (digest !== expected) {
    datasetFail(`${label} digest ${digest} does not match pinned ${expected}`, { label, digest });
  }
  return digest;
}

/** Verify one pinned upstream file; returns its digest or throws. */
export function verifyTau2SourceBytes(name: Tau2SourceName, content: string | Uint8Array): string {
  const pin = TAU2_SOURCE.files[name];
  return verifyDigest(`tau2 ${name} (${pin.path})`, pin.sha256, content);
}

/** Verify the committed tools schema snapshot against its pinned digest. */
export function verifyTau2ToolsFixture(content: string | Uint8Array): string {
  return verifyDigest('tau2 tools fixture', TAU2_TOOL_CATALOG_SHA256, content);
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    return datasetFail(`tau2 ${label} is not valid JSON: ${String(error)}`);
  }
}

function optionalString(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') datasetFail(`${label} must be a string or null`);
  return value;
}

function stringList(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value)) datasetFail(`${label} must be an array of strings`);
  return value.map((entry, index) => {
    if (typeof entry !== 'string') datasetFail(`${label}[${index}] must be a string`);
    return entry;
  });
}

function parseAction(entry: unknown, taskId: string, index: number): Tau2Action {
  const where = `task ${taskId} action ${index}`;
  if (!isRecord(entry)) datasetFail(`${where} must be an object`);
  const name = entry.name;
  if (typeof name !== 'string' || name.length === 0) datasetFail(`${where}.name must be a non-empty string`);
  const rawArguments = entry.arguments === undefined || entry.arguments === null ? {} : entry.arguments;
  if (!isRecord(rawArguments)) datasetFail(`${where}.arguments must be an object`);
  const rawCompare = entry.compare_args;
  const compareArgs = rawCompare === undefined || rawCompare === null
    ? null
    : stringList(rawCompare, `${where}.compare_args`);
  return Object.freeze({
    name,
    arguments: Object.freeze({ ...rawArguments }),
    compareArgs,
  });
}

function parseCriteria(raw: unknown, taskId: string): Tau2EvaluationCriteria {
  if (!isRecord(raw)) datasetFail(`task ${taskId} has no evaluation_criteria object`);
  const rawActions = raw.actions;
  const actions = rawActions === undefined || rawActions === null
    ? []
    : (() => {
      if (!Array.isArray(rawActions)) datasetFail(`task ${taskId} actions must be an array`);
      return rawActions.map((entry, index) => parseAction(entry, taskId, index));
    })();
  const rawCommunicate = raw.communicate_info;
  const communicateInfo = rawCommunicate === undefined || rawCommunicate === null
    ? []
    : stringList(rawCommunicate, `task ${taskId} communicate_info`);
  const rawNl = raw.nl_assertions;
  const nlAssertions = rawNl === undefined || rawNl === null
    ? []
    : stringList(rawNl, `task ${taskId} nl_assertions`);
  const rawBasis = raw.reward_basis;
  const basisList = rawBasis === undefined || rawBasis === null
    ? ['DB', 'COMMUNICATE']
    : stringList(rawBasis, `task ${taskId} reward_basis`);
  const rewardBasis = basisList.map((value) => {
    if (!(REWARD_BASIS as readonly string[]).includes(value)) {
      datasetFail(`task ${taskId} has unsupported reward basis ${value}`);
    }
    return value as Tau2RewardBasis;
  });
  return Object.freeze({
    actions: Object.freeze(actions),
    communicateInfo: Object.freeze(communicateInfo),
    nlAssertions: Object.freeze(nlAssertions),
    rewardBasis: Object.freeze(rewardBasis),
  });
}

function parseTask(entry: unknown, index: number): Tau2Task {
  if (!isRecord(entry)) datasetFail(`tasks[${index}] must be an object`);
  const id = entry.id;
  if (typeof id !== 'string' || id.length === 0) datasetFail(`tasks[${index}].id must be a non-empty string`);
  const scenario = entry.user_scenario;
  if (!isRecord(scenario)) datasetFail(`task ${id} has no user_scenario object`);
  const instructions = scenario.instructions;
  if (!isRecord(instructions)) datasetFail(`task ${id} has no user_scenario.instructions object`);
  const domain = instructions.domain;
  if (typeof domain !== 'string' || domain.length === 0) {
    datasetFail(`task ${id} has no user_scenario.instructions.domain`);
  }
  const reasonForCall = instructions.reason_for_call;
  if (typeof reasonForCall !== 'string' || reasonForCall.length === 0) {
    datasetFail(`task ${id} has no reason_for_call text`);
  }
  return Object.freeze({
    id,
    domain,
    persona: optionalString(scenario.persona, `task ${id} persona`),
    reasonForCall,
    knownInfo: optionalString(instructions.known_info, `task ${id} known_info`),
    unknownInfo: optionalString(instructions.unknown_info, `task ${id} unknown_info`),
    taskInstructions: optionalString(instructions.task_instructions, `task ${id} task_instructions`),
    criteria: parseCriteria(entry.evaluation_criteria, id),
  });
}

/** Parse the pinned airline `tasks.json` into validated tasks. */
export function parseTau2Tasks(text: string): readonly Tau2Task[] {
  const raw = parseJson(text, 'tasks');
  if (!Array.isArray(raw)) datasetFail('tau2 tasks must be a JSON array');
  return Object.freeze(raw.map((entry, index) => parseTask(entry, index)));
}

/** Parse the pinned airline `db.json`. */
export function parseTau2Db(text: string): Tau2Db {
  const raw = parseJson(text, 'db');
  if (!isRecord(raw)) datasetFail('tau2 db must be a JSON object');
  for (const key of ['flights', 'users', 'reservations'] as const) {
    if (!isRecord(raw[key])) datasetFail(`tau2 db.${key} must be an object`);
  }
  return raw as unknown as Tau2Db;
}

function parseTool(entry: unknown, index: number): Tau2Tool {
  if (!isRecord(entry)) datasetFail(`tools[${index}] must be an object`);
  const { name, toolType, description, parameters } = entry;
  if (typeof name !== 'string' || name.length === 0) datasetFail(`tools[${index}].name must be a non-empty string`);
  if (typeof toolType !== 'string' || !(TOOL_TYPES as readonly string[]).includes(toolType)) {
    datasetFail(`tools[${index}].toolType must be one of ${TOOL_TYPES.join(', ')}`);
  }
  if (typeof description !== 'string' || description.length === 0) {
    datasetFail(`tools[${index}].description must be a non-empty string`);
  }
  if (!isRecord(parameters)) datasetFail(`tools[${index}].parameters must be an object`);
  return Object.freeze({
    name,
    toolType: toolType as Tau2Tool['toolType'],
    description,
    parameters: parameters as Readonly<Record<string, unknown>>,
  });
}

/** Parse the committed `airline-tools.json` snapshot. */
export function parseTau2ToolCatalog(text: string): Tau2ToolCatalog {
  const raw = parseJson(text, 'tools');
  if (!isRecord(raw)) datasetFail('tau2 tools catalog must be a JSON object');
  if (raw.schema !== TAU2_TOOL_CATALOG_SCHEMA) {
    datasetFail(`tau2 tools catalog schema must be ${TAU2_TOOL_CATALOG_SCHEMA}`);
  }
  if (raw.domain !== 'airline') datasetFail('tau2 tools catalog domain must be airline');
  const source = raw.source;
  if (!isRecord(source)) datasetFail('tau2 tools catalog has no source object');
  const { repository, commit, path, sha256 } = source;
  if (typeof repository !== 'string' || typeof commit !== 'string'
    || typeof path !== 'string' || typeof sha256 !== 'string') {
    datasetFail('tau2 tools catalog source needs repository, commit, path and sha256 strings');
  }
  if (commit !== TAU2_SOURCE.commit) {
    datasetFail(`tau2 tools catalog commit ${commit} does not match pinned ${TAU2_SOURCE.commit}`);
  }
  if (sha256 !== TAU2_SOURCE.files.toolsSource.sha256) {
    datasetFail('tau2 tools catalog tools.py digest does not match the pinned source digest');
  }
  if (!Array.isArray(raw.tools) || raw.tools.length === 0) {
    datasetFail('tau2 tools catalog needs a non-empty tools array');
  }
  const tools = raw.tools.map((entry, index) => parseTool(entry, index));
  const names = new Set<string>();
  for (const tool of tools) {
    if (names.has(tool.name)) datasetFail(`tau2 tools catalog repeats tool ${tool.name}`);
    names.add(tool.name);
  }
  return Object.freeze({
    schema: TAU2_TOOL_CATALOG_SCHEMA,
    domain: 'airline',
    source: Object.freeze({ repository, commit, path, sha256 }),
    tools: Object.freeze(tools),
  });
}

export interface Tau2SelectionOptions {
  /** Maximum tasks to select (default 6). */
  readonly limit?: number;
  /** Explicit task ids in run order; overrides the stratified sampler. */
  readonly ids?: readonly string[];
}

/**
 * Deterministic task selection. With `ids` the listed tasks run in that order;
 * otherwise tasks are drawn round-robin from four strata (actions present or
 * not) x (communicate_info present or not) in first-seen stratum order.
 */
export function selectTau2Tasks(
  tasks: readonly Tau2Task[],
  options: Tau2SelectionOptions = {},
): readonly Tau2Task[] {
  const limit = options.limit ?? 6;
  if (!Number.isInteger(limit) || limit < 1) inputFail('limit must be a positive integer');
  const ids = options.ids;
  if (ids !== undefined) {
    if (ids.length === 0) inputFail('ids must not be empty');
    if (ids.length > limit) inputFail(`selected ${ids.length} ids exceed limit ${limit}`);
    const byId = new Map(tasks.map((task) => [task.id, task]));
    return Object.freeze(ids.map((id) => {
      const found = byId.get(id);
      if (found === undefined) inputFail(`unknown task id ${id}`);
      return found;
    }));
  }
  const strata = new Map<string, Tau2Task[]>();
  const order: string[] = [];
  for (const task of tasks) {
    const key = `${task.criteria.actions.length > 0 ? 'action' : 'refusal'}:`
      + `${task.criteria.communicateInfo.length > 0 ? 'communicate' : 'silent'}`;
    const bucket = strata.get(key);
    if (bucket === undefined) {
      strata.set(key, [task]);
      order.push(key);
    } else {
      bucket.push(task);
    }
  }
  const cursors = new Map<string, number>();
  const selected: Tau2Task[] = [];
  while (selected.length < limit) {
    let progressed = false;
    for (const key of order) {
      if (selected.length >= limit) break;
      const bucket = strata.get(key)!;
      const cursor = cursors.get(key) ?? 0;
      if (cursor < bucket.length) {
        selected.push(bucket[cursor]!);
        cursors.set(key, cursor + 1);
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return Object.freeze(selected);
}

/** The `source` block a tool catalog reports for provenance. */
export function tau2ToolsSource(): Tau2ToolSource {
  return Object.freeze({
    repository: TAU2_SOURCE.repository,
    commit: TAU2_SOURCE.commit,
    path: TAU2_SOURCE.files.toolsSource.path,
    sha256: TAU2_SOURCE.files.toolsSource.sha256,
  });
}
