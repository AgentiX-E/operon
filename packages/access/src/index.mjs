// @agentix-e/operon-access -- pure host adapter for access-controlled tools,
// skills and resources.
//
// The generic identity and policy contract belongs to @agentix-e/db-node/auth
// on the host side. This package owns only the Operon-domain adapter: it
// validates the host-supplied catalog and mapping revision, asks an injected
// decision port about each opaque catalog item, produces a deterministic
// visibility projection and a prompt that never names an excluded item, gates
// requirements before any workflow is generated, and records denials in a
// closed, hash-chained ledger.
//
// The package is pure: no I/O, no clock, no randomness. Digests cover
// canonical JSON so equal inputs always produce equal projections.

import { createHash } from 'node:crypto';
import {
  ACCESS_ITEM_KINDS,
  ACCESS_DENIAL_FIELDS,
  ACCESS_DENIAL_SCHEMA,
  ACCESS_DENIAL_STAGES,
  ACCESS_ERRORS,
} from '@agentix-e/operon-specs';

export { ACCESS_ITEM_KINDS, ACCESS_DENIAL_FIELDS, ACCESS_DENIAL_SCHEMA, ACCESS_DENIAL_STAGES };

export class AccessError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'AccessError';
    this.code = code;
    this.details = details;
  }
}

const fail = (code, message, details) => { throw new AccessError(code, message, details); };
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value) => typeof value === 'string' && value.length > 0;

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

