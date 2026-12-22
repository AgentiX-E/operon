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
import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import { hash } from './hash.js';

export const WHITELIST_SCHEMA_VERSION = 1;

export interface WhitelistState {
  schemaVersion: number;
  entries: unknown[];
}

export interface EgressRule {
  host: string;
  port: number | null;
  expiresAt: string | null;
  grantedBy: string;
  note: string | null;
  methods?: readonly string[];
  tenant?: string;
}

export interface WhitelistRevokeSelector {
  host: string;
  port: number | null;
  methods?: readonly string[];
  tenant?: string;
}

export interface WhitelistStore {
  read(): WhitelistState;
  update(mutator: (state: WhitelistState) => WhitelistState): WhitelistState;
  upsert(entry: unknown): WhitelistState;
  revoke(selector: unknown): WhitelistState;
  pruneExpired(nowMs?: unknown): WhitelistState;
  digest(): string;
}

// Host normalization shared by rules, stores and selectors: lowercase, strip
// trailing dots in linear time (a trailing-dot regex is polynomial on hostile
// input) and bracket bare IPv6 literals.
export function normalizeHost(input: unknown): string {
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

const emptyState = (): WhitelistState => ({ schemaVersion: WHITELIST_SCHEMA_VERSION, entries: [] });

export function validateWhitelistState(state: unknown): WhitelistState {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'invalid whitelist state');
  }
  const record = state as Record<string, unknown>;
  if (record.schemaVersion !== WHITELIST_SCHEMA_VERSION || !Array.isArray(record.entries)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'invalid whitelist state');
  }
  return record as unknown as WhitelistState;
}

export function digestState(state: unknown): string {
  return hash(validateWhitelistState(state));
}

/**
 * Normalize an optional method scope. `null` means a host-wide grant (every
 * method); otherwise the result is a frozen, sorted, upper-case, de-duplicated
 * array. An empty or malformed list is refused rather than treated as "all".
 */
export function normalizeWhitelistMethods(methods: unknown): readonly string[] | null {
  if (methods === undefined || methods === null) return null;
  if (!Array.isArray(methods) || methods.length === 0) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'methods must be a non-empty array of HTTP methods');
  }
  const seen = new Set<string>();
  for (const method of methods as unknown[]) {
    if (typeof method !== 'string' || method.trim() === '') {
      throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'methods must contain non-empty strings');
    }
    seen.add(method.trim().toUpperCase());
  }
  return Object.freeze([...seen].sort());
}

/** Normalize an optional tenant scope. `null` means an unscoped (global) grant. */
export function normalizeWhitelistTenant(tenant: unknown): string | null {
  if (tenant === undefined || tenant === null) return null;
  if (typeof tenant !== 'string' || tenant.trim() === '') {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'tenant must be a non-empty string');
  }
  return tenant.trim();
}

/** Normalize one stored entry: `methods` is omitted for host-wide entries and `tenant` for global ones. */
export function normalizeWhitelistEntry(entry: unknown): Readonly<Record<string, unknown>> {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'whitelist entry must be an object');
  }
  const record = entry as Record<string, unknown>;
  const methods = normalizeWhitelistMethods(record.methods);
  const tenant = normalizeWhitelistTenant(record.tenant);
  const copy: Record<string, unknown> = { ...record };
  delete copy.methods;
  delete copy.tenant;
  const base = tenant === null ? copy : { ...copy, tenant };
  return Object.freeze(methods === null ? base : { ...base, methods });
}

