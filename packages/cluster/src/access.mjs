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
import { ClusterError } from './errors.mjs';
import { canonical } from './hash.mjs';

const hashText = (canonicalJson) => createHash('sha256').update(canonicalJson).digest('hex');
const isPlain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value) => typeof value === 'string' && value.length > 0;
const fail = (code, message, details) => { throw new ClusterError(code, message, details); };

const OPTION_FIELDS = Object.freeze(['decide', 'isSuperAdmin', 'onEvent']);
const SIMULATE_FIELDS = Object.freeze([
  'subject', 'catalog', 'mappings', 'mappingId', 'mappingRevision', 'context',
]);
const REPLAY_FIELDS = Object.freeze(['now', 'lastRefineAt', 'minSamples', 'cooldownMs', 'skillId']);

function assertFields(input, fields, what, code) {
  if (!isPlain(input)) fail(code, `${what} must be an object`);
  for (const key of Object.keys(input)) {
    if (!fields.includes(key)) fail(code, `${what} carries unknown field ${key}`, { field: key });
  }
}

/**
 * Create the access-control assembly over injected ports. `decide` is the
 * host PDP decision port; `isSuperAdmin` is the host's log-materialized gate;
 * `onEvent` receives `access.mapping.published`, `access.projection.computed`
 * and `access.denied` telemetry events.
 */
export function createAccessControl(options) {
  assertFields(options, OPTION_FIELDS, 'access control options', ACCESS_ERRORS.INVALID);
  if (typeof options.decide !== 'function') fail(ACCESS_ERRORS.INVALID, 'access control needs a decide port');
  if (options.isSuperAdmin !== undefined && typeof options.isSuperAdmin !== 'function') {
    fail(ACCESS_ERRORS.INVALID, 'isSuperAdmin must be a function');
  }
  if (options.onEvent !== undefined && typeof options.onEvent !== 'function') {
    fail(ACCESS_ERRORS.INVALID, 'onEvent must be a function');
  }
  const { decide, isSuperAdmin, onEvent } = options;

  const revisions = new Map();
  const ledger = new DenialLedger(hashText);
  const projectionCache = new Map();

  const emit = (event) => {
    if (onEvent === undefined) return;
    onEvent(Object.freeze({ ...event }));
  };

  function publishMapping(input, principal) {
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
    const header = normalizeAccessMappingRevision(input);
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
    const previous = list.length === 0 ? null : list[list.length - 1];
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

  function listMappings() {
    const mappings = [...revisions.keys()].sort().map((id) => {
      const list = revisions.get(id);
      return Object.freeze({
        id,
        revisionCount: list.length,
        latest: list[list.length - 1],
      });
    });
    return Object.freeze({ mappings: Object.freeze(mappings), count: mappings.length });
  }

  function listRevisions(id) {
    if (!nonEmpty(id)) fail(ACCESS_ERRORS.INVALID, 'mapping id must be a non-empty string');
    const list = revisions.get(id);
    if (list === undefined) fail(ACCESS_ERRORS.MAPPING_REQUIRED, `mapping ${id} is not published`, { id });
    return Object.freeze({ id, revisions: Object.freeze([...list]) });
  }

  function resolveSimulationHeader(body) {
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
      return normalizeAccessMappingRevision(body.mappings);
    }
    if (!nonEmpty(body.mappingId)) fail(ACCESS_ERRORS.INVALID, 'mappingId must be a non-empty string');
    if (body.mappingRevision !== undefined
      && (!Number.isInteger(body.mappingRevision) || body.mappingRevision < 1)) {
      fail(ACCESS_ERRORS.INVALID, 'mappingRevision must be a positive integer');
    }
    const list = revisions.get(body.mappingId);
    if (list === undefined) {
      fail(ACCESS_ERRORS.MAPPING_REQUIRED, `mapping ${body.mappingId} is not published`);
    }
    if (body.mappingRevision === undefined) return list[list.length - 1];
    const found = list.find((entry) => entry.revision === body.mappingRevision);
    if (found === undefined) {
      fail(ACCESS_ERRORS.MAPPING_REQUIRED,
        `mapping ${body.mappingId} revision ${body.mappingRevision} is not published`);
    }
    return found;
  }

  function simulate(body) {
    assertFields(body, SIMULATE_FIELDS, 'simulate input', ACCESS_ERRORS.INVALID);
    if (!('subject' in body) || !('catalog' in body)) {
      fail(ACCESS_ERRORS.INVALID, 'simulate input needs subject and catalog');
    }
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
    }, hashText);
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

  function recordDenial(record) {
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

  function listDenials() {
    const entries = ledger.entries();
    return Object.freeze({
      count: entries.length,
      entries,
      head: ledger.head(),
      verified: ledger.verify().ok,
    });
  }

  function replayDenial(recordId, rawOptions) {
    if (!nonEmpty(recordId)) fail(ACCESS_ERRORS.INVALID, 'denial recordId must be a non-empty string');
    const options = rawOptions === null || rawOptions === undefined ? {} : rawOptions;
    assertFields(options, REPLAY_FIELDS, 'denial replay options', ACCESS_ERRORS.INVALID);
    const entries = ledger.entries();
    const entry = entries.find((candidate) => candidate.record.recordId === recordId);
    if (entry === undefined) return Object.freeze({ found: false, recordId, verified: ledger.verify().ok });
    const span = denialSpan(entry.record, hashText);
    const skillOptSignal = denialSkillOptSignal({ denials: [entry.record], ...options }, hashText);
    const skillLensVerdict = denialSkillLensVerdict({
      denials: [entry.record],
      ...(options.skillId === undefined ? {} : { skillId: options.skillId }),
    }, hashText);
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

  function stats() {
    let revisionCount = 0;
    for (const list of revisions.values()) revisionCount += list.length;
    return Object.freeze({
      mappings: revisions.size,
      revisions: revisionCount,
      denials: ledger.entries().length,
      cacheEntries: projectionCache.size,
    });
  }

  const ports = Object.freeze({
    listMappings: () => listMappings(),
    publishMapping: (context) => publishMapping(context.body, context.principal),
    listRevisions: (context) => listRevisions(context.params.id),
    simulate: (context) => simulate(context.body),
    listDenials: () => listDenials(),
    replayDenial: (context) => replayDenial(context.params.id, context.body),
  });

  return Object.freeze({
    publishMapping, listMappings, listRevisions, simulate, recordDenial,
    listDenials, replayDenial, stats, ports,
  });
}
