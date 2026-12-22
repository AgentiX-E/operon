// Release disclosure with per-item inline comments for API skills.
//
// A release change set is disclosed as six closed items (`access-mapping`,
// `network-prod`, `network-eval`, `tool-effects`, `skill-steps`,
// `evaluation`). Every item is deterministic content with its own line count,
// a 1-based anchor range, `commentable: true` and a content digest; the
// disclosure digest covers the six item digests. Annotations are validated
// against the disclosed content before an answer is committed, so an unknown
// item, a bad anchor, a quote that is not present or an empty body is refused
// with `E_DISCLOSURE_*` and leaves the task open. A release task is bound to a
// recorded access-mapping answer and a disclosure digest; a bare release task
// is refused with `E_ACCESS_MAPPING_REQUIRED` / `E_DISCLOSURE_MISSING`.

import {
  ACCESS_DISCLOSURE_ERRORS, ACCESS_DISCLOSURE_KINDS, ACCESS_ERRORS, ACCESS_ITEM_KINDS,
} from '@agentix-e/operon-specs';
import { hash } from '../hash.js';
import { ApiSkillError, deepFreeze, inputError, isObject } from './internal.js';
import { ACCESS_MAPPING_EFFECTS } from './access-mapping.js';
import { networkFootprint, verifyChangeSetDigest } from './release.js';
import type {
  AccessDisclosure, DisclosureAnnotation, DisclosureItem, DisclosureKind, HitlTask, MappingEntry,
} from '../types.js';

export const ACCESS_DISCLOSURE_SCHEMA = 'operon.access-disclosure/1';
export const ACCESS_RELEASE_PURPOSE = 'access-release';

interface NormalizedAccessMapping extends Record<string, unknown> {
  mappingDigest: string;
  entries: MappingEntry[];
  taskId: string | null;
  answerId: string | null;
  by: string | null;
}

interface DisclosureSkillStep extends Record<string, unknown> {
  stepId: string;
  operationId: string;
  method: string;
  path: string;
}

interface DisclosureSkill extends Record<string, unknown> {
  name?: unknown;
  version?: unknown;
  steps: DisclosureSkillStep[];
}

interface DisclosureDigestItem {
  readonly itemId: unknown;
  readonly kind: unknown;
  readonly digest: unknown;
}

interface AnnotationAccepted {
  ok: true;
  annotation: DisclosureAnnotation;
}

interface AnnotationRejected {
  ok: false;
  code: string;
  message: string;
}

type AnnotationValidation = AnnotationAccepted | AnnotationRejected;

interface DisclosureValidationAccepted {
  ok: true;
  annotations: DisclosureAnnotation[];
}

interface DisclosureValidationRejected {
  ok: false;
  code: string;
  message: string;
}

type DisclosureValidation = DisclosureValidationAccepted | DisclosureValidationRejected;

interface HitlTaskOpener {
  open(task: Record<string, unknown>): HitlTask;
}

interface VerifiedReleaseChangeSet {
  id: string;
  manifestDigest: string;
  skill: { operations: unknown };
  evaluation: { digest: string };
}

interface AccessReleaseDecisionAccepted {
  ok: true;
  answer: { mappingDigest: string; disclosureDigest: unknown };
}

interface AccessReleaseDecisionRejected {
  ok: false;
  askCode: string;
  message: string;
}

type AccessReleaseDecision = AccessReleaseDecisionAccepted | AccessReleaseDecisionRejected;

/** Typed disclosure or release-binding failure (`E_DISCLOSURE_*` / `E_ACCESS_*`). */
export class AccessDisclosureError extends ApiSkillError {
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(code, message, details);
    this.name = 'AccessDisclosureError';
  }
}

const TITLES: Readonly<Record<DisclosureKind, string>> = Object.freeze({
  'access-mapping': 'Access mapping',
  'network-prod': 'Production network allowlist',
  'network-eval': 'Evaluation network',
  'tool-effects': 'Tool effects',
  'skill-steps': 'Skill steps',
  evaluation: 'Evaluation evidence',
});

