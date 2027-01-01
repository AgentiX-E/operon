// Deterministic composite-skill composition: a catalog and a task become an
// ordered, data-bound `operon.apiskill.skill/v1` document. The composer is
// lexical and explainable (no model call, no randomness): clauses pick one
// operation each, path parameters bind to a previous step's `outputs.id` when
// a producer exists or fall back to a declared skill input, and body fields
// shaped `<resource>_id` bind to the producing step.

import {
  API_SKILL_CATALOG_SCHEMA, API_SKILL_SCHEMA, API_SKILL_ERRORS, ApiSkillError,
  inputError, isObject, deepFreeze,
} from './internal.js';
import { validateSkill } from './validate.js';
import { deriveSemantics, responseIdPath, semanticTypeOfField } from './semantics.js';

export { API_SKILL_SCHEMA };
export const API_SKILL_ENVIRONMENT_PARAMETER = 'ENVIRONMENT';

interface ComposeSemantics {
  entity: string;
  produces: readonly string[];
}

interface ComposeParameter {
  name: string;
  in?: string | undefined;
  required?: boolean | undefined;
}

interface ComposeOperation {
  operationId: string;
  method: string;
  pathTemplate: string;
  summary?: string | undefined;
  description?: string | undefined;
  tags?: readonly string[] | undefined;
  parameters?: readonly ComposeParameter[] | undefined;
  requestBody?: unknown;
  semantics?: ComposeSemantics | undefined;
}

interface StepRecord {
  op: ComposeOperation;
  score: number;
  stepId?: string | undefined;
}

interface Producer {
  stepId: string;
  output: string;
}

interface ComposedSkillDocument {
  schema: string;
  name: string;
  version: string;
  task: string;
  environmentParameter: string;
  inputs: Record<string, unknown>;
  steps: Array<Record<string, unknown>>;
}

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'for', 'to', 'of', 'and', 'then', 'with', 'in', 'on', 'by', 'from',
  'me', 'my', 'this', 'that', 'it', 'is', 'are', 'be', 'all', 'into', 'at', 'as', 'or', 'after',
]);

const SYNONYM_GROUPS = [
  ['list', 'search', 'find', 'browse', 'query', 'lookup', 'show'],
  ['get', 'fetch', 'retrieve', 'read', 'detail', 'view'],
  ['create', 'add', 'make', 'place', 'new', 'submit', 'post'],
  ['update', 'change', 'edit', 'modify', 'patch', 'put'],
  ['delete', 'remove', 'cancel', 'drop'],
  ['pay', 'payment', 'charge', 'purchase', 'checkout'],
];
const SYNONYMS = new Map<string, Set<string>>();
for (const group of SYNONYM_GROUPS) for (const word of group) SYNONYMS.set(word, new Set(group));

const METHOD_VERBS: ReadonlyArray<readonly [string, ReadonlySet<string>]> = [
  ['GET', new Set(['list', 'search', 'find', 'browse', 'get', 'fetch', 'retrieve', 'read', 'show', 'view', 'detail'])],
  ['POST', new Set(['create', 'add', 'make', 'place', 'submit', 'post', 'pay', 'payment', 'charge', 'purchase'])],
  ['PUT', new Set(['update', 'change', 'edit', 'modify', 'put'])],
  ['DELETE', new Set(['delete', 'remove', 'cancel', 'drop'])],
];

const CLAUSE_SPLIT = /\b(?:and\s+then|then|after\s+that)\b|,\s*(?:then|and)\b|\band\s+(?=(?:create|add|make|place|pay|update|delete|remove|get|list|search|find|fetch|show)\b)/i;

function stemWord(word: string): string {
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

function words(text: string): string[] {
  return String(text)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== '' && word.length > 1 && !STOP_WORDS.has(word))
    .map(stemWord);
}

function splitClauses(task: string): string[] {
  return task.split(CLAUSE_SPLIT).map((clause) => clause.trim()).filter(Boolean);
}

function methodHintOf(clauseWords: string[]): string | null {
  for (const [method, verbs] of METHOD_VERBS) {
    if (clauseWords.some((word) => verbs.has(word))) return method;
  }
  return null;
}

