// Pinned API-Bank source verification, parsers and deterministic selection.
//
// The slice is derived from AlibabaResearch/DAMO-ConvAI's `api-bank`
// directory at one commit. Every runtime input (the 214 level-1/2 sample
// files, the API metadata snapshot, the all_apis.csv table and the initial
// databases) is checked against a pinned SHA-256 digest before parsing.

import { createHash } from 'node:crypto';
import {
  APIBANK_ERRORS, APIBANK_TOOL_CATALOG_SCHEMA, ApiBankError,
} from './types.js';
import type {
  ApiBankApiMeta, ApiBankApiResponse, ApiBankCatalog, ApiBankDialogue,
  ApiBankDialogueTurn, ApiBankGoldCall, ApiBankParameter, ApiBankSourcePins,
} from './types.js';

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

function fail(message: string, details: Record<string, unknown> = {}): never {
  throw new ApiBankError(APIBANK_ERRORS.DATASET, message, details);
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;

/** Lowercase SHA-256 hex of a UTF-8 string. */
export function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** Verify one pinned digest, throwing `E_APIBANK_DATASET` on a mismatch. */
export function verifyDigest(label: string, expected: string, content: string): string {
  const actual = sha256Hex(content);
  if (actual !== expected) {
    fail(`${label} digest mismatch`, { label, expected, actual });
  }
  return actual;
}

/**
 * Digest of the sample corpus: the SHA-256 of the sorted
 * `<file name> <file SHA-256>` manifest, matching the pin computed from the
 * upstream `lv1-lv2-samples/level-1-given-desc` directory.
 */
export function corpusDigest(
  entries: readonly { readonly fileName: string; readonly content: string }[],
): string {
  const lines = [...entries]
    .sort((left, right) => (left.fileName < right.fileName ? -1 : left.fileName > right.fileName ? 1 : 0))
    .map((entry) => `${entry.fileName} ${sha256Hex(entry.content)}\n`);
  return sha256Hex(lines.join(''));
}

/** Verify a downloaded sample directory against the pinned corpus digest. */
export function verifyApiBankCorpus(
  entries: readonly { readonly fileName: string; readonly content: string }[],
  pins: ApiBankSourcePins,
): string {
  if (entries.length !== pins.corpus.files) {
    fail('sample corpus file count mismatch', { expected: pins.corpus.files, actual: entries.length });
  }
  const digest = corpusDigest(entries);
  if (digest !== pins.corpus.sha256) {
    fail('sample corpus digest mismatch', { expected: pins.corpus.sha256, actual: digest });
  }
  return digest;
}

function parseParameterMap(value: unknown, label: string): Record<string, ApiBankParameter> {
  if (!isRecord(value)) fail(`${label} must be an object`);
  const out: Record<string, ApiBankParameter> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (!isRecord(raw)) fail(`${label}.${name} must be an object`);
    const type = raw.type;
    const description = raw.description;
    if (typeof type !== 'string' || type.trim() === '') fail(`${label}.${name}.type must be a non-empty string`);
    if (typeof description !== 'string') fail(`${label}.${name}.description must be a string`);
    out[name] = Object.freeze({ type, description });
  }
  return Object.freeze(out);
}

function parseSourcePins(value: unknown): ApiBankSourcePins {
  if (!isRecord(value)) fail('catalog.source must be an object');
  const repository = value.repository;
  const commit = value.commit;
  const directory = value.directory;
  if (typeof repository !== 'string' || repository.trim() === '') fail('catalog.source.repository must be a non-empty string');
  if (typeof commit !== 'string' || !HEX40.test(commit)) fail('catalog.source.commit must be a 40-character hex commit');
  if (typeof directory !== 'string' || directory.trim() === '') fail('catalog.source.directory must be a non-empty string');
  const corpus = value.corpus;
  if (!isRecord(corpus)) fail('catalog.source.corpus must be an object');
  if (typeof corpus.path !== 'string' || corpus.path.trim() === '') fail('catalog.source.corpus.path must be a non-empty string');
  if (!Number.isInteger(corpus.files) || (corpus.files as number) < 1) fail('catalog.source.corpus.files must be a positive integer');
  if (typeof corpus.sha256 !== 'string' || !HEX64.test(corpus.sha256)) fail('catalog.source.corpus.sha256 must be a 64-character hex digest');
  const csv = value.allApisCsv;
  if (!isRecord(csv) || typeof csv.path !== 'string' || typeof csv.sha256 !== 'string' || !HEX64.test(csv.sha256)) {
    fail('catalog.source.allApisCsv must carry path and sha256');
  }
  const databases = value.databases;
  if (!Array.isArray(databases) || databases.length === 0) fail('catalog.source.databases must be a non-empty array');
  const parsedDatabases = databases.map((entry, index) => {
    if (!isRecord(entry) || typeof entry.name !== 'string' || entry.name.trim() === ''
      || typeof entry.path !== 'string' || entry.path.trim() === ''
      || typeof entry.sha256 !== 'string' || !HEX64.test(entry.sha256)) {
      fail(`catalog.source.databases[${index}] must carry name, path and sha256`);
    }
    return Object.freeze({ name: entry.name, path: entry.path, sha256: entry.sha256 });
  });
  return Object.freeze({
    repository,
    commit,
    directory,
    corpus: Object.freeze({ path: corpus.path, files: corpus.files as number, sha256: corpus.sha256 }),
    allApisCsv: Object.freeze({ path: csv.path, sha256: csv.sha256 }),
    databases: Object.freeze(parsedDatabases),
  });
}