const DISCLOSURE_KEYS: readonly string[] = Object.freeze(['digest', 'items', 'schema']);
const ITEM_KEYS: readonly string[] = Object.freeze([
  'anchor', 'commentable', 'content', 'digest', 'itemId', 'kind', 'lines', 'path', 'title',
]);
const MAPPING_FIELDS: readonly string[] = Object.freeze(['mappingDigest', 'entries', 'taskId', 'answerId', 'by']);
const ANNOTATION_FIELDS: readonly string[] = Object.freeze(['itemId', 'startLine', 'endLine', 'quote', 'body', 'suggestion']);

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isItemKind(value: unknown): value is MappingEntry['kind'] {
  return typeof value === 'string' && (ACCESS_ITEM_KINDS as readonly string[]).includes(value);
}

function isMappingEffect(value: unknown): value is MappingEntry['effect'] {
  return typeof value === 'string' && (ACCESS_MAPPING_EFFECTS as readonly string[]).includes(value);
}

function isHitlTaskOpener(value: unknown): value is HitlTaskOpener {
  return isObject(value) && typeof value.open === 'function';
}

const keyOf = (kind: string, id: string): string => `${kind}:${id}`;

function sameKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value).sort();
  return keys.length === expected.length && keys.every((key, index) => key === expected[index]);
}

function disclosureDigestOf(items: readonly DisclosureDigestItem[]): string {
  return hash({
    schema: ACCESS_DISCLOSURE_SCHEMA,
    items: items.map((item) => ({ itemId: item.itemId, kind: item.kind, digest: item.digest })),
  });
}

/** Validate and normalize a recorded mapping reference for disclosure and release binding. */
export function normalizeAccessMapping(mapping: unknown): NormalizedAccessMapping {
  if (mapping === undefined || mapping === null) {
    throw new AccessDisclosureError(ACCESS_ERRORS.MAPPING_REQUIRED,
      'a recorded access mapping answer is required');
  }
  if (!isObject(mapping) || Object.keys(mapping).some((field) => !MAPPING_FIELDS.includes(field))) {
    throw new AccessDisclosureError(ACCESS_ERRORS.MAPPING_INVALID, 'mapping must be a closed object');
  }
  const mappingDigest = mapping.mappingDigest;
  if (typeof mappingDigest !== 'string' || !/^[0-9a-f]{64}$/.test(mappingDigest)) {
    throw new AccessDisclosureError(ACCESS_ERRORS.MAPPING_INVALID, 'mapping needs a hex mappingDigest');
  }
  if (!Array.isArray(mapping.entries) || mapping.entries.length === 0) {
    throw new AccessDisclosureError(ACCESS_ERRORS.MAPPING_INVALID, 'mapping entries must be a non-empty array');
  }
  const rawEntries: unknown[] = mapping.entries;
  const seen = new Set<string>();
  const entries: MappingEntry[] = [];
  for (const entry of rawEntries) {
    if (!isObject(entry) || Object.keys(entry).some((field) => !['kind', 'id', 'effect'].includes(field))
      || !isItemKind(entry.kind) || !isText(entry.id)
      || !isMappingEffect(entry.effect)) {
      throw new AccessDisclosureError(ACCESS_ERRORS.MAPPING_INVALID,
        'mapping entry needs a valid kind, id and effect');
    }
    const key = keyOf(entry.kind, entry.id);
    if (seen.has(key)) {
      throw new AccessDisclosureError(ACCESS_ERRORS.MAPPING_INVALID, `mapping repeats ${key}`);
    }
    seen.add(key);
    entries.push({ kind: entry.kind, id: entry.id, effect: entry.effect });
  }
  entries.sort((left, right) => keyOf(left.kind, left.id).localeCompare(keyOf(right.kind, right.id)));
  const optional = (field: 'taskId' | 'answerId' | 'by'): string | null => {
    const value = mapping[field];
    return typeof value === 'string' ? value : null;
  };
  return deepFreeze({
    mappingDigest,
    entries,
    taskId: optional('taskId'),
    answerId: optional('answerId'),
    by: optional('by'),
  });
}