/** SHA-256 digest over canonical JSON, prefixed with its algorithm. */
export function digestOf(value) {
  return `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
}

function cloneJson(value) {
  return JSON.parse(canonical(value));
}

function assertKeys(object, allowed, what, code) {
  if (!isPlainObject(object)) fail(code, `${what} must be an object`);
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) fail(code, `${what} carries unknown field ${key}`, { field: key });
  }
}

function requireKeys(object, fields, what, code) {
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(object, field)) {
      fail(code, `${what} is missing field ${field}`, { field });
    }
  }
}

function assertStringArray(value, what, { code }) {
  if (!Array.isArray(value) || value.some((item) => !nonEmpty(item))) {
    fail(code, `${what} must be an array of non-empty strings`);
  }
  return Object.freeze([...new Set(value)].sort());
}

function normalizeSubject(subject) {
  assertKeys(subject, ['type', 'id', 'roles', 'attributes', 'tenant'], 'subject', ACCESS_ERRORS.INVALID);
  if (!nonEmpty(subject.type) || !nonEmpty(subject.id)) {
    fail(ACCESS_ERRORS.INVALID, 'subject needs a non-empty type and id');
  }
  const roles = subject.roles === undefined
    ? Object.freeze([])
    : assertStringArray(subject.roles, 'subject.roles', { code: ACCESS_ERRORS.INVALID });
  if (subject.attributes !== undefined && !isPlainObject(subject.attributes)) {
    fail(ACCESS_ERRORS.INVALID, 'subject.attributes must be an object');
  }
  const attributes = Object.freeze(cloneJson(subject.attributes ?? {}));
  const out = { type: subject.type, id: subject.id, roles, attributes };
  if (subject.tenant !== undefined) {
    if (!nonEmpty(subject.tenant)) fail(ACCESS_ERRORS.INVALID, 'subject.tenant must be a non-empty string');
    out.tenant = subject.tenant;
  }
  return Object.freeze(out);
}

function normalizeCatalog(catalog) {
  if (!Array.isArray(catalog)) fail(ACCESS_ERRORS.INVALID, 'catalog must be an array');
  const seen = new Set();
  const items = catalog.map((item, index) => {
    const at = `catalog[${index}]`;
    assertKeys(item, ['id', 'kind', 'description', 'effects'], at, ACCESS_ERRORS.INVALID);
    if (!nonEmpty(item.id)) fail(ACCESS_ERRORS.INVALID, `${at} needs a non-empty id`);
    if (!ACCESS_ITEM_KINDS.includes(item.kind)) {
      fail(ACCESS_ERRORS.INVALID, `${at}.kind is one of ${ACCESS_ITEM_KINDS.join('/')}`, { kind: item.kind });
    }
    const key = `${item.kind}:${item.id}`;
    if (seen.has(key)) fail(ACCESS_ERRORS.INVALID, `duplicate catalog item ${key}`, { item: key });
    seen.add(key);
    const out = { id: item.id, kind: item.kind };
    if (item.description !== undefined) {
      if (typeof item.description !== 'string') fail(ACCESS_ERRORS.INVALID, `${at}.description must be a string`);
      out.description = item.description;
    }
    if (item.effects !== undefined) {
      out.effects = assertStringArray(item.effects, `${at}.effects`, { code: ACCESS_ERRORS.INVALID });
    }
    return Object.freeze(out);
  }).sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
  return Object.freeze({ items: Object.freeze(items), digest: digestOf(items) });
}

function normalizeMappings(mappings) {
  const fields = ['id', 'revision', 'mappingsDigest', 'policiesDigest', 'assignmentsDigest'];
  assertKeys(mappings, fields, 'mappings', ACCESS_ERRORS.MAPPING_INVALID);
  requireKeys(mappings, fields, 'mappings', ACCESS_ERRORS.MAPPING_INVALID);
  if (!nonEmpty(mappings.id)) fail(ACCESS_ERRORS.MAPPING_INVALID, 'mappings.id must be a non-empty string');
  if (!Number.isInteger(mappings.revision) || mappings.revision < 1) {
    fail(ACCESS_ERRORS.MAPPING_INVALID, 'mappings.revision must be a positive integer');
  }
  for (const field of ['mappingsDigest', 'policiesDigest', 'assignmentsDigest']) {
    if (!nonEmpty(mappings[field])) fail(ACCESS_ERRORS.MAPPING_INVALID, `mappings.${field} must be a non-empty string`);
  }
  return Object.freeze({
    id: mappings.id,
    revision: mappings.revision,
    mappingsDigest: mappings.mappingsDigest,
    policiesDigest: mappings.policiesDigest,
    assignmentsDigest: mappings.assignmentsDigest,
  });
}

function normalizeContext(context) {
  if (context === undefined) return Object.freeze({});
  if (!isPlainObject(context)) fail(ACCESS_ERRORS.INVALID, 'context must be an object');
  return Object.freeze(cloneJson(context));
}

function normalizeVerdict(raw, itemKey) {
  let effect;
  let policyIds;
  if (typeof raw === 'string') {
    effect = raw;
    policyIds = [];
  } else {
    assertKeys(raw, ['effect', 'policyId', 'policyIds'], `decision for ${itemKey}`, ACCESS_ERRORS.MAPPING_INVALID);
    requireKeys(raw, ['effect'], `decision for ${itemKey}`, ACCESS_ERRORS.MAPPING_INVALID);
    effect = raw.effect;
    const collected = [];
    if (raw.policyId !== undefined) {
      if (!nonEmpty(raw.policyId)) fail(ACCESS_ERRORS.MAPPING_INVALID, 'decision.policyId must be a non-empty string');
      collected.push(raw.policyId);
    }
    if (raw.policyIds !== undefined) {
      collected.push(...assertStringArray(raw.policyIds, 'decision.policyIds', { code: ACCESS_ERRORS.MAPPING_INVALID }));
    }
    policyIds = [...new Set(collected)].sort();
  }
  if (!['permit', 'deny', 'indeterminate'].includes(effect)) {
    fail(ACCESS_ERRORS.MAPPING_INVALID, `decision effect must be permit/deny/indeterminate, got ${String(effect)}`);
  }
  return Object.freeze({ effect, policyIds: Object.freeze(policyIds) });
}

function normalizeRequires(requires) {
  assertKeys(requires, ['tools', 'skills', 'resources'], 'requires', ACCESS_ERRORS.INVALID);
  const out = {};
  for (const key of ['tools', 'skills', 'resources']) {
    out[key] = requires[key] === undefined
      ? Object.freeze([])
      : assertStringArray(requires[key], `requires.${key}`, { code: ACCESS_ERRORS.INVALID });
  }
  return Object.freeze(out);
}

function normalizeActor(actor) {
  assertKeys(actor, ['kind', 'id', 'owner'], 'actor', ACCESS_ERRORS.INVALID);
  if (!nonEmpty(actor.kind) || !nonEmpty(actor.id)) fail(ACCESS_ERRORS.INVALID, 'actor needs a non-empty kind and id');
  if (actor.owner !== undefined && !nonEmpty(actor.owner)) {
    fail(ACCESS_ERRORS.INVALID, 'actor.owner must be a non-empty string');
  }
  const out = { kind: actor.kind, id: actor.id };
  if (actor.owner !== undefined) out.owner = actor.owner;
  return Object.freeze(out);
}

function normalizeTask(task) {
  assertKeys(task, ['id', 'kind', 'goal', 'requires'], 'task', ACCESS_ERRORS.INVALID);
  if (!nonEmpty(task.id) || !nonEmpty(task.kind)) fail(ACCESS_ERRORS.INVALID, 'task needs a non-empty id and kind');
  if (task.goal !== undefined && typeof task.goal !== 'string') {
    fail(ACCESS_ERRORS.INVALID, 'task.goal must be a string');
  }
  if (task.requires === undefined) fail(ACCESS_ERRORS.INVALID, 'task.requires is required');
  const out = { id: task.id, kind: task.kind, requires: normalizeRequires(task.requires) };
  if (task.goal !== undefined) out.goal = task.goal;
  return Object.freeze(out);
}

function normalizeMissing(missing) {
  assertKeys(missing, ['tools', 'skills', 'resources'], 'missing', ACCESS_ERRORS.INVALID);
  const out = {};
  for (const key of ['tools', 'skills', 'resources']) {
    const entries = missing[key];
    if (!Array.isArray(entries)) fail(ACCESS_ERRORS.INVALID, `missing.${key} must be an array`);
    out[key] = Object.freeze(entries.map((entry, index) => {
      const at = `missing.${key}[${index}]`;
      assertKeys(entry, ['id', 'code'], at, ACCESS_ERRORS.INVALID);
      if (!nonEmpty(entry.id) || !nonEmpty(entry.code)) fail(ACCESS_ERRORS.INVALID, `${at} needs id and code`);
      return Object.freeze({ id: entry.id, code: entry.code });
    }).sort((a, b) => a.id.localeCompare(b.id)));
  }
  return Object.freeze(out);
}

function normalizeExcluded(excluded) {
  if (!Array.isArray(excluded)) fail(ACCESS_ERRORS.INVALID, 'excluded must be an array');
  return Object.freeze(excluded.map((entry, index) => {
    const at = `excluded[${index}]`;
    assertKeys(entry, ['type', 'id', 'code', 'policyIds'], at, ACCESS_ERRORS.INVALID);
    if (!ACCESS_ITEM_KINDS.includes(entry.type)) fail(ACCESS_ERRORS.INVALID, `${at}.type is not an item kind`);
    if (!nonEmpty(entry.id) || !nonEmpty(entry.code)) fail(ACCESS_ERRORS.INVALID, `${at} needs id and code`);
    const policyIds = assertStringArray(entry.policyIds, `${at}.policyIds`, { code: ACCESS_ERRORS.INVALID });
    return Object.freeze({ type: entry.type, id: entry.id, code: entry.code, policyIds });
  }).sort((a, b) => `${a.type}:${a.id}`.localeCompare(`${b.type}:${b.id}`)));
}

function normalizeVisibleCounts(visible) {
  assertKeys(visible, ['tools', 'skills', 'resources'], 'visible', ACCESS_ERRORS.INVALID);
  const out = {};
  for (const key of ['tools', 'skills', 'resources']) {
    if (!Number.isInteger(visible[key]) || visible[key] < 0) {
      fail(ACCESS_ERRORS.INVALID, `visible.${key} must be a non-negative integer`);
    }
    out[key] = visible[key];
  }
  return Object.freeze(out);
}

function normalizeTrace(trace) {
  if (trace === null || trace === undefined) return null;
  if (!isPlainObject(trace)) fail(ACCESS_ERRORS.INVALID, 'trace must be an object or null');
  return Object.freeze(cloneJson(trace));
}

function excludedCause(view, type, id) {
  const hit = view.excluded.find((entry) => entry.type === type && entry.id === id);
  return hit ? hit.code : ACCESS_ERRORS.NOT_GRANTED;
}

/**
 * Project the visible catalog for one subject through an injected decision
 * port. The port receives `{subject, action, resource, context}` and returns
 * either an effect string or `{effect, policyId?, policyIds?}`.
 */
export function projectAccess(input) {
  assertKeys(input, ['subject', 'catalog', 'mappings', 'decide', 'context'], 'projectAccess input', ACCESS_ERRORS.INVALID);
  requireKeys(input, ['subject', 'catalog', 'mappings', 'decide'], 'projectAccess input', ACCESS_ERRORS.INVALID);
  if (typeof input.decide !== 'function') fail(ACCESS_ERRORS.INVALID, 'decide must be a function');
  const subject = normalizeSubject(input.subject);
  const catalog = normalizeCatalog(input.catalog);
  const mappings = normalizeMappings(input.mappings);
  const context = normalizeContext(input.context);
  const subjectDigest = digestOf(subject);
  const visible = { tools: [], skills: [], resources: [] };
  const visibleItems = [];
  const excluded = [];
  for (const item of catalog.items) {
    const request = Object.freeze({
      subject,
      action: `${item.kind}:${item.id}:invoke`,
      resource: Object.freeze({
        type: `operon.${item.kind}`,
        id: item.id,
        attributes: Object.freeze(item.effects === undefined ? {} : { effects: item.effects }),
      }),
      context,
    });
    const verdict = normalizeVerdict(input.decide(request), `${item.kind}:${item.id}`);
    if (verdict.effect === 'permit') {
      visible[`${item.kind}s`].push(item.id);
      visibleItems.push(item);
    } else {
      const code = verdict.effect === 'deny' && verdict.policyIds.length > 0
        ? ACCESS_ERRORS.EXPLICITLY_DENIED
        : ACCESS_ERRORS.NOT_GRANTED;
      excluded.push(Object.freeze({ type: item.kind, id: item.id, code, policyIds: verdict.policyIds }));
    }
  }
  const frozenVisible = Object.freeze({
    tools: Object.freeze(visible.tools.sort()),
    skills: Object.freeze(visible.skills.sort()),
    resources: Object.freeze(visible.resources.sort()),
  });
  const excludedFrozen = normalizeExcluded(excluded);
  const accessDigest = digestOf({
    subjectDigest,
    mappings: {
      id: mappings.id,
      revision: mappings.revision,
      mappingsDigest: mappings.mappingsDigest,
      policiesDigest: mappings.policiesDigest,
      assignmentsDigest: mappings.assignmentsDigest,
    },
    catalogDigest: catalog.digest,
    visible: frozenVisible,
    excluded: excludedFrozen,
  });
  return Object.freeze({
    subjectDigest,
    mappingsDigest: mappings.mappingsDigest,
    catalogDigest: catalog.digest,
    accessDigest,
    visible: frozenVisible,
    visibleItems: Object.freeze(visibleItems),
    excluded: excludedFrozen,
  });
}

/** Check whether an item reference is in the visible projection. */
export function selectItem(view, ref) {
  if (!isPlainObject(view)) fail(ACCESS_ERRORS.INVALID, 'selectItem needs a projection view');
  assertKeys(ref, ['kind', 'id'], 'item reference', ACCESS_ERRORS.INVALID);
  if (!ACCESS_ITEM_KINDS.includes(ref.kind) || !nonEmpty(ref.id)) {
    fail(ACCESS_ERRORS.INVALID, 'item reference needs a valid kind and a non-empty id');
  }
  const item = view.visibleItems.find((entry) => entry.kind === ref.kind && entry.id === ref.id);
  if (item) return Object.freeze({ ok: true, item });
  return Object.freeze({
    ok: false,
    code: ACCESS_ERRORS.ITEM_NOT_VISIBLE,
    cause: excludedCause(view, ref.kind, ref.id),
    kind: ref.kind,
    id: ref.id,
  });
}

/** Serialize only the visible items plus the closed refusal instruction. */
export function visiblePrompt(view, options = {}) {
  if (!isPlainObject(view)) fail(ACCESS_ERRORS.INVALID, 'visiblePrompt needs a projection view');
  assertKeys(options, ['refusalInstruction'], 'visiblePrompt options', ACCESS_ERRORS.INVALID);
  if (options.refusalInstruction !== undefined && typeof options.refusalInstruction !== 'boolean') {
    fail(ACCESS_ERRORS.INVALID, 'options.refusalInstruction must be a boolean');
  }
  const lines = ['You may only use the tools, skills and resources listed below.'];
  for (const item of view.visibleItems) {
    let line = `- ${item.kind}:${item.id}`;
    if (item.description !== undefined) line += ` — ${JSON.stringify(item.description)}`;
    if (item.effects !== undefined) line += ` effects=${item.effects.join(',')}`;
    lines.push(line);
  }
  if (options.refusalInstruction !== false) {
    lines.push('An item not listed here is not available to you; do not name it, call it, or assume it exists. '
      + 'If the listed items cannot complete the task, refuse explicitly with code '
      + `${ACCESS_ERRORS.PREPLAN_INSUFFICIENT_AUTHORITY} and name the missing capability instead of attempting a workaround.`);
  }
  return lines.join('\n');
}

/** Compare declared requirements against the visible projection. */
export function checkRequirements(view, requires) {
  if (!isPlainObject(view)) fail(ACCESS_ERRORS.INVALID, 'checkRequirements needs a projection view');
  const normalized = normalizeRequires(requires);
  const missing = { tools: [], skills: [], resources: [] };
  for (const key of ['tools', 'skills', 'resources']) {
    const type = key.slice(0, -1);
    for (const id of normalized[key]) {
      if (!view.visible[key].includes(id)) {
        missing[key].push(Object.freeze({ id, code: excludedCause(view, type, id) }));
      }
    }
  }
  const missingFrozen = Object.freeze({
    tools: Object.freeze(missing.tools),
    skills: Object.freeze(missing.skills),
    resources: Object.freeze(missing.resources),
  });
  const ok = missingFrozen.tools.length === 0 && missingFrozen.skills.length === 0 && missingFrozen.resources.length === 0;
  return Object.freeze({ ok, missing: missingFrozen });
}

/** Build and hash one closed denial record. */
export function buildDenialRecord(input) {
  const baseFields = ACCESS_DENIAL_FIELDS.filter((field) => field !== 'recordId');
  assertKeys(input, baseFields, 'denial record', ACCESS_ERRORS.INVALID);
  requireKeys(input, baseFields, 'denial record', ACCESS_ERRORS.INVALID);
  if (input.schema !== ACCESS_DENIAL_SCHEMA) {
    fail(ACCESS_ERRORS.INVALID, `denial record schema must be ${ACCESS_DENIAL_SCHEMA}`);
  }
  if (!ACCESS_DENIAL_STAGES.includes(input.stage)) fail(ACCESS_ERRORS.INVALID, 'denial record stage is not closed');
  if (!nonEmpty(input.code) || !nonEmpty(input.message)) {
    fail(ACCESS_ERRORS.INVALID, 'denial record needs a non-empty code and message');
  }
  const subject = normalizeSubject(input.subject);
  const actor = normalizeActor(input.actor);
  const task = normalizeTask(input.task);
  const missing = normalizeMissing(input.missing);
  const excluded = normalizeExcluded(input.excluded);
  const visible = normalizeVisibleCounts(input.visible);
  if (!nonEmpty(input.accessDigest) || !nonEmpty(input.mappingsDigest)) {
    fail(ACCESS_ERRORS.INVALID, 'denial record needs accessDigest and mappingsDigest');
  }
  const trace = normalizeTrace(input.trace);
  if (input.advisory !== true || input.writesToSelectRound !== false) {
    fail(ACCESS_ERRORS.INVALID, 'denial record must be advisory and never write to the select round');
  }
  if (!Number.isInteger(input.at) || input.at < 0) fail(ACCESS_ERRORS.INVALID, 'denial record at must be a non-negative integer');
  const base = {
    schema: input.schema,
    stage: input.stage,
    code: input.code,
    message: input.message,
    subject,
    actor,
    task,
    missing,
    excluded,
    visible,
    accessDigest: input.accessDigest,
    mappingsDigest: input.mappingsDigest,
    trace,
    advisory: true,
    writesToSelectRound: false,
    at: input.at,
  };
  const recordId = digestOf(base);
  return Object.freeze({
    schema: base.schema,
    recordId,
    stage: base.stage,
    code: base.code,
    message: base.message,
    subject: base.subject,
    actor: base.actor,
    task: base.task,
    missing: base.missing,
    excluded: base.excluded,
    visible: base.visible,
    accessDigest: base.accessDigest,
    mappingsDigest: base.mappingsDigest,
    trace: base.trace,
    advisory: base.advisory,
    writesToSelectRound: base.writesToSelectRound,
    at: base.at,
  });
}

/** Rebuild and verify an existing record, rejecting a forged recordId. */
function rebuildRecord(record) {
  assertKeys(record, [...ACCESS_DENIAL_FIELDS], 'denial record', ACCESS_ERRORS.INVALID);
  if (!nonEmpty(record.recordId)) fail(ACCESS_ERRORS.INVALID, 'denial record needs a recordId');
  const base = {};
  for (const field of ACCESS_DENIAL_FIELDS) {
    if (field !== 'recordId') base[field] = record[field];
  }
  const rebuilt = buildDenialRecord(base);
  if (rebuilt.recordId !== record.recordId) {
    fail(ACCESS_ERRORS.DENIAL_CHAIN, 'denial recordId does not match its content', { recordId: record.recordId });
  }
  return rebuilt;
}

/** Pre-workflow deterministic gate: refuse without constructing a workflow. */
export function preplanAccess(input) {
  const fields = ['subject', 'catalog', 'mappings', 'decide', 'context', 'requires', 'task', 'actor', 'trace', 'at'];
  assertKeys(input, fields, 'preplanAccess input', ACCESS_ERRORS.INVALID);
  requireKeys(input, ['subject', 'catalog', 'mappings', 'decide', 'requires', 'task', 'actor', 'at'], 'preplanAccess input', ACCESS_ERRORS.INVALID);
  const view = projectAccess({
    subject: input.subject,
    catalog: input.catalog,
    mappings: input.mappings,
    decide: input.decide,
    context: input.context,
  });
  const verdict = checkRequirements(view, input.requires);
  const task = normalizeTask(input.task);
  if (verdict.ok) {
    return Object.freeze({ admitted: true, workflowGenerated: true, view, prompt: visiblePrompt(view) });
  }
  const actor = normalizeActor(input.actor);
  const missingNames = [
    ...verdict.missing.tools.map((entry) => `tool:${entry.id}`),
    ...verdict.missing.skills.map((entry) => `skill:${entry.id}`),
    ...verdict.missing.resources.map((entry) => `resource:${entry.id}`),
  ];
  const message = `insufficient authority for ${task.kind} task ${task.id}: not granted ${missingNames.join(', ')}; no workflow was generated`;
  const denial = buildDenialRecord({
    schema: ACCESS_DENIAL_SCHEMA,
    stage: 'pre-workflow',
    code: ACCESS_ERRORS.PREPLAN_INSUFFICIENT_AUTHORITY,
    message,
    subject: input.subject,
    actor,
    task,
    missing: verdict.missing,
    excluded: view.excluded,
    visible: {
      tools: view.visible.tools.length,
      skills: view.visible.skills.length,
      resources: view.visible.resources.length,
    },
    accessDigest: view.accessDigest,
    mappingsDigest: view.mappingsDigest,
    trace: input.trace ?? null,
    advisory: true,
    writesToSelectRound: false,
    at: input.at,
  });
  return Object.freeze({
    admitted: false,
    workflowGenerated: false,
    code: ACCESS_ERRORS.PREPLAN_INSUFFICIENT_AUTHORITY,
    missing: verdict.missing,
    denial,
  });
}

/** Verify a denial hash chain; returns the first bad sequence number on failure. */
export function verifyDenialChain(entries) {
  if (!Array.isArray(entries)) fail(ACCESS_ERRORS.INVALID, 'denial chain must be an array');
  let prevDigest = null;
  for (let index = 0; index < entries.length; index += 1) {
    const expected = index + 1;
    const entry = entries[index];
    if (!isPlainObject(entry) || entry.seq !== expected || entry.prev !== prevDigest) {
      return Object.freeze({ ok: false, seq: expected, code: ACCESS_ERRORS.DENIAL_CHAIN });
    }
    let record;
    try {
      record = rebuildRecord(entry.record);
    } catch {
      return Object.freeze({ ok: false, seq: expected, code: ACCESS_ERRORS.DENIAL_CHAIN });
    }
    const digest = digestOf({ seq: entry.seq, prev: entry.prev, record });
    if (entry.digest !== digest) {
      return Object.freeze({ ok: false, seq: expected, code: ACCESS_ERRORS.DENIAL_CHAIN });
    }
    prevDigest = entry.digest;
  }
  return Object.freeze({ ok: true, length: entries.length });
}

/** Append-only denial ledger with deterministic ids and an idempotent append. */
export class DenialLedger {
  #entries = [];

  #byId = new Map();

  append(record) {
    const normalized = rebuildRecord(record);
    const existing = this.#byId.get(normalized.recordId);
    if (existing !== undefined) {
      return Object.freeze({ ok: true, duplicate: true, seq: existing.seq, digest: existing.digest });
    }
    const seq = this.#entries.length + 1;
    const prev = seq === 1 ? null : this.#entries[this.#entries.length - 1].digest;
    const digest = digestOf({ seq, prev, record: normalized });
    const entry = Object.freeze({ seq, prev, record: normalized, digest });
    this.#entries.push(entry);
    this.#byId.set(normalized.recordId, entry);
    return Object.freeze({ ok: true, duplicate: false, seq, digest });
  }

  entries() {
    return Object.freeze([...this.#entries]);
  }

  head() {
    return this.#entries.length === 0 ? null : this.#entries[this.#entries.length - 1];
  }

  verify() {
    return verifyDenialChain(this.#entries);
  }
}
