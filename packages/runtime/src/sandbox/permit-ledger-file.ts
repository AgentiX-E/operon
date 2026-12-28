// Durable, cross-process permit-ledger state.
//
// A permit ledger is only as strong as the atomicity of its store. This module
// keeps the ledger state in one JSON document, serializes writers with an
// exclusive lock file, writes each transition through an fsync'd temporary file
// and an atomic rename, and lets readers see only complete committed states.
// Concurrent processes that share the same path therefore share one replay
// domain: a single-use permit can be consumed by exactly one of them.

import { createFileStateStore } from './file-state.js';
import type { FileStateStore } from './file-state.js';
import { PERMIT_LEDGER_SCHEMA_VERSION, validatePermitLedgerState } from './permit-receipt.js';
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

const emptyState = (): PermitLedgerState => ({
  schemaVersion: PERMIT_LEDGER_SCHEMA_VERSION, uses: {}, tombstones: {},
});

/**
 * Create a durable permit-ledger store backed by one JSON file.
 *
 * Writers hold an exclusive lock for the read-modify-write cycle, fsync the
 * temporary file, and rename it over the state file so a crash leaves either
 * the previous or the next complete state, never a partial document.
 */
export function createFilePermitLedgerStore(options: FilePermitLedgerStoreOptions): PermitLedgerStore {
  const store: FileStateStore<PermitLedgerState> = createFileStateStore(options, {
    label: 'permit ledger',
    lockStaleMs: FILE_PERMIT_LEDGER_DEFAULTS.lockStaleMs,
    lockTimeoutMs: FILE_PERMIT_LEDGER_DEFAULTS.lockTimeoutMs,
    empty: emptyState,
    validate: (value) => validatePermitLedgerState(value),
  });
  return store;
}
