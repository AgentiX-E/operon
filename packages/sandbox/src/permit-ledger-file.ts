// Durable, cross-process permit-ledger state.
//
// A permit ledger is only as strong as the atomicity of its store. This module
// keeps the ledger state in one JSON document, serializes writers with an
// exclusive lock file, writes each transition through an fsync'd temporary file
// and an atomic rename, and lets readers see only complete committed states.
// Concurrent processes that share the same path therefore share one replay
// domain: a single-use permit can be consumed by exactly one of them.
//
// The lock is bounded: a stale lock is reclaimed after `lockStaleMs`, and a
// live lock makes a writer wait until `lockTimeoutMs` before failing closed
// with E_SANDBOX_LOCKED. A lock is released only by the token that created it.

import { randomBytes } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import { PERMIT_ERRORS, PERMIT_LEDGER_SCHEMA_VERSION, validatePermitLedgerState } from './permit-receipt.js';
import type { PermitLedgerState, PermitLedgerStore } from './permit-receipt.js';

export const FILE_PERMIT_LEDGER_DEFAULTS = Object.freeze({
  lockStaleMs: 30_000,
  lockTimeoutMs: 2_000,
});

export interface FilePermitLedgerStoreOptions {
  path: string;
  lockFile?: string;
  lockStaleMs?: number;
  lockTimeoutMs?: number;
  now?: () => number;
}

type LockOwner = { readonly pid: number; readonly token: string; readonly acquiredAt: string };

const RETRY_MS = 5;
const WAIT = new Int32Array(new SharedArrayBuffer(4));

const bad = (message: string): SandboxError => new SandboxError(PERMIT_ERRORS.MALFORMED, message);

const emptyState = (): PermitLedgerState => ({
  schemaVersion: PERMIT_LEDGER_SCHEMA_VERSION, uses: {}, tombstones: {},
});

function integerOption(value: unknown, fallback: number, name: string, min: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw bad(`permit ledger ${name} must be an integer >= ${min}`);
  }
  return value;
}

function sleep(ms: number): void {
  Atomics.wait(WAIT, 0, 0, ms);
}

/**
 * Create a durable permit-ledger store backed by one JSON file.
 *
 * Writers hold an exclusive lock for the read-modify-write cycle, fsync the
 * temporary file, and rename it over the state file so a crash leaves either
 * the previous or the next complete state, never a partial document.
 */
export function createFilePermitLedgerStore(options: FilePermitLedgerStoreOptions): PermitLedgerStore {
  const raw: unknown = options;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw bad('permit ledger store options must be an object');
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.path !== 'string' || record.path.trim() === '') {
    throw bad('permit ledger path must be a non-empty string');
  }
  const file = record.path;
  const lockFile = record.lockFile === undefined ? `${file}.lock` : record.lockFile;
  if (typeof lockFile !== 'string' || lockFile.trim() === '') {
    throw bad('permit ledger lockFile must be a non-empty string');
  }
  const lockStaleMs = integerOption(record.lockStaleMs, FILE_PERMIT_LEDGER_DEFAULTS.lockStaleMs, 'lockStaleMs', 1);
  const lockTimeoutMs = integerOption(record.lockTimeoutMs, FILE_PERMIT_LEDGER_DEFAULTS.lockTimeoutMs, 'lockTimeoutMs', 0);
  const clock = record.now === undefined ? (): number => Date.now() : record.now;
  if (typeof clock !== 'function') throw bad('permit ledger now must be a function');
  const now = (): number => {
    const value = (clock as () => unknown)();
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw bad('permit ledger clock must return a finite millisecond timestamp');
    }
    return value;
  };

  const readState = (): PermitLedgerState => {
    if (!existsSync(file)) return emptyState();
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      throw bad('permit ledger file cannot be read');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw bad('permit ledger file is not valid JSON');
    }
    try {
      return structuredClone(validatePermitLedgerState(parsed));
    } catch {
      throw bad('permit ledger file is not valid ledger state');
    }
  };

  const acquire = (): string => {
    const token = randomBytes(12).toString('base64url');
    const deadline = now() + lockTimeoutMs;
    for (;;) {
      let fd: number | null = null;
      try {
        fd = openSync(lockFile, 'wx', 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      if (fd !== null) {
        try {
          const owner: LockOwner = { pid: process.pid, token, acquiredAt: new Date(now()).toISOString() };
          writeFileSync(fd, JSON.stringify(owner));
        } finally {
          closeSync(fd);
        }
        return token;
      }
      // Another writer can release or replace the lock between our failed
      // open and the stat; a vanished lock is not stale, it is simply gone.
      const lockStat = statSync(lockFile, { throwIfNoEntry: false });
      if (lockStat !== undefined && now() - lockStat.mtimeMs > lockStaleMs) {
        rmSync(lockFile, { force: true });
        continue;
      }
      if (now() >= deadline) {
        throw new SandboxError(SANDBOX_ERRORS.LOCKED, 'permit ledger lock is held');
      }
      sleep(RETRY_MS);
    }
  };

  const release = (token: string): void => {
    try {
      const owner = JSON.parse(readFileSync(lockFile, 'utf8')) as { token?: unknown };
      if (owner.token === token) unlinkSync(lockFile);
    } catch {
      // A missing, replaced or malformed lock is not this owner's to remove.
    }
  };

  const persist = (state: PermitLedgerState, token: string): void => {
    const tmp = `${file}.${process.pid}.${token}.tmp`;
    try {
      const fd = openSync(tmp, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify(state));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, file);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  };

  return Object.freeze({
    read(): PermitLedgerState {
      return structuredClone(readState());
    },
    update(mutator: (state: PermitLedgerState) => PermitLedgerState): PermitLedgerState {
      mkdirSync(dirname(file), { recursive: true });
      const token = acquire();
      try {
        const current = readState();
        const next = validatePermitLedgerState(mutator(structuredClone(current)));
        persist(next, token);
        return structuredClone(next);
      } finally {
        release(token);
      }
    },
  });
}