function scoreOperation(clauseWords: string[], operation: ComposeOperation, methodHint: string | null): number {
  const opWords = new Set(words(`${operation.operationId} ${operation.pathTemplate} ${operation.summary ?? ''} ${operation.description ?? ''} ${(operation.tags ?? []).join(' ')}`));
  let score = 0;
  for (const word of clauseWords) {
    if (opWords.has(word)) {
      score += 1;
      continue;
    }
    const group = SYNONYMS.get(word);
    if (group && [...group].some((token) => opWords.has(token))) score += 0.75;
  }
  if (methodHint !== null && operation.method === methodHint) score += 2;
  const semantics = operation.semantics ?? deriveSemantics(operation);
  if (semantics.entity !== '' && clauseWords.includes(stemWord(semantics.entity))) score += 1;
  const segments = operation.pathTemplate
    .split('/')
    .filter((segment) => segment !== '' && !/^\{.*\}$/.test(segment))
    .map((segment) => stemWord(segment.toLowerCase()));
  if (clauseWords.some((word) => segments.includes(word))) score += 1.5;
  return score;
}

function checkedOperation(operation: unknown, index: number): ComposeOperation {
  if (!isObject(operation)) throw inputError(`catalog operation ${index} must be an object`);
  const { operationId, method, pathTemplate, summary, description, tags, parameters, semantics } = operation;
  if (typeof operationId !== 'string' || operationId.trim() === '') {
    throw inputError(`catalog operation ${index} needs a non-empty operationId`);
  }
  if (typeof method !== 'string' || method.trim() === '') {
    throw inputError(`catalog operation ${index} needs a non-empty method`);
  }
  if (typeof pathTemplate !== 'string') throw inputError(`catalog operation ${index} needs a string pathTemplate`);
  if (summary !== undefined && typeof summary !== 'string') {
    throw inputError(`catalog operation ${index} summary must be a string`);
  }
  if (description !== undefined && typeof description !== 'string') {
    throw inputError(`catalog operation ${index} description must be a string`);
  }
  if (tags !== undefined && (!Array.isArray(tags) || tags.some((tag) => typeof tag !== 'string'))) {
    throw inputError(`catalog operation ${index} tags must be a string array`);
  }
  if (parameters !== undefined) {
    if (!Array.isArray(parameters)) throw inputError(`catalog operation ${index} parameters must be an array`);
    for (const parameter of parameters) {
      if (!isObject(parameter) || typeof parameter.name !== 'string') {
        throw inputError(`catalog operation ${index} parameters need a string name`);
      }
      if (parameter.in !== undefined && typeof parameter.in !== 'string') {
        throw inputError(`catalog operation ${index} parameter ${parameter.name} needs a string in`);
      }
      if (parameter.required !== undefined && typeof parameter.required !== 'boolean') {
        throw inputError(`catalog operation ${index} parameter ${parameter.name} needs a boolean required`);
      }
    }
  }
  if (semantics !== undefined) {
    if (!isObject(semantics) || typeof semantics.entity !== 'string'
      || !Array.isArray(semantics.produces) || semantics.produces.some((type) => typeof type !== 'string')) {
      throw inputError(`catalog operation ${index} semantics need an entity string and a produces string array`);
    }
  }
  return operation as unknown as ComposeOperation;
}

function safeInputKey(name: string): string {
  const key = String(name).replace(/[^A-Za-z0-9_]/g, '_');
  return /^[0-9]/.test(key) ? `_${key}` : key;
}

const isAsciiAlphanumeric = (code: number): boolean => (code >= 48 && code <= 57)
  || (code >= 65 && code <= 90)
  || (code >= 97 && code <= 122);

function trimNonAlphanumeric(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && !isAsciiAlphanumeric(value.charCodeAt(start))) start += 1;
  while (end > start && !isAsciiAlphanumeric(value.charCodeAt(end - 1))) end -= 1;
  return value.slice(start, end);
}

