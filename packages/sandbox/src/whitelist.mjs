// Whitelist persistence: one update(mutator) entry point and atomic replace.
//
// The file store takes an O_EXCL lock, reads, mutates, writes a temp file with
// fsync, renames it over the target and releases the lock. A stale lock is
// reclaimed after `staleLockMs` so a killed holder cannot freeze the store.

import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { SandboxError, SANDBOX_ERRORS } from './errors.mjs';
import { hash } from './hash.mjs';

export const WHITELIST_SCHEMA_VERSION = 1;

const emptyState = () => ({ schemaVersion: WHITELIST_SCHEMA_VERSION, entries: [] });

function validateState(state) {
  if (state === null || typeof state !== 'object' || state.schemaVersion !== WHITELIST_SCHEMA_VERSION || !Array.isArray(state.entries)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'invalid whitelist state');
  }
  return state;
}

export function digestState(state) {
  return hash(validateState(state));
}

/**
 * Normalize an optional method scope. `null` means a host-wide grant (every
 * method); otherwise the result is a frozen, sorted, upper-case, de-duplicated
 * array. An empty or malformed list is refused rather than treated as "all".
 */
export function normalizeWhitelistMethods(methods) {
  if (methods === undefined || methods === null) return null;
  if (!Array.isArray(methods) || methods.length === 0) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'methods must be a non-empty array of HTTP methods');
  }
  const seen = new Set();
  for (const method of methods) {
    if (typeof method !== 'string' || method.trim() === '') {
      throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'methods must contain non-empty strings');
    }
    seen.add(method.trim().toUpperCase());
  }
  return Object.freeze([...seen].sort());
}

/** Normalize one stored entry: `methods` is omitted for host-wide entries. */
export function normalizeWhitelistEntry(entry) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'whitelist entry must be an object');
  }
  const methods = normalizeWhitelistMethods(entry.methods);
  const copy = { ...entry };
  delete copy.methods;
  return Object.freeze(methods === null ? copy : { ...copy, methods });
}

function mergeNotes(notes) {
  const merged = [];
  for (const note of notes) {
    if (typeof note === 'string' && note !== '' && !merged.includes(note)) merged.push(note);
  }
  return merged.length === 0 ? null : merged.join('; ');
}

/**
 * Insert or widen one origin entry. Existing and incoming scopes merge:
 * a host-wide grant absorbs a method scope (it already covers it) and a
 * method scope widens by union. Only a widening replaces `grantedBy`, so the
 * ledger always names whoever last expanded the permission.
 */
export function upsertWhitelistEntry(entries, entry) {
  if (!Array.isArray(entries)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'whitelist entries must be an array');
  }
  const incoming = normalizeWhitelistEntry(entry);
  const index = entries.findIndex((candidate) => candidate !== null && typeof candidate === 'object'
    && candidate.host === incoming.host && (candidate.port ?? null) === (incoming.port ?? null));
  if (index === -1) return [...entries, incoming];
  const existing = normalizeWhitelistEntry(entries[index]);
  const currentMethods = existing.methods ?? null;
  const incomingMethods = incoming.methods ?? null;
  if (currentMethods === null) return [...entries];
  let widened = null;
  if (incomingMethods === null) {
    widened = null;
  } else {
    const union = [...new Set([...currentMethods, ...incomingMethods])].sort();
    const changes = union.length !== currentMethods.length
      || union.some((method, at) => method !== currentMethods[at]);
    if (!changes) return [...entries];
    widened = union;
  }
  const next = { ...existing, grantedBy: incoming.grantedBy, note: mergeNotes([existing.note, incoming.note]) };
  delete next.methods;
  if (widened !== null) next.methods = widened;
  const copy = [...entries];
  copy[index] = normalizeWhitelistEntry(next);
  return copy;
}

/** Canonical digest of a whitelist entry list, distinguishing host-wide (`null`) from method scopes. */
export function digestOf(entries) {
  if (!Array.isArray(entries)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'whitelist entries must be an array');
  }
  return hash(entries.map((entry) => {
    const normalized = normalizeWhitelistEntry(entry);
    return { ...normalized, methods: normalized.methods ?? null };
  }));
}

export function createMemoryWhitelistStore(initial = emptyState()) {
  let state = structuredClone(validateState(initial));
  const update = (mutator) => {
    const next = validateState(mutator(structuredClone(state)));
    state = structuredClone(next);
    return structuredClone(state);
  };
  return {
    read() {
      return structuredClone(state);
    },
    update,
    upsert(entry) {
      return update((draft) => ({ ...draft, entries: upsertWhitelistEntry(draft.entries, entry) }));
    },
    digest() {
      return hash(state);
    },
  };
}

export function createFileWhitelistStore(file, { lockFile = `${file}.lock`, staleLockMs = 30000, now = () => Date.now() } = {}) {
  const readState = () => (existsSync(file) ? validateState(JSON.parse(readFileSync(file, 'utf8'))) : emptyState());

  const acquire = () => {
    try {
      const fd = openSync(lockFile, 'wx');
      closeSync(fd);
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    if (now() - statSync(lockFile).mtimeMs > staleLockMs) {
      unlinkSync(lockFile);
      const fd = openSync(lockFile, 'wx');
      closeSync(fd);
      return;
    }
    throw new SandboxError(SANDBOX_ERRORS.LOCKED, `whitelist lock is held: ${lockFile}`);
  };

  const update = (mutator) => {
    mkdirSync(dirname(file), { recursive: true });
    acquire();
    try {
      const next = validateState(mutator(structuredClone(readState())));
      const tmp = `${file}.tmp.${process.pid}`;
      const fd = openSync(tmp, 'w');
      try {
        writeFileSync(fd, JSON.stringify(next));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, file);
      return structuredClone(next);
    } finally {
      unlinkSync(lockFile);
    }
  };
  return {
    read() {
      return structuredClone(readState());
    },
    update,
    upsert(entry) {
      return update((draft) => ({ ...draft, entries: upsertWhitelistEntry(draft.entries, entry) }));
    },
    digest() {
      return hash(readState());
    },
  };
}

export { emptyState as emptyWhitelistState, validateState as validateWhitelistState };
