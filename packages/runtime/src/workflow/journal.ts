// Append-only, digest-chained authority journal.
//
// Every record carries the digest of the previous record, so tampering or a
// missing entry breaks the chain at a named lsn. When a file is supplied the
// whole log is replaced through temp + fsync + rename; a crash leaves either
// the previous complete log or the new complete log.

import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { hash } from './hash.js';
import { WorkflowError, WORKFLOW_ERRORS } from './errors.js';

const GENESIS = 'GENESIS';

export interface JournalAppend {
  kind: string;
  runId: string;
  generation: number;
  taskPath: string;
  idemKey: string | null;
  epoch: number;
  payloadDigest: string | null;
}

export interface JournalEntry extends JournalAppend {
  lsn: number;
  prev: string;
  digest: string;
}

export interface JournalVerification {
  ok: boolean;
  lsn: number;
  reason?: string;
}

export interface Journal {
  append(partial: JournalAppend): JournalEntry;
  readAfter(lsn?: number, limit?: number): JournalEntry[];
  head(): { lsn: number; digest: string };
  all(): JournalEntry[];
  verify(): JournalVerification;
}

// A stored log is authority input, not trusted memory: parse and shape-check it
// before exposing a journal. Digest and linkage mismatches are left to verify()
// so a tampered entry is reported by its lsn and reason rather than crashing.
function loadEntries(file: string | null): JournalEntry[] {
  if (file === null || !existsSync(file)) return [];
  const corrupt = (message: string, details: Record<string, unknown> = {}): WorkflowError => (
    new WorkflowError(WORKFLOW_ERRORS.JOURNAL_CORRUPT, message, { file, ...details })
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch (error) {
    throw corrupt(`journal ${file} cannot be read: ${(error as Error).message}`);
  }
  if (!Array.isArray(parsed)) throw corrupt(`journal ${file} must hold an array of entries`);
  parsed.forEach((entry, index) => {
    const record = entry as Record<string, unknown>;
    const shaped = entry !== null && typeof entry === 'object' && !Array.isArray(entry);
    if (!shaped || !Number.isInteger(record.lsn) || typeof record.prev !== 'string' || typeof record.digest !== 'string') {
      throw corrupt(`journal ${file} entry ${index + 1} is malformed`, { lsn: index + 1 });
    }
  });
  return parsed as JournalEntry[];
}

function persist(file: string, entries: readonly JournalEntry[]): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const fd = openSync(tmp, 'w');
  try {
    writeFileSync(fd, JSON.stringify(entries));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

export function createJournal({ file = null }: { file?: string | null } = {}): Journal {
  const entries = loadEntries(file);
  const lastDigest = (): string => (entries.length > 0 ? entries[entries.length - 1]!.digest : GENESIS);

  return {
    append(partial) {
      const base = { lsn: entries.length + 1, prev: lastDigest(), ...partial };
      const entry = Object.freeze({ ...base, digest: hash(base) });
      entries.push(entry);
      if (file !== null) persist(file, entries);
      return entry;
    },
    readAfter(lsn = 0, limit = Infinity) {
      return entries.filter((entry) => entry.lsn > lsn).slice(0, limit);
    },
    head() {
      return { lsn: entries.length, digest: lastDigest() };
    },
    all() {
      return [...entries];
    },
    verify() {
      let prev = GENESIS;
      for (const [i, entry] of entries.entries()) {
        if (entry.lsn !== i + 1) return { ok: false, lsn: entry.lsn, reason: 'lsn' };
        if (entry.prev !== prev) return { ok: false, lsn: entry.lsn, reason: 'prev' };
        const { digest, ...base } = entry;
        if (hash(base) !== digest) return { ok: false, lsn: entry.lsn, reason: 'digest' };
        prev = digest;
      }
      return { ok: true, lsn: entries.length };
    },
  };
}
