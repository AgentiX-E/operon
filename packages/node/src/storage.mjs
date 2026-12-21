// Reference StoragePort over a single-host digest-chained fsync journal.
//
// The nine methods and their refusal codes are the contract in
// @agentix-e/operon-specs. Every write obeys the fixed order
//   idempotent fold -> epoch fence -> CAS
// and every write is persisted through temp file + fsync + rename, so a crash
// leaves either the previous complete state or the new complete state. Reads
// report committed and applied positions separately; a read that requires the
// applied barrier while the backend still lags answers `pending` instead of a
// silently stale view.
//
// The reference backend applies synchronously by default. Constructing it with
// `autoApply: false` leaves committed entries visible to non-strict reads while
// the host drives `apply(position)` explicitly, which is how a follower replays
// a replicated log.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { nodeDurableFileSystem } from '@agentix-e/db-node/audit';
import { STORAGE_ERRORS, STORAGE_IDEMPOTENCY_SCOPES } from '@agentix-e/operon-specs';
import { StorageError } from './errors.mjs';
import { hash } from './hash.mjs';

const GENESIS = 'GENESIS';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isIntAtLeast = (value, min) => Number.isInteger(value) && value >= min;
const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0;

function isJsonValue(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (typeof value === 'object') return Object.keys(value).every((key) => isJsonValue(value[key]));
  return false;
}

const schema = (message, details = {}) => new StorageError(STORAGE_ERRORS.SCHEMA, message, details);
const fenced = (epoch, maxEpoch) => new StorageError(STORAGE_ERRORS.EPOCH_FENCED, `epoch ${epoch} is below fence ${maxEpoch}`, { epoch, maxEpoch });
const conflict = (message, details = {}) => new StorageError(STORAGE_ERRORS.POSITION_CONFLICT, message, details);
const notFound = (message, details = {}) => new StorageError(STORAGE_ERRORS.NOT_FOUND, message, details);

// Dictionaries are prototype-free so a reserved member name used as a key
// (for example an idempotency key of `__proto__`) is an ordinary own entry,
// never a lookup on Object.prototype.
const emptyDictionary = () => Object.create(null);
const freshState = () => ({
  version: 1,
  head: 0,
  applied: 0,
  lastDigest: GENESIS,
  maxEpoch: 0,
  owner: null,
  entries: [],
  checkpoints: emptyDictionary(),
  idempotency: emptyDictionary(),
  refs: emptyDictionary(),
  mirrorCursors: emptyDictionary(),
  promoted: null,
});

function dictionary(source, name, valid, bad) {
  if (!isObject(source)) throw bad(`${name} must be an object`);
  const map = emptyDictionary();
  for (const [key, value] of Object.entries(source)) {
    if (!valid(value)) throw bad(`${name}.${key} is malformed`);
    map[key] = value;
  }
  return map;
}

function loadState(file) {
  if (file === null || !existsSync(file)) return freshState();
  const bad = (message, details = {}) => schema(`storage file ${file} is malformed: ${message}`, { file, ...details });
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw schema(`storage file ${file} cannot be read: ${error.message}`, { file });
  }
  if (!isObject(parsed)) throw bad('state must be an object');
  if (parsed.version !== 1) throw bad('version must be 1');
  if (!isIntAtLeast(parsed.head, 0)) throw bad('head must be a non-negative integer');
  if (!isIntAtLeast(parsed.applied, 0) || parsed.applied > parsed.head) {
    throw bad('applied must be an integer in [0, head]');
  }
  if (!isNonEmptyString(parsed.lastDigest)) throw bad('lastDigest must be a non-empty string');
  if (!isIntAtLeast(parsed.maxEpoch, 0)) throw bad('maxEpoch must be a non-negative integer');
  if (!(parsed.owner === null || isNonEmptyString(parsed.owner))) {
    throw bad('owner must be null or a non-empty string');
  }
  if (!Array.isArray(parsed.entries)) throw bad('entries must be an array');
  if (parsed.entries.length !== parsed.head) throw bad('entries must hold one record per position');
  parsed.entries.forEach((entry, index) => {
    if (!isObject(entry) || entry.position !== index + 1 || !isNonEmptyString(entry.digest)
      || !isJsonValue(entry.body) || !isIntAtLeast(entry.epoch, 0)) {
      throw bad(`entry ${index + 1} is malformed`, { position: index + 1 });
    }
  });
  const checkpoints = dictionary(parsed.checkpoints, 'checkpoints', (value) => isObject(value)
    && isIntAtLeast(value.position, 0) && isNonEmptyString(value.digest), bad);
  const idempotency = dictionary(parsed.idempotency, 'idempotency', (value) => isObject(value)
    && isIntAtLeast(value.position, 1) && isNonEmptyString(value.digest)
    && STORAGE_IDEMPOTENCY_SCOPES.includes(value.scope) && isNonEmptyString(value.payloadDigest), bad);
  const refs = dictionary(parsed.refs, 'refs', (value) => isObject(value)
    && isNonEmptyString(value.sourceCluster) && isIntAtLeast(value.upTo, 0)
    && isIntAtLeast(value.position, 0) && isNonEmptyString(value.digest), bad);
  const mirrorCursors = dictionary(parsed.mirrorCursors, 'mirrorCursors',
    (value) => isIntAtLeast(value, 1), bad);
  const { promoted } = parsed;
  if (!(promoted === null || (isObject(promoted) && isNonEmptyString(promoted.ref)
    && isIntAtLeast(promoted.epoch, 0)))) {
    throw bad('promoted must be null or {ref, epoch}');
  }
  return {
    version: 1,
    head: parsed.head,
    applied: parsed.applied,
    lastDigest: parsed.lastDigest,
    maxEpoch: parsed.maxEpoch,
    owner: parsed.owner,
    entries: parsed.entries,
    checkpoints,
    idempotency,
    refs,
    mirrorCursors,
    promoted,
  };
}

