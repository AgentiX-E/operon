// Access-control assembly port: immutable mapping revisions, pure simulation,
// the denial ledger and the control-plane read/replay surface.
//
// The host owns the policy engine (`decide`) and the log-materialized
// super-admin gate (`isSuperAdmin`); this module never derives privilege from
// token claims. Mutating publication refuses when no gate is wired and when
// the gate throws. Revisions are append-only per mapping id, projection
// results are cached by the subject/catalog/mapping triple and invalidated on
// publication, and denial records land in the shared hash-chained ledger.

import { createHash } from 'node:crypto';
import {
  ACCESS_ERRORS, ACCESS_MAPPING_REVISION_FIELDS, DenialLedger,
  denialSkillLensVerdict, denialSkillOptSignal, denialSpan,
  normalizeAccessMappingRevision, projectAccess,
} from '@agentix-e/operon-specs';
import type {
  AccessDenialRecord, AccessMappings, AccessProjection, DenialSkillLensInput, DenialSkillOptInput,
  ProjectAccessInput,
} from '@agentix-e/operon-specs';
import { CLUSTER_ERRORS, ClusterError } from './errors.js';
import { canonical } from './hash.js';
import type {
  AccessControl, AccessControlContext, AccessControlOptions, AccessControlStats, AccessDenialList,
  AccessDenialRecordResult, AccessDenialReplay, AccessMappingList, AccessMappingRevision, AccessPublishResult,
  AccessReplicaApplyResult, AccessReplicaEntry, AccessReplicaKind, AccessRevisionList, Principal,
} from './types.js';

const hashText = (canonicalJson: string): string => createHash('sha256').update(canonicalJson).digest('hex');
const isPlain = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
function fail(code: string, message: string, details?: Record<string, unknown>): never {
  throw new ClusterError(code, message, details);
}

const OPTION_FIELDS: readonly string[] = Object.freeze(['decide', 'isSuperAdmin', 'onEvent']);
const SIMULATE_FIELDS: readonly string[] = Object.freeze([
  'subject', 'catalog', 'mappings', 'mappingId', 'mappingRevision', 'context',
]);
const REPLAY_FIELDS: readonly string[] = Object.freeze([
  'now', 'lastRefineAt', 'minSamples', 'cooldownMs', 'skillId',
]);
const REPLICA_CREATE_FIELDS: readonly string[] = Object.freeze(['kind', 'mapping', 'record']);
const REPLICA_PAYLOAD_FIELDS: readonly string[] = Object.freeze(['mapping', 'record']);

/** Replicated record kinds: one committed mapping revision or one denial. */
export const ACCESS_REPLICA_KINDS: readonly AccessReplicaKind[] = Object.freeze([
  'AccessMappingRecorded', 'PreplanDenied',
]);

function assertFields(
  input: unknown, fields: readonly string[], what: string, code: string,
): asserts input is Record<string, unknown> {
  if (!isPlain(input)) fail(code, `${what} must be an object`);
  for (const key of Object.keys(input as Record<string, unknown>)) {
    if (!fields.includes(key)) fail(code, `${what} carries unknown field ${key}`, { field: key });
  }
}

function replicaDigest(kind: AccessReplicaKind, idemKey: string, payload: Readonly<Record<string, unknown>>): string {
  return hashText(canonical({ kind, idemKey, payload }));
}

/**
 * Build one deterministic, self-addressed replica entry for an access mapping
 * revision or a denial record. The entry is the log-journalable fact: its
 * `idemKey` is derived from the content identity and its `digest` covers the
 * kind, key and payload, so a replica can verify what it received instead of
 * trusting an origin string.
 */