function parseApiMeta(value: unknown, index: number): ApiBankApiMeta {
  if (!isRecord(value)) fail(`catalog.apis[${index}] must be an object`);
  const name = value.name;
  if (typeof name !== 'string' || name.trim() === '') fail(`catalog.apis[${index}].name must be a non-empty string`);
  if (typeof value.description !== 'string') fail(`catalog.apis[${index}].description must be a string`);
  const databaseName = value.databaseName;
  if (databaseName !== null && (typeof databaseName !== 'string' || databaseName.trim() === '')) {
    fail(`catalog.apis[${index}].databaseName must be null or a non-empty string`);
  }
  const inputParameters = parseParameterMap(value.inputParameters, `catalog.apis[${index}].inputParameters`);
  const outputParameters = parseParameterMap(value.outputParameters, `catalog.apis[${index}].outputParameters`);
  const sourcePath = value.sourcePath;
  const sourceSha256 = value.sourceSha256;
  if (typeof sourcePath !== 'string' || sourcePath.trim() === '') fail(`catalog.apis[${index}].sourcePath must be a non-empty string`);
  if (typeof sourceSha256 !== 'string' || !HEX64.test(sourceSha256)) fail(`catalog.apis[${index}].sourceSha256 must be a 64-character hex digest`);
  return Object.freeze({
    name,
    description: value.description,
    databaseName,
    inputParameters,
    outputParameters,
    sourcePath,
    sourceSha256,
  });
}

/** Parse and validate the committed tools snapshot (JSON string or object). */
export function parseApiBankCatalog(input: unknown): ApiBankCatalog {
  let value: unknown = input;
  if (typeof input === 'string') {
    try {
      value = JSON.parse(input) as unknown;
    } catch {
      fail('catalog is not valid JSON');
    }
  }
  if (!isRecord(value)) fail('catalog must be an object');
  if (value.schema !== APIBANK_TOOL_CATALOG_SCHEMA) {
    fail('catalog schema is not the API-Bank tools schema', { schema: value.schema });
  }
  const source = parseSourcePins(value.source);
  const rawApis = value.apis;
  if (!Array.isArray(rawApis) || rawApis.length === 0) fail('catalog.apis must be a non-empty array');
  const seen = new Set<string>();
  const apis = rawApis.map((entry, index) => {
    const meta = parseApiMeta(entry, index);
    if (seen.has(meta.name)) fail(`catalog has duplicate API name ${meta.name}`);
    seen.add(meta.name);
    return meta;
  });
  return Object.freeze({ schema: value.schema, source, apis: Object.freeze(apis) });
}

function parseResponse(value: unknown, expectedName: string, label: string): ApiBankApiResponse {
  if (!isRecord(value)) fail(`${label} must be an object`);
  if (value.api_name !== undefined && value.api_name !== expectedName) {
    fail(`${label}.api_name does not match the call`);
  }
  if (value.input !== null && !isRecord(value.input)) fail(`${label}.input must be null or an object`);
  const exception = value.exception;
  if (exception !== null && typeof exception !== 'string') fail(`${label}.exception must be null or a string`);
  if (!Object.prototype.hasOwnProperty.call(value, 'output')) fail(`${label}.output is missing`);
  return Object.freeze({
    api_name: expectedName,
    input: value.input === null ? null : Object.freeze({ ...value.input }),
    output: value.output,
    exception,
  });
}