function toolEffectsOf(skill: DisclosureSkill, mapping: NormalizedAccessMapping): Record<string, unknown> {
  return {
    mapping: mapping.entries.map((entry) => ({
      item: keyOf(entry.kind, entry.id),
      effect: entry.effect,
    })),
    steps: skill.steps.map((step) => ({
      stepId: step.stepId,
      operationId: step.operationId,
      method: step.method,
      effect: ['GET', 'HEAD'].includes(step.method) ? 'read' : 'write',
    })),
  };
}

function skillStepsOf(skill: DisclosureSkill): Record<string, unknown> {
  return {
    name: typeof skill.name === 'string' ? skill.name : null,
    version: typeof skill.version === 'string' ? skill.version : null,
    digest: hash(skill),
    steps: skill.steps.map((step) => ({
      stepId: step.stepId, operationId: step.operationId, method: step.method, path: step.path,
    })),
  };
}

function evaluationPayload(evaluation: unknown): Record<string, unknown> {
  if (evaluation === undefined) return { evaluated: false };
  const record = evaluation as Record<string, unknown>;
  const trace = record.trace;
  return {
    evaluated: true,
    pass: record.pass === true,
    digest: record.digest ?? null,
    environment: record.environment ?? null,
    transport: record.transport ?? null,
    steps: Array.isArray(trace)
      ? (trace as Array<Record<string, unknown>>).map((entry) => ({
        stepId: entry.stepId,
        operationId: entry.operationId,
        method: entry.method,
        status: entry.status ?? null,
        via: entry.via ?? null,
      }))
      : [],
  };
}

function renderItem(kind: DisclosureKind, payload: unknown): DisclosureItem {
  const content = JSON.stringify(payload, null, 2);
  const lines = content.split('\n').length;
  return {
    itemId: kind,
    kind,
    title: TITLES[kind],
    path: `disclosures/${kind}.json`,
    content,
    lines,
    anchor: { startLine: 1, endLine: lines },
    commentable: true,
    digest: hash(content),
  };
}

/**
 * Build the six-item release disclosure for a validated API skill, catalog,
 * recorded access mapping and optional evaluation evidence. The result is
 * frozen, deterministic, and every item is commentable over lines `1..lines`.
 */
export function buildAccessDisclosure(input: unknown): AccessDisclosure {
  if (!isObject(input)) throw inputError('buildAccessDisclosure needs an options object');
  const mapping = normalizeAccessMapping(input.mapping);
  const skill = input.skill as DisclosureSkill;
  const catalog = input.catalog;
  const payloads: Record<DisclosureKind, unknown> = {
    'access-mapping': mapping,
    'network-prod': { network: networkFootprint(skill, catalog, 'prod') },
    'network-eval': { network: networkFootprint(skill, catalog, 'non-prod') },
    'tool-effects': toolEffectsOf(skill, mapping),
    'skill-steps': skillStepsOf(skill),
    evaluation: evaluationPayload(input.evaluation),
  };
  const items = ACCESS_DISCLOSURE_KINDS.map((kind) => renderItem(kind, payloads[kind]));
  return deepFreeze({
    schema: ACCESS_DISCLOSURE_SCHEMA,
    items,
    digest: disclosureDigestOf(items),
  });
}

/**
 * Structurally verify a disclosure: closed keys, six kinds in order, content
 * line counts and anchors, per-item digests and the covering digest. Throws
 * `E_API_SKILL_INPUT` on any mismatch so a tampered disclosure never reaches
 * a hub or a release binding.
 */