function pathParamNames(template: string): string[] {
  const names: string[] = [];
  let at = 0;
  while (at < template.length) {
    const open = template.indexOf('{', at);
    if (open === -1) break;
    const close = template.indexOf('}', open + 1);
    if (close === -1) break;
    if (close > open + 1) names.push(template.slice(open + 1, close));
    at = close + 1;
  }
  return names;
}

function resourceOfField(fieldName: string): string | null {
  const cleaned = trimNonAlphanumeric(String(fieldName));
  const match = /^(.+?)(?:_?[Ii][Dd])$/.exec(cleaned);
  if (!match) return null;
  return match[1]!.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
}

function findProducer(
  stepRecords: StepRecord[],
  index: number,
  resource: string | null,
  semanticType: string | null,
): Producer | null {
  for (let at = index - 1; at >= 0; at -= 1) {
    const record = stepRecords[at]!;
    const op = record.op;
    if (semanticType !== null) {
      const semantics = op.semantics ?? deriveSemantics(op);
      if (semantics.produces.includes(semanticType)) return { stepId: record.stepId!, output: 'id' };
    }
    if (resource !== null) {
      const root = op.pathTemplate.split('/').filter(Boolean)[0];
      if (root && !root.startsWith('{') && stemWord(root.toLowerCase()) === resource) {
        return { stepId: record.stepId!, output: 'id' };
      }
    }
  }
  return null;
}

function bodyFieldNames(op: ComposeOperation): string[] {
  const body = op.requestBody;
  if (!isObject(body)) return [];
  if (isObject(body.example)) return Object.keys(body.example);
  const schema = isObject(body.schema) ? body.schema : null;
  if (schema === null || !isObject(schema.properties)) return [];
  const properties = schema.properties;
  const required: unknown[] = Array.isArray(schema.required) ? schema.required : [];
  return required.filter((field): field is string => typeof field === 'string' && isObject(properties[field]));
}

function kebabId(operationId: string): string {
  const kebab = String(operationId)
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return kebab === '' ? 'step' : kebab;
}

function successStatuses(method: string): number[] {
  if (method === 'GET' || method === 'HEAD') return [200];
  if (method === 'POST') return [200, 201, 202];
  return [200, 204];
}

/**
 * Compose an ordered, data-bound skill from a catalog and a task.
 * Options: catalog, task, name?, version?, inputs?.
 */
