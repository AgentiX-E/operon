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

// Host normalization shared by rules, stores and selectors: lowercase, strip
// trailing dots in linear time (a trailing-dot regex is polynomial on hostile
// input) and bracket bare IPv6 literals.
export function normalizeHost(input) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new SandboxError(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'host must be a non-empty string');
  }
  const trimmed = input.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    if (!trimmed.endsWith(']')) {
      throw new SandboxError(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, `invalid IPv6 host ${input}`);
    }
    return trimmed;
  }
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 46) end -= 1;
  const bare = trimmed.slice(0, end);
  return bare.includes(':') ? `[${bare}]` : bare;
}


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

/** Normalize an optional tenant scope. `null` means an unscoped (global) grant. */
export function normalizeWhitelistTenant(tenant) {
  if (tenant === undefined || tenant === null) return null;
  if (typeof tenant !== 'string' || tenant.trim() === '') {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'tenant must be a non-empty string');
  }
  return tenant.trim();
}

/** Normalize one stored entry: `methods` is omitted for host-wide entries and `tenant` for global ones. */
export function normalizeWhitelistEntry(entry) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'whitelist entry must be an object');
  }
  const methods = normalizeWhitelistMethods(entry.methods);
  const tenant = normalizeWhitelistTenant(entry.tenant);
  const copy = { ...entry };
  delete copy.methods;
  delete copy.tenant;
  const base = tenant === null ? copy : { ...copy, tenant };
  return Object.freeze(methods === null ? base : { ...base, methods });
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
    && candidate.host === incoming.host && (candidate.port ?? null) === (incoming.port ?? null)
    && (normalizeWhitelistTenant(candidate.tenant) ?? null) === (incoming.tenant ?? null));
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

/**
 * Revoke a stored grant. A selector names `host`, an explicit `port` (`null`
 * for port-less entries), an optional `tenant` (scoped only when supplied) and
 * optional `methods`:
 *   * no `methods`  -> remove the whole origin entry;
 *   * a method list -> remove those methods from a method-scoped entry (the
 *     entry disappears when nothing remains). A host-wide entry cannot be
 *     narrowed by subtraction, so it must be revoked as a whole instead.
 */
export function revokeWhitelistEntry(entries, selector) {
  if (!Array.isArray(entries)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'whitelist entries must be an array');
  }
  if (selector === null || typeof selector !== 'object' || Array.isArray(selector)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'whitelist revoke selector must be an object');
  }
  let host;
  try {
    host = normalizeHost(selector.host);
  } catch {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'revoke selector host must be a non-empty string');
  }
  const port = selector.port;
  if (port === undefined) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'revoke selector needs an explicit port (null for port-less)');
  }
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'revoke selector port must be 1..65535 or null');
  }
  const tenant = normalizeWhitelistTenant(selector.tenant);
  const methods = normalizeWhitelistMethods(selector.methods);
  const next = [];
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      next.push(entry);
      continue;
    }
    const normalized = normalizeWhitelistEntry(entry);
    const sameOrigin = normalized.host === host
      && (normalized.port ?? null) === port
      && (normalized.tenant ?? null) === tenant;
    if (!sameOrigin) {
      next.push(entry);
      continue;
    }
    if (methods === null) continue;
    if (normalized.methods === undefined) {
      throw new SandboxError(SANDBOX_ERRORS.WHITELIST_SCOPE,
        'a host-wide grant can only be revoked as a whole');
    }
    const remaining = normalized.methods.filter((method) => !methods.includes(method));
    if (remaining.length === 0) continue;
    if (remaining.length === normalized.methods.length) {
      next.push(entry);
      continue;
    }
    const updated = { ...normalized, methods: remaining };
    next.push(Object.freeze(updated));
  }
  return next;
}

/** Drop grants whose `expiresAt` is at or before `nowMs`; malformed entries are kept for inspection. */
export function pruneExpiredWhitelistEntries(entries, nowMs) {
  if (!Array.isArray(entries)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'whitelist entries must be an array');
  }
  if (!Number.isFinite(nowMs)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'pruneExpired needs a finite nowMs');
  }
  return entries.filter((entry) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return true;
    if (typeof entry.expiresAt !== 'string') return true;
    const at = Date.parse(entry.expiresAt);
    return Number.isNaN(at) || at > nowMs;
  });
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
    revoke(selector) {
      return update((draft) => ({ ...draft, entries: revokeWhitelistEntry(draft.entries, selector) }));
    },
    pruneExpired(nowMs = Date.now()) {
      return update((draft) => ({ ...draft, entries: pruneExpiredWhitelistEntries(draft.entries, nowMs) }));
    },
    digest() {
      return hash(state);
    },
  };
}

export function createFileWhitelistStore(file, { lockFile = `${file}.lock`, staleLockMs = 30000, now = () => Date.now() } = {}) {
  const readState = () => {
    if (!existsSync(file)) return emptyState();
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID,
        `whitelist state ${file} cannot be read: ${error.message}`);
    }
    return validateState(parsed);
  };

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
    revoke(selector) {
      return update((draft) => ({ ...draft, entries: revokeWhitelistEntry(draft.entries, selector) }));
    },
    pruneExpired(nowMs = Date.now()) {
      return update((draft) => ({ ...draft, entries: pruneExpiredWhitelistEntries(draft.entries, nowMs) }));
    },
    digest() {
      return hash(readState());
    },
  };
}

export { emptyState as emptyWhitelistState, validateState as validateWhitelistState };
