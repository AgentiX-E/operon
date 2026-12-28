// Durable, cross-process single-document state store.
//
// State lives in one JSON document. Writers serialize with an exclusive lock
// file, write each transition through an fsync'd temporary file and an atomic
// rename, and readers see only complete committed states. The lock is bounded:
// a stale lock is reclaimed after `lockStaleMs`, and a live lock makes a writer
// wait until `lockTimeoutMs` before failing closed with E_SANDBOX_LOCKED. A
// lock is released only by the token that created it.

import { randomBytes } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { SandboxError, SANDBOX_ERRORS } from './errors.js';

export interface FileStateStore<T> {
  read(): T;
  update(mutator: (state: T) => T): T;
}

export interface FileStateStoreConfig<T> {
  readonly label: string;
  readonly lockStaleMs: number;
  readonly lockTimeoutMs: number;
  readonly empty: () => T;
  readonly validate: (value: unknown) => T;
}

type LockOwner = { readonly pid: number; readonly token: string; readonly acquiredAt: string };

const RETRY_MS = 5;
const WAIT = new Int32Array(new SharedArrayBuffer(4));
const MALFORMED = SANDBOX_ERRORS.EGRESS_BAD_REQUEST;

function sleep(ms: number): void {
  Atomics.wait(WAIT, 0, 0, ms);
}

function integerOption(record: Record<string, unknown>, name: string, fallback: number, min: number, label: string): number {
  const value = record[name];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new SandboxError(MALFORMED, `${label} ${name} must be an integer >= ${min}`);
  }
  return value;
}

/**
 * Create a durable state store backed by one JSON file.
 *
 * Writers hold an exclusive lock for the read-modify-write cycle, fsync the
 * temporary file, and rename it over the state file so a crash leaves either
 * the previous or the next complete state, never a partial document.
 */
export function createFileStateStore<T>(options: unknown, config: FileStateStoreConfig<T>): FileStateStore<T> {
  const { label } = config;
  const bad = (message: string): SandboxError => new SandboxError(MALFORMED, message);
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw bad(`${label} store options must be an object`);
  }
  const record = options as Record<string, unknown>;
  if (typeof record.path !== 'string' || record.path.trim() === '') {
    throw bad(`${label} path must be a non-empty string`);
  }
  const file = record.path;
  const lockFile = record.lockFile === undefined ? `${file}.lock` : record.lockFile;
  if (typeof lockFile !== 'string' || lockFile.trim() === '') {
    throw bad(`${label} lockFile must be a non-empty string`);
  }
  const lockStaleMs = integerOption(record, 'lockStaleMs', config.lockStaleMs, 1, label);
  const lockTimeoutMs = integerOption(record, 'lockTimeoutMs', config.lockTimeoutMs, 0, label);
  const clock = record.now === undefined ? (): number => Date.now() : record.now;
  if (typeof clock !== 'function') throw bad(`${label} now must be a function`);
  const now = (): number => {
    const value = (clock as () => unknown)();
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw bad(`${label} clock must return a finite millisecond timestamp`);
    }
    return value;
  };

  const readState = (): T => {
    if (!existsSync(file)) return config.empty();
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      throw bad(`${label} file cannot be read`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw bad(`${label} file is not valid JSON`);
    }
    try {
      return structuredClone(config.validate(parsed));
    } catch {
      throw bad(`${label} file is not valid state`);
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
        throw new SandboxError(SANDBOX_ERRORS.LOCKED, `${label} lock is held`);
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

  const persist = (state: T, token: string): void => {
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
    read(): T {
      return structuredClone(readState());
    },
    update(mutator: (state: T) => T): T {
      mkdirSync(dirname(file), { recursive: true });
      const token = acquire();
      try {
        const current = readState();
        const next = config.validate(mutator(structuredClone(current)));
        persist(next, token);
        return structuredClone(next);
      } finally {
        release(token);
      }
    },
  });
}
