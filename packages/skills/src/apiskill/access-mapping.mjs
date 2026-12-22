// HITL access-mapping intake over the shared HITL hub.
//
// Both skill workflows (Resource2Skill and SkillOpt) open an `authorization`
// task whose binding names the purpose `access-mapping`, the workflow kind and
// the opaque catalog. Only an injected host permission-manager port may
// approve a mapping; the mapping payload is closed, every named item must
// exist in the catalog and every bound item must be covered. Refusals carry an
// access error code, leave the task open, and grant nothing.

import { ACCESS_ERRORS, ACCESS_ITEM_KINDS, ACCESS_WORKFLOW_KINDS } from '@agentix-e/operon-specs';
import { hash } from '../hash.mjs';
import { deepFreeze, inputError, isObject } from './internal.mjs';

export const ACCESS_MAPPING_SCHEMA = 'operon.access-mapping/1';
export const ACCESS_MAPPING_PURPOSE = 'access-mapping';
export const ACCESS_MAPPING_TASK_KIND = 'authorization';
export const ACCESS_MAPPING_EFFECTS = Object.freeze(['permit', 'deny']);

const REQUEST_FIELDS = Object.freeze([
  'workflowKind', 'catalog', 'subjectDigest', 'coverage', 'title', 'requestedBy', 'expiresAt', 'revision',
]);
const ENTRY_FIELDS = Object.freeze(['kind', 'id', 'effect']);
const MAPPING_FIELDS = Object.freeze(['schema', 'entries']);

const isText = (value) => typeof value === 'string' && value.trim() !== '';
const keyOf = (kind, id) => `${kind}:${id}`;
const sortedKeys = (list) => [...new Set(list)].sort((a, b) => a.localeCompare(b));