/** Parse one upstream JSONL dialogue file (User/AI/API turns). */
export function parseApiBankDialogue(fileName: string, text: string): ApiBankDialogue {
  if (typeof fileName !== 'string' || fileName.trim() === '') fail('dialogue fileName must be a non-empty string');
  const base = fileName.replace(/\.jsonl$/, '');
  const levelMatch = /-level-(\d+)-/.exec(fileName);
  if (levelMatch === null) fail(`dialogue ${fileName} has no level marker`);
  const level = Number(levelMatch[1]);
  const turns: ApiBankDialogueTurn[] = [];
  const goldCalls: ApiBankGoldCall[] = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (line === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      fail(`dialogue ${fileName} line ${index + 1} is not valid JSON`);
    }
    if (!isRecord(parsed)) fail(`dialogue ${fileName} line ${index + 1} must be an object`);
    const role = parsed.role;
    if (role === 'User' || role === 'AI') {
      if (typeof parsed.text !== 'string') fail(`dialogue ${fileName} line ${index + 1} needs text`);
      turns.push(Object.freeze({ role: role === 'User' ? 'user' : 'assistant', text: parsed.text }));
      continue;
    }
    if (role !== 'API') fail(`dialogue ${fileName} line ${index + 1} has an unknown role`);
    const apiName = parsed.api_name;
    if (typeof apiName !== 'string' || apiName.trim() === '') fail(`dialogue ${fileName} line ${index + 1} needs api_name`);
    const params = parsed.param_dict;
    if (!isRecord(params)) fail(`dialogue ${fileName} line ${index + 1} needs param_dict`);
    const result = parseResponse(parsed.result, apiName, `dialogue ${fileName} line ${index + 1} result`);
    const call: ApiBankGoldCall = Object.freeze({ apiName, params: Object.freeze({ ...params }), result });
    goldCalls.push(call);
    turns.push(Object.freeze({ role: 'api', call }));
  }
  // Upstream ships one empty sample file; dialogues without turns or without
  // a user message parse to an empty record and are never selected.
  return Object.freeze({ id: base, fileName, level, turns: Object.freeze(turns), goldCalls: Object.freeze(goldCalls) });
}

/** Parse every sample file, rejecting duplicate ids. */
export function parseApiBankDialogues(
  files: readonly { readonly fileName: string; readonly content: string }[],
): readonly ApiBankDialogue[] {
  const seen = new Set<string>();
  const dialogues: ApiBankDialogue[] = [];
  for (const file of files) {
    const dialogue = parseApiBankDialogue(file.fileName, file.content);
    if (seen.has(dialogue.id)) fail(`duplicate dialogue id ${dialogue.id}`);
    seen.add(dialogue.id);
    dialogues.push(dialogue);
  }
  return Object.freeze(dialogues);
}

/** True when every gold call of the dialogue names an API of the slice. */
export function dialogueIsInSlice(dialogue: ApiBankDialogue, catalog: ApiBankCatalog): boolean {
  const names = new Set(catalog.apis.map((api) => api.name));
  return dialogue.goldCalls.length > 0 && dialogue.goldCalls.every((call) => names.has(call.apiName));
}

export interface ApiBankSelectionOptions {
  readonly limit?: number;
  readonly ids?: readonly string[];
  readonly defaultLimit?: number;
}

/**
 * Deterministic slice selection: dialogues whose gold calls all belong to the
 * catalogue, round-robin across levels, or an explicit id list.
 */
export function selectApiBankDialogues(
  dialogues: readonly ApiBankDialogue[],
  catalog: ApiBankCatalog,
  options: ApiBankSelectionOptions = {},
): readonly ApiBankDialogue[] {
  const eligible = [...dialogues]
    .filter((dialogue) => dialogueIsInSlice(dialogue, catalog))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  if (options.ids !== undefined) {
    if (options.ids.length === 0) {
      throw new ApiBankError(APIBANK_ERRORS.INPUT, 'ids must not be empty');
    }
    const byId = new Map(eligible.map((dialogue) => [dialogue.id, dialogue] as const));
    const selected: ApiBankDialogue[] = [];
    const seen = new Set<string>();
    for (const id of options.ids) {
      if (seen.has(id)) throw new ApiBankError(APIBANK_ERRORS.INPUT, `duplicate dialogue id ${id}`);
      const dialogue = byId.get(id);
      if (dialogue === undefined) {
        throw new ApiBankError(APIBANK_ERRORS.INPUT, `dialogue ${id} is not in the slice`, { id });
      }
      seen.add(id);
      selected.push(dialogue);
    }
    return Object.freeze(selected);
  }
  const limit = options.limit ?? options.defaultLimit ?? 8;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new ApiBankError(APIBANK_ERRORS.INPUT, 'limit must be a positive integer');
  }
  const levels = new Map<number, ApiBankDialogue[]>();
  for (const dialogue of eligible) {
    const bucket = levels.get(dialogue.level);
    if (bucket === undefined) levels.set(dialogue.level, [dialogue]);
    else bucket.push(dialogue);
  }
  const orderedLevels = [...levels.keys()].sort((left, right) => left - right);
  const cursors = orderedLevels.map(() => 0);
  const selected: ApiBankDialogue[] = [];
  while (selected.length < limit) {
    let advanced = false;
    for (let index = 0; index < orderedLevels.length; index += 1) {
      const bucket = levels.get(orderedLevels[index]!)!;
      const cursor = cursors[index]!;
      if (cursor < bucket.length && selected.length < limit) {
        selected.push(bucket[cursor]!);
        cursors[index] = cursor + 1;
        advanced = true;
      }
    }
    if (!advanced) break;
  }
  return Object.freeze(selected);
}