export function createAccessReplicaEntry(input: unknown): AccessReplicaEntry {
  assertFields(input, REPLICA_CREATE_FIELDS, 'access replica entry', ACCESS_ERRORS.INVALID);
  const kind = input.kind;
  if (kind === 'AccessMappingRecorded') {
    if (!('mapping' in input) || 'record' in input) {
      fail(ACCESS_ERRORS.INVALID, 'AccessMappingRecorded needs exactly a mapping');
    }
    const mapping = normalizeAccessMappingRevision(input.mapping as AccessMappings);
    const idemKey = `access:mapping:${mapping.id}:${mapping.revision}`;
    const payload = Object.freeze({ mapping });
    return Object.freeze({
      kind,
      idemKey,
      runId: null,
      taskPath: `/access/mappings/${mapping.id}/${mapping.revision}`,
      payload,
      digest: replicaDigest(kind, idemKey, payload),
    });
  }
  if (kind === 'PreplanDenied') {
    if (!('record' in input) || 'mapping' in input) {
      fail(ACCESS_ERRORS.INVALID, 'PreplanDenied needs exactly a record');
    }
    const record = input.record as AccessDenialRecord;
    denialSpan(record, hashText);
    const idemKey = `access:denial:${record.recordId}`;
    const payload = Object.freeze({ record });
    return Object.freeze({
      kind,
      idemKey,
      runId: record.task.id,
      taskPath: `/access/denials/${record.recordId}`,
      payload,
      digest: replicaDigest(kind, idemKey, payload),
    });
  }
  fail(ACCESS_ERRORS.INVALID, `access replica kind must be ${ACCESS_REPLICA_KINDS.join('/')}`);
}

function canonicalReplicaEntry(input: unknown): AccessReplicaEntry {
  if (!isPlain(input)) fail(ACCESS_ERRORS.INVALID, 'access replica entry must be an object');
  if (!isPlain(input.payload)) fail(ACCESS_ERRORS.INVALID, 'access replica payload must be an object');
  const payload = input.payload;
  const kind = input.kind;
  let created: AccessReplicaEntry;
  if (kind === 'AccessMappingRecorded') {
    assertFields(payload, REPLICA_PAYLOAD_FIELDS, 'access replica payload', ACCESS_ERRORS.INVALID);
    if (!('mapping' in payload) || 'record' in payload) {
      fail(ACCESS_ERRORS.INVALID, 'AccessMappingRecorded payload needs exactly a mapping');
    }
    created = createAccessReplicaEntry({ kind, mapping: payload.mapping });
  } else if (kind === 'PreplanDenied') {
    assertFields(payload, REPLICA_PAYLOAD_FIELDS, 'access replica payload', ACCESS_ERRORS.INVALID);
    if (!('record' in payload) || 'mapping' in payload) {
      fail(ACCESS_ERRORS.INVALID, 'PreplanDenied payload needs exactly a record');
    }
    created = createAccessReplicaEntry({ kind, record: payload.record });
  } else {
    fail(ACCESS_ERRORS.INVALID, `access replica kind must be ${ACCESS_REPLICA_KINDS.join('/')}`);
  }
  if (!nonEmpty(input.idemKey) || input.idemKey !== created.idemKey) {
    fail(ACCESS_ERRORS.INVALID, 'access replica idemKey does not match its payload');
  }
  if (input.digest !== undefined) {
    if (typeof input.digest !== 'string' || input.digest !== created.digest) {
      fail(ACCESS_ERRORS.INVALID, 'access replica digest does not match its content');
    }
  }
  return created;
}

/**
 * Create the access-control assembly over injected ports. `decide` is the
 * host PDP decision port; `isSuperAdmin` is the host's log-materialized gate;
 * `onEvent` receives `access.mapping.published`, `access.projection.computed`,
 * `access.denied` and `access.replica.applied` telemetry events.
 */
