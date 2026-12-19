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

export function createMemoryWhitelistStore(initial = emptyState()) {
  let state = structuredClone(validateState(initial));
  return {
    read() {
      return structuredClone(state);
    },
    update(mutator) {
      const next = validateState(mutator(structuredClone(state)));
      state = structuredClone(next);
      return structuredClone(state);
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

  return {
    read() {
      return structuredClone(readState());
    },
    update(mutator) {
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
    },
    digest() {
      return hash(readState());
    },
  };
}

export { emptyState as emptyWhitelistState, validateState as validateWhitelistState };
