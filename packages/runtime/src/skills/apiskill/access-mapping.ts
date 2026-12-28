// HITL access-mapping intake over the shared HITL hub.
//
// Both skill workflows (Resource2Skill and SkillOpt) open an `authorization`
// task whose binding names the purpose `access-mapping`, the workflow kind and
// the opaque catalog. Only an injected host permission-manager port may
// approve a mapping; the mapping payload is closed, every named item must
// exist in the catalog and every bound item must be covered. Refusals carry an
// access error code, leave the task open, and grant nothing.

import { ACCESS_ERRORS, ACCESS_ITEM_KINDS, ACCESS_WORKFLOW_KINDS } from '@agentix-e/operon-specs';
import { hash } from '../hash.js';
import { deepFreeze, inputError, isObject } from './internal.js';
import type { HitlTask, MappingCatalogItem, MappingEntry } from '../types.js';

export const ACCESS_MAPPING_SCHEMA = 'operon.access-mapping/1';
export const ACCESS_MAPPING_PURPOSE = 'access-mapping';
export const ACCESS_MAPPING_TASK_KIND = 'authorization';
export const ACCESS_MAPPING_EFFECTS = Object.freeze(['permit', 'deny'] as const);

const REQUEST_FIELDS: readonly string[] = Object.freeze([
  'workflowKind', 'catalog', 'subjectDigest', 'coverage', 'title', 'requestedBy', 'expiresAt', 'revision',
]);
const ENTRY_FIELDS: readonly string[] = Object.freeze(['kind', 'id', 'effect']);
const MAPPING_FIELDS: readonly string[] = Object.freeze(['schema', 'entries']);

type WorkflowKind = (typeof ACCESS_WORKFLOW_KINDS)[number];

interface NormalizeMappingResultEntries {
  entries: MappingEntry[];
}

interface NormalizeMappingResultError {
  error: { code: string; message: string };
}

type NormalizeMappingResult = NormalizeMappingResultEntries | NormalizeMappingResultError;

interface MappingDecisionRefusal {
  ok: false;
  askCode: string;
  message: string;
  details?: Record<string, unknown>;
}

interface MappingDecisionApproval {
  ok: true;
  answer: { mappingDigest: string; mapping: MappingEntry[] };
}

type MappingDecisionOutcome = MappingDecisionRefusal | MappingDecisionApproval;

interface HitlTaskOpener {
  open(task: Record<string, unknown>): HitlTask;
}

interface MappingValidatorOptions {
  isPermissionManager: (actorId: unknown) => boolean;
}