export function createNodeStorage(options = {}) {
  if (!isObject(options)) throw schema('storage options must be an object');
  const {
    file = null,
    readOnly = false,
    projections = {},
    views = {},
    source = null,
    autoApply = true,
  } = options;
  if (file !== null && !isNonEmptyString(file)) throw schema('file must be null or a non-empty string');
  if (typeof readOnly !== 'boolean') throw schema('readOnly must be a boolean');
  if (typeof autoApply !== 'boolean') throw schema('autoApply must be a boolean');
  if (!isObject(projections)) throw schema('projections must be an object');
  if (!isObject(views)) throw schema('views must be an object');
  if (source !== null && (typeof source !== 'object' || typeof source.read !== 'function')) {
    throw schema('source must be null or an object with read()');
  }

  let writable = !readOnly;
  const state = loadState(file);

  const persist = () => {
    if (file === null) return;
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(state));
    nodeDurableFileSystem.syncFile(tmp);
    renameSync(tmp, file);
    nodeDurableFileSystem.syncDirectory(dirname(file));
  };

  const requireObject = (req, label) => {
    if (!isObject(req)) throw schema(`${label} must be an object`);
  };
  const refuseReadOnly = () => {
    if (!writable) throw new StorageError(STORAGE_ERRORS.READ_ONLY, 'storage is a read-only mirror');
  };
  const advanceApplied = () => {
    if (autoApply) state.applied = state.head;
  };

  return {
    async append(req) {
      requireObject(req, 'append request');
      const { epoch, expectedPosition, idempotency, body } = req;
      if (!isIntAtLeast(epoch, 0)) throw schema('epoch must be a non-negative integer');
      if (expectedPosition !== null && !isIntAtLeast(expectedPosition, 0)) {
        throw schema('expectedPosition must be null or a non-negative integer');
      }
      if (!('body' in req) || !isJsonValue(body)) throw schema('body must be a JSON value');
      let idem = null;
      if (idempotency !== undefined) {
        if (
          !isObject(idempotency)
          || !isNonEmptyString(idempotency.key)
          || !STORAGE_IDEMPOTENCY_SCOPES.includes(idempotency.scope)
        ) {
          throw schema('idempotency must be {key, scope}');
        }
        idem = { key: idempotency.key, scope: idempotency.scope };
      }
      refuseReadOnly();
      const payloadDigest = hash(body);
      // 1. idempotent fold -- a retry returns the original receipt
      if (idem !== null) {
        const prior = state.idempotency[idem.key];
        if (prior !== undefined) {
          if (idem.scope === 'content' && prior.scope === 'content' && prior.payloadDigest !== payloadDigest) {
            throw new StorageError(
              STORAGE_ERRORS.IDEMPOTENCY_CONFLICT,
              `idempotency key ${idem.key} was spent on different content`,
              { key: idem.key },
            );
          }
          return { position: prior.position, digest: prior.digest, replayed: true, appliedPosition: state.applied };
        }
      }
      // 2. epoch fence -- a stale writer is refused before it reaches CAS
      if (epoch < state.maxEpoch) throw fenced(epoch, state.maxEpoch);
      // 3. CAS -- expected position must equal the head at commit time
      if (expectedPosition !== null && expectedPosition !== state.head) {
        throw conflict(`expected position ${expectedPosition}, head is ${state.head}`, { expected: expectedPosition, actual: state.head });
      }
      const position = state.head + 1;
      const digest = hash({ position, prev: state.lastDigest, body, epoch });
      state.entries.push({ position, digest, body, epoch });
      state.head = position;
      state.lastDigest = digest;
      advanceApplied();
      if (idem !== null) state.idempotency[idem.key] = { position, digest, scope: idem.scope, payloadDigest };
      persist();
      return { position, digest, replayed: false, appliedPosition: state.applied };
    },

    async read(req) {
      requireObject(req, 'read request');
      const { after, limit, requireApplied = false } = req;
      if (!Number.isInteger(after) || after < -1) throw schema('after must be an integer >= -1');
      if (limit !== undefined && !isIntAtLeast(limit, 0)) throw schema('limit must be a non-negative integer');
      if (typeof requireApplied !== 'boolean') throw schema('requireApplied must be a boolean');
      const pending = requireApplied && state.applied < state.head;
      const upper = requireApplied ? state.applied : state.head;
      let records = state.entries
        .filter((entry) => entry.position > after && entry.position <= upper)
        .map(({ position, digest, body }) => ({ position, digest, body }));
      if (limit !== undefined) records = records.slice(0, limit);
      return {
        records,
        position: state.head,
        appliedPosition: state.applied,
        barrier: pending ? 'pending' : 'satisfied',
      };
    },

    async position() {
      return {
        position: state.head,
        committedPosition: state.head,
        appliedPosition: state.applied,
        epoch: state.maxEpoch,
      };
    },

    async fold(req) {
      requireObject(req, 'fold request');
      const { projection, from, to, epoch } = req;
      if (!isNonEmptyString(projection)) throw schema('projection must be a non-empty string');
      if (from !== null && !isIntAtLeast(from, 0)) throw schema('from must be null or a non-negative integer');
      if (to !== null && !isIntAtLeast(to, 0)) throw schema('to must be null or a non-negative integer');
      if (!isIntAtLeast(epoch, 0)) throw schema('epoch must be a non-negative integer');
      const projector = projections[projection];
      if (projector === undefined) throw notFound(`projection ${projection} is not registered`, { projection });
      let step = projector;
      let acc = null;
      if (isObject(projector)) {
        if (typeof projector.step !== 'function') throw schema('projection object must carry a step function');
        step = projector.step;
        acc = projector.initial === undefined ? null : projector.initial;
      } else if (typeof projector !== 'function') {
        throw schema('projection must be a function or {initial, step}');
      }
      let start;
      let end;
      if (state.head === 0 && from === null && to === null) {
        start = 0;
        end = 0;
      } else {
        start = from === null ? 1 : from;
        end = to === null ? state.head : to;
        if (start > state.head || end > state.head) {
          throw notFound(`fold range [${start}, ${end}] exceeds head ${state.head}`, { start, end, head: state.head });
        }
        if (start > end) throw schema(`fold range is inverted: ${start} > ${end}`);
      }
      for (const entry of state.entries) {
        if (entry.position >= start && entry.position <= end) {
          acc = step(acc, { position: entry.position, digest: entry.digest, body: entry.body });
        }
      }
      const digest = hash({ projection, from: start, to: end, epoch, state: acc });
      return { projection, position: end, digest, state: acc };
    },

    async checkpoint(req) {
      requireObject(req, 'checkpoint request');
      const { runId, position, digest, epoch } = req;
      if (!isNonEmptyString(runId)) throw schema('runId must be a non-empty string');
      if (!isIntAtLeast(position, 0)) throw schema('position must be a non-negative integer');
      if (!isNonEmptyString(digest)) throw schema('digest must be a non-empty string');
      if (!isIntAtLeast(epoch, 0)) throw schema('epoch must be a non-negative integer');
      refuseReadOnly();
      if (epoch < state.maxEpoch) throw fenced(epoch, state.maxEpoch);
      const prior = state.checkpoints[runId];
      if (prior !== undefined) {
        if (position < prior.position) {
          throw conflict(`checkpoint regression for ${runId}: ${position} < ${prior.position}`, { runId, position, prior: prior.position });
        }
        if (position === prior.position) {
          if (prior.digest !== digest) {
            throw conflict(`checkpoint digest changed for ${runId} at position ${position}`, { runId, position });
          }
          return { runId, position: prior.position, digest: prior.digest, written: false };
        }
      }
      state.checkpoints[runId] = { position, digest };
      persist();
      return { runId, position, digest, written: true };
    },

    async fence(req) {
      requireObject(req, 'fence request');
      const { owner, epoch } = req;
      if (!isNonEmptyString(owner)) throw schema('owner must be a non-empty string');
      if (!isIntAtLeast(epoch, 0)) throw schema('epoch must be a non-negative integer');
      refuseReadOnly();
      if (epoch < state.maxEpoch) throw fenced(epoch, state.maxEpoch);
      if (epoch === state.maxEpoch) return { owner: state.owner ?? owner, epoch: state.maxEpoch, fenced: false };
      state.maxEpoch = epoch;
      state.owner = owner;
      persist();
      return { owner, epoch, fenced: true };
    },

    async mirror(req) {
      requireObject(req, 'mirror request');
      const { sourceCluster, upTo, ref } = req;
      if (!isNonEmptyString(sourceCluster)) throw schema('sourceCluster must be a non-empty string');
      if (!isIntAtLeast(upTo, 0)) throw schema('upTo must be a non-negative integer');
      if (!isNonEmptyString(ref)) throw schema('ref must be a non-empty string');
      if (source === null) throw new StorageError(STORAGE_ERRORS.UNSUPPORTED, 'mirror requires a source with read()');
      const page = await source.read({ after: state.mirrorCursors[sourceCluster] ?? 0 });
      const incoming = page.records.filter((record) => record.position <= upTo);
      for (const record of incoming) {
        const position = state.head + 1;
        const digest = hash({
          position,
          prev: state.lastDigest,
          body: record.body,
          sourceCluster,
          sourcePosition: record.position,
          sourceDigest: record.digest,
        });
        state.entries.push({ position, digest, body: record.body, epoch: state.maxEpoch });
        state.head = position;
        state.lastDigest = digest;
        state.mirrorCursors[sourceCluster] = record.position;
      }
      advanceApplied();
      state.refs[ref] = { sourceCluster, upTo, position: state.head, digest: state.lastDigest };
      persist();
      return { mirrored: incoming.length, position: state.head, ref };
    },

    async view(req) {
      requireObject(req, 'view request');
      const { name, params, atPosition } = req;
      if (!isNonEmptyString(name)) throw schema('name must be a non-empty string');
      if (params !== undefined && !isObject(params)) throw schema('params must be an object');
      if (atPosition !== undefined && !isIntAtLeast(atPosition, 0)) {
        throw schema('atPosition must be a non-negative integer');
      }
      const project = views[name];
      if (typeof project !== 'function') throw notFound(`view ${name} is not registered`, { name });
      const at = atPosition ?? state.head;
      if (at > state.head) throw notFound(`atPosition ${at} is beyond head ${state.head}`, { at, head: state.head });
      const records = state.entries
        .filter((entry) => entry.position <= at)
        .map(({ position, digest, body }) => ({ position, digest, body }));
      const rows = project({ records, params: params ?? {} });
      return { name, asOf: at, appliedPosition: state.applied, rows };
    },

    async promote(req) {
      requireObject(req, 'promote request');
      const { ref, expectedDigest, epoch } = req;
      if (!isNonEmptyString(ref)) throw schema('ref must be a non-empty string');
      if (!isNonEmptyString(expectedDigest)) throw schema('expectedDigest must be a non-empty string');
      if (!isIntAtLeast(epoch, 0)) throw schema('epoch must be a non-negative integer');
      if (epoch < state.maxEpoch) throw fenced(epoch, state.maxEpoch);
      const target = state.refs[ref];
      if (target === undefined) throw notFound(`ref ${ref} is not mirrored`, { ref });
      if (target.digest !== expectedDigest) {
        throw conflict(`promote digest mismatch for ${ref}`, { expected: expectedDigest, actual: target.digest });
      }
      if (state.promoted !== null && state.promoted.ref === ref && state.promoted.epoch === epoch) {
        return { position: state.head, digest: state.lastDigest, promoted: false };
      }
      state.maxEpoch = epoch;
      state.promoted = { ref, epoch };
      writable = true;
      persist();
      return { position: state.head, digest: state.lastDigest, promoted: true };
    },

    // Local apply step of the reference host: not part of the nine-method
    // StoragePort contract, used when autoApply is false.
    async apply(position) {
      if (!isIntAtLeast(position, 0) || position > state.head || position < state.applied) {
        throw schema(`apply position ${position} is outside [applied=${state.applied}, head=${state.head}]`);
      }
      state.applied = position;
      persist();
      return { appliedPosition: state.applied };
    },
  };
}