export function createAccessControl(options: AccessControlOptions): AccessControl {
  const rawOptions: unknown = options;
  assertFields(rawOptions, OPTION_FIELDS, 'access control options', ACCESS_ERRORS.INVALID);
  if (typeof options.decide !== 'function') fail(ACCESS_ERRORS.INVALID, 'access control needs a decide port');
  if (options.isSuperAdmin !== undefined && typeof options.isSuperAdmin !== 'function') {
    fail(ACCESS_ERRORS.INVALID, 'isSuperAdmin must be a function');
  }
  if (options.onEvent !== undefined && typeof options.onEvent !== 'function') {
    fail(ACCESS_ERRORS.INVALID, 'onEvent must be a function');
  }
  const { decide, isSuperAdmin, onEvent } = options;

  const revisions = new Map<string, readonly AccessMappingRevision[]>();
  const ledger = new DenialLedger(hashText);
  const projectionCache = new Map<string, AccessProjection>();
  const appliedReplicas = new Map<string, { readonly digest: string; readonly seq: number }>();

  const emit = (event: Record<string, unknown>): void => {
    if (onEvent === undefined) return;
    onEvent(Object.freeze({ ...event }));
  };

  function storeMapping(input: unknown): AccessPublishResult {
    const header = normalizeAccessMappingRevision(input as AccessMappings);
    const list = revisions.get(header.id) ?? [];
    const same = list.find((entry) => entry.revision === header.revision);
    if (same !== undefined) {
      const identical = ACCESS_MAPPING_REVISION_FIELDS.every((field) => same[field] === header[field]);
      if (!identical) {
        fail(ACCESS_ERRORS.MAPPING_INVALID,
          `mapping ${header.id} revision ${header.revision} is immutable`,
          { id: header.id, revision: header.revision });
      }
      return Object.freeze({ duplicate: true, mapping: same, revisionCount: list.length });
    }
    const previous = list.length === 0 ? null : list[list.length - 1]!;
    if (previous !== null && header.revision <= previous.revision) {
      fail(ACCESS_ERRORS.MAPPING_INVALID,
        `mapping ${header.id} revision must increase after ${previous.revision}`,
        { id: header.id, revision: header.revision, latest: previous.revision });
    }
    const next = Object.freeze([...list, header]);
    revisions.set(header.id, next);
    projectionCache.clear();
    emit({
      type: 'access.mapping.published',
      id: header.id,
      revision: header.revision,
      mappingsDigest: header.mappingsDigest,
      policiesDigest: header.policiesDigest,
      assignmentsDigest: header.assignmentsDigest,
      previousRevision: previous === null ? null : previous.revision,
    });
    return Object.freeze({ duplicate: false, mapping: header, revisionCount: next.length });
  }

  function publishMapping(input: unknown, principal?: Principal | null): AccessPublishResult {
    if (typeof isSuperAdmin !== 'function') {
      fail(ACCESS_ERRORS.MAPPING_NOT_AUTHORIZED, 'a host super-admin gate is required to publish mappings');
    }
    let allowed = false;
    try {
      allowed = isSuperAdmin(principal ?? null, 'access.publishMapping');
    } catch {
      allowed = false;
    }
    if (allowed !== true) {
      fail(ACCESS_ERRORS.MAPPING_NOT_AUTHORIZED, 'super-admin gate refused mapping publication');
    }
    return storeMapping(input);
  }

  function listMappings(): AccessMappingList {
    const mappings = [...revisions.keys()].sort().map((id) => {
      const list = revisions.get(id)!;
      return Object.freeze({
        id,
        revisionCount: list.length,
        latest: list[list.length - 1]!,
      });
    });
    return Object.freeze({ mappings: Object.freeze(mappings), count: mappings.length });
  }

  function listRevisions(id: string): AccessRevisionList {
    if (!nonEmpty(id)) fail(ACCESS_ERRORS.INVALID, 'mapping id must be a non-empty string');
    const list = revisions.get(id);
    if (list === undefined) fail(ACCESS_ERRORS.MAPPING_REQUIRED, `mapping ${id} is not published`, { id });
    return Object.freeze({ id, revisions: Object.freeze([...list]) });
  }

  function resolveSimulationHeader(body: Record<string, unknown>): AccessMappingRevision {
    const hasMappings = body.mappings !== undefined;
    const hasId = body.mappingId !== undefined;
    if (hasMappings && hasId) fail(ACCESS_ERRORS.INVALID, 'simulate accepts mappings or mappingId, not both');
    if (!hasMappings && !hasId) {
      fail(ACCESS_ERRORS.MAPPING_REQUIRED, 'simulate needs mappings or mappingId');
    }
    if (hasMappings) {
      if (body.mappingRevision !== undefined) {
        fail(ACCESS_ERRORS.INVALID, 'mappingRevision is only valid with mappingId');
      }
      return normalizeAccessMappingRevision(body.mappings as AccessMappings);
    }
    const mappingId = body.mappingId;
    if (!nonEmpty(mappingId)) fail(ACCESS_ERRORS.INVALID, 'mappingId must be a non-empty string');
    if (body.mappingRevision !== undefined
      && (!Number.isInteger(body.mappingRevision) || (body.mappingRevision as number) < 1)) {
      fail(ACCESS_ERRORS.INVALID, 'mappingRevision must be a positive integer');
    }
    const list = revisions.get(mappingId);
    if (list === undefined) {
      fail(ACCESS_ERRORS.MAPPING_REQUIRED, `mapping ${mappingId} is not published`);
    }
    if (body.mappingRevision === undefined) return list[list.length - 1]!;
    const found = list.find((entry) => entry.revision === body.mappingRevision);
    if (found === undefined) {
      fail(ACCESS_ERRORS.MAPPING_REQUIRED,
        `mapping ${mappingId} revision ${String(body.mappingRevision)} is not published`);
    }
    return found;
  }

  function simulate(input: unknown): AccessProjection {
    const rawBody: unknown = input;
    assertFields(rawBody, SIMULATE_FIELDS, 'simulate input', ACCESS_ERRORS.INVALID);
    if (!('subject' in rawBody) || !('catalog' in rawBody)) {
      fail(ACCESS_ERRORS.INVALID, 'simulate input needs subject and catalog');
    }
    const body = rawBody;
    const mappings = resolveSimulationHeader(body);
    const cacheKey = createHash('sha256').update(canonical({
      subject: body.subject,
      catalog: body.catalog,
      mappings,
      context: body.context ?? null,
    })).digest('hex');
    const cached = projectionCache.get(cacheKey);
    if (cached !== undefined) {
      emit({
        type: 'access.projection.computed',
        cached: true,
        subjectDigest: cached.subjectDigest,
        mappingsDigest: cached.mappingsDigest,
        catalogDigest: cached.catalogDigest,
        accessDigest: cached.accessDigest,
      });
      return cached;
    }
    const projection = projectAccess({
      subject: body.subject,
      catalog: body.catalog,
      mappings,
      decide,
      context: body.context,
    } as unknown as ProjectAccessInput, hashText);
    projectionCache.set(cacheKey, projection);
    emit({
      type: 'access.projection.computed',
      cached: false,
      subjectDigest: projection.subjectDigest,
      mappingsDigest: projection.mappingsDigest,
      catalogDigest: projection.catalogDigest,
      accessDigest: projection.accessDigest,
    });
    return projection;
  }

  function recordDenial(record: AccessDenialRecord): AccessDenialRecordResult {
    const outcome = ledger.append(record);
    if (!outcome.duplicate) {
      emit({
        type: 'access.denied',
        recordId: record.recordId,
        stage: record.stage,
        code: record.code,
        seq: outcome.seq,
        digest: outcome.digest,
      });
    }
    return Object.freeze({ recordId: record.recordId, duplicate: outcome.duplicate, seq: outcome.seq, digest: outcome.digest });
  }

  function applyReplica(rawEntry: unknown): AccessReplicaApplyResult {
    const entry = canonicalReplicaEntry(rawEntry);
    const existing = appliedReplicas.get(entry.idemKey);
    if (existing !== undefined) {
      if (existing.digest !== entry.digest) {
        fail(CLUSTER_ERRORS.IDEMPOTENCY_CONFLICT, `replica ${entry.idemKey} was already applied with different content`);
      }
      return Object.freeze({
        kind: entry.kind, idemKey: entry.idemKey, duplicate: true, digest: existing.digest, seq: existing.seq,
      });
    }
    let duplicate = false;
    let seq: number;
    if (entry.kind === 'AccessMappingRecorded') {
      const stored = storeMapping(entry.payload.mapping);
      duplicate = stored.duplicate;
      seq = stored.mapping.revision;
    } else {
      const result = recordDenial(entry.payload.record as AccessDenialRecord);
      duplicate = result.duplicate;
      seq = result.seq;
    }
    appliedReplicas.set(entry.idemKey, Object.freeze({ digest: entry.digest, seq }));
    emit({
      type: 'access.replica.applied',
      kind: entry.kind,
      idemKey: entry.idemKey,
      digest: entry.digest,
      duplicate,
      seq,
    });
    return Object.freeze({
      kind: entry.kind, idemKey: entry.idemKey, duplicate, digest: entry.digest, seq,
    });
  }

  function listDenials(): AccessDenialList {
    const entries = ledger.entries();
    return Object.freeze({
      count: entries.length,
      entries,
      head: ledger.head(),
      verified: ledger.verify().ok,
    });
  }

  function replayDenial(recordId: string, rawOptions?: Record<string, unknown> | null): AccessDenialReplay {
    if (!nonEmpty(recordId)) fail(ACCESS_ERRORS.INVALID, 'denial recordId must be a non-empty string');
    const options: unknown = rawOptions === null || rawOptions === undefined ? {} : rawOptions;
    assertFields(options, REPLAY_FIELDS, 'denial replay options', ACCESS_ERRORS.INVALID);
    const entries = ledger.entries();
    const entry = entries.find((candidate) => candidate.record.recordId === recordId);
    if (entry === undefined) return Object.freeze({ found: false, recordId, verified: ledger.verify().ok });
    const span = denialSpan(entry.record, hashText);
    const skillOptSignal = denialSkillOptSignal({
      denials: [entry.record], ...options,
    } as unknown as DenialSkillOptInput, hashText);
    const skillLensVerdict = denialSkillLensVerdict({
      denials: [entry.record],
      ...(options.skillId === undefined ? {} : { skillId: options.skillId }),
    } as unknown as DenialSkillLensInput, hashText);
    return Object.freeze({
      found: true,
      recordId,
      record: entry.record,
      seq: entry.seq,
      digest: entry.digest,
      verified: ledger.verify().ok,
      span,
      skillOptSignal,
      skillLensVerdict,
    });
  }

  function stats(): AccessControlStats {
    let revisionCount = 0;
    for (const list of revisions.values()) revisionCount += list.length;
    return Object.freeze({
      mappings: revisions.size,
      revisions: revisionCount,
      denials: ledger.entries().length,
      cacheEntries: projectionCache.size,
    });
  }

  const ports: Readonly<Record<string, (context: AccessControlContext) => unknown>> = Object.freeze({
    listMappings: () => listMappings(),
    publishMapping: (context) => publishMapping(context.body, context.principal),
    listRevisions: (context) => listRevisions(context.params.id!),
    simulate: (context) => simulate(context.body),
    listDenials: () => listDenials(),
    replayDenial: (context) => replayDenial(
      context.params.id!, context.body as Record<string, unknown> | null | undefined,
    ),
  });

  return Object.freeze({
    publishMapping, listMappings, listRevisions, simulate, recordDenial, applyReplica,
    listDenials, replayDenial, stats, ports,
  });
}