interface HitlAnswerHub {
  answer(taskId: unknown, input: unknown): Record<string, unknown>;
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isItemKind(value: unknown): value is MappingCatalogItem['kind'] {
  return typeof value === 'string' && (ACCESS_ITEM_KINDS as readonly string[]).includes(value);
}

function isWorkflowKind(value: unknown): value is WorkflowKind {
  return typeof value === 'string' && (ACCESS_WORKFLOW_KINDS as readonly string[]).includes(value);
}

function isMappingEffect(value: unknown): value is MappingEntry['effect'] {
  return typeof value === 'string' && (ACCESS_MAPPING_EFFECTS as readonly string[]).includes(value);
}

function isHitlTaskOpener(value: unknown): value is HitlTaskOpener {
  return isObject(value) && typeof value.open === 'function';
}

function isMappingValidatorOptions(value: unknown): value is MappingValidatorOptions {
  return isObject(value) && typeof value.isPermissionManager === 'function';
}

function isHitlAnswerHub(value: unknown): value is HitlAnswerHub {
  return isObject(value) && typeof value.answer === 'function';
}

const keyOf = (kind: string, id: string): string => `${kind}:${id}`;
const sortedKeys = (list: readonly string[]): string[] => [...new Set(list)].sort((a, b) => a.localeCompare(b));

function normalizeCatalog(catalog: unknown): readonly MappingCatalogItem[] {
  if (!Array.isArray(catalog) || catalog.length === 0) throw inputError('catalog must be a non-empty array');
  const entries: unknown[] = catalog;
  const seen = new Set<string>();
  const items: MappingCatalogItem[] = [];
  for (const [index, entry] of entries.entries()) {
    if (!isObject(entry) || Object.keys(entry).some((field) => field !== 'kind' && field !== 'id')) {
      throw inputError(`catalog[${index}] must be an object with kind and id`);
    }
    if (!isItemKind(entry.kind) || !isText(entry.id)) {
      throw inputError(`catalog[${index}] needs a valid kind and id`);
    }
    const key = keyOf(entry.kind, entry.id);
    if (seen.has(key)) throw inputError(`duplicate catalog item ${key}`);
    seen.add(key);
    items.push(Object.freeze({ kind: entry.kind, id: entry.id }));
  }
  return Object.freeze(items.sort((a, b) => keyOf(a.kind, a.id).localeCompare(keyOf(b.kind, b.id))));
}

/**
 * Open the access-mapping authorization task for one workflow. The task is
 * deduplicated by `(kind, subjectDigest)` inside the hub, carries the sorted
 * catalog and coverage keys, and binds a catalog digest to the task revision.
 */
export function requestMappingTask(hub: unknown, input: unknown): HitlTask {
  if (!isHitlTaskOpener(hub)) throw inputError('requestMappingTask needs a HITL hub');
  if (!isObject(input) || Object.keys(input).some((field) => !REQUEST_FIELDS.includes(field))) {
    throw inputError('requestMappingTask input must be an object with known fields');
  }
  const workflowKind = input.workflowKind;
  if (!isWorkflowKind(workflowKind)) {
    throw inputError(`workflowKind must be one of ${ACCESS_WORKFLOW_KINDS.join('/')}`);
  }
  const subjectDigest = input.subjectDigest;
  if (!isText(subjectDigest)) throw inputError('subjectDigest must be a non-empty string');
  const catalog = normalizeCatalog(input.catalog);
  const keys = catalog.map((item) => keyOf(item.kind, item.id));
  const coverage = input.coverage === undefined ? keys : input.coverage;
  if (!Array.isArray(coverage) || coverage.length === 0
    || coverage.some((key) => typeof key !== 'string' || !keys.includes(key))) {
    throw inputError('coverage must name catalog items');
  }
  const sortedCoverage = sortedKeys(coverage as string[]);
  const binding = deepFreeze({
    purpose: ACCESS_MAPPING_PURPOSE,
    schema: ACCESS_MAPPING_SCHEMA,
    workflowKind,
    catalog,
    coverage: sortedCoverage,
    catalogDigest: hash({ schema: ACCESS_MAPPING_SCHEMA, workflowKind, catalog }),
  });
  const task: Record<string, unknown> = {
    kind: ACCESS_MAPPING_TASK_KIND,
    subjectDigest,
    title: input.title === undefined ? `${ACCESS_MAPPING_PURPOSE}:${workflowKind}` : input.title,
    prompt: deepFreeze({
      purpose: ACCESS_MAPPING_PURPOSE, workflowKind, catalog, coverage: sortedCoverage,
    }),
    binding,
  };
  for (const field of ['requestedBy', 'expiresAt', 'revision']) {
    if (input[field] !== undefined) task[field] = input[field];
  }
  return hub.open(task);
}

function normalizeMapping(mapping: unknown): NormalizeMappingResult {
  if (!isObject(mapping) || Object.keys(mapping).some((field) => !MAPPING_FIELDS.includes(field))) {
    return { error: { code: ACCESS_ERRORS.MAPPING_INVALID, message: 'mapping must be a closed object' } };
  }
  if (mapping.schema !== ACCESS_MAPPING_SCHEMA) {
    return { error: { code: ACCESS_ERRORS.MAPPING_INVALID, message: `mapping schema must be ${ACCESS_MAPPING_SCHEMA}` } };
  }
  if (!Array.isArray(mapping.entries) || mapping.entries.length === 0) {
    return { error: { code: ACCESS_ERRORS.MAPPING_INVALID, message: 'mapping entries must be a non-empty array' } };
  }
  const rawEntries: unknown[] = mapping.entries;
  const seen = new Set<string>();
  const entries: MappingEntry[] = [];
  for (const [index, entry] of rawEntries.entries()) {
    if (!isObject(entry) || Object.keys(entry).some((field) => !ENTRY_FIELDS.includes(field))) {
      return { error: { code: ACCESS_ERRORS.MAPPING_INVALID, message: `mapping.entries[${index}] must be a closed object` } };
    }
    if (!isItemKind(entry.kind) || !isText(entry.id) || !isMappingEffect(entry.effect)) {
      return { error: { code: ACCESS_ERRORS.MAPPING_INVALID, message: `mapping.entries[${index}] needs a valid kind, id and effect` } };
    }
    const key = keyOf(entry.kind, entry.id);
    if (seen.has(key)) {
      return { error: { code: ACCESS_ERRORS.MAPPING_INVALID, message: `mapping repeats ${key}` } };
    }
    seen.add(key);
    entries.push({ kind: entry.kind, id: entry.id, effect: entry.effect });
  }
  entries.sort((a, b) => keyOf(a.kind, a.id).localeCompare(keyOf(b.kind, b.id)));
  return { entries };
}

/**
 * Build the hub `onDecision` hook that validates access-mapping answers.
 * `isPermissionManager(actorId)` is the host permission-manager port; it is
 * required and never defaults to allow. Non-mapping authorization tasks pass
 * through untouched, and a rejection needs no mapping payload.
 */
export function mappingAnswerValidator(
  options: unknown = {},
): (task: unknown, input: unknown) => MappingDecisionOutcome | null {
  if (!isMappingValidatorOptions(options)) {
    throw inputError('mappingAnswerValidator needs an isPermissionManager port');
  }
  const isPermissionManager = options.isPermissionManager;
  return function onDecision(task: unknown, input: unknown): MappingDecisionOutcome | null {
    const taskRecord = task as Record<string, unknown>;
    const inputRecord = input as Record<string, unknown>;
    const binding = taskRecord.binding;
    if (taskRecord.kind !== ACCESS_MAPPING_TASK_KIND
      || (isObject(binding) ? binding.purpose : undefined) !== ACCESS_MAPPING_PURPOSE) return null;
    if (inputRecord.verdict === 'reject') return null;
    if (!isPermissionManager(inputRecord.by)) {
      return {
        ok: false,
        askCode: ACCESS_ERRORS.MAPPING_NOT_AUTHORIZED,
        message: `actor ${String(inputRecord.by)} is not a permission manager`,
      };
    }
    const normalized = normalizeMapping(inputRecord.mapping);
    if ('error' in normalized) {
      return { ok: false, askCode: normalized.error.code, message: normalized.error.message };
    }
    const catalogKeys = new Set(((taskRecord.binding as Record<string, unknown>).catalog as MappingCatalogItem[])
      .map((item) => keyOf(item.kind, item.id)));
    const declared = new Set<string>();
    for (const entry of normalized.entries) {
      const key = keyOf(entry.kind, entry.id);
      if (!catalogKeys.has(key)) {
        return {
          ok: false,
          askCode: ACCESS_ERRORS.MAPPING_UNKNOWN_ITEM,
          message: `mapping names unknown item ${key}`,
          details: { item: key },
        };
      }
      declared.add(key);
    }
    const uncovered = ((taskRecord.binding as Record<string, unknown>).coverage as string[])
      .filter((key) => !declared.has(key));
    if (uncovered.length > 0) {
      return {
        ok: false,
        askCode: ACCESS_ERRORS.MAPPING_INVALID,
        message: `mapping does not cover ${uncovered.join(', ')}`,
        details: { uncovered },
      };
    }
    const bindingRecord = taskRecord.binding as Record<string, unknown>;
    const mappingDigest = hash({
      schema: ACCESS_MAPPING_SCHEMA,
      workflowKind: bindingRecord.workflowKind,
      catalogDigest: bindingRecord.catalogDigest,
      entries: normalized.entries,
    });
    return { ok: true, answer: { mappingDigest, mapping: normalized.entries } };
  };
}

/**
 * Submit an answer to a mapping task through the hub and surface the access
 * error code at top level. A refusal leaves the task open and grants nothing.
 */
export function submitMappingAnswer(hub: unknown, taskId: unknown, input: unknown): Record<string, unknown> {
  if (!isHitlAnswerHub(hub)) throw inputError('submitMappingAnswer needs a HITL hub');
  const outcome = hub.answer(taskId, input);
  if (outcome.ok) return outcome;
  const details = outcome.details;
  if (!isObject(details) || details.askCode === undefined) return outcome;
  return Object.freeze({
    ok: false, code: details.askCode, message: outcome.message, details,
  });
}