export function assertAccessDisclosure(disclosure: unknown): asserts disclosure is AccessDisclosure {
  const invalid: (reason: string) => never = (reason) => {
    throw inputError(`invalid access disclosure: ${reason}`);
  };
  if (!isObject(disclosure) || !sameKeys(disclosure, DISCLOSURE_KEYS)) invalid('shape');
  if (disclosure.schema !== ACCESS_DISCLOSURE_SCHEMA) invalid('schema');
  const rawItems = disclosure.items;
  if (!Array.isArray(rawItems) || rawItems.length !== ACCESS_DISCLOSURE_KINDS.length) {
    invalid('items');
  }
  const items: unknown[] = rawItems;
  for (const [index, expected] of ACCESS_DISCLOSURE_KINDS.entries()) {
    const item = items[index];
    if (!isObject(item) || !sameKeys(item, ITEM_KEYS)) invalid(`item ${index} shape`);
    if (item.itemId !== expected || item.kind !== expected) invalid(`item ${index} kind`);
    if (typeof item.title !== 'string' || item.title === '') invalid(`item ${index} title`);
    if (item.path !== `disclosures/${expected}.json`) invalid(`item ${index} path`);
    const content = item.content;
    if (typeof content !== 'string') invalid(`item ${index} content`);
    const lines = item.lines;
    if (typeof lines !== 'number' || !Number.isInteger(lines) || lines !== content.split('\n').length) {
      invalid(`item ${index} lines`);
    }
    const anchor = item.anchor;
    if (!isObject(anchor) || !sameKeys(anchor, ['endLine', 'startLine'])
      || anchor.startLine !== 1 || anchor.endLine !== lines) invalid(`item ${index} anchor`);
    if (item.commentable !== true) invalid(`item ${index} commentable`);
    if (item.digest !== hash(content)) invalid(`item ${index} digest`);
  }
  const digest = disclosure.digest;
  if (digest !== disclosureDigestOf(items as DisclosureDigestItem[])) invalid('digest');
}

function validateAnnotation(disclosure: AccessDisclosure, annotation: unknown): AnnotationValidation {
  if (!isObject(annotation)) {
    return { ok: false, code: ACCESS_DISCLOSURE_ERRORS.ITEM_UNKNOWN, message: 'annotation needs a string itemId' };
  }
  const itemId = annotation.itemId;
  if (typeof itemId !== 'string') {
    return { ok: false, code: ACCESS_DISCLOSURE_ERRORS.ITEM_UNKNOWN, message: 'annotation needs a string itemId' };
  }
  if (Object.keys(annotation).some((field) => !ANNOTATION_FIELDS.includes(field))) {
    return { ok: false, code: ACCESS_DISCLOSURE_ERRORS.ANCHOR_INVALID, message: 'annotation has unknown fields' };
  }
  const item = disclosure.items.find((candidate) => candidate.itemId === itemId);
  if (item === undefined) {
    return {
      ok: false,
      code: ACCESS_DISCLOSURE_ERRORS.ITEM_UNKNOWN,
      message: `unknown disclosure item ${itemId}`,
    };
  }
  const commentable: unknown = item.commentable;
  if (commentable !== true) {
    return {
      ok: false,
      code: ACCESS_DISCLOSURE_ERRORS.ANCHOR_INVALID,
      message: `disclosure item ${item.itemId} is not commentable`,
    };
  }
  const { startLine, endLine } = annotation;
  if (typeof startLine !== 'number' || typeof endLine !== 'number'
    || !Number.isInteger(startLine) || !Number.isInteger(endLine)
    || startLine < 1 || endLine < startLine || endLine > item.lines) {
    return {
      ok: false,
      code: ACCESS_DISCLOSURE_ERRORS.ANCHOR_INVALID,
      message: `annotation range must be inside 1..${item.lines}`,
    };
  }
  const { quote, body, suggestion } = annotation;
  if (typeof quote !== 'string' || quote === '' || !item.content.includes(quote)) {
    return {
      ok: false,
      code: ACCESS_DISCLOSURE_ERRORS.QUOTE_MISSING,
      message: 'annotation quote must occur in the disclosed content',
    };
  }
  if (!isText(body)) {
    return { ok: false, code: ACCESS_DISCLOSURE_ERRORS.BODY_EMPTY, message: 'annotation body must be a non-empty string' };
  }
  if (suggestion !== undefined && typeof suggestion !== 'string') {
    return { ok: false, code: ACCESS_DISCLOSURE_ERRORS.ANCHOR_INVALID, message: 'annotation suggestion must be a string' };
  }
  return {
    ok: true,
    annotation: deepFreeze({
      itemId: item.itemId, startLine, endLine, quote, body: body.trim(),
      suggestion: suggestion === undefined ? null : suggestion,
    }),
  };
}

