// Home and mirror sites.
//
// A site owns a log of immutable references. The epoch fence is decided inside
// the state machine (`epoch < maxEpoch`) rather than by a client flag, so a
// demoted home is refused by the log itself even if it believes it is still
// primary. Mirrors accept references only in the order the home committed
// them; a duplicate delivery of the same reference folds instead of applying
// twice, and a different reference at an occupied lsn is a conflict.
//
// A site created with `file` keeps that log in a durable JSON ledger: the
// file is written through a temporary file, fsynced on both the file and its
// directory, renamed into place, and restored on construction with the
// recorded role, epoch and fence. A failed write rolls the in-memory state
// back so memory never claims an entry the disk did not accept.

import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { FederationError, FEDERATION_ERRORS } from './errors.mjs';
import { hash } from './hash.mjs';
import { createReference, verifyReference } from './reference.mjs';

export const SITE_ROLES = Object.freeze(['home', 'mirror']);
export const SITE_CONTRACT = Object.freeze(['read', 'append', 'accept', 'entries', 'assumeHome', 'assumeMirror']);
const LEDGER_VERSION = 1;
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value) => typeof value === 'string' && value.length > 0;
const fail = (code, message, details = {}) => new FederationError(code, message, details);
const schema = (message, details = {}) => fail(FEDERATION_ERRORS.SCHEMA, message, details);

function persistLedger(file, state) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    const payload = JSON.stringify({
      version: LEDGER_VERSION,
      role: state.role,
      epoch: state.epoch,
      maxEpoch: state.maxEpoch,
      entries: state.entries,
    });
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, payload);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
    const directory = openSync(dirname(file), 'r');
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } catch (error) {
    throw fail(FEDERATION_ERRORS.CONFIG, `cannot persist site ledger ${file}: ${error.message}`, { file });
  }
}

function loadLedger(file) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw schema(`cannot load site ledger ${file}: ${error.message}`, { file });
  }
  if (!isPlainObject(parsed) || parsed.version !== LEDGER_VERSION || !SITE_ROLES.includes(parsed.role)
    || !Number.isInteger(parsed.epoch) || parsed.epoch < 1
    || !Number.isInteger(parsed.maxEpoch) || parsed.maxEpoch < parsed.epoch
    || !Array.isArray(parsed.entries)) {
    throw schema(`site ledger ${file} does not carry a valid header`, { file });
  }
  const entries = [];
  for (let index = 0; index < parsed.entries.length; index += 1) {
    const row = parsed.entries[index];
    if (!isPlainObject(row) || !('reference' in row) || !('content' in row)) {
      throw schema(`site ledger ${file} entry ${index + 1} needs a reference and content`, { file, lsn: index + 1 });
    }
    let reference;
    try {
      reference = verifyReference(row.reference);
    } catch (error) {
      throw schema(`site ledger ${file} entry ${index + 1} has an invalid reference: ${error.message}`, {
        file, lsn: index + 1,
      });
    }
    if (reference.lsn !== index + 1) {
      throw schema(`site ledger ${file} entry ${index + 1} is out of sequence`, { file, expected: index + 1, lsn: reference.lsn });
    }
    if (hash(row.content) !== reference.contentDigest) {
      throw schema(`site ledger ${file} entry ${index + 1} does not match its content digest`, {
        file, lsn: index + 1,
      });
    }
    entries.push({ reference, content: row.content });
  }
  return { role: parsed.role, epoch: parsed.epoch, maxEpoch: parsed.maxEpoch, entries };
}

function jsonStable(value) {
  try {
    return hash(JSON.parse(JSON.stringify(value))) === hash(value);
  } catch {
    return false;
  }
}