function mergeNotes(notes: readonly unknown[]): string | null {
  const merged: string[] = [];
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
export function upsertWhitelistEntry(entries: unknown, entry: unknown): unknown[] {
  if (!Array.isArray(entries)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'whitelist entries must be an array');
  }
  const list = entries as unknown[];
  const incoming = normalizeWhitelistEntry(entry);
  const index = list.findIndex((candidate) => candidate !== null && typeof candidate === 'object'
    && !Array.isArray(candidate)
    && (candidate as Record<string, unknown>).host === incoming.host
    && ((candidate as Record<string, unknown>).port ?? null) === (incoming.port ?? null)
    && (normalizeWhitelistTenant((candidate as Record<string, unknown>).tenant) ?? null) === (incoming.tenant ?? null));
  if (index === -1) return [...list, incoming];
  const existing = normalizeWhitelistEntry(list[index]);
  const existingMethods = existing.methods as readonly string[] | undefined;
  const incomingMethodsRaw = incoming.methods as readonly string[] | undefined;
  const currentMethods = existingMethods ?? null;
  const incomingMethods = incomingMethodsRaw ?? null;
  if (currentMethods === null) return [...list];
  let widened: string[] | null = null;
  if (incomingMethods === null) {
    widened = null;
  } else {
    const union = [...new Set([...currentMethods, ...incomingMethods])].sort();
    const changes = union.length !== currentMethods.length
      || union.some((method, at) => method !== currentMethods[at]);
    if (!changes) return [...list];
    widened = union;
  }
  const next: Record<string, unknown> = {
    ...existing,
    grantedBy: incoming.grantedBy,
    note: mergeNotes([existing.note, incoming.note]),
  };
  delete next.methods;
  if (widened !== null) next.methods = widened;
  const copy = [...list];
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
export function revokeWhitelistEntry(entries: unknown, selector: unknown): unknown[] {
  if (!Array.isArray(entries)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'whitelist entries must be an array');
  }
  if (selector === null || typeof selector !== 'object' || Array.isArray(selector)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'whitelist revoke selector must be an object');
  }
  const record = selector as Record<string, unknown>;
  let host: string;
  try {
    host = normalizeHost(record.host);
  } catch {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'revoke selector host must be a non-empty string');
  }
  const port = record.port;
  if (port === undefined) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'revoke selector needs an explicit port (null for port-less)');
  }
  if (port !== null && (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'revoke selector port must be 1..65535 or null');
  }
  const tenant = normalizeWhitelistTenant(record.tenant);
  const methods = normalizeWhitelistMethods(record.methods);
  const next: unknown[] = [];
  for (const entry of entries as unknown[]) {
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
    const normalizedMethods = normalized.methods as readonly string[];
    const remaining = normalizedMethods.filter((method) => !methods.includes(method));
    if (remaining.length === 0) continue;
    if (remaining.length === normalizedMethods.length) {
      next.push(entry);
      continue;
    }
    const updated = { ...normalized, methods: remaining };
    next.push(Object.freeze(updated));
  }
  return next;
}

/** Drop grants whose `expiresAt` is at or before `nowMs`; malformed entries are kept for inspection. */
export function pruneExpiredWhitelistEntries(entries: unknown, nowMs: unknown): unknown[] {
  if (!Array.isArray(entries)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'whitelist entries must be an array');
  }
  if (!Number.isFinite(nowMs)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'pruneExpired needs a finite nowMs');
  }
  const clock = nowMs as number;
  return (entries as unknown[]).filter((entry) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return true;
    const record = entry as Record<string, unknown>;
    if (typeof record.expiresAt !== 'string') return true;
    const at = Date.parse(record.expiresAt);
    return Number.isNaN(at) || at > clock;
  });
}

/** Canonical digest of a whitelist entry list, distinguishing host-wide (`null`) from method scopes. */
export function digestOf(entries: unknown): string {
  if (!Array.isArray(entries)) {
    throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'whitelist entries must be an array');
  }
  return hash((entries as unknown[]).map((entry) => {
    const normalized = normalizeWhitelistEntry(entry);
    return { ...normalized, methods: normalized.methods ?? null };
  }));
}

export function createMemoryWhitelistStore(initial: unknown = emptyState()): WhitelistStore {
  let state = structuredClone(validateWhitelistState(initial));
  const update = (mutator: (state: WhitelistState) => WhitelistState): WhitelistState => {
    const next = validateWhitelistState(mutator(structuredClone(state)));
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

export function createFileWhitelistStore(
  file: string,
  { lockFile = `${file}.lock`, staleLockMs = 30000, now = () => Date.now() }: {
    lockFile?: string;
    staleLockMs?: number;
    now?: () => number;
  } = {},
): WhitelistStore {
  const readState = (): WhitelistState => {
    if (!existsSync(file)) return emptyState();
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    } catch (error) {
      throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID,
        `whitelist state ${file} cannot be read: ${(error as Error).message}`);
    }
    return validateWhitelistState(parsed);
  };

  const acquire = (): void => {
    try {
      const fd = openSync(lockFile, 'wx');
      closeSync(fd);
      return;
    } catch (err) {
      if ((err as { code?: string }).code !== 'EEXIST') throw err;
    }
    if (now() - statSync(lockFile).mtimeMs > staleLockMs) {
      unlinkSync(lockFile);
      const fd = openSync(lockFile, 'wx');
      closeSync(fd);
      return;
    }
    throw new SandboxError(SANDBOX_ERRORS.LOCKED, `whitelist lock is held: ${lockFile}`);
  };

  const update = (mutator: (state: WhitelistState) => WhitelistState): WhitelistState => {
    mkdirSync(dirname(file), { recursive: true });
    acquire();
    try {
      const next = validateWhitelistState(mutator(structuredClone(readState())));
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

export { emptyState as emptyWhitelistState };