export function composeSkill(options: unknown = {}): ComposedSkillDocument {
  if (!isObject(options)) throw inputError('composeSkill expects an options object');
  const { catalog, task, name, version, inputs: providedInputs } = options;
  if (!isObject(catalog) || catalog.schema !== API_SKILL_CATALOG_SCHEMA || !Array.isArray(catalog.operations)) {
    throw inputError('composeSkill needs an API skill catalog');
  }
  if (typeof task !== 'string' || task.trim() === '') throw inputError('composeSkill needs a non-empty task');
  if (name !== undefined && (typeof name !== 'string' || name.trim() === '')) throw inputError('skill name must be a non-empty string');
  if (version !== undefined && (typeof version !== 'string' || version.trim() === '')) throw inputError('skill version must be a non-empty string');
  if (providedInputs !== undefined && !isObject(providedInputs)) throw inputError('skill inputs must be an object');
  const operations = (catalog.operations as unknown[]).map(checkedOperation);
  if (operations.length === 0) {
    throw new ApiSkillError(API_SKILL_ERRORS.NO_OPERATION, 'catalog has no operations');
  }

  const clauses = splitClauses(task);
  const used = new Set<string>();
  const stepRecords: StepRecord[] = [];
  for (const clause of clauses) {
    const clauseWords = words(clause);
    if (clauseWords.length === 0) {
      throw new ApiSkillError(API_SKILL_ERRORS.NO_OPERATION, `task clause has no matchable words: ${clause}`, { clause });
    }
    const hint = methodHintOf(clauseWords);
    const ranked = operations
      .filter((operation) => !used.has(operation.operationId))
      .map((operation) => ({ operation, score: scoreOperation(clauseWords, operation, hint) }))
      .filter((entry) => entry.score > 0)
      .sort((left, right) => (right.score - left.score) || left.operation.operationId.localeCompare(right.operation.operationId));
    if (ranked.length === 0) {
      throw new ApiSkillError(API_SKILL_ERRORS.NO_OPERATION, `no operation matches clause: ${clause}`, { clause });
    }
    used.add(ranked[0]!.operation.operationId);
    stepRecords.push({ op: ranked[0]!.operation, score: ranked[0]!.score });
  }

  const usedIds = new Set<string>();
  for (const record of stepRecords) {
    const base = kebabId(record.op.operationId);
    let stepId = base;
    let ordinal = 2;
    while (usedIds.has(stepId)) {
      stepId = `${base}-${ordinal}`;
      ordinal += 1;
    }
    usedIds.add(stepId);
    record.stepId = stepId;
  }

  const declaredInputs: Record<string, { type: string }> = {};
  const declareInput = (inputName: string): void => {
    if (!(inputName in declaredInputs)) declaredInputs[inputName] = { type: 'string' };
  };

  const steps: Array<Record<string, unknown>> = stepRecords.map((record, index) => {
    const { op } = record;
    const entity = (op.semantics ?? deriveSemantics(op)).entity;
    const pathBindings: Record<string, string> = {};
    for (const name of pathParamNames(op.pathTemplate)) {
      const resource = resourceOfField(name);
      let producer = findProducer(stepRecords, index, resource, semanticTypeOfField(name, entity));
      if (producer === null && name.toLowerCase() === 'id' && index > 0) {
        producer = { stepId: stepRecords[index - 1]!.stepId!, output: 'id' };
      }
      if (producer !== null) {
        pathBindings[name] = `{{steps.${producer.stepId}.outputs.${producer.output}}}`;
      } else {
        const key = safeInputKey(name);
        declareInput(key);
        pathBindings[name] = `{{input.${key}}}`;
      }
    }
    const queryBindings: Record<string, string> = {};
    for (const parameter of op.parameters ?? []) {
      if (parameter.in === 'query' && parameter.required === true) {
        const key = safeInputKey(parameter.name);
        declareInput(key);
        queryBindings[parameter.name] = `{{input.${key}}}`;
      }
    }
    const bodyBindings: Record<string, string> = {};
    for (const field of bodyFieldNames(op)) {
      const producer = findProducer(stepRecords, index, resourceOfField(field), semanticTypeOfField(field, ''));
      if (producer !== null) {
        bodyBindings[field] = `{{steps.${producer.stepId}.outputs.${producer.output}}}`;
        continue;
      }
      const key = safeInputKey(field);
      declareInput(key);
      bodyBindings[field] = `{{input.${key}}}`;
    }
    const safety = op.method === 'GET' || op.method === 'HEAD' ? 'read' : 'write';
    return {
      stepId: record.stepId,
      operationId: op.operationId,
      method: op.method,
      path: op.pathTemplate,
      safety,
      inputs: { path: pathBindings, query: queryBindings, body: bodyBindings },
      extract: { outputs: { id: responseIdPath(op) } },
      successCriteria: [{ condition: 'status-in', status: successStatuses(op.method) }],
      onSuccess: index === stepRecords.length - 1
        ? [{ name: 'complete', type: 'end' }]
        : [{ name: 'next', type: 'goto', stepId: stepRecords[index + 1]!.stepId }],
      onFailure: safety === 'read'
        ? [{ name: 'retry', type: 'retry', maxAttempts: 2 }, { name: 'stop', type: 'end', reason: 'step-failed' }]
        : [{ name: 'stop', type: 'end', reason: 'step-failed' }],
    };
  });

  const skill: ComposedSkillDocument = {
    schema: API_SKILL_SCHEMA,
    name: name ?? stepRecords.map((record) => record.stepId).join('-'),
    version: version ?? '0.1.0',
    task,
    environmentParameter: API_SKILL_ENVIRONMENT_PARAMETER,
    inputs: { ...declaredInputs, ...(providedInputs ?? {}) },
    steps,
  };
  validateSkill(skill, catalog);
  return deepFreeze(skill);
}