function normalizeCatalog(catalog) {
  if (!Array.isArray(catalog) || catalog.length === 0) throw inputError('catalog must be a non-empty array');
  const seen = new Set();
  const items = [];
  for (const [index, entry] of catalog.entries()) {
    if (!isObject(entry) || Object.keys(entry).some((field) => field !== 'kind' && field !== 'id')) {
      throw inputError(`catalog[${index}] must be an object with kind and id`);
    }
    if (!ACCESS_ITEM_KINDS.includes(entry.kind) || !isText(entry.id)) {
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
export function requestMappingTask(hub, input) {
  if (!isObject(hub) || typeof hub.open !== 'function') throw inputError('requestMappingTask needs a HITL hub');
  if (!isObject(input) || Object.keys(input).some((field) => !REQUEST_FIELDS.includes(field))) {
    throw inputError('requestMappingTask input must be an object with known fields');
  }
  if (!ACCESS_WORKFLOW_KINDS.includes(input.workflowKind)) {
    throw inputError(`workflowKind must be one of ${ACCESS_WORKFLOW_KINDS.join('/')}`);
  }
  if (!isText(input.subjectDigest)) throw inputError('subjectDigest must be a non-empty string');
  const catalog = normalizeCatalog(input.catalog);
  const keys = catalog.map((item) => keyOf(item.kind, item.id));
  const coverage = input.coverage === undefined ? keys : input.coverage;
  if (!Array.isArray(coverage) || coverage.length === 0
    || coverage.some((key) => typeof key !== 'string' || !keys.includes(key))) {
    throw inputError('coverage must name catalog items');
  }
  const sortedCoverage = sortedKeys(coverage);
  const binding = deepFreeze({
    purpose: ACCESS_MAPPING_PURPOSE,
    schema: ACCESS_MAPPING_SCHEMA,
    workflowKind: input.workflowKind,
    catalog,
    coverage: sortedCoverage,
    catalogDigest: hash({ schema: ACCESS_MAPPING_SCHEMA, workflowKind: input.workflowKind, catalog }),
  });
  const task = {
    kind: ACCESS_MAPPING_TASK_KIND,
    subjectDigest: input.subjectDigest,
    title: input.title === undefined ? `${ACCESS_MAPPING_PURPOSE}:${input.workflowKind}` : input.title,
    prompt: deepFreeze({
      purpose: ACCESS_MAPPING_PURPOSE, workflowKind: input.workflowKind, catalog, coverage: sortedCoverage,
    }),
    binding,
  };
  for (const field of ['requestedBy', 'expiresAt', 'revision']) {
    if (input[field] !== undefined) task[field] = input[field];
  }
  return hub.open(task);
}

function normalizeMapping(mapping) {
  if (!isObject(mapping) || Object.keys(mapping).some((field) => !MAPPING_FIELDS.includes(field))) {
    return { error: { code: ACCESS_ERRORS.MAPPING_INVALID, message: 'mapping must be a closed object' } };
  }
  if (mapping.schema !== ACCESS_MAPPING_SCHEMA) {
    return { error: { code: ACCESS_ERRORS.MAPPING_INVALID, message: `mapping schema must be ${ACCESS_MAPPING_SCHEMA}` } };
  }
  if (!Array.isArray(mapping.entries) || mapping.entries.length === 0) {
    return { error: { code: ACCESS_ERRORS.MAPPING_INVALID, message: 'mapping entries must be a non-empty array' } };
  }
  const seen = new Set();
  const entries = [];
  for (const [index, entry] of mapping.entries.entries()) {
    if (!isObject(entry) || Object.keys(entry).some((field) => !ENTRY_FIELDS.includes(field))) {
      return { error: { code: ACCESS_ERRORS.MAPPING_INVALID, message: `mapping.entries[${index}] must be a closed object` } };
    }
    if (!ACCESS_ITEM_KINDS.includes(entry.kind) || !isText(entry.id)
      || !ACCESS_MAPPING_EFFECTS.includes(entry.effect)) {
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
export function mappingAnswerValidator({ isPermissionManager } = {}) {
  if (typeof isPermissionManager !== 'function') {
    throw inputError('mappingAnswerValidator needs an isPermissionManager port');
  }
  return function onDecision(task, input) {
    if (task.kind !== ACCESS_MAPPING_TASK_KIND || task.binding?.purpose !== ACCESS_MAPPING_PURPOSE) return null;
    if (input.verdict === 'reject') return null;
    if (!isPermissionManager(input.by)) {
      return {
        ok: false,
        askCode: ACCESS_ERRORS.MAPPING_NOT_AUTHORIZED,
        message: `actor ${String(input.by)} is not a permission manager`,
      };
    }
    const normalized = normalizeMapping(input.mapping);
    if (normalized.error !== undefined) {
      return { ok: false, askCode: normalized.error.code, message: normalized.error.message };
    }
    const catalogKeys = new Set(task.binding.catalog.map((item) => keyOf(item.kind, item.id)));
    const declared = new Set();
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
    const uncovered = task.binding.coverage.filter((key) => !declared.has(key));
    if (uncovered.length > 0) {
      return {
        ok: false,
        askCode: ACCESS_ERRORS.MAPPING_INVALID,
        message: `mapping does not cover ${uncovered.join(', ')}`,
        details: { uncovered },
      };
    }
    const mappingDigest = hash({
      schema: ACCESS_MAPPING_SCHEMA,
      workflowKind: task.binding.workflowKind,
      catalogDigest: task.binding.catalogDigest,
      entries: normalized.entries,
    });
    return { ok: true, answer: { mappingDigest, mapping: normalized.entries } };
  };
}

/**
 * Submit an answer to a mapping task through the hub and surface the access
 * error code at top level. A refusal leaves the task open and grants nothing.
 */
export function submitMappingAnswer(hub, taskId, input) {
  if (!isObject(hub) || typeof hub.answer !== 'function') throw inputError('submitMappingAnswer needs a HITL hub');
  const outcome = hub.answer(taskId, input);
  if (outcome.ok || outcome.details?.askCode === undefined) return outcome;
  return Object.freeze({
    ok: false, code: outcome.details.askCode, message: outcome.message, details: outcome.details,
  });
}
