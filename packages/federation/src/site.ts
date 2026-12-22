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
import { FederationError, FEDERATION_ERRORS } from './errors.js';
import { hash } from './hash.js';
import { createReference, verifyReference } from './reference.js';
import type {
  AcceptOutcome, FederationReference, FederationSite, SiteEntry, SiteOptions, SiteProjection, SiteRole,
} from './types.js';

export const SITE_ROLES = Object.freeze(['home', 'mirror'] as const);
export const SITE_CONTRACT = Object.freeze(['read', 'append', 'accept', 'entries', 'assumeHome', 'assumeMirror'] as const);
const LEDGER_VERSION = 1;
const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isRole = (value: unknown): value is SiteRole => SITE_ROLES.includes(value as SiteRole);
const isPositiveInteger = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1;
const fail = (code: string, message: string, details: Record<string, unknown> = {}): FederationError => new FederationError(code, message, details);
const schema = (message: string, details: Record<string, unknown> = {}): FederationError => fail(FEDERATION_ERRORS.SCHEMA, message, details);

interface StoredEntry {
  reference: Readonly<FederationReference>;
  content: unknown;
}

interface SiteState {
  role: SiteRole;
  epoch: number;
  maxEpoch: number;
  entries: StoredEntry[];
}

function persistLedger(file: string, state: SiteState): void {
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
    throw fail(FEDERATION_ERRORS.CONFIG, `cannot persist site ledger ${file}: ${(error as Error).message}`, { file });
  }
}

function loadLedger(file: string): SiteState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw schema(`cannot load site ledger ${file}: ${(error as Error).message}`, { file });
  }
  if (!isPlainObject(parsed)) {
    throw schema(`site ledger ${file} does not carry a valid header`, { file });
  }
  const { version, role, epoch, maxEpoch, entries } = parsed;
  if (version !== LEDGER_VERSION || !isRole(role) || !isPositiveInteger(epoch)
    || !isPositiveInteger(maxEpoch) || maxEpoch < epoch || !Array.isArray(entries)) {
    throw schema(`site ledger ${file} does not carry a valid header`, { file });
  }
  const result: StoredEntry[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const row: unknown = entries[index];
    if (!isPlainObject(row) || !('reference' in row) || !('content' in row)) {
      throw schema(`site ledger ${file} entry ${index + 1} needs a reference and content`, { file, lsn: index + 1 });
    }
    let reference: Readonly<FederationReference>;
    try {
      reference = verifyReference(row.reference);
    } catch (error) {
      throw schema(`site ledger ${file} entry ${index + 1} has an invalid reference: ${(error as Error).message}`, {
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
    result.push({ reference, content: row.content });
  }
  return { role, epoch, maxEpoch, entries: result };
}

function jsonStable(value: unknown): boolean {
  try {
    return hash(JSON.parse(JSON.stringify(value))) === hash(value);
  } catch {
    return false;
  }
}

export function createSite(options: SiteOptions = {}): FederationSite {
  const rawOptions: unknown = options;
  if (!isPlainObject(rawOptions)) throw schema('site options must be an object');
  const epoch = rawOptions.epoch === undefined ? 1 : rawOptions.epoch;
  const role = rawOptions.role === undefined ? 'home' : rawOptions.role;
  const file = rawOptions.file === undefined ? null : rawOptions.file;
  if (!isPositiveInteger(epoch)) throw schema('epoch must be a positive integer', { epoch });
  if (!isRole(role)) throw schema(`role must be one of ${SITE_ROLES.join(', ')}`, { role });
  let ledgerFile: string | null = null;
  if (file !== null) {
    if (!nonEmpty(file)) throw schema('file must be null or a non-empty string', { file });
    ledgerFile = file;
  }
  let state: SiteState;
  if (ledgerFile !== null && existsSync(ledgerFile)) {
    state = loadLedger(ledgerFile);
  } else {
    state = { role, epoch, maxEpoch: epoch, entries: [] };
    if (ledgerFile !== null) persistLedger(ledgerFile, state);
  }
  const commit = (rollback: () => void): void => {
    if (ledgerFile === null) return;
    try {
      persistLedger(ledgerFile, state);
    } catch (error) {
      rollback();
      throw error;
    }
  };
  const snapshot = (): Readonly<SiteProjection> => Object.freeze({
    role: state.role,
    epoch: state.epoch,
    maxEpoch: state.maxEpoch,
    lsn: state.entries.length,
  });

  return Object.freeze({
    read: snapshot,

    append(content: unknown): Readonly<FederationReference> {
      if (state.epoch < state.maxEpoch) {
        throw fail(FEDERATION_ERRORS.EPOCH_FENCED, `site epoch ${state.epoch} is fenced by ${state.maxEpoch}`, {
          epoch: state.epoch,
          maxEpoch: state.maxEpoch,
        });
      }
      if (state.role !== 'home') throw fail(FEDERATION_ERRORS.NOT_HOME, 'only the home site accepts writes', { role: state.role });
      const reference = createReference({ epoch: state.epoch, lsn: state.entries.length + 1, content });
      if (ledgerFile !== null && !jsonStable(content)) {
        throw fail(FEDERATION_ERRORS.REFERENCE_INVALID, 'a file-backed site needs JSON-stable content', {
          lsn: reference.lsn,
        });
      }
      state.entries.push({ reference, content });
      commit(() => { state.entries.pop(); });
      return reference;
    },

    accept(reference: unknown, content: unknown): Readonly<AcceptOutcome> {
      const verified = verifyReference(reference);
      if (hash(content) !== verified.contentDigest) {
        throw fail(FEDERATION_ERRORS.REFERENCE_INVALID, 'content does not match the reference contentDigest', { lsn: verified.lsn });
      }
      if (ledgerFile !== null && !jsonStable(content)) {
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

    entries(): ReadonlyArray<Readonly<SiteEntry>> {
      return Object.freeze(state.entries.map((entry) => Object.freeze({ reference: entry.reference, content: entry.content })));
    },

    assumeHome(nextEpoch: number): Readonly<SiteProjection> {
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

    assumeMirror(nextMaxEpoch: number): Readonly<SiteProjection> {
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