export function createSite(options = {}) {
  if (!isPlainObject(options)) throw schema('site options must be an object');
  const epoch = options.epoch ?? 1;
  const role = options.role ?? 'home';
  const file = options.file ?? null;
  if (!Number.isInteger(epoch) || epoch < 1) throw schema('epoch must be a positive integer', { epoch });
  if (!SITE_ROLES.includes(role)) throw schema(`role must be one of ${SITE_ROLES.join(', ')}`, { role });
  if (file !== null && !nonEmpty(file)) throw schema('file must be null or a non-empty string', { file });
  let state;
  if (file !== null && existsSync(file)) {
    state = loadLedger(file);
  } else {
    state = { role, epoch, maxEpoch: epoch, entries: [] };
    if (file !== null) persistLedger(file, state);
  }
  const commit = (rollback) => {
    if (file === null) return;
    try {
      persistLedger(file, state);
    } catch (error) {
      rollback();
      throw error;
    }
  };
  const snapshot = () => Object.freeze({
    role: state.role,
    epoch: state.epoch,
    maxEpoch: state.maxEpoch,
    lsn: state.entries.length,
  });

  return Object.freeze({
    read: snapshot,

    append(content) {
      if (state.epoch < state.maxEpoch) {
        throw fail(FEDERATION_ERRORS.EPOCH_FENCED, `site epoch ${state.epoch} is fenced by ${state.maxEpoch}`, {
          epoch: state.epoch,
          maxEpoch: state.maxEpoch,
        });
      }
      if (state.role !== 'home') throw fail(FEDERATION_ERRORS.NOT_HOME, 'only the home site accepts writes', { role: state.role });
      const reference = createReference({ epoch: state.epoch, lsn: state.entries.length + 1, content });
      if (file !== null && !jsonStable(content)) {
        throw fail(FEDERATION_ERRORS.REFERENCE_INVALID, 'a file-backed site needs JSON-stable content', {
          lsn: reference.lsn,
        });
      }
      state.entries.push({ reference, content });
      commit(() => { state.entries.pop(); });
      return reference;
    },

    accept(reference, content) {
      const verified = verifyReference(reference);
      if (hash(content) !== verified.contentDigest) {
        throw fail(FEDERATION_ERRORS.REFERENCE_INVALID, 'content does not match the reference contentDigest', { lsn: verified.lsn });
      }
      if (file !== null && !jsonStable(content)) {
        throw fail(FEDERATION_ERRORS.REFERENCE_INVALID, 'a file-backed site needs JSON-stable content', {
          lsn: verified.lsn,
        });
      }
      if (verified.epoch < state.maxEpoch) {
        throw fail(FEDERATION_ERRORS.EPOCH_FENCED, `reference epoch ${verified.epoch} is fenced by ${state.maxEpoch}`, {
          epoch: verified.epoch,
          maxEpoch: state.maxEpoch,
        });
      }
      if (state.role !== 'mirror') {
        throw fail(FEDERATION_ERRORS.NOT_MIRROR, 'only the mirror site accepts replicated references', { role: state.role });
      }
      const existing = state.entries[verified.lsn - 1];
      if (existing !== undefined) {
        if (existing.reference.contentDigest === verified.contentDigest) {
          return Object.freeze({ applied: false, duplicate: true, lsn: verified.lsn, watermark: state.entries.length });
        }
        throw fail(FEDERATION_ERRORS.REPLICATION_CONFLICT, `lsn ${verified.lsn} already holds different content`, { lsn: verified.lsn });
      }
      if (verified.lsn !== state.entries.length + 1) {
        throw fail(FEDERATION_ERRORS.SEQUENCE, `expected lsn ${state.entries.length + 1} but received ${verified.lsn}`, {
          expected: state.entries.length + 1,
          actual: verified.lsn,
        });
      }
      const previousEpoch = state.epoch;
      state.entries.push({ reference: verified, content });
      if (verified.epoch > state.epoch) state.epoch = verified.epoch;
      commit(() => {
        state.entries.pop();
        state.epoch = previousEpoch;
      });
      return Object.freeze({ applied: true, duplicate: false, lsn: verified.lsn, watermark: state.entries.length });
    },

    entries() {
      return Object.freeze(state.entries.map((entry) => Object.freeze({ reference: entry.reference, content: entry.content })));
    },

    assumeHome(nextEpoch) {
      if (!Number.isInteger(nextEpoch) || nextEpoch < state.epoch) {
        throw fail(FEDERATION_ERRORS.PROMOTION, `home epoch must be an integer not below ${state.epoch}`, {
          epoch: nextEpoch,
          current: state.epoch,
        });
      }
      const previous = { role: state.role, epoch: state.epoch, maxEpoch: state.maxEpoch };
      state.role = 'home';
      state.epoch = nextEpoch;
      state.maxEpoch = Math.max(state.maxEpoch, nextEpoch);
      commit(() => Object.assign(state, previous));
      return snapshot();
    },

    assumeMirror(nextMaxEpoch) {
      if (!Number.isInteger(nextMaxEpoch) || nextMaxEpoch < state.maxEpoch) {
        throw fail(FEDERATION_ERRORS.PROMOTION, `mirror fence must be an integer not below ${state.maxEpoch}`, {
          maxEpoch: nextMaxEpoch,
          current: state.maxEpoch,
        });
      }
      const previous = { role: state.role, epoch: state.epoch, maxEpoch: state.maxEpoch };
      state.role = 'mirror';
      state.maxEpoch = nextMaxEpoch;
      commit(() => Object.assign(state, previous));
      return snapshot();
    },
  });
}