/**
 * Validate a list of inline comments against a disclosure. Returns
 * `{ ok: true, annotations }` with normalized comments or
 * `{ ok: false, code, message }` with the first `E_DISCLOSURE_*` failure.
 */
export function validateDisclosureAnnotations(disclosure: unknown, annotations: unknown): DisclosureValidation {
  if (!Array.isArray(annotations)) {
    return { ok: false, code: ACCESS_DISCLOSURE_ERRORS.ANCHOR_INVALID, message: 'annotations must be an array' };
  }
  const declared = disclosure as AccessDisclosure;
  const list: unknown[] = annotations;
  const normalized: DisclosureAnnotation[] = [];
  for (const annotation of list) {
    const validated = validateAnnotation(declared, annotation);
    if (validated.ok !== true) return validated;
    normalized.push(validated.annotation);
  }
  return { ok: true, annotations: deepFreeze(normalized) };
}

/**
 * Open a release task bound to a recorded access mapping and a disclosure.
 * The task's `subjectDigest` is the change-set manifest digest, the binding
 * pins both digests, and `prompt.disclosure` is the only disclosure source.
 */
export function requestAccessReleaseTask(hub: unknown, input: unknown): HitlTask {
  if (!isHitlTaskOpener(hub)) {
    throw inputError('requestAccessReleaseTask needs a HITL hub');
  }
  if (!isObject(input)) throw inputError('requestAccessReleaseTask needs an input object');
  const { changeSet, mapping, disclosure } = input;
  if (!verifyChangeSetDigest(changeSet)) throw inputError('release change set digest does not verify');
  assertAccessDisclosure(disclosure);
  const normalized = normalizeAccessMapping(mapping);
  const verified = changeSet as VerifiedReleaseChangeSet;
  return hub.open({
    kind: 'release',
    subjectDigest: verified.manifestDigest,
    title: ACCESS_RELEASE_PURPOSE,
    prompt: {
      changeSetId: verified.id,
      operations: verified.skill.operations,
      mapping: normalized,
      disclosure,
    },
    binding: {
      purpose: ACCESS_RELEASE_PURPOSE,
      changeSetId: verified.id,
      mappingDigest: normalized.mappingDigest,
      disclosureDigest: disclosure.digest,
      evaluationDigest: verified.evaluation.digest,
    },
  });
}

/**
 * Hub `onDecision` hook for access-bound release tasks: refusing an approval
 * without a recorded mapping, without an attached disclosure, or with a
 * disclosure whose digest differs from the binding. Non-release tasks and
 * rejections pass through untouched.
 */
export function accessReleaseValidator(): (task: unknown, input: unknown) => AccessReleaseDecision | null {
  return function onDecision(task: unknown, input: unknown): AccessReleaseDecision | null {
    const taskRecord = task as Record<string, unknown>;
    const inputRecord = input as Record<string, unknown>;
    if (taskRecord.kind !== 'release' || inputRecord.verdict !== 'approve') return null;
    const binding = taskRecord.binding as Record<string, unknown>;
    const mappingDigest = binding.mappingDigest;
    if (!isText(mappingDigest)) {
      return {
        ok: false,
        askCode: ACCESS_ERRORS.MAPPING_REQUIRED,
        message: 'release requires a recorded access mapping answer',
      };
    }
    const prompt = taskRecord.prompt as Record<string, unknown>;
    if (prompt.disclosure === undefined) {
      return {
        ok: false,
        askCode: ACCESS_DISCLOSURE_ERRORS.MISSING,
        message: 'release requires attached disclosure items',
      };
    }
    const disclosureDigest = (prompt.disclosure as { digest?: unknown }).digest;
    if (binding.disclosureDigest !== disclosureDigest) {
      return {
        ok: false,
        askCode: ACCESS_DISCLOSURE_ERRORS.MISSING,
        message: 'release disclosure digest does not match the binding',
      };
    }
    return {
      ok: true,
      answer: { mappingDigest, disclosureDigest: binding.disclosureDigest },
    };
  };
}
